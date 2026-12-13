/**
 * P0 产物事件载荷（设计 §4.1 / 附录 B5）。
 *
 * 通道：`sparkii:event:artifact`（preload 的通用 `api.on(channel)`，见
 * `electron/preload/api.ts` 的 `on`；**不要**去改 `ipc.ts` 里 chat-event 的 send）。
 *
 * 载荷形状（P1 的接口约定，改字段要同步 P1）：
 *   { workspaceId, seq, changes: [{ path, version, kind, deleted? }] }
 *   - `path` 永远是**工作区相对路径**（posix 分隔符）；渲染层不接触绝对路径；
 *   - `version` = 文件内容 sha256 前 16 位；删除事件为 `''` 且 `deleted: true`；
 *   - `seq` 单调递增（每次 emit +1），渲染层丢弃 <= 已见值的载荷（含跨刷新重放）；
 *   - `kind`：P0 只发 `'artifact'`（文件版本变化）。`'pipeline'` 留给 P1 的运行时
 *     状态事件，字段现在定义好，但 P0 不产生。
 */
export type ArtifactChangeKind = 'artifact' | 'pipeline';

export interface ArtifactChange {
  path: string;
  version: string;
  kind: ArtifactChangeKind;
  deleted?: true;
}

export interface ArtifactEventPayload {
  workspaceId: string;
  seq: number;
  changes: ArtifactChange[];
}

/** preload 通用事件通道名（`api.on('artifact', cb)` → `sparkii:event:artifact`）。 */
export const ARTIFACT_EVENT_CHANNEL = 'artifact';
