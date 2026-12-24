import type { ConnectorExportAudit, SecurityAction, SecurityRisk } from '@sparkii/approval';

export const ZERO_AUDIT_ALLOW_RULES: ReadonlySet<string> = new Set([
  'workspace.read', 'workspace.crud', 'trusted.read', 'trusted.crud', 'task-grant',
  'platform.connector-read', 'platform.trusted-memory',
]);

export interface AuditSink {
  append(event: {
    actor: string; action: string; resource?: string; payloadSummary?: string; sessionId?: string;
    taskId?: string; actionId?: string; ruleId?: string; capability?: string; payloadHash?: string;
    risk?: string; scope?: string; platform?: string; sandboxVersion?: string; decision?: string;
  }): Promise<unknown>;
}

export function auditScopeOf(action: SecurityAction): string {
  if (action.resources.some((r) => r.highRiskReason !== undefined || r.scope === 'high-risk')) return 'high-risk';
  if (action.capability === 'memory.read' || action.capability === 'memory.write'
    || action.resources.some((r) => r.kind === 'memory')) return 'plugin';
  if (action.capability === 'process.exec') return 'system';
  const scopes = action.resources.map((r) => r.scope);
  if (scopes.includes('external')) return 'external';
  if (scopes.includes('trusted')) return 'trusted';
  if (scopes.includes('workspace')) return 'workspace';
  if (scopes.includes('input')) return 'input';
  if (scopes.includes('scratch')) return 'scratch';
  if (scopes.includes('plugin')) return 'plugin';
  if (scopes.includes('critical')) return 'system';
  return 'system';
}

function summary(ruleId: string, detail: string): string {
  // 兼容既有 P1 shell 审计契约：Router 将 shellMeta 以 JSON 传入 detail，保留 JSON 形态避免破坏 JSON.parse 断言。
  if (detail.trimStart().startsWith('{')) return detail.replace(/[\r\n]+/g, ' ').slice(0, 512);
  const clean = detail.replace(/[\r\n]+/g, ' ').slice(0, 200);
  return `${ruleId}: ${clean}`.slice(0, 512);
}

export async function auditActionDecision(audit: AuditSink, input: {
  action: SecurityAction; type: 'action.ask' | 'action.approved' | 'action.denied' | 'action.allowed' | 'action.failed';
  ruleId: string; detail: string; actor?: string; decision?: 'approved' | 'denied' | 'failed';
  risk?: SecurityRisk; outcomeRisk?: SecurityRisk; sessionId?: string; taskId?: string;
  platformName?: string; sandboxVersion?: string;
}): Promise<void> {
  const a = input.action;
  await audit.append({
    actor: input.actor ?? 'agent', action: input.type, resource: a.toolName,
    payloadSummary: summary(input.ruleId, input.detail), sessionId: input.sessionId ?? a.sessionId,
    taskId: input.taskId ?? a.taskId, actionId: a.id, ruleId: input.ruleId,
    capability: a.capability, payloadHash: a.payloadHash, risk: input.risk ?? input.outcomeRisk ?? a.risk,
    scope: auditScopeOf(a), platform: input.platformName, sandboxVersion: input.sandboxVersion,
    ...(input.decision ? { decision: input.decision } : {}),
  });
}

const ENGINE_PROVENANCE_TYPES = new Set([
  'tool.read', 'tool.read.denied', 'tool.read.failed', 'gateway.lease-issued', 'gateway.execution-blocked',
  'connector.guard-post-failed', 'connector.export.completed',
]);

export function createConnectorExportAudit(deps: {
  audit: AuditSink; actor: () => string; containsValue(value: unknown): boolean;
  platformName?: string; sandboxVersion?: string;
}): ConnectorExportAudit {
  return {
    containsValue: deps.containsValue,
    async engineAction(event) {
      await auditActionDecision(deps.audit, {
        action: event.action, type: event.type, ruleId: event.ruleId, detail: event.detail,
        actor: deps.actor(), decision: event.decision, risk: event.risk,
        platformName: deps.platformName, sandboxVersion: deps.sandboxVersion,
      });
    },
    async businessProvenance(event) {
      await deps.audit.append({
        actor: deps.actor(), action: event.type, resource: event.toolName,
        payloadSummary: event.detail ?? `${event.type}:${event.proposalId}`, sessionId: event.sessionId,
        ...(event.proposalId ? { actionId: event.proposalId } : {}),
      });
    },
    async engineProvenance(event) {
      if (!ENGINE_PROVENANCE_TYPES.has(event.type)) throw new Error(`unsupported engineProvenance event: ${String(event.type)}`);
      await deps.audit.append({
        actor: deps.actor(), action: event.type, resource: event.resource,
        payloadSummary: event.payloadSummary.slice(0, 512), sessionId: event.sessionId,
        ...(event.taskId ? { taskId: event.taskId } : {}),
        ...(event.actionId ? { actionId: event.actionId } : {}),
        ...(event.ruleId ? { ruleId: event.ruleId } : {}),
        ...(event.capability ? { capability: event.capability } : {}),
        ...(event.payloadHash ? { payloadHash: event.payloadHash } : {}),
        ...(event.risk ? { risk: event.risk } : {}),
        ...(event.scope ? { scope: event.scope } : {}),
        ...(event.platform ? { platform: event.platform } : {}),
        ...(event.sandboxVersion ? { sandboxVersion: event.sandboxVersion } : {}),
        ...(event.decision ? { decision: event.decision } : {}),
      });
    },
  };
}
