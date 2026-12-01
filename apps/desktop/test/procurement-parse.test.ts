import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import { extractPlanNo, parseCsv, parsePlanTable, parseFactTable, parseXlsxBuffer, rowsFromSheet, rowsFromWorkbook } from '../agents/procurement-review/engine/parse.js';

const here = dirname(fileURLToPath(import.meta.url));

function xlsxArrayBuffer(workbook: XLSX.WorkBook): ArrayBuffer {
  return XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

describe('parse tables', () => {
  it('parseCsv reads a header row', () => {
    const rows = parseCsv('物资编码,物资名称,申请数量\nRM-001,烟煤,2800\n');
    expect(rows[0]).toMatchObject({ 物资编码: 'RM-001', 物资名称: '烟煤', 申请数量: '2800' });
  });

  it('maps Chinese headers to plan lines', () => {
    const lines = parsePlanTable([
      { 物资编码: 'RM-001', 物资名称: '烟煤', 申请数量: '2800', 单位: '吨', 预估单价: '920' },
    ], 'upload');
    expect(lines[0]).toMatchObject({ code: 'RM-001', name: '烟煤', qty: 2800, unitPrice: 920 });
  });

  it('extracts planNo from 计划单号 / planNo', () => {
    expect(extractPlanNo([{ 计划单号: 'PR-202609-01', 物资编码: 'RM-001' }])).toBe('PR-202609-01');
    expect(extractPlanNo([{ planNo: 'P-9', 物资编码: 'RM-001' }])).toBe('P-9');
    expect(extractPlanNo([{ 物资编码: 'RM-001' }])).toBe(null);
  });

  it('parses fixtures/plan.csv', () => {
    const text = readFileSync(join(here, '../agents/procurement-review/fixtures/plan.csv'), 'utf8');
    const lines = parsePlanTable(parseCsv(text), 'upload');
    expect(lines.map((l) => l.code)).toEqual(['RM-001', 'RM-014', 'SP-203', 'RM-008']);
    expect(lines[0].id).toBe('plan-1');
  });

  it('gives unique plan ids when two rows share a material code', () => {
    const lines = parsePlanTable([
      { 物资编码: 'RM-001', 物资名称: '烟煤', 申请数量: '1' },
      { 物资编码: 'RM-001', 物资名称: '烟煤B', 申请数量: '2' },
    ], 'upload');
    expect(lines.map((l) => l.id)).toEqual(['plan-1', 'plan-2']);
    expect(lines.map((l) => l.code)).toEqual(['RM-001', 'RM-001']);
  });

  it('maps stock / usage / deals / transit aliases', () => {
    expect(parseFactTable('stock', [{ 物资编码: 'RM-001', 库存数量: '4200', 快照日期: '2026-09-13' }], 'pull')[0]).toMatchObject({
      code: 'RM-001', qty: 4200, asOf: '2026-09-13', source: 'pull',
    });
    expect(parseFactTable('usage', [{ 编码: 'RM-001', 领用数量: '2100', 天数: '90' }], 'upload')[0].qty).toBe(2100);
    expect(parseFactTable('deals', [{ 物资编码: 'RM-001', 单价: '780', 成交日期: '2026-01-01' }], 'upload')[0].unitPrice).toBe(780);
    expect(parseFactTable('transit', [{ 物资编码: 'SP-203', 数量: '36', 单号: 'PO-883', 日期: '2026-09-02' }], 'upload')[0].ref).toBe('PO-883');
  });

  it('skips fact rows with no code', () => {
    expect(parseFactTable('stock', [{ 物资名称: '烟煤', 库存数量: '1', 快照日期: '2026-09-13' }], 'upload')).toEqual([]);
  });

  it('parseXlsxBuffer returns [] for a sheetless or empty workbook', () => {
    expect(rowsFromWorkbook({ SheetNames: [], Sheets: {} })).toEqual([]);
    const empty = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(empty, XLSX.utils.aoa_to_sheet([]), 'Empty');
    expect(parseXlsxBuffer(xlsxArrayBuffer(empty))).toEqual([]);
  });

  it('parseXlsxBuffer reads the first sheet of a tiny workbook', () => {
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([
      ['物资编码', '物资名称', '申请数量'],
      ['RM-001', '烟煤', 2800],
    ]);
    XLSX.utils.book_append_sheet(workbook, sheet, '计划');
    const rows = parseXlsxBuffer(xlsxArrayBuffer(workbook));
    expect(rows[0]).toMatchObject({ 物资编码: 'RM-001', 物资名称: '烟煤', 申请数量: '2800' });
  });
});

/**
 * F4（P1-12）：新路径（直接遍历 sheet rows）与旧路径（AOA→CSV→`parseCsv`
 * 三重物化）必须逐行一致 —— `parse.ts` 的输出行对象被 evaluation 与导出共用，
 * 形状或取值一变，整条审核链的结论就跟着变。
 *
 * 旧路径在这里原样复刻（`legacyAoaToCsv` + 导出的 `parseCsv`），当对拍基准。
 */
function legacyAoaToCsv(aoa: unknown[][]): string {
  return aoa
    .map((row) => row
      .map((cell) => {
        const value = cell == null ? '' : String(cell);
        return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
      })
      .join(','))
    .join('\n');
}

function legacyRows(workbook: XLSX.WorkBook): Record<string, string>[] {
  const name = workbook.SheetNames[0];
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[name], { header: 1, defval: '' });
  if (aoa.length === 0) return [];
  return parseCsv(legacyAoaToCsv(aoa));
}

