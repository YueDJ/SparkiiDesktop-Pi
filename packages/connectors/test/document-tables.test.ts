import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  VerticalMergeType,
} from 'docx';
import {
  parseDocument,
  htmlToMarkdown,
  xlsxToMarkdown,
  PDF_TABLE_UNSUPPORTED_WARNING,
} from '../src/document/index.js';

type Block = Paragraph | Table;

function tmpFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'doc-tables-'));
  return join(dir, name);
}

function cell(text: string, opts: Partial<ConstructorParameters<typeof TableCell>[0]> = {}) {
  return new TableCell({ children: [new Paragraph({ children: [new TextRun(text)] })], ...opts });
}

async function writeDocx(blocks: Block[]): Promise<string> {
  const doc = new Document({ sections: [{ children: blocks }] });
  const buf = await Packer.toBuffer(doc);
  const path = tmpFile('sample.docx');
  writeFileSync(path, buf);
  return path;
}

async function writeXlsx(sheets: Array<{ name: string; rows: unknown[][]; merges?: unknown[] }>): Promise<string> {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  for (const sheet of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(sheet.rows);
    if (sheet.merges) ws['!merges'] = sheet.merges as never;
    XLSX.utils.book_append_sheet(wb, ws, sheet.name);
  }
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const path = tmpFile('sample.xlsx');
  writeFileSync(path, buf);
  return path;
}

