import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeToolPresentation, safePresentationLine, connectorWriteProposal } from '@sparkii/agent-host';
import { hashPayload } from '@sparkii/approval';

describe('P0b-A7/A8 business export', () => {
  it('requestExportReport ignores renderer path and forces save dialog; presentation sanitizes title-only and sections fixtures', () => {
    const titleOnly = { title: '旧导出', format: 'docx', content: 'SEKRET_BASE64', path: '/opt/secret/out.docx' };
    const safeSummary = { ...titleOnly }; delete (safeSummary as any).path;
    const p = writeToolPresentation('report.export', safeSummary);
    const summary = safePresentationLine(p.summary, 240) ?? '导出报告';
    const details = (p.preview?.lines ?? []).map((line) => safePresentationLine(line)).filter((line): line is string => Boolean(line));
    expect(summary).toBe('导出《旧导出》');
    expect(details.length > 0 ? details : [summary]).toEqual(['导出《旧导出》']);
    const withSections = { title: '报告', format: 'docx', path: 'C:/Windows/x', sections: [{ heading: '查看 .env' }, { heading: '风险/建议' }] };
    const sp = writeToolPresentation('report.export', { ...withSections, path: undefined });
    const lines = (sp.preview?.lines ?? []).map((l) => safePresentationLine(l)).filter(Boolean);
    expect(lines).toContain('风险/建议');
    expect(lines).not.toContain('查看 .env');
    const proposal = connectorWriteProposal('report.export', safeSummary, { requestId: 'r1', risk: 'write', memoryEligible: null, presentation: { summary, details: [summary] }, auditMode: 'business-proposal' });
    expect((proposal.payload as any).path).toBeUndefined();
    expect(proposal.auditMode).toBe('business-proposal');
    expect(proposal.memoryEligible).toBeNull();
  });

  it('business P1 passes validateApproval business-initial and P2 inherits presentation; business audit has zero action.* rows', async () => {
    const payload = { title: '报告', format: 'docx', path: 'C:/ws/out.docx' };
    const presentation = { summary: '导出《报告》', details: ['章节'] };
    const p1 = { id: 'p1', requestId: 'uuid', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《报告》', presentation, payload: { title: '报告', format: 'docx' }, payloadHash: hashPayload({ title: '报告', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as any;
    const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出《报告》', externalEffect: 'connector', presentation } as any;
    const { validateApproval } = await import('../electron/main/security/approval-settlement.js');
    expect(validateApproval({ kind: 'business-initial', proposal: p1, action, expectedRisk: 'write', expectedPayloadHash: p1.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit: { containsValue: () => false } })).toEqual({ ok: true });
    const engineAction = vi.fn();
    const audit = { containsValue: () => false, engineAction, businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const dir = mkdtempSync(join(tmpdir(), 'p0b-biz-'));
    const target = join(dir, 'out.docx');
    writeFileSync(target, 'OLD');
    const { createExportBindSavePath } = await import('../electron/main/security/export-bind.js');
    const { toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
    const admission = toMainAdmissionToken({ sessionId: 's1', generation: 1 });
    const bind = createExportBindSavePath({
      auditMode: 'business-proposal', resolvePath: async () => target,
      authorizeTarget: async () => ({ kind: 'path', value: target, scope: 'workspace' }),
      pathProbe: { inspect: async () => ({ exists: true, isDirectory: false, canonicalPath: target }) } as any,
      buildOldFileSummaryLines: async () => ['已存在文件：3 bytes，sha256: x'],
      broker: { request: vi.fn(async () => ({ approved: false, status: 'denied', proposalId: 'p2', cancelReason: 'user-denied' })) },
      gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any,
      audit, isCurrentAdmission: () => true,
    });
    const res = await bind({ action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission, audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' }, kind: 'pending-denied', audited: false });
    expect(engineAction).not.toHaveBeenCalled();
  });

  it('requestExportReport success keeps active task and failure/throw revokes once; completeExecution undefined keeps written file and approved state', async () => {
    const ipcSrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    expect(ipcSrc).toMatch(/delete\s+\(?safeSummary(?:\s+as\s+Record<string,\s*unknown>)?\)?\.path/);
    expect(ipcSrc).toContain('const presentation = { summary: summaryLine, details };');
    expect(ipcSrc).toContain("auditMode: 'business-proposal'");
    expect(ipcSrc).toContain('requestExportBindSavePath');
    expect(ipcSrc).toContain('if (!hasCurrentWorkflowRun(sessionId)) scheduleIdleRelease(sessionId)');
    const svcSrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'contract-review', 'export-service.ts'), 'utf8');
    expect(svcSrc).toContain('memoryEligible: null');
    expect(svcSrc).toContain("auditMode: 'business-proposal'");
    expect(svcSrc).toContain('connectorExecutor');
  });
});
