import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  ApprovalGate, Proposal, ProposalSubmission, SecurityAction, TaskGrant, ExecutionAuthorization,
  WorkspacePathProbe, ConnectorExportRequest, ConnectorExportResult, ConnectorExportAudit,
  ConnectorExportErrorCode, ConnectorBindErrorKind, ConnectorAuditMode, ConnectorBindSavePathResult,
  MainAdmissionToken, ConnectorActionExecutor,
} from '@sparkii/approval';
import { hashPayload } from '@sparkii/approval';
import type { ProposalDecision, RuntimeActionHints } from '@sparkii/agent-host';
import type { BrokerMeta } from '../workflow.js';
import type { TaskAdmissionToken } from './task-lifecycle.js';
import { validateApproval } from './approval-settlement.js';
import { renderReportOutput } from '@sparkii/connectors';
import { backupExistingFile } from './workspace-backup.js';
import { atomicWriteBytes, AtomicWriteError } from './atomic-file.js';
import { verifyDocumentReadTargets } from './document-access.js';
import { documentReadAuditSummary, ontologyAuditSummary, searchAuditSummary } from './connector-audit-summary.js';
import { auditScopeOf } from './action-audit.js';
import { recordError as recordStoreError, type ErrorStore } from '../error-store.js';
import type { ActionNormalizer } from './action-normalizer.js';
import type { buildOldFileSummaryLines } from './approval-preview.js';

export function toMainAdmissionToken(token: TaskAdmissionToken): MainAdmissionToken {
  if (!token || typeof token !== 'object' || typeof token.sessionId !== 'string'
    || !Number.isInteger(token.generation) || token.generation < 0) throw new Error('INVALID_ADMISSION_TOKEN');
  return token as unknown as MainAdmissionToken;
}
export function toTaskAdmissionToken(token: MainAdmissionToken): TaskAdmissionToken {
  const raw = token as unknown as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || typeof raw.sessionId !== 'string'
    || !Number.isInteger(raw.generation) || (raw.generation as number) < 0) throw new Error('INVALID_ADMISSION_TOKEN');
  return token as unknown as TaskAdmissionToken;
}

export function buildBusinessAction(proposal: Proposal, grant: TaskGrant): SecurityAction {
  return {
    id: proposal.id, subjectId: proposal.decisionBy ?? grant.actorId, taskId: grant.taskId,
    sessionId: proposal.sessionId, agentId: grant.agentId, profileId: proposal.profileId,
    toolName: proposal.toolName, capability: 'connector.invoke', approvalClass: 'human_required',
    resources: [{ kind: 'connector', value: proposal.toolName, scope: 'external' }],
    payload: proposal.payload, payloadHash: proposal.payloadHash, risk: proposal.risk,
    reason: proposal.summary, externalEffect: 'connector',
    ...(proposal.presentation ? { presentation: proposal.presentation } : {}),
  };
}

