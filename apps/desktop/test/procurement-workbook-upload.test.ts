/**
 * F4（P1-12）：采购包上传的边界与解析位置。
 *
 * 真机问题：renderer 里 `arrayBuffer()` 全量读 + `XLSX.read` 同步解析，没有上限。
 * 钉住四件事：
 *  a. 超限文件在上传处就被拒绝，**一个字节都不读**；
 *  b. 行数超限整份拒绝（绝不截断半张表）；
 *  c. 主路径把解析交给 worker，renderer 不再同步 `XLSX.read`（可 spy）；
 *  d. worker 不可用/报错时退回 renderer 内同一份实现，功能不因此失效。
 */
import { describe, it, expect, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_ROWS, rowCountViolation, uploadSizeViolation } from '../agents/procurement-review/engine/upload-limits.js';
import { checkUploadFile, readTableRows, type ParseWorker } from '../agents/procurement-review/surface/workbook-parse.js';
import { startPackWorkflow, EMPTY_PACK_FILES } from '../agents/procurement-review/surface/pack.js';

type FakeFile = File & { arrayBuffer: ReturnType<typeof vi.fn>; text: ReturnType<typeof vi.fn> };

/** 鸭子类型的 File：只暴露读取入口用到的 name/size/arrayBuffer/text。 */
function fakeFile(name: string, body: Uint8Array | string, size?: number): FakeFile {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  return {
    name,
    size: size ?? bytes.byteLength,
    arrayBuffer: vi.fn(async () => bytes.buffer.slice(0) as ArrayBuffer),
    text: vi.fn(async () => (typeof body === 'string' ? body : new TextDecoder().decode(bytes))),
  } as unknown as FakeFile;
}

function rows(count: number): Record<string, string>[] {
  return Array.from({ length: count }, (_, i) => ({ 物资编码: `RM-${i}` }));
}

function xlsxBytes(workbook: XLSX.WorkBook): Uint8Array {
  return new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
}

function workbookOf(aoa: unknown[][]): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
  return wb;
}

/** 假 worker：收到消息后异步回一条 `{ id, ok, rows }`。 */
function fakeWorker(reply: (message: Record<string, unknown>) => unknown): ParseWorker & { requests: unknown[] } {
  const worker = {
    requests: [] as unknown[],
    onmessage: null as ParseWorker['onmessage'],
    onerror: null as ParseWorker['onerror'],
    postMessage(message: unknown) {
      worker.requests.push(message);
      queueMicrotask(() => {
        const answer = reply(message as Record<string, unknown>);
        if (answer === 'error') worker.onerror?.(new Error('worker boom'));
        else worker.onmessage?.({ data: answer } as MessageEvent);
      });
    },
    terminate: vi.fn(),
  };
  return worker as unknown as ParseWorker & { requests: unknown[] };
}

describe('上传上限（F4）', () => {
  it('超过 10MB 的文件在上传处就给出明确原因，不读内容', async () => {
    const file = fakeFile('2026-09 计划表.xlsx', 'x', MAX_UPLOAD_BYTES + 1);
    expect(checkUploadFile(file)).toContain('2026-09 计划表.xlsx');
    expect(uploadSizeViolation({ name: 'a.xlsx', size: MAX_UPLOAD_BYTES + 1 })?.code).toBe('TOO_LARGE');

    const result = await readTableRows(file);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('上限');
    // 关键：超限不进入解析 —— 内容读取一次都没发生。
    expect(file.arrayBuffer).not.toHaveBeenCalled();
    expect(file.text).not.toHaveBeenCalled();
  });

  it('恰好等于上限的文件放行（边界不算超限）', () => {
    expect(uploadSizeViolation({ name: 'a.xlsx', size: MAX_UPLOAD_BYTES })).toBe(null);
    expect(rowCountViolation(MAX_UPLOAD_ROWS, 'a.xlsx')).toBe(null);
    expect(rowCountViolation(MAX_UPLOAD_ROWS + 1, 'a.xlsx')?.code).toBe('TOO_MANY_ROWS');
  });

  it('行数超限整份拒绝：worker 回 5 万零 1 行也进不来', async () => {
    const worker = fakeWorker((message) => ({ id: message.id, ok: true, rows: rows(MAX_UPLOAD_ROWS + 1) }));
    const result = await readTableRows(fakeFile('大表.xlsx', 'x'), { spawn: () => worker });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('行');
  });

  it('采购包启动时超限文件直接失败，并且不触发分析', async () => {
    const actions = { startWorkflow: vi.fn(), review: vi.fn() };
    const result = await startPackWorkflow(
      'thin',
      { ...EMPTY_PACK_FILES, plan: fakeFile('计划.xlsx', 'x', MAX_UPLOAD_BYTES + 1) },
      { policyKb: 'default', ranges: { usageDays: 90, priceMonths: 12, transitDays: 30 } },
      actions as never,
    );
    expect(result.ok).toBe(false);
    expect(actions.startWorkflow).not.toHaveBeenCalled();
    expect(actions.review).not.toHaveBeenCalled();
  });
});

