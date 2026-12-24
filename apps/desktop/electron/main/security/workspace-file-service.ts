/**
 * Generic workspace file service (platform capability, NO agent/business specifics).
 *
 * Exposes a small set of typed operations over a session's fixed workspace.
 * Every mutation is fenced by Workspace Admission (canonical path identity),
 * audited, and fails closed. It is the main-process counterpart to the renderer
 * P1 IPC channels and is usable by any agent — no per-agent branching.
 *
 * Security contract (approval-boundary design §4.3.1 / §9, product design R1):
 *  1. resolve the target workspace from the session record (single source of truth);
 *  2. admit the workspace root through `admitWorkspace` (protected roots, reparse
 *     points, canonical identity) — inability to prove the boundary fails closed;
 *  3. verify every target path is inside the canonical workspace root AND is not a
 *     reparse point / hard-link alias / trust anchor;
 *  4. perform the operation atomically where applicable;
 *  5. write an audit event (allow or deny) traceable to sessionId → project path;
 *  6. never throw raw success on any rejected operation.
 *
 * P1 抽出了 `createWorkspaceFileFence()`：admission + `verifyTarget` 这两步是**同一份
 * 实现**，普通用户写盘与产物管线的内部 principal（`artifact-pipeline`）都走它。
 * 内部身份不是"裸写路径"，只是换了 actor/白名单/审计 ruleId，围栏一厘米都不放宽。
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { AuditStore } from '@sparkii/approval';
import type { ChatSessionStore } from '../chat-session-store.js';
import { isPlatformReservedPath } from '@sparkii/agent-host';
import {
  admitWorkspace,
  dirnamePath,
  isSameOrDescendantPath,
  joinPath,
  relativePath,
  resolvePath,
  resolveSinglePath,
} from '@sparkii/approval';
import type { RuntimeSecurity } from '../runtime.js';
import {
  collectWorkspaceTree,
  WorkspaceTreeFenceError,
} from './workspace-tree-fence.js';
import { writeProjectClaimAtomic } from './project-claim-write.js';

export type WorkspaceFileOp =
  | 'read'
  | 'readBytes'
  | 'write'
  | 'writeBytes'
  | 'list'
  | 'mkdir'
  | 'delete'
  | 'rename'
  | 'move'
  | 'claim';

export interface WorkspaceFileRequest {
  sessionId: string;
  /** Workspace-relative path. Must be inside the session's fixed workspace. */
  path: string;
  /** UTF-8 content, required for write. */
  content?: string;
  /** Base64 binary content, required for writeBytes (e.g. PNG). */
  bytesBase64?: string;
  /** Destination (workspace-relative) for rename/move. */
  to?: string;
}

export type WorkspaceFileErrorCode =
  | 'DENIED' | 'INVALID' | 'IO_FAILED' | 'NO_SESSION' | 'NO_WORKSPACE';

interface WorkspaceFileDenied {
  ok: false;
  code: WorkspaceFileErrorCode;
  reason: string;
}

export type WorkspaceFileResult =
  | { ok: true; op: WorkspaceFileOp; path: string; content?: string; bytesBase64?: string; entries?: string[] }
  | WorkspaceFileDenied;

/**
 * 真实目标身份（verifyTarget 之后）：canonicalRelative 是经 realpath/canonicalRoot 解析后的
 * 规范化工作区相对路径（可解开 Windows 8.3 短名、大小写别名、符号路径等），供上层做
 * project.json 等路径策略判定，而不是只看原始请求字符串。
 */
export interface WorkspaceTargetResolution {
  sessionId: string;
  op: WorkspaceFileOp;
  rel: string;
  role: 'source' | 'target';
  target: string;
  canonicalRelative: string;
  content?: string;
  bytesBase64?: string;
}

export type WorkspaceTargetDecision =
  | {
    action: 'allow';
    /** write / writeBytes 改写后的 UTF-8 内容（可选）。 */
    content?: string;
    /** read / readBytes 返回前对文本的脱敏/变换（可选）。 */
    transformText?: (text: string) => string;
  }
  | { action: 'deny'; code: WorkspaceFileErrorCode; reason: string };

export type WorkspaceTargetPolicy = (
  info: WorkspaceTargetResolution,
) => Promise<WorkspaceTargetDecision> | WorkspaceTargetDecision;

