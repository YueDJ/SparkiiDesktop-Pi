/**
 * item 371 workstream B: table preview / export / health / parity regressions.
 *
 * Fixtures A-F are the shapes from the 0.2.2 field report and diagnosis §4.3:
 *  A separator row with fewer columns than the header
 *  B body row with an extra cell (unescaped pipe)
 *  C blockquote table
 *  D block anchor between table rows
 *  E <br> inside a cell
 *  F single-column table
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, cleanup } from '@testing-library/react';
import WysiwygEditor from '../agents/bid-writing/surface/wysiwyg.js';
import { Markdown } from '../src/workbench/Markdown.js';
import { compileDocx, parseManuscript } from '../electron/main/security/docx-compile-service.js';
import {
  manuscriptHealthFindings,
  noSourceFindings,
  tableStructureFindings,
  tableCaptionFindings,
} from '../agents/bid-writing/surface/manuscript-health.js';
import { tableWith, tables } from './docx-xml.js';
import { zipText } from './zip-entry.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

const FIXTURE_A = [
  '表：成果文件格式与份数要求（摘录）',
  '| 成果名称 | 成果格式 | 成果份数 |',
  '| --- | --- |',
  '| 施工图设计BIM模型 | .rvt、.nwd电子版 | 1套 |',
].join('\n');

const FIXTURE_B = [
  '表：成果文件格式与份数要求（摘录）',
  '| 成果名称 | 成果格式 | 成果份数 |',
  '| --- | --- | --- |',
  '| 施工图设计BIM模型 | .rvt、.nwd电子版 | 1套 | 备注 |',
].join('\n');

const FIXTURE_C = [
  '表：技术评分因素与本方案章节响应索引',
  '> | 评分因素 | 分值 | 响应章节 |',
  '> | --- | --- | --- |',
  '> | 技术方案 | 40 | 第 5 章 |',
  '> | 商务报价 | 30 | 第 1 章 |',
].join('\n');

const FIXTURE_D = [
  '<!-- block:blk-5-1 -->',
  '表：技术评分因素与本方案章节响应索引',
  '| 评分因素 | 分值 | 响应章节 |',
  '| --- | --- | --- |',
  '<!-- block:blk-5-2 -->',
  '| 技术方案 | 40 | 第 5 章 |',
  '| 商务报价 | 30 | 第 1 章 |',
].join('\n');

const FIXTURE_E = [
  '表：报价说明',
  '| 项目 | 说明 |',
  '| --- | --- |',
  '| 报价 | 第一段<br>第二段 |',
].join('\n');

const FIXTURE_F = [
  '表：序号',
  '| 序号 |',
  '| --- |',
  '| 1 |',
  '| 2 |',
].join('\n');

const FIXTURE_MERGE = [
  '表：分组表头',
  '| 分组 | 设备 | 数量 |',
  '| --- | --- | --- |',
  '| 网络 | 交换机 | 2 |',
  '| ^ | 路由器 | 4 |',
  '| 合计 | < | 6 |',
].join('\n');

function renderPreview(markdown: string) {
  (window as any).sparkii = {};
  const result = render(
    <WysiwygEditor
      value={markdown}
      sessionId="s-table"
      onChange={() => {}}
      onEditFigure={() => {}}
      placeholder="正文"
    />,
  );
  return result.container;
}

function textOfTags(xml: string): string {
  return [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('|');
}

async function compile(markdown: string) {
  const r = await compileDocx([{ title: '技术方案', markdown }], [], '测试投标文件');
  expect(r.ok, r.error ?? r.code).toBe(true);
  return { r, xml: zipText(r.docx!, 'word/document.xml') };
}

function tableRowCount(tableXml: string): number {
  return (tableXml.match(/<w:tr>/g) ?? []).length;
}

describe('预览（Wysiwyg）：共享 Table IR 渲染真表格', () => {
  const previewCases: Array<{ name: string; markdown: string; expectRows: number; needles: string[] }> = [
    { name: 'A 分隔行少一列', markdown: FIXTURE_A, expectRows: 1, needles: ['成果名称', '施工图设计BIM模型', '1套'] },
    { name: 'B 表体多一格', markdown: FIXTURE_B, expectRows: 1, needles: ['备注', '1套 / 备注'] },
    { name: 'C 引用块表', markdown: FIXTURE_C, expectRows: 2, needles: ['评分因素', '技术方案', '商务报价'] },
    { name: 'D 块锚点切表', markdown: FIXTURE_D, expectRows: 2, needles: ['技术方案', '商务报价'] },
    { name: 'E 单元格 <br>', markdown: FIXTURE_E, expectRows: 1, needles: ['第一段', '第二段'] },
    { name: 'F 单列表格', markdown: FIXTURE_F, expectRows: 2, needles: ['序号', '1', '2'] },
  ];

  for (const item of previewCases) {
    it(`${item.name}: renders a real table with no raw pipe/br text`, () => {
      const container = renderPreview(item.markdown);
      const table = container.querySelector('.bw-block-view table');
      expect(table, 'table element').toBeTruthy();
      expect(table!.querySelectorAll('thead th').length).toBeGreaterThan(0);
      expect(table!.querySelectorAll('tbody tr').length).toBe(item.expectRows);
      const bodyText = container.textContent ?? '';
      for (const needle of item.needles) expect(bodyText).toContain(needle);
      expect(bodyText).not.toContain('| --- |');
      expect(bodyText).not.toMatch(/\|\s*(?:成果名称|评分因素|序号)\s*\|/);
      expect(bodyText).not.toContain('<br>');
      expect(bodyText).not.toContain('&lt;br');
      if (item.name.startsWith('E')) {
        expect(table!.querySelector('td br')).toBeTruthy();
      }
      if (item.name.startsWith('D')) {
        // One table, not an empty header-only table plus raw pipes.
        expect(container.querySelectorAll('.bw-block-view table')).toHaveLength(1);
      }
    });
  }

  it('renders merges as rowSpan/colSpan and hides < / ^ markers', () => {
    const container = renderPreview(FIXTURE_MERGE);
    const table = container.querySelector('.bw-block-view table')!;
    expect(table).toBeTruthy();
    expect(table.querySelector('td[colspan="2"]') ?? table.querySelector('th[colspan="2"]')).toBeTruthy();
    expect(table.querySelector('td[rowspan="2"]') ?? table.querySelector('th[rowspan="2"]')).toBeTruthy();
    const text = table.textContent ?? '';
    expect(text).toContain('网络');
    expect(text).not.toContain('<');
    expect(text).not.toContain('^');
  });

  it('negatives: `a | b` prose and fenced pipe text are not tables', () => {
    const md = ['a | b', '', '```', '| 层次 | 组件 |', '| --- | --- |', '| 应用层 | 门户 |', '```'].join('\n');
    const container = renderPreview(md);
    expect(container.querySelectorAll('table')).toHaveLength(0);
    expect(container.textContent).toContain('a | b');
    expect(container.querySelector('pre')?.textContent ?? container.textContent).toContain('| 层次 | 组件 |');
  });

  it('styles cover `.bw-block-view table` (border/padding/overflow-x/overflow-wrap)', () => {
    const css = readFileSync(join(__dirname, '../agents/bid-writing/surface/styles.css'), 'utf8');
    expect(css).toContain('.bw-block-view table');
    expect(css).toContain('.bw-table-scroll');
    expect(css).toMatch(/overflow-x:\s*auto/);
    expect(css).toMatch(/overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.bw-block-view th,\s*\.bw-block-view td\s*\{[\s\S]*border:\s*1px solid/);
  });

  it('preview and public Markdown use the same parser: counts, text, merges and alignment agree', () => {
    const samples = [
      FIXTURE_A,
      FIXTURE_B,
      FIXTURE_C,
      FIXTURE_D,
      FIXTURE_E,
      FIXTURE_F,
      FIXTURE_MERGE,
      '表：二维合并\n| A | < | 1 |\n| --- | --- | --- |\n| ^ | ^ | 2 |\n| 3 | 4 | 5 |',
      '表：二维合并不规则续行\n| A | < | 1 |\n| --- | --- | --- |\n| ^ | 2 |\n| 3 | 4 | 5 |',
      '表：压缩后接表体\n| a | b |---|---|\n| 1 | 2 |\n| 3 | 4 |',
      '中间正文。\n\n| 坏表 | 行 |\n| 无分隔行 | 行 |\n\n后记。',
      '表：对齐\n| 左 | 中 | 右 |\n| :--- | :---: | ---: |\n| A<br>B | C | D |',
      '- 清单\n    | 设备 | 数量 |\n    | --- | --- |\n    | 交换机 | 2 |',
      '名称 | 说明\n--- | ---\n设备 | 第一句。\n数量 | 2',
      '    - item\n        | a | b |\n        | --- | --- |\n        | 1 | 2 |',
      '- item\n```\ncode\n```\n    | a | b |\n    | --- | --- |\n    | 1 | 2 |',
      '表：二维合并错位\n| 合并表头 | < | 1 |\n| --- | --- | --- |\n| 2 | ^ | 3 |\n| 4 | 5 | 6 |',
      '表：二维合并溢出\n| 合并表头 | < | 1 |\n| --- | --- | --- |\n| ^ | 2 | 3 |\n| 4 | 5 | 6 |',
      '表：二维合并溢出\n| 合并表头 | < | 1 |\n| --- | --- | --- |\n| ^ | 2 | 3 | 4 |\n| 4 | 5 | 6 |',
      '表：双跨列合并\n| 合并甲 | < | 合并乙 | < |\n| --- | --- | --- | --- |\n| ^ | ^ |\n| 1 | 2 | 3 | 4 |',
      M1_MD,
      M2_MD,
      '>     | a | b |\n>     | --- | --- |\n>     | 1 | 2 |',
    ];
    const signature = (root: Element) => {
      const clone = root.cloneNode(true) as Element;
      for (const head of [...clone.querySelectorAll('.code-block-head')]) head.remove();
      return {
      tables: root.querySelectorAll('table').length,
      th: root.querySelectorAll('th').length,
      td: root.querySelectorAll('td').length,
      text: (clone.textContent ?? '').replace(/\s+/g, ' ').trim(),
      cells: [...root.querySelectorAll('th,td')].map((cell) => ({
        tag: cell.tagName,
        text: (cell.textContent ?? '').trim(),
        colSpan: cell.getAttribute('colspan'),
        rowSpan: cell.getAttribute('rowspan'),
        align: (cell as HTMLElement).style.textAlign,
      })),
      breaks: root.querySelectorAll('br').length,
      };
    };
    for (const sample of samples) {
      const preview = renderPreview(sample);
      const wys = preview.querySelector('.bw-block-view')!;
      const wysSig = signature(wys);
      cleanup();
      const publicMarkdown = render(<Markdown text={sample} />).container.querySelector('.md')!;
      const mdSig = signature(publicMarkdown);
      expect(mdSig, sample).toEqual(wysSig);
      cleanup();
    }
  });
});

describe('导出 docx：真表格、行数完整、无裸管道/字面 <br>', () => {
  const exportCases: Array<{ name: string; markdown: string; needle: string; rows: number }> = [
    { name: 'A 分隔行少一列', markdown: FIXTURE_A, needle: '成果名称', rows: 2 },
    { name: 'B 表体多一格', markdown: FIXTURE_B, needle: '成果名称', rows: 2 },
    { name: 'C 引用块表', markdown: FIXTURE_C, needle: '评分因素', rows: 3 },
    { name: 'D 块锚点切表', markdown: FIXTURE_D, needle: '技术方案', rows: 3 },
    { name: 'E 单元格 <br>', markdown: FIXTURE_E, needle: '第一段', rows: 2 },
    { name: 'F 单列表格', markdown: FIXTURE_F, needle: '序号', rows: 3 },
  ];

  for (const item of exportCases) {
    it(`${item.name}: emits w:tbl with complete rows and no raw syntax`, async () => {
      const { xml } = await compile(item.markdown);
      const table = tableWith(xml, item.needle);
      expect(table, 'table XML').toContain('<w:tbl>');
      expect(tableRowCount(table)).toBe(item.rows);
      const textNodes = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
      const texts = textNodes.join('|');
      expect(texts).not.toMatch(/\|\s*---/);
      expect(texts).not.toContain('| 成果名称 |');
      expect(texts).not.toContain('| 评分因素 |');
      expect(texts).not.toContain('> |');
      expect(texts).not.toContain('<br>');
      expect(texts).not.toContain('&lt;br');
      for (const node of textNodes) {
        expect(node).not.toMatch(/\|\s*---/);
        expect(node).not.toMatch(/^\s*>?\s*\|/);
        expect(node).not.toContain('<br>');
      }
    });
  }

  it('E: <br> inside a cell becomes a real Word line break', async () => {
    const { xml } = await compile(FIXTURE_E);
    const table = tableWith(xml, '第一段');
    expect(table).toContain('<w:br/>');
    expect(table).toContain('第二段');
    expect(table).not.toContain('&lt;br');
    expect(table).not.toContain('<br>');
  });

  it('merges become w:gridSpan / w:vMerge and never print < / ^ markers', async () => {
    const { xml } = await compile(FIXTURE_MERGE);
    const merged = tableWith(xml, '交换机');
    expect(merged).toContain('<w:gridSpan w:val="2"/>');
    expect(merged).toContain('<w:vMerge w:val="restart"/>');
    expect(merged).toContain('<w:vMerge w:val="continue"/>');
    expect(textOfTags(merged)).not.toMatch(/[<>^]/);
  });

  it('reports auto-repair/degrade diagnostics in export warnings', async () => {
    const a = await compile(FIXTURE_A);
    expect(a.r.warnings.some((w) => w.includes('RAGGED_ROW') || w.includes('补齐'))).toBe(true);
    const b = await compile(FIXTURE_B);
    expect(b.r.warnings.some((w) => w.includes('UNESCAPED_PIPE') || w.includes('合并'))).toBe(true);
    const d = await compile(FIXTURE_D);
    expect(d.r.warnings.some((w) => w.includes('ANCHOR_SPLIT') || w.includes('锚点'))).toBe(true);
    const degraded = await compile('| 层次 | 组件 |\n| 应用层 | 门户 |\n正文。');
    expect(degraded.r.warnings.some((w) => w.includes('降级'))).toBe(true);
    const tablesInDegraded = tables(degraded.xml).slice(5); // skip cover placeholder tables
    expect(tablesInDegraded.every((t) => !t.includes('应用层'))).toBe(true);
  });
});

describe('体检：坏表可见、caption+table 不再误报', () => {
  it('caption + table tight is treated as a table, not prose/NO_SOURCE', () => {
    const md = [
      '表：设备清单',
      '| 序号 | 设备名称 | 数量 | 单位 |',
      '| --- | --- | --- | --- |',
      '| 1 | 智能电表 | 419 | 台 |',
      '| 2 | 温控面板 | 376 | 台 |',
    ].join('\n');
    const chapter = { title: '技术方案', markdown: md };
    expect(noSourceFindings(chapter)).toEqual([]);
    expect(tableCaptionFindings(chapter)).toEqual([]);
    expect(tableStructureFindings(chapter)).toEqual([]);
  });

  it('Fixture A/B/D: malformed tables get TABLE_MALFORMED diagnostics', () => {
    for (const md of [FIXTURE_A, FIXTURE_B, FIXTURE_D]) {
      const findings = manuscriptHealthFindings([{ title: '技术方案', markdown: md }]);
      expect(findings.map((f) => f.code)).toContain('TABLE_MALFORMED');
      const hit = findings.find((f) => f.code === 'TABLE_MALFORMED')!;
      expect(hit.line).toBeGreaterThan(0);
      expect(hit.excerpt.length).toBeLessThanOrEqual(40);
      expect(hit.suggestion.length).toBeGreaterThan(0);
    }
  });

  it('quoted table is recognized and not reported as missing caption/malformed', () => {
    const findings = manuscriptHealthFindings([{ title: '技术方案', markdown: FIXTURE_C }]);
    expect(findings.map((f) => f.code)).not.toContain('TABLE_MALFORMED');
    expect(findings.map((f) => f.code)).not.toContain('TABLE_CAPTION_MISSING');
  });

  it('pipe block without separator is reported as TABLE_RAW_PIPE/TABLE_DEGRADED, not silently ignored', () => {
    const md = '| 层次 | 组件 |\n| 应用层 | 门户 |\n';
    const codes = manuscriptHealthFindings([{ title: '技术方案', markdown: md }]).map((f) => f.code);
    expect(codes.some((code) => code === 'TABLE_RAW_PIPE' || code === 'TABLE_DEGRADED')).toBe(true);
  });

  it('`a | b` prose does not trigger table warnings', () => {
    const codes = manuscriptHealthFindings([{ title: '技术方案', markdown: '甲 | 乙\n丙 | 丁' }]).map((f) => f.code);
    expect(codes).toEqual([]);
  });
});


const FIXTURE_MERGE_2D = [
  '表：二维合并',
  '| 合并表头 | < | 1 |',
  '| --- | --- | --- |',
  '| ^ | ^ | 2 |',
  '| 3 | 4 | 5 |',
].join('\n');

const FIXTURE_COMPRESSED_BODY = [
  '表：压缩后接表体',
  '| 压缩列甲 | 压缩列乙 |---|---|',
  '| 甲一 | 乙一 |',
  '| 甲二 | 乙二 |',
].join('\n');

const M1_MD = [
  '表：M1',
  '| 合并甲 | 合并乙 | < |',
  '| --- | --- | --- |',
  '| 1 | < | ^ |',
  '| 2 | 3 | 4 |',
].join('\n');

const M2_MD = [
  '表：M2',
  '| 合并甲 | 合并乙 | < | 合并丙 |',
  '| --- | --- | --- | --- |',
  '| 1 | < | ^ |',
  '| 2 | 3 | 4 | 5 |',
].join('\n');

describe('PR #246 review fixes: preview/export edge cases', () => {
  it('BLOCK-2: compressed header + following body rows render as one complete table', async () => {
    const container = renderPreview(FIXTURE_COMPRESSED_BODY);
    const table = container.querySelector('.bw-block-view table')!;
    expect(table).toBeTruthy();
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(table.textContent).toContain('甲一');
    expect(table.textContent).toContain('乙二');
    expect(container.textContent).not.toContain('| --- |');
    expect(container.querySelector('.bw-table-degraded')).toBeNull();
    const { xml } = await compile(FIXTURE_COMPRESSED_BODY);
    const tableXml = tableWith(xml, '压缩列甲');
    expect(tableXml).toContain('<w:tbl>');
    expect(tableRowCount(tableXml)).toBe(3);
    expect(textOfTags(xml)).not.toMatch(/\|\s*---/);
  });

  it('BLOCK-3: 2D merged table preview has correct row/col spans and no empty rows or markers', async () => {
    const container = renderPreview(FIXTURE_MERGE_2D);
    const table = container.querySelector('.bw-block-view table')!;
    const headerCell = table.querySelector('th[colspan="2"]') as HTMLTableCellElement;
    expect(headerCell).toBeTruthy();
    expect(headerCell.getAttribute('rowspan')).toBe('2');
    expect(headerCell.textContent).toContain('合并表头');
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2);
    for (const row of [...table.querySelectorAll('tbody tr')]) {
      expect(row.querySelectorAll('th,td').length).toBeGreaterThan(0);
    }
    expect(table.textContent).not.toMatch(/[<>^]/);
    const { xml } = await compile(FIXTURE_MERGE_2D);
    const tableXml = tableWith(xml, '合并表头');
    expect(tableXml).toContain('<w:gridSpan w:val="2"/>');
    expect(tableXml).toContain('<w:vMerge w:val="restart"/>');
    expect(tableXml).toContain('<w:vMerge w:val="continue"/>');
    // Every vMerge continue cell must span 2 columns (never a colSpan-1 continue).
    const continueCells = [...tableXml.matchAll(/<w:tc>[\s\S]*?<w:vMerge w:val="continue"[\s\S]*?<\/w:tc>/g)].map((m) => m[0]);
    expect(continueCells.length).toBeGreaterThan(0);
    for (const cell of continueCells) expect(cell).toContain('<w:gridSpan w:val="2"/>');
  });

  it('BLOCK-6: indented code block stays code in preview and has no docx table', async () => {
    const md = ['    | a | b |', '    | --- | --- |', '    | 1 | 2 |'].join('\n');
    const container = renderPreview(md);
    expect(container.querySelectorAll('table')).toHaveLength(0);
    expect(container.querySelector('.bw-table-degraded')).toBeNull();
    expect(container.textContent).toContain('| a | b |');
    expect(parseManuscript([{ title: 't', markdown: md }]).some((b) => b.kind === 'table')).toBe(false);
    const { xml } = await compile(md);
    expect(tables(xml).some((table) => table.includes('| a | b |'))).toBe(false);
  });

  it('docx does not turn fenced code pipes into a table', async () => {
    const md = ['正文。', '', '```', '| 层次 | 组件 |', '| --- | --- |', '| 应用层 | 门户 |', '```'].join('\n');
    expect(parseManuscript([{ title: 't', markdown: md }]).some((b) => b.kind === 'table')).toBe(false);
    const { xml } = await compile(md);
    expect(tables(xml).some((table) => table.includes('| 层次 |'))).toBe(false);
    expect(textOfTags(xml)).toContain('| 层次 | 组件 |');
  });

  it('targets: preview applies TableBlock.align and public Markdown keeps alignment + <br>', () => {
    const md = '表：对齐\n| 左 | 中 | 右 |\n| :--- | :---: | ---: |\n| A<br>B | C | D |';
    const container = renderPreview(md);
    const ths = [...container.querySelectorAll('.bw-block-view th')] as HTMLElement[];
    expect(ths.map((cell) => cell.style.textAlign)).toEqual(['left', 'center', 'right']);
    expect(container.querySelector('.bw-block-view td br')).toBeTruthy();
    expect(container.textContent).not.toContain('<br>');
    cleanup();
    const pub = render(<Markdown text={md} />).container;
    const pubThs = [...pub.querySelectorAll('th')] as HTMLElement[];
    expect(pubThs.map((cell) => cell.style.textAlign)).toEqual(['left', 'center', 'right']);
    expect(pub.querySelector('td br')).toBeTruthy();
    expect(pub.textContent).not.toContain('<br>');
  });
});

describe('真实样本回归（fixtures 只读副本）', () => {
  const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures/table-regression', name), 'utf8');

  it('vivid-glow 02 quoted table: preview/parse/export table counts agree, no raw pipes', async () => {
    const text = fixture('real-vivid-02.md');
    const blocks = parseManuscript([{ title: '企业资质证明', markdown: text }]);
    const parseTables = blocks.filter((b) => b.kind === 'table');
    expect(parseTables).toHaveLength(1);
    const preview = renderPreview(text);
    const previewTables = preview.querySelectorAll('.bw-block-view table');
    expect(previewTables).toHaveLength(parseTables.length);
    expect(previewTables[0].querySelectorAll('tbody tr').length).toBeGreaterThanOrEqual(9);
    expect(preview.textContent).not.toContain('> |');
    cleanup();
    const publicMd = render(<Markdown text={text} />).container;
    expect(publicMd.querySelectorAll('table')).toHaveLength(parseTables.length);
    cleanup();
    const compileText = text.replace(/^!\[[^\]]*\]\([^)]*\)\s*$/gm, '');
    const { xml } = await compile(compileText);
    const bodyTables = tables(xml).filter((t) => !t.includes('此处填写'));
    expect(bodyTables).toHaveLength(parseTables.length);
    const table = tableWith(xml, '应提交材料');
    expect(table).toContain('<w:tbl>');
    expect(tableRowCount(table)).toBeGreaterThanOrEqual(10);
    expect(textOfTags(xml)).not.toMatch(/\|\s*---/);
    expect(textOfTags(xml)).not.toContain('> | 序号');
    const findings = manuscriptHealthFindings([{ title: '企业资质证明', markdown: text }]);
    expect(findings.map((f) => f.code)).not.toContain('TABLE_MALFORMED');
    expect(findings.map((f) => f.code)).not.toContain('NO_SOURCE');
  });

  it('vivid-glow 05 quoted section: preview/parse/export agree and rows are complete', async () => {
    const text = fixture('real-vivid-05-quote.md');
    const parseCount = parseManuscript([{ title: '项目报价', markdown: text }]).filter((b) => b.kind === 'table').length;
    expect(parseCount).toBe(1);
    const preview = renderPreview(text);
    expect(preview.querySelectorAll('.bw-block-view table')).toHaveLength(parseCount);
    expect(preview.querySelectorAll('.bw-block-view tbody tr')).toHaveLength(4);
    cleanup();
    const publicMd = render(<Markdown text={text} />).container;
    expect(publicMd.querySelectorAll('table')).toHaveLength(parseCount);
    cleanup();
    const { xml } = await compile(text);
    expect(tables(xml).filter((t) => !t.includes('此处填写'))).toHaveLength(parseCount);
    const table = tableWith(xml, '软件与信息系统');
    expect(table).toContain('<w:tbl>');
    expect(tableRowCount(table)).toBe(5);
    expect(textOfTags(xml)).not.toContain('> |');
  });

  it('silver-pebble 05: tight caption+table has no table noise and preview/parse/export table counts agree', async () => {
    const text = fixture('real-silver-05.md');
    const chapter = { title: '设备选型与技术方案', markdown: text };
    const findings = manuscriptHealthFindings([chapter]);
    const codes = findings.map((f) => f.code);
    expect(codes).not.toContain('NO_SOURCE');
    expect(codes).not.toContain('TABLE_CAPTION_MISSING');
    expect(codes).not.toContain('TABLE_MALFORMED');
    expect(codes).not.toContain('TABLE_RAW_PIPE');
    expect(codes).not.toContain('TABLE_DEGRADED');
    expect(noSourceFindings(chapter)).toEqual([]);
    const parseTables = parseManuscript([chapter]).filter((b) => b.kind === 'table');
    expect(parseTables.length).toBeGreaterThanOrEqual(5);
    const preview = renderPreview(text);
    expect(preview.querySelectorAll('.bw-block-view table')).toHaveLength(parseTables.length);
    expect(preview.textContent).not.toContain('| --- |');
    cleanup();
    const publicMd = render(<Markdown text={text} />).container;
    expect(publicMd.querySelectorAll('table')).toHaveLength(parseTables.length);
    cleanup();
    const compileText = text.replace(/^!\[[^\]]*\]\([^)]*\)\s*$/gm, '');
    const { xml } = await compile(compileText);
    const bodyTables = tables(xml).filter((t) => !t.includes('此处填写'));
    expect(bodyTables).toHaveLength(parseTables.length);
    for (const table of bodyTables) expect(tableRowCount(table)).toBeGreaterThanOrEqual(2);
    // Legacy first-line block classification would flag the caption+table paragraphs.
    const legacyProse = text
      .split(/\n\s*\n/)
      .filter((block) => /^表\s*[：:]/.test(block.trim()))
      .filter((block) => (block.match(/\d[\d,]*(?:\.\d+)?\s*(?:台|套|个|只|路|对|万元|%)/g) ?? []).length >= 2);
    expect(legacyProse.length).toBeGreaterThanOrEqual(1);
  });

  it('nimble-maple docx table: preview/parse/export agree; <br> becomes real breaks', async () => {
    const text = fixture('real-nimble-docx-table.md');
    const blocks = parseManuscript([{ title: '竞价须知', markdown: text }]);
    const parseTables = blocks.filter((b) => b.kind === 'table');
    expect(parseTables).toHaveLength(1);
    const table = parseTables[0];
    if (table.kind === 'table') {
      const cells = [table.header, ...table.rows].flat();
      expect(cells.some((cell) => cell.includes('\n'))).toBe(true);
      expect(cells.some((cell) => /<br/i.test(cell))).toBe(false);
    }
    const preview = renderPreview(text);
    const previewTables = preview.querySelectorAll('.bw-block-view table');
    expect(previewTables).toHaveLength(parseTables.length);
    expect(previewTables[0].querySelectorAll('tbody tr').length).toBeGreaterThanOrEqual(10);
    expect(preview.textContent).not.toContain('<br>');
    expect(preview.querySelectorAll('.bw-block-view td br').length).toBeGreaterThan(0);
    cleanup();
    const publicMd = render(<Markdown text={text} />).container;
    expect(publicMd.querySelectorAll('table')).toHaveLength(parseTables.length);
    cleanup();
    const { xml } = await compile(text);
    expect(tables(xml).filter((t) => !t.includes('此处填写'))).toHaveLength(parseTables.length);
    const xmlTable = tableWith(xml, '最大报价次数');
    expect(xmlTable).toContain('<w:tbl>');
    expect(xmlTable).toContain('<w:br/>');
    expect(xmlTable).not.toContain('&lt;br');
    expect(tableRowCount(xmlTable)).toBeGreaterThanOrEqual(10);
    const findings = manuscriptHealthFindings([{ title: '竞价须知', markdown: text }]);
    expect(findings.map((f) => f.code)).not.toContain('TABLE_MALFORMED');
  });

  it('43-noise convergence: valid caption+table blocks produce zero table/caption/NO_SOURCE noise', () => {
    const blocks: string[] = [];
    for (let i = 0; i < 43; i += 1) {
      blocks.push([
        `表：设备清单 ${i + 1}`,
        '| 序号 | 设备名称 | 数量 |',
        '| --- | --- | --- |',
        `| ${i + 1} | 智能电表 ${400 + i} 台 | ${i + 1} 套 |`,
      ].join('\n'));
    }
    const markdown = blocks.join('\n\n');
    const findings = manuscriptHealthFindings([{ title: '技术方案', markdown }]);
    const codes = findings.map((f) => f.code);
    expect(codes).not.toContain('TABLE_CAPTION_MISSING');
    expect(codes).not.toContain('TABLE_MALFORMED');
    expect(codes).not.toContain('TABLE_RAW_PIPE');
    expect(codes).not.toContain('TABLE_DEGRADED');
    expect(codes).not.toContain('NO_SOURCE');
    // The old first-line classification would count all 43 caption+table paragraphs as prose NO_SOURCE.
    const legacy = markdown
      .split(/\n\s*\n/)
      .filter((block) => /^表\s*[：:]/.test(block.trim()))
      .filter((block) => (block.match(/\d[\d,]*(?:\.\d+)?\s*(?:台|套|个|只|路|对|万元|%)/g) ?? []).length >= 2);
    expect(legacy).toHaveLength(43);
  });

describe('PR #246 review round 2 fixes: preview/export/health parity', () => {
  const LIST4 = '- 清单\n    | 设备 | 数量 |\n    | --- | --- |\n    | 交换机 | 2 |';
  const LIST4_ORDERED = '1. 清单\n    | 设备 | 数量 |\n    | --- | --- |\n    | 交换机 | 2 |';
  const IRREGULAR_2D = '表：二维合并不规则续行\n| 合并表头 | < | 1 |\n| --- | --- | --- |\n| ^ | 2 |\n| 3 | 4 | 5 |';
  const NO_OUTER_PUNCT = '名称 | 说明\n--- | ---\n设备 | 第一句。\n数量 | 2';

  it('BLOCK-7: 4-space ordered/bullet list tables render as tables and export as w:tbl (no raw pipes)', async () => {
    for (const md of [LIST4, LIST4_ORDERED]) {
      const container = renderPreview(md);
      const previewTables = container.querySelectorAll('.bw-block-view table');
      expect(previewTables).toHaveLength(1);
      expect(previewTables[0].querySelectorAll('tbody tr')).toHaveLength(1);
      expect(container.textContent).toContain('交换机');
      expect(container.textContent).not.toContain('| 设备 | 数量 |');
      const blocks = parseManuscript([{ title: '技术方案', markdown: md }]);
      expect(blocks.filter((b) => b.kind === 'table')).toHaveLength(1);
      expect(blocks.filter((b) => b.kind === 'paragraph' && b.text.includes('|'))).toEqual([]);
      expect(manuscriptHealthFindings([{ title: '技术方案', markdown: md }]).map((f) => f.code)).not.toContain('TABLE_RAW_PIPE');
      const { xml } = await compile(md);
      const tableXml = tableWith(xml, '设备');
      expect(tableXml).toContain('<w:tbl>');
      expect(tableRowCount(tableXml)).toBe(2);
      const textNodes = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
      expect(textNodes.some((node) => /^\s*\|/.test(node))).toBe(false);
      cleanup();
    }
  });

  it('BLOCK-8: irregular 2D continuation previews without overlap and docx continue has gridSpan=2', async () => {
    const container = renderPreview(IRREGULAR_2D);
    const table = container.querySelector('.bw-block-view table')!;
    expect(table).toBeTruthy();
    const header = table.querySelector('th[colspan="2"]') as HTMLTableCellElement;
    expect(header?.getAttribute('rowspan')).toBe('2');
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2);
    const firstBodyCells = [...table.querySelectorAll('tbody tr')[0].querySelectorAll('th,td')];
    expect(firstBodyCells.map((cell) => (cell.textContent ?? '').trim())).toEqual(['2']);
    expect(table.textContent).not.toMatch(/[<>^]/);
    const { xml } = await compile(IRREGULAR_2D);
    const tableXml = tableWith(xml, '合并表头');
    expect(tableXml).toContain('<w:gridSpan w:val="2"/>');
    expect(tableXml).toContain('<w:vMerge w:val="restart"/>');
    const continueCells = [...tableXml.matchAll(/<w:tc>[\s\S]*?<w:vMerge w:val="continue"[\s\S]*?<\/w:tc>/g)].map((m) => m[0]);
    expect(continueCells.length).toBeGreaterThan(0);
    for (const cell of continueCells) expect(cell).toContain('<w:gridSpan w:val="2"/>');
    expect(tableRowCount(tableXml)).toBe(3);
  });

  it('BLOCK-9: no-outer-pipe table body with Chinese punctuation stays one complete table', async () => {
    const container = renderPreview(NO_OUTER_PUNCT);
    const table = container.querySelector('.bw-block-view table')!;
    expect(table).toBeTruthy();
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(table.textContent).toContain('第一句。');
    expect(container.querySelector('.bw-table-degraded')).toBeNull();
    expect(container.textContent).not.toContain('|');
    expect(parseManuscript([{ title: 't', markdown: NO_OUTER_PUNCT }]).filter((b) => b.kind === 'table')).toHaveLength(1);
    const { xml } = await compile(NO_OUTER_PUNCT);
    const tableXml = tableWith(xml, '第一句。');
    expect(tableXml).toContain('<w:tbl>');
    expect(tableRowCount(tableXml)).toBe(3);
    const textNodes = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
    expect(textNodes.some((node) => /^\s*\|/.test(node))).toBe(false);
  });

  it('non-blocking: single-column extra cell and adjacent tables behave consistently', async () => {
    const single = await compile('| 序号 |\n| --- |\n| 1 | 备注 |');
    const singleTable = tableWith(single.xml, '序号');
    expect(singleTable).toContain('1 / 备注');
    expect((singleTable.match(/<w:gridCol/g) ?? []).length).toBe(1);
    const adjacentMd = '| a | b |\n| --- | --- |\n| 1 | 2 |\n| c | d |\n| --- | --- |\n| 3 | 4 |';
    const adjacent = await compile(adjacentMd);
    const bodyTables = tables(adjacent.xml).filter((table) => !table.includes('此处填写'));
    expect(bodyTables).toHaveLength(2);
    expect(tableWith(adjacent.xml, '3')).toContain('<w:tbl>');
  });
});

describe('PR #246 final review fixes: preview/docx/health', () => {
  const CODE_LIST_LIKE = '    - item\n        | a | b |\n        | --- | --- |\n        | 1 | 2 |';
  const CODE_ORDERED_LIKE = '    1. item\n        | a | b |\n        | --- | --- |\n        | 1 | 2 |';
  const LIST_FENCE_CODE = '- item\n```\ncode\n```\n    | a | b |\n    | --- | --- |\n    | 1 | 2 |';
  const SHIFTED = '表：二维合并错位\n| 合并表头 | < | 1 |\n| --- | --- | --- |\n| 2 | ^ | 3 |\n| 4 | 5 | 6 |';
  const OVERFLOW = '表：二维合并溢出\n| 合并表头 | < | 1 |\n| --- | --- | --- |\n| ^ | 2 | 3 |\n| 4 | 5 | 6 |';
  const OVERFLOW2 = '表：二维合并溢出\n| 合并表头 | < | 1 |\n| --- | --- | --- |\n| ^ | 2 | 3 | 4 |\n| 4 | 5 | 6 |';
  const TWO_RESTART = '表：双跨列合并\n| 合并甲 | < | 合并乙 | < |\n| --- | --- | --- | --- |\n| ^ | ^ |\n| 1 | 2 | 3 | 4 |';
  const FOUR_RESTART = '表：双跨列合并\n| 合并甲 | < | 合并乙 | < |\n| --- | --- | --- | --- |\n| ^ | ^ | ^ | ^ |\n| 1 | 2 | 3 | 4 |';

  const xmlRows = (tableXml: string): string[] =>
    [...tableXml.matchAll(/<w:tr>[\s\S]*?<\/w:tr>/g)].map((m) => m[0]);
  const rowLogicalWidth = (tr: string): number => {
    let width = 0;
    for (const cell of [...tr.matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((m) => m[0])) {
      const span = /<w:gridSpan w:val="(\d+)"\/>/.exec(cell)?.[1];
      width += span ? Number(span) : 1;
    }
    return width;
  };
  const docxTable = (xml: string, needle: string, expectedColumns: number) => {
    const table = tableWith(xml, needle);
    expect(table, needle).toContain('<w:tbl>');
    const grid = [...table.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(grid).toHaveLength(expectedColumns);
    expect(grid.every((value) => value > 0)).toBe(true);
    const rows = xmlRows(table);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) expect(rowLogicalWidth(row)).toBe(expectedColumns);
    const widths = [...table.matchAll(/<w:tcW w:type="dxa" w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(widths.every((value) => value > 0)).toBe(true);
    return table;
  };
  const continueCellsOf = (tableXml: string): string[] =>
    [...tableXml.matchAll(/<w:tc>[\s\S]*?<w:vMerge w:val="continue"[\s\S]*?<\/w:tc>/g)].map((m) => m[0]);

  it('BLOCK-7 residual: list-like standalone 4-space code never renders a table or writes w:tbl', async () => {
    for (const md of [CODE_LIST_LIKE, CODE_ORDERED_LIKE]) {
      const container = renderPreview(md);
      expect(container.querySelectorAll('.bw-block-view table')).toHaveLength(0);
      expect(container.querySelector('.bw-table-degraded')).toBeNull();
      expect(container.querySelector('pre')?.textContent ?? '').toContain('| a | b |');
      cleanup();
      const blocks = parseManuscript([{ title: '技术方案', markdown: md }]);
      expect(blocks.some((b) => b.kind === 'table')).toBe(false);
      expect(blocks.some((b) => b.kind === 'bullet' || b.kind === 'ordered')).toBe(false);
      const codes = manuscriptHealthFindings([{ title: '技术方案', markdown: md }]).map((f) => f.code);
      expect(codes).not.toContain('TABLE_MALFORMED');
      expect(codes).not.toContain('TABLE_DEGRADED');
      expect(codes).not.toContain('TABLE_RAW_PIPE');
      const { xml } = await compile(md);
      expect(tables(xml).filter((t) => !t.includes('此处填写'))).toHaveLength(0);
      const textNodes = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
      expect(textNodes).toContain('| a | b |');
      expect(textNodes.some((node) => node.includes('a  b'))).toBe(false);
    }
  });

  it('BLOCK-6 regression: list + fence + 4-space piped code stays code, not degraded', async () => {
    const container = renderPreview(LIST_FENCE_CODE);
    expect(container.querySelectorAll('.bw-block-view table')).toHaveLength(0);
    expect(container.querySelector('.bw-table-degraded')).toBeNull();
    const text = container.textContent ?? '';
    expect(text).toContain('code');
    expect(text).toContain('| a | b |');
    expect(text).not.toContain('a  b');
    cleanup();
    const blocks = parseManuscript([{ title: '技术方案', markdown: LIST_FENCE_CODE }]);
    expect(blocks.some((b) => b.kind === 'table')).toBe(false);
    const paragraphText = blocks.filter((b) => b.kind === 'paragraph').map((b) => b.text).join('\n');
    expect(paragraphText).toContain('| a | b |');
    expect(paragraphText).not.toContain('a  b');
    const codes = manuscriptHealthFindings([{ title: '技术方案', markdown: LIST_FENCE_CODE }]).map((f) => f.code);
    expect(codes).not.toContain('TABLE_DEGRADED');
    expect(codes).not.toContain('TABLE_MALFORMED');
    const { xml } = await compile(LIST_FENCE_CODE);
    expect(tables(xml).filter((t) => !t.includes('此处填写'))).toHaveLength(0);
    const textNodes = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
    expect(textNodes).toContain('| a | b |');
    expect(textNodes.some((node) => node.includes('a  b'))).toBe(false);
  });

  it('BLOCK-8 shifted ^: preview has no wrong column; docx continue has gridSpan=2 and diagnostics exist', async () => {
    const container = renderPreview(SHIFTED);
    const table = container.querySelector('.bw-block-view table')!;
    expect(table).toBeTruthy();
    const header = table.querySelector('th[colspan="2"]') as HTMLTableCellElement;
    expect(header?.getAttribute('rowspan')).toBe('2');
    expect(header.textContent).toContain('2');
    const rows = [...table.querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(2);
    expect([...rows[0].querySelectorAll('th,td')].map((cell) => (cell.textContent ?? '').trim())).toEqual(['3']);
    expect([...rows[1].querySelectorAll('th,td')].map((cell) => (cell.textContent ?? '').trim())).toEqual(['4', '5', '6']);
    expect(table.textContent).not.toMatch(/[<>^]/);
    const { xml, r } = await compile(SHIFTED);
    const tableXml = docxTable(xml, '合并表头', 3);
    const continues = continueCellsOf(tableXml);
    expect(continues.length).toBeGreaterThan(0);
    for (const cell of continues) expect(cell).toContain('<w:gridSpan w:val="2"/>');
    expect(tableXml).toContain('<w:vMerge w:val="restart"/>');
    expect(r.warnings.some((w) => w.includes('RAGGED_ROW'))).toBe(true);
  });

  it('BLOCK-8 overflow rows: preview has no ghost column; docx gridCols/row widths/cell widths agree', async () => {
    for (const md of [OVERFLOW, OVERFLOW2]) {
      const container = renderPreview(md);
      const table = container.querySelector('.bw-block-view table')!;
      expect(table).toBeTruthy();
      const header = table.querySelector('th[colspan="2"]') as HTMLTableCellElement;
      expect(header?.getAttribute('rowspan')).toBe('2');
      expect(header.textContent).toContain('2');
      const rows = [...table.querySelectorAll('tbody tr')];
      expect(rows).toHaveLength(2);
      expect(rows[0].querySelectorAll('th,td').length).toBe(1);
      expect(rows[1].querySelectorAll('th,td')).toHaveLength(3);
      expect(table.textContent).not.toMatch(/[<>^]/);
      cleanup();
      const { xml, r } = await compile(md);
      const tableXml = docxTable(xml, '合并表头', 3);
      const continues = continueCellsOf(tableXml);
      expect(continues.length).toBeGreaterThan(0);
      for (const cell of continues) expect(cell).toContain('<w:gridSpan w:val="2"/>');
      expect(r.warnings.some((w) => w.includes('RAGGED_ROW'))).toBe(true);
    }
  });

  it('BLOCK-8 double restart: ^ | ^ keeps both continuations and four ^ is clean', async () => {
    const container = renderPreview(TWO_RESTART);
    const table = container.querySelector('.bw-block-view table')!;
    const headerCells = [...table.querySelectorAll('thead th')];
    expect(headerCells.map((cell) => cell.getAttribute('colspan'))).toEqual(['2', '2']);
    expect(headerCells.map((cell) => cell.getAttribute('rowspan'))).toEqual(['2', '2']);
    const rows = [...table.querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelectorAll('th,td')).toHaveLength(0);
    expect([...rows[1].querySelectorAll('th,td')].map((cell) => (cell.textContent ?? '').trim())).toEqual(['1', '2', '3', '4']);
    cleanup();

    const { xml, r } = await compile(TWO_RESTART);
    const tableXml = docxTable(xml, '合并甲', 4);
    expect((tableXml.match(/<w:vMerge w:val="restart"\/>/g) ?? []).length).toBe(2);
    const continues = continueCellsOf(tableXml);
    expect(continues).toHaveLength(2);
    for (const cell of continues) expect(cell).toContain('<w:gridSpan w:val="2"/>');
    expect(r.warnings.some((w) => w.includes('RAGGED_ROW'))).toBe(true);

    const four = await compile(FOUR_RESTART);
    const fourTable = docxTable(four.xml, '合并甲', 4);
    expect(continueCellsOf(fourTable)).toHaveLength(2);
    expect(four.r.warnings.some((w) => w.includes('RAGGED_ROW'))).toBe(false);
  });
});

describe('PR #246 BLOCK-10 and blockquote code regression', () => {
  const xmlRows = (tableXml: string): string[] =>
    [...tableXml.matchAll(/<w:tr>[\s\S]*?<\/w:tr>/g)].map((m) => m[0]);
  const rowLogicalWidth = (tr: string): number => {
    let width = 0;
    for (const cell of [...tr.matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((m) => m[0])) {
      const span = /<w:gridSpan w:val="(\d+)"\/>/.exec(cell)?.[1];
      width += span ? Number(span) : 1;
    }
    return width;
  };
  const continueCellsOf = (tableXml: string): string[] =>
    [...tableXml.matchAll(/<w:tc>[\s\S]*?<w:vMerge w:val="continue"[\s\S]*?<\/w:tc>/g)].map((m) => m[0]);

  it('M1: preview has no missing cell; docx continue matches restart width and grid', async () => {
    const container = renderPreview(M1_MD);
    const table = container.querySelector('.bw-block-view table')!;
    expect(table).toBeTruthy();
    const headerCells = [...table.querySelectorAll('thead th')];
    expect(headerCells.map((cell) => cell.getAttribute('colspan'))).toEqual([null, '2']);
    expect(headerCells.map((cell) => cell.getAttribute('rowspan'))).toEqual([null, '2']);
    const rows = [...table.querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(2);
    expect([...rows[0].querySelectorAll('th,td')].map((cell) => (cell.textContent ?? '').trim())).toEqual(['1']);
    expect([...rows[1].querySelectorAll('th,td')].map((cell) => (cell.textContent ?? '').trim())).toEqual(['2', '3', '4']);
    expect(table.textContent).not.toMatch(/[<>^]/);
    cleanup();
    const { xml, r } = await compile(M1_MD);
    const tableXml = tableWith(xml, '合并乙');
    expect(tableXml).toContain('<w:tbl>');
    const grid = [...tableXml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(grid).toHaveLength(3);
    expect(grid.every((value) => value > 0)).toBe(true);
    for (const row of xmlRows(tableXml)) expect(rowLogicalWidth(row)).toBe(3);
    const widths = [...tableXml.matchAll(/<w:tcW w:type="dxa" w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(widths.every((value) => value > 0)).toBe(true);
    expect(tableXml).toContain('<w:vMerge w:val="restart"/>');
    const continues = continueCellsOf(tableXml);
    expect(continues.length).toBeGreaterThan(0);
    for (const cell of continues) expect(cell).toContain('<w:gridSpan w:val="2"/>');
    expect(r.warnings.some((w) => w.includes('RAGGED_ROW'))).toBe(true);
  });

  it('M2: preview keeps 丙 column; docx has matching restart/continue gridSpan and widths', async () => {
    const container = renderPreview(M2_MD);
    const table = container.querySelector('.bw-block-view table')!;
    expect(table).toBeTruthy();
    const headerCells = [...table.querySelectorAll('thead th')];
    expect(headerCells.map((cell) => cell.getAttribute('colspan'))).toEqual([null, '2', null]);
    expect(headerCells.map((cell) => cell.getAttribute('rowspan'))).toEqual([null, '2', null]);
    const rows = [...table.querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(2);
    expect([...rows[0].querySelectorAll('th,td')].map((cell) => (cell.textContent ?? '').trim())).toEqual(['1', '']);
    expect([...rows[1].querySelectorAll('th,td')].map((cell) => (cell.textContent ?? '').trim())).toEqual(['2', '3', '4', '5']);
    expect(table.textContent).not.toMatch(/[<>^]/);
    cleanup();
    const { xml, r } = await compile(M2_MD);
    const tableXml = tableWith(xml, '合并乙');
    expect(tableXml).toContain('<w:tbl>');
    const grid = [...tableXml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(grid).toHaveLength(4);
    expect(grid.every((value) => value > 0)).toBe(true);
    for (const row of xmlRows(tableXml)) expect(rowLogicalWidth(row)).toBe(4);
    const widths = [...tableXml.matchAll(/<w:tcW w:type="dxa" w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(widths.every((value) => value > 0)).toBe(true);
    expect(tableXml).toContain('<w:vMerge w:val="restart"/>');
    const continues = continueCellsOf(tableXml);
    expect(continues.length).toBeGreaterThan(0);
    for (const cell of continues) expect(cell).toContain('<w:gridSpan w:val="2"/>');
    expect(r.warnings.some((w) => w.includes('RAGGED_ROW'))).toBe(true);
  });

  it('blockquote indented code keeps pipes verbatim without leaking a literal > marker', async () => {
    const md = ['>     | a | b |', '>     | --- | --- |', '>     | 1 | 2 |'].join('\n');
    const container = renderPreview(md);
    expect(container.querySelectorAll('.bw-block-view table')).toHaveLength(0);
    const text = container.textContent ?? '';
    expect(text).toContain('| a | b |');
    expect(text).not.toContain('>     |');
    cleanup();
    const blocks = parseManuscript([{ title: 't', markdown: md }]);
    expect(blocks.some((b) => b.kind === 'table')).toBe(false);
    expect(blocks.some((b) => b.kind === 'paragraph' && b.text.trimStart().startsWith('>'))).toBe(false);
    expect(blocks.map((b) => ('text' in b ? b.text : '')).join('\n')).toContain('| a | b |');
    const { xml } = await compile(md);
    expect(tables(xml).filter((t) => !t.includes('此处填写'))).toHaveLength(0);
    const textNodes = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
    expect(textNodes).toContain('| a | b |');
    expect(textNodes.every((node) => !node.trimStart().startsWith('>'))).toBe(true);
    expect(textNodes.some((node) => node.includes('a  b'))).toBe(false);
  });
});
});