describe('解析位置（F4）', () => {
  it('主路径在 worker 里解析：renderer 内同步解析一次都不跑', async () => {
    const worker = fakeWorker((message) => ({
      id: message.id,
      ok: true,
      rows: [{ 物资编码: 'RM-001', 物资名称: '烟煤' }],
    }));
    const inline = vi.fn(() => [{ 物资编码: 'SHOULD-NOT-RUN' }]);
    const file = fakeFile('计划.xlsx', 'x');

    const result = await readTableRows(file, { spawn: () => worker, inline });
    expect(result).toEqual({ ok: true, rows: [{ 物资编码: 'RM-001', 物资名称: '烟煤' }] });
    expect(inline).not.toHaveBeenCalled();
    // 字节以转移所有权的方式交给 worker，而不是在 renderer 里解析。
    expect(worker.requests).toHaveLength(1);
    expect((worker.requests[0] as { name: string }).name).toBe('计划.xlsx');
  });

  it('worker 不可用（file:// 受限 / jsdom）时退回 renderer 内同一份实现', async () => {
    const inline = vi.fn(() => [{ 物资编码: 'RM-002' }]);
    const result = await readTableRows(fakeFile('计划.xlsx', 'x'), { spawn: () => null, inline });
    expect(result).toEqual({ ok: true, rows: [{ 物资编码: 'RM-002' }] });
    expect(inline).toHaveBeenCalledTimes(1);
  });

  it('worker 报错也退回兜底，不把上传功能弄坏', async () => {
    const inline = vi.fn(() => [{ 物资编码: 'RM-003' }]);
    const worker = fakeWorker(() => 'error');
    const result = await readTableRows(fakeFile('计划.xlsx', 'x'), { spawn: () => worker, inline });
    expect(result).toEqual({ ok: true, rows: [{ 物资编码: 'RM-003' }] });
    expect(inline).toHaveBeenCalledTimes(1);
  });

  it('rejects a fake/corrupt xlsx with a filename error and does not start analysis', async () => {
    const bad = fakeFile('bad.xlsx', 'this is not a valid xlsx file');
    (bad as any).path = 'C:/tmp/bad.xlsx';
    const read = await readTableRows(bad);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.message).toContain('bad.xlsx');
      expect(read.message).toContain('解析失败');
    }
    const actions = { startWorkflow: vi.fn(), review: vi.fn() };
    const result = await startPackWorkflow(
      'thin',
      { ...EMPTY_PACK_FILES, plan: bad },
      { policyKb: 'default', ranges: { usageDays: 90, priceMonths: 12, transitDays: 30 } },
      actions as never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('bad.xlsx');
    expect(actions.startWorkflow).not.toHaveBeenCalled();
    expect(actions.review).not.toHaveBeenCalled();
  });

  it('rejects empty and header-only workbooks instead of producing a 0-row analysis', async () => {
    const empty = fakeFile('empty.xlsx', xlsxBytes(workbookOf([])));
    const emptyRead = await readTableRows(empty, { spawn: () => null });
    expect(emptyRead.ok).toBe(false);
    if (!emptyRead.ok) expect(emptyRead.message).toContain('empty.xlsx');

    const headerOnly = fakeFile('only-header.xlsx', xlsxBytes(workbookOf([['物资编码', '物资名称']])));
    const headerRead = await readTableRows(headerOnly, { spawn: () => null });
    expect(headerRead.ok).toBe(false);
    if (!headerRead.ok) {
      expect(headerRead.message).toContain('only-header.xlsx');
      expect(headerRead.message).toContain('解析失败');
    }

    const blankHeader = fakeFile('blank-header.xlsx', xlsxBytes(workbookOf([['', ''], ['RM-001', '烟煤']])));
    const blankRead = await readTableRows(blankHeader, { spawn: () => null });
    expect(blankRead.ok).toBe(false);
    if (!blankRead.ok) expect(blankRead.message).toContain('blank-header.xlsx');
  });

  it('accepts a valid minimal xlsx with header and one row', async () => {
    const good = fakeFile('min.xlsx', xlsxBytes(workbookOf([
      ['物资编码', '物资名称', '申请数量'],
      ['RM-001', '烟煤', 2800],
    ])));
    const read = await readTableRows(good, { spawn: () => null });
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.rows[0]).toMatchObject({ 物资编码: 'RM-001', 物资名称: '烟煤', 申请数量: '2800' });
  });

  it('rejects a corrupt fact workbook in full mode before starting the workflow', async () => {
    const validPlan = xlsxBytes(workbookOf([
      ['物资编码', '物资名称', '申请数量'],
      ['RM-001', '烟煤', 2800],
    ]));
    const plan = fakeFile('plan.xlsx', validPlan);
    (plan as any).path = 'C:/tmp/plan.xlsx';
    const stock = fakeFile('stock-bad.xlsx', 'not a workbook');
    const actions = { startWorkflow: vi.fn(), review: vi.fn() };
    const result = await startPackWorkflow(
      'full',
      { ...EMPTY_PACK_FILES, plan, stock },
      { policyKb: 'default', ranges: { usageDays: 90, priceMonths: 12, transitDays: 30 } },
      actions as never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('stock-bad.xlsx');
    expect(actions.startWorkflow).not.toHaveBeenCalled();
    expect(actions.review).not.toHaveBeenCalled();
  });

  it('csv 还是文本解析（一次 text() + 一次逐行切分），同样受行数上限约束', async () => {
    const csv = '物资编码,物资名称\nRM-001,烟煤\n';
    const file = fakeFile('计划.csv', csv);
    const result = await readTableRows(file);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.rows[0]).toMatchObject({ 物资编码: 'RM-001', 物资名称: '烟煤' });
    expect(file.text).toHaveBeenCalledTimes(1);

    const huge = fakeFile('大表.csv', `物资编码\n${Array.from({ length: MAX_UPLOAD_ROWS + 2 }, (_, i) => `RM-${i}`).join('\n')}`);
    const rejected = await readTableRows(huge);
    expect(rejected.ok).toBe(false);
  });
});