export interface WorkspaceFileServiceDeps {
  chatSessions: ChatSessionStore;
  audit: AuditStore;
  security: RuntimeSecurity | undefined;
  subjectUserId: string;
}

export interface WorkspaceFenceContext {
  workspaceRoot: string;
  canonicalRoot: string;
  profileId: string;
}

export type WorkspaceFenceFailure = { ok: false; code: WorkspaceFileErrorCode; reason: string };
export type WorkspaceFenceSuccess = { ok: true };

export interface WorkspaceFileFence {
  /** Admit a workspace root and return its canonical boundaries (fails closed). */
  admit(workspaceRoot: string, profileId?: string): Promise<(WorkspaceFenceSuccess & { ctx: WorkspaceFenceContext }) | WorkspaceFenceFailure>;
  /**
   * Verify a target path is inside the admitted workspace and not a link/alias.
   * `allowMissing` permits creating a path that does not exist yet (write/mkdir).
   * Returns the canonical absolute target on success.
   */
  verifyTarget(
    ctx: WorkspaceFenceContext,
    rel: string,
    allowMissing: boolean,
  ): Promise<(WorkspaceFenceSuccess & { target: string }) | WorkspaceFenceFailure>;
}

/**
 * The fence shared by the user-facing workspace file service and the pipeline
 * principal. Kept as a factory (not per-call) so both entry points use literally
 * the same `admitWorkspace` + `verifyTarget` implementation.
 */
export function createWorkspaceFileFence(security: RuntimeSecurity | undefined): WorkspaceFileFence {
  return {
    async admit(workspaceRoot, profileId) {
      if (!security) return { ok: false, code: 'DENIED', reason: 'security layer unavailable' };
      const root = String(workspaceRoot ?? '').trim();
      if (!root) return { ok: false, code: 'NO_WORKSPACE', reason: 'session workspace missing' };
      const admission = await admitWorkspace({
        target: root,
        protectedRoots: security.protectedRoots,
        probe: security.pathProbe,
      });
      if (!admission.ok || !admission.canonicalPath) {
        return { ok: false, code: 'DENIED', reason: admission.reason ?? 'workspace admission failed' };
      }
      return {
        ok: true,
        ctx: {
          workspaceRoot: resolveSinglePath(root),
          canonicalRoot: resolveSinglePath(admission.canonicalPath),
          profileId: String(profileId ?? ''),
        },
      };
    },

    async verifyTarget(ctx, rel, allowMissing) {
      if (!security) return { ok: false, code: 'DENIED', reason: 'security layer unavailable' };
      const absolute = resolvePath(ctx.workspaceRoot, rel);
      // Lexical check first (catches .., absolute escapes) against canonical root.
      if (!isSameOrDescendantPath(ctx.canonicalRoot, absolute)) {
        return { ok: false, code: 'DENIED', reason: 'target escaped the workspace' };
      }
      const inspected = await security.pathProbe.inspect(absolute);
      if (isPlatformReservedPath(inspected.canonicalPath)) {
        return { ok: false, code: 'DENIED', reason: '.sparkii 是平台保留目录' };
      }
      let component = absolute;
      while (component !== ctx.workspaceRoot && isSameOrDescendantPath(ctx.workspaceRoot, component)) {
        const info = await security.pathProbe.inspect(component);
        if (info.isReparsePoint) {
          return { ok: false, code: 'DENIED', reason: 'target path component is a reparse point' };
        }
        component = dirnamePath(component);
      }
      if (inspected.isReparsePoint) {
        return { ok: false, code: 'DENIED', reason: 'target is a reparse point' };
      }
      if (inspected.exists && !inspected.isDirectory) {
        const info = await lstat(inspected.canonicalPath, { bigint: true });
        if (info.nlink > 1n) {
          return { ok: false, code: 'DENIED', reason: 'target is a hard-link alias' };
        }
      }
      if (!inspected.exists && !allowMissing) {
        return { ok: false, code: 'INVALID', reason: 'target does not exist' };
      }
      // Canonical identity must still be inside the root (defeats symlink parents).
      if (!isSameOrDescendantPath(ctx.canonicalRoot, resolveSinglePath(inspected.canonicalPath))) {
        return { ok: false, code: 'DENIED', reason: 'canonical target escaped the workspace' };
      }
      return { ok: true, target: inspected.canonicalPath };
    },
  };
}

