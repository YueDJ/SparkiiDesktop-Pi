import { describe, expect, it } from 'vitest';
import type { ConnectorExportErrorCode, ConnectorBindErrorKind, MainAdmissionToken } from '../src/security/connector-contract.js';
import { CONNECTOR_AUDIT_EVENTS } from '../src/security/connector-contract.js';
import { createProposal, hashPayload, type ProposalSubmission } from '../src/proposal.js';
import { CAPABILITY_KINDS } from '../src/security/types.js';
import {
  type ConnectorActionExecutor,
  type ConnectorExportRequest,
  type ConnectorExportResult,
} from '../src/security/index.js';

describe('P0b connector contract', () => {
  it('exposes the 14 P0b error codes and 8 bind kinds as compile-time literals', () => {
    const codes: ConnectorExportErrorCode[] = ['EXPORT_PATH_CANCELED','TARGET_DENIED','EXPORT_HIGH_RISK_DENIED','EXPORT_OVERWRITE_CANCELLED','BACKUP_FAILED','ATOMIC_WRITE_FAILED','APPROVAL_INVALIDATED','IO_FAILED','HIGH_RISK_UNAPPROVED','AUTHORIZATION_INVALID','PAYLOAD_CHANGED','TARGET_CHANGED','TASK_REVOKED','AUDIT_FAILED'];
    const kinds: ConnectorBindErrorKind[] = ['pending-denied','pending-expired','pending-cancelled','post-approval-cancel','validation-failed','task-revoked','technical-failure','audit-failed'];
    const codeMatrix: Record<ConnectorExportErrorCode, true> = {
      EXPORT_PATH_CANCELED: true, TARGET_DENIED: true, EXPORT_HIGH_RISK_DENIED: true,
      EXPORT_OVERWRITE_CANCELLED: true, BACKUP_FAILED: true, ATOMIC_WRITE_FAILED: true,
      APPROVAL_INVALIDATED: true, IO_FAILED: true, HIGH_RISK_UNAPPROVED: true,
      AUTHORIZATION_INVALID: true, PAYLOAD_CHANGED: true, TARGET_CHANGED: true,
      TASK_REVOKED: true, AUDIT_FAILED: true,
    };
    const kindMatrix: Record<ConnectorBindErrorKind, true> = {
      'pending-denied': true, 'pending-expired': true, 'pending-cancelled': true,
      'post-approval-cancel': true, 'validation-failed': true, 'task-revoked': true,
      'technical-failure': true, 'audit-failed': true,
    };
    expect(codes).toHaveLength(14);
    expect(kinds).toHaveLength(8);
    expect(new Set(codes).size).toBe(14);
    expect(new Set(kinds).size).toBe(8);
    expect(Object.keys(codeMatrix)).toHaveLength(14);
    expect(Object.keys(kindMatrix)).toHaveLength(8);
    expect(CONNECTOR_AUDIT_EVENTS['business-proposal'].actionEvents).toEqual([]);
    expect(CONNECTOR_AUDIT_EVENTS['business-proposal'].pendingCanceled).toContain('proposal.cancelled');
    expect(CONNECTOR_AUDIT_EVENTS['business-proposal'].succeeded).toEqual(['proposal.executed', 'connector.export.completed']);
  });

  it('rejects string/object/array/function at compile time for MainAdmissionToken', () => {
    // @ts-expect-error MainAdmissionToken is branded, not string
    const a: MainAdmissionToken = 'token';
    // @ts-expect-error MainAdmissionToken is branded, not plain object
    const b: MainAdmissionToken = { sessionId: 's', generation: 1 };
    // @ts-expect-error array is not MainAdmissionToken
    const c: MainAdmissionToken = [];
    // @ts-expect-error function is not MainAdmissionToken
    const d: MainAdmissionToken = () => {};
    void a; void b; void c; void d;
    expect(CAPABILITY_KINDS).toEqual(['fs.read','fs.write','process.exec','net.connect','connector.invoke','task.delegate','memory.read','memory.write']);
  });

  it('copies presentation into Proposal without changing payloadHash', () => {
    const submission: ProposalSubmission = {
      requestId: 'r1', toolName: 'report.export', targetSystem: 'report', summary: '导出《x》',
      preview: { kind: 'text', lines: ['a'] }, presentation: { summary: '导出《x》', details: ['a'] },
      payload: { title: 'x', format: 'docx' }, risk: 'write', executionMode: 'proposal',
      auditMode: 'business-proposal',
    };
    const p = createProposal(submission, { profileId: 'bid-writing', sessionId: 's1', taskId: 't1' });
    expect(p.presentation).toEqual({ summary: '导出《x》', details: ['a'] });
    expect(p.payloadHash).toBe(hashPayload(submission.payload));
  });

  it('keeps business-proposal audit matrix free of action.* events', () => {
    const events = Object.values(CONNECTOR_AUDIT_EVENTS['business-proposal']).flat();
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => !event.startsWith('action.'))).toBe(true);
    expect(CONNECTOR_AUDIT_EVENTS['engine-action'].failed).toEqual(['action.failed']);
    expect(CONNECTOR_AUDIT_EVENTS['engine-action'].succeeded).toEqual([]);
    const engineEvents = Object.values(CONNECTOR_AUDIT_EVENTS['engine-action']).flat();
    expect(engineEvents).toContain('action.denied');
    expect(engineEvents).toContain('action.failed');
    expect(engineEvents).not.toContain('connector.export.failed');
    expect(events).toContain('proposal.denied');
    expect(events).toContain('proposal.expired');
    expect(events).toContain('execution.blocked');
    expect(events).toContain('proposal.failed');
    expect(events).toContain('connector.export.failed');
  });

  it('ConnectorActionExecutor exposes a typed executeApprovedExport method', async () => {
    const executor: ConnectorActionExecutor = {
      executeApprovedExport: async (_request: ConnectorExportRequest): Promise<ConnectorExportResult> => ({
        ok: true, path: 'C:/ws/report.docx', canonicalProposalId: 'p1',
      }),
    };
    expect(typeof executor.executeApprovedExport).toBe('function');
  });
});
