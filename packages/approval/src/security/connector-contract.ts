import type { Proposal } from '../proposal.js';
import type { ExecutionAuthorization, HighRiskReason, ResourceScope, SecurityAction, SecurityRisk, TaskGrant } from './types.js';

export type ConnectorAuditMode = 'engine-action' | 'business-proposal';
export type ConnectorExportErrorCode =
  | 'EXPORT_PATH_CANCELED' | 'TARGET_DENIED' | 'EXPORT_HIGH_RISK_DENIED' | 'EXPORT_OVERWRITE_CANCELLED'
  | 'BACKUP_FAILED' | 'ATOMIC_WRITE_FAILED' | 'APPROVAL_INVALIDATED' | 'IO_FAILED'
  | 'HIGH_RISK_UNAPPROVED' | 'AUTHORIZATION_INVALID' | 'PAYLOAD_CHANGED' | 'TARGET_CHANGED'
  | 'TASK_REVOKED' | 'AUDIT_FAILED';
export type ConnectorBindErrorKind =
  | 'pending-denied' | 'pending-expired' | 'pending-cancelled' | 'post-approval-cancel'
  | 'validation-failed' | 'task-revoked' | 'technical-failure' | 'audit-failed';
export type ConnectorExportFailureKind = ConnectorBindErrorKind;
export type ConnectorExportResult =
  | { ok: true; path: string; backupPath?: string; canonicalProposalId: string }
  | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string }; kind: ConnectorExportFailureKind; audited: boolean; canonicalProposalId?: string };

export interface ConnectorExportAudit {
  containsValue(value: unknown): boolean;
  engineAction(event: {
    type: 'action.ask' | 'action.approved' | 'action.denied' | 'action.failed';
    action: SecurityAction; ruleId: string; detail: string; risk?: SecurityRisk; decision?: 'approved' | 'denied' | 'failed';
  }): Promise<void>;
  businessProvenance(event: {
    type: 'execution.blocked' | 'connector.export.failed' | 'connector.export.completed';
    proposalId: string; toolName: string; sessionId: string; detail?: string;
  }): Promise<void>;
  engineProvenance(event: {
    type: 'tool.read' | 'tool.read.denied' | 'tool.read.failed' | 'gateway.lease-issued' | 'gateway.execution-blocked'
      | 'connector.guard-post-failed' | 'connector.export.completed';
    action?: SecurityAction; proposalId?: string; toolName?: string; resource: string;
    decision?: 'allowed' | 'denied' | 'failed' | 'approved'; ruleId: string; payloadSummary: string;
    sessionId: string; taskId?: string; actionId?: string; payloadHash?: string; capability?: string;
    risk?: SecurityRisk; scope?: string; platform?: string; sandboxVersion?: string;
  }): Promise<void>;
}

export interface ConnectorExecutionStatePort {
  assertExecutable(proposal: Proposal): boolean;
  completeExecution(proposal: Proposal): Promise<Proposal | undefined>;
  failExecution(proposal: Proposal, reason: string): Promise<Proposal | undefined>;
}

declare const mainAdmissionTokenBrand: unique symbol;
export type MainAdmissionToken = { readonly [mainAdmissionTokenBrand]: true };

export interface ConnectorBindContext {
  action: SecurityAction; proposal: Proposal; grant: TaskGrant;
  admission?: MainAdmissionToken; audit: ConnectorExportAudit;
  state: ConnectorExecutionStatePort; assertOwner(): void;
}
export type ConnectorBindSavePathResult =
  | { ok: true; canonicalPath: string; approvedAction: SecurityAction; canonicalProposal: Proposal; authorization: ExecutionAuthorization; targetSnapshot?: { exists: boolean; identity?: string; parentIdentity?: string; scope: ResourceScope; highRiskReason?: HighRiskReason } }
  | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string }; kind: ConnectorBindErrorKind; audited: boolean; canonicalProposal?: Proposal; canonicalProposalId?: string };

export interface ConnectorExportRequest {
  proposal: Proposal; action: SecurityAction; grant: TaskGrant;
  admission?: MainAdmissionToken; auditMode: ConnectorAuditMode; audit: ConnectorExportAudit;
  state: ConnectorExecutionStatePort; assertOwner(): void;
  bindSavePath(ctx: ConnectorBindContext): Promise<ConnectorBindSavePathResult>;
}
export interface ConnectorActionExecutor {
  executeApprovedExport(request: ConnectorExportRequest): Promise<ConnectorExportResult>;
}

export const CONNECTOR_AUDIT_EVENTS = {
  'engine-action': {
    primaryDecisionOwner: 'router',
    secondaryConfirmation: ['action.ask', 'action.approved', 'action.denied'],
    canceled: ['action.denied'], failed: ['action.failed'], succeeded: [], businessEvents: [],
  },
  'business-proposal': {
    proposalStateOwner: 'gate',
    pendingCanceled: ['proposal.denied', 'proposal.expired', 'proposal.cancelled'],
    postApprovalCanceled: ['proposal.failed'],
    failed: ['proposal.failed', 'connector.export.failed'],
    succeeded: ['proposal.executed', 'connector.export.completed'],
    blockedProvenance: ['execution.blocked'], actionEvents: [],
  },
} as const;