export interface SecondaryExportConfirmationDeps {
  broker: { request(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
  gate: Pick<ApprovalGate, 'get' | 'isApprovedExecutable' | 'updateApprovedPayload'>;
  audit: ConnectorExportAudit;
  isCurrentAdmission: (sessionId: string, token: MainAdmissionToken) => boolean;
  now?: () => number;
}

export async function requestSecondaryExportConfirmation(deps: SecondaryExportConfirmationDeps, input: {
  originalAction: SecurityAction; originalProposal: Proposal; grant: TaskGrant; admission: MainAdmissionToken;
  boundPayload: unknown; boundCandidateAction?: SecurityAction;
  risk: 'write' | 'high-risk'; previewLines: string[]; ruleId: string;
  auditMode: ConnectorAuditMode; parentActionId?: string; assertOwner(): void;
}) {
  const fail = (code: ConnectorExportErrorCode, ruleId: string, kind: ConnectorBindErrorKind, audited: boolean, canonicalProposal?: Proposal, message: string = code, proposalId?: string) =>
    ({ ok: false as const, error: { code, message, ruleId }, kind, audited, ...(canonicalProposal ? { canonicalProposal } : {}), ...(proposalId ? { proposalId } : {}) });
  if (!deps.isCurrentAdmission(input.originalProposal.sessionId, input.admission)) {
    return fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', false);
  }
  if (!deps.gate.isApprovedExecutable(input.originalProposal) || deps.audit.containsValue(input.originalProposal)) {
    return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, input.auditMode === 'engine-action' ? undefined : input.originalProposal);
  }
  const engine = input.auditMode === 'engine-action';
  const boundPath = input.boundPayload && typeof input.boundPayload === 'object'
    ? (input.boundPayload as Record<string, unknown>).path : undefined;
  if (typeof boundPath !== 'string' || !boundPath.trim()) {
    return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, engine ? undefined : input.originalProposal);
  }
  const hasBoundPathResource = Boolean(input.boundCandidateAction?.resources.some(
    (resource) => resource.kind === 'path' && resource.value === boundPath && resource.scope !== 'input' && resource.scope !== 'critical',
  ));
  if (engine) {
    if (!input.boundCandidateAction || input.boundCandidateAction.id !== input.originalAction.id
      || input.parentActionId !== input.originalAction.id
      || input.boundCandidateAction.payloadHash !== hashPayload(input.boundPayload)
      || input.boundCandidateAction.risk !== input.risk || !hasBoundPathResource
      || input.boundCandidateAction.toolName !== input.originalAction.toolName
      || input.boundCandidateAction.sessionId !== input.originalAction.sessionId
      || input.boundCandidateAction.profileId !== input.originalAction.profileId
      || input.boundCandidateAction.taskId !== input.originalAction.taskId) {
      return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false);
    }
  } else if (input.parentActionId !== undefined) {
    return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, input.originalProposal);
  }
  const submission: ProposalSubmission = {
    requestId: randomUUID(), toolName: input.originalAction.toolName,
    targetSystem: 'platform:' + input.originalAction.capability,
    summary: input.ruleId === 'platform.high-risk-confirm' ? '确认高危路径导出' : '确认覆盖已有文件导出',
    preview: { kind: 'text', lines: input.previewLines },
    ...(input.originalProposal.presentation ? { presentation: input.originalProposal.presentation } : {}),
    payload: input.boundPayload, risk: input.risk,
    executionMode: engine ? 'caller' : 'proposal', auditMode: input.auditMode,
    capability: input.originalAction.capability, resourceKind: 'path', memoryEligible: null,
    ...(engine ? { parentActionId: input.originalAction.id } : {}),
    parentProposalId: input.originalProposal.id, timeoutMs: input.originalProposal.timeoutMs,
  };
  if (engine) {
    try {
      await deps.audit.engineAction({ type: 'action.ask', action: input.boundCandidateAction!, ruleId: input.ruleId, detail: 'report.export second confirmation', risk: input.risk });
    } catch {
      return fail('AUDIT_FAILED', 'audit.failed', 'audit-failed', false);
    }
  }
  const decision = await deps.broker.request(submission, {
    sessionId: input.originalAction.sessionId, profileId: input.originalAction.profileId,
    taskId: input.grant.taskId, proposalTaskId: input.grant.taskId,
    admission: toTaskAdmissionToken(input.admission),
  }, input.assertOwner);
  const denied = async (code: ConnectorExportErrorCode, ruleId: string, kind: ConnectorBindErrorKind, canonicalProposal?: Proposal, proposalId?: string) => {
    if (engine) {
      try { await deps.audit.engineAction({ type: 'action.denied', action: input.boundCandidateAction!, ruleId, detail: code, decision: 'denied' }); }
      catch { return fail('AUDIT_FAILED', 'audit.failed', 'audit-failed', false, canonicalProposal, code, proposalId); }
      return fail(code, ruleId, kind, true, canonicalProposal, code, proposalId);
    }
    return fail(code, ruleId, kind, false, canonicalProposal, code, proposalId);
  };
  if (decision.code === 'PRIVACY_REDACTED') {
    return engine
      ? denied('APPROVAL_INVALIDATED', 'privacy.redacted', 'validation-failed')
      : fail('APPROVAL_INVALIDATED', 'privacy.redacted', 'validation-failed', false, input.originalProposal);
  }
  const decisionPid = typeof decision.proposalId === 'string' && decision.proposalId.length > 0 ? decision.proposalId : undefined;
  if (decision.approved !== true) {
    const revoked = decision.code === 'TASK_REVOKED' || decision.cancelReason === 'task-revoked' || decision.cancelReason === 'owner-inactive';
    if (revoked) {
      return engine ? denied('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', undefined, decisionPid)
        : fail('TASK_REVOKED', 'task-grant.revoked', 'pending-cancelled', false, undefined, 'TASK_REVOKED', decisionPid);
    }
    if (engine) return denied(input.risk === 'high-risk' ? 'EXPORT_HIGH_RISK_DENIED' : 'EXPORT_OVERWRITE_CANCELLED', input.ruleId, 'post-approval-cancel', undefined, decisionPid);
    const kind: ConnectorBindErrorKind = decision.status === 'expired' ? 'pending-expired'
      : decision.status === 'denied' ? 'pending-denied' : 'validation-failed';
    if (kind === 'validation-failed') return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, undefined, 'APPROVAL_INVALIDATED', decisionPid);
    return fail(input.risk === 'high-risk' ? 'EXPORT_HIGH_RISK_DENIED' : 'EXPORT_OVERWRITE_CANCELLED', input.ruleId, kind, false, undefined, input.risk === 'high-risk' ? 'EXPORT_HIGH_RISK_DENIED' : 'EXPORT_OVERWRITE_CANCELLED', decisionPid);
  }
  const pid = decision.proposalId;
  if (typeof pid !== 'string' || pid.length === 0) {
    return engine ? denied('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed')
      : fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false);
  }
  const P2 = deps.gate.get(pid);
  if (!P2) return engine ? denied('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', undefined, pid)
    : fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, undefined, 'APPROVAL_INVALIDATED', pid);
  const expectedBound = engine ? input.boundCandidateAction!
    : { ...buildBusinessAction(input.originalProposal, input.grant), payload: input.boundPayload, payloadHash: hashPayload(input.boundPayload), risk: input.risk };
  const checked = validateApproval({
    kind: engine ? 'engine-secondary' : 'business-secondary', proposal: P2, action: expectedBound,
    parentProposal: input.originalProposal, ...(engine ? { parentAction: input.originalAction } : {}),
    expectedRisk: input.risk, expectedPayloadHash: hashPayload(input.boundPayload),
    audit: { containsValue: deps.audit.containsValue },
  });
  if (!checked.ok) {
    const code = checked.code === 'PAYLOAD_CHANGED' ? 'PAYLOAD_CHANGED' : 'APPROVAL_INVALIDATED';
    return engine ? denied(code, checked.ruleId, 'validation-failed', P2, P2.id)
      : fail(code, checked.ruleId, 'validation-failed', false, P2, code, P2.id);
  }
  if (engine) {
    try { await deps.audit.engineAction({ type: 'action.approved', action: expectedBound, ruleId: input.ruleId, detail: 'report.export second confirmation', decision: 'approved' }); }
    catch { return fail('AUDIT_FAILED', 'audit.failed', 'audit-failed', false, P2); }
  }
  const P2p = deps.gate.updateApprovedPayload(P2, input.boundPayload);
  const p2pPrivacy = Boolean(P2p && (P2p.privacyRedacted || deps.audit.containsValue(P2p)));
  if (!P2p || !deps.gate.isApprovedExecutable(P2p) || p2pPrivacy) {
    const currentP2 = P2p ?? P2;
    const ruleId = p2pPrivacy ? 'privacy.redacted' : 'approval.invalidated';
    return engine ? denied('APPROVAL_INVALIDATED', ruleId, 'validation-failed', currentP2, currentP2.id)
      : fail('APPROVAL_INVALIDATED', ruleId, 'validation-failed', false, currentP2, 'APPROVAL_INVALIDATED', currentP2.id);
  }
  return { ok: true as const, canonicalProposal: P2p, ...(engine ? { auditAction: expectedBound } : {}) };
}

export type ConnectorExecutionOutcome =
  | { result?: unknown }
  | { failure: { decision: 'denied' | 'failed'; code: string; message: string; ruleId: string; audited: boolean } };

function failure(decision: 'denied' | 'failed', code: string, message: string, ruleId: string, audited: boolean): ConnectorExecutionOutcome {
  return { failure: { decision, code, message, ruleId, audited } };
}

