import * as XLSX from 'xlsx';
import type { FactTables, PlanLine, SourceKind } from './types.js';

function normalizeKey(key: string): string {
  return key.replace(/\s/g, '').toLowerCase();
}

function findValue(row: Record<string, string>, aliases: string[]): string | undefined {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(row)) {
    normalized.set(normalizeKey(key), value);
  }
  for (const alias of aliases) {
    const value = normalized.get(normalizeKey(alias));
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

function parseNum(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  const n = Number(value.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

export function parseCsv(text: string): Record<string, string>[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return [];
  const headers = parseCsvLine(lines[0]);
  const rows: Record<string, string>[] = [];
  for (let i = 1; i < lines.length; i++) {
    const values = parseCsvLine(lines[i]);
    const row: Record<string, string> = {};
    headers.forEach((header, index) => {
      row[header] = values[index] ?? '';
    });
    rows.push(row);
  }
  return rows;
}

/** 与旧 AOA→CSV→`parseCsv` 完全一致的行值归一化（`null`/`undefined` → 空串）。 */
function cellText(cell: unknown): string {
  return cell == null ? '' : String(cell);
}

/**
 * F4（P1-12）：直接遍历 sheet 的行，产出 `Record<表头, 值>`。
 *
 * 旧路径是 AOA（`sheet_to_json`）→ CSV 字符串（`aoaToCsv`）→ 逐行 `parseCsv`：
 * 同一张表被物化三次（两次全量字符串拼接 + 一次重新切分）。这里一步到位：
 * 第 0 行当表头，其余行按下标取值，**行对象形状与旧路径逐行等价**（见
 * `procurement-parse.test.ts` 的"新旧路径逐行一致"对拍）。
 *
 * 唯一的差别是旧路径的**缺陷**：CSV 中间层按换行切分，单元格里含换行的行会被
 * 拆成两条垃圾行（表头含换行则整张表错位）。新路径不再有这个问题。
 */
export function rowsFromSheet(sheet: XLSX.WorkSheet): Record<string, string>[] {
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
  if (aoa.length === 0) return [];
  const headers = (aoa[0] ?? []).map(cellText);
  const rows: Record<string, string>[] = [];
  for (let i = 1; i < aoa.length; i++) {
    const values = aoa[i] ?? [];
    // 旧路径的 `parseCsv` 按行过滤：序列化成空串的 AOA 行（`[]` / 单个空白单元格）被丢弃。
    if (values.length <= 1 && cellText(values[0]).trim() === '') continue;
    const row: Record<string, string> = {};
    headers.forEach((header, index) => {
      row[header] = cellText(values[index]);
    });
    rows.push(row);
  }
  return rows;
}

export function rowsFromWorkbook(workbook: {
  SheetNames?: string[];
  Sheets?: Record<string, XLSX.WorkSheet | undefined>;
}): Record<string, string>[] {
  const name = workbook.SheetNames?.[0];
  if (!name) return [];
  const sheet = workbook.Sheets?.[name];
  if (!sheet) return [];
  return rowsFromSheet(sheet);
}

/** 合法的 Excel 容器：xlsx 是 ZIP（PK），旧 xls 是 OLE 复合文档。 */
function isWorkbookContainer(buf: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 4) return false;
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  const isOle = bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
  return isZip || isOle;
}

/** 字节 → 行（worker 与 renderer 内退路共用同一份实现）。 */
export function parseXlsxBuffer(buf: ArrayBuffer): Record<string, string>[] {
  if (!isWorkbookContainer(buf)) throw new Error('文件不是有效的 Excel 工作簿');
  try {
    return rowsFromWorkbook(XLSX.read(buf, { type: 'array' }));
  } catch (error) {
    throw new Error(error instanceof Error && error.message ? `工作簿读取失败：${error.message}` : '工作簿读取失败');
  }
}

export function extractPlanNo(rows: Record<string, string>[]): string | null {
  for (const row of rows) {
    const value = findValue(row, ['计划单号', '计划编号', 'planNo']);
    if (value) return value.trim();
  }
  return null;
}

export function parsePlanTable(rows: Record<string, string>[], _source: SourceKind): PlanLine[] {
  return rows.map((row, index) => {
    const code = findValue(row, ['物资编码', '编码', 'code']) ?? null;
    const name = findValue(row, ['物资名称', '名称', 'name']) ?? '';
    return {
      id: `plan-${index + 1}`,
      code,
      name,
      qty: parseNum(findValue(row, ['申请数量', '数量', 'qty'])),
      unit: findValue(row, ['单位', 'unit']) ?? null,
      unitPrice: parseNum(findValue(row, ['预估单价', '单价', 'unitPrice'])),
      requestDate: findValue(row, ['申请日期', 'requestDate']),
      applicant: findValue(row, ['申请人', 'applicant']),
    };
  });
}

export function parseFactTable<K extends keyof FactTables>(
  kind: K,
  rows: Record<string, string>[],
  source: SourceKind,
): FactTables[K] {
  const codeAliases = ['物资编码', '编码', 'code'];
  const result: unknown[] = [];

  for (const row of rows) {
    const code = findValue(row, codeAliases);
    if (!code) continue;

    switch (kind) {
      case 'stock':
        result.push({
          code,
          qty: parseNum(findValue(row, ['库存数量', 'qty'])) ?? 0,
          asOf: findValue(row, ['快照日期', 'asOf']) ?? '',
          source,
        });
        break;
      case 'usage':
        result.push({
          code,
          qty: parseNum(findValue(row, ['领用数量', 'qty'])) ?? 0,
          days: parseNum(findValue(row, ['天数', 'days'])) ?? 0,
          source,
        });
        break;
      case 'deals':
        result.push({
          code,
          unitPrice: parseNum(findValue(row, ['成交单价', '单价', 'unitPrice'])) ?? 0,
          at: findValue(row, ['成交日期', 'at']) ?? '',
          source,
        });
        break;
      case 'transit':
        result.push({
          code,
          qty: parseNum(findValue(row, ['数量', 'qty'])) ?? 0,
          ref: findValue(row, ['单号', 'ref']) ?? '',
          at: findValue(row, ['日期', 'at']),
          source,
        });
        break;
    }
  }

  return result as FactTables[K];
}
