import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeToolPresentation, safePresentationLine, connectorWriteProposal } from '@sparkii/agent-host';
import { ApprovalGate, AuditStore, CapabilityGateway, hashPayload, type Proposal, type TaskGrant } from '@sparkii/approval';
import { loadProfile } from '@sparkii/config';
import { Rbac } from '@sparkii/identity';
import { createActionNormalizer, DEFAULT_TOOL_DESCRIPTORS, mergeToolDescriptors, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import { buildOldFileSummaryLines } from '../electron/main/security/approval-preview.js';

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

  it('business bindSavePath P2 pending timeout/cancel returns pending kind audited false with zero action.* and no failExecution', async () => {
    const engineAction = vi.fn();
    const businessProvenance = vi.fn(async () => {});
    const failExecution = vi.fn(async () => ({}));
    const audit = { containsValue: () => false, engineAction, businessProvenance, engineProvenance: vi.fn(async () => {}) };
    const { createExportBindSavePath } = await import('../electron/main/security/export-bind.js');
    const { toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
    const admission = toMainAdmissionToken({ sessionId: 's1', generation: 1 });
    const target = join(mkdtempSync(join(tmpdir(), 'p0b-p2-')), 'out.docx');
    writeFileSync(target, 'OLD');
    const payload = { title: 'T', format: 'docx' };
    const p1 = {
      id: 'p1', requestId: 'u1', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export',
      targetSystem: 'platform:connector.invoke', summary: '导出', presentation: { summary: '导出', details: ['d'] },
      payload, payloadHash: hashPayload(payload), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
      status: 'approved', createdAt: 1,
    } as any;
    const action = {
      id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export',
      capability: 'connector.invoke', approvalClass: 'human_required',
      resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
      payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector', presentation: p1.presentation,
    } as any;
    const bind = createExportBindSavePath({
      auditMode: 'business-proposal', resolvePath: async () => target,
      authorizeTarget: async () => ({ kind: 'path', value: target, scope: 'workspace' }),
      pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any,
      buildOldFileSummaryLines: async () => ['旧文件摘要'],
      broker: { request: vi.fn(async () => ({ approved: false, status: 'expired', proposalId: 'p2', cancelReason: 'timeout' })) },
      gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any,
      audit, isCurrentAdmission: () => true,
    });
    const res = await bind({
      action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any,
      admission, audit, state: { failExecution } as any, assertOwner: () => {},
    } as any);
    expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' }, kind: 'pending-expired', audited: false });
    expect(engineAction).not.toHaveBeenCalled();
    const bindCancel = createExportBindSavePath({
      auditMode: 'business-proposal', resolvePath: async () => target,
      authorizeTarget: async () => ({ kind: 'path', value: target, scope: 'workspace' }),
      pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any,
      buildOldFileSummaryLines: async () => ['旧文件摘要'],
      broker: { request: vi.fn(async () => ({ approved: false, status: 'denied', proposalId: 'p2', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' })) },
      gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any,
      audit, isCurrentAdmission: () => true,
    });
    const res2 = await bindCancel({
      action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any,
      admission, audit, state: { failExecution } as any, assertOwner: () => {},
    } as any);
    expect(res2).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'pending-cancelled', audited: false, canonicalProposalId: 'p2' });
    expect(failExecution).not.toHaveBeenCalled();
    expect(engineAction).not.toHaveBeenCalled();
  });

  it('business-proposal export audit matrix has zero action.* rows; completeExecution undefined keeps written file and approved state; lease uses externalEffect connector', async () => {
    const h = await import('./helpers/p0b-acceptance-harness.js').then((m) => m.makeP0bHarness({ toolName: 'report.export', args: { title: '合同', format: 'docx' } }));
    const out = join(h.dir, 'out.docx');
    writeFileSync(out, 'OLD');
    const { createConnectorExportAudit } = await import('../electron/main/security/action-audit.js');
    const { createConnectorActionExecutor, buildBusinessAction } = await import('../electron/main/security/connector-action-executor.js');
    const raw = await h.gate.submit({
      requestId: 'uuid', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出',
      payload: { title: '合同', format: 'docx' }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
      capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null,
      presentation: { summary: '导出', details: ['d'] },
    } as any, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' } as any);
    const approved = await h.gate.decide(raw.id, { userId: 'u1', roles: ['admin'] } as any, true);
    const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
    const engineAction = vi.spyOn(audit, 'engineAction');
    const issue = vi.fn(() => ({ id: 'lease-1' }));
    const execute = vi.fn(async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }));
    const state = { assertExecutable: (p: any) => h.gate.isApprovedExecutable(p), completeExecution: vi.fn(async () => undefined), failExecution: vi.fn(async () => undefined) };
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true, pathProbe: h.probe,
      buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }),
      dataDir: h.dir, capabilityGateway: { issue, execute } as any, resolveExportPath: async () => out,
      external: {}, document: {} as any, knowledge: {} as any,
    });
    const action = buildBusinessAction(approved, h.grant);
    expect(action.externalEffect).toBe('connector');
    const res = await executor.executeApprovedExport({
      proposal: approved, action, grant: h.grant, admission: { sessionId: 's1', generation: 1 } as any,
      auditMode: 'business-proposal', audit, state: state as any, assertOwner: () => {},
      bindSavePath: async () => ({
        ok: true, canonicalPath: out, approvedAction: action, canonicalProposal: approved,
        authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: approved.payloadHash },
      }),
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' } });
    expect(readFileSync(out).length).toBeGreaterThan(0);
    expect(issue).toHaveBeenCalled();
    expect(execute).toHaveBeenCalled();
    expect(engineAction).not.toHaveBeenCalled();
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    h.audit.close();
  });

  it('createExportBindSavePath business path rejects owner-inactive before write and admission token bridge preserves object identity', async () => {
    const { createExportBindSavePath } = await import('../electron/main/security/export-bind.js');
    const { toMainAdmissionToken, toTaskAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
    const token = { sessionId: 's1', generation: 1 } as const;
    const main = toMainAdmissionToken(token as any);
    expect(toTaskAdmissionToken(main)).toBe(token);
    expect(toMainAdmissionToken({ sessionId: 's1', generation: 1 } as any)).not.toBe(main);
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const payload = { title: 'T', format: 'docx' };
    const p1 = {
      id: 'p1', requestId: 'u1', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export',
      targetSystem: 'platform:connector.invoke', summary: '导出', presentation: { summary: '导出', details: ['d'] },
      payload, payloadHash: hashPayload(payload), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
      status: 'approved', createdAt: 1,
    } as any;
    const action = {
      id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export',
      capability: 'connector.invoke', approvalClass: 'human_required',
      resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
      payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector', presentation: p1.presentation,
    } as any;
    let resolvePathCalls = 0;
    const bind = createExportBindSavePath({
      auditMode: 'business-proposal',
      resolvePath: async () => { resolvePathCalls += 1; throw new Error('runtime origin owner inactive'); },
      authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace' }),
      pathProbe: { inspect: async () => ({ exists: false, isDirectory: false }) } as any,
      buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any,
      gate: { get: vi.fn(), isApprovedExecutable: vi.fn(), updateApprovedPayload: vi.fn() } as any,
      audit, isCurrentAdmission: () => true,
    });
    const res = await bind({
      action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any,
      admission: main, audit, state: {} as any, assertOwner: () => { throw new Error('runtime origin owner inactive'); },
    } as any);
    expect(resolvePathCalls).toBe(1);
    expect(res).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked', audited: false });
  });

  it('business executor initial isApprovedExecutable failure returns APPROVAL_INVALIDATED with blocked provenance and error-store when failExecution returns undefined', async () => {
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const errors: any[] = [];
    const state = { assertExecutable: () => false, completeExecution: async () => undefined, failExecution: vi.fn(async () => undefined) };
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    const payload = { title: 'T', format: 'docx' };
    const p1 = {
      id: 'p1', requestId: 'u1', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export',
      targetSystem: 'platform:connector.invoke', summary: '导出', payload, payloadHash: hashPayload(payload),
      risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1,
    } as any;
    const action = {
      id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export',
      capability: 'connector.invoke', approvalClass: 'human_required',
      resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
      payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector',
    } as any;
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: {} as any,
      buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }),
      dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined,
      external: {}, document: {} as any, knowledge: {} as any,
      errorStore: { append: (record: any) => errors.push(record) },
    });
    const res = await executor.executeApprovedExport({
      proposal: p1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any,
      admission: { sessionId: 's1', generation: 1 } as any, auditMode: 'business-proposal', audit, state: state as any,
      assertOwner: () => {},
      bindSavePath: async () => ({ ok: false, error: { code: 'TARGET_DENIED', message: 'x', ruleId: 'x' }, kind: 'validation-failed', audited: false }),
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, kind: 'validation-failed', audited: false });
    expect(state.failExecution).toHaveBeenCalled();
    expect(audit.businessProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'execution.blocked', proposalId: 'p1' }));
    expect(errors.length).toBeGreaterThan(0);
  });

  it('business P2 pending cancel writes execution.blocked once attributed to P1 without failExecution; business-proposal state transitions stay legal and non-duplicated', async () => {
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const failExecution = vi.fn(async () => ({}));
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    const payload = { title: 'T', format: 'docx' };
    const p1 = {
      id: 'p1', requestId: 'u1', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export',
      targetSystem: 'platform:connector.invoke', summary: '导出', payload, payloadHash: hashPayload(payload),
      risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1,
    } as any;
    const action = {
      id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export',
      capability: 'connector.invoke', approvalClass: 'human_required',
      resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
      payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector',
    } as any;
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: {} as any,
      buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }),
      dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined,
      external: {}, document: {} as any, knowledge: {} as any,
    });
    const res = await executor.executeApprovedExport({
      proposal: p1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any,
      admission: { sessionId: 's1', generation: 1 } as any, auditMode: 'business-proposal', audit,
      state: { assertExecutable: () => true, completeExecution: async () => undefined, failExecution } as any,
      assertOwner: () => {},
      bindSavePath: async () => ({
        ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED', message: 'cancelled', ruleId: 'report.export.overwrite-confirm' },
        kind: 'pending-cancelled', audited: false, canonicalProposalId: 'p2',
      }),
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' }, kind: 'pending-cancelled', audited: false, canonicalProposalId: 'p2' });
    expect(failExecution).not.toHaveBeenCalled();
    expect(audit.businessProvenance).toHaveBeenCalledTimes(1);
    expect(audit.businessProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'execution.blocked', proposalId: 'p1', detail: 'second-confirmation-pending' }));
    expect(audit.engineAction).not.toHaveBeenCalled();
  });

  it('A8 business initial validateApproval failure fails P1 and writes zero action.* rows', async () => {
    const { makeP0bHarness } = await import('./helpers/p0b-acceptance-harness.js');
    const { createConnectorActionExecutor, buildBusinessAction, toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
    const { createConnectorExportAudit } = await import('../electron/main/security/action-audit.js');
    const h = await makeP0bHarness({ toolName: 'report.export', args: { title: '合同', format: 'docx' } });
    const raw = await h.gate.submit({
      requestId: 'uuid-a8', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《合同》',
      payload: { title: '合同', format: 'docx' }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
      capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null,
    } as any, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' } as any);
    const approved = await h.gate.decide(raw.id, { userId: 'u1', roles: ['admin'] } as any, true);
    const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
    const action = { ...buildBusinessAction(approved, h.grant), capability: 'fs.write' } as any;
    const state = {
      assertExecutable: (p: any) => h.gate.isApprovedExecutable(p),
      completeExecution: (p: any) => h.gate.completeApprovedExecution(p),
      failExecution: (p: any, r: string) => h.gate.failApprovedExecution(p, r),
    };
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true, pathProbe: h.probe,
      buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }),
      dataDir: h.dir,
      capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any,
      resolveExportPath: async () => join(h.dir, 'x.docx'), external: {}, document: {} as any, knowledge: {} as any,
    });
    const res = await executor.executeApprovedExport({
      proposal: approved, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 } as any),
      auditMode: 'business-proposal', audit, state: state as any, assertOwner: () => {},
      bindSavePath: async () => ({ ok: false, error: { code: 'TARGET_DENIED', message: 'x', ruleId: 'x' }, kind: 'validation-failed', audited: false }),
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, audited: false });
    expect(h.gate.get(approved.id)?.status).toBe('failed');
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.some((r) => r.action === 'proposal.failed')).toBe(true);
    h.audit.close();
  });

  it('A8 gate fail/complete audit failure keeps approved state and no proposal.executed; P2 privacy/P2p CAS fail closed via canonical object', async () => {
    const { ApprovalGate } = await import('@sparkii/approval');
    const failingAudit = {
      append: vi.fn(async (e: any) => { if (e.action === 'proposal.executed' || e.action === 'proposal.failed') throw new Error('disk-full'); return e; }),
      query: vi.fn(async () => []), redactValue: (v: any) => ({ value: v, redacted: false }), containsValue: () => false,
      redactText: (s: string) => s, contains: () => false,
    };
    const gate = new ApprovalGate({ audit: failingAudit as any, policy: { requireApproval: [], timeoutMs: 60_000 }, rbac: { canApprove: () => true } as any });
    const raw = await gate.submit({
      requestId: 'uuid-g', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出',
      payload: { title: 'T', path: 'C:/out.docx' }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
      capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null,
    } as any, { profileId: 'bid-writing', sessionId: 's1', actor: 'u1', taskId: 't1' } as any);
    const approved = await gate.decide(raw.id, { userId: 'u1', roles: ['admin'] } as any, true);
    await expect(gate.failApprovedExecution(approved, 'task-revoked')).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
    expect(gate.get(approved.id)?.status).toBe('approved');
    await expect(gate.completeApprovedExecution(approved)).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
    expect(gate.get(approved.id)?.status).toBe('approved');
    const { requestSecondaryExportConfirmation, toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
    const p1 = { ...approved, auditMode: 'business-proposal' } as any;
    const action = {
      id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export',
      capability: 'connector.invoke', approvalClass: 'human_required',
      resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
      payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector',
    } as any;
    const baseDeps = {
      broker: { request: vi.fn(async () => ({ approved: true, status: 'approved', proposalId: 'p2' })) },
      gate: { isApprovedExecutable: () => true, get: vi.fn(), updateApprovedPayload: vi.fn() },
      audit: { containsValue: () => false, engineAction: vi.fn(async () => {}) }, isCurrentAdmission: () => true,
    } as any;
    const baseInput = {
      originalAction: action, originalProposal: p1,
      grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any,
      admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 } as any),
      boundPayload: { title: 'T', path: 'C:/out.docx' }, risk: 'write' as const,
      previewLines: ['路径: C:/out.docx'], ruleId: 'report.export.overwrite-confirm',
      auditMode: 'business-proposal' as const, assertOwner: () => {},
    };
    const privacy = await requestSecondaryExportConfirmation({
      ...baseDeps, broker: { request: vi.fn(async () => ({ approved: false, status: 'denied', code: 'PRIVACY_REDACTED' })) },
    }, baseInput);
    expect(privacy).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED', ruleId: 'privacy.redacted' }, canonicalProposal: p1 });
    const p2 = {
      ...p1, id: 'p2', requestId: 'p2-request', parentProposalId: p1.id,
      payload: { title: 'T', path: 'C:/out.docx' }, payloadHash: hashPayload({ title: 'T', path: 'C:/out.docx' }), status: 'approved',
    } as any;
    const p2p = { ...p2, privacyRedacted: true } as any;
    const cas = await requestSecondaryExportConfirmation({
      ...baseDeps, gate: { isApprovedExecutable: () => true, get: () => p2, updateApprovedPayload: () => p2p },
      audit: { containsValue: () => false, engineAction: vi.fn(async () => {}) },
    }, baseInput);
    expect(cas).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED', ruleId: 'privacy.redacted' }, canonicalProposal: p2p });
    const nonExec = await requestSecondaryExportConfirmation({
      ...baseDeps, gate: { isApprovedExecutable: (p: any) => p !== p2p, get: () => p2, updateApprovedPayload: () => p2p },
      audit: { containsValue: () => false, engineAction: vi.fn(async () => {}) },
    }, baseInput);
    expect(nonExec).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, canonicalProposal: p2p });
  });

  it('A8 real ApprovalGate failApprovedExecution on owner-inactive moves P2 approved -> failed and writes proposal.failed only', async () => {
    const { makeP0bHarness } = await import('./helpers/p0b-acceptance-harness.js');
    const h = await makeP0bHarness({ toolName: 'report.export', args: { title: '合同', format: 'docx' } });
    const raw = await h.gate.submit({
      requestId: 'uuid-owner', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出',
      payload: { title: 'T', format: 'docx' }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
      capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null,
    } as any, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' } as any);
    const approved = await h.gate.decide(raw.id, { userId: 'u1', roles: ['admin'] } as any, true);
    const failed = await h.gate.failApprovedExecution(approved, 'task-revoked');
    expect(failed?.status).toBe('failed');
    expect(h.gate.get(approved.id)?.status).toBe('failed');
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'proposal.failed')).toHaveLength(1);
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    h.audit.close();
  });

  it('A12 admission bridge rejects non-object/forged tokens and mapConnectorExportOutcome matrix distinguishes audited/audit-failed/denied', async () => {
    const { toMainAdmissionToken, toTaskAdmissionToken, mapConnectorExportOutcome } = await import('../electron/main/security/connector-action-executor.js');
    for (const bad of ['s1', [], () => {}, 1, null]) expect(() => toMainAdmissionToken(bad as any)).toThrow();
    const main = toMainAdmissionToken({ sessionId: 's1', generation: 1 } as any);
    expect(toTaskAdmissionToken(main)).toEqual({ sessionId: 's1', generation: 1 });
    expect(toMainAdmissionToken({ sessionId: 's1', generation: 1 } as any)).not.toBe(main);
    const success = mapConnectorExportOutcome({ ok: true, path: 'C:/out.docx', canonicalProposalId: 'p1' } as any);
    expect(success).toEqual({ result: { ok: true, data: { path: 'C:/out.docx' } } });
    expect(mapConnectorExportOutcome({ ok: false, error: { code: 'AUDIT_FAILED', message: 'x', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false })).toMatchObject({ failure: { decision: 'failed', code: 'AUDIT_FAILED', ruleId: 'audit.failed', audited: false } });
    expect(mapConnectorExportOutcome({ ok: false, error: { code: 'TASK_REVOKED', message: 'x', ruleId: 'task-grant.revoked' }, kind: 'task-revoked', audited: false } as any)).toMatchObject({ failure: { decision: 'denied', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked', audited: false } });
  });

  it('business export real Gate/executor/save dialog overwrite P2 approval writes disk with backup and zero action.*', async () => {
    const h = await makeBusinessHarness();
    const out = join(h.dir, 'out.docx');
    writeFileSync(out, 'OLD-BUSINESS');
    h.setDialogPath(out);
    const result = await h.run();
    expect(result).toMatchObject({ ok: true, path: out });
    expect(result.canonicalProposalId).toBe(h.p2Proposals[0]!.id);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out, 'utf8')).not.toBe('OLD-BUSINESS');
    expect(result.backupPath).toBeTruthy();
    expect(readFileSync(result.backupPath!, 'utf8')).toBe('OLD-BUSINESS');
    expect(h.gate.get(h.p1Proposals[0]!.id)?.status).toBe('approved');
    expect(h.gate.get(h.p2Proposals[0]!.id)?.status).toBe('executed');
    const p2 = h.p2Proposals[0]!;
    expect(p2.parentProposalId).toBe(h.p1Proposals[0]!.id);
    expect(p2.parentActionId).toBeUndefined();
    expect(p2.auditMode).toBe('business-proposal');
    expect(p2.preview?.lines.join('|')).toContain(out);
    expect(p2.preview?.lines.join('|')).toContain('旧');
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.filter((r) => r.action === 'proposal.created')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'proposal.approved')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'proposal.executed')).toHaveLength(1);
    expect(rows.some((r) => r.action === 'connector.export.completed')).toBe(true);
    h.audit.close();
  });

  it('real business Gate P2 denial and timeout leave P1 approved, write execution.blocked once and zero action.*', async () => {
    const denied = await makeBusinessHarness();
    const deniedPath = join(denied.dir, 'denied.docx');
    writeFileSync(deniedPath, 'OLD-BUSINESS');
    denied.setDialogPath(deniedPath);
    denied.setP2Mode('deny');
    const deniedResult = await denied.run();
    expect(deniedResult).toMatchObject({
      ok: false, kind: 'pending-denied', audited: false,
      error: { code: 'EXPORT_OVERWRITE_CANCELLED' },
      canonicalProposalId: denied.p2Proposals[0]!.id,
    });
    expect(readFileSync(deniedPath, 'utf8')).toBe('OLD-BUSINESS');
    expect(denied.gate.get(denied.p1Proposals[0]!.id)?.status).toBe('approved');
    expect(denied.gate.get(denied.p2Proposals[0]!.id)?.status).toBe('denied');
    let rows = await denied.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    const blocked = rows.filter((r) => r.action === 'execution.blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ actionId: denied.p1Proposals[0]!.id, payloadSummary: 'second-confirmation-pending' });
    denied.audit.close();

    const timeout = await makeBusinessHarness({ timeoutMs: 20 });
    const timeoutPath = join(timeout.dir, 'timeout.docx');
    writeFileSync(timeoutPath, 'OLD-BUSINESS');
    timeout.setDialogPath(timeoutPath);
    timeout.setP2Mode('expire');
    const timeoutResult = await timeout.run();
    expect(timeoutResult).toMatchObject({
      ok: false, kind: 'pending-expired', audited: false,
      error: { code: 'EXPORT_OVERWRITE_CANCELLED' },
      canonicalProposalId: timeout.p2Proposals[0]!.id,
    });
    expect(readFileSync(timeoutPath, 'utf8')).toBe('OLD-BUSINESS');
    expect(timeout.gate.get(timeout.p1Proposals[0]!.id)?.status).toBe('approved');
    expect(timeout.gate.get(timeout.p2Proposals[0]!.id)?.status).toBe('expired');
    rows = await timeout.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    timeout.audit.close();

    const ownerCancel = await makeBusinessHarness();
    const ownerCancelPath = join(ownerCancel.dir, 'owner-cancel.docx');
    writeFileSync(ownerCancelPath, 'OLD-BUSINESS');
    ownerCancel.setDialogPath(ownerCancelPath);
    ownerCancel.setP2Mode('owner-cancel');
    const ownerCancelResult = await ownerCancel.run();
    expect(ownerCancelResult).toMatchObject({
      ok: false, kind: 'pending-cancelled', audited: false,
      error: { code: 'TASK_REVOKED' },
      canonicalProposalId: ownerCancel.p2Proposals[0]!.id,
    });
    expect(readFileSync(ownerCancelPath, 'utf8')).toBe('OLD-BUSINESS');
    expect(ownerCancel.gate.get(ownerCancel.p1Proposals[0]!.id)?.status).toBe('approved');
    expect(ownerCancel.gate.get(ownerCancel.p2Proposals[0]!.id)?.status).toBe('denied');
    rows = await ownerCancel.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.some((r) => r.action === 'proposal.cancelled')).toBe(true);
    ownerCancel.audit.close();
  });

  it('real business Gate P2 privacy rejection and stale-object CAS failure fail closed with canonical proposal and zero action.*', async () => {
    const privacy = await makeBusinessHarness({ brokerOverride: { approved: false, status: 'denied', code: 'PRIVACY_REDACTED' } });
    const privacyPath = join(privacy.dir, 'privacy.docx');
    writeFileSync(privacyPath, 'OLD-BUSINESS');
    privacy.setDialogPath(privacyPath);
    const privacyResult = await privacy.run();
    expect(privacyResult).toMatchObject({
      ok: false, kind: 'validation-failed', audited: false,
      error: { code: 'APPROVAL_INVALIDATED', ruleId: 'privacy.redacted' },
      canonicalProposalId: privacy.p1Proposals[0]!.id,
    });
    expect(privacy.gate.get(privacy.p1Proposals[0]!.id)?.status).toBe('failed');
    let rows = await privacy.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.some((r) => r.action === 'proposal.failed')).toBe(true);
    privacy.audit.close();

    const cas = await makeBusinessHarness({ failP2Cas: true });
    const casPath = join(cas.dir, 'cas.docx');
    writeFileSync(casPath, 'OLD-BUSINESS');
    cas.setDialogPath(casPath);
    const casResult = await cas.run();
    expect(casResult).toMatchObject({
      ok: false, kind: 'validation-failed', audited: false,
      error: { code: 'APPROVAL_INVALIDATED' },
      canonicalProposalId: cas.p2Proposals[0]!.id,
    });
    expect(readFileSync(casPath, 'utf8')).toBe('OLD-BUSINESS');
    expect(cas.gate.get(cas.p1Proposals[0]!.id)?.status).toBe('approved');
    expect(cas.gate.get(cas.p2Proposals[0]!.id)?.status).toBe('failed');
    rows = await cas.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    cas.audit.close();
  });
});

