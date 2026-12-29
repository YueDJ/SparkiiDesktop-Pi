/**
 * Shared Table IR / parser contract (item 371 workstream B).
 *
 * These tests pin the tolerant parsing rules that replaced the old strict
 * `parseTableBlock` (which dropped whole tables into raw Markdown paragraphs).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addBlockAnchors,
  parseBlocks,
  parseManuscript,
  parseTableBlock,
  parseTableCaption,
  scanMarkdownTables,
  splitTableRow,
  type TableBlock,
} from '../shared/manuscript/parse.js';
import {
  mergeCells,
  normalizeTableMarkdown,
  splitTableSegments,
} from '../shared/manuscript/table.js';

const lines = (text: string) => text.replace(/\r/g, '').split('\n');

function tableOf(markdown: string, at = 0): TableBlock {
  const table = parseTableBlock(lines(markdown), at);
  expect(table, `expected a table at line ${at}`).toBeTruthy();
  return table!;
}

describe('Table IR parser: standard + repaired shapes', () => {
  it('parses standard GFM tables with explicit and inferred alignment', () => {
    const table = tableOf([
      '| 设备名称 | 数量 | 说明 |',
      '| --- | ---: | :---: |',
      '| 智能电表 | 419 | 含税 |',
    ].join('\n'));
    expect(table.header).toEqual(['设备名称', '数量', '说明']);
    expect(table.rows).toEqual([['智能电表', '419', '含税']]);
    expect(table.align).toEqual(['left', 'right', 'center']);
    expect(table.diagnostics).toEqual([]);
    expect(table.sourceLine).toBe(1);
    expect(table.next).toBe(3);
  });

  it('supports single-column tables (>=1 column) instead of rejecting them', () => {
    const table = tableOf('表：序号\n| 序号 |\n| --- |\n| 1 |\n| 2 |', 1);
    expect(table.header).toEqual(['序号']);
    expect(table.rows).toEqual([['1'], ['2']]);
    expect(table.diagnostics.map((d) => d.code)).toContain('SINGLE_COLUMN');
  });

  it('Fixture A: separator row with fewer columns is padded and recorded, table survives', () => {
    const md = [
      '表：成果文件格式与份数要求（摘录）',
      '| 成果名称 | 成果格式 | 成果份数 |',
      '| --- | --- |',
      '| 施工图设计BIM模型 | .rvt、.nwd电子版 | 1套 |',
    ].join('\n');
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toHaveLength(1);
    const entry = scan.tables[0];
    expect(entry.caption).toBe('成果文件格式与份数要求（摘录）');
    expect(entry.table.header).toEqual(['成果名称', '成果格式', '成果份数']);
    expect(entry.table.rows).toEqual([['施工图设计BIM模型', '.rvt、.nwd电子版', '1套']]);
    expect(entry.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(['RAGGED_ROW', 'SEPARATOR_REPAIRED']),
    );
  });

  it('Fixture B: extra body cell (unescaped pipe) is folded into the last column, not dropped', () => {
    const table = tableOf([
      '| 成果名称 | 成果格式 | 成果份数 |',
      '| --- | --- | --- |',
      '| 施工图设计BIM模型 | .rvt、.nwd电子版 | 1套 | 备注 |',
    ].join('\n'));
    expect(table.rows[0]).toEqual(['施工图设计BIM模型', '.rvt、.nwd电子版', '1套 / 备注']);
    expect(table.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(['RAGGED_ROW', 'UNESCAPED_PIPE']),
    );
    // Short row is padded to header width.
    const short = tableOf('| a | b | c |\n| --- | --- | --- |\n| 1 |');
    expect(short.rows[0]).toEqual(['1', '', '']);
    expect(short.diagnostics.map((d) => d.code)).toContain('RAGGED_ROW');
  });

  it('Fixture C: blockquote tables (`> |...|`) parse as real tables', () => {
    const md = [
      '表：技术评分因素与本方案章节响应索引',
      '> | 评分因素 | 分值 | 响应章节 |',
      '> | --- | --- | --- |',
      '> | 技术方案 | 40 | 第 5 章 |',
      '> | 商务报价 | 30 | 第 1 章 |',
    ].join('\n');
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toHaveLength(1);
    expect(scan.tables[0].caption).toBe('技术评分因素与本方案章节响应索引');
    expect(scan.tables[0].table.header).toEqual(['评分因素', '分值', '响应章节']);
    expect(scan.tables[0].table.rows).toHaveLength(2);
    expect(scan.tables[0].diagnostics.map((d) => d.code)).toContain('QUOTED_TABLE');
    expect(scan.tables[0].diagnostics.map((d) => d.code)).not.toContain('CAPTION_MISSING');
  });

  it('Fixture D: block anchors / blank lines inside a table do not split it', () => {
    const md = [
      '表：技术评分因素与本方案章节响应索引',
      '| 评分因素 | 分值 | 响应章节 |',
      '| --- | --- | --- |',
      '<!-- block:blk-5-2 -->',
      '| 技术方案 | 40 | 第 5 章 |',
      '',
      '| 商务报价 | 30 | 第 1 章 |',
    ].join('\n');
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toHaveLength(1);
    expect(scan.tables[0].table.rows).toEqual([
      ['技术方案', '40', '第 5 章'],
      ['商务报价', '30', '第 1 章'],
    ]);
    expect(scan.tables[0].diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(['ANCHOR_SPLIT', 'BLANK_LINE_SPLIT']),
    );
  });

  it('Fixture E: `<br>` in a cell becomes a real newline token', () => {
    const table = tableOf([
      '| 项目 | 说明 |',
      '| --- | --- |',
      '| 报价 | 第一段<br>第二段<br/>第三段 |',
    ].join('\n'));
    expect(table.rows[0][1]).toBe('第一段\n第二段\n第三段');
    expect(table.diagnostics.map((d) => d.code)).toContain('HTML_BR');
  });

  it('keeps escaped `\\|` as a literal pipe inside one cell', () => {
    expect(splitTableRow('| a \\| b | c |')).toEqual(['a | b', 'c']);
    const table = tableOf('| 列一 | 列二 |\n| --- | --- |\n| 技术方案 | 第5章\\|第6章 |');
    expect(table.rows[0]).toEqual(['技术方案', '第5章|第6章']);
  });

  it('supports single-line compressed, no outer pipes, short delimiter, list-indented tables', () => {
    const compressed = tableOf('| 项 | 要求 |---|---|');
    expect(compressed.header).toEqual(['项', '要求']);
    expect(compressed.align).toHaveLength(2);
    expect(compressed.diagnostics.map((d) => d.code)).toContain('SINGLE_LINE');

    const noOuter = tableOf('a | b\n--- | ---\n1 | 2');
    expect(noOuter.header).toEqual(['a', 'b']);
    expect(noOuter.rows).toEqual([['1', '2']]);

    const shortDash = tableOf('| a | b |\n| - | - |\n| 1 | 2 |');
    expect(shortDash.rows).toEqual([['1', '2']]);

    const listed = tableOf('- 清单\n  | 设备 | 数量 |\n  | --- | --- |\n  | 交换机 | 2 |', 1);
    expect(listed.header).toEqual(['设备', '数量']);
    expect(listed.diagnostics.map((d) => d.code)).toContain('LIST_TABLE');
  });

  it('recognizes caption variants: `**表：**`, heading, half-width colon', () => {
    expect(parseTableCaption('表：设备清单')).toBe('设备清单');
    expect(parseTableCaption('表: 设备清单')).toBe('设备清单');
    expect(parseTableCaption('**表：设备清单**')).toBe('设备清单');
    expect(parseTableCaption('**表：** 设备清单')).toBe('设备清单');
    expect(parseTableCaption('### 表：设备清单')).toBe('设备清单');
    expect(parseTableCaption('> 表：设备清单')).toBe('设备清单');
    expect(parseTableCaption('普通正文')).toBeNull();
  });

  it('derives merges (`<` horizontal, `^` vertical) shared with docx', () => {
    const table = tableOf([
      '| 分组 | 设备 | 数量 |',
      '| --- | --- | --- |',
      '| 网络 | 交换机 | 2 |',
      '| ^ | 路由器 | 4 |',
      '| 合计 | < | 6 |',
    ].join('\n'));
    expect(table.merges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 1, col: 0, rowSpan: 2, colSpan: 1 }),
        expect.objectContaining({ row: 3, col: 0, rowSpan: 1, colSpan: 2 }),
      ]),
    );
    const grid = mergeCells(table.header, table.rows);
    expect(grid.rows[1][0].vMerge).toBe('restart');
    expect(grid.rows[1][0].rowSpan).toBe(2);
    expect(grid.rows[2][0].vMerge).toBe('continue');
  });
});

describe('Table IR parser: negatives and degradation', () => {
  it('does not treat `a | b` prose or fenced pipe text as a table', () => {
    const md = [
      'a | b',
      '',
      '```',
      '| 层次 | 组件 |',
      '| --- | --- |',
      '| 应用层 | 门户 |',
      '```',
    ].join('\n');
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toEqual([]);
    expect(scan.degraded).toEqual([]);
    expect(parseTableBlock(lines(md), 0)).toBeNull();
    expect(parseManuscript([{ title: 't', markdown: md }]).some((b) => b.kind === 'table')).toBe(false);
    // A prose line containing `a | b` immediately after a table is not a row.
    const table = tableOf('| a | b |\n| --- | --- |\n| 1 | 2 |\n普通段落 a | b');
    expect(table.rows).toEqual([['1', '2']]);
    expect(table.next).toBe(3);
  });

  it('degrades pipe blocks without a separator into readable text (no raw pipe syntax)', () => {
    const md = '| 层次 | 组件 |\n| 应用层 | 门户 |\n\n后续正文。';
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toEqual([]);
    expect(scan.degraded).toHaveLength(1);
    expect(scan.degraded[0].text).toBe('层次  组件\n应用层  门户');
    expect(scan.degraded[0].text).not.toContain('|');
    const blocks = parseManuscript([{ title: 't', markdown: md }]);
    const paragraphs = blocks.filter((b) => b.kind === 'paragraph').map((b) => b.text);
    expect(paragraphs.join('\n')).toContain('层次  组件');
    expect(paragraphs.join('\n')).toContain('后续正文。');
    expect(paragraphs.join('\n')).not.toContain('|');
  });

  it('addBlockAnchors is table-aware: blank lines inside a table do not create orphan anchors', () => {
    const md = [
      '前言。',
      '',
      '表：设备清单',
      '| 设备 | 数量 |',
      '| --- | --- |',
      '',
      '| 交换机 | 2 |',
      '| 路由器 | 4 |',
      '',
      '结尾。',
    ].join('\n');
    const anchored = addBlockAnchors(md, (index) => `blk-${index + 1}`);
    const blocks = parseBlocks(anchored);
    expect(blocks).toHaveLength(3);
    const tableBlock = blocks.find((block) => block.content.includes('交换机'))!;
    expect(tableBlock.content).toContain('| 设备 | 数量 |');
    expect(tableBlock.content).toContain('| 路由器 | 4 |');
    // The table is still one parseable table inside its block.
    expect(parseTableBlock(lines(tableBlock.content), 2)?.rows).toHaveLength(2);
  });

  it('splitTableSegments keeps captions with tables and removes degraded pipes from prose', () => {
    const md = [
      '正文。',
      '',
      '**表：设备清单**',
      '| 设备 | 数量 |',
      '| --- | --- |',
      '| 交换机 | 2 |',
      '',
      '中间正文。',
      '',
      '| 坏表 | 行 |',
      '| 无分隔行 | 行 |',
    ].join('\n');
    const segments = splitTableSegments(md);
    expect(segments.filter((s) => s.kind === 'table')).toHaveLength(1);
    const tableSegment = segments.find((s) => s.kind === 'table');
    expect(tableSegment?.kind).toBe('table');
    if (tableSegment?.kind === 'table') {
      expect(tableSegment.table.caption).toBe('设备清单');
      expect(tableSegment.table.rows).toEqual([['交换机', '2']]);
    }
    const degraded = segments.filter((s) => s.kind === 'degraded');
    expect(degraded).toHaveLength(1);
    if (degraded[0]?.kind === 'degraded') expect(degraded[0].text).not.toContain('|');
  });

  it('normalizeTableMarkdown is opt-in and does not mutate the source string', () => {
    const source = '表：设备\n| 设备 | 数量 |\n| --- |\n| 交换机 | 2 |\n';
    const before = source;
    const fixed = normalizeTableMarkdown(source);
    expect(source).toBe(before);
    expect(fixed).toContain('| 设备 | 数量 |');
    expect(fixed).toMatch(/\| --- \| (?:---|:?---):? \|/);
    expect(fixed).toContain('| 交换机 | 2 |');
  });

  it('reading a legacy fixture leaves its bytes untouched (tolerant parse only)', () => {
    const file = join(__dirname, 'fixtures/table-regression/legacy-quote.md');
    const before = readFileSync(file);
    const text = before.toString('utf8');
    const blocks = parseManuscript([{ title: '资质证明', markdown: text }]);
    const table = blocks.find((b) => b.kind === 'table');
    expect(table?.kind).toBe('table');
    if (table?.kind === 'table') {
      expect(table.header).toEqual(['序号', '应提交材料', '对应条件', '状态']);
      expect(table.rows.length).toBeGreaterThanOrEqual(2);
    }
    // Reading is pure: the file on disk is unchanged and original bytes still equal.
    expect(readFileSync(file).equals(before)).toBe(true);
  });
});

describe('PR #246 review fixes: parser edge cases', () => {
  it('BLOCK-2: single-line compressed header keeps following body rows', () => {
    const md = '| a | b |---|---|\n| 1 | 2 |\n| 3 | 4 |';
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toHaveLength(1);
    expect(scan.tables[0].table.header).toEqual(['a', 'b']);
    expect(scan.tables[0].table.rows).toEqual([['1', '2'], ['3', '4']]);
    expect(scan.degraded).toEqual([]);
    const segments = splitTableSegments(md);
    expect(segments.filter((s) => s.kind === 'table')).toHaveLength(1);
    expect(segments.filter((s) => s.kind === 'degraded')).toHaveLength(0);
    const tableSegment = segments.find((s) => s.kind === 'table');
    if (tableSegment?.kind === 'table') expect(tableSegment.table.rows).toHaveLength(2);
  });

  it('BLOCK-3: 2D colspan+rowspan marks collapse to one continuation spanning the restart width', () => {
    const md = [
      '| A | < | 1 |',
      '| --- | --- | --- |',
      '| ^ | ^ | 2 |',
      '| 3 | 4 | 5 |',
    ].join('\n');
    const table = tableOf(md);
    expect(table.merges).toEqual([{ row: 0, col: 0, rowSpan: 2, colSpan: 2 }]);
    const grid = mergeCells(table.header, table.rows);
    expect(grid.rows[0][0]).toMatchObject({ text: 'A', colSpan: 2, vMerge: 'restart', rowSpan: 2 });
    expect(grid.rows[1][0]).toMatchObject({ text: '', colSpan: 2, vMerge: 'continue' });
    // No colSpan-1 continue cells are emitted for the 2x2 region.
    const continues = grid.rows.flat().filter((cell) => cell.vMerge === 'continue');
    expect(continues).toHaveLength(1);
    expect(continues[0].colSpan).toBe(2);
    expect(grid.rows[1].map((cell) => cell.colSpan)).toEqual([2, 1]);
  });

  it('BLOCK-5: header cells containing -/--/--- are not misread as a compressed separator', () => {
    for (const dash of ['-', '--', '---']) {
      const md = `| 项 | ${dash} |\n| --- | --- |\n| 1 | 2 |`;
      const table = tableOf(md);
      expect(table.header).toEqual(['项', dash]);
      expect(table.rows).toEqual([['1', '2']]);
      expect(table.diagnostics.map((d) => d.code)).not.toContain('SINGLE_LINE');
    }
  });

  it('BLOCK-6: a 4-space indented code block is neither a table nor degraded pipe text', () => {
    const md = [
      '    | a | b |',
      '    | --- | --- |',
      '    | 1 | 2 |',
    ].join('\n');
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toEqual([]);
    expect(scan.degraded).toEqual([]);
    expect(parseManuscript([{ title: 't', markdown: md }]).some((b) => b.kind === 'table')).toBe(false);
    expect(splitTableSegments(md).map((segment) => segment.kind)).toEqual(['markdown']);
  });

  it('no-outer-pipe table keeps body rows containing Chinese sentence punctuation', () => {
    const table = tableOf('名称 | 说明\n--- | ---\n设备 | 第一句。\n数量 | 2');
    expect(table.rows).toEqual([['设备', '第一句。'], ['数量', '2']]);
    expect(table.next).toBe(4);
  });

  it('no-outer-pipe table does not swallow prose after a blank line containing a pipe', () => {
    const table = tableOf('a | b\n--- | ---\n1 | 2\n\n这是正文 a | b 解释。');
    expect(table.rows).toEqual([['1', '2']]);
    expect(table.next).toBe(3);
  });

  it('QUOTED_TABLE / LIST_TABLE diagnostics are emitted once per table', () => {
    const quoted = tableOf('> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n> | 3 | 4 |');
    expect(quoted.diagnostics.filter((d) => d.code === 'QUOTED_TABLE')).toHaveLength(1);
    const listed = tableOf('- 清单\n  | 设备 | 数量 |\n  | --- | --- |\n  | 交换机 | 2 |\n  | 路由器 | 4 |', 1);
    expect(listed.diagnostics.filter((d) => d.code === 'LIST_TABLE')).toHaveLength(1);
    expect(listed.diagnostics.some((d) => (d.code as string) === 'MALFORMED')).toBe(false);
  });

  it('addBlockAnchors strips old anchors inside a table without nesting or duplicating them', () => {
    const md = [
      '前言。',
      '',
      '表：设备清单',
      '| 设备 | 数量 |',
      '| --- | --- |',
      '<!-- block:old-mid -->',
      '| 交换机 | 2 |',
      '| 路由器 | 4 |',
      '',
      '结尾。',
    ].join('\n');
    const anchored = addBlockAnchors(md, (index) => `new-${index + 1}`);
    expect(anchored).not.toContain('old-mid');
    const blocks = parseBlocks(anchored);
    expect(blocks.map((b) => b.id)).toEqual(['new-1', 'new-2', 'new-3']);
    for (const block of blocks) expect(block.content).not.toContain('<!-- block:');
    const tableBlock = blocks.find((block) => block.content.includes('交换机'))!;
    expect(tableBlock.content).toContain('| 路由器 | 4 |');
    expect(parseTableBlock(lines(tableBlock.content), 2)?.rows).toEqual([['交换机', '2'], ['路由器', '4']]);
  });

  it('normalizeTableMarkdown preserves block anchors instead of deleting them', () => {
    const md = [
      '表：设备清单',
      '| 设备 | 数量 |',
      '| --- | --- |',
      '<!-- block:keep-me -->',
      '| 交换机 | 2 |',
    ].join('\n');
    const out = normalizeTableMarkdown(md);
    expect(out).toContain('<!-- block:keep-me -->');
    expect(out).toContain('| 交换机 | 2 |');
  });

describe('PR #246 review round 2 fixes', () => {
  it('BLOCK-7: 4-space list-contained GFM tables are parsed (not rejected as indented code)', () => {
    for (const prefix of ['- 清单', '1. 清单']) {
      const md = [prefix, '    | 设备 | 数量 |', '    | --- | --- |', '    | 交换机 | 2 |'].join('\n');
      const scan = scanMarkdownTables(md);
      expect(scan.tables, prefix).toHaveLength(1);
      expect(scan.degraded).toEqual([]);
      expect(scan.tables[0].table.header).toEqual(['设备', '数量']);
      expect(scan.tables[0].table.rows).toEqual([['交换机', '2']]);
      expect(scan.tables[0].diagnostics.map((d) => d.code)).toContain('LIST_TABLE');
      const blocks = parseManuscript([{ title: 't', markdown: md }]);
      expect(blocks.filter((b) => b.kind === 'table')).toHaveLength(1);
      expect(blocks.filter((b) => b.kind === 'paragraph' && b.text.includes('|'))).toEqual([]);
      expect(splitTableSegments(md).some((segment) => segment.kind === 'table')).toBe(true);
    }
  });

  it('BLOCK-7 negative: standalone 4-space indented code is still not a table', () => {
    const md = ['    | a | b |', '    | --- | --- |', '    | 1 | 2 |'].join('\n');
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toEqual([]);
    expect(scan.degraded).toEqual([]);
    expect(splitTableSegments(md).map((segment) => segment.kind)).toEqual(['markdown']);
  });

  it('BLOCK-8: irregular 2D continuation expands to cover the restart colSpan with no phantom column', () => {
    const md = [
      '| A | < | 1 |',
      '| --- | --- | --- |',
      '| ^ | 2 |',
      '| 3 | 4 | 5 |',
    ].join('\n');
    const table = tableOf(md);
    const grid = mergeCells(table.header, table.rows, table.diagnostics);
    expect(grid.columns).toBe(3);
    expect(grid.rows[1].map((cell) => ({ text: cell.text, colSpan: cell.colSpan, vMerge: cell.vMerge }))).toEqual([
      { text: '', colSpan: 2, vMerge: 'continue' },
      { text: '2', colSpan: 1, vMerge: 'none' },
    ]);
    expect(grid.rows[1].reduce((sum, cell) => sum + cell.colSpan, 0)).toBe(3);
    expect(grid.rows[0][0]).toMatchObject({ text: 'A', colSpan: 2, vMerge: 'restart', rowSpan: 2 });
    expect(table.diagnostics.some((d) => d.code === 'RAGGED_ROW' && d.message.includes('合并续行'))).toBe(true);
    expect(table.merges).toEqual([{ row: 0, col: 0, rowSpan: 2, colSpan: 2 }]);
  });

  it('non-blocking: single-column body row with extra cells folds into one cell', () => {
    const table = tableOf('| 序号 |\n| --- |\n| 1 | 备注 |');
    expect(table.header).toEqual(['序号']);
    expect(table.rows).toEqual([['1 / 备注']]);
    expect(table.merges).toEqual([]);
    expect(table.diagnostics.map((d) => d.code)).toContain('UNESCAPED_PIPE');
  });

  it('non-blocking: adjacent tables without a blank line are not merged into one table', () => {
    const md = [
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '| c | d |',
      '| --- | --- |',
      '| 3 | 4 |',
    ].join('\n');
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toHaveLength(2);
    expect(scan.tables[0].table.rows).toEqual([['1', '2']]);
    expect(scan.tables[1].table.rows).toEqual([['3', '4']]);
    expect(scan.degraded).toEqual([]);
    const blocks = parseManuscript([{ title: 't', markdown: md }]);
    expect(blocks.filter((b) => b.kind === 'table')).toHaveLength(2);
  });
});
});

describe('PR #246 final review fixes', () => {
  const assertGridInvariant = (header: string[], rows: string[][], diagnostics?: any[]) => {
    const grid = mergeCells(header, rows, diagnostics);
    for (const row of grid.rows) {
      expect(row.reduce((sum, cell) => sum + cell.colSpan, 0)).toBe(grid.columns);
    }
    for (let ri = 1; ri < grid.rows.length; ri += 1) {
      let col = 0;
      for (const cell of grid.rows[ri]) {
        const start = col;
        col += cell.colSpan;
        if (cell.vMerge !== 'continue') continue;
        let aboveCol = 0;
        let above: { start: number; cell: (typeof grid.rows)[number][number] } | undefined;
        for (const candidate of grid.rows[ri - 1]) {
          const s = aboveCol;
          aboveCol += candidate.colSpan;
          if (start >= s && start < aboveCol) { above = { start: s, cell: candidate }; break; }
        }
        expect(above, 'continue must have an above cell').toBeTruthy();
        expect(start).toBe(above!.start);
        expect(cell.colSpan).toBe(above!.cell.colSpan);
        expect(['restart', 'continue']).toContain(above!.cell.vMerge);
      }
    }
    return grid;
  };

  it('BLOCK-7 residual: standalone 4-space indented code whose first line looks like a list item is never a table', () => {
    for (const first of ['    - item', '    1. item']) {
      const md = [first, '        | a | b |', '        | --- | --- |', '        | 1 | 2 |'].join('\n');
      const scan = scanMarkdownTables(md);
      expect(scan.tables, first).toEqual([]);
      expect(scan.degraded, first).toEqual([]);
      expect(scan.codeLines.every(Boolean), first).toBe(true);
      expect(splitTableSegments(md).map((segment) => segment.kind)).toEqual(['markdown']);
      const blocks = parseManuscript([{ title: 't', markdown: md }]);
      expect(blocks.some((b) => b.kind === 'table'), first).toBe(false);
      expect(blocks.some((b) => b.kind === 'bullet' || b.kind === 'ordered'), first).toBe(false);
    }
  });

  it('BLOCK-6 regression: active list context does not leak across a fence into 4-space code', () => {
    const md = ['- item', '```', 'code', '```', '    | a | b |', '    | --- | --- |', '    | 1 | 2 |'].join('\n');
    const scan = scanMarkdownTables(md);
    expect(scan.tables).toEqual([]);
    expect(scan.degraded).toEqual([]);
    expect(scan.codeLines.slice(1)).toEqual([true, true, true, true, true, true]);
    expect(splitTableSegments(md).map((segment) => segment.kind)).toEqual(['markdown']);
    const blocks = parseManuscript([{ title: 't', markdown: md }]);
    expect(blocks.some((b) => b.kind === 'table')).toBe(false);
    const paragraphs = blocks.filter((b) => b.kind === 'paragraph').map((b) => b.text).join('\n');
    expect(paragraphs).toContain('| a | b |');
    expect(paragraphs).not.toContain('a  b');
  });

  it('BLOCK-8 residual: shifted ^ folds into the restart range with full-width continue and diagnostic', () => {
    const table = tableOf('| A | < | 1 |\n| --- | --- | --- |\n| 2 | ^ | 3 |\n| 4 | 5 | 6 |');
    const grid = assertGridInvariant(table.header, table.rows, table.diagnostics);
    expect(grid.columns).toBe(3);
    expect(grid.rows[0][0]).toMatchObject({ text: 'A / 2', colSpan: 2, vMerge: 'restart', rowSpan: 2 });
    expect(grid.rows[1].map((cell) => ({ text: cell.text, colSpan: cell.colSpan, vMerge: cell.vMerge }))).toEqual([
      { text: '', colSpan: 2, vMerge: 'continue' },
      { text: '3', colSpan: 1, vMerge: 'none' },
    ]);
    expect(table.diagnostics.map((d) => d.code)).toContain('RAGGED_ROW');
  });

  it('BLOCK-8 residual: overflow after continuation expansion stays within grid columns with diagnostics', () => {
    for (const third of ['3', '3 | 4']) {
      const md = `| A | < | 1 |\n| --- | --- | --- |\n| ^ | 2 | ${third} |\n| 4 | 5 | 6 |`;
      const table = tableOf(md);
      const grid = assertGridInvariant(table.header, table.rows, table.diagnostics);
      expect(grid.columns).toBe(3);
      expect(grid.rows.flatMap((row) => row).every((cell) => cell.colSpan > 0)).toBe(true);
      expect(grid.rows[0][0].text).toContain('2');
      expect(table.diagnostics.map((d) => d.code)).toContain('RAGGED_ROW');
    }
  });

  it('BLOCK-8 residual: two restarts with ^ | ^ keeps both continuations; four ^ is clean', () => {
    const headerMd = '| A | < | B | < |\n| --- | --- | --- | --- |';
    const two = tableOf(`${headerMd}\n| ^ | ^ |\n| 1 | 2 | 3 | 4 |`);
    const gridTwo = assertGridInvariant(two.header, two.rows, two.diagnostics);
    expect(gridTwo.columns).toBe(4);
    expect(gridTwo.rows[0].map((c) => ({ t: c.text, cs: c.colSpan, vm: c.vMerge, rs: c.rowSpan }))).toEqual([
      { t: 'A', cs: 2, vm: 'restart', rs: 2 },
      { t: 'B', cs: 2, vm: 'restart', rs: 2 },
    ]);
    expect(gridTwo.rows[1].map((c) => ({ cs: c.colSpan, vm: c.vMerge }))).toEqual([
      { cs: 2, vm: 'continue' },
      { cs: 2, vm: 'continue' },
    ]);
    expect(two.diagnostics.map((d) => d.code)).toContain('RAGGED_ROW');

    const four = tableOf(`${headerMd}\n| ^ | ^ | ^ | ^ |\n| 1 | 2 | 3 | 4 |`);
    const gridFour = assertGridInvariant(four.header, four.rows, four.diagnostics);
    expect(gridFour.rows[1].map((c) => ({ cs: c.colSpan, vm: c.vMerge }))).toEqual([
      { cs: 2, vm: 'continue' },
      { cs: 2, vm: 'continue' },
    ]);
    expect(four.diagnostics.map((d) => d.code)).not.toContain('RAGGED_ROW');
  });
});

describe('PR #246 BLOCK-10: body horizontal < combined with ^', () => {
  const invariant = (header: string[], rows: string[][], diagnostics?: any[]) => {
    const grid = mergeCells(header, rows, diagnostics);
    for (const row of grid.rows) expect(row.reduce((sum, c) => sum + c.colSpan, 0)).toBe(grid.columns);
    for (let ri = 1; ri < grid.rows.length; ri += 1) {
      let col = 0;
      for (const cell of grid.rows[ri]) {
        const start = col;
        col += cell.colSpan;
        if (cell.vMerge !== 'continue') continue;
        let aboveCol = 0;
        let above: { start: number; cell: (typeof grid.rows)[number][number] } | undefined;
        for (const candidate of grid.rows[ri - 1]) {
          const s = aboveCol;
          aboveCol += candidate.colSpan;
          if (start >= s && start < aboveCol) { above = { start: s, cell: candidate }; break; }
        }
        expect(above).toBeTruthy();
        expect(start).toBe(above!.start);
        expect(cell.colSpan).toBe(above!.cell.colSpan);
        expect(['restart', 'continue']).toContain(above!.cell.vMerge);
      }
    }
    return grid;
  };

  it('M1: body < crossing header < boundary + ^ remains an aligned full-width continue', () => {
    const table = tableOf('| 甲 | 乙 | < |\n| --- | --- | --- |\n| 1 | < | ^ |\n| 2 | 3 | 4 |');
    const grid = invariant(table.header, table.rows, table.diagnostics);
    expect(grid.columns).toBe(3);
    expect(grid.rows[0].map((c) => ({ t: c.text, cs: c.colSpan, vm: c.vMerge, rs: c.rowSpan }))).toEqual([
      { t: '甲', cs: 1, vm: 'none', rs: 1 },
      { t: '乙', cs: 2, vm: 'restart', rs: 2 },
    ]);
    expect(grid.rows[1].map((c) => ({ t: c.text, cs: c.colSpan, vm: c.vMerge }))).toEqual([
      { t: '1', cs: 1, vm: 'none' },
      { t: '', cs: 2, vm: 'continue' },
    ]);
    expect(grid.rows[2].map((c) => c.text)).toEqual(['2', '3', '4']);
    expect(table.merges).toEqual([{ row: 0, col: 1, rowSpan: 2, colSpan: 2 }]);
    expect(table.diagnostics.map((d) => d.code)).toContain('RAGGED_ROW');
  });

  it('M2: body < crossing into a header restart range + ^ splits cleanly and keeps 丙 column', () => {
    const table = tableOf('| 甲 | 乙 | < | 丙 |\n| --- | --- | --- | --- |\n| 1 | < | ^ |\n| 2 | 3 | 4 | 5 |');
    const grid = invariant(table.header, table.rows, table.diagnostics);
    expect(grid.columns).toBe(4);
    expect(grid.rows[0].map((c) => ({ t: c.text, cs: c.colSpan, vm: c.vMerge, rs: c.rowSpan }))).toEqual([
      { t: '甲', cs: 1, vm: 'none', rs: 1 },
      { t: '乙', cs: 2, vm: 'restart', rs: 2 },
      { t: '丙', cs: 1, vm: 'none', rs: 1 },
    ]);
    expect(grid.rows[1].map((c) => ({ t: c.text, cs: c.colSpan, vm: c.vMerge }))).toEqual([
      { t: '1', cs: 1, vm: 'none' },
      { t: '', cs: 2, vm: 'continue' },
      { t: '', cs: 1, vm: 'none' },
    ]);
    expect(grid.rows[2].map((c) => c.text)).toEqual(['2', '3', '4', '5']);
    expect(table.merges).toEqual([{ row: 0, col: 1, rowSpan: 2, colSpan: 2 }]);
    expect(table.diagnostics.map((d) => d.code)).toContain('RAGGED_ROW');
  });
});
