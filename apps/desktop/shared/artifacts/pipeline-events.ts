/**
 * P1 管线事件载荷（设计 §4.1 / 附录 B5 / 任务 §4）。
 *
 * **通道沿用 P0 的 `sparkii:event:artifact`**（preload 通用 `api.on('artifact')`），
 * 不新增通道：事件流是一个，`kind` 区分两种载荷。
 *
 *  - P0 artifact（文件版本变化）：`{ workspaceId, seq, changes:[…] }`，**没有** `kind` 字段；
 *  - P1 pipeline（运行时状态快照 diff）：`{ workspaceId, seq, kind:'pipeline', changes:[],
 *    tasks:[…], reconcile?, lease }`。
 *
 * 为什么状态走事件而不是 `status()`：
 * `state.json` 在 `output/.pipeline/**` 的忽略表里，watcher 与对账都不碰它；把它当 UI 真源
 * 就会出现「盘上有状态、屏幕上没有」——正是这次事故的形态。**状态真源 = 队列发布的事件流**，
 * 每次 artifact 变化与每轮 reconcile 结束后重算受影响 figure，与上次发布值不同即发，
 * 所以 `manual` / `unmanaged` / `placeholder` 这些「没有任务」的状态也能到屏幕。
 */
import type { PipelineErrorCode } from './pipeline-constants.js';

/** 7 个 asset 状态（附录 B2）。 */
export type PipelineAssetState =
  | 'unmanaged'
  | 'placeholder'
  | 'manual'
  | 'current'
  | 'stale'
  | 'rendering'
  | 'failed';

/** 2 个 reference 状态：有没有**可交付字节**（与 asset 独立判定）。 */
export type PipelineReferenceState = 'resolved' | 'unresolved';

/** 单个 figure 的对外状态快照（`pipeline` 事件的 `tasks[]` 元素）。 */
export interface PipelineFigureSnapshot {
  /** 图名（`output/figures/<name>.{json,png,drawio}` 的 `<name>`）。 */
  name: string;
  asset: PipelineAssetState;
  reference: PipelineReferenceState;
  /** 并列布尔：`manual` 且 spec 在本进程观察期内变过（不参与 asset 枚举）。 */
  specDrift?: boolean;
  /** 1-based 队列位置（只有 `rendering` 有；同一 workspace 内单调）。 */
  queuePosition?: number;
  /** 已用渲染次数（0..maxAttempts）。 */
  attempt?: number;
  /** 队列强制执行的下界：到点由队列置 `failed(TIMEOUT)` 并让位（只有 `rendering`）。 */
  deadlineAt?: number;
  /** 失败码（`failed` 才有）。 */
  code?: PipelineErrorCode;
  /** 人话原因（`failed` / `unmanaged` / `stale` 等带原因的状态）。 */
  reason?: string;
  /** 已失败尝试数（`failed` 才有）。 */
  attempts?: number;
  /** 当前 spec 版本（有 spec 才有）。 */
  specVersion?: string;
  /** 当前 PNG 版本（有 PNG 才有）。 */
  pngVersion?: string;
  /** 图源体检结论（`figureWarnings(spec)`，`figure-source-warnings` 并入管线的落点）。 */
  warnings?: string[];
}

/** 一轮对账的元信息（失败必须通报，不许静默停摆）。 */
export interface PipelineReconcileInfo {
  lastTickAt: number;
  error?: { code: string; message: string };
}

/** 会话租约：`sessionId:null` = 用 workspace 级内部身份继续对账/编译（§4.2）。 */
export interface PipelineLeaseInfo {
  sessionId: string | null;
}

export interface PipelineEventPayload {
  workspaceId: string;
  seq: number;
  kind: 'pipeline';
  /** 状态快照不是文件变化：固定空数组（P0 的消费方看到空 changes 会直接忽略）。 */
  changes: [];
  tasks: PipelineFigureSnapshot[];
  reconcile?: PipelineReconcileInfo;
  lease?: PipelineLeaseInfo;
}

/** 渲染层/测试判断一个载荷是不是 P1 的 pipeline 快照。 */
export function isPipelineEventPayload(value: unknown): value is PipelineEventPayload {
  const rec = value as Partial<PipelineEventPayload> | null | undefined;
  return Boolean(
    rec
      && rec.kind === 'pipeline'
      && typeof rec.workspaceId === 'string'
      && typeof rec.seq === 'number'
      && Array.isArray(rec.tasks),
  );
}
