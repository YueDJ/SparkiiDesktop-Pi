import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  ActionExecutionResult,
  RuntimeActionRequest,
} from "./runtime-actions.js";
import {
  isPathWithinWorkspace,
  isPlatformReservedPath,
  resolveGuardedReadPath,
  resolveWorkspacePath,
  workspaceGuardError,
  WorkspaceGuardError,
} from "./workspace-guard.js";
import { reportToolAudit, type ToolAuditReporter } from "./tool-audit.js";

export interface CodingToolsContext {
  cwd: string;
  workspaceRoot: string;
  requestAction(request: RuntimeActionRequest): Promise<ActionExecutionResult>;
  recordSessionEntry?(customType: string, data: Record<string, unknown>): void;
  reportToolOutcome?: ToolAuditReporter;
}

const activeToolCallId = new AsyncLocalStorage<string>();

async function guardPath(ctx: CodingToolsContext, absolutePath: string): Promise<void> {
  if (!(await isPathWithinWorkspace(ctx.workspaceRoot, absolutePath))) {
    throw new WorkspaceGuardError(
      'OUTSIDE_WORKSPACE',
      `拒绝访问：[OUTSIDE_WORKSPACE] 路径 "${absolutePath}" 不在工作区内（当前工作区根：${ctx.workspaceRoot}）。请使用相对工作区根的路径（如 input/manifest.md）或位于工作区内的绝对路径。`,
      absolutePath,
      absolutePath,
      ctx.workspaceRoot,
    );
  }
  if (isPlatformReservedPath(absolutePath)) {
    throw new WorkspaceGuardError(
      'PLATFORM_RESERVED',
      `拒绝访问：[PLATFORM_RESERVED] 路径 "${absolutePath}"：.sparkii 是平台保留目录（工作区根：${ctx.workspaceRoot}）。请改用不带 .sparkii 的工作区路径。`,
      absolutePath,
      absolutePath,
      ctx.workspaceRoot,
    );
  }
}

