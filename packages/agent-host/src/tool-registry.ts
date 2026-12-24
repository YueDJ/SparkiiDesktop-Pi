import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import {
  createReadToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { documentConnector, knowledgeConnector, reportConnector, sparkiiOntoConnector, type ToolDef, type ExternalToolDefinition } from "@sparkii/connectors";
import { classifyHighRiskSegment, type ProposalRequest } from "@sparkii/approval";
import { buildPiRuntimeTools, buildUnifiedPiRuntimeTools } from "./pi-runtime-tools.js";
import { TOOL_ANNOTATIONS, withToolAnnotations } from "./tool-annotations.js";
import { createCodingToolDefinitions } from "./coding-tools.js";
import {
  createDeleteToolDefinition,
  createMoveToolDefinition,
} from "./workspace-tools.js";
import { createMemoryToolDefinitions } from "./memory-tools.js";
import { createWorkspaceSearchToolDefinitions } from "./workspace-search-tools.js";
import type { ProposalDecision, ConnectorReadRequest, ConnectorReadResult } from "./pi-runtime-transport.js";
import type {
  ActionExecutionResult,
  RuntimeActionRequest,
} from "./runtime-actions.js";
import {
  isPathInside,
  isPlatformReservedPath,
  resolveAuthorizedReadPath,
  WorkspaceGuardError,
} from "./workspace-guard.js";
import { reportToolAudit, type ToolAuditReporter } from "./tool-audit.js";

export const WORKSPACE_NOT_CREATED = "工作区尚未创建（尚无写操作）。请先让智能体创建文件，或在输入框上方指定工作区。";

export interface RegistryContext {
  cwd: string;
  workspaceRoot?: string;
  skillsDir?: string;
  propose(request: ProposalRequest & { requestId: string }): Promise<ProposalDecision>;
  requestAction?(request: RuntimeActionRequest): Promise<ActionExecutionResult>;
  connectorRead?(request: ConnectorReadRequest): Promise<ConnectorReadResult>;
  /** Runtime-registered main tools, selected by the serialized saddle. */
  extraTools?: Array<ToolDef | ExternalToolDefinition>;
  unifiedTools?: string[];
  recordSessionEntry?(customType: string, data: Record<string, unknown>): void;
  reportToolOutcome?: ToolAuditReporter;
}

const CONNECTOR_TOOLS = new Map<string, ToolDef>(
  [documentConnector, knowledgeConnector, reportConnector, sparkiiOntoConnector].flatMap((c) => c.tools.map((t) => [t.name, t] as const)),
);

function toolErrorResult(text: string, code: string): {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError: true;
} {
  return { content: [{ type: "text", text }], details: { code }, isError: true };
}

function errorCode(error: unknown): string {
  if (error instanceof WorkspaceGuardError) return error.code;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /\b(ENOENT|EISDIR|EACCES|EPERM|ENOTDIR|EEXIST)\b/.exec(message)?.[1] ?? 'TOOL_EXECUTION_FAILED';
}

function withWorkspaceGuard(
  def: ToolDefinition,
  root: string,
  pathCwd: string,
  skillsDir?: string,
  requestAction?: RegistryContext["requestAction"],
  reportToolOutcome?: ToolAuditReporter,
): ToolDefinition {
  const original = def.execute.bind(def);
  const report = (
    decision: 'denied' | 'failed',
    toolCallId: string,
    rawPath: string,
    resolvedPath: string,
    code: string,
    ruleId: string,
  ) => reportToolAudit(reportToolOutcome, {
    decision,
    toolName: def.name,
    toolCallId,
    rawPath,
    resolvedPath,
    workspaceRoot: root,
    code,
    ruleId,
  });
  return {
    ...def,
    execute: async (toolCallId: string, params: any, signal: any, onUpdate: any, ctx: any) => {
      const path: unknown = params?.path;
      const rawPath = typeof path === 'string' && path.trim() ? path : '.';
      const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(pathCwd, rawPath);
      if (isPlatformReservedPath(absolute)) {
        report('denied', toolCallId, rawPath, absolute, 'PLATFORM_RESERVED', 'tool.guard.platform_reserved');
        return toolErrorResult(
          `拒绝访问：[PLATFORM_RESERVED] 路径 "${rawPath}" 解析为 "${absolute}"：.sparkii 是平台保留目录（工作区根：${root}）。请改用不带 .sparkii 的工作区路径。`,
          'PLATFORM_RESERVED',
        );
      }
      const skillPath = Boolean(
        typeof path === 'string'
        && skillsDir
        && isPathInside(skillsDir, absolute)
        && classifyHighRiskSegment(absolute) === undefined,
      );
      const insideWorkspace = isPathInside(root, absolute);
      if (!existsSync(root) && insideWorkspace && !skillPath) {
        report('denied', toolCallId, rawPath, absolute, 'WORKSPACE_NOT_CREATED', 'tool.guard.workspace_not_created');
        return {
          content: [{ type: 'text', text: WORKSPACE_NOT_CREATED }],
          details: { code: 'WORKSPACE_NOT_CREATED' },
          isError: true,
        } as any;
      }

      let targetPath = absolute;
      let resolvedPath = absolute;
      if (!skillPath && requestAction) {
        const result = await requestAction({
          requestId: randomUUID(),
          toolCallId,
          toolName: def.name,
          args: { ...params, path: absolute },
        });
        if (result.status !== 'executed') {
          const reason = result.error?.message ?? result.decision.reason;
          return toolErrorResult(`拒绝访问:${rawPath} ${reason}`, result.error?.code ?? 'DENIED');
        }
        const authorized = result.result as { canonicalPath?: unknown } | undefined;
        const authorizedPath = typeof authorized?.canonicalPath === 'string'
          ? authorized.canonicalPath
          : absolute;
        const guarded = await resolveAuthorizedReadPath(authorizedPath, { rejectReparse: true });
        if (!guarded.ok) {
          report('denied', toolCallId, rawPath, guarded.resolvedPath ?? authorizedPath, guarded.code, `tool.guard.${guarded.code.toLowerCase()}`);
          return toolErrorResult(`拒绝访问：${guarded.message}`, guarded.code);
        }
        targetPath = guarded.canonicalPath;
        resolvedPath = guarded.canonicalPath;
      } else {
        const guarded = await resolveAuthorizedReadPath(absolute, { rejectReparse: true });
        if (!guarded.ok) {
          report('denied', toolCallId, rawPath, guarded.resolvedPath ?? absolute, guarded.code, `tool.guard.${guarded.code.toLowerCase()}`);
          return toolErrorResult(`拒绝访问：${guarded.message}`, guarded.code);
        }
        targetPath = guarded.canonicalPath;
        resolvedPath = guarded.canonicalPath;
      }

      if (def.name === 'read') {
        let info;
        try {
          info = await stat(targetPath);
        } catch {
          info = undefined;
        }
        if (info?.isDirectory()) {
          const shown = rawPath === '.' ? '.' : rawPath;
          const message = `拒绝访问：[DIRECTORY] 路径 "${shown}" 解析为 "${targetPath}"：目标是目录，不能直接用 read 读取。请用 ls 列出该目录（例如 ls ${shown}）查看其中的文件。`;
          report('denied', toolCallId, rawPath, targetPath, 'DIRECTORY', 'tool.guard.directory');
          return toolErrorResult(message, 'DIRECTORY');
        }
      }

      try {
        const output = await original(
          toolCallId,
          { ...params, path: targetPath },
          signal,
          onUpdate,
          ctx,
        );
        if (output && typeof output === 'object' && (output as { isError?: unknown }).isError === true) {
          report('failed', toolCallId, rawPath, resolvedPath, 'TOOL_EXECUTION_FAILED', 'tool.execution.failed');
        }
        return output;
      } catch (error) {
        const code = errorCode(error);
        const decision = error instanceof WorkspaceGuardError ? 'denied' : 'failed';
        report(
          decision,
          toolCallId,
          rawPath,
          resolvedPath,
          code,
          decision === 'denied' ? `tool.guard.${code.toLowerCase()}` : 'tool.execution.failed',
        );
        throw error;
      }
    },
  };
}

export function resolveToolDefinitions(toolNames: string[], ctx: RegistryContext): ToolDefinition[] {
  const pathCwd = ctx.workspaceRoot ?? ctx.cwd;
  const requestAction = ctx.requestAction ?? (async (request: RuntimeActionRequest) => ({
    requestId: request.requestId,
    status: "denied" as const,
    decision: {
      decision: "deny" as const,
      ruleId: "platform.action-handler-unavailable",
      reason: "Main runtime action router is unavailable",
    },
  }));
  const codingByName = new Map(createCodingToolDefinitions({
    cwd: pathCwd,
    workspaceRoot: ctx.workspaceRoot ?? pathCwd,
    requestAction,
    recordSessionEntry: ctx.recordSessionEntry,
    reportToolOutcome: ctx.reportToolOutcome,
  }).map((d) => [d.name, d]));
  codingByName.set('delete', createDeleteToolDefinition({
    cwd: pathCwd,
    workspaceRoot: ctx.workspaceRoot ?? pathCwd,
    requestAction,
    reportToolOutcome: ctx.reportToolOutcome,
  }));
  codingByName.set('move', createMoveToolDefinition({
    cwd: pathCwd,
    workspaceRoot: ctx.workspaceRoot ?? pathCwd,
    requestAction,
    reportToolOutcome: ctx.reportToolOutcome,
  }));
  const memoryTools = new Map(createMemoryToolDefinitions({ requestAction }).map((d) => [d.name, d]));
  const searchByName = new Map(createWorkspaceSearchToolDefinitions(pathCwd).map((d) => [d.name, d]));
  const unified = new Set((ctx.unifiedTools ?? []).map((name) => name.toLowerCase()));
  const wrap = (tool: ToolDef | ExternalToolDefinition) => unified.has(tool.name.toLowerCase())
    ? buildUnifiedPiRuntimeTools({ tools: [tool], requestAction })[0]
    : buildPiRuntimeTools({ tools: [tool], propose: ctx.propose, connectorRead: ctx.connectorRead })[0];
  const extraByName = new Map<string, ToolDef | ExternalToolDefinition>();
  for (const tool of ctx.extraTools ?? []) {
    if (extraByName.has(tool.name) || CONNECTOR_TOOLS.has(tool.name) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(tool.name)) {
      throw new Error(`invalid external tool in saddle: ${tool.name}`);
    }
    // Serialized external tools are main-only declarations. A child handler
    // must never become implicit authority in the utility process.
    if (tool.host !== "main") throw new Error(`external tool must be main-hosted: ${tool.name}`);
    extraByName.set(tool.name, tool);
  }
  const out: ToolDefinition[] = [];
  for (const name of toolNames) {
    if (memoryTools.has(name)) {
      out.push(memoryTools.get(name)!);
      continue;
    }
    if (
      name === "bash"
      || name === "edit"
      || name === "write"
      || name === "delete"
      || name === "move"
    ) {
      const def = codingByName.get(name);
      if (def) out.push(def);
      else throw new Error(`unknown tool in saddle: ${name}`);
      continue;
    }
    if (name === "read") {
      const def = createReadToolDefinition(pathCwd, { autoResizeImages: false }) as ToolDefinition;
      const guarded = ctx.workspaceRoot ? withWorkspaceGuard(def, ctx.workspaceRoot, pathCwd, ctx.skillsDir, requestAction, ctx.reportToolOutcome) : def;
      out.push(withToolAnnotations(guarded, TOOL_ANNOTATIONS.readOnly));
      continue;
    }
    if (name === "ls" || name === "grep" || name === "find") {
      const def = searchByName.get(name)!;
      out.push(ctx.workspaceRoot ? withWorkspaceGuard(def, ctx.workspaceRoot, pathCwd, ctx.skillsDir, requestAction, ctx.reportToolOutcome) : def);
      continue;
    }
    const connector = CONNECTOR_TOOLS.get(name);
    if (connector) {
      const wrapped = wrap(connector);
      // buildPiRuntimeTools already exposes an API-safe name ([a-zA-Z0-9_-])
      // while keeping the original connector name for proposals; do not
      // override it back, or OpenAI-compatible endpoints reject the tool.
      out.push(wrapped as unknown as ToolDefinition);
      continue;
    }
    const external = extraByName.get(name);
    if (external) {
      const wrapped = wrap(external);
      out.push(wrapped as unknown as ToolDefinition);
      continue;
    }
    throw new Error(`unknown tool in saddle: ${name}`);
  }
  return out;
}
