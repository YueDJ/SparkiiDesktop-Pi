import type { ToolAuditEvent } from '@sparkii/agent-host';

export interface ToolAuditSink {
  append(event: {
    actor: string;
    action: string;
    resource?: string;
    payloadSummary?: string;
    sessionId?: string;
    ruleId?: string;
    decision?: string;
  }): Promise<unknown>;
}

export interface ToolAuditLogger {
  log(entry: { level: 'debug' | 'info' | 'warn' | 'error'; msg: string; ctx?: Record<string, unknown> }): unknown;
}

export interface RecordToolAuditInput {
  event: ToolAuditEvent;
  sessionId: string;
  actor: string;
  workspaceRoot?: string;
  profileId?: string;
  audit: ToolAuditSink;
  logger?: ToolAuditLogger;
}

function clean(value: unknown, max = 1024): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** Avoid spreading the local username/home path from external targets into audit/logs. */
export function redactUserHomePath(value: string | undefined): string | undefined {
  if (!value) return value;
  return value
    .replace(/^([A-Za-z]:[\\/]Users[\\/])[^\\/]+/i, '$1<user>')
    .replace(/^(\/(?:Users|home)\/)[^/]+/, '$1<user>');
}

/**
 * Main-side sink for utility-process local guard/execution audit events.
 * Deliberately whitelists metadata fields only: file contents, prompts,
 * secrets and keys never enter the audit payload or log context.
 */
export async function recordToolAuditEvent(input: RecordToolAuditInput): Promise<void> {
  const event = input.event;
  if (!event || (event.decision !== 'denied' && event.decision !== 'failed')) return;
  const toolName = clean(event.toolName, 120);
  const code = clean(event.code, 80);
  const ruleId = clean(event.ruleId, 160);
  if (!toolName || !code || !ruleId) return;
  const workspaceRoot = clean(event.workspaceRoot, 1024) ?? clean(input.workspaceRoot, 1024);
  const safeRawPath = redactUserHomePath(clean(event.rawPath));
  const safeResolvedPath = redactUserHomePath(clean(event.resolvedPath));
  const payload = {
    toolName,
    ...(clean(event.toolCallId, 200) ? { toolCallId: clean(event.toolCallId, 200) } : {}),
    ...(safeRawPath ? { rawPath: safeRawPath } : {}),
    ...(safeResolvedPath ? { resolvedPath: safeResolvedPath } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    code,
    ruleId,
  };
  const action = event.decision === 'denied' ? 'tool.local.denied' : 'tool.local.failed';
  try {
    await input.audit.append({
      actor: input.actor,
      action,
      resource: toolName,
      decision: event.decision,
      ruleId,
      sessionId: input.sessionId,
      payloadSummary: JSON.stringify(payload),
    });
  } catch {
    // Audit failure must never break tool execution or logging.
  }
  try {
    input.logger?.log({
      level: event.decision === 'denied' ? 'warn' : 'info',
      msg: action,
      ctx: {
        sessionId: input.sessionId,
        ...(input.profileId ? { profileId: input.profileId } : {}),
        ...payload,
      },
    });
  } catch {
    // Logging must not break tool execution or audit.
  }
}
