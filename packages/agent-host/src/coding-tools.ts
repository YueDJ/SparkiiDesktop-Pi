import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { access, readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { classifyHighRiskSegment } from '@sparkii/approval';
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type {
  ActionExecutionResult,
  RuntimeActionRequest,
} from './runtime-actions.js';
import { TOOL_ANNOTATIONS, withToolAnnotations } from './tool-annotations.js';
import {
  isPathInside,
  preflightToolPath,
  resolveAuthorizedReadPath,
  workspaceGuardError,
  WorkspaceGuardError,
} from './workspace-guard.js';
import { reportToolAudit, type ToolAuditReporter } from './tool-audit.js';

export interface CodingToolsContext {
  cwd: string;
  workspaceRoot: string;
  requestAction(request: RuntimeActionRequest): Promise<ActionExecutionResult>;
  recordSessionEntry?(customType: string, data: Record<string, unknown>): void;
  reportToolOutcome?: ToolAuditReporter;
}

const activeToolCallId = new AsyncLocalStorage<string>();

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
  executionMeta: Map<string, { canonicalPath?: string; backupPath?: string }>,
  mainReadAuthorized: Map<string, Set<string>>,
): ToolDefinition<any, any, any> {
  const original = def.execute.bind(def);
  return {
    ...def,
    execute: async (toolCallId: string, params: any, signal: any, onUpdate: any, sessionCtx: any) => {
      try {
        const rawPath = typeof params?.path === 'string' ? params.path : '';
        const resolved = await preflightToolPath(ctx.workspaceRoot, rawPath);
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
          const output = await original(
            toolCallId,
            { ...params, path: resolved.canonicalPath },
            signal,
            onUpdate,
            sessionCtx,
          );
          const info = executionMeta.get(toolCallId);
          if (info && output && typeof output === 'object') {
            return {
              ...output,
              details: {
                ...((output as { details?: Record<string, unknown> }).details ?? {}),
                ...(info.canonicalPath ? { path: info.canonicalPath } : {}),
                ...(info.backupPath ? { backupPath: info.backupPath } : {}),
              },
            };
          }
          return output;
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
      } finally {
        executionMeta.delete(toolCallId);
        mainReadAuthorized.delete(toolCallId);
      }
    },
  };
}

