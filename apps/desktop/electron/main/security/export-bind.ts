import type { ActionNormalizer } from './action-normalizer.js';
import type {
  ConnectorAuditMode, ConnectorBindContext, ConnectorBindSavePathResult, ConnectorExportAudit,
  ConnectorExportErrorCode, ConnectorBindErrorKind, WorkspacePathProbe,
} from '@sparkii/approval';
import { hashPayload } from '@sparkii/approval';
import { buildOldFileSummaryLines } from './approval-preview.js';
import { requestSecondaryExportConfirmation, type SecondaryExportConfirmationDeps } from './connector-action-executor.js';

export interface ExportBindDeps {
  auditMode: ConnectorAuditMode;
  resolvePath: (context?: ConnectorBindContext) => Promise<string | undefined>;
  authorizeTarget: ActionNormalizer['authorizeTarget'];
  pathProbe: WorkspacePathProbe;
  buildOldFileSummaryLines: typeof buildOldFileSummaryLines;
  broker: SecondaryExportConfirmationDeps['broker'];
  gate: SecondaryExportConfirmationDeps['gate'];
  audit: ConnectorExportAudit;
  isCurrentAdmission: SecondaryExportConfirmationDeps['isCurrentAdmission'];
  verifyTarget?: (ctx: { canonicalPath: string; context: ConnectorBindContext }) => Promise<{ ok: true } | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string } }>;
  now?: () => number;
}

