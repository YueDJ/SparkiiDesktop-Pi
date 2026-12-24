import type { RuntimeOriginToken } from './runtime-actions.js';

/**
 * Local tool guard/execution audit events.
 *
 * These are emitted by the utility process (where the Pi tools actually run)
 * and forwarded to Main over the runtime transport so Main can append them to
 * the audit store and structured log. They deliberately carry only metadata
 * (paths / code / ruleId) — never file contents, prompts, secrets or keys.
 */
export type ToolAuditDecision = 'denied' | 'failed' | 'unaccounted';

export interface ToolAuditEvent {
  decision: ToolAuditDecision;
  toolName: string;
  toolCallId?: string;
  rawPath?: string;
  resolvedPath?: string;
  workspaceRoot?: string;
  code: string;
  ruleId: string;
}

export type ToolAuditEnvelope = {
  direction: 'runtime-to-main';
  toolAudit: ToolAuditEvent;
  sessionGeneration?: number;
  originToken?: RuntimeOriginToken;
};

export function toolAuditEnvelope(
  toolAudit: ToolAuditEvent,
  sessionGeneration = 0,
  originToken?: RuntimeOriginToken,
): ToolAuditEnvelope {
  if (!toolAudit.toolName.trim()) throw new Error('toolName is required');
  if (!toolAudit.code.trim()) throw new Error('code is required');
  if (!toolAudit.ruleId.trim()) throw new Error('ruleId is required');
  return {
    direction: 'runtime-to-main',
    toolAudit,
    sessionGeneration,
    ...(originToken ? { originToken } : {}),
  };
}

export type ToolAuditReporter = (event: ToolAuditEvent) => void;

export function reportToolAudit(reporter: ToolAuditReporter | undefined, event: ToolAuditEvent): void {
  if (!reporter) return;
  try {
    reporter(event);
  } catch {
    // Observability must never change the tool outcome.
  }
}

export interface ToolExecutionEndLike {
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  result?: unknown;
}

export function unaccountedToolAuditEvent(
  event: ToolExecutionEndLike,
  enteredToolCallIds: ReadonlySet<string>,
): ToolAuditEvent | undefined {
  if (event?.isError !== true) return undefined;
  const toolCallId = typeof event.toolCallId === 'string' && event.toolCallId.trim() ? event.toolCallId.trim().slice(0, 200) : undefined;
  if (toolCallId && enteredToolCallIds.has(toolCallId)) return undefined;
  const rawName = typeof event.toolName === 'string' ? event.toolName.trim() : '';
  const toolName = (rawName || 'unknown-tool').slice(0, 120);
  const resultRec = event.result && typeof event.result === 'object' ? event.result as Record<string, unknown> : {};
  const rawCode = typeof resultRec.errorCode === 'string' && resultRec.errorCode.trim()
    ? resultRec.errorCode.trim()
    : typeof resultRec.code === 'string' && resultRec.code.trim()
      ? resultRec.code.trim()
      : 'UNACCOUNTED_TOOL_CALL';
  const code = rawCode.slice(0, 80);
  return {
    decision: 'unaccounted',
    toolName,
    ...(toolCallId ? { toolCallId } : {}),
    code,
    ruleId: 'tool.execution.unaccounted',
  };
}

/** 先判定再清理 entered 集合：已进入 execute 的已知工具错误不得误计为 unaccounted。 */
export function handleToolExecutionEnd(
  event: ToolExecutionEndLike,
  enteredToolCalls: Set<string>,
): ToolAuditEvent | undefined {
  const auditEvent = unaccountedToolAuditEvent(event, enteredToolCalls);
  const toolCallId = typeof event?.toolCallId === 'string' ? event.toolCallId : '';
  if (toolCallId) enteredToolCalls.delete(toolCallId);
  return auditEvent;
}
