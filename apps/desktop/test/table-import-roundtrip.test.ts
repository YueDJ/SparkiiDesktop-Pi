/**
 * item 371 workstream B: import → shared Table IR → export roundtrip.
 *
 * Builds a real DOCX (merged header + vertical merge + <br> cell) and a real
 * multi-sheet XLSX (one single-column sheet) in a temp directory, parses them
 * through the connectors pipeline, then exports with compileDocx.
 */
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  Document,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  VerticalMergeType,
} from 'docx';
import { htmlToMarkdown, parseDocument } from '@sparkii/connectors';
import { compileDocx, parseManuscript } from '../electron/main/security/docx-compile-service.js';
import { tableWith } from './docx-xml.js';
import { zipText } from './zip-entry.js';

function cell(children: Array<Paragraph | Table> | string, opts: Partial<ConstructorParameters<typeof TableCell>[0]> = {}) {
  const content = typeof children === 'string'
    ? [new Paragraph({ children: [new TextRun(children)] })]
    : children;
  return new TableCell({ children: content as any, ...opts });
}

function tempFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'table-roundtrip-'));
  return join(dir, name);
}

describe('DOCX/XLSX import → parseManuscript → compileDocx roundtrip', () => {
  it('preserves merged header / vertical merge / <br> cells end to end', async () => {
    const doc = new Document({
      sections: [{
        children: [
          new Table({
            rows: [
              new TableRow({
                children: [
                  cell('报价说明', { columnSpan: 2 }),
                  cell('备注'),
                ],
              }),
              new TableRow({
                children: [
                  cell('项目'),
                  cell('金额'),
                  cell('说明'),
                ],
              }),
              new TableRow({
                children: [
                  cell('人工'),
                  cell([
                    new Paragraph({
                      children: [
                        new TextRun('第一段'),
                        new TextRun({ text: '', break: 1 }),
                        new TextRun('第二段'),
                      ],
                    }),
                  ]),
                  cell('含税'),
                ],
              }),
            ],
          }),
          new Paragraph('表格之后正文。'),
          new Table({
            rows: [
              new TableRow({
                children: [
                  cell('分组', { verticalMerge: VerticalMergeType.RESTART }),
                  cell('设备'),
                ],
              }),
              new TableRow({
                children: [
                  cell('', { verticalMerge: VerticalMergeType.CONTINUE }),
                  cell('交换机'),
                ],
              }),
            ],
          }),
        ],
      }],
    });
    const path = tempFile('merged-br.docx');
    writeFileSync(path, await Packer.toBuffer(doc));
    const beforeBytes = readFileSync(path);

    const parsed = await parseDocument(path);
    expect(parsed.kind).toBe('docx');
    expect(parsed.text).toContain('| 报价说明 | < | 备注 |');
    expect(parsed.text).toContain('第一段<br>第二段');
    expect(parsed.text).toContain('| ^ | 交换机 |');

    // Tolerant read must not modify the source file.
    expect(readFileSync(path).equals(beforeBytes)).toBe(true);

    const blocks = parseManuscript([{ title: '技术方案', markdown: parsed.text }]);
    expect(blocks.filter((b) => b.kind === 'table')).toHaveLength(2);

    const r = await compileDocx([{ title: '技术方案', markdown: parsed.text }], [], '测试投标文件');
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    const mergedTable = tableWith(xml, '报价说明');
    expect(mergedTable).toContain('<w:tbl>');
    expect(mergedTable).toContain('<w:gridSpan w:val="2"/>');
    expect(mergedTable).toContain('<w:br/>');
    expect(mergedTable).toContain('第一段');
    expect(mergedTable).toContain('第二段');
    expect(mergedTable).not.toContain('&lt;br');
    expect(mergedTable).not.toContain('&lt;');
    const verticalTable = tableWith(xml, '交换机');
    expect(verticalTable).toContain('<w:vMerge w:val="restart"/>');
    expect(verticalTable).toContain('<w:vMerge w:val="continue"/>');
    // No raw markdown pipes / < / ^ markers leaked into printed text.
    const printed = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('|');
    expect(printed).not.toContain('| --- |');
    expect(printed).not.toContain('<br>');
    expect(printed).not.toMatch(/(?:^|\|)\s*[<>^]\s*(?:\||$)/);
  });

  it('2D merged XLSX + HTML tables roundtrip into docx without colSpan-1 continue cells', async () => {
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['分组', '', '1'],
      ['', '', '2'],
      ['3', '4', '5'],
    ]);
    ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 1, c: 1 } }] as never;
    XLSX.utils.book_append_sheet(wb, ws, '二维合并');
    const path = tempFile('merge2d.xlsx');
    writeFileSync(path, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

    const parsed = await parseDocument(path);
    expect(parsed.text).toContain('| 分组 | < | 1 |');
    expect(parsed.text).toContain('| ^ | ^ | 2 |');
    const blocks = parseManuscript([{ title: '二维合并', markdown: parsed.text }]);
    const tableBlock = blocks.find((b) => b.kind === 'table');
    expect(tableBlock?.kind).toBe('table');
    if (tableBlock?.kind === 'table') {
      expect(tableBlock.merges).toEqual([{ row: 0, col: 0, rowSpan: 2, colSpan: 2 }]);
    }
    const r = await compileDocx([{ title: '二维合并', markdown: parsed.text }], [], '测试投标文件');
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    const tableXml = tableWith(xml, '分组');
    expect(tableXml).toContain('<w:gridSpan w:val="2"/>');
    expect(tableXml).toContain('<w:vMerge w:val="restart"/>');
    const continueCells = [...tableXml.matchAll(/<w:tc>[\s\S]*?<w:vMerge w:val="continue"[\s\S]*?<\/w:tc>/g)].map((m) => m[0]);
    expect(continueCells.length).toBeGreaterThan(0);
    for (const cell of continueCells) expect(cell).toContain('<w:gridSpan w:val="2"/>');

    const htmlMd = htmlToMarkdown(
      '<table><tr><td rowspan="2" colspan="2">A</td><td>1</td></tr><tr><td>2</td></tr><tr><td>3</td><td>4</td><td>5</td></tr></table>',
    );
    const htmlBlocks = parseManuscript([{ title: 'html', markdown: htmlMd }]);
    const htmlTable = htmlBlocks.find((b) => b.kind === 'table');
    expect(htmlTable?.kind).toBe('table');
    if (htmlTable?.kind === 'table') {
      expect(htmlTable.merges).toEqual([{ row: 0, col: 0, rowSpan: 2, colSpan: 2 }]);
    }
  });

  it('multi-sheet XLSX keeps a single-column sheet as a real table', async () => {
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['设备', '数量'],
      ['交换机', 2],
    ]), '设备表');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['单列项'],
      ['仅一项'],
    ]), '单列表');
    const path = tempFile('multi.xlsx');
    writeFileSync(path, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

    const parsed = await parseDocument(path);
    expect(parsed.text).toContain('## 设备表');
    expect(parsed.text).toContain('## 单列表');
    expect(parsed.text).toContain('| 单列项 |');
    expect(parsed.text).toContain('| 仅一项 |');

    const blocks = parseManuscript([{ title: '报价', markdown: parsed.text }]);
    expect(blocks.filter((b) => b.kind === 'table')).toHaveLength(2);

    const r = await compileDocx([{ title: '报价', markdown: parsed.text }], [], '测试投标文件');
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    const single = tableWith(xml, '单列项');
    expect(single).toContain('<w:tbl>');
    expect(single).toContain('仅一项');
    expect(single).not.toContain('| 单列项 |');
  });
});
