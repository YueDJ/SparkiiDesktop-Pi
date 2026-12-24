/**
 * 产物管线的**内部 principal**（设计 §3.3 / 附录 B4 / 任务 §5）。
 *
 * 它不是"裸写路径"：与用户写盘共用同一个 `createWorkspaceFileFence()` 的
 * `admitWorkspace` + `verifyTarget`（reparse / 别名 / 路径穿越一律拒），
 * 只换身份、白名单与审计 ruleId：
 *
 *  - `actor:'artifact-pipeline'`，`action:'workspace-file.writeBytes'`；
 *  - op 只允许 `write` / `writeBytes`（禁 rename/delete/move —— 队列没有这些能力）；
 *  - 路径只允许 `output/figures/<name>.(png|drawio)` 与
 *    `output/.pipeline/(manual-backup|staging)/*`；
 *  - **禁 0 字节写**（等于变相删除）；
 *  - **禁覆盖无出处 PNG / .drawio**（manual 永不被自动覆盖）。出处的两个合法来源：
 *    本管线的 `sparkii` tEXt，或老管线自己画的 `mxfile` tEXt（§7 迁移表：老的
 *    管线图是 `stale`，自动重编并提升；不是 manual）。两者都没有 = 人工图。
 *  - 人工图写回（用户点「用新源重绘」）**不放宽白名单**：必须带 `userConfirmed`
 *    令牌，先把原字节备份到 `output/.pipeline/manual-backup/` 再写回，审计用
 *    `ruleId:'workspace-file.pipeline-user-confirmed'`。
 *
 * 审计顺序（测试用 spy 断言）：
 *  - 自动推导：admission → 落盘 → 审计(allow)；
 *  - 人工写回：admission → backup → write → 审计(allow)；
 *  - 被拒：admission/白名单拒 → **无落盘** → 审计(denied)。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import type { AuditStore } from '@sparkii/approval';
import { dirnamePath, joinPath } from '@sparkii/approval';
import {
  hasDrawioSource,
  readDrawioProvenance,
  readFigureProvenance,
} from '../../../shared/artifacts/figure-provenance.js';
import { normalizeArtifactPath } from '../../../shared/artifacts/paths.js';
import type { WorkspaceFileFence } from '../security/workspace-file-service.js';

/** 白名单里的 op（队列只写字节/文本，没有 rename/delete/move）。 */
export type PipelineWriteOp = 'write' | 'writeBytes';

export type PipelinePrincipalErrorCode =
  | 'DENIED'
  | 'INVALID'
  | 'MANUAL_CONFLICT'
  | 'IO_FAILED'
  | 'NO_SESSION';

export interface PipelineDerivedWriteRequest {
  /** 已 admit 过的工作区根（由产物服务从会话/工作区身份算出）。 */
  workspaceRoot: string;
  workspaceId: string;
  /** 会话租约；`null` = workspace 级内部身份（无活跃会话仍继续对账）。 */
  sessionId: string | null;
  path: string;
  content?: string;
  bytesBase64?: string;
  derivedFrom: { specPath: string; specVersion: string };
  /** 人工图写回令牌（只有「用新源重绘」带它）。 */
  userConfirmed?: { token: string };
}

export type PipelinePrincipalResult =
  | { ok: true; op: PipelineWriteOp; path: string }
  | { ok: false; code: PipelinePrincipalErrorCode; reason: string };

/**
 * `output/figures/<name>.(png|drawio)`。
 *
 * 文件名允许 Unicode 字母/数字：素材占位图叫 `pending-营业执照-ab12cd34.png`（P2b 契约），
 * 若照附录 B4 的纯 ASCII 字符集，导出期占位图会被自己的白名单拒掉。
 * 分隔符/扩展名仍然钉死；`..`、斜杠、控制字符在 `normalizeArtifactPath` 就已拒绝。
 */
export const PIPELINE_FIGURE_PATH_RE = /^output\/figures\/[\p{L}\p{N}._-]+\.(png|drawio)$/u;
/** `output/.pipeline/(manual-backup|staging)/<name>`（备份/占位图指纹）。 */
export const PIPELINE_INTERNAL_PATH_RE = /^output\/\.pipeline\/(manual-backup|staging)\/[\p{L}\p{N}._-]+$/u;

