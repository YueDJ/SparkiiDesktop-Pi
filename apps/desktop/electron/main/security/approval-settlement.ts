import { createHash } from 'node:crypto';
import type { Proposal, SecurityAction, SecurityRisk } from '@sparkii/approval';

function canonicalApprovalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, val]) => [k, sort(val)]));
    }
    return v;
  };
  return JSON.stringify(sort(value));
}
function hashApprovalPayload(value: unknown): string {
  return createHash('sha256').update(canonicalApprovalJson(value)).digest('hex');
}

export type ApprovalValidationKind = 'engine-initial' | 'business-initial' | 'engine-secondary' | 'business-secondary';
export interface ApprovalScopeDecision { approvalScope?: 'once' | 'task' | 'session' | 'trust-dir'; }
export interface ValidateApprovalInput {
  kind: ApprovalValidationKind; proposal: Proposal; action: SecurityAction;
  parentProposal?: Proposal; parentAction?: SecurityAction;
  expectedRisk: SecurityRisk; expectedPayloadHash: string;
  decision?: ApprovalScopeDecision;
  allowedScopes?: ReadonlyArray<'once' | 'session' | 'trust-dir'>;
  audit: { containsValue(value: unknown): boolean };
}
export type ValidateApprovalCode = 'INVALID_APPROVAL_SCOPE' | 'APPROVAL_INVALIDATED' | 'PAYLOAD_CHANGED';
export type ValidateApprovalResult = { ok: true } | { ok: false; code: ValidateApprovalCode; ruleId: string; message: string };

const invalid = (code: ValidateApprovalCode, ruleId: string, message: string): ValidateApprovalResult => ({ ok: false, code, ruleId, message });
const invalidated = (message: string) => invalid('APPROVAL_INVALIDATED', 'approval.invalidated', message);

export function validateApproval(input: ValidateApprovalInput): ValidateApprovalResult {
  const { kind, proposal, action, expectedRisk, expectedPayloadHash, audit } = input;
  if (!expectedPayloadHash || !input.audit || typeof audit.containsValue !== 'function') return invalidated('missing approval audit/expectedPayloadHash');
  if (proposal.status !== 'approved' || proposal.privacyRedacted || audit.containsValue(proposal)) return invalidated('proposal is not executable');
  if (proposal.payloadHash !== expectedPayloadHash || hashApprovalPayload(proposal.payload) !== expectedPayloadHash) return invalid('PAYLOAD_CHANGED', 'approval.payload-changed', 'approved payload changed');
  if (proposal.risk !== expectedRisk || action.risk !== expectedRisk) return invalidated('risk mismatch');
  if (action.payloadHash !== expectedPayloadHash) return invalid('PAYLOAD_CHANGED', 'approval.payload-changed', 'action payload changed');
  if (proposal.toolName !== action.toolName || proposal.sessionId !== action.sessionId
    || proposal.profileId !== action.profileId || proposal.taskId !== action.taskId) return invalidated('action identity mismatch');

  const initialScopes = (): ValidateApprovalResult | null => {
    const allowed = input.allowedScopes;
    if (!Array.isArray(allowed) || allowed.length === 0) return invalid('INVALID_APPROVAL_SCOPE', 'approval.invalid-scope', 'allowedScopes is required');
    const scope = input.decision?.approvalScope ?? 'once';
    if (scope === 'task' || !allowed.includes(scope)) return invalid('INVALID_APPROVAL_SCOPE', 'approval.invalid-scope', `scope ${scope} is not allowed`);
    return null;
  };

  if (kind === 'engine-initial') {
    if (proposal.requestId !== action.id || proposal.executionMode !== 'caller' || proposal.auditMode !== 'engine-action'
      || proposal.parentActionId !== undefined || proposal.parentProposalId !== undefined) return invalidated('engine-initial identity mismatch');
    return initialScopes() ?? { ok: true };
  }
  if (kind === 'business-initial') {
    const fixedResources = action.resources.length === 1 && action.resources[0]?.kind === 'connector'
      && action.resources[0].value === proposal.toolName && action.resources[0].scope === 'external';
    if (action.id !== proposal.id || proposal.executionMode !== 'proposal' || proposal.auditMode !== 'business-proposal'
      || proposal.parentActionId !== undefined || proposal.parentProposalId !== undefined
      || action.capability !== 'connector.invoke' || action.approvalClass !== 'human_required'
      || action.externalEffect !== 'connector' || !fixedResources) return invalidated('business-initial identity mismatch');
    return initialScopes() ?? { ok: true };
  }
  const parent = input.parentProposal;
  if (!parent) return invalidated('parentProposal is required');
  if (parent.status !== 'approved' || parent.privacyRedacted || audit.containsValue(parent)) return invalidated('parent proposal is not executable');
  if (proposal.requestId !== action.id && proposal.requestId === parent.requestId) return invalidated('requestId must be fresh');
  if (proposal.parentProposalId !== parent.id) return invalidated('parentProposalId mismatch');
  if (proposal.toolName !== parent.toolName || proposal.sessionId !== parent.sessionId
    || proposal.profileId !== parent.profileId || proposal.taskId !== parent.taskId) return invalidated('parent identity mismatch');
  if (kind === 'engine-secondary') {
    const parentAction = input.parentAction;
    if (!parentAction) return invalidated('parentAction is required');
    if (proposal.parentActionId !== parentAction.id || action.id !== parentAction.id
      || parent.requestId !== parentAction.id || parentAction.payloadHash !== parent.payloadHash
      || parentAction.risk !== parent.risk || parentAction.toolName !== parent.toolName
      || parentAction.sessionId !== parent.sessionId || parentAction.profileId !== parent.profileId
      || parentAction.taskId !== parent.taskId || parentAction.toolName !== action.toolName
      || parentAction.sessionId !== action.sessionId || parentAction.profileId !== action.profileId
      || parentAction.taskId !== action.taskId
      || proposal.requestId === parentAction.id || proposal.executionMode !== 'caller'
      || proposal.auditMode !== 'engine-action') return invalidated('engine-secondary chain mismatch');
    return { ok: true };
  }
  if (input.parentAction !== undefined || proposal.parentActionId !== undefined || action.id !== parent.id
    || proposal.requestId === parent.requestId || proposal.executionMode !== 'proposal'
    || proposal.auditMode !== 'business-proposal') return invalidated('business-secondary chain mismatch');
  return { ok: true };
}
