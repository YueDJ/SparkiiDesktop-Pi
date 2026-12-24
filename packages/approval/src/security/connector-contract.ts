import type { Proposal } from '../proposal.js';
import type { SecurityAction } from './types.js';

export type ConnectorAuditMode = 'engine-action' | 'business-proposal';

export type ConnectorExportErrorCode =
  | 'EXPORT_PATH_CANCELED'
  | 'TARGET_DENIED'
  | 'EXPORT_HIGH_RISK_DENIED'
  | 'EXPORT_OVERWRITE_CANCELLED'
  | 'BACKUP_FAILED'
  | 'ATOMIC_WRITE_FAILED'
  | 'APPROVAL_INVALIDATED'
  | 'IO_FAILED';

export type ConnectorExportResult =
  | { ok: true }
  | { ok: false; error: { code: ConnectorExportErrorCode; message: string } };

export interface ConnectorExportRequest {
  proposal: Proposal;
  /** Fixed by the caller; never derived from payload or renderer input. */
  auditMode: ConnectorAuditMode;
  /** Main-owned: save dialog + path classification + high-risk/overwrite confirmation. */
  bindSavePath(action: SecurityAction): Promise<
    | { ok: true; canonicalPath: string; approvedAction: SecurityAction; authorization: import('./types.js').ExecutionAuthorization }
    | { ok: false; error: { code: ConnectorExportErrorCode; message: string } }
  >;
}

export interface ConnectorActionExecutor {
  executeApprovedExport(request: ConnectorExportRequest): Promise<ConnectorExportResult>;
}

/**
 * Ownership matrix used by P0b's connector-action-executor.ts.
 * - engine-action: the engine already wrote action.ask/action.approved at decision
 *   time; executor must NOT write a second action.approved on success. Cancellation
 *   writes action.denied, failures write action.failed, and it never writes
 *   connector.export.failed.
 * - business-proposal: never writes ANY action.* event. Cancellation/timeout writes
 *   proposal.denied/proposal.expired + execution.blocked; failure writes
 *   proposal.failed + connector.export.failed; success writes proposal.executed +
 *   connector.* provenance (and report_exported is appended by requestExportReport
 *   only after executeApprovedExport returns { ok: true }).
 */
export const CONNECTOR_AUDIT_EVENTS = {
  'engine-action': {
    canceled: ['action.denied'],
    failed: ['action.failed'],
    succeeded: [],
  },
  'business-proposal': {
    canceled: ['proposal.denied', 'proposal.expired', 'execution.blocked'],
    failed: ['proposal.failed', 'connector.export.failed'],
    succeeded: ['proposal.executed', 'connector.*'],
  },
} as const;
