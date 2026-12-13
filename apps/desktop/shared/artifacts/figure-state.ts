/**
 * `deriveFigureState(facts)` —— **只吃文件事实 + 运行时任务**，不读正文、不读盘
 * （设计 B1/B2 / 附录 B2）。7×2 的判定顺序在这里一次定死，UI/事件/测试都吃同一份。
 *
 * 判定顺序（短路，别调换）：
 *  1. `pendingPlaceholder`              → `placeholder`，reference = resolved（占位图是合法交付物）
 *  2. `png && !provenance && !job`      → `manual`（`specDrift` 是并列布尔），resolved
 *  3. `job`                             → `rendering`，unresolved
 *  4. `lastError` 且终态（次数用尽/永久码） → `failed`，unresolved
 *  5. `spec && png.provenance.specHash === spec.version`（且打印口径一致） → `current`，resolved
 *  6. `spec && (!png || 出处不符)`      → `stale`，unresolved
 *  7. 其余                              → `unmanaged(no-source | drawio-only)`，unresolved
 *
 * 显示优先级（仅用于同一张图取哪个样式，不参与判定）：
 * `failed > stale > rendering > manual > current > placeholder > unmanaged`。
 * reference 独立判定：`rendering`/`stale`/`failed` 一律 unresolved（旧字节不许冒充新图），
 * `placeholder`/`manual`/`current` resolved。
 */
import { MAX_ATTEMPTS, isTransientError, type PipelineErrorCode } from './pipeline-constants.js';
import type { FigureProvenance } from './figure-provenance.js';
import type { PipelineAssetState, PipelineFigureSnapshot, PipelineReferenceState } from './pipeline-events.js';

export interface FigureSpecFact {
  /** `sha256(bytes)` 前 16 位（artifact 事件的 version 同一口径）。 */
  version: string;
  bytes: number;
}

export interface FigurePngFact {
  version: string;
  /** `null` = 没有 `sparkii` tEXt（manual，永不被自动覆盖）。 */
  provenance: FigureProvenance | null;
  /**
   * 老管线自己的 PNG（只有 `mxfile` tEXt，没有 `sparkii`）。
   *
   * 设计 §7 迁移表：老管线图并入后是 `stale`，自动重编并原子提升（不需要人确认）。
   * 它**不是** manual：manual 的判据是「既没有 `sparkii` 也没有 `mxfile`」——
   * 即不是本产品任何一版画出来的图。这个布尔只在「有 spec 但没位图出处」时补一脚。
   */
  legacyOwn?: boolean;
}

/** 运行时任务事实（队列给的快照；没有任务就没有这个字段）。 */
export interface FigureJobFact {
  queuedAt: number;
  queuePosition: number;
  attempt: number;
  running: boolean;
  startedAt?: number;
  deadlineAt: number;
}

export interface FigureErrorFact {
  code: PipelineErrorCode;
  message: string;
  at: number;
}

export interface DeriveFigureFacts {
  name: string;
  spec?: FigureSpecFact;
  png?: FigurePngFact;
  drawio?: boolean;
  /** 素材占位（`pending-*`，P2b 的合法交付物）。 */
  pendingPlaceholder?: boolean;
  job?: FigureJobFact;
  lastError?: FigureErrorFact;
  /**
   * 全局输入：上一次观察到的 spec 版本（无 provenance 的图只能靠观察历史判断「源变过」）。
   */
  observedSpecHash?: string;
  /** 管线已持久化的「源已变」标记（manual 专用，跨发布保留）。 */
  specDrift?: boolean;
  now: number;
}

export interface FigureStateResult {
  name: string;
  /** 枚举值（事件载荷用）。 */
  asset: PipelineAssetState;
  reference: PipelineReferenceState;
  specDrift: boolean;
  queuePosition?: number;
  attempt?: number;
  deadlineAt?: number;
  code?: PipelineErrorCode;
  reason?: string;
  attempts?: number;
  specVersion?: string;
  pngVersion?: string;
}

/** 显示优先级（数值越小越优先）。 */
export const ASSET_PRIORITY: Record<PipelineAssetState, number> = {
  failed: 0,
  stale: 1,
  rendering: 2,
  manual: 3,
  current: 4,
  placeholder: 5,
  unmanaged: 6,
};

/** 这张图在 UI 上该用哪个优先级（同一张图只有一个 asset，这里给排序用）。 */
export function assetPriority(asset: PipelineAssetState): number {
  return ASSET_PRIORITY[asset];
}

/** 失败是否已经是终态（不再自动重试）。 */
export function isTerminalFailure(error: FigureErrorFact | undefined): boolean {
  if (!error) return false;
  if (!isTransientError(error.code)) return true;
  return false;
}

/** 打印口径一致 + 出处命中当前 spec 才算 current。 */
function provenanceMatches(
  provenance: FigureProvenance | null | undefined,
  spec: FigureSpecFact | undefined,
  printProfile: string,
): boolean {
  if (!provenance || !spec) return false;
  return provenance.specHash === spec.version && provenance.printProfile === printProfile;
}