function workspaceRelative(path: string): string | null {
  const value = String(path ?? '');
  if (!value) return null;
  if (value.includes('\0')) return null;
  return value;
}

function deny(
  deps: WorkspaceFileServiceDeps,
  req: WorkspaceFileRequest,
  op: WorkspaceFileOp,
  code: WorkspaceFileErrorCode,
  reason: string,
  ctx?: WorkspaceFenceContext,
): WorkspaceFileDenied {
  // Fail closed AND leave a trace — a rejected write is still an audited event.
  void deps.audit.append({
    actor: deps.subjectUserId,
    action: `workspace-file.${op}`,
    resource: req.path,
    decision: 'failed',
    ruleId: `workspace-file.${code.toLowerCase()}`,
    payloadSummary: JSON.stringify({ reason, sessionId: req.sessionId, projectPath: ctx?.workspaceRoot }),
    sessionId: req.sessionId,
  }).catch(() => {});
  return { ok: false, code, reason };
}

export function createWorkspaceFileService(deps: WorkspaceFileServiceDeps) {
  const fence = createWorkspaceFileFence(deps.security);

  /**
   * Resolve + admit the session's workspace and return canonical boundaries.
   * Never trust a renderer-supplied workspace path — always derive from session.
   */
  const resolveContext = async (
    req: WorkspaceFileRequest,
    op: WorkspaceFileOp,
  ): Promise<WorkspaceFenceContext | WorkspaceFileDenied> => {
    const rec = deps.chatSessions.get(req.sessionId);
    if (!rec) return deny(deps, req, op, 'NO_SESSION', 'session not found');
    if (!String(rec.workspacePath ?? '').trim()) {
      return deny(deps, req, op, 'NO_WORKSPACE', 'session workspace missing');
    }
    const admitted = await fence.admit(String(rec.workspacePath ?? ''), rec.profileId);
    if (!admitted.ok) return deny(deps, req, op, admitted.code, admitted.reason);
    return { ...admitted.ctx, profileId: rec.profileId };
  };

  /**
   * Verify a target path is inside the admitted workspace and not a link/alias.
   * `allowMissing` permits creating a path that does not exist yet (write/mkdir).
   */
  const verifyTarget = async (
    req: WorkspaceFileRequest,
    op: WorkspaceFileOp,
    ctx: WorkspaceFenceContext,
    rel: string,
    allowMissing: boolean,
  ): Promise<string | WorkspaceFileDenied> => {
    const verified = await fence.verifyTarget(ctx, rel, allowMissing);
    if (!verified.ok) return deny(deps, req, op, verified.code, verified.reason, ctx);
    return verified.target;
  };

  const fenceTree = (target: string) => collectWorkspaceTree(
    target,
    async (path) => (await deps.security!.pathProbe.inspect(path)).isReparsePoint,
  );

  const canonicalRelativeOf = (ctx: WorkspaceFenceContext, target: string): string => {
    const rel = relativePath(ctx.canonicalRoot, target).replace(/\\/g, '/').replace(/^\.\/+/g, '');
    return rel === '' ? '.' : rel;
  };
  const applyPolicy = async (
    policy: WorkspaceTargetPolicy | undefined,
    req: WorkspaceFileRequest,
    op: WorkspaceFileOp,
    ctx: WorkspaceFenceContext,
    rel: string,
    target: string,
    role: 'source' | 'target',
  ): Promise<WorkspaceTargetDecision> => {
    if (!policy) return { action: 'allow' };
    try {
      return await policy({
        sessionId: req.sessionId,
        op,
        rel,
        role,
        target,
        canonicalRelative: canonicalRelativeOf(ctx, target),
        ...(typeof req.content === 'string' ? { content: req.content } : {}),
        ...(typeof req.bytesBase64 === 'string' ? { bytesBase64: req.bytesBase64 } : {}),
      });
    } catch (error) {
      return { action: 'deny', code: 'DENIED', reason: error instanceof Error ? error.message : 'target policy failed' };
    }
  };
  const auditOk = async (req: WorkspaceFileRequest, op: WorkspaceFileOp, ctx: WorkspaceFenceContext) => {
    await deps.audit.append({
      actor: deps.subjectUserId,
      action: `workspace-file.${op}`,
      resource: req.path,
      decision: 'allowed',
      ruleId: 'workspace-file.allowed',
      payloadSummary: JSON.stringify({ sessionId: req.sessionId, projectPath: ctx.workspaceRoot }),
      sessionId: req.sessionId,
    }).catch(() => {});
  };

  return {
    async execute(
      op: WorkspaceFileOp,
      req: WorkspaceFileRequest,
      policy?: WorkspaceTargetPolicy,
    ): Promise<WorkspaceFileResult> {
      const rel = workspaceRelative(req.path);
      if (rel === null) return deny(deps, req, op, 'INVALID', 'invalid path');
      if (isPlatformReservedPath(rel)) {
        return deny(deps, req, op, 'DENIED', '.sparkii 是平台保留目录，只能通过记忆设置访问');
      }

      const ctxOrErr = await resolveContext(req, op);
      if ('ok' in ctxOrErr && ctxOrErr.ok === false) return ctxOrErr;
      const ctx = ctxOrErr as WorkspaceFenceContext;

      try {
        switch (op) {
          case 'read': {
            const target = await verifyTarget(req, op, ctx, rel, false);
            if (typeof target !== 'string') return target;
            const info = await stat(target);
            if (!info.isFile()) return deny(deps, req, op, 'INVALID', 'not a file', ctx);
            const decision = await applyPolicy(policy, req, op, ctx, rel, target, 'source');
            if (decision.action === 'deny') return deny(deps, req, op, decision.code, decision.reason, ctx);
            let content = await readFile(target, 'utf8');
            if (decision.transformText) content = decision.transformText(content);
            await auditOk(req, op, ctx);
            return { ok: true, op, path: rel, content };
          }
          case 'readBytes': {
            const target = await verifyTarget(req, op, ctx, rel, false);
            if (typeof target !== 'string') return target;
            const info = await stat(target);
            if (!info.isFile()) return deny(deps, req, op, 'INVALID', 'not a file', ctx);
            const decision = await applyPolicy(policy, req, op, ctx, rel, target, 'source');
            if (decision.action === 'deny') return deny(deps, req, op, decision.code, decision.reason, ctx);
            let bytes = await readFile(target);
            if (decision.transformText) bytes = Buffer.from(decision.transformText(bytes.toString('utf8')), 'utf8');
            await auditOk(req, op, ctx);
            return { ok: true, op, path: rel, bytesBase64: bytes.toString('base64') };
          }
          case 'write': {
            if (typeof req.content !== 'string') return deny(deps, req, op, 'INVALID', 'content required', ctx);
            const target = await verifyTarget(req, op, ctx, rel, true);
            if (typeof target !== 'string') return target;
            const decision = await applyPolicy(policy, req, op, ctx, rel, target, 'source');
            if (decision.action === 'deny') return deny(deps, req, op, decision.code, decision.reason, ctx);
            const content = typeof decision.content === 'string' ? decision.content : req.content;
            await mkdir(dirnamePath(target), { recursive: true });
            // Atomic replace via temp file in the same directory.
            const temp = joinPath(dirnamePath(target), `.${Math.random().toString(36).slice(2)}.tmp`);
            await writeFile(temp, content, 'utf8');
            await rename(temp, target);
            await auditOk(req, op, ctx);
            return { ok: true, op, path: rel };
          }
          case 'writeBytes': {
            if (typeof req.bytesBase64 !== 'string') return deny(deps, req, op, 'INVALID', 'bytesBase64 required', ctx);
            const target = await verifyTarget(req, op, ctx, rel, true);
            if (typeof target !== 'string') return target;
            const decision = await applyPolicy(policy, req, op, ctx, rel, target, 'source');
            if (decision.action === 'deny') return deny(deps, req, op, decision.code, decision.reason, ctx);
            const bytes = typeof decision.content === 'string'
              ? Buffer.from(decision.content, 'utf8')
              : Buffer.from(req.bytesBase64, 'base64');
            await mkdir(dirnamePath(target), { recursive: true });
            const temp = joinPath(dirnamePath(target), `.${Math.random().toString(36).slice(2)}.tmp`);
            await writeFile(temp, bytes);
            await rename(temp, target);
            await auditOk(req, op, ctx);
            return { ok: true, op, path: rel };
          }
          case 'mkdir': {
            const target = await verifyTarget(req, op, ctx, rel, true);
            if (typeof target !== 'string') return target;
            const decision = await applyPolicy(policy, req, op, ctx, rel, target, 'source');
            if (decision.action === 'deny') return deny(deps, req, op, decision.code, decision.reason, ctx);
            await mkdir(target, { recursive: true });
            await auditOk(req, op, ctx);
            return { ok: true, op, path: rel };
          }
          case 'list': {
            const target = await verifyTarget(req, op, ctx, rel, false);
            if (typeof target !== 'string') return target;
            const info = await stat(target);
            if (!info.isDirectory()) return deny(deps, req, op, 'INVALID', 'not a directory', ctx);
            const entries = (await readdir(target)).filter((entry) => entry.toLowerCase() !== '.sparkii');
            await auditOk(req, op, ctx);
            return { ok: true, op, path: rel, entries };
          }
          case 'delete': {
            const target = await verifyTarget(req, op, ctx, rel, false);
            if (typeof target !== 'string') return target;
            if (resolveSinglePath(target) === ctx.canonicalRoot) {
              return deny(deps, req, op, 'DENIED', 'workspace root cannot be deleted', ctx);
            }
            const decision = await applyPolicy(policy, req, op, ctx, rel, target, 'source');
            if (decision.action === 'deny') return deny(deps, req, op, decision.code, decision.reason, ctx);
            await fenceTree(target);
            await rm(target, { recursive: true, force: false });
            await auditOk(req, op, ctx);
            return { ok: true, op, path: rel };
          }
          case 'claim': {
            // Main-only §8.4 N7: fenced atomic project.json claim write.
            if (typeof req.content !== 'string') return deny(deps, req, op, 'INVALID', 'content required', ctx);
            const target = await verifyTarget(req, op, ctx, rel, false);
            if (typeof target !== 'string') return target;
            const info = await stat(target);
            if (!info.isFile()) return deny(deps, req, op, 'INVALID', 'not a file', ctx);
            const slash = rel.lastIndexOf('/');
            const dirRel = slash >= 0 ? rel.slice(0, slash + 1) : '';
            const tempName = `project.json.claim-${randomUUID()}.tmp`;
            const tempRel = `${dirRel}${tempName}`;
            const tempTarget = await verifyTarget(req, op, ctx, tempRel, true);
            if (typeof tempTarget !== 'string') return tempTarget;
            const written = await writeProjectClaimAtomic({ target, temp: tempTarget, content: req.content });
            if (!written.ok) return deny(deps, req, op, 'IO_FAILED', written.reason, ctx);
            await auditOk(req, op, ctx);
            return { ok: true, op, path: rel };
          }
          case 'rename':
          case 'move': {
            const from = await verifyTarget(req, op, ctx, rel, false);
            if (typeof from !== 'string') return from;
            const toRel = typeof req.to === 'string' ? workspaceRelative(req.to) : null;
            if (toRel === null) return deny(deps, req, op, 'INVALID', 'invalid destination', ctx);
            const to = await verifyTarget(req, op, ctx, toRel, true);
            if (typeof to !== 'string') return to;
            if (resolveSinglePath(from) === ctx.canonicalRoot || resolveSinglePath(to) === ctx.canonicalRoot) {
              return deny(deps, req, op, 'DENIED', 'workspace root cannot be moved', ctx);
            }
            const fromDecision = await applyPolicy(policy, req, op, ctx, rel, from, 'source');
            if (fromDecision.action === 'deny') return deny(deps, req, op, fromDecision.code, fromDecision.reason, ctx);
            const toDecision = await applyPolicy(policy, req, op, ctx, toRel, to, 'target');
            if (toDecision.action === 'deny') return deny(deps, req, op, toDecision.code, toDecision.reason, ctx);
            await fenceTree(from);
            await mkdir(dirnamePath(to), { recursive: true });
            await rename(from, to);
            await auditOk(req, op, ctx);
            return { ok: true, op, path: toRel };
          }
          default:
            return deny(deps, req, op, 'INVALID', 'unsupported operation', ctx);
        }
      } catch (error) {
        if (error instanceof WorkspaceTreeFenceError) {
          return deny(deps, req, op, 'DENIED', error.message, ctx);
        }
        return deny(
          deps, req, op, 'IO_FAILED',
          error instanceof Error ? error.message : String(error),
          ctx,
        );
      }
    },
  };
}

export type WorkspaceFileService = ReturnType<typeof createWorkspaceFileService>;
