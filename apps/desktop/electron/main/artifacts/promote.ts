/**
 * 自动提升（设计 I6 / §6 / 附录 C2 "figure-manual-promote"）。
 *
 * `stale` 编好就**自动**替换管线自己的 PNG——不存在「等人确认」的分支：
 *  - 原子性来自写入路径本身：`pipeline-principal` 的 `writeBytes` 先写
 *    `output/figures/.<rand>.tmp` 再 `rename`，读侧永远看到旧字节或新字节；
 *  - 只允许提升有出处的图（`sparkii` 或老管线的 `mxfile`）；`manual` 走
 *    `writeUserConfirmed`（备份 → 写回），不经过这里。
 *
 * 这个文件只做「一次提升」的语义封装，方便测试直接断言：
 * 落盘一次、路径正确、失败码原样上抛。
 */
import type { PipelinePrincipal } from './pipeline-principal.js';
import type { PipelineErrorCode } from '../../../shared/artifacts/pipeline-constants.js';

export interface PromoteRequest {
  workspaceRoot: string;
  workspaceId: string;
  sessionId: string | null;
  name: string;
  specVersion: string;
  png: Buffer;
}

export type PromoteResult =
  | { ok: true; path: string }
  | { ok: false; code: PipelineErrorCode; reason: string };

/** `output/figures/<name>.png` —— 管线唯一写的位图路径。 */
export function figurePngPath(name: string): string {
  return `output/figures/${name}.png`;
}

/** `output/figures/<name>.json` —— 任务身份的 spec 出处。 */
export function figureSpecPath(name: string): string {
  return `output/figures/${name}.json`;
}

export async function promoteFigurePng(
  principal: PipelinePrincipal,
  request: PromoteRequest,
): Promise<PromoteResult> {
  const path = figurePngPath(request.name);
  const result = await principal.writeDerived({
    workspaceRoot: request.workspaceRoot,
    workspaceId: request.workspaceId,
    sessionId: request.sessionId,
    path,
    bytesBase64: request.png.toString('base64'),
    derivedFrom: { specPath: figureSpecPath(request.name), specVersion: request.specVersion },
  });
  if (result.ok) return { ok: true, path: result.path };
  // 主进程 principal 的失败码 → 管线失败码（MANUAL_CONFLICT 必须原样保留：
  // 它是唯一"永不再自动重试"的产物冲突）。
  const code: PipelineErrorCode = result.code === 'MANUAL_CONFLICT'
    ? 'MANUAL_CONFLICT'
    : result.code === 'NO_SESSION'
      ? 'NO_SESSION'
      : 'IO_FAILED';
  return { ok: false, code, reason: result.reason };
}

/** 用户点「用新源重绘」时的写回：必须带令牌，principal 会先备份原字节。 */
export async function promoteManualFigurePng(
  principal: PipelinePrincipal,
  request: PromoteRequest & { token: string },
): Promise<PromoteResult> {
  const path = figurePngPath(request.name);
  const result = await principal.writeUserConfirmed({
    workspaceRoot: request.workspaceRoot,
    workspaceId: request.workspaceId,
    sessionId: request.sessionId,
    path,
    bytesBase64: request.png.toString('base64'),
    derivedFrom: { specPath: figureSpecPath(request.name), specVersion: request.specVersion },
    userConfirmed: { token: request.token },
  });
  if (result.ok) return { ok: true, path: result.path };
  const code: PipelineErrorCode = result.code === 'MANUAL_CONFLICT'
    ? 'MANUAL_CONFLICT'
    : result.code === 'NO_SESSION'
      ? 'NO_SESSION'
      : 'IO_FAILED';
  return { ok: false, code, reason: result.reason };
}