export function deriveFigureState(
  facts: DeriveFigureFacts,
  /** 当前打印口径（默认取常量；测试可注入以验证「口径变了 ⇒ stale」）。 */
  printProfile: string,
  /** 已失败次数（队列终态后会清掉 job；`lastError` 自己带次数语义）。 */
  attemptsUsed = MAX_ATTEMPTS,
): FigureStateResult {
  const { name, spec, png, drawio, pendingPlaceholder, job, lastError, observedSpecHash } = facts;
  const base = {
    name,
    specVersion: spec?.version,
    pngVersion: png?.version,
  };

  // 1. 素材占位：合法交付物，不是错误。
  if (pendingPlaceholder) {
    return { ...base, asset: 'placeholder', reference: 'resolved', specDrift: false };
  }

  // 2. 没有 sparkii 出处、也不是老管线图、也没有任务 = 人工图：有字节，永不自动覆盖。
  if (png && !png.provenance && !png.legacyOwn && !job) {
    const specDrift = Boolean(
      facts.specDrift ?? (spec && observedSpecHash && observedSpecHash !== spec.version),
    );
    return { ...base, asset: 'manual', reference: 'resolved', specDrift };
  }

  // 3. 有任务（含退避等待）：rendering。旧字节不显示（reference = unresolved）。
  if (job) {
    return {
      ...base,
      asset: 'rendering',
      reference: 'unresolved',
      specDrift: false,
      queuePosition: job.queuePosition,
      attempt: job.attempt,
      deadlineAt: job.deadlineAt,
    };
  }

  // 4. 失败终态：次数用尽 或 永久码（BAD_SOURCE/MANUAL_CONFLICT/TIMEOUT/NO_SESSION）。
  if (lastError && (isTerminalFailure(lastError) || attemptsUsed >= MAX_ATTEMPTS)) {
    return {
      ...base,
      asset: 'failed',
      reference: 'unresolved',
      specDrift: false,
      code: lastError.code,
      reason: lastError.message,
      attempts: attemptsUsed,
    };
  }

  // 5. 出处命中当前 spec 且打印口径一致 = current。
  if (provenanceMatches(png?.provenance, spec, printProfile)) {
    return { ...base, asset: 'current', reference: 'resolved', specDrift: false };
  }

  // 6. 有 spec 但位图缺失/出处不符 = stale（自动重编并原子提升）。
  if (spec) {
    return {
      ...base,
      asset: 'stale',
      reference: 'unresolved',
      specDrift: false,
      reason: png ? '位图出处与当前 spec 不符' : '尚无位图',
    };
  }

  // 7. 没有 spec：无源 / 只有 draw.io。
  return {
    ...base,
    asset: 'unmanaged',
    reference: 'unresolved',
    specDrift: false,
    reason: drawio ? 'drawio-only' : 'no-source',
  };
}

/** 派生结果 → 对外快照（事件载荷里的形状）。 */
export function toPipelineSnapshot(state: FigureStateResult, warnings?: string[]): PipelineFigureSnapshot {
  const snapshot: PipelineFigureSnapshot = {
    name: state.name,
    asset: state.asset,
    reference: state.reference,
  };
  if (state.specDrift) snapshot.specDrift = true;
  if (state.queuePosition !== undefined) snapshot.queuePosition = state.queuePosition;
  if (state.attempt !== undefined) snapshot.attempt = state.attempt;
  if (state.deadlineAt !== undefined) snapshot.deadlineAt = state.deadlineAt;
  if (state.code !== undefined) snapshot.code = state.code;
  if (state.reason !== undefined) snapshot.reason = state.reason;
  if (state.attempts !== undefined) snapshot.attempts = state.attempts;
  if (state.specVersion !== undefined) snapshot.specVersion = state.specVersion;
  if (state.pngVersion !== undefined) snapshot.pngVersion = state.pngVersion;
  if (warnings && warnings.length) snapshot.warnings = warnings;
  return snapshot;
}

/** 稳定序列化（快照 diff 用；字段顺序固定，避免「同值不同序」误判变化）。 */
export function snapshotKey(snapshot: PipelineFigureSnapshot): string {
  return JSON.stringify([
    snapshot.name,
    snapshot.asset,
    snapshot.reference,
    snapshot.specDrift ?? false,
    snapshot.queuePosition ?? null,
    snapshot.attempt ?? null,
    snapshot.deadlineAt ?? null,
    snapshot.code ?? null,
    snapshot.reason ?? null,
    snapshot.attempts ?? null,
    snapshot.specVersion ?? null,
    snapshot.pngVersion ?? null,
    snapshot.warnings ?? null,
  ]);
}

/**
 * 状态快照 diff：只返回与上次发布值**不同**的 figure（`pipeline` 事件不发全量）。
 * `previous` 不存在 = 首次发布，全部算变化（`manual`/`unmanaged` 也要到屏幕）。
 */
export function diffPipelineSnapshots(
  previous: ReadonlyMap<string, PipelineFigureSnapshot>,
  next: ReadonlyMap<string, PipelineFigureSnapshot>,
): PipelineFigureSnapshot[] {
  const changed: PipelineFigureSnapshot[] = [];
  for (const [name, snapshot] of next) {
    const before = previous.get(name);
    if (!before || snapshotKey(before) !== snapshotKey(snapshot)) changed.push(snapshot);
  }
  for (const name of previous.keys()) {
    if (!next.has(name)) changed.push({ name, asset: 'unmanaged', reference: 'unresolved', reason: 'no-source' });
  }
  return changed.sort((a, b) => a.name.localeCompare(b.name));
}
