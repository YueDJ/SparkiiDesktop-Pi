// Compact diagnostics export audit summary (<=500 UTF-8 bytes) + tolerant history parser.
import type { DiagnosticsExportRecord, DiagnosticsRange } from '../../../shared/diagnostics/types.js';

export interface AuditAppendLike {
  append(event: {
    actor: string;
    action: string;
    resource?: string;
    decision?: string;
    payloadSummary?: string;
    [key: string]: unknown;
  }): Promise<unknown> | unknown;
}

export interface AuditQueryLike {
  query?(filter: Record<string, unknown>): Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>;
}

export function buildExportAuditAction(status: 'exported' | 'failed' | 'canceled'): string {
  return `diagnostics.bundle.${status}`;
}

export function encodeExportAuditSummary(input: {
  bundleId: string;
  from: number;
  to: number;
  range: DiagnosticsRange | string;
  includeSessions: boolean;
  keepFileNames: boolean;
  fileCount: number;
  bytes: number;
  problemCount: number;
  problemCodes: string[];
  errorCode?: string;
}): string {
  const base = {
    v: 1,
    b: input.bundleId,
    f: input.from,
    t: input.to,
    r: input.range,
    s: input.includeSessions ? 1 : 0,
    k: input.keepFileNames ? 1 : 0,
    n: input.fileCount,
    z: input.bytes,
    pc: input.problemCount,
    cx: 0,
  };
  let codes = input.problemCodes.filter((code) => /^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$/.test(code));
  const encode = (list: string[]) => JSON.stringify({
    ...base,
    c: list.slice(0, 3),
    cx: list.length > 3 ? 1 : 0,
    ...(input.errorCode ? { e: input.errorCode } : {}),
  });
  let text = encode(codes);
  while (Buffer.byteLength(text, 'utf8') > 500 && codes.length > 0) {
    codes = codes.slice(0, -1);
    text = encode(codes);
  }
  if (Buffer.byteLength(text, 'utf8') > 500) {
    text = JSON.stringify({ ...base, c: [], cx: 0, ...(input.errorCode ? { e: String(input.errorCode).slice(0, 64) } : {}) });
  }
  if (Buffer.byteLength(text, 'utf8') > 500) text = text.slice(0, 500);
  return text;
}

export async function writeExportAudit(
  audit: AuditAppendLike | undefined,
  status: 'exported' | 'failed' | 'canceled',
  input: {
    bundleId: string;
    from: number;
    to: number;
    range: DiagnosticsRange | string;
    includeSessions: boolean;
    keepFileNames: boolean;
    fileCount: number;
    bytes: number;
    problemCount: number;
    problemCodes: string[];
    errorCode?: string;
  },
): Promise<void> {
  if (!audit || typeof audit.append !== 'function') return;
  const action = buildExportAuditAction(status);
  const summary = encodeExportAuditSummary(input);
  try {
    await audit.append({
      actor: 'system',
      action,
      resource: 'diagnostics',
      decision: status === 'failed' ? 'failed' : 'allowed',
      payloadSummary: summary,
    });
  } catch { /* audit failure must not corrupt export result */ }
}

export function decodeExportAuditSummary(
  raw: unknown,
  meta: { action?: string; ts?: number },
): DiagnosticsExportRecord {
  const fallback: DiagnosticsExportRecord = {
    bundleId: 'unknown',
    ts: typeof meta.ts === 'number' && Number.isFinite(meta.ts) ? meta.ts : 0,
    action: typeof meta.action === 'string' && meta.action.startsWith('diagnostics.bundle.')
      ? meta.action.slice('diagnostics.bundle.'.length) : 'unknown',
    range: 'unknown',
    from: null,
    to: null,
    includeSessions: false,
    keepFileNames: false,
    fileCount: null,
    bytes: null,
    problemCount: null,
    problemCodes: [],
    problemsTruncated: false,
  };
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return fallback; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
  const rec = parsed as Record<string, unknown>;
  const rangeRaw = typeof rec.r === 'string' ? rec.r : 'unknown';
  const range: DiagnosticsRange | 'unknown' = ['1h', '24h', '7d', 'problem'].includes(rangeRaw)
    ? rangeRaw as DiagnosticsRange : 'unknown';
  const num = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
  return {
    ...fallback,
    bundleId: typeof rec.b === 'string' && rec.b.length > 0 ? rec.b : 'unknown',
    range,
    from: num(rec.f),
    to: num(rec.t),
    includeSessions: rec.s === 1 || rec.s === true,
    keepFileNames: rec.k === 1 || rec.k === true,
    fileCount: num(rec.n),
    bytes: num(rec.z),
    problemCount: num(rec.pc),
    problemCodes: Array.isArray(rec.c) ? rec.c.filter((code): code is string => typeof code === 'string') : [],
    problemsTruncated: rec.cx === 1 || rec.cx === true,
    ...(typeof rec.e === 'string' && rec.e ? { errorCode: rec.e } : {}),
  };
}

export async function listDiagnosticsExports(
  audit: AuditQueryLike | undefined,
  limit = 5,
): Promise<DiagnosticsExportRecord[]> {
  if (!audit || typeof audit.query !== 'function') return [];
  try {
    const rows = await audit.query({ eventType: 'diagnostics', limit: 200 });
    if (!Array.isArray(rows)) return [];
    const records: DiagnosticsExportRecord[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const action = typeof row.action === 'string' ? row.action : '';
      if (!action.startsWith('diagnostics.bundle.')) continue;
      records.push(decodeExportAuditSummary(row.payloadSummary, { action, ts: Number(row.ts ?? 0) }));
      if (records.length >= limit) break;
    }
    return records;
  } catch {
    return [];
  }
}
