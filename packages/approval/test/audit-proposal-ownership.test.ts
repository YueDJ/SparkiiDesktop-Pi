import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalGate } from '../src/gate.js';
import { ConnectorExecutor } from '../src/executor.js';
import { AuditStore } from '../src/audit.js';
import { Rbac } from '@sparkii/identity';

const stores: AuditStore[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));
const rbac = new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]);

function setup() {
  const audit = new AuditStore(join(mkdtempSync(join(tmpdir(), 'proposal-ownership-')), 'a.db'));
  stores.push(audit);
  const gate = new ApprovalGate({
    policy: { requireApproval: [], timeoutMs: 300_000, highRiskDoubleConfirm: true },
    rbac, audit,
  });
  return { audit, gate };
}

describe('proposal audit ownership', () => {
  it('does not write proposal.* for caller/engine-action tool approvals', async () => {
    const { audit, gate } = setup();
    const p = await gate.submit({
      requestId: 'r1', toolName: 'bash', targetSystem: 'platform:process.exec',
      summary: 'shell', payload: { command: 'echo SECRET' }, risk: 'write',
      executionMode: 'caller', auditMode: 'engine-action',
    }, { profileId: 'general', sessionId: 's1', actor: 'u1' });
    await gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true);
    await gate.expire(p.id);
    await gate.cancelSession('s1', 'revoked');
    expect(await audit.query({ action: 'proposal.created' })).toHaveLength(0);
    expect(await audit.query({})).toHaveLength(0);
  });

  it('keeps metadata-only proposal.* for business proposals and never writes payload text', async () => {
    const { audit, gate } = setup();
    const p = await gate.submit({
      requestId: 'r2', toolName: 'report.export', targetSystem: 'report',
      summary: '导出', payload: { content: 'TOP_SECRET_DOCX_BASE64', path: 'C:/secret' },
      risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
    }, { profileId: 'contract-review', sessionId: 's2', actor: 'u1' });
    const approved = await gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true);
    const ex = new ConnectorExecutor(audit);
    ex.register('report.export', async () => ({ ok: true, data: {} }));
    await ex.execute(approved, { actor: 'u1' });
    const rows = await audit.query({});
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining([
      'proposal.created', 'proposal.approved', 'proposal.executed',
    ]));
    expect(JSON.stringify(rows)).not.toContain('TOP_SECRET_DOCX_BASE64');
    const created = rows.find((r) => r.action === 'proposal.created')!;
    expect(JSON.parse(String(created.payloadSummary))).toEqual({
      toolName: 'report.export', target: 'report',
    });
    expect(rows.some((r) => r.action.startsWith('action.'))).toBe(false);
  });

  it('skips proposal.* audit for engine-action even when executionMode is proposal', async () => {
    const { audit, gate } = setup();
    const p = await gate.submit({
      requestId: 'r3', toolName: 'tender.status', targetSystem: 'tender',
      summary: 'tender', payload: { id: 'T-1' }, risk: 'write', auditMode: 'engine-action',
    }, { profileId: 'tender-radar', sessionId: 's3', actor: 'u1' });
    await gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, false);
    expect(await audit.query({ action: 'proposal.created' })).toHaveLength(0);
    expect(await audit.query({ action: 'proposal.denied' })).toHaveLength(0);
  });
});
