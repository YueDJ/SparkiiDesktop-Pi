/**
 * 需求覆盖的纯口径（设计说明 §4「需求响应」+ §8 已定：需求响应率 = 有证据的覆盖率并持久化）。
 *
 * 唯一规则：**`covered` 必须带 evidence**。正文说了但指不到位置的，不算已覆盖，
 * 计进「待补」——列表页因此不会把"核对过但证据为空"画成一个好看的分。
 *
 * 这里只做计算与序列化，不碰 IPC：落盘在 `requirement-summary.ts`。
 */

/** `requirement_check` 的判定形态：项目内 `input/requirements.json` 的条目与之兼容。 */
export interface RequirementCheckLike {
  status?: string;
  covered?: boolean;
  evidence?: string;
  chapterId?: string | null;
  /** 兼容 checks 里的 `chapter` 字段名。 */
  chapter?: string | null;
}

export interface RequirementCoverage {
  /** `none` = 还没有保存过核对结果（界面显示「未核对」），绝不当成 0% 或 100%。 */
  state: 'none' | 'saved';
  total: number;
  /** 有证据的已覆盖条数。 */
  covered: number;
  /** 部分覆盖（提了但不完整）—— 也是待补。 */
  partial: number;
  /** 明确未覆盖。 */
  uncovered: number;
  /** 待补 = total - covered。 */
  pending: number;
  /** covered / total；total 为 0 或没有任何证据时为 null（不画分）。 */
  ratio: number | null;
  generatedAt: number | null;
  /** 摘要生成后正文/项目又变过 → 结果可能过期。 */
  stale: boolean;
}

export const EMPTY_COVERAGE: RequirementCoverage = {
  state: 'none',
  total: 0,
  covered: 0,
  partial: 0,
  uncovered: 0,
  pending: 0,
  ratio: null,
  generatedAt: null,
  stale: false,
};

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function statusOf(check: RequirementCheckLike): string {
  return text(check.status).toLowerCase();
}

/** 覆盖判定：状态说是 covered（或布尔 covered），且 evidence 非空。 */
export function isEvidenceBackedCovered(check: RequirementCheckLike): boolean {
  const covered = statusOf(check) === 'covered' || check.covered === true;
  return covered && text(check.evidence) !== '';
}

export interface CoverageOptions {
  generatedAt?: number | null;
  /** 摘要生成时间之后项目/正文是否变过。 */
  updatedAt?: number | null;
}

export function computeRequirementCoverage(
  checks: ReadonlyArray<RequirementCheckLike>,
  options: CoverageOptions = {},
): RequirementCoverage {
  let covered = 0;
  let partial = 0;
  let uncovered = 0;
  for (const check of checks) {
    const status = statusOf(check);
    if (isEvidenceBackedCovered(check)) {
      covered += 1;
    } else if (status === 'partial') {
      partial += 1;
    } else if (status === 'uncovered' || check.covered === false) {
      uncovered += 1;
    }
    // covered 但证据为空：既不算覆盖，也不谎称"未覆盖"，只进 pending。
  }
  const total = checks.length;
  const generatedAt = typeof options.generatedAt === 'number' ? options.generatedAt : null;
  const updatedAt = typeof options.updatedAt === 'number' ? options.updatedAt : null;
  return {
    state: total > 0 ? 'saved' : 'none',
    total,
    covered,
    partial,
    uncovered,
    pending: total - covered,
    ratio: total > 0 && covered > 0 ? covered / total : null,
    generatedAt,
    stale: generatedAt !== null && updatedAt !== null && updatedAt > generatedAt,
  };
}

// ── 项目内只读摘要（output/requirements-summary.json） ──────────────────────

export interface RequirementSummary {
  version: number;
  /** 生成时间（取 requirements.json 的 updatedAt：那次核对的时间）。 */
  generatedAt: number;
  /** 生成时 requirements.json 的 updatedAt，用于判断摘要是否对应当前清单。 */
  sourceUpdatedAt: number;
  total: number;
  covered: number;
  partial: number;
  uncovered: number;
  pending: number;
  ratio: number | null;
}

export const REQUIREMENT_SUMMARY_VERSION = 1;

/**
 * 从要求清单（或 checks 列表）生成摘要。
 * `generatedAt` 用清单自己的 `updatedAt`：那是核对真正发生的时刻，
 * 用"现在"会让刚打开项目就显示成"刚核对过"。
 */
export function buildRequirementSummary(
  checks: ReadonlyArray<RequirementCheckLike>,
  generatedAt: number,
  sourceUpdatedAt = generatedAt,
): RequirementSummary {
  const coverage = computeRequirementCoverage(checks);
  return {
    version: REQUIREMENT_SUMMARY_VERSION,
    generatedAt,
    sourceUpdatedAt,
    total: coverage.total,
    covered: coverage.covered,
    partial: coverage.partial,
    uncovered: coverage.uncovered,
    pending: coverage.pending,
    ratio: coverage.ratio,
  };
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** 宽容解析：结构不对 → null（调用方回到「未核对」），绝不抛错。 */
export function parseRequirementSummary(raw: string): RequirementSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const r = parsed as Record<string, unknown>;
  const generatedAt = num(r.generatedAt);
  const total = num(r.total);
  if (generatedAt === null || total === null) return null;
  const covered = num(r.covered) ?? 0;
  const pending = num(r.pending) ?? total - covered;
  const ratio = num(r.ratio) ?? (total > 0 && covered > 0 ? covered / total : null);
  return {
    version: num(r.version) ?? REQUIREMENT_SUMMARY_VERSION,
    generatedAt,
    sourceUpdatedAt: num(r.sourceUpdatedAt) ?? generatedAt,
    total,
    covered,
    partial: num(r.partial) ?? 0,
    uncovered: num(r.uncovered) ?? 0,
    pending,
    ratio,
  };
}

export function serializeRequirementSummary(summary: RequirementSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}

/** 摘要与清单是否已经对得上：条数和时间任一不同都要重算。 */
export function summaryMatchesSummary(
  saved: RequirementSummary | null,
  next: RequirementSummary,
): boolean {
  if (!saved) return false;
  return saved.generatedAt === next.generatedAt
    && saved.total === next.total
    && saved.covered === next.covered
    && saved.partial === next.partial
    && saved.uncovered === next.uncovered;
}

/** 把保存的摘要折成列表页的覆盖口径。 */
export function coverageFromSummary(
  summary: RequirementSummary | null | undefined,
  projectUpdatedAt: number,
): RequirementCoverage {
  if (!summary || summary.total <= 0) return EMPTY_COVERAGE;
  return {
    state: 'saved',
    total: summary.total,
    covered: summary.covered,
    partial: summary.partial,
    uncovered: summary.uncovered,
    pending: summary.pending,
    ratio: summary.ratio ?? (summary.covered > 0 ? summary.covered / summary.total : null),
    generatedAt: summary.generatedAt,
    stale: summary.generatedAt > 0 && projectUpdatedAt > summary.generatedAt,
  };
}