export function mapConnectorExportOutcome(result: ConnectorExportResult): ConnectorExecutionOutcome {
  if (result.ok) return { result: { ok: true, data: { path: result.path, ...(result.backupPath ? { backupPath: result.backupPath } : {}) } } };
  if (result.error.code === 'AUDIT_FAILED') return failure('failed', 'AUDIT_FAILED', result.error.message, 'audit.failed', false);
  const deniedCodes = new Set(['EXPORT_PATH_CANCELED', 'EXPORT_HIGH_RISK_DENIED', 'EXPORT_OVERWRITE_CANCELLED', 'TARGET_DENIED', 'APPROVAL_INVALIDATED', 'TASK_REVOKED']);
  return failure(deniedCodes.has(result.error.code) ? 'denied' : 'failed', result.error.code, result.error.message, result.error.ruleId, result.audited);
}

export function createConnectorActionExecutor(deps: {
  broker: SecondaryExportConfirmationDeps['broker']; gate: SecondaryExportConfirmationDeps['gate'];
  audit: ConnectorExportAudit; isCurrentAdmission: SecondaryExportConfirmationDeps['isCurrentAdmission'];
  pathProbe: WorkspacePathProbe; buildOldFileSummaryLines: typeof buildOldFileSummaryLines;
  authorizeTarget: ActionNormalizer['authorizeTarget'];
  dataDir: string; capabilityGateway: {
    issue(action: SecurityAction, grant: TaskGrant): { id: string };
    execute(action: SecurityAction, leaseId: string, grant: TaskGrant, run: () => Promise<unknown>): Promise<unknown>;
    revokeTask?(taskId: string): number;
  };
  resolveExportPath: (context?: import('@sparkii/approval').ConnectorBindContext) => Promise<string | undefined>;
  external: {
    sessionPromptGuard?: (sessionId: string, profileId: string) => Promise<{ ok: boolean; error?: { code: string; message: string } }>;
    invokeTool?: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<{ ok: boolean; data?: unknown; error?: { code?: string; message?: string } }>;
    validateProposalTarget?: (action: SecurityAction) => Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  };
  document: { executeDocumentRead: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>; agentDisplayName: (profileId: string) => string };
  knowledge: { runSearch: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<unknown>; fetchDocument: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<unknown> };
  errorStore?: { append?(event: Record<string, unknown>): unknown; upsert?: ErrorStore['upsert'] };
  now?: () => number;
}): ConnectorActionExecutor & {
  executeConnectorAction(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome>;
  executeConnectorRead(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome>;
} {
  const engineAuditFailure = async (audit: ConnectorExportAudit, action: SecurityAction, decision: 'denied' | 'failed', code: string, ruleId: string, message: string) => {
    try { await audit.engineAction({ type: decision === 'denied' ? 'action.denied' : 'action.failed', action, ruleId, detail: code, decision }); }
    catch { return failure('failed', 'AUDIT_FAILED', message, 'audit.failed', false); }
    return failure(decision, code, message, ruleId, true);
  };
  const executeApprovedExport = async (request: ConnectorExportRequest): Promise<ConnectorExportResult> => {
    const engine = request.auditMode === 'engine-action';
    const engineTerminal = async (action: SecurityAction, decision: 'denied' | 'failed', code: ConnectorExportErrorCode, ruleId: string, kind: ConnectorBindErrorKind, message: string = code): Promise<ConnectorExportResult> => {
      try {
        await request.audit.engineAction({ type: decision === 'denied' ? 'action.denied' : 'action.failed', action, ruleId, detail: code, decision });
      } catch {
        return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false };
      }
      return { ok: false, error: { code, message, ruleId }, kind, audited: true };
    };
    const finalizeFailure = async (
      action: SecurityAction, canonical: Proposal | undefined, code: ConnectorExportErrorCode, ruleId: string,
      kind: ConnectorBindErrorKind, decision: 'denied' | 'failed', message: string,
      provenanceType: 'execution.blocked' | 'connector.export.failed',
    ): Promise<ConnectorExportResult> => {
      if (engine) return engineTerminal(action, decision, code, ruleId, kind, message);
      const target = canonical ?? request.proposal;
      const recordGateError = (kindLabel: string, detail: string) => {
        const message = `failExecution failed: proposal=${target.id} session=${target.sessionId} code=${kindLabel} error=${detail}`;
        try {
          if (deps.errorStore && typeof deps.errorStore.upsert === 'function') {
            recordStoreError(deps.errorStore as ErrorStore, { message, source: 'gate', component: 'approval-gate', errorCode: 'GATE_EXECUTION_FAILED', sessionId: target.sessionId });
          } else {
            deps.errorStore?.append?.({ id: randomUUID(), message, source: 'gate', createdAt: Date.now() });
          }
        } catch { /* best effort */ }
      };
      const writeBlocked = async (propType: 'execution.blocked' | 'connector.export.failed' = provenanceType): Promise<ConnectorExportResult | null> => {
        try {
          await request.audit.businessProvenance({ type: propType, proposalId: target.id, toolName: target.toolName, sessionId: target.sessionId, detail: code });
          return null;
        } catch {
          return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: target.id };
        }
      };
      let failed: Proposal | undefined;
      try {
        failed = await request.state.failExecution(target, code);
        if (!failed) {
          recordGateError(code, 'failExecution returned undefined');
          const blocked = await writeBlocked('execution.blocked');
          if (blocked) return blocked;
          return { ok: false, error: { code, message, ruleId }, kind, audited: false, canonicalProposalId: target.id };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const auditFailed = typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'AUDIT_FAILED';
        recordGateError(auditFailed ? 'AUDIT_FAILED' : 'EXECUTION_FAILED', msg);
        if (auditFailed) {
          return { ok: false, error: { code: 'AUDIT_FAILED', message: msg || 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: target.id };
        }
        const blocked = await writeBlocked('execution.blocked');
        if (blocked) return blocked;
        return { ok: false, error: { code, message, ruleId }, kind, audited: false, canonicalProposalId: target.id };
      }
      const blocked = await writeBlocked(provenanceType);
      if (blocked) return blocked;
      return { ok: false, error: { code, message, ruleId }, kind, audited: false, canonicalProposalId: target.id };
    };
    const ownerTerminal = async (action: SecurityAction, canonical: Proposal | undefined): Promise<ConnectorExportResult> =>
      finalizeFailure(action, canonical, 'TASK_REVOKED', 'task-grant.revoked', 'task-revoked', 'denied', 'task grant revoked', 'execution.blocked');
    const checkOwner = async (action: SecurityAction, canonical: Proposal | undefined): Promise<ConnectorExportResult | null> => {
      try { request.assertOwner(); return null; }
      catch { return ownerTerminal(action, canonical); }
    };
    let canonicalPathForRecheck = '';
    let boundSnapshot: { exists: boolean; identity?: string; parentIdentity?: string; scope: string; highRiskReason?: string } | undefined = undefined;
    const recheckTarget = async (action: SecurityAction, canonical: Proposal, authorization: ExecutionAuthorization): Promise<ConnectorExportResult | null> => {
      try {
        const classified = await deps.authorizeTarget(canonicalPathForRecheck, request.grant);
        const inspected = await deps.pathProbe.inspect(canonicalPathForRecheck);
        const hardDenied = classified.scope === 'critical' || classified.scope === 'input'
          || classified.hardDenyReason !== undefined || classified.trustAnchor === true
          || !['workspace', 'scratch', 'trusted', 'external', 'high-risk'].includes(classified.scope);
        if (hardDenied) {
          const ruleId = classified.scope === 'input' ? 'workspace.input-readonly' : 'report.export.target-denied';
          return finalizeFailure(action, canonical, 'TARGET_DENIED', ruleId, 'validation-failed', 'denied', 'target denied at execution', 'execution.blocked');
        }
        const nowHighRisk = classified.scope === 'high-risk' || classified.highRiskReason !== undefined;
        const snapshotHighRisk = Boolean(boundSnapshot?.scope === 'high-risk' || boundSnapshot?.highRiskReason !== undefined);
        if (nowHighRisk !== snapshotHighRisk) {
          if (nowHighRisk && authorization.approvedHighRisk !== true) {
            return finalizeFailure(action, canonical, 'HIGH_RISK_UNAPPROVED', 'platform.high-risk-confirm', 'technical-failure', 'failed', 'target reclassified as high-risk after approval', 'connector.export.failed');
          }
          return finalizeFailure(action, canonical, 'TARGET_CHANGED', 'report.export.target-changed', 'technical-failure', 'failed', 'target high-risk classification changed', 'connector.export.failed');
        }
        if (boundSnapshot && (
          boundSnapshot.exists !== (inspected.exists === true)
          || (boundSnapshot.identity !== undefined && boundSnapshot.identity !== inspected.identity)
          || (boundSnapshot.parentIdentity !== undefined && boundSnapshot.parentIdentity !== classified.parentIdentity)
          || boundSnapshot.scope !== classified.scope
          || boundSnapshot.highRiskReason !== classified.highRiskReason
        )) {
          return finalizeFailure(action, canonical, 'TARGET_CHANGED', 'report.export.target-changed', 'technical-failure', 'failed', 'target existence/identity/parent changed after binding', 'connector.export.failed');
        }
        if (classified.value !== canonicalPathForRecheck || inspected.canonicalPath !== canonicalPathForRecheck
          || inspected.isReparsePoint === true || (inspected.linkCount ?? 1) > 1) {
          return finalizeFailure(action, canonical, 'TARGET_CHANGED', 'report.export.target-changed', 'technical-failure', 'failed', 'target changed after binding', 'connector.export.failed');
        }
        return null;
      } catch {
        return finalizeFailure(action, canonical, 'TARGET_DENIED', 'report.export.target-denied', 'validation-failed', 'denied', 'target revalidation failed', 'execution.blocked');
      }
    };
    const initial = validateApproval(engine
      ? { kind: 'engine-initial', proposal: request.proposal, action: request.action, expectedRisk: request.proposal.risk, expectedPayloadHash: request.proposal.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit: { containsValue: request.audit.containsValue } }
      : { kind: 'business-initial', proposal: request.proposal, action: request.action, expectedRisk: request.proposal.risk, expectedPayloadHash: request.proposal.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit: { containsValue: request.audit.containsValue } });
    if (!request.state.assertExecutable(request.proposal) || !initial.ok) {
      if (engine) {
        try { await request.audit.engineAction({ type: 'action.denied', action: request.action, ruleId: initial.ok ? 'approval.invalidated' : initial.ruleId, detail: 'approval.invalidated', decision: 'denied' }); }
        catch { return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false }; }
        return { ok: false, error: { code: 'APPROVAL_INVALIDATED', message: initial.ok ? 'approval invalidated' : initial.message, ruleId: initial.ok ? 'approval.invalidated' : initial.ruleId }, kind: 'validation-failed', audited: true };
      }
      return finalizeFailure(request.action, request.proposal, 'APPROVAL_INVALIDATED', initial.ok ? 'approval.invalidated' : initial.ruleId, 'validation-failed', 'denied', initial.ok ? 'approval invalidated' : initial.message, 'execution.blocked');
    }
    if (!request.admission) return ownerTerminal(request.action, request.proposal);
    const entryOwnerFail = await checkOwner(request.action, request.proposal);
    if (entryOwnerFail) return entryOwnerFail;
    let bound: ConnectorBindSavePathResult;
    try {
      bound = await request.bindSavePath({ action: request.action, proposal: request.proposal, grant: request.grant, admission: request.admission, audit: request.audit, state: request.state, assertOwner: request.assertOwner });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return /revok|owner|admission|no longer/i.test(message)
        ? ownerTerminal(request.action, request.proposal)
        : finalizeFailure(request.action, request.proposal, 'IO_FAILED', 'action.execution-failed', 'technical-failure', 'failed', message, 'connector.export.failed');
    }
    if (!bound.ok) {
      const pendingKinds = new Set(['pending-denied', 'pending-expired', 'pending-cancelled']);
      if (!engine && pendingKinds.has(bound.kind)) {
        try {
          await request.audit.businessProvenance({
            type: 'execution.blocked', proposalId: request.proposal.id, toolName: request.proposal.toolName,
            sessionId: request.proposal.sessionId, detail: 'second-confirmation-pending',
          });
        } catch {
          return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, ...(bound.canonicalProposalId ? { canonicalProposalId: bound.canonicalProposalId } : {}) };
        }
        return { ok: false, error: bound.error, kind: bound.kind, audited: false, ...(bound.canonicalProposalId ? { canonicalProposalId: bound.canonicalProposalId } : {}) };
      }
      if (!engine && bound.canonicalProposal) {
        return finalizeFailure(request.action, bound.canonicalProposal, bound.error.code, bound.error.ruleId, bound.kind, 'denied', bound.error.message, 'execution.blocked');
      }
      if (!engine && bound.canonicalProposalId) {
        try {
          await request.audit.businessProvenance({ type: 'execution.blocked', proposalId: bound.canonicalProposalId, toolName: request.proposal.toolName, sessionId: request.proposal.sessionId, detail: bound.error.code });
        } catch {
          return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: bound.canonicalProposalId };
        }
      }
      return { ok: false, error: bound.error, kind: bound.kind, audited: bound.audited, ...(bound.canonicalProposalId ? { canonicalProposalId: bound.canonicalProposalId } : {}) };
    }
    const { canonicalProposal, approvedAction, canonicalPath, authorization } = bound;
    canonicalPathForRecheck = canonicalPath;
    boundSnapshot = bound.targetSnapshot;
    const postBindOwnerFail = await checkOwner(approvedAction, canonicalProposal);
    if (postBindOwnerFail) return postBindOwnerFail;
    const preLeaseTargetFail = await recheckTarget(approvedAction, canonicalProposal, authorization);
    if (preLeaseTargetFail) return preLeaseTargetFail;
    const chainValid = authorization.actionId === approvedAction.id
      && authorization.approvedPayloadHash === approvedAction.payloadHash
      && approvedAction.payloadHash === hashPayload(approvedAction.payload)
      && canonicalProposal.payloadHash === approvedAction.payloadHash
      && (engine
        ? (approvedAction.id === request.action.id && (canonicalProposal.id === request.proposal.id || (canonicalProposal.parentActionId === request.action.id && canonicalProposal.parentProposalId === request.proposal.id)))
        : (approvedAction.id === canonicalProposal.id
          && (canonicalProposal.id === request.proposal.id || (canonicalProposal.parentProposalId === request.proposal.id && canonicalProposal.parentActionId === undefined))
          && canonicalProposal.toolName === request.proposal.toolName && canonicalProposal.sessionId === request.proposal.sessionId
          && canonicalProposal.profileId === request.proposal.profileId && canonicalProposal.risk === approvedAction.risk));
    if (!chainValid) {
      return finalizeFailure(approvedAction, canonicalProposal, 'AUTHORIZATION_INVALID', 'approval.invalidated', 'validation-failed', 'denied', 'authorization or identity chain mismatch', 'execution.blocked');
    }
    const highRiskExport = canonicalProposal.risk === 'high-risk' || approvedAction.risk === 'high-risk';
    if (highRiskExport && authorization.approvedHighRisk !== true) {
      return finalizeFailure(approvedAction, canonicalProposal, 'HIGH_RISK_UNAPPROVED', 'platform.high-risk-confirm', 'technical-failure', 'failed', 'high-risk export is not approved', 'connector.export.failed');
    }
    if (!request.state.assertExecutable(canonicalProposal)) {
      return finalizeFailure(approvedAction, canonicalProposal, 'APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', 'denied', 'approval invalidated', 'execution.blocked');
    }
    let lease: { id: string };
    try {
      lease = deps.capabilityGateway.issue(approvedAction, request.grant);
    } catch (error) {
      const errCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
      const message = error instanceof Error ? error.message : String(error);
      if (errCode === 'TASK_EXPIRED') {
        return finalizeFailure(approvedAction, canonicalProposal, 'TASK_REVOKED', 'task-grant.revoked', 'task-revoked', 'denied', message || 'task expired', 'execution.blocked');
      }
      if (errCode === 'CRITICAL_TARGET' || errCode === 'TRUST_ANCHOR') {
        return finalizeFailure(approvedAction, canonicalProposal, 'TARGET_DENIED', 'report.export.target-denied', 'validation-failed', 'denied', message || 'critical target', 'execution.blocked');
      }
      return finalizeFailure(approvedAction, canonicalProposal, 'IO_FAILED', 'action.execution-failed', 'technical-failure', 'failed', message || 'gateway issue failed', 'connector.export.failed');
    }
    try {
      await request.audit.engineProvenance({ type: 'gateway.lease-issued', action: approvedAction, resource: approvedAction.toolName, ruleId: 'gateway.lease', payloadSummary: lease.id, sessionId: approvedAction.sessionId, actionId: approvedAction.id, payloadHash: approvedAction.payloadHash, capability: approvedAction.capability, scope: auditScopeOf(approvedAction), decision: 'approved' });
    } catch {
      return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false };
    }
    let preWriteFailure: ConnectorExportResult | null = null;
    let backupPath: string | undefined;
    try {
      const executed = await deps.capabilityGateway.execute(approvedAction, lease.id, request.grant, async () => {
        const innerOwnerFail = await checkOwner(approvedAction, canonicalProposal);
        if (innerOwnerFail) { preWriteFailure = innerOwnerFail; return null; }
        const innerTargetFail = await recheckTarget(approvedAction, canonicalProposal, authorization);
        if (innerTargetFail) { preWriteFailure = innerTargetFail; return null; }
        try {
          const backup = await backupExistingFile({ dataDir: deps.dataDir, sessionId: approvedAction.sessionId, actionId: approvedAction.id, canonicalPath });
          backupPath = backup?.backupPath;
        } catch { throw new AtomicWriteError('BACKUP_FAILED', 'backup failed'); }
        const buffer = await renderReportOutput((approvedAction.payload ?? {}) as Record<string, unknown>);
        // 首次导出到新工作区时固定导出目录（output/contract-review）可能尚不存在；
        // 已验证目标在受信工作区内，写入前创建父目录，避免原子写 ENOENT 被映射成 IO_FAILED。
        await mkdir(dirname(canonicalPath), { recursive: true });
        await atomicWriteBytes(canonicalPath, buffer);
        return { path: canonicalPath, backupPath };
      });
      if (preWriteFailure) return preWriteFailure;
      const executedRecord = executed && typeof executed === 'object' ? executed as Record<string, unknown> : undefined;
      const written = executedRecord && 'result' in executedRecord
        ? executedRecord.result as { backupPath?: string } | undefined
        : executedRecord as { backupPath?: string } | undefined;
      if (written?.backupPath) backupPath = written.backupPath;
      const completed = await request.state.completeExecution(canonicalProposal);
      if (!completed) {
        if (engine) {
          try { await request.audit.engineAction({ type: 'action.failed', action: approvedAction, ruleId: 'approval.invalidated', detail: 'completeExecution failed', decision: 'failed' }); }
          catch { return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: canonicalProposal.id }; }
          return { ok: false, error: { code: 'APPROVAL_INVALIDATED', message: 'approval invalidated after write', ruleId: 'approval.invalidated' }, kind: 'validation-failed', audited: true, canonicalProposalId: canonicalProposal.id };
        }
        try {
          if (deps.errorStore && typeof deps.errorStore.upsert === 'function') {
            recordStoreError(deps.errorStore as ErrorStore, { message: `completeExecution returned undefined: proposal=${canonicalProposal.id} session=${canonicalProposal.sessionId}`, source: 'gate', component: 'approval-gate', errorCode: 'GATE_COMPLETE_UNDEFINED', sessionId: canonicalProposal.sessionId });
          } else {
            deps.errorStore?.append?.({ id: randomUUID(), message: `completeExecution returned undefined: proposal=${canonicalProposal.id} session=${canonicalProposal.sessionId}`, source: 'gate', createdAt: Date.now() });
          }
        } catch { /* best effort */ }
        try {
          await request.audit.businessProvenance({ type: 'execution.blocked', proposalId: canonicalProposal.id, toolName: canonicalProposal.toolName, sessionId: canonicalProposal.sessionId, detail: 'approval.invalidated' });
        } catch {
          return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: canonicalProposal.id };
        }
        return { ok: false, error: { code: 'APPROVAL_INVALIDATED', message: 'approval invalidated after write', ruleId: 'approval.invalidated' }, kind: 'validation-failed', audited: false, canonicalProposalId: canonicalProposal.id };
      }
      try {
        if (engine) {
          await request.audit.engineProvenance({ type: 'connector.export.completed', action: approvedAction, resource: approvedAction.toolName, ruleId: 'report.export', payloadSummary: canonicalPath, sessionId: approvedAction.sessionId, actionId: approvedAction.id, payloadHash: approvedAction.payloadHash, capability: approvedAction.capability, scope: auditScopeOf(approvedAction), decision: 'approved' });
        } else {
          await request.audit.businessProvenance({ type: 'connector.export.completed', proposalId: canonicalProposal.id, toolName: canonicalProposal.toolName, sessionId: canonicalProposal.sessionId, detail: 'report.export' });
        }
      } catch (error) {
        try {
          if (deps.errorStore && typeof deps.errorStore.upsert === 'function') {
            recordStoreError(deps.errorStore as ErrorStore, { message: `export completion provenance failed: proposal=${canonicalProposal.id} session=${canonicalProposal.sessionId} error=${error instanceof Error ? error.message : String(error)}`, source: 'gate', component: 'approval-gate', errorCode: 'GATE_PROVENANCE_FAILED', sessionId: canonicalProposal.sessionId });
          } else {
            deps.errorStore?.append?.({ id: randomUUID(), message: `export completion provenance failed: proposal=${canonicalProposal.id} session=${canonicalProposal.sessionId} error=${error instanceof Error ? error.message : String(error)}`, source: 'gate', createdAt: Date.now() });
          }
        } catch { /* best effort */ }
      }
      return { ok: true, path: canonicalPath, ...(backupPath ? { backupPath } : {}), canonicalProposalId: canonicalProposal.id };
    } catch (error) {
      if (error && typeof error === 'object' && (error as { code?: string }).code === 'AUDIT_FAILED') {
        return { ok: false, error: { code: 'AUDIT_FAILED', message: error instanceof Error ? error.message : 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: canonicalProposal.id };
      }
      if (error && typeof error === 'object' && /revok|owner|admission|no longer/i.test(error instanceof Error ? error.message : String(error))) {
        return ownerTerminal(approvedAction, canonicalProposal);
      }
      const atomicCode = error instanceof AtomicWriteError ? error.code : 'ATOMIC_WRITE_FAILED';
      const code: ConnectorExportErrorCode = atomicCode === 'BACKUP_FAILED' || atomicCode === 'ATOMIC_WRITE_FAILED' ? atomicCode : 'IO_FAILED';
      return finalizeFailure(approvedAction, canonicalProposal, code, 'action.execution-failed', 'technical-failure', 'failed', code, 'connector.export.failed');
    }
  };
  const executeConnectorAction = async (action: SecurityAction, grant: TaskGrant, _auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome> => {
    const blockedFail = async (decision: 'denied' | 'failed', code: string, ruleId: string, message: string): Promise<ConnectorExecutionOutcome> => {
      try {
        await audit.engineProvenance({
          type: 'gateway.execution-blocked', action, resource: action.toolName, ruleId,
          payloadSummary: JSON.stringify({ toolName: action.toolName, code }), sessionId: action.sessionId,
          actionId: action.id, payloadHash: action.payloadHash, capability: action.capability, scope: auditScopeOf(action), decision,
        });
      } catch {
        return failure('failed', 'AUDIT_FAILED', 'audit failed', 'audit.failed', false);
      }
      return engineAuditFailure(audit, action, decision, code, ruleId, message);
    };
    try { hooks.assertOwner(); }
    catch (error) { return blockedFail('denied', 'TASK_REVOKED', 'task-grant.revoked', error instanceof Error ? error.message : 'owner inactive'); }
    if (deps.external.sessionPromptGuard) {
      const guard = await deps.external.sessionPromptGuard(action.sessionId, action.profileId);
      if (!guard.ok) return blockedFail('denied', guard.error?.code ?? 'CONNECTOR_DENIED', 'privacy.session-isolated', guard.error?.message ?? 'blocked');
    }
    const handoff = action.toolName === 'bid.create_project';
    if (!handoff && deps.external.validateProposalTarget) {
      const checked = await deps.external.validateProposalTarget(action);
      if (!checked.ok) return blockedFail('denied', checked.error.code, 'connector.target-denied', checked.error.message);
    }
    let lease: { id: string };
    try {
      lease = deps.capabilityGateway.issue(action, grant);
    } catch (error) {
      const errCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
      const message = error instanceof Error ? error.message : String(error);
      if (errCode === 'TASK_EXPIRED') return blockedFail('denied', 'TASK_REVOKED', 'task-grant.revoked', message || 'task expired');
      if (errCode === 'CRITICAL_TARGET' || errCode === 'TRUST_ANCHOR') return blockedFail('denied', 'TARGET_DENIED', 'connector.target-denied', message || 'critical target');
      return blockedFail('failed', 'CONNECTOR_IO', 'action.execution-failed', message || 'gateway issue failed');
    }
    try {
      await audit.engineProvenance({
        type: 'gateway.lease-issued', action, resource: action.toolName, ruleId: 'gateway.lease',
        payloadSummary: lease.id, sessionId: action.sessionId, actionId: action.id,
        payloadHash: action.payloadHash, capability: action.capability, scope: auditScopeOf(action), decision: 'approved',
      });
    } catch {
      try { deps.capabilityGateway.revokeTask?.(action.taskId); } catch { /* best effort lease cleanup */ }
      return failure('failed', 'AUDIT_FAILED', 'audit failed', 'audit.failed', false);
    }
    let result: unknown;
    try {
      result = await deps.capabilityGateway.execute(action, lease.id, grant, async () => {
        hooks.assertOwner();
        if (!deps.external.invokeTool) throw Object.assign(new Error('external invoke unavailable'), { code: 'CONNECTOR_IO' });
        return deps.external.invokeTool(action, grant, hooks.assertOwner);
      });
    } catch (error) {
      const errCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
      const message = error instanceof Error ? error.message : String(error);
      if (errCode === 'TASK_EXPIRED' || errCode === 'LEASE_EXPIRED' || errCode === 'LEASE_REVOKED' || errCode === 'LEASE_NOT_FOUND' || errCode === 'LEASE_CONSUMED') {
        return blockedFail('denied', 'TASK_REVOKED', 'task-grant.revoked', message || 'lease invalid');
      }
      if (errCode === 'FROZEN_TARGET_CHANGED' || errCode === 'CRITICAL_TARGET' || errCode === 'TRUST_ANCHOR') {
        return blockedFail('denied', 'TARGET_DENIED', 'connector.target-denied', message || 'target changed');
      }
      if (/revok|owner|admission|no longer/i.test(message)) return blockedFail('denied', 'TASK_REVOKED', 'task-grant.revoked', message);
      return blockedFail('failed', errCode === 'CONNECTOR_IO' ? 'CONNECTOR_IO' : 'CONNECTOR_IO', 'action.execution-failed', message);
    }
    try { hooks.assertOwner(); }
    catch { return blockedFail('denied', 'TASK_REVOKED', 'task-grant.revoked', 'owner inactive after external invoke'); }
    if (!result || typeof result !== 'object') {
      return blockedFail('failed', 'CONNECTOR_IO', 'action.execution-failed', 'invalid external invoke result');
    }
    const invokeResult = result as { ok?: unknown; data?: unknown; error?: { code?: string; message?: string } };
    if (invokeResult.ok !== true) {
      if (invokeResult.error?.code === 'TASK_REVOKED') return blockedFail('denied', 'TASK_REVOKED', 'task-grant.revoked', invokeResult.error.message ?? 'task-grant.revoked');
      return blockedFail('failed', invokeResult.error?.code ?? 'CONNECTOR_IO', 'action.execution-failed', invokeResult.error?.message ?? 'tool failed');
    }
    if (deps.external.sessionPromptGuard) {
      const guard = await deps.external.sessionPromptGuard(action.sessionId, action.profileId);
      if (!guard.ok) {
        try {
          await audit.engineProvenance({ type: 'connector.guard-post-failed', action, resource: action.toolName, ruleId: 'privacy.session-isolated', payloadSummary: JSON.stringify({ toolName: action.toolName, code: guard.error?.code ?? 'CONNECTOR_DENIED' }), sessionId: action.sessionId, actionId: action.id, scope: auditScopeOf(action), decision: 'allowed' });
        } catch (error) {
          try {
            if (deps.errorStore && typeof deps.errorStore.upsert === 'function') {
              recordStoreError(deps.errorStore as ErrorStore, { message: `connector.guard-post-failed audit failed: tool=${action.toolName} session=${action.sessionId} error=${error instanceof Error ? error.message : String(error)}`, source: 'gate', component: 'approval-gate', errorCode: 'GATE_GUARD_POST_FAILED', sessionId: action.sessionId });
            } else {
              deps.errorStore?.append?.({ id: randomUUID(), message: `connector.guard-post-failed audit failed: tool=${action.toolName} session=${action.sessionId} error=${error instanceof Error ? error.message : String(error)}`, source: 'gate', createdAt: Date.now() });
            }
          } catch { /* best effort */ }
        }
      }
    }
    return { result: invokeResult.data };
  };
  const executeConnectorRead = async (action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome> => {
    const readFail = async (decision: 'denied' | 'failed', code: string, ruleId: string, message: string): Promise<ConnectorExecutionOutcome> => {
      const provenanceType = decision === 'denied' ? 'tool.read.denied' : 'tool.read.failed';
      try {
        await audit.engineProvenance({
          type: provenanceType, action, resource: action.toolName, ruleId,
          payloadSummary: JSON.stringify({ toolName: action.toolName, code }), sessionId: action.sessionId,
          actionId: action.id, payloadHash: action.payloadHash, capability: action.capability, scope: auditScopeOf(action), decision,
        });
      } catch {
        return failure('failed', 'AUDIT_FAILED', 'audit failed', 'audit.failed', false);
      }
      return engineAuditFailure(audit, action, decision, code, ruleId, message);
    };
    try { hooks.assertOwner(); }
    catch (error) { return readFail('denied', 'TASK_REVOKED', 'task-grant.revoked', error instanceof Error ? error.message : 'owner inactive'); }
    const guardApplies = action.toolName !== 'knowledge.search' && action.toolName !== 'knowledge.fetch_document';
    try {
      if (guardApplies && deps.external.sessionPromptGuard) {
        const guard = await deps.external.sessionPromptGuard(action.sessionId, action.profileId);
        if (!guard.ok) return readFail('denied', 'CONNECTOR_DENIED', 'privacy.session-isolated', guard.error?.message ?? 'blocked');
      }
      const asFailure = (value: unknown): { code?: string; message?: string } | null => {
        if (!value || typeof value !== 'object') return null;
        const rec = value as { ok?: unknown; error?: { code?: string; message?: string } };
        if (rec.ok === false) return rec.error ?? {};
        return null;
      };
      const summaryData = (value: unknown): unknown => {
        if (!value || typeof value !== 'object') return value;
        const rec = value as Record<string, unknown>;
        return 'data' in rec ? rec.data : value;
      };
      let data: unknown;
      let summary = JSON.stringify({ toolName: action.toolName });
      if (action.toolName === 'document.read') {
        const expectedResources = action.resources.filter((resource) => resource.kind === 'path');
        const documents = expectedResources.map((resource) => resource.value);
        if (documents.length !== 1) return readFail('denied', 'INVALID_TARGET', 'platform.action-invalid', 'document.read requires exactly one document');
        const verified = await verifyDocumentReadTargets(documents, grant, { authorizeTarget: deps.authorizeTarget }, { approvedHighRisk: auth.approvedHighRisk, expectedResources });
        if (!verified.ok) {
          const ruleId = verified.code === 'HIGH_RISK_UNAPPROVED' ? 'platform.high-risk-confirm'
            : verified.code === 'TRUST_ANCHOR' ? 'platform.trust-anchor'
            : verified.code === 'SCOPE_DENIED' ? 'document.read.scope-denied'
            : verified.code === 'TARGET_CHANGED' ? 'document.read.target-changed'
            : 'document.read.target-denied';
          return readFail('denied', verified.code, ruleId, verified.message);
        }
        const effectiveArgs = { ...(action.payload as Record<string, unknown>), documents: verified.paths };
        const result = await deps.document.executeDocumentRead(effectiveArgs, {
          profileId: action.profileId, sessionId: action.sessionId, actor: grant.actorId, requestId: action.id,
          agentDisplayName: deps.document.agentDisplayName(action.profileId),
          supportsVision: hooks.hints?.supportsImages === true,
          ...(hooks.hints?.imageLimits ? { imageLimits: hooks.hints.imageLimits } : {}),
        });
        const failed = asFailure(result);
        if (failed) return readFail(failed.code === 'TASK_REVOKED' ? 'denied' : 'failed', failed.code ?? 'CONNECTOR_IO', failed.code === 'TASK_REVOKED' ? 'task-grant.revoked' : 'action.execution-failed', failed.message ?? 'document read failed');
        data = result;
        summary = documentReadAuditSummary(effectiveArgs, result);
      } else if (action.toolName === 'knowledge.search') {
        const result = await deps.knowledge.runSearch(action, grant, hooks.assertOwner);
        const failed = asFailure(result);
        if (failed) return readFail(failed.code === 'TASK_REVOKED' ? 'denied' : 'failed', failed.code ?? 'CONNECTOR_IO', failed.code === 'TASK_REVOKED' ? 'task-grant.revoked' : 'action.execution-failed', failed.message ?? 'knowledge search failed');
        data = result;
        summary = searchAuditSummary(String((action.payload as Record<string, unknown> | undefined)?.query ?? ''), summaryData(result));
      } else if (action.toolName === 'knowledge.fetch_document') {
        const result = await deps.knowledge.fetchDocument(action, grant, hooks.assertOwner);
        const failed = asFailure(result);
        if (failed) return readFail(failed.code === 'TASK_REVOKED' ? 'denied' : 'failed', failed.code ?? 'CONNECTOR_IO', failed.code === 'TASK_REVOKED' ? 'task-grant.revoked' : 'action.execution-failed', failed.message ?? 'knowledge fetch failed');
        data = result;
        summary = searchAuditSummary('', summaryData(result));
      } else {
        if (!deps.external.invokeTool) return readFail('failed', 'CONNECTOR_IO', 'action.execution-failed', 'external invoke unavailable');
        let res: { ok: boolean; data?: unknown; error?: { code?: string; message?: string } };
        try {
          res = await deps.external.invokeTool(action, grant, hooks.assertOwner);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/revok|owner|admission|no longer/i.test(message)) return readFail('denied', 'TASK_REVOKED', 'task-grant.revoked', message);
          return readFail('failed', 'CONNECTOR_IO', 'action.execution-failed', message);
        }
        try { hooks.assertOwner(); }
        catch { return readFail('denied', 'TASK_REVOKED', 'task-grant.revoked', 'owner inactive after external read'); }
        if (!res || typeof res !== 'object' || !res.ok) {
          if (res?.error?.code === 'TASK_REVOKED') return readFail('denied', 'TASK_REVOKED', 'task-grant.revoked', res.error.message ?? 'task-grant.revoked');
          return readFail('failed', res?.error?.code ?? 'CONNECTOR_IO', 'action.execution-failed', res?.error?.message ?? 'read failed');
        }
        data = res.data;
        summary = action.toolName.startsWith('ontology.')
          ? ontologyAuditSummary(action.toolName, (action.payload ?? {}) as Record<string, unknown>, res)
          : JSON.stringify({ toolName: action.toolName, ok: true });
      }
      try { hooks.assertOwner(); }
      catch { return readFail('denied', 'TASK_REVOKED', 'task-grant.revoked', 'owner inactive before read completion'); }
      if (guardApplies && deps.external.sessionPromptGuard) {
        const guard = await deps.external.sessionPromptGuard(action.sessionId, action.profileId);
        if (!guard.ok) return readFail('denied', 'CONNECTOR_DENIED', 'privacy.session-isolated', guard.error?.message ?? 'blocked');
      }
      try {
        await audit.engineProvenance({ type: 'tool.read', action, resource: action.toolName, ruleId: 'tool.read', payloadSummary: summary, sessionId: action.sessionId, actionId: action.id, payloadHash: action.payloadHash, capability: action.capability, scope: auditScopeOf(action), decision: 'allowed' });
      } catch {
        return failure('failed', 'AUDIT_FAILED', 'audit failed', 'audit.failed', false);
      }
      return { result: data };
    } catch (error) {
      return readFail('failed', 'CONNECTOR_IO', 'action.execution-failed', error instanceof Error ? error.message : String(error));
    }
  };
  return { executeApprovedExport, executeConnectorAction, executeConnectorRead };
}
