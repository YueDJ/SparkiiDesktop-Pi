/**
 * 项目内只读核对摘要（`output/requirements-summary.json`）的读写。
 *
 * 列表页**只读**它：打开项目列表不调用模型、不重算覆盖；
 * 重算发生在工作台读到 `input/requirements.json`（那就是 `requirement_check` 写回后的真实状态），
 * 结果落成这份摘要，并带上 `generatedAt` 供列表判断「结果可能过期」。
 */
import type { SparkiiApi, WorkspaceFileResult } from '../../../src/types/sparkii-api.js';
import {
  buildRequirementSummary,
  parseRequirementSummary,
  serializeRequirementSummary,
  summaryMatchesSummary,
  type RequirementCheckLike,
  type RequirementSummary,
} from './requirement-coverage.js';

export const REQUIREMENT_SUMMARY_FILE = 'output/requirements-summary.json';

function api(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

/** 读摘要：没有 / 读不懂都回 null（列表回到「未核对」，不猜分数）。 */
export async function readRequirementSummary(sessionId: string): Promise<RequirementSummary | null> {
  // 列表在后台读摘要时可能刚好被卸载（window.sparkii 已摘掉）：当成「没有摘要」而不是抛错。
  const read = api().workspaceRead;
  if (typeof read !== 'function') return null;
  const r: WorkspaceFileResult = await read({
    sessionId,
    path: REQUIREMENT_SUMMARY_FILE,
  });
  if (!r.ok || typeof r.content !== 'string' || !r.content.trim()) return null;
  return parseRequirementSummary(r.content);
}

/** 摘要快照：**版本 + 结论一起回来**（列表页的失效键就是 `version`）。 */
export interface RequirementSummarySnapshot {
  /**
   * 文件内容的 `sha256`（主进程口径，前 16 位）；`''` = 确实没有这份文件；
   * `null` = 当前主进程不提供快照（旧版 / 测试桩），调用方不该把它当「没有」。
   */
  version: string | null;
  summary: RequirementSummary | null;
}

/**
 * 列表页读**没打开的项目**的唯一路径（设计 §5「缓存键 = 版本」）。
 *
 * 以前列表直接用 `workspaceRead` 读 `output/requirements-summary.json`，失效键是
 * `project.updatedAt`：摘要重写了但 `project.json` 没动时，列表永远显示旧分数。
 * 现在一次 `artifactsSnapshot` 同时拿到版本与文本，判据改成内容哈希。
 */
export async function readRequirementSummarySnapshot(sessionId: string): Promise<RequirementSummarySnapshot> {
  const snapshot = api().artifactsSnapshot;
  if (typeof snapshot !== 'function') {
    return { version: null, summary: await readRequirementSummary(sessionId) };
  }
  let entries: Awaited<ReturnType<NonNullable<SparkiiApi['artifactsSnapshot']>>> = {};
  try {
    entries = await snapshot({ sessionId, paths: [REQUIREMENT_SUMMARY_FILE] });
  } catch {
    return { version: null, summary: null };
  }
  const hit = entries?.[REQUIREMENT_SUMMARY_FILE];
  if (!hit) return { version: '', summary: null };
  return { version: hit.version, summary: parseRequirementSummary(hit.text) };
}

export async function writeRequirementSummary(
  sessionId: string,
  summary: RequirementSummary,
): Promise<boolean> {
  const r: WorkspaceFileResult = await api().workspaceWrite({
    sessionId,
    path: REQUIREMENT_SUMMARY_FILE,
    content: serializeRequirementSummary(summary),
  });
  return r.ok;
}

/**
 * 工作台刷新要求清单后调用：清单有覆盖数据就写一份摘要，没变化就不写。
 * 返回最新摘要（列表下次刷新时会读它），失败时把已保存的摘要原样带回。
 */
export async function syncRequirementSummary(
  sessionId: string,
  checks: ReadonlyArray<RequirementCheckLike>,
  sourceUpdatedAt: number,
  options: { isCancelled?: () => boolean } = {},
): Promise<RequirementSummary | null> {
  if (checks.length === 0) return null;
  // 已有"完全没有核对痕迹"的清单时不生成摘要：那只是刚提取、还没核对，
  // 落一张 0 覆盖的摘要会让列表看起来像"核对过但不合格"。
  const checked = checks.some(
    (check) => check.status !== undefined || check.covered !== undefined || (check.evidence ?? '') !== '',
  );
  if (!checked) return null;
  const next = buildRequirementSummary(checks, sourceUpdatedAt, sourceUpdatedAt);
  const saved = await readRequirementSummary(sessionId);
  // 摘要读还在飞时工作台可能已切会话/卸载：不再发起后续写盘。
  if (options.isCancelled?.()) return saved;
  if (summaryMatchesSummary(saved, next)) return saved;
  if (options.isCancelled?.()) return saved;
  const ok = await writeRequirementSummary(sessionId, next);
  return ok ? next : saved;
}
