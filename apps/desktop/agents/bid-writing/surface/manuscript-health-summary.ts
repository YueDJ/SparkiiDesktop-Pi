/**
 * 项目内只读正文体检摘要（`output/manuscript-health-summary.json`）。
 *
 * 与 `output/requirements-summary.json` 同风格：导出/体检链路算完 findings 后
 * 把摘要落进项目工作区，供用户、列表或后续 UI 直接读取；不在列表里重算体检，
 * 也不改写正文。文件里只放**体检结果本身**（计数 + findings 的展示字段），
 * 不带工作区绝对路径、模型/服务配置等敏感上下文。
 *
 * 版本约定：`version` 是摘要结构版本（不是项目版本号）。
 */
import type { SparkiiApi, WorkspaceFileResult } from '../../../src/types/sparkii-api.js';
import {
  blockingFindings,
  severityCounts,
  type HealthSeverity,
  type ManuscriptFinding,
} from './manuscript-health.js';

export const MANUSCRIPT_HEALTH_SUMMARY_FILE = 'output/manuscript-health-summary.json';
export const MANUSCRIPT_HEALTH_SUMMARY_VERSION = 1;

/** 落盘的单条体检结果：只保留界面可读的展示字段（不夹带未知/敏感字段）。 */
export interface ManuscriptHealthSummaryFinding {
  code: ManuscriptFinding['code'];
  severity: HealthSeverity;
  chapter: string;
  line: number;
  excerpt: string;
  message: string;
  suggestion: string;
  blocking?: true;
}

export interface ManuscriptHealthSummary {
  version: number;
  generatedAt: number;
  total: number;
  counts: Record<HealthSeverity, number>;
  blocking: number;
  /** 与本次体检完全一致的命中项（不增删、不伪造）；没有命中就是空数组。 */
  findings: ManuscriptHealthSummaryFinding[];
}

function api(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

/** 只投影已知字段，保证摘要不泄露调用方上下文（工作区路径、会话信息等）。 */
function summarizeFinding(item: ManuscriptFinding): ManuscriptHealthSummaryFinding {
  const out: ManuscriptHealthSummaryFinding = {
    code: item.code,
    severity: item.severity,
    chapter: String(item.chapter ?? ''),
    line: Number.isFinite(item.line) ? item.line : 0,
    excerpt: String(item.excerpt ?? ''),
    message: String(item.message ?? ''),
    suggestion: String(item.suggestion ?? ''),
  };
  if (item.blocking) out.blocking = true;
  return out;
}

export function buildManuscriptHealthSummary(
  findings: ReadonlyArray<ManuscriptFinding>,
  generatedAt = Date.now(),
): ManuscriptHealthSummary {
  const list = findings.map(summarizeFinding);
  return {
    version: MANUSCRIPT_HEALTH_SUMMARY_VERSION,
    generatedAt: Number.isFinite(generatedAt) ? generatedAt : Date.now(),
    total: list.length,
    counts: severityCounts(findings as ManuscriptFinding[]),
    blocking: blockingFindings(findings as ManuscriptFinding[]).length,
    findings: list,
  };
}

export function serializeManuscriptHealthSummary(summary: ManuscriptHealthSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}

function isSeverity(value: unknown): value is HealthSeverity {
  return value === 'high' || value === 'medium' || value === 'low';
}

function parseFinding(value: unknown): ManuscriptHealthSummaryFinding | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.code !== 'string' || !isSeverity(raw.severity)) return null;
  const finding: ManuscriptHealthSummaryFinding = {
    code: raw.code as ManuscriptFinding['code'],
    severity: raw.severity,
    chapter: typeof raw.chapter === 'string' ? raw.chapter : '',
    line: typeof raw.line === 'number' && Number.isFinite(raw.line) ? raw.line : 0,
    excerpt: typeof raw.excerpt === 'string' ? raw.excerpt : '',
    message: typeof raw.message === 'string' ? raw.message : '',
    suggestion: typeof raw.suggestion === 'string' ? raw.suggestion : '',
  };
  if (raw.blocking === true) finding.blocking = true;
  return finding;
}

/** 宽容解析：结构不对 → null（调用方当作没有摘要），绝不抛错。 */
export function parseManuscriptHealthSummary(raw: string): ManuscriptHealthSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.generatedAt !== 'number' || !Number.isFinite(record.generatedAt)) return null;
  if (!Array.isArray(record.findings)) return null;
  const findings = record.findings.map(parseFinding).filter((item): item is ManuscriptHealthSummaryFinding => Boolean(item));
  const countsRaw = record.counts && typeof record.counts === 'object'
    ? record.counts as Record<string, unknown>
    : {};
  const fallback = { high: 0, medium: 0, low: 0 } as Record<HealthSeverity, number>;
  for (const item of findings) fallback[item.severity] += 1;
  const countOf = (severity: HealthSeverity): number => (
    typeof countsRaw[severity] === 'number' && Number.isFinite(countsRaw[severity])
      ? countsRaw[severity] as number
      : fallback[severity]
  );
  return {
    version: typeof record.version === 'number' && Number.isFinite(record.version)
      ? record.version
      : MANUSCRIPT_HEALTH_SUMMARY_VERSION,
    generatedAt: record.generatedAt,
    total: typeof record.total === 'number' && Number.isFinite(record.total)
      ? record.total
      : findings.length,
    counts: { high: countOf('high'), medium: countOf('medium'), low: countOf('low') },
    blocking: typeof record.blocking === 'number' && Number.isFinite(record.blocking)
      ? record.blocking
      : findings.filter((item) => item.blocking).length,
    findings,
  };
}

export async function readManuscriptHealthSummary(sessionId: string): Promise<ManuscriptHealthSummary | null> {
  const read = api().workspaceRead;
  if (typeof read !== 'function') return null;
  try {
    const result: WorkspaceFileResult = await read({ sessionId, path: MANUSCRIPT_HEALTH_SUMMARY_FILE });
    if (!result.ok || typeof result.content !== 'string' || !result.content.trim()) return null;
    return parseManuscriptHealthSummary(result.content);
  } catch {
    return null;
  }
}

/**
 * 写体检摘要：导出/体检链路 best-effort 落盘。写不进去不影响导出结果，
 * 不把失败伪装成成功（返回 false 由调用方决定是否忽略）。
 */
export async function writeManuscriptHealthSummary(
  sessionId: string,
  findings: ReadonlyArray<ManuscriptFinding>,
  generatedAt = Date.now(),
): Promise<boolean> {
  const write = api().workspaceWrite;
  if (typeof write !== 'function') return false;
  try {
    const summary = buildManuscriptHealthSummary(findings, generatedAt);
    const result: WorkspaceFileResult = await write({
      sessionId,
      path: MANUSCRIPT_HEALTH_SUMMARY_FILE,
      content: serializeManuscriptHealthSummary(summary),
    });
    return result.ok;
  } catch {
    return false;
  }
}
