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
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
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
  expect(r.ok).toBe(true);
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

  it('preview and public Markdown agree on table/header/body cell counts', () => {
    const samples = [FIXTURE_A, FIXTURE_B, FIXTURE_C, FIXTURE_E, FIXTURE_F];
    for (const sample of samples) {
      const preview = renderPreview(sample);
      const wys = preview.querySelector('.bw-block-view')!;
      const wysCounts = {
        tables: wys.querySelectorAll('table').length,
        th: wys.querySelectorAll('th').length,
        td: wys.querySelectorAll('td').length,
      };
      cleanup();
      const publicMarkdown = render(<Markdown text={sample} />).container.querySelector('.md')!;
      const mdCounts = {
        tables: publicMarkdown.querySelectorAll('table').length,
        th: publicMarkdown.querySelectorAll('th').length,
        td: publicMarkdown.querySelectorAll('td').length,
      };
      expect(mdCounts, sample).toEqual(wysCounts);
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
      const texts = textOfTags(xml);
      expect(texts).not.toMatch(/\|\s*---/);
      expect(texts).not.toContain('| 成果名称 |');
      expect(texts).not.toContain('| 评分因素 |');
      expect(texts).not.toContain('> |');
      expect(texts).not.toContain('<br>');
      expect(texts).not.toContain('&lt;br');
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