export function createExportBindSavePath(deps: ExportBindDeps) {
  return async (context: ConnectorBindContext): Promise<ConnectorBindSavePathResult> => {
    const engine = deps.auditMode === 'engine-action';
    const originalAction = context.action;
    const originalProposal = context.proposal;
    const fail = async (code: ConnectorExportErrorCode, ruleId: string, kind: ConnectorBindErrorKind, canonicalProposal?: typeof context.proposal) => {
      if (engine) {
        try {
          await deps.audit.engineAction({ type: 'action.denied', action: originalAction, ruleId, detail: code, decision: 'denied' });
        } catch {
          return { ok: false as const, error: { code: 'AUDIT_FAILED' as const, message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed' as const, audited: false };
        }
        return { ok: false as const, error: { code, message: code, ruleId }, kind, audited: true, ...(canonicalProposal ? { canonicalProposal } : {}) };
      }
      return { ok: false as const, error: { code, message: code, ruleId }, kind, audited: false, ...(canonicalProposal ? { canonicalProposal, canonicalProposalId: canonicalProposal.id } : {}) };
    };
    let rawPath: string | undefined;
    try {
      rawPath = await deps.resolvePath(context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/revok|owner|admission|no longer/i.test(message)) return fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', engine ? undefined : originalProposal);
      return fail('IO_FAILED', 'action.execution-failed', 'technical-failure', engine ? undefined : originalProposal);
    }
    if (!rawPath) return fail('EXPORT_PATH_CANCELED', 'report.export.path-canceled', 'post-approval-cancel', engine ? undefined : originalProposal);
    try { context.assertOwner(); } catch { return fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', engine ? undefined : originalProposal); }
    if (!context.admission) return fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', engine ? undefined : originalProposal);
    const classified = await deps.authorizeTarget(rawPath, context.grant);
    const canonicalPath = classified.value;
    const inspected = await deps.pathProbe.inspect(canonicalPath);
    const highRisk = classified.scope === 'high-risk' || classified.highRiskReason !== undefined;
    const overwriteExisting = inspected.exists === true && inspected.isDirectory === false;
    if (classified.scope === 'input') return fail('TARGET_DENIED', 'workspace.input-readonly', 'validation-failed', engine ? undefined : originalProposal);
    if (classified.scope === 'critical' || classified.hardDenyReason !== undefined || classified.trustAnchor === true) {
      return fail('TARGET_DENIED', 'report.export.target-denied', 'validation-failed', engine ? undefined : originalProposal);
    }
    if (!['workspace', 'scratch', 'trusted', 'external', 'high-risk'].includes(classified.scope)) {
      return fail('TARGET_DENIED', 'report.export.target-denied', 'validation-failed', engine ? undefined : originalProposal);
    }
    if (deps.verifyTarget) {
      const verified = await deps.verifyTarget({ canonicalPath, context });
      if (!verified.ok) return fail(verified.error.code, verified.error.ruleId, 'validation-failed', engine ? undefined : originalProposal);
    }
    const oldFileSummaryLines = overwriteExisting ? await deps.buildOldFileSummaryLines(canonicalPath, classified) : [];
    const pathResource = { kind: 'path' as const, value: canonicalPath, scope: 'external' as const };
    const boundPayload = { ...(originalAction.payload as Record<string, unknown>), path: canonicalPath };
    const expectedRisk: 'write' | 'high-risk' = highRisk ? 'high-risk' : 'write';
    const ruleId = highRisk ? 'platform.high-risk-confirm' : 'report.export.overwrite-confirm';
    const previewLines = [canonicalPath, ...oldFileSummaryLines, ...(highRisk ? ['高危目标：需二次确认'] : [])];
    const needsSecondConfirmation = highRisk || overwriteExisting;
    let approvedAction = originalAction;
    let canonicalProposal = originalProposal;
    if (needsSecondConfirmation) {
      const boundAction = {
        ...originalAction, payload: boundPayload, payloadHash: hashPayload(boundPayload), risk: expectedRisk,
        resources: [...originalAction.resources, pathResource], externalEffect: 'connector' as const,
      };
      const confirm = await requestSecondaryExportConfirmation({
        broker: deps.broker, gate: deps.gate, audit: deps.audit, isCurrentAdmission: deps.isCurrentAdmission, now: deps.now,
      }, {
        originalAction, originalProposal, grant: context.grant, admission: context.admission,
        boundPayload, ...(engine ? { boundCandidateAction: boundAction } : {}), risk: expectedRisk,
        previewLines, ruleId, auditMode: deps.auditMode,
        ...(engine ? { parentActionId: originalAction.id } : {}), assertOwner: context.assertOwner,
      });
      if (!confirm.ok) {
        if (engine && !confirm.audited && confirm.error.code !== 'AUDIT_FAILED') {
          try {
            await deps.audit.engineAction({ type: 'action.denied', action: boundAction, ruleId: confirm.error.ruleId, detail: confirm.error.code, decision: 'denied' });
          } catch {
            return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false };
          }
          return { ok: false, error: confirm.error, kind: confirm.kind, audited: true, ...(confirm.canonicalProposal ? { canonicalProposal: confirm.canonicalProposal, canonicalProposalId: confirm.canonicalProposal.id } : {}) };
        }
        if (!engine && confirm.canonicalProposal) {
          return { ok: false, error: confirm.error, kind: confirm.kind, audited: false, canonicalProposal: confirm.canonicalProposal, canonicalProposalId: confirm.canonicalProposal.id };
        }
        return { ok: false, error: confirm.error, kind: confirm.kind, audited: confirm.audited, ...(confirm.canonicalProposal ? { canonicalProposal: confirm.canonicalProposal, canonicalProposalId: confirm.canonicalProposal.id } : {}), ...(confirm.proposalId ? { canonicalProposalId: confirm.proposalId } : {}) };
      }
      canonicalProposal = confirm.canonicalProposal;
      approvedAction = {
        ...(engine ? boundAction : { ...originalAction, id: canonicalProposal.id }),
        id: engine ? originalAction.id : canonicalProposal.id,
        payload: canonicalProposal.payload, payloadHash: canonicalProposal.payloadHash, risk: canonicalProposal.risk,
        resources: [...originalAction.resources, pathResource], externalEffect: 'connector',
      };
    } else {
      const updated = deps.gate.updateApprovedPayload(originalProposal, boundPayload);
      if (!updated || !deps.gate.isApprovedExecutable(updated)) {
        return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', engine ? undefined : originalProposal);
      }
      canonicalProposal = updated;
      approvedAction = {
        ...originalAction, id: engine ? originalAction.id : updated.id,
        payload: updated.payload, payloadHash: updated.payloadHash, risk: updated.risk,
        resources: [...originalAction.resources, pathResource], externalEffect: 'connector',
      };
    }
    const authorization = { approvedHighRisk: highRisk, actionId: approvedAction.id, approvedPayloadHash: approvedAction.payloadHash };
    const targetIdentity = classified.identity ?? inspected.identity;
    const targetSnapshot = {
      exists: inspected.exists === true,
      ...(targetIdentity !== undefined ? { identity: targetIdentity } : {}),
      ...(classified.parentIdentity !== undefined ? { parentIdentity: classified.parentIdentity } : {}),
      scope: classified.scope,
      ...(classified.highRiskReason !== undefined ? { highRiskReason: classified.highRiskReason } : {}),
    };
    return { ok: true, canonicalPath, approvedAction, canonicalProposal, authorization, targetSnapshot };
  };
}