describe('parseDocument docx tables', () => {
  it('keeps table structure as a GFM table in document order', async () => {
    const path = await writeDocx([
      new Paragraph('投标须知前附表'),
      new Table({
        rows: [
          new TableRow({ children: [cell('项目'), cell('分值'), cell('说明')] }),
          new TableRow({ children: [cell('报价'), cell('30'), cell('含税')] }),
          new TableRow({ children: [cell('工期'), cell('20'), cell('日历天')] }),
        ],
      }),
      new Paragraph('以上为评分表'),
    ]);

    const parsed = await parseDocument(path);
    expect(parsed.kind).toBe('docx');
    expect(parsed.engine).toBe('native');
    expect(parsed.meta.fileName).toBe('sample.docx');
    expect(parsed.text).toContain('| 项目 | 分值 | 说明 |');
    expect(parsed.text).toContain('| --- | --- | --- |');
    expect(parsed.text).toContain('| 报价 | 30 | 含税 |');
    expect(parsed.text).toContain('| 工期 | 20 | 日历天 |');
    expect(parsed.text.indexOf('投标须知前附表')).toBeLessThan(parsed.text.indexOf('| 项目 |'));
    expect(parsed.text.indexOf('| 工期 | 20 | 日历天 |')).toBeLessThan(
      parsed.text.indexOf('以上为评分表'),
    );
  });

  it('preserves col/row span semantics with < / ^ markers without losing text', async () => {
    const path = await writeDocx([
      new Table({
        rows: [
          new TableRow({ children: [cell('合并表头', { columnSpan: 2 }), cell('C1')] }),
          new TableRow({ children: [cell('A2'), cell('B2'), cell('C2')] }),
        ],
      }),
      new Table({
        rows: [
          new TableRow({ children: [cell('纵向', { verticalMerge: VerticalMergeType.RESTART }), cell('X')] }),
          new TableRow({ children: [cell('', { verticalMerge: VerticalMergeType.CONTINUE }), cell('Y')] }),
        ],
      }),
    ]);

    const text = (await parseDocument(path)).text;
    expect(text).toContain('| 合并表头 | < | C1 |');
    expect(text).toContain('| A2 | B2 | C2 |');
    expect(text).toContain('| 纵向 | X |');
    expect(text).toContain('| ^ | Y |');
  });

  it('stays equivalent to extractRawText when the docx has no table', async () => {
    const path = await writeDocx([
      new Paragraph('第一段：合同总价 100 万元。'),
      new Paragraph('第二段：工期 30 日历天。'),
    ]);
    const mammoth = await import('mammoth');
    const { readFileSync } = await import('node:fs');
    const raw = await mammoth.extractRawText({ buffer: readFileSync(path) });
    const text = (await parseDocument(path)).text;
    expect(text).toBe(raw.value);
    expect(text).not.toContain('|');
  });

  it('degrades a nested table to text instead of nesting GFM tables', async () => {
    const nested = new Table({
      rows: [
        new TableRow({ children: [cell('子项'), cell('金额')] }),
        new TableRow({ children: [cell('人工'), cell('10')] }),
      ],
    });
    const path = await writeDocx([
      new Table({
        rows: [
          new TableRow({ children: [cell('项目'), cell('明细')] }),
          new TableRow({ children: [cell('报价'), new TableCell({ children: [nested] })] }),
        ],
      }),
    ]);
    const text = (await parseDocument(path)).text;
    expect(text).toContain('| 项目 | 明细 |');
    expect(text).toContain('报价 | 子项 / 金额<br>人工 / 10');
    expect(text).not.toContain('\\|');
  });

  it('keeps heading, list and table order in one document', async () => {
    const path = await writeDocx([
      new Paragraph({ text: '第三章 评标办法', heading: HeadingLevel.HEADING_1 }),
      new Paragraph({ text: '报价不得高于最高限价。', bullet: { level: 0 } }),
      new Table({ rows: [new TableRow({ children: [cell('甲'), cell('乙')] }), new TableRow({ children: [cell('1'), cell('2')] })] }),
      new Paragraph('表后说明。'),
    ]);
    const text = (await parseDocument(path)).text;
    const order = ['# 第三章 评标办法', '- 报价不得高于最高限价。', '| 甲 | 乙 |', '表后说明。'].map((part) =>
      text.indexOf(part),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('keeps caption text when an html table has one (normalized with 表： prefix)', () => {
    const md = htmlToMarkdown('<table><caption>评分说明</caption><tr><td>甲</td></tr><tr><td>1</td></tr></table>');
    expect(md).toContain('表：评分说明');
    expect(md).toContain('| 甲 |');
  });

  it('encodes a 2D rowspan+colspan merge with canonical < / ^ markers', () => {
    const md = htmlToMarkdown(
      '<table><tr><td rowspan="2" colspan="2">A</td><td>1</td></tr><tr><td>2</td></tr><tr><td>3</td><td>4</td><td>5</td></tr></table>',
    );
    expect(md).toContain('| A | < | 1 |');
    expect(md).toContain('| ^ | ^ | 2 |');
    expect(md).toContain('| 3 | 4 | 5 |');
  });

  it('declares PDF table structure unsupported instead of faking tables', () => {
    expect(PDF_TABLE_UNSUPPORTED_WARNING).toContain('PDF');
    expect(PDF_TABLE_UNSUPPORTED_WARNING).toContain('表格');
  });
});

describe('parseDocument xlsx tables', () => {
  it('renders one markdown table per sheet with the sheet name heading', async () => {
    const path = await writeXlsx([
      {
        name: '评分表',
        rows: [
          ['评分项', '分值', '说明'],
          ['报价得分', 30, '含税总价'],
          ['工期得分', 20, ''],
        ],
      },
      {
        name: '报价表',
        rows: [
          ['名称', '单价'],
          ['设备 A', 1200],
        ],
      },
    ]);

    const parsed = await parseDocument(path);
    expect(parsed.kind).toBe('xlsx');
    expect(parsed.engine).toBe('native');
    expect(parsed.meta).toEqual({ fileName: 'sample.xlsx' });
    expect(parsed.text).toContain('## 评分表');
    expect(parsed.text).toContain('| 评分项 | 分值 | 说明 |');
    expect(parsed.text).toContain('| 报价得分 | 30 | 含税总价 |');
    expect(parsed.text).toContain('| 工期得分 | 20 |  |');
    expect(parsed.text).toContain('## 报价表');
    expect(parsed.text).toContain('| 设备 A | 1200 |');
    expect(parsed.text.indexOf('## 评分表')).toBeLessThan(parsed.text.indexOf('## 报价表'));
  });

  it('preserves merged cells with < / ^ markers and keeps every cell', async () => {
    const path = await writeXlsx([
      {
        name: '合并',
        rows: [
          ['评分办法', '', ''],
          ['项目', '分值', '说明'],
          ['报价', 30, '含税'],
        ],
        merges: [{ s: { r: 0, c: 0 }, e: { r: 0, c: 2 } }],
      },
    ]);

    const text = (await parseDocument(path)).text;
    expect(text).toContain('| 评分办法 | < | < |');
    expect(text).toContain('| 项目 | 分值 | 说明 |');
    expect(text).toContain('| 报价 | 30 | 含税 |');
  });

  it('serves the document-read.ts path through xlsxToMarkdown identically', async () => {
    const path = await writeXlsx([
      { name: 'Sheet1', rows: [['a', 'b'], ['c', 'd']] },
    ]);
    expect(await xlsxToMarkdown(path)).toBe((await parseDocument(path)).text);
  });

  it('does not lose a sheet that only holds a single row', async () => {
    const path = await writeXlsx([{ name: '单行', rows: [['仅一行']] }]);
    const text = (await parseDocument(path)).text;
    expect(text).toContain('## 单行');
    expect(text).toContain('| 仅一行 |');
  });

  it('writes formula results and trims empty trailing columns', async () => {
    const path = await writeXlsx([
      {
        name: '合计',
        rows: [
          ['项目', '数量', '单价', '合计', ''],
          ['设备 A', 2, 1200, null, ''],
        ],
      },
    ]);
    // 现场写入公式，确保导出的是计算值而不是 "=C2*B2" 这种原文
    const XLSX = await import('xlsx');
    const wb = XLSX.readFile(path);
    const ws = wb.Sheets['合计'];
    ws.D2 = { t: 'n', f: 'B2*C2', v: 2400, w: '2400' };
    XLSX.writeFile(wb, path, { bookType: 'xlsx' });

    const text = (await parseDocument(path)).text;
    expect(text).toContain('| 项目 | 数量 | 单价 | 合计 |');
    expect(text).toContain('| 设备 A | 2 | 1200 | 2400 |');
    expect(text).not.toContain('|  |');
    expect(text).not.toContain('=B2*C2');
  });
});