export function isPipelineWritablePath(relative: string): boolean {
  return PIPELINE_FIGURE_PATH_RE.test(relative) || PIPELINE_INTERNAL_PATH_RE.test(relative);
}

export interface PipelinePrincipalIo {
  read(target: string): Promise<Buffer | null>;
  write(target: string, bytes: Buffer): Promise<void>;
}

const defaultIo: PipelinePrincipalIo = {
  async read(target) {
    try {
      return await readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  },
  async write(target, bytes) {
    await mkdir(dirnamePath(target), { recursive: true });
    // 原子替换：与用户写盘同一个 temp + rename 口径。
    const temp = joinPath(dirnamePath(target), `.${Math.random().toString(36).slice(2)}.tmp`);
    await writeFile(temp, bytes);
    await rename(temp, target);
  },
};

export interface PipelinePrincipalDeps {
  fence: WorkspaceFileFence;
  audit: Pick<AuditStore, 'append'>;
  io?: PipelinePrincipalIo;
  now?: () => number;
}

export interface PipelinePrincipal {
  /**
   * 自动推导写（管线自己的 PNG / 占位指纹）。返回值只表达"落盘是否成功"，
   * 失败码与审计都带原因；调用方把 `MANUAL_CONFLICT` 当永久码处理。
   */
  writeDerived(req: PipelineDerivedWriteRequest): Promise<PipelinePrincipalResult>;
  /** 人工图写回（必须带令牌）：backup → write → audit。 */
  writeUserConfirmed(req: PipelineDerivedWriteRequest): Promise<PipelinePrincipalResult>;
}

/** 目标是否"我们画的"（有出处）。 */
function ownedByPipeline(
  kind: 'png' | 'drawio',
  existing: Buffer | null,
): boolean {
  if (!existing) return true; // 目标不存在：创建不受出处限制
  if (kind === 'png') {
    return readFigureProvenance(existing) !== null || hasDrawioSource(existing);
  }
  return readDrawioProvenance(existing.toString('utf8')) !== null;
}

export function createPipelinePrincipal(deps: PipelinePrincipalDeps): PipelinePrincipal {
  const io = deps.io ?? defaultIo;
  const now = deps.now ?? (() => Date.now());

  const audit = async (
    req: PipelineDerivedWriteRequest,
    op: PipelineWriteOp,
    decision: 'allowed' | 'denied',
    ruleId: string,
    reason?: string,
    digest?: { bytes: number; sha256: string },
  ) => {
    await deps.audit.append({
      actor: 'artifact-pipeline',
      action: `workspace-file.${op}`,
      resource: req.path,
      decision,
      ruleId,
      // 审计可区分：who（actor）/ what（spec 出处）/ which session（租约或 null）。
      payloadSummary: JSON.stringify({
        workspaceId: req.workspaceId,
        specPath: req.derivedFrom.specPath,
        specVersion: req.derivedFrom.specVersion,
        ...(digest ? { bytes: digest.bytes, sha256: digest.sha256 } : {}),
        ...(reason ? { reason } : {}),
      }),
      sessionId: req.sessionId ?? undefined,
      risk: 'write',
      scope: 'workspace',
    }).catch(() => {});
  };

  /** 被拒：admission/白名单先拒，**不落盘**，然后记 denied（顺序可断言）。 */
  const deny = async (
    req: PipelineDerivedWriteRequest,
    op: PipelineWriteOp,
    code: PipelinePrincipalErrorCode,
    reason: string,
    ruleId: string,
  ): Promise<PipelinePrincipalResult> => {
    await audit(req, op, 'denied', ruleId, reason);
    return { ok: false, code, reason };
  };

  const attempt = async (
    req: PipelineDerivedWriteRequest,
    userConfirmed: boolean,
  ): Promise<PipelinePrincipalResult> => {
    const op: PipelineWriteOp = typeof req.content === 'string' && typeof req.bytesBase64 !== 'string'
      ? 'write'
      : 'writeBytes';
    const ruleId = userConfirmed
      ? 'workspace-file.pipeline-user-confirmed'
      : 'workspace-file.pipeline-derived';

    // 0) 令牌写在最前面判：人工写回没有确认就不是"人工写回"。
    if (userConfirmed && !String(req.userConfirmed?.token ?? '').trim()) {
      return deny(req, op, 'MANUAL_CONFLICT', '人工图写回需要 userConfirmed 令牌', ruleId);
    }

    // 1) admission：与用户写盘同一个实现，内部身份没有旁路。
    const admitted = await deps.fence.admit(req.workspaceRoot);
    if (!admitted.ok) {
      return deny(req, op, admitted.code === 'NO_WORKSPACE' ? 'NO_SESSION' : 'DENIED', admitted.reason, ruleId);
    }

    // 2) 路径白名单：只看归一后的工作区相对路径（穿越直接归一失败）。
    const relative = normalizeArtifactPath(req.path);
    if (!relative || !isPipelineWritablePath(relative)) {
      return deny(req, op, 'DENIED', '路径不在产物管线白名单内', ruleId);
    }

    // 3) 必填 + 非空：0 字节写等于变相删除。
    if (op === 'writeBytes' && typeof req.bytesBase64 !== 'string') {
      return deny(req, op, 'INVALID', 'bytesBase64 required', ruleId);
    }
    if (op === 'write' && typeof req.content !== 'string') {
      return deny(req, op, 'INVALID', 'content required', ruleId);
    }
    const bytes = op === 'write'
      ? Buffer.from(String(req.content ?? ''), 'utf8')
      : Buffer.from(String(req.bytesBase64 ?? ''), 'base64');
    if (bytes.length === 0) {
      return deny(req, op, 'INVALID', '拒绝 0 字节写', ruleId);
    }

    // 4) verifyTarget：reparse / 别名 / 穿越 / 保留目录，一律拒。
    const verified = await deps.fence.verifyTarget(admitted.ctx, relative, true);
    if (!verified.ok) {
      return deny(req, op, verified.code === 'INVALID' ? 'INVALID' : 'DENIED', verified.reason, ruleId);
    }
    const target = verified.target;

    try {
      // 5) 出处判定：只对 figures/*.(png|drawio) 有意义；内部暂存/备份不判。
      const figureMatch = /^output\/figures\/.*\.(png|drawio)$/.exec(relative);
      if (figureMatch) {
        const kind = figureMatch[1] as 'png' | 'drawio';
        const existing = await io.read(target);
        if (existing && existing.length > 0 && !ownedByPipeline(kind, existing) && !userConfirmed) {
          return deny(
            req,
            op,
            'MANUAL_CONFLICT',
            kind === 'png'
              ? '目标 PNG 没有 sparkii/mxfile 出处（人工图），拒绝自动覆盖'
              : '目标 .drawio 没有出处标记，拒绝自动覆盖',
            ruleId,
          );
        }

        // 6) 人工写回：先把原字节备份到 output/.pipeline/manual-backup/，再写回。
        if (userConfirmed && existing && existing.length > 0) {
          const backupRel = `output/.pipeline/manual-backup/${relative.split('/').pop()}.${now()}.bak`;
          const backup = await deps.fence.verifyTarget(admitted.ctx, backupRel, true);
          if (!backup.ok) {
            return deny(req, op, 'DENIED', `备份路径不可写：${backup.reason}`, ruleId);
          }
          await io.write(backup.target, existing);
        }
      }

      // 7) 落盘（writeBytes 内部就是 temp + rename，等价原子提升）。
      await io.write(target, bytes);
    } catch (error) {
      return deny(req, op, 'IO_FAILED', error instanceof Error ? error.message : String(error), ruleId);
    }

    // 8) 审计在落盘之后（顺序：admission → write → audit）。
    await audit(req, op, 'allowed', ruleId, undefined, {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    return { ok: true, op, path: relative };
  };

  return {
    writeDerived: (req) => attempt(req, false),
    writeUserConfirmed: (req) => attempt(req, true),
  };
}