async function requestToolAction(
  ctx: CodingToolsContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<ActionExecutionResult> {
  return ctx.requestAction({
    requestId: randomUUID(),
    toolCallId: activeToolCallId.getStore(),
    toolName,
    args,
  });
}

function executionError(
  toolName: string,
  result: ActionExecutionResult,
): Error {
  const detail = result.error?.message ?? result.decision.reason;
  const error = new Error(`${toolName}未执行:${result.status}:${detail}`);
  // Main already wrote the action.denied / action.failed audit row for this
  // path; do not duplicate it as a local tool failure.
  (error as Error & { mainAudited?: boolean }).mainAudited = true;
  return error;
}

function toolErrorCode(error: unknown): string {
  if (error instanceof WorkspaceGuardError) return error.code;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /\b(ENOENT|EISDIR|EACCES|EPERM|ENOTDIR|EEXIST)\b/.exec(message)?.[1] ?? 'TOOL_EXECUTION_FAILED';
}

function reportCodingToolOutcome(
  ctx: CodingToolsContext,
  decision: 'denied' | 'failed',
  toolName: string,
  toolCallId: string,
  rawPath: string,
  resolvedPath: string,
  code: string,
  ruleId: string,
): void {
  reportToolAudit(ctx.reportToolOutcome, {
    decision,
    toolName,
    toolCallId,
    rawPath,
    resolvedPath,
    workspaceRoot: ctx.workspaceRoot,
    code,
    ruleId,
  });
}

function withWorkspacePathResolution(
  def: ToolDefinition<any, any, any>,
  ctx: CodingToolsContext,
): ToolDefinition<any, any, any> {
  const original = def.execute.bind(def);
  return {
    ...def,
    execute: async (toolCallId: string, params: any, signal: any, onUpdate: any, sessionCtx: any) => {
      const rawPath = typeof params?.path === 'string' ? params.path : '';
      if (!rawPath.trim()) {
        const message = `拒绝访问：[INVALID_PATH] 路径不能为空（工作区根：${ctx.workspaceRoot}）。请提供工作区内的相对路径或绝对路径。`;
        reportCodingToolOutcome(ctx, 'denied', def.name, toolCallId, rawPath, ctx.workspaceRoot, 'INVALID_PATH', 'tool.guard.invalid_path');
        throw new WorkspaceGuardError('INVALID_PATH', message, rawPath, ctx.workspaceRoot, ctx.workspaceRoot);
      }
      // Resolve relative paths against workspaceRoot (never Pi's ctx.cwd) and
      // hand the native tool an absolute canonical path. Hard-link rejection is
      // deferred to the post-Main authorization check in edit.readFile so the
      // existing Main read/write ordering stays intact.
      const resolved = await resolveWorkspacePath(ctx.workspaceRoot, rawPath, { deferHardlink: true, rejectReparse: true });
      if (!resolved.ok) {
        reportCodingToolOutcome(
          ctx,
          'denied',
          def.name,
          toolCallId,
          rawPath,
          resolved.resolvedPath,
          resolved.code,
          `tool.guard.${resolved.code.toLowerCase()}`,
        );
        throw workspaceGuardError(resolved);
      }
      try {
        return await original(
          toolCallId,
          { ...params, path: resolved.canonicalPath },
          signal,
          onUpdate,
          sessionCtx,
        );
      } catch (error) {
        if ((error as { mainAudited?: boolean } | undefined)?.mainAudited) throw error;
        const decision = error instanceof WorkspaceGuardError ? 'denied' : 'failed';
        const code = toolErrorCode(error);
        reportCodingToolOutcome(
          ctx,
          decision,
          def.name,
          toolCallId,
          rawPath,
          resolved.canonicalPath,
          code,
          decision === 'denied' ? `tool.guard.${code.toLowerCase()}` : 'tool.execution.failed',
        );
        throw error;
      }
    },
  };
}

function shellExec() {
  return async (_command: string, _cwd: string, opts: { onData: (data: Buffer) => void }) => {
    // Arbitrary host commands cannot prove they will not access .sparkii through aliases.
    opts.onData(Buffer.from('模型 Shell 已禁用：宿主命令无法证明不访问 .sparkii 保留目录\n'));
    return { exitCode: 1 };
  };
}

function withToolCallScope(def: ToolDefinition<any, any, any>): ToolDefinition<any, any, any> {
  const original = def.execute.bind(def);
  return {
    ...def,
    execute: (toolCallId: string, params: any, signal: any, onUpdate: any, sessionCtx: any) =>
      activeToolCallId.run(toolCallId, () => original(toolCallId, params, signal, onUpdate, sessionCtx)),
  };
}

export function createCodingToolDefinitions(ctx: CodingToolsContext): Array<ToolDefinition<any, any, any>> {
  // 会话锚点 cwd 只用于承载 Pi 进程与历史；工具的相对路径和执行
  // 必须落在用户可见的工作区根内。
  const pathCwd = ctx.workspaceRoot;

  const bash = createBashToolDefinition(pathCwd, {
    operations: {
      exec: shellExec(),
    },
  });

  const edit = createEditToolDefinition(pathCwd, {
    operations: {
      readFile: async (absolutePath: string) => {
        await guardPath(ctx, absolutePath);
        // Native edit reads and matches oldText before requesting its write.
        // Authorize the source read in Main first so aliases cannot act as a
        // protected-content oracle; access() above is metadata-only.
        const result = await requestToolAction(ctx, "read", {
          path: absolutePath,
        });
        if (result.status !== "executed") throw executionError("读取", result);
        const guarded = await resolveGuardedReadPath(ctx.workspaceRoot, absolutePath);
        if (!guarded.ok) {
          throw new WorkspaceGuardError(
            guarded.code,
            `拒绝访问：[${guarded.code}] 路径 "${absolutePath}" 校验失败：${guarded.message}（工作区根：${ctx.workspaceRoot}）。`,
            absolutePath,
            guarded.resolvedPath ?? absolutePath,
            ctx.workspaceRoot,
          );
        }
        return readFile(guarded.canonicalPath);
      },
      access: async (absolutePath: string) => {
        await guardPath(ctx, absolutePath);
        await access(absolutePath);
      },
      writeFile: async (absolutePath: string, content: string) => {
        await guardPath(ctx, absolutePath);
        const result = await requestToolAction(ctx, "edit", {
          path: absolutePath,
          content,
        });
        if (result.status !== "executed") throw executionError("编辑", result);
      },
    },
  });

  const write = createWriteToolDefinition(pathCwd, {
    operations: {
      mkdir: async (dir: string) => {
        await guardPath(ctx, dir);
      },
      writeFile: async (absolutePath: string, content: string) => {
        await guardPath(ctx, absolutePath);
        const result = await requestToolAction(ctx, "write", {
          path: absolutePath,
          content,
        });
        if (result.status !== "executed") throw executionError("写入", result);
      },
    },
  });

  return [bash, withWorkspacePathResolution(edit, ctx), withWorkspacePathResolution(write, ctx)]
    .map(withToolCallScope);
}
