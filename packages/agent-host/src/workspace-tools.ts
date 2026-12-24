import { randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type {
  ActionExecutionResult,
  RuntimeActionRequest,
} from './runtime-actions.js';
import {
  isPlatformReservedPath,
  preflightToolPath,
  workspaceGuardError,
  WorkspaceGuardError,
} from './workspace-guard.js';
import { reportToolAudit, type ToolAuditReporter } from './tool-audit.js';
import { TOOL_ANNOTATIONS, withToolAnnotations } from './tool-annotations.js';

export interface WorkspaceToolContext {
  cwd: string;
  workspaceRoot: string;
  requestAction(request: RuntimeActionRequest): Promise<ActionExecutionResult>;
  reportToolOutcome?: ToolAuditReporter;
}

async function rejectReservedDescendants(absolutePath: string): Promise<void> {
  let info;
  try {
    info = await lstat(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  // Do not follow links. Main separately rejects reparse points during the
  // actual mutation; this preflight fences retained children before approval.
  if (!info.isDirectory() || info.isSymbolicLink()) return;
  for (const entry of await readdir(absolutePath)) {
    const child = join(absolutePath, entry);
    if (isPlatformReservedPath(child)) {
      throw new Error(`拒绝访问:${child} .sparkii 是平台保留目录`);
    }
    await rejectReservedDescendants(child);
  }
}

async function targetPath(
  ctx: WorkspaceToolContext,
  value: unknown,
): Promise<{ absolutePath: string; rawPath: string; resolvedPath: string }> {
  const rawPath = String(value ?? '').trim();
  if (!rawPath) {
    throw new WorkspaceGuardError(
      'INVALID_PATH',
      `拒绝访问：[INVALID_PATH] 路径不能为空（工作区根：${ctx.workspaceRoot}）。请提供工作区内的相对路径或绝对路径。`,
      rawPath,
      ctx.workspaceRoot,
      ctx.workspaceRoot,
    );
  }
  const resolved = await preflightToolPath(ctx.workspaceRoot, rawPath);
  if (!resolved.ok) throw workspaceGuardError(resolved);
  try {
    await rejectReservedDescendants(resolved.canonicalPath);
  } catch (error) {
    if (error instanceof WorkspaceGuardError) throw error;
    if (error instanceof Error && error.message.includes('.sparkii')) {
      throw new WorkspaceGuardError(
        'PLATFORM_RESERVED',
        `拒绝访问：[PLATFORM_RESERVED] 路径 "${rawPath}" 包含平台保留目录 .sparkii（工作区根：${ctx.workspaceRoot}）：.sparkii 是平台保留目录。`,
        rawPath,
        resolved.canonicalPath,
        ctx.workspaceRoot,
      );
    }
    throw error;
  }
  return { absolutePath: resolved.canonicalPath, rawPath, resolvedPath: resolved.canonicalPath };
}

function reportWorkspaceToolError(
  ctx: WorkspaceToolContext,
  toolName: string,
  toolCallId: string,
  rawPath: string,
  resolvedPath: string,
  error: unknown,
): void {
  if ((error as { mainAudited?: boolean } | undefined)?.mainAudited) return;
  const denied = error instanceof WorkspaceGuardError;
  const code = denied
    ? error.code
    : (typeof (error as NodeJS.ErrnoException | undefined)?.code === 'string'
        && /^[A-Z0-9_]+$/.test((error as NodeJS.ErrnoException).code!))
      ? (error as NodeJS.ErrnoException).code!
      : 'TOOL_EXECUTION_FAILED';
  reportToolAudit(ctx.reportToolOutcome, {
    decision: denied ? 'denied' : 'failed',
    toolName,
    toolCallId,
    rawPath,
    resolvedPath,
    workspaceRoot: ctx.workspaceRoot,
    code,
    ruleId: denied ? `tool.guard.${code.toLowerCase()}` : 'tool.execution.failed',
  });
}

async function executeAction(
  ctx: WorkspaceToolContext,
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; text: string }>; details: unknown }> {
  const result = await ctx.requestAction({
    requestId: randomUUID(),
    toolCallId,
    toolName,
    args,
  });
  if (result.status !== 'executed') {
    const message = result.error?.message ?? result.decision.reason;
    const error = new Error(`${toolName}未执行:${result.status}:${message}`);
    (error as Error & { mainAudited?: boolean }).mainAudited = true;
    throw error;
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(result.result ?? { ok: true }) }],
    details: result.result ?? {},
  };
}

export function createDeleteToolDefinition(
  ctx: WorkspaceToolContext,
): ToolDefinition<any, any, any> {
  return withToolAnnotations({
    name: 'delete',
    label: '删除',
    description: '删除工作区内普通文件或子目录。不能删除 Workspace 根或受保护对象。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区内的相对或绝对路径' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    execute: async (toolCallId: string, params: { path?: unknown }) => {
      const rawPath = String(params?.path ?? '').trim();
      let resolvedPath = rawPath;
      try {
        const target = await targetPath(ctx, params?.path);
        resolvedPath = target.resolvedPath;
        return await executeAction(ctx, toolCallId, 'delete', { path: target.absolutePath });
      } catch (error) {
        if (error instanceof WorkspaceGuardError && error.resolvedPath) resolvedPath = error.resolvedPath;
        reportWorkspaceToolError(ctx, 'delete', toolCallId, rawPath, resolvedPath, error);
        throw error;
      }
    },
  }, TOOL_ANNOTATIONS.destructive) as ToolDefinition<any, any, any>;
}

export function createMoveToolDefinition(
  ctx: WorkspaceToolContext,
): ToolDefinition<any, any, any> {
  return withToolAnnotations({
    name: 'move',
    label: '移动',
    description: '移动或重命名工作区内普通文件或子目录。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '工作区内的源路径' },
        to: { type: 'string', description: '工作区内的目标路径' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    execute: async (
      toolCallId: string,
      params: { from?: unknown; to?: unknown },
    ) => {
      let rawPath = String(params?.from ?? '').trim();
      let resolvedPath = rawPath;
      try {
        const from = await targetPath(ctx, params?.from);
        resolvedPath = from.resolvedPath;
        rawPath = from.rawPath;
        const to = await targetPath(ctx, params?.to);
        return await executeAction(ctx, toolCallId, 'move', {
          from: from.absolutePath,
          to: to.absolutePath,
        });
      } catch (error) {
        if (error instanceof WorkspaceGuardError) {
          if (error.rawPath) rawPath = error.rawPath;
          if (error.resolvedPath) resolvedPath = error.resolvedPath;
        }
        reportWorkspaceToolError(ctx, 'move', toolCallId, rawPath, resolvedPath, error);
        throw error;
      }
    },
  }, TOOL_ANNOTATIONS.write) as ToolDefinition<any, any, any>;
}
