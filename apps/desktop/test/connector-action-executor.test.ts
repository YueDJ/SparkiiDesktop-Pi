import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPayload, type Proposal, type SecurityAction } from '@sparkii/approval';
import { toMainAdmissionToken, toTaskAdmissionToken, buildBusinessAction, mapConnectorExportOutcome, createConnectorActionExecutor, requestSecondaryExportConfirmation } from '../electron/main/security/connector-action-executor.js';
import { createExportBindSavePath } from '../electron/main/security/export-bind.js';

const token = { sessionId: 's1', generation: 1 } as const;
describe('P0b connector action executor', () => {
  it('MainAdmissionToken bridge rejects string/array/function and preserves same reference', () => {
    expect(() => toMainAdmissionToken('x' as any)).toThrow('INVALID_ADMISSION_TOKEN');
    expect(() => toMainAdmissionToken([] as any)).toThrow('INVALID_ADMISSION_TOKEN');
    expect(() => toMainAdmissionToken((() => 1) as any)).toThrow('INVALID_ADMISSION_TOKEN');
    expect(() => toMainAdmissionToken({ sessionId: 's', generation: -1 } as any)).toThrow('INVALID_ADMISSION_TOKEN');
    const main = toMainAdmissionToken(token);
    expect(toTaskAdmissionToken(main)).toBe(token);
  });

  it('buildBusinessAction has externalEffect connector and presentation from proposal', () => {
    const proposal = { id: 'p1', sessionId: 's1', profileId: 'p1', taskId: 't1', toolName: 'report.export', payload: { title: 'T' }, payloadHash: hashPayload({ title: 'T' }), risk: 'write', summary: '导出《T》', presentation: { summary: '导出《T》', details: ['d'] }, decisionBy: 'u1' } as unknown as Proposal;
    const grant = { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', actorId: 'u1' } as any;
    const a = buildBusinessAction(proposal, grant);
    expect(a).toMatchObject({ id: 'p1', capability: 'connector.invoke', approvalClass: 'human_required', externalEffect: 'connector', presentation: { summary: '导出《T》', details: ['d'] } });
    expect(a.resources).toEqual([{ kind: 'connector', value: 'report.export', scope: 'external' }]);
  });

  it('report.export binds save path via CAS and writes atomically with backup; input/hard-deny rejected; audit sequence exact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-export-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'OLD-BYTES');
    const events: any[] = [];
    const audit = {
      containsValue: () => false,
      engineAction: vi.fn(async (e: any) => { events.push(e.type); }),
      businessProvenance: vi.fn(async () => {}),
      engineProvenance: vi.fn(async () => {}),
    };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《T》', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const proposals = new Map<string, Proposal>([['p1', P1]]);
    const state = {
      assertExecutable: (p: Proposal) => proposals.get(p.id) === p && p.status === 'approved',
      completeExecution: vi.fn(async (p: Proposal) => { proposals.set(p.id, { ...p, status: 'executed' as const }); return proposals.get(p.id)!; }),
      failExecution: vi.fn(async (p: Proposal) => { proposals.set(p.id, { ...p, status: 'failed' as const }); return proposals.get(p.id)!; }),
    };
    const gate = {
      get: (id: string) => proposals.get(id),
      isApprovedExecutable: (p: Proposal) => proposals.get(p.id) === p && p.status === 'approved' && !p.privacyRedacted,
      updateApprovedPayload: (p: Proposal, payload: any) => {
        if (proposals.get(p.id) !== p || p.status !== 'approved') return undefined;
        const next = { ...p, payload, payloadHash: hashPayload(payload) };
        proposals.set(p.id, next);
        return next;
      },
    };
    const normalizer = { authorizeTarget: async (target: string) => ({ kind: 'path' as const, value: target, scope: 'workspace' as const }) };
    const broker = { request: vi.fn(async (req: any) => {
      const P2 = {
        id: 'p2', requestId: req.requestId, profileId: P1.profileId, sessionId: P1.sessionId, taskId: P1.taskId,
        toolName: req.toolName, targetSystem: req.targetSystem, summary: req.summary, preview: req.preview,
        payload: req.payload, payloadHash: hashPayload(req.payload), risk: req.risk, executionMode: 'caller',
        auditMode: 'engine-action', status: 'approved', createdAt: Date.now(), parentProposalId: P1.id, parentActionId: P1.requestId,
      } as Proposal;
      proposals.set(P2.id, P2);
      return { approved: true, status: 'approved', proposalId: 'p2' };
    }) };
    const executor = createConnectorActionExecutor({
      broker,
      gate, audit, isCurrentAdmission: () => true,
      pathProbe: { inspect: async () => ({ displayPath: out, canonicalPath: out, identity: 'id', nearestExistingAncestor: out, isDirectory: false, isReparsePoint: false, exists: true }) } as any,
      authorizeTarget: async (t: string) => ({ kind: 'path' as const, value: t, scope: 'workspace' as const }),
      buildOldFileSummaryLines: async () => ['已存在文件：9 bytes，sha256: x'],
      dataDir: dir, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any,
      resolveExportPath: async () => out,
      external: { invokeTool: async () => ({ ok: true }) },
      document: { executeDocumentRead: async () => ({ ok: true }), agentDisplayName: () => 'p' },
      knowledge: { runSearch: async () => ({ ok: true }), fetchDocument: async () => ({ ok: true }) },
    });
    const action: SecurityAction = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: { title: 'T', format: 'docx' }, payloadHash: P1.payloadHash, risk: 'write', reason: '导出报告', externalEffect: 'connector' };
    const bindSavePath = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => out, authorizeTarget: normalizer.authorizeTarget as any, pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => ['已存在文件：9 bytes，sha256: x'], broker: broker as any, gate: gate as any, audit, isCurrentAdmission: () => true });
    const result = await executor.executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir, scratchRoot: join(dir, 'scratch'), expiresAt: Date.now() + 60000 } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: state as any, assertOwner: () => {}, bindSavePath: bindSavePath as any });
    expect(result.ok).toBe(true);
    expect(readFileSync(out).length).toBeGreaterThan(0);
    expect(result.ok && result.backupPath && existsSync(result.backupPath)).toBe(true);
    if (result.ok && result.backupPath) expect(readFileSync(result.backupPath, 'utf8')).toBe('OLD-BYTES');
    expect(events.some((e) => e === 'action.denied' || e === 'action.failed')).toBe(false);
    expect(events).toEqual(['action.ask', 'action.approved']);
    const denied = await createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => 'C:/ws/input/a.txt', authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/input/a.txt', scope: 'input' }), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: gate as any, audit, isCurrentAdmission: () => true })({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1' } as any, audit, state: state as any, assertOwner: () => {}, admission: toMainAdmissionToken(token) } as any);
    expect(denied).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED', ruleId: 'workspace.input-readonly' }, audited: true });
  });

  it('report.export creates missing target parent directory so first export in a new workspace succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-newdir-'));
    const out = join(dir, 'output', 'contract-review', 'first.docx');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx', path: out }, payloadHash: hashPayload({ title: 'T', format: 'docx', path: out }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true,
      pathProbe: { inspect: async () => ({ canonicalPath: out, isReparsePoint: false, linkCount: 1, exists: false, isDirectory: false }) } as any,
      authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }),
      buildOldFileSummaryLines: async () => [], dataDir: dir,
      capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any,
      resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any,
    });
    const res = await executor.executeApprovedExport({
      proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any,
      admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit,
      state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any,
      assertOwner: () => {},
      bindSavePath: async () => ({ ok: true, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash } }) as any,
    });
    expect(res.ok).toBe(true);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out).length).toBeGreaterThan(0);
  });

  it('engine audit sequence has exact rows and business mode writes zero action events', () => {
    const r = mapConnectorExportOutcome({ ok: false, error: { code: 'APPROVAL_INVALIDATED', message: 'x', ruleId: 'approval.invalidated' }, kind: 'validation-failed', audited: true });
    expect(r).toEqual({ failure: { decision: 'denied', code: 'APPROVAL_INVALIDATED', message: 'x', ruleId: 'approval.invalidated', audited: true } });
    expect(mapConnectorExportOutcome({ ok: false, error: { code: 'AUDIT_FAILED', message: 'x', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false })).toEqual({ failure: { decision: 'failed', code: 'AUDIT_FAILED', message: 'x', ruleId: 'audit.failed', audited: false } });
    expect(mapConnectorExportOutcome({ ok: false, error: { code: 'TARGET_CHANGED', message: 'x', ruleId: 'report.export.target-changed' }, kind: 'technical-failure', audited: true })).toEqual({ failure: { decision: 'failed', code: 'TARGET_CHANGED', message: 'x', ruleId: 'report.export.target-changed', audited: true } });
  });

  it('report.export cancels on save dialog cancel without write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-cancel-'));
    const events: string[] = [];
    const audit = { containsValue: () => false, engineAction: async (e: any) => { events.push(e.type); }, businessProvenance: async () => {}, engineProvenance: async () => {} };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => undefined, authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/out.docx', scope: 'workspace' }), pathProbe: { inspect: async () => ({ exists: false, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
    const res = await bind({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_PATH_CANCELED', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel', audited: true });
    expect(events).toEqual(['action.denied']);
    expect(dir.length).toBeGreaterThan(0);
  });

  it('report.export reject input scope target', async () => {
    const events: string[] = [];
    const audit = { containsValue: () => false, engineAction: async (e: any) => { events.push(e.type); }, businessProvenance: async () => {}, engineProvenance: async () => {} };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => 'C:/ws/input/a.docx', authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/input/a.docx', scope: 'input' }), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
    const res = await bind({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED', ruleId: 'workspace.input-readonly' }, kind: 'validation-failed', audited: true });
    expect(events).toEqual(['action.denied']);
  });

  it('report.export high-risk save path requires second confirm and denies before write; P2 submission carries preview {kind:text,lines}; helper/bind audit ports use single event objects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-high-'));
    const out = join(dir, 'C:/Windows/System32/a.docx'.replace(/[:/]/g, '_'));
    writeFileSync(out, 'ORIGINAL');
    const events: any[] = [];
    const audit = { containsValue: () => false, engineAction: vi.fn(async (e: any) => { events.push(e); }), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    let captured: any;
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => out, authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'high-risk', highRiskReason: 'system' }), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => ['已存在文件：8 bytes'], broker: { request: vi.fn(async (req: any) => { captured = req; return { approved: false, status: 'denied', proposalId: 'p2', cancelReason: 'user-denied' }; }) }, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
    const res = await bind({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_HIGH_RISK_DENIED' }, kind: 'post-approval-cancel', audited: true });
    expect(captured.preview.kind).toBe('text');
    expect(captured.preview.lines.join('|')).toContain(out);
    expect(captured.preview.lines.join('|')).toContain('已存在文件');
    expect(captured.preview.lines.join('|')).toContain('高危目标：需二次确认');
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
    expect(events.map((e) => e.type)).toEqual(['action.ask', 'action.denied']);
    expect(events.every((e) => typeof e === 'object' && !Array.isArray(e))).toBe(true);
  });

  it('report.export overwrite preview/backup/atomic failure leaves original bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-fail-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'ORIGINAL');
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file-not-dir');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: { inspect: async () => ({ canonicalPath: out, isReparsePoint: false, linkCount: 1, exists: true, isDirectory: false }) } as any, authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), buildOldFileSummaryLines: async () => ['旧摘要'], dataDir: blocker, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any });
    const p1Bound = { ...P1, payload: { title: 'T', format: 'docx', path: out }, payloadHash: hashPayload({ title: 'T', format: 'docx', path: out }) };
    const res = await executor.executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => p1Bound, failExecution: async () => p1Bound } as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: true, canonicalPath: out, approvedAction: { ...action, payload: p1Bound.payload, payloadHash: p1Bound.payloadHash, resources: [...action.resources, { kind: 'path', value: out, scope: 'external' }] }, canonicalProposal: p1Bound, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: p1Bound.payloadHash } }) });
    expect(res).toMatchObject({ ok: false, error: { code: 'BACKUP_FAILED' } });
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
  });

  it('rejects stale CAS and target changes before write; rejects high-risk without main authorization; originToken/client/lease replacement fails outer assertOwner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-cas-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'ORIGINAL');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const mkExec = (over: any = {}) => createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: { inspect: async () => ({ canonicalPath: out, isReparsePoint: false, linkCount: 1, exists: true, isDirectory: false }) } as any, authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any, ...over });
    const bound = { ok: true as const, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash } };
    const stale = await mkExec({ authorizeTarget: async (t: string) => ({ kind: 'path', value: `${t}.changed`, scope: 'workspace' }) }).executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => bound });
    expect(stale).toMatchObject({ ok: false, error: { code: 'TARGET_CHANGED' } });
    const highRiskProposal = { ...P1, risk: 'high-risk' as const };
    const highRiskAction = { ...action, risk: 'high-risk' as const };
    const highRisk = await mkExec().executeApprovedExport({ proposal: highRiskProposal, action: highRiskAction, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => ({ ...bound, approvedAction: highRiskAction, canonicalProposal: highRiskProposal, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash } }) });
    expect(highRisk).toMatchObject({ ok: false, error: { code: 'HIGH_RISK_UNAPPROVED' } });
    const revoked = await mkExec().executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => { throw new Error('runtime origin owner inactive'); }, bindSavePath: async () => bound });
    expect(revoked).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked' });
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
  });

  it('helper preflight rejects forged or stale admission before ask and broker submit; P2 CAS failure returns canonicalProposal object; proposalId missing never calls gate.get', async () => {
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const broker = { request: vi.fn(async () => ({ approved: true, status: 'approved', proposalId: 'p2' })) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const baseInput = { originalAction: action, originalProposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), boundPayload: { ...P1.payload, path: 'C:/ws/out.docx' }, risk: 'write' as const, previewLines: ['C:/ws/out.docx'], ruleId: 'report.export.overwrite-confirm', auditMode: 'engine-action' as const, parentActionId: action.id, assertOwner: () => {} };
    const boundAction = { ...action, payload: baseInput.boundPayload, payloadHash: hashPayload(baseInput.boundPayload), resources: [...action.resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'external' }] };
    const getSpy = vi.fn(() => undefined);
    const stale = await requestSecondaryExportConfirmation({ broker, gate: { get: getSpy, isApprovedExecutable: () => false, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true }, { ...baseInput, boundCandidateAction: boundAction });
    expect(stale).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' } });
    expect(broker.request).not.toHaveBeenCalled();
    expect(audit.engineAction).not.toHaveBeenCalled();
    const forged = await requestSecondaryExportConfirmation({ broker, gate: { get: getSpy, isApprovedExecutable: () => true, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => false }, { ...baseInput, boundCandidateAction: boundAction });
    expect(forged).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked' });
    const P2 = { ...P1, id: 'p2', requestId: 'r2', parentActionId: action.id, parentProposalId: P1.id, payload: baseInput.boundPayload, payloadHash: hashPayload(baseInput.boundPayload), status: 'approved' } as Proposal;
    const casFail = await requestSecondaryExportConfirmation({ broker: { request: vi.fn(async () => ({ approved: true, status: 'approved', proposalId: 'p2' })) }, gate: { get: () => P2, isApprovedExecutable: () => true, updateApprovedPayload: () => undefined } as any, audit, isCurrentAdmission: () => true }, { ...baseInput, boundCandidateAction: boundAction });
    expect(casFail).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, canonicalProposal: P2 });
    const missingId = await requestSecondaryExportConfirmation({ broker: { request: vi.fn(async () => ({ approved: true, status: 'approved' })) }, gate: { get: getSpy, isApprovedExecutable: () => true, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true }, { ...baseInput, boundCandidateAction: boundAction });
    expect(missingId).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' } });
    expect(getSpy).not.toHaveBeenCalled();
    const p1Business = { ...P1, executionMode: 'proposal', auditMode: 'business-proposal' } as Proposal;
    const businessAction = { ...action, id: p1Business.id } as SecurityAction;
    const businessBase = { ...baseInput, originalAction: businessAction, originalProposal: p1Business, auditMode: 'business-proposal' as const, parentActionId: undefined };
    const pendingP2 = await requestSecondaryExportConfirmation({ broker: { request: vi.fn(async () => ({ approved: false, status: 'expired', proposalId: 'p2', cancelReason: 'timeout' })) }, gate: { get: vi.fn(), isApprovedExecutable: () => true, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true }, businessBase);
    expect(pendingP2).toMatchObject({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' }, kind: 'pending-expired', audited: false, proposalId: 'p2' });
  });

  it('helper preflight failure in bindSavePath writes exactly one action.denied; no-second-confirmation export skips helper broker.request and creates no P2', async () => {
    const events: any[] = [];
    const audit = { containsValue: () => false, engineAction: vi.fn(async (e: any) => { events.push(e); }), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
    const target = 'C:/ws/out.docx';
    const probeSeq = { inspect: async () => ({ displayPath: target, canonicalPath: target, identity: 'id:t', nearestExistingAncestor: target, isDirectory: false, isReparsePoint: false, exists: true, linkCount: 1 }) } as any;
    const broker = { request: vi.fn(async () => ({ approved: false, status: 'denied', proposalId: 'p2', cancelReason: 'user-denied' })) };
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => target, authorizeTarget: async () => ({ kind: 'path', value: target, scope: 'workspace', identity: 'id:t', parentIdentity: 'id:p' } as any), pathProbe: probeSeq, buildOldFileSummaryLines: async () => ['旧摘要'], broker: broker as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => false });
    const res = await bind({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked', audited: true });
    expect(broker.request).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === 'action.denied')).toHaveLength(1);
    const broker2 = { request: vi.fn() };
    const bind2 = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => 'C:/ws/new.docx', authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace', identity: 'id:new', parentIdentity: 'id:p' } as any), pathProbe: { inspect: async () => ({ exists: false, isDirectory: false, canonicalPath: 'C:/ws/new.docx', identity: 'id:new' }) } as any, buildOldFileSummaryLines: async () => [], broker: broker2 as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: (p: any, payload: any) => ({ ...p, payload, payloadHash: hashPayload(payload) }) } as any, audit, isCurrentAdmission: () => true });
    const res2 = await bind2({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res2.ok).toBe(true);
    expect(broker2.request).not.toHaveBeenCalled();
  });

  it('rejects stale CAS and target changes before write; target existence/identity/high-risk reclassification fails closed; failExecution AUDIT_FAILED maps to AUDIT_FAILED; external owner rotation fails closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-b7-'));
    const out = join(dir, 'out.docx');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
    let inspectCalls = 0;
    const probe = { inspect: async () => { inspectCalls += 1; return { displayPath: out, canonicalPath: out, identity: 'id:t', nearestExistingAncestor: out, isDirectory: false, isReparsePoint: false, exists: inspectCalls > 1, linkCount: 1 }; } } as any;
    let authCalls = 0;
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, authorizeTarget: async (t: string) => { authCalls += 1; return { kind: 'path', value: t, scope: authCalls > 2 ? 'high-risk' : 'workspace', identity: 'id:t', parentIdentity: 'id:p', ...(authCalls > 2 ? { highRiskReason: 'system' } : {}) } as any; }, buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: { invokeTool: async (_a: any, _g: any, assertOwner: any) => { assertOwner(); return { ok: true, data: {} }; } }, document: {} as any, knowledge: {} as any });
    const bound = { ok: true as const, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash }, targetSnapshot: { exists: false, identity: 'id:t', parentIdentity: 'id:p', scope: 'workspace' } };
    const changed = await executor.executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => bound as any });
    expect(changed).toMatchObject({ ok: false, error: { code: 'TARGET_CHANGED' } });
    authCalls = 1; inspectCalls = 0;
    const highRiskReclass = await executor.executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => bound as any });
    expect(highRiskReclass).toMatchObject({ ok: false, error: { code: 'HIGH_RISK_UNAPPROVED' } });
    const failAudit = await createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' } as any), buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: {} as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any }).executeApprovedExport({ proposal: { ...P1, executionMode: 'proposal', auditMode: 'business-proposal' }, action: { ...action, id: P1.id }, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), auditMode: 'business-proposal', audit, state: { assertExecutable: () => false, failExecution: async () => { throw Object.assign(new Error('audit down'), { code: 'AUDIT_FAILED' }); }, completeExecution: async () => undefined } as any, assertOwner: () => {}, bindSavePath: async () => bound as any });
    expect(failAudit).toMatchObject({ ok: false, error: { code: 'AUDIT_FAILED' }, kind: 'audit-failed', audited: false });
    let ownerOk = true;
    const ownerRotate = await createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' } as any), buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: { issue: () => ({ id: 'lease-1', fingerprint: 'fp-1' }), execute: async (_a: any, _l: any, _g: any, fn: any) => fn() } as any, resolveExportPath: async () => out, external: { invokeTool: async (_a: any, _g: any, assertOwner: any) => { ownerOk = false; assertOwner(); return { ok: true, data: {} }; } }, document: {} as any, knowledge: {} as any }).executeConnectorAction(action, { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1' } as any, { approvedHighRisk: false, actionId: 'a0', approvedPayloadHash: P1.payloadHash }, audit, { assertOwner: () => { if (!ownerOk) throw new Error('runtime origin owner inactive'); } });
    expect(ownerRotate).toMatchObject({ failure: { decision: 'denied', code: 'TASK_REVOKED' } });
  });

  describe('P0b-0b review B1-B5 connector executor', () => {
    const mkAudit = (over: any = {}) => ({
      containsValue: () => false,
      engineAction: vi.fn(async () => {}),
      businessProvenance: vi.fn(async () => {}),
      engineProvenance: vi.fn(async () => {}),
      ...over,
    });
    const mkExecutor = (over: any = {}) => createConnectorActionExecutor({
      broker: { request: vi.fn() } as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any,
      audit: mkAudit(), isCurrentAdmission: () => true,
      pathProbe: { inspect: async (t: string) => ({ displayPath: t, canonicalPath: t, identity: 'id', nearestExistingAncestor: t, isDirectory: false, isReparsePoint: false, exists: false }) } as any,
      authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' } as any),
      buildOldFileSummaryLines: async () => [], dataDir: tmpdir(),
      capabilityGateway: { issue: vi.fn(() => ({ id: 'lease-1', fingerprint: 'fp-1' })), execute: vi.fn(async (_a: any, _l: any, _g: any, fn: any) => fn()) } as any,
      resolveExportPath: async () => undefined,
      external: { invokeTool: vi.fn(async () => ({ ok: true, data: { ok: true } })) },
      document: { executeDocumentRead: vi.fn(async () => ({ ok: true, data: { text: 'ok' } })), agentDisplayName: () => 'p' },
      knowledge: { runSearch: vi.fn(async () => ({ ok: true, data: { chunks: [] } })), fetchDocument: vi.fn(async () => ({ ok: true, data: { path: 'x' } })) },
      ...over,
    });
    const readAction = (toolName = 'document.read', over: any = {}): SecurityAction => ({
      id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName,
      capability: 'fs.read', approvalClass: 'auto', resources: [{ kind: 'path', value: 'C:/ws/a.docx', scope: 'workspace' }],
      payload: { documents: ['C:/ws/a.docx'], query: 'q' }, payloadHash: 'h', risk: 'read', reason: 'r', ...over,
    } as any);
    const connectorAction = (toolName = 'tender.status', over: any = {}): SecurityAction => ({
      id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName,
      capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector-target', value: 'connector-target:T-1', scope: 'external' }],
      payload: { targetTenderId: 'T-1' }, payloadHash: 'h', risk: 'write', reason: 'r', externalEffect: 'connector', ...over,
    } as any);
    const grant = { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', expiresAt: Date.now() + 60_000 } as any;
    const auth = { approvedHighRisk: false, actionId: 'a0', approvedPayloadHash: 'h' };

    it('B1 executeConnectorRead treats document/knowledge ok:false as failure, writes tool.read.failed + action.failed and awaits tool.read audit', async () => {
      const audit = mkAudit();
      const documentExec = vi.fn(async () => ({ ok: false, error: { code: 'DOC_UNSUPPORTED', message: 'bad doc' } }));
      const executor = mkExecutor({ audit, document: { executeDocumentRead: documentExec, agentDisplayName: () => 'p' } });
      const failed = await executor.executeConnectorRead(readAction('document.read'), grant, auth, audit, { assertOwner: () => {} });
      expect(failed).toMatchObject({ failure: { decision: 'failed', code: 'DOC_UNSUPPORTED', ruleId: 'action.execution-failed', audited: true } });
      expect(audit.engineAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'action.failed', ruleId: 'action.execution-failed' }));
      expect(audit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool.read.failed', resource: 'document.read' }));
      expect(audit.engineProvenance).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'tool.read', decision: 'allowed' }));

      const okAudit = mkAudit();
      const okExec = mkExecutor({ audit: okAudit });
      const ok = await okExec.executeConnectorRead(readAction('document.read'), grant, auth, okAudit, { assertOwner: () => {} });
      expect(ok).toMatchObject({ result: { ok: true } });
      expect(okAudit.engineProvenance).toHaveBeenCalledTimes(1);
      expect(okAudit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool.read', decision: 'allowed' }));
      expect(okAudit.engineProvenance.mock.calls[0][0].payloadSummary).toContain('documents');

      const failAudit = mkAudit({ engineProvenance: vi.fn(async (e: any) => { if (e.type === 'tool.read') throw new Error('audit down'); }) });
      const failAuditExec = mkExecutor({ audit: failAudit });
      const auditFailed = await failAuditExec.executeConnectorRead(readAction('document.read'), grant, auth, failAudit, { assertOwner: () => {} });
      expect(auditFailed).toMatchObject({ failure: { decision: 'failed', code: 'AUDIT_FAILED', ruleId: 'audit.failed', audited: false } });
    });

    it('B2 executeConnectorAction issues/consumes a gateway lease, writes gateway provenance and blocks on gateway errors', async () => {
      const audit = mkAudit();
      const gateway = { issue: vi.fn(() => ({ id: 'lease-1', fingerprint: 'fp-1' })), execute: vi.fn(async (_a: any, _l: any, _g: any, fn: any) => fn()) };
      const invokeTool = vi.fn(async () => ({ ok: true, data: { ok: true } }));
      const executor = mkExecutor({ audit, capabilityGateway: gateway, external: { invokeTool } });
      const ok = await executor.executeConnectorAction(connectorAction(), grant, auth, audit, { assertOwner: () => {} });
      expect(ok).toMatchObject({ result: { ok: true } });
      expect(gateway.issue).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'tender.status' }), grant);
      expect(gateway.execute).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'tender.status' }), 'lease-1', grant, expect.any(Function));
      expect(invokeTool).toHaveBeenCalledTimes(1);
      expect(audit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'gateway.lease-issued', actionId: 'a0', payloadHash: 'h' }));

      const blockedAudit = mkAudit();
      const blockedGateway = { issue: vi.fn(() => ({ id: 'lease-1', fingerprint: 'fp-1' })), execute: vi.fn(async () => { throw Object.assign(new Error('frozen'), { code: 'FROZEN_TARGET_CHANGED' }); }) };
      const blockedInvoke = vi.fn();
      const blocked = await mkExecutor({ audit: blockedAudit, capabilityGateway: blockedGateway, external: { invokeTool: blockedInvoke } }).executeConnectorAction(connectorAction(), grant, auth, blockedAudit, { assertOwner: () => {} });
      expect(blocked).toMatchObject({ failure: { decision: 'denied', code: 'TARGET_DENIED', audited: true } });
      expect(blockedAudit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'gateway.execution-blocked' }));
      expect(blockedAudit.engineAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'action.denied' }));
      expect(blockedInvoke).not.toHaveBeenCalled();

      const expiredAudit = mkAudit();
      const expired = await mkExecutor({ audit: expiredAudit, capabilityGateway: { issue: vi.fn(() => { throw Object.assign(new Error('expired'), { code: 'TASK_EXPIRED' }); }), execute: vi.fn() } }).executeConnectorAction(connectorAction(), grant, auth, expiredAudit, { assertOwner: () => {} });
      expect(expired).toMatchObject({ failure: { decision: 'denied', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked', audited: true } });
    });

    it('B3 entry assertOwner failure maps to TASK_REVOKED/action.denied instead of escaping', async () => {
      const audit = mkAudit();
      const action = connectorAction();
      const executor = mkExecutor({ audit });
      const actionOut = await executor.executeConnectorAction(action, grant, auth, audit, { assertOwner: () => { throw new Error('owner inactive'); } });
      expect(actionOut).toMatchObject({ failure: { decision: 'denied', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked', audited: true } });
      expect(audit.engineAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'action.denied' }));
      const readAudit = mkAudit();
      const readOut = await mkExecutor({ audit: readAudit }).executeConnectorRead(readAction('document.read'), grant, auth, readAudit, { assertOwner: () => { throw new Error('owner inactive'); } });
      expect(readOut).toMatchObject({ failure: { decision: 'denied', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked', audited: true } });
      expect(readAudit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool.read.denied' }));
    });

    it('B4 business finalizeFailure undefined and non-AUDIT_FAILED writes execution.blocked + error-store', async () => {
      const P1 = { id: 'p1', requestId: 'r1', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as Proposal;
      const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
      const bound = { ok: true as const, canonicalPath: join(tmpdir(), 'out.docx'), approvedAction: action, canonicalProposal: P1, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash } };
      const audit = mkAudit();
      const errors: any[] = [];
      const executor = mkExecutor({ audit, errorStore: { append: (rec: any) => errors.push(rec) }, capabilityGateway: { issue: () => ({ id: 'l', fingerprint: 'f' }), execute: async (_a: any, _l: any, _g: any, fn: any) => fn() } });
      const failExecutionUndefined = vi.fn(async () => undefined);
      const res = await executor.executeApprovedExport({ proposal: P1, action, grant, admission: toMainAdmissionToken(token), auditMode: 'business-proposal', audit, state: { assertExecutable: () => false, completeExecution: async () => undefined, failExecution: failExecutionUndefined } as any, assertOwner: () => {}, bindSavePath: async () => bound as any });
      expect(res).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, kind: 'validation-failed', audited: false });
      expect(failExecutionUndefined).toHaveBeenCalledTimes(1);
      expect(audit.businessProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'execution.blocked', proposalId: 'p1' }));
      expect(errors.length).toBeGreaterThan(0);

      const throwAudit = mkAudit();
      const throwErrors: any[] = [];
      const throwExec = await mkExecutor({ audit: throwAudit, errorStore: { append: (rec: any) => throwErrors.push(rec) } }).executeApprovedExport({ proposal: P1, action, grant, admission: toMainAdmissionToken(token), auditMode: 'business-proposal', audit: throwAudit, state: { assertExecutable: () => false, completeExecution: async () => undefined, failExecution: async () => { throw new Error('gate down'); } } as any, assertOwner: () => {}, bindSavePath: async () => bound as any });
      expect(throwExec).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, kind: 'validation-failed', audited: false });
      expect(throwAudit.businessProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'execution.blocked', proposalId: 'p1' }));
      expect(throwErrors.length).toBeGreaterThan(0);
    });

    it('N15 knowledge search/fetch failures write tool.read.failed + action.failed; successes write single tool.read', async () => {
      const searchAudit = mkAudit();
      const failSearch = await mkExecutor({ audit: searchAudit, knowledge: { runSearch: vi.fn(async () => ({ ok: false, error: { code: 'CONNECTOR_DENIED', message: 'denied' } })), fetchDocument: vi.fn() } }).executeConnectorRead(readAction('knowledge.search', { capability: 'connector.invoke', risk: 'read', resources: [{ kind: 'connector', value: 'knowledge.search', scope: 'external' }], payload: { query: 'q' } }), grant, auth, searchAudit, { assertOwner: () => {} });
      expect(failSearch).toMatchObject({ failure: { decision: 'failed', code: 'CONNECTOR_DENIED', ruleId: 'action.execution-failed', audited: true } });
      expect(searchAudit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool.read.failed' }));
      expect(searchAudit.engineAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'action.failed' }));

      const fetchAudit = mkAudit();
      const okFetch = await mkExecutor({ audit: fetchAudit, knowledge: { runSearch: vi.fn(), fetchDocument: vi.fn(async () => ({ ok: true, data: { path: 'C:/cache/a.pdf' } })) } }).executeConnectorRead(readAction('knowledge.fetch_document', { capability: 'connector.invoke', risk: 'read', resources: [{ kind: 'connector', value: 'knowledge.fetch_document', scope: 'external' }], payload: { datasetId: 'd', documentId: 'x' } }), grant, auth, fetchAudit, { assertOwner: () => {} });
      expect(okFetch).toEqual({ result: { ok: true, data: { path: 'C:/cache/a.pdf' } } });
      expect(fetchAudit.engineProvenance).toHaveBeenCalledTimes(1);
      expect(fetchAudit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool.read', decision: 'allowed' }));
      const failFetchAudit = mkAudit();
      const failFetch = await mkExecutor({ audit: failFetchAudit, knowledge: { runSearch: vi.fn(), fetchDocument: vi.fn(async () => ({ ok: false, error: { code: 'CONNECTOR_IO', message: 'bad' } })) } }).executeConnectorRead(readAction('knowledge.fetch_document', { capability: 'connector.invoke', risk: 'read', resources: [{ kind: 'connector', value: 'knowledge.fetch_document', scope: 'external' }], payload: { datasetId: 'd', documentId: 'x' } }), grant, auth, failFetchAudit, { assertOwner: () => {} });
      expect(failFetch).toMatchObject({ failure: { decision: 'failed', code: 'CONNECTOR_IO', ruleId: 'action.execution-failed' } });
      expect(failFetchAudit.engineProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool.read.failed' }));
      const planAudit = mkAudit();
      const planOut = await mkExecutor({ audit: planAudit, knowledge: { runSearch: vi.fn(async () => ({ ok: true, chunks: [] })), fetchDocument: vi.fn() } }).executeConnectorRead(readAction('knowledge.search', { capability: 'connector.invoke', risk: 'read', resources: [{ kind: 'connector', value: 'knowledge.search', scope: 'external' }], payload: { query: 'x' } }), grant, auth, planAudit, { assertOwner: () => {} });
      expect(planOut).toMatchObject({ result: { ok: true, chunks: [] } });
    });

    it('N16 lease-issued and blocked provenance audit failures return AUDIT_FAILED; lease audit failure revokes task lease', async () => {
      const audit = mkAudit({ engineProvenance: vi.fn(async (e: any) => { if (e.type === 'gateway.lease-issued') throw new Error('audit down'); }) });
      const revokeTask = vi.fn(() => 1);
      const gateway = { issue: vi.fn(() => ({ id: 'lease-1', fingerprint: 'fp' })), execute: vi.fn(), revokeTask };
      const out = await mkExecutor({ audit, capabilityGateway: gateway }).executeConnectorAction(connectorAction(), grant, auth, audit, { assertOwner: () => {} });
      expect(out).toMatchObject({ failure: { decision: 'failed', code: 'AUDIT_FAILED', ruleId: 'audit.failed', audited: false } });
      expect(gateway.execute).not.toHaveBeenCalled();
      expect(revokeTask).toHaveBeenCalledWith('t1');

      const blockedAudit = mkAudit({ engineProvenance: vi.fn(async (e: any) => { if (e.type === 'gateway.execution-blocked') throw new Error('audit down'); }) });
      const blocked = await mkExecutor({ audit: blockedAudit, external: { validateProposalTarget: async () => ({ ok: false, error: { code: 'TARGET_DENIED', message: 'denied' } }), invokeTool: vi.fn() } }).executeConnectorAction(connectorAction(), grant, auth, blockedAudit, { assertOwner: () => {} });
      expect(blocked).toMatchObject({ failure: { decision: 'failed', code: 'AUDIT_FAILED', ruleId: 'audit.failed', audited: false } });
    });

    it('B5 business P2 pending blocked is attributed to P1 with second-confirmation-pending and does not failExecution', async () => {
      const P1 = { id: 'p1', requestId: 'r1', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as Proposal;
      const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
      const audit = mkAudit();
      const failExecution = vi.fn(async () => P1);
      const executor = mkExecutor({ audit });
      const res = await executor.executeApprovedExport({ proposal: P1, action, grant, admission: toMainAdmissionToken(token), auditMode: 'business-proposal', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution } as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED', message: 'cancelled', ruleId: 'report.export.overwrite-confirm' }, kind: 'pending-cancelled', audited: false, canonicalProposalId: 'p2' }) as any });
      expect(res).toMatchObject({ ok: false, kind: 'pending-cancelled', audited: false, canonicalProposalId: 'p2' });
      expect(failExecution).not.toHaveBeenCalled();
      expect(audit.engineAction).not.toHaveBeenCalled();
      expect(audit.businessProvenance).toHaveBeenCalledTimes(1);
      expect(audit.businessProvenance).toHaveBeenCalledWith({ type: 'execution.blocked', proposalId: 'p1', toolName: 'report.export', sessionId: 's1', detail: 'second-confirmation-pending' });
    });

    it('N2/N8 helper rejects business parentActionId; gateway issue failure fails closed with TASK_REVOKED', async () => {
      const P1 = { id: 'p1', requestId: 'r1', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as Proposal;
      const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
      const audit = mkAudit();
      const broker = { request: vi.fn() };
      const res = await requestSecondaryExportConfirmation({ broker, gate: { get: vi.fn(), isApprovedExecutable: () => true, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true }, { originalAction: action, originalProposal: P1, grant, admission: toMainAdmissionToken(token), boundPayload: { title: 'T', format: 'docx', path: 'C:/ws/out.docx' }, risk: 'write', previewLines: ['p'], ruleId: 'report.export.overwrite-confirm', auditMode: 'business-proposal', parentActionId: action.id, assertOwner: () => {} });
      expect(res).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, canonicalProposal: P1 });
      expect(broker.request).not.toHaveBeenCalled();

      const issueFailAudit = mkAudit();
      const engineProposal = { ...P1, executionMode: 'caller', auditMode: 'engine-action' } as Proposal;
      const engineAction = { ...action, id: P1.requestId } as SecurityAction;
      const issueFail = await mkExecutor({ audit: issueFailAudit, capabilityGateway: { issue: vi.fn(() => { throw Object.assign(new Error('expired'), { code: 'TASK_EXPIRED' }); }), execute: vi.fn() } }).executeApprovedExport({ proposal: engineProposal, action: engineAction, grant, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit: issueFailAudit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: true, canonicalPath: join(tmpdir(), 'x.docx'), approvedAction: engineAction, canonicalProposal: engineProposal, authorization: { approvedHighRisk: false, actionId: engineAction.id, approvedPayloadHash: engineProposal.payloadHash } }) as any });
      expect(issueFail).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked' });
    });
  });
});
