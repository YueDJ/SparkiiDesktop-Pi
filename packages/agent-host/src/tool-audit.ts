import type { RuntimeOriginToken } from './runtime-actions.js';

/**
 * Local tool guard/execution audit events.
 *
 * These are emitted by the utility process (where the Pi tools actually run)
 * and forwarded to Main over the runtime transport so Main can append them to
 * the audit store and structured log. They deliberately carry only metadata
 * (paths / code / ruleId) — never file contents, prompts, secrets or keys.
 */
export type ToolAuditDecision = 'denied' | 'failed';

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
