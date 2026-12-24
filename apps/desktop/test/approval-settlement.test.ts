import { describe, expect, it } from 'vitest';
import { hashPayload, type Proposal, type SecurityAction } from '@sparkii/approval';
import { validateApproval } from '../electron/main/security/approval-settlement.js';
import { auditActionDecision, auditScopeOf, ZERO_AUDIT_ALLOW_RULES, createConnectorExportAudit } from '../electron/main/security/action-audit.js';

const payload = { title: '报告', format: 'docx' };
const hash = hashPayload(payload);
const action = (over: Partial<SecurityAction> = {}): SecurityAction => ({
  id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1',
  toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required',
  resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
  payload, payloadHash: hash, risk: 'write', reason: '导出报告', externalEffect: 'connector', ...over,
});
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export',
  targetSystem: 'report', summary: '导出', payloadHash: hash, payload, risk: 'write',
  executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1, ...over,
});
const audit = { containsValue: () => false };
const baseInput = {
  kind: 'engine-initial' as const, proposal: proposal(), action: action(), expectedRisk: 'write' as const,
  expectedPayloadHash: hash, decision: { approvalScope: 'once' as const },
  allowedScopes: ['once', 'session', 'trust-dir'] as const, audit,
};

describe('P0b unified validateApproval', () => {
  it('accepts engine-initial once and rejects task/unsupported scope', () => {
    expect(validateApproval(baseInput)).toEqual({ ok: true });
    expect(validateApproval({ ...baseInput, decision: { approvalScope: 'task' } })).toMatchObject({ ok: false, code: 'INVALID_APPROVAL_SCOPE', ruleId: 'approval.invalid-scope' });
    expect(validateApproval({ ...baseInput, allowedScopes: ['once'], decision: { approvalScope: 'session' } })).toMatchObject({ ok: false, code: 'INVALID_APPROVAL_SCOPE' });
  });

  it('rejects privacy-redacted proposal and payloadHash tampering', () => {
    expect(validateApproval({ ...baseInput, audit: { containsValue: () => true } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED', ruleId: 'approval.invalidated' });
    expect(validateApproval({ ...baseInput, proposal: proposal({ privacyRedacted: true }) })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
    expect(validateApproval({ ...baseInput, expectedPayloadHash: 'bad' })).toMatchObject({ ok: false, code: 'PAYLOAD_CHANGED', ruleId: 'approval.payload-changed' });
  });

  it('business-initial accepts randomUUID requestId and matching buildBusinessAction; rejects wrong action identity', () => {
    const p1 = proposal({ id: 'p1', requestId: 'random-uuid', executionMode: 'proposal', auditMode: 'business-proposal' });
    const a = action({ id: 'p1' });
    expect(validateApproval({ kind: 'business-initial', proposal: p1, action: a, expectedRisk: 'write', expectedPayloadHash: hash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit })).toEqual({ ok: true });
    expect(validateApproval({ kind: 'business-initial', proposal: p1, action: action({ id: 'p1', capability: 'fs.write' }), expectedRisk: 'write', expectedPayloadHash: hash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
  });

  it('secondary rejects stale/privacy-redacted parent proposal and tampered parentAction identity', () => {
    const parentP = proposal({ id: 'p1', requestId: 'a0' });
    const parentA = action();
    const boundHash = hashPayload({ ...payload, path: 'C:/ws/out.docx' });
    const p2 = proposal({ id: 'p2', requestId: 'r2', parentActionId: 'a0', parentProposalId: 'p1', payload: { ...payload, path: 'C:/ws/out.docx' }, payloadHash: boundHash });
    const boundA = action({ payload: { ...payload, path: 'C:/ws/out.docx' }, payloadHash: boundHash, resources: [...action().resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'workspace' }] });
    const base = { kind: 'engine-secondary' as const, proposal: p2, action: boundA, parentAction: parentA, expectedRisk: 'write' as const, expectedPayloadHash: boundHash, audit };
    expect(validateApproval({ ...base, parentProposal: { ...parentP, status: 'failed' } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
    expect(validateApproval({ ...base, parentProposal: { ...parentP, privacyRedacted: true } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
    expect(validateApproval({ ...base, parentProposal: parentP, audit: { containsValue: (v: unknown) => v === parentP || v === p2 ? v === parentP : false } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
    expect(validateApproval({ ...base, parentProposal: parentP, parentAction: { ...parentA, sessionId: 'other-session' } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
  });

  it('engine-secondary and business-secondary require parent objects, new requestId and expectedPayloadHash', () => {
    const parentP = proposal({ id: 'p1', requestId: 'a0' });
    const parentA = action();
    const boundHash = hashPayload({ ...payload, path: 'C:/ws/out.docx' });
    const p2 = proposal({ id: 'p2', requestId: 'r2', parentActionId: 'a0', parentProposalId: 'p1', payload: { ...payload, path: 'C:/ws/out.docx' }, payloadHash: boundHash });
    const boundA = action({ payload: { ...payload, path: 'C:/ws/out.docx' }, payloadHash: boundHash, resources: [...action().resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'workspace' }] });
    expect(validateApproval({ kind: 'engine-secondary', proposal: p2, action: boundA, parentProposal: parentP, parentAction: parentA, expectedRisk: 'write', expectedPayloadHash: boundHash, audit })).toEqual({ ok: true });
    expect(validateApproval({ kind: 'engine-secondary', proposal: p2, action: boundA, parentProposal: parentP, parentAction: parentA, expectedRisk: 'write', expectedPayloadHash: 'bad', audit })).toMatchObject({ ok: false, code: 'PAYLOAD_CHANGED' });
  });

  it('audits action.* with single metadata format and maps plugin scope for memory', async () => {
    const events: any[] = [];
    await auditActionDecision({ append: async (e) => { events.push(e); } }, { action: action(), type: 'action.denied', ruleId: 'profile.tool-not-declared', detail: 'x'.repeat(300), decision: 'denied' });
    const ev = events[0];
    expect(ev).toMatchObject({ action: 'action.denied', resource: 'report.export', ruleId: 'profile.tool-not-declared', decision: 'denied', actionId: 'a0' });
    expect(ev.payloadSummary.length).toBeLessThanOrEqual(512);
    expect(ZERO_AUDIT_ALLOW_RULES.has('platform.connector-read')).toBe(true);
    expect(ZERO_AUDIT_ALLOW_RULES.has('platform.trusted-memory')).toBe(true);
    expect(auditScopeOf(action({ capability: 'memory.write', resources: [{ kind: 'memory', value: 'memory', scope: 'external' }], toolName: 'memory_forget' }))).toBe('plugin');
  });

  it('createConnectorExportAudit rejects external-service provenance events at runtime', async () => {
    const appended: any[] = [];
    const audit = createConnectorExportAudit({ audit: { append: async (e) => { appended.push(e); } }, actor: () => 'u1', containsValue: () => false });
    await audit.engineProvenance({ type: 'tool.read', resource: 'document.read', ruleId: 'tool.read', payloadSummary: '{}', sessionId: 's1' });
    expect(appended[0].action).toBe('tool.read');
    await expect((audit.engineProvenance as any)({ type: 'connector.tool.call', resource: 'x', ruleId: 'x', payloadSummary: '{}', sessionId: 's1' })).rejects.toThrow(/unsupported/);
  });
});