function withBashOptionsAdapter(def: ToolDefinition<any, any, any>): ToolDefinition<any, any, any> {
  const original = def.execute.bind(def);
  return {
    ...def,
    execute: (
      toolCallId: string,
      params: any,
      signal: any,
      onUpdateOrOptions: any,
      sessionCtx: any,
    ) => {
      if (
        onUpdateOrOptions
        && typeof onUpdateOrOptions === 'object'
        && typeof onUpdateOrOptions.onData === 'function'
      ) {
        const onData = onUpdateOrOptions.onData as (data: Buffer) => void;
        const onUpdate = (partial: { content?: Array<{ type?: string; text?: string }> } | undefined) => {
          const text = partial?.content?.[0]?.text;
          if (typeof text === 'string' && text) onData(Buffer.from(text));
        };
        return original(toolCallId, params, signal, onUpdate, sessionCtx);
      }
      return original(toolCallId, params, signal, onUpdateOrOptions, sessionCtx);
    },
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
  const executionMeta = new Map<string, { canonicalPath?: string; backupPath?: string }>();
  const mainReadAuthorized = new Map<string, Set<string>>();

  const authorizeLocalRead = async (absolutePath: string): Promise<void> => {
    const callId = activeToolCallId.getStore();
    const root = resolve(ctx.workspaceRoot);
    const canonicalRoot = await realpath(root).catch(() => root);
    const insideWorkspace = isPathInside(root, absolutePath)
      || isPathInside(canonicalRoot, absolutePath);
    const highRisk = classifyHighRiskSegment(absolutePath) !== undefined;
    if (insideWorkspace && !highRisk) return;
    if (callId && mainReadAuthorized.get(callId)?.has(absolutePath)) return;
    const result = await requestToolAction(ctx, 'read', { path: absolutePath });
    if (result.status !== 'executed') throw executionError('读取', result);
    if (callId) {
      let authorized = mainReadAuthorized.get(callId);
      if (!authorized) {
        authorized = new Set<string>();
        mainReadAuthorized.set(callId, authorized);
      }
      authorized.add(absolutePath);
    }
  };

  const bash = createBashToolDefinition(pathCwd, {
    operations: {
      exec: async (
        command: string,
        _cwd: string,
        opts: { onData: (data: Buffer) => void; timeout?: number },
      ) => {
        const requestedSeconds = opts?.timeout === undefined ? undefined : Number(opts.timeout);
        const timeout = requestedSeconds === undefined
          ? 60_000
          : Number.isFinite(requestedSeconds) && requestedSeconds > 0
            ? Math.max(1_000, Math.min(300_000, Math.floor(requestedSeconds * 1000)))
            : 60_000;
        const result = await requestToolAction(ctx, 'bash', {
          command,
          cwd: ctx.workspaceRoot,
          timeout,
        });
        if (result.status !== 'executed') throw executionError('Shell', result);
        const out = result.result as { exitCode?: number; output?: string; timedOut?: boolean } | undefined;
        if (typeof out?.output === 'string' && out.output) opts.onData(Buffer.from(out.output));
        return {
          exitCode: typeof out?.exitCode === 'number'
            ? out.exitCode
            : out?.timedOut
              ? 124
              : 1,
        };
      },
    },
  });

  const edit = createEditToolDefinition(pathCwd, {
    operations: {
      readFile: async (absolutePath: string) => {
        await authorizeLocalRead(absolutePath);
        const guarded = await resolveAuthorizedReadPath(absolutePath, { rejectReparse: true });
        if (!guarded.ok) {
          throw new WorkspaceGuardError(
            guarded.code,
            `拒绝访问：[${guarded.code}] ${guarded.message}`,
            absolutePath,
            guarded.resolvedPath ?? absolutePath,
            ctx.workspaceRoot,
          );
        }
        return readFile(guarded.canonicalPath);
      },
      access: async (absolutePath: string) => {
        await authorizeLocalRead(absolutePath);
        const guarded = await resolveAuthorizedReadPath(absolutePath, { rejectReparse: true });
        if (!guarded.ok) {
          throw new WorkspaceGuardError(
            guarded.code,
            guarded.message,
            absolutePath,
            guarded.resolvedPath ?? absolutePath,
            ctx.workspaceRoot,
          );
        }
        await access(guarded.canonicalPath);
      },
      writeFile: async (absolutePath: string, content: string) => {
        const result = await requestToolAction(ctx, 'edit', {
          path: absolutePath,
          content,
        });
        if (result.status !== 'executed') throw executionError('编辑', result);
        const info = result.result as { path?: string; backupPath?: string } | undefined;
        const callId = activeToolCallId.getStore();
        if (callId && info) {
          executionMeta.set(callId, { canonicalPath: info.path, backupPath: info.backupPath });
        }
      },
    },
  });

  const write = createWriteToolDefinition(pathCwd, {
    operations: {
      mkdir: async (dir: string) => {
        const resolved = await preflightToolPath(ctx.workspaceRoot, dir);
        if (!resolved.ok) throw workspaceGuardError(resolved);
      },
      writeFile: async (absolutePath: string, content: string) => {
        const result = await requestToolAction(ctx, 'write', {
          path: absolutePath,
          content,
        });
        if (result.status !== 'executed') throw executionError('写入', result);
        const info = result.result as { path?: string; backupPath?: string } | undefined;
        const callId = activeToolCallId.getStore();
        if (callId && info) {
          executionMeta.set(callId, { canonicalPath: info.path, backupPath: info.backupPath });
        }
      },
    },
  });

  return [
    withToolAnnotations(withBashOptionsAdapter(bash), TOOL_ANNOTATIONS.destructiveOpenWorld),
    withToolAnnotations(withWorkspacePathResolution(edit, ctx, executionMeta, mainReadAuthorized), TOOL_ANNOTATIONS.write),
    withToolAnnotations(withWorkspacePathResolution(write, ctx, executionMeta, mainReadAuthorized), TOOL_ANNOTATIONS.write),
  ].map(withToolCallScope);
}