/** 真实表里会遇到的脏值：中英文、数字、前导零、引号、逗号、空单元格、缺列、前后空格。 */
function dirtyWorkbook(): XLSX.WorkBook {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([
    ['物资编码', '物资名称', '申请数量', '预估单价', '备注'],
    ['RM-001', '烟煤', 2800, 920.5, '含"引号"的备注'],
    ['007', 'A,B 型钢材', '1,200', '', '前后 空格 '],
    ['', '', '', ''],
    ['SP-203', '轴承', 36, 15, ''],
    ['RM-008', '机油', 12],
  ]);
  XLSX.utils.book_append_sheet(workbook, sheet, '计划');
  return workbook;
}

describe('F4 新旧解析路径逐行一致', () => {
  it('直接遍历 sheet rows 与旧 AOA→CSV→parseCsv 结果完全相同', () => {
    const workbook = dirtyWorkbook();
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const next = rowsFromSheet(sheet);
    const legacy = legacyRows(workbook);
    expect(next).toEqual(legacy);
    // 行数、键集、原始值都对齐（不只是"长度相等"）。
    expect(next.map((row) => Object.keys(row))).toEqual(legacy.map((row) => Object.keys(row)));
    expect(next.map((row) => Object.values(row))).toEqual(legacy.map((row) => Object.values(row)));
  });

  it('字节入口（parseXlsxBuffer）与旧路径逐行一致，喂给 evaluation 的 plan 行也一致', () => {
    const workbook = dirtyWorkbook();
    const bytes = xlsxArrayBuffer(workbook);
    const next = parseXlsxBuffer(bytes);
    expect(next).toEqual(legacyRows(workbook));
    expect(parsePlanTable(next, 'upload')).toEqual(parsePlanTable(legacyRows(workbook), 'upload'));
  });

  it('空表 / 只有表头 / 缺表时两条路径都不产出行', () => {
    const headerOnly = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(headerOnly, XLSX.utils.aoa_to_sheet([['物资编码']]), '计划');
    expect(parseXlsxBuffer(xlsxArrayBuffer(headerOnly))).toEqual([]);
    expect(legacyRows(headerOnly)).toEqual([]);
    const empty = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(empty, XLSX.utils.aoa_to_sheet([]), 'Empty');
    expect(parseXlsxBuffer(xlsxArrayBuffer(empty))).toEqual(legacyRows(empty));
  });
});