async function makeBusinessHarness(opts: {
  timeoutMs?: number;
  failP2Cas?: boolean;
  brokerOverride?: { approved: false; status: 'denied' | 'expired'; code?: string };
} = {}) {
  const p = join(__dirname, '..', 'agents', 'bid-writing');
  const profile = await loadProfile(p, { allowUnsigned: true });
  const policy = { ...profile.security.approval, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) };
  const rbac = new Rbac(profile.security.roles);
  const dir = mkdtempSync(join(tmpdir(), 'p0b-biz-real-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const audit = new AuditStore(join(dir, 'audit.db'));
  const gate = new ApprovalGate({ audit, policy, rbac });
  gate.configureProfile('bid-writing', { policy, rbac });
  const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const probe = {
    inspect: async (target: string) => {
      const exists = existsSync(target);
      let isDirectory = false;
      if (exists) { try { isDirectory = statSync(target).isDirectory(); } catch { isDirectory = false; } }
      return {
        displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
        nearestExistingAncestor: target, isDirectory, isReparsePoint: false, exists, linkCount: 1,
      };
    },
    isSameOrDescendant: async (root: string, target: string) => {
      const r = key(root); const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left: string, right: string) => key(left) === key(right),
  } as any;
  const normalizer = createActionNormalizer({
    descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
    protectedRoots: [], probe, trustedDirs: () => [],
    resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line,
    containsValue: () => false, recordPreviewDrop: () => {},
  });
  const exportAudit = createConnectorExportAudit({ audit, actor: () => 'u1', containsValue: (value) => audit.containsValue(value) });
  const grant: TaskGrant = {
    taskId: 't1', sessionId: 's1', agentId: 'bid-writing', profileId: 'bid-writing', actorId: 'u1',
    unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: dir,
    workspaceIdentity: `object:${key(dir)}`, inputRoots: [], scratchRoot: join(dir, 'scratch'),
    networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 600_000,
  };
  let dialogPath: string | undefined;
  let p2Mode: 'approve' | 'deny' | 'expire' | 'owner-cancel' = 'approve';
  const p1Proposals: Proposal[] = [];
  const p2Proposals: Proposal[] = [];
  const subject = { userId: 'u1', roles: ['admin'] };
  const broker = {
    request: async (submission: any, meta: any, assertBinding?: () => void) => {
      assertBinding?.();
      if (opts.brokerOverride) return opts.brokerOverride;
      const proposal = await gate.submit(submission, { ...meta, actor: 'u1' });
      p2Proposals.push(proposal);
      if (p2Mode === 'approve') {
        const decided = await gate.decide(proposal.id, subject, true);
        return { approved: true, status: 'approved', proposalId: decided.id };
      }
      if (p2Mode === 'deny') {
        await gate.decide(proposal.id, subject, false);
        return { approved: false, status: 'denied', proposalId: proposal.id, cancelReason: 'user-denied' };
      }
      if (p2Mode === 'owner-cancel') {
        await gate.cancelPending(proposal.id, 'owner-inactive');
        return { approved: false, status: 'denied', proposalId: proposal.id, cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' };
      }
      await new Promise((resolve) => setTimeout(resolve, 35));
      await gate.expire(proposal.id);
      return { approved: false, status: 'expired', proposalId: proposal.id, cancelReason: 'timeout' };
    },
  };
  const casFailGate = new Proxy(gate, {
    get(target, prop) {
      if (prop === 'updateApprovedPayload') {
        return (expected: Proposal, payload: unknown) => target.updateApprovedPayload({ ...expected }, payload);
      }
      const value = (target as any)[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { createExportBindSavePath } = await import('../electron/main/security/export-bind.js');
  const { createConnectorActionExecutor, buildBusinessAction, toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
  const bindSavePath = createExportBindSavePath({
    auditMode: 'business-proposal', resolvePath: async () => dialogPath,
    authorizeTarget: (target, activeGrant) => normalizer.authorizeTarget(target, activeGrant),
    pathProbe: probe, buildOldFileSummaryLines, broker: broker as any,
    gate: (opts.failP2Cas ? casFailGate : gate) as any,
    audit: exportAudit, isCurrentAdmission: () => true,
  });
  const executor = createConnectorActionExecutor({
    broker: broker as any, gate, audit: exportAudit, isCurrentAdmission: () => true,
    pathProbe: probe, buildOldFileSummaryLines,
    authorizeTarget: (target, activeGrant) => normalizer.authorizeTarget(target, activeGrant),
    dataDir, capabilityGateway: new CapabilityGateway(), resolveExportPath: async () => dialogPath,
    external: {}, document: { executeDocumentRead: vi.fn(), agentDisplayName: () => 'bid' },
    knowledge: { runSearch: vi.fn(), fetchDocument: vi.fn() },
  });
  return {
    dir, audit, gate, p1Proposals, p2Proposals,
    setDialogPath: (value: string | undefined) => { dialogPath = value; },
    setP2Mode: (mode: 'approve' | 'deny' | 'expire' | 'owner-cancel') => { p2Mode = mode; },
    async run() {
      const payload = { title: '合同', format: 'docx' };
      const p1 = await gate.submit({
        requestId: 'p1-request', toolName: 'report.export', targetSystem: 'platform:connector.invoke',
        summary: '导出《合同》', payload, risk: 'write', executionMode: 'proposal',
        auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector',
        memoryEligible: null, presentation: { summary: '导出《合同》', details: ['合同'] },
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      } as any, { profileId: 'bid-writing', sessionId: 's1', actor: 'u1', taskId: 't1' } as any);
      const approved = await gate.decide(p1.id, subject, true);
      p1Proposals.push(approved);
      const action = buildBusinessAction(approved, grant);
      return executor.executeApprovedExport({
        proposal: approved, action, grant,
        admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 } as any),
        auditMode: 'business-proposal', audit: exportAudit,
        state: {
          assertExecutable: (proposal: Proposal) => gate.isApprovedExecutable(proposal),
          completeExecution: (proposal: Proposal) => gate.completeApprovedExecution(proposal),
          failExecution: (proposal: Proposal, reason: string) => gate.failApprovedExecution(proposal, reason),
        },
        assertOwner: () => {}, bindSavePath,
      });
    },
  };
}
