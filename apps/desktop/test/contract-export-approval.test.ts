import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalGate, AuditStore, ConnectorExecutor } from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import { reportConnector, renderReportOutput } from '@sparkii/connectors';
import type { ConnectorExecutionStatePort } from '@sparkii/approval';
import { ContractExportService, verifyContractExportWorkspaceTarget, type ContractExportProposeResult, type ContractExportSessionLike, type ExportDecision, type ExportProposeInput } from '../electron/main/contract-review/export-service.js';
import { buildBusinessAction, toMainAdmissionToken } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import type { ContractExportRequest } from '../shared/contract-review/types-config.js';
import { zipText } from './zip-entry.js';
import {
  fileExists,
  keyOf,
  makeDecisionsFile,
  makeDecision,
  findQuoteAnchor,
  makeFence,
  makePlainStructure,
  makeProbe,
  makeResult,
  makeReviewItem,
  readJson,
  reviewDirOf,
  TEST_REVIEW_ID,
  TEST_SESSION_ID,
  TEST_USER_KEY,
  writeReviewFiles,
  visibleText,
} from './contract-export-helpers.js';

const dirs: string[] = [];
const audits: AuditStore[] = [];

afterEach(async () => {
  for (const audit of audits.splice(0)) {
    try { audit.close(); } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const STRUCTURE_TEXT = '第一条 付款与赔偿\n甲方应于验收后 60 日内付款。\n乙方承担全部赔偿责任。';

function exportStructure() {
  return makePlainStructure(STRUCTURE_TEXT);
}

function exportResult() {
  const structure = exportStructure();
  const item1 = makeReviewItem({
    reviewPointId: 'rule:pay-001#cp1',
    ruleId: 'pay-001',
    quote: '验收后 60 日内付款',
    anchor: findQuoteAnchor(structure, '验收后 60 日内付款'),
    rationale: '账期过长，超过公司管理办法 30 日上限',
    proposedText: '验收后 30 日内付款',
    evidence: [{ kind: 'rule', ruleId: 'pay-001', title: '付款账期上限' }],
  });
  const item2 = makeReviewItem({
    reviewPointId: 'rule:breach-004#cp1',
    ruleId: 'breach-004',
    category: 'breach',
    severity: 'medium',
    negotiationTier: 'legal_confirm',
    quote: '乙方承担全部赔偿责任',
    anchor: findQuoteAnchor(structure, '乙方承担全部赔偿责任'),
    rationale: '赔偿责任无上限，需法务确认',
    proposedText: '乙方赔偿以合同总价为上限',
    legalBasisStatus: 'not_found',
    legalBasisRefs: [],
    legalConfirmDefault: true,
    needsConfirm: false,
    evidence: [{ kind: 'rule', ruleId: 'breach-004', title: '赔偿责任上限' }],
  });
  const items = [item1, item2];
  const result = makeResult({ items });
  const decisions = makeDecisionsFile({
    [item1.reviewPointId]: makeDecision({
      reviewPointId: item1.reviewPointId,
      status: 'accepted',
      chosenTier: 'must_hold',
      finalText: '验收后 30 日内付款',
      edited: false,
      needsLegal: false,
    }),
    [item2.reviewPointId]: makeDecision({
      reviewPointId: item2.reviewPointId,
      status: 'pending',
      chosenTier: 'legal_confirm',
      finalText: '乙方赔偿以合同总价为上限',
      edited: false,
      needsLegal: true,
    }),
  });
  return { result, decisions, items };
}

interface HarnessOptions {
  dataDir: string;
  modes?: Array<'approve' | 'deny' | 'expire'>;
  failWrite?: boolean;
  events?: string[];
  onSubmitted?: (input: ExportProposeInput, proposalId: string, attempt: number) => Promise<void> | void;
  beforeExecute?: (input: ExportProposeInput, proposalId: string) => Promise<{ ok: true } | { ok: false; message: string }> | { ok: true } | { ok: false; message: string };
}

function makeApprovalHarness(opts: HarnessOptions, sessionId: string, profileId: string) {
  const audit = new AuditStore(join(opts.dataDir, 'audit.db'));
  audits.push(audit);
  const gate = new ApprovalGate({
    audit,
    policy: { requireApproval: ['report.export'], timeoutMs: 0, highRiskDoubleConfirm: true },
    rbac: new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]),
  });
  const executor = new ConnectorExecutor(audit);
  executor.register('report.export', async (args) => {
    if (opts.failWrite) return { ok: false, error: { code: 'CONNECTOR_IO', message: '模拟写失败' } };
    const target = String((args as any).path ?? '');
    await mkdir(dirname(target), { recursive: true });
    const bytes = await renderReportOutput((args ?? {}) as Record<string, unknown>);
    await writeFile(target, bytes);
    return { ok: true, data: { path: target } };
  });
  const proposals: Array<{ id: string; request: ExportProposeInput['request'] }> = [];
  let calls = 0;
  const modes = opts.modes ?? ['approve'];
  const events = opts.events ?? [];
  const statePort: ConnectorExecutionStatePort = {
    assertExecutable: (p) => gate.isApprovedExecutable(p),
    completeExecution: (p) => gate.completeApprovedExecution(p),
    failExecution: (p, r) => gate.failApprovedExecution(p, r),
  };
  const exportAudit = createConnectorExportAudit({ audit, actor: () => 'admin', containsValue: (v) => audit.containsValue(v) });
  const makeGrant = (input: ExportProposeInput) => ({
    taskId: 'task-1', sessionId, agentId: 'contract-review', profileId, actorId: 'admin',
    workspaceRoot: input.workspaceRoot, scratchRoot: join(opts.dataDir, 'scratch'), inputRoots: [],
    networkDomains: [], externalCapabilities: [], planMode: 'execute', permissionMode: 'ask',
    unattended: false, createdAt: 1, expiresAt: 9_999_999_999_999, workspaceIdentity: 'ws',
  }) as any;
  const emptyContext = (input: ExportProposeInput, decision: ContractExportProposeResult['decision'], proposal?: any) => ({
    decision, proposal, action: undefined, grant: makeGrant(input), state: statePort, assertOwner: () => {},
    admission: toMainAdmissionToken({ sessionId, generation: 1 }), release: vi.fn(async () => {}),
  });
  const connectorExecutor = {
    async executeApprovedExport(req: any) {
      events.push('executor.execute');
      const payload = req.proposal.payload as Record<string, unknown>;
      const targetPath = String(payload.path ?? '');
      const executed = await executor.execute(req.proposal, { actor: 'admin' });
      const ok = executed.status === 'executed' && executed.execution?.ok === true;
      return ok
        ? { ok: true as const, path: targetPath, canonicalProposalId: req.proposal.id }
        : { ok: false as const, error: { code: 'IO_FAILED' as const, message: '导出文件写入失败，请检查工作区是否可写后重试', ruleId: 'action.execution-failed' }, kind: 'technical-failure' as const, audited: false, canonicalProposalId: req.proposal.id };
    },
  };
  const propose = async (input: ExportProposeInput): Promise<ContractExportProposeResult> => {
    calls += 1;
    const attempt = calls;
    const mode = modes[Math.min(attempt - 1, modes.length - 1)]!;
    events.push('gate.submit');
    const submission = { ...input.request, auditMode: 'business-proposal' as const, executionMode: 'proposal' as const, memoryEligible: null };
    const proposal = await gate.submit(submission as any, { profileId: input.profileId, sessionId: input.sessionId, actor: 'agent', taskId: 'task-1' } as any);
    proposals.push({ id: proposal.id, request: input.request });
    await opts.onSubmitted?.(input, proposal.id, attempt);
    if (mode === 'deny') {
      events.push('gate.decide');
      const denied = await gate.decide(proposal.id, { userId: 'admin', roles: ['admin'] }, false, 'denied in test');
      return emptyContext(input, { approved: false, status: 'denied', proposalId: proposal.id }, denied);
    }
    if (mode === 'expire') {
      events.push('gate.expire');
      const expired = await gate.expire(proposal.id);
      return emptyContext(input, { approved: false, status: expired?.status === 'expired' ? 'expired' : 'denied', proposalId: proposal.id }, expired ?? proposal);
    }
    events.push('gate.decide');
    const approved = await gate.decide(proposal.id, { userId: 'admin', roles: ['admin'] }, true, 'ok');
    const grant = makeGrant(input);
    if (opts.beforeExecute) {
      const checked = await opts.beforeExecute(input, proposal.id);
      if (!checked.ok) return emptyContext(input, { approved: false, status: 'failed', proposalId: proposal.id }, approved);
    }
    return {
      decision: { approved: true, status: 'approved', proposalId: proposal.id },
      proposal: approved, action: buildBusinessAction(approved, grant), grant, state: statePort, assertOwner: () => {},
      admission: toMainAdmissionToken({ sessionId, generation: 1 }), release: vi.fn(async () => {}),
    };
  };
  return { audit, gate, executor, connectorExecutor, exportAudit, propose, proposals, get calls() { return calls; } };
}

interface SetupOptions {
  userNameKey?: string;
  modes?: HarnessOptions['modes'];
  failWrite?: boolean;
  onSubmitted?: HarnessOptions['onSubmitted'];
  beforeExecute?: HarnessOptions['beforeExecute'];
  reparseDirs?: string[];
  result?: ReturnType<typeof makeResult>;
  decisions?: ReturnType<typeof makeDecisionsFile>;
  meta?: Record<string, unknown>;
  reviewId?: string;
  sessionId?: string;
}

async function setup(opts: SetupOptions = {}) {
  const base = await mkdtemp(join(process.env.TEMP ?? process.env.TMP ?? '/tmp', 'contract-export-approval-'));
  dirs.push(base);
  const dataDir = join(base, 'data');
  const workspace = join(base, 'workspace');
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const reviewId = opts.reviewId ?? TEST_REVIEW_ID;
  const sessionId = opts.sessionId ?? TEST_SESSION_ID;
  const userKey = opts.userNameKey ?? TEST_USER_KEY;
  const { result, decisions } = exportResult();
  await writeReviewFiles({
    dataDir,
    userKey,
    reviewId,
    sessionId,
    result: opts.result ?? { ...result, reviewId, sessionId },
    decisions: opts.decisions ?? decisions,
    meta: opts.meta,
  });
  const events: string[] = [];
  const rawFence = makeFence(makeProbe(new Set((opts.reparseDirs ?? []).map(keyOf))));
  const fence = {
    admit: async (root: string, profileId?: string) => {
      events.push('fence.admit');
      return rawFence.admit(root, profileId);
    },
    verifyTarget: async (ctx: never, rel: string, allowMissing: boolean) => {
      events.push('fence.verifyTarget');
      return rawFence.verifyTarget(ctx, rel, allowMissing);
    },
  };
  const sessionRef: ContractExportSessionLike = { id: sessionId, profileId: 'contract-review', workspacePath: workspace };
  let currentUserKey = userKey;
  const harness = makeApprovalHarness({
    dataDir,
    modes: opts.modes,
    failWrite: opts.failWrite,
    events,
    onSubmitted: opts.onSubmitted,
    beforeExecute: opts.beforeExecute,
  }, sessionId, 'contract-review');
  const sessionEntries: Array<{ sessionId: string; customType: string; data: Record<string, unknown> }> = [];
  const service = new ContractExportService({
    dataDir,
    resolveUserKey: () => currentUserKey,
    readSession: (id) => (id === sessionId ? sessionRef : undefined),
    fence: fence as never,
    propose: async (input) => {
      events.push('propose');
      return harness.propose(input);
    },
    connectorExecutor: harness.connectorExecutor,
    audit: harness.exportAudit,
    bindSavePath: async () => ({
      ok: false, error: { code: 'EXPORT_PATH_CANCELED', message: 'contract export does not use save dialog', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel', audited: false,
    }),
    recordSessionEntry: async (sid, customType, data) => {
      sessionEntries.push({ sessionId: sid, customType, data });
    },
    loadStructure: async () => exportStructure(),
    now: () => new Date('2026-12-24T12:00:00.000Z'),
  });
  return {
    base,
    dataDir,
    workspace,
    reviewId,
    sessionId,
    userKey,
    result: opts.result ?? result,
    decisions: opts.decisions ?? decisions,
    rawFence,
    events,
    harness,
    sessionEntries,
    sessionRef,
    service,
    setUserKey: (key: string) => { currentUserKey = key; },
    reviewDir: reviewDirOf(dataDir, opts.userNameKey ?? TEST_USER_KEY, reviewId),
  };
}

function request(overrides: Partial<ContractExportRequest> = {}): ContractExportRequest {
  return {
    sessionId: TEST_SESSION_ID,
    reviewId: TEST_REVIEW_ID,
    kind: 'opinion',
    fileName: '采购合同_意见书.docx',
    ...overrides,
  };
}

describe('contract export service — approval gate, ordering, summary, audit', () => {
  it('validates fence first, then proposes through report.export gate, executes, writes export-log and session entry; no base64 in summary/audit', async () => {
    const h = await setup();
    const result = await h.service.export(request());
    expect(result.ok).toBe(true);
    expect(result.kind).toBe('opinion');
    expect(result.fileName).toBe('采购合同_意见书.docx');
    const expectedTarget = resolve(h.workspace, 'output', 'contract-review', '采购合同_意见书.docx');
    expect(result.targetPath).toBe(expectedTarget);
    expect(fileExists(expectedTarget)).toBe(true);
    const written = await readFile(expectedTarget);
    expect(written.subarray(0, 2).toString()).toBe('PK');
    expect(zipText(written, 'word/document.xml')).toContain('合同审查意见书');

    // 调用顺序：fence admit → fence verifyTarget → propose → gate submit/decide → executor execute
    expect(h.events).toEqual([
      'fence.admit',
      'fence.verifyTarget',
      'propose',
      'gate.submit',
      'gate.decide',
      'executor.execute',
    ]);

    const proposal = h.harness.proposals[0]!;
    const req = proposal.request;
    expect(req.toolName).toBe('report.export');
    expect(req.risk).toBe('write');
    expect(req.summary).toContain('审查意见书');
    expect(req.summary).toContain('采购合同.docx');
    expect(req.summary).toContain('采购合同_意见书.docx');
    expect(req.summary).toContain('必改 1 / 建议争取 1 / 需确认 0 / 需法务 1');
    expect(req.preview?.kind).toBe('text');
    const preview = (req.preview?.lines ?? []).join('\n');
    expect(preview).toContain('output/contract-review/采购合同_意见书.docx');
    expect(req.summary).not.toContain('UEsDB');
    expect(req.summary).not.toContain('"content"');
    expect(req.summary).not.toMatch(/\{"/);
    expect(preview).not.toContain('UEsDB');
    expect(preview).not.toContain('"content"');
    expect(preview).not.toMatch(/\{"/);
    const payload = req.payload as Record<string, unknown>;
    const content = String(payload.content ?? '');
    expect(content.length).toBeGreaterThan(100);
    expect(Buffer.from(content, 'base64')).toEqual(written);
    expect(payload.path).toBe(expectedTarget);
    expect(JSON.stringify(payload.contractReview)).not.toContain(content.slice(0, 32));

    // P0：proposal.created 审计摘要只记 toolName/target 元数据，不含文件名/正文/base64。
    const auditCreated = await h.harness.audit.query({ action: 'proposal.created' });
    expect(auditCreated).toHaveLength(1);
    const auditSummary = String(auditCreated[0]!.payloadSummary ?? '');
    expect(auditSummary).not.toContain(content.slice(0, 24));
    expect(auditSummary).not.toContain('UEsDB');
    expect(auditSummary).not.toContain('"content"');
    expect(auditSummary).not.toContain('"base64"');
    expect(auditSummary).not.toContain('采购合同.docx');
    expect(JSON.parse(auditSummary)).toEqual({ toolName: 'report.export', target: expect.any(String) });
    const auditApproved = await h.harness.audit.query({ action: 'proposal.approved' });
    expect(auditApproved).toHaveLength(1);
    const auditExecuted = await h.harness.audit.query({ action: 'proposal.executed' });
    expect(auditExecuted).toHaveLength(1);

    // export-log 完整记录
    const log = await readJson<{ schemaVersion: number; reviewId: string; entries: Array<Record<string, unknown>> }>(join(h.reviewDir, 'export-log.json'));
    expect(log.schemaVersion).toBe(1);
    expect(log.reviewId).toBe(TEST_REVIEW_ID);
    expect(log.entries).toHaveLength(1);
    const entry = log.entries[0]!;
    expect(entry).toMatchObject({
      kind: 'opinion',
      fileName: '采购合同_意见书.docx',
      targetPath: expectedTarget,
      proposalId: proposal.id,
      status: 'succeeded',
      size: written.length,
      decisionsDigest: h.decisions.digest,
    });
    expect(String(entry.sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(entry.resultDigest)).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(entry)).not.toContain(content.slice(0, 24));
    expect(h.sessionEntries).toHaveLength(1);
    expect(h.sessionEntries[0]).toMatchObject({ sessionId: TEST_SESSION_ID, customType: 'contract_export' });
    expect(h.sessionEntries[0]!.data.status).toBe('succeeded');
    // 目标目录仅有成品，无半成品临时文件
    const files = await readdir(join(h.workspace, 'output', 'contract-review'));
    expect(files).toEqual(['采购合同_意见书.docx']);
  });

  it('rejects invalid filename/reviewId/session/ownership before fence or proposal (no file/no proposal)', async () => {
    const h = await setup();
    for (const [req, code] of [
      [request({ fileName: '../evil.docx' }), 'EXPORT_FILENAME_INVALID'],
      [request({ fileName: 'CON.docx' }), 'EXPORT_FILENAME_INVALID'],
      [request({ fileName: 'note.txt' }), 'EXPORT_FILENAME_INVALID'],
      [request({ reviewId: '../../x' }), 'INVALID_REVIEW_ID'],
      [request({ reviewId: 'rv_notuuid' }), 'INVALID_REVIEW_ID'],
      [request({ kind: 'bogus' as never }), 'INVALID_EXPORT_KIND'],
      [request({ sessionId: 'other-session' }), 'SESSION_NOT_FOUND'],
    ] as const) {
      const result = await h.service.export(req);
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe(code);
      expect(result.error?.retryable).toBe(false);
      expect(result.error?.message).not.toMatch(/at |\{"/);
    }
    expect(h.events).toEqual([]);
    expect(h.harness.calls).toBe(0);
    expect(existsSync(join(h.workspace, 'output'))).toBe(false);

    // 跨 session 归属
    const h2 = await setup({ meta: { sessionId: 'another-session' } });
    const forbidden = await h2.service.export(request());
    expect(forbidden.ok).toBe(false);
    expect(forbidden.error?.code).toBe('REVIEW_FORBIDDEN');
    expect(h2.harness.calls).toBe(0);

    // 跨用户：只能看到当前 userKey 目录，不读 A 的 review
    const h3 = await setup();
    h3.setUserKey('fedcba9876543210');
    const otherUser = await h3.service.export(request());
    expect(otherUser.ok).toBe(false);
    expect(['REVIEW_NOT_FOUND', 'REVIEW_FORBIDDEN']).toContain(otherUser.error?.code);
    expect(h3.harness.calls).toBe(0);

    // result.sessionId 与 meta/session 不一致 -> 拒绝
    const h4 = await setup();
    const badResult = makeResult({ sessionId: 'different-session', items: exportResult().items });
    await writeReviewFiles({ dataDir: h4.dataDir, result: badResult, decisions: h4.decisions });
    const mismatch = await h4.service.export(request());
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error?.code).toBe('REVIEW_FORBIDDEN');
    expect(h4.harness.calls).toBe(0);
  });

  it('path fence rejects reparse point target directory and records no proposal/file', async () => {
    const h = await setup();
    const reparseTarget = join(h.workspace, 'output', 'contract-review');
    await mkdir(reparseTarget, { recursive: true });
    const rawFence = makeFence(makeProbe(new Set([keyOf(reparseTarget)])));
    // 重新构造 service 使用带 reparse 的 fence
    const events: string[] = [];
    const service = new ContractExportService({
      dataDir: h.dataDir,
      resolveUserKey: () => h.userKey,
      readSession: () => h.sessionRef,
      fence: rawFence,
      propose: async () => {
        events.push('propose');
        return { decision: { approved: false, status: 'denied', proposalId: 'unused' } };
      },
      connectorExecutor: { executeApprovedExport: async () => ({ ok: true, path: '', canonicalProposalId: 'unused' }) },
      audit: createConnectorExportAudit({ audit: h.harness.audit, actor: () => 'admin', containsValue: () => false }),
      bindSavePath: vi.fn(async () => ({ ok: false, error: { code: 'EXPORT_PATH_CANCELED', message: 'unused', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel', audited: false })),
      loadStructure: async () => exportStructure(),
    });
    const result = await service.export(request());
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('EXPORT_PATH_DENIED');
    expect(result.error?.message).toContain('导出');
    expect(result.error?.message).not.toMatch(/at |\{"/);
    expect(events).toEqual([]);
    expect(fileExists(join(reparseTarget, '采购合同_意见书.docx'))).toBe(false);
  });
});

describe('contract export service — T3 workspace relocation & stale cached root', () => {
  it('always resolves current session workspace at export time (old cached root deleted, writes to new workspace)', async () => {
    const h = await setup();
    const oldWorkspace = join(h.base, 'ws-old');
    const newWorkspace = join(h.base, 'ws-new');
    await mkdir(join(oldWorkspace, 'output', 'contract-review'), { recursive: true });
    await mkdir(newWorkspace, { recursive: true });
    // 模拟审核 meta 里仍带旧工作区路径
    await writeReviewFiles({
      dataDir: h.dataDir,
      result: h.result,
      decisions: h.decisions,
      meta: { workspacePath: oldWorkspace },
    });
    await rm(oldWorkspace, { recursive: true, force: true });
    h.sessionRef.workspacePath = newWorkspace;

    const result = await h.service.export(request());
    expect(result.ok).toBe(true);
    const expected = resolve(newWorkspace, 'output', 'contract-review', '采购合同_意见书.docx');
    expect(result.targetPath).toBe(expected);
    expect(fileExists(expected)).toBe(true);
    expect(existsSync(oldWorkspace)).toBe(false);
  });

  it('fails closed without recreating deleted workspace root when session workspace is stale', async () => {
    const h = await setup();
    const staleWorkspace = join(h.base, 'ws-stale');
    await mkdir(staleWorkspace, { recursive: true });
    await rm(staleWorkspace, { recursive: true, force: true });
    h.sessionRef.workspacePath = staleWorkspace;
    const result = await h.service.export(request());
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('WORKSPACE_MISSING');
    expect(result.error?.message).toContain('当前会话工作区不存在');
    expect(result.error?.message).not.toContain('重新选择工作区');
    expect(result.error?.retryable).toBe(true);
    expect(existsSync(staleWorkspace)).toBe(false);
    expect(h.harness.calls).toBe(0);
  });

  it('verifyContractExportWorkspaceTarget fails closed when workspace changed or payload tampered', async () => {
    const h = await setup();
    // 先成功生成一次拿到 payload 形状
    const first = await h.service.export(request());
    expect(first.ok).toBe(true);
    const proposal = h.harness.proposals[0]!;
    const payload = proposal.request.payload as Record<string, unknown>;
    const same = await verifyContractExportWorkspaceTarget({
      payload,
      currentWorkspacePath: h.workspace,
      fence: h.rawFence,
    });
    expect(same.ok).toBe(true);
    const newWorkspace = join(h.base, 'ws-moved');
    await mkdir(newWorkspace, { recursive: true });
    const changed = await verifyContractExportWorkspaceTarget({
      payload,
      currentWorkspacePath: newWorkspace,
      fence: h.rawFence,
    });
    expect(changed).toMatchObject({ ok: false, code: 'EXPORT_WORKSPACE_CHANGED' });
    if (!changed.ok) expect(changed.message).toContain('工作区已变更');

    const missing = await verifyContractExportWorkspaceTarget({
      payload,
      currentWorkspacePath: undefined,
      fence: h.rawFence,
    });
    expect(missing).toMatchObject({ ok: false, code: 'EXPORT_WORKSPACE_CHANGED' });

    const tampered = { ...payload, path: join(h.base, 'outside.docx') };
    const tamperedResult = await verifyContractExportWorkspaceTarget({
      payload: tampered,
      currentWorkspacePath: h.workspace,
      fence: h.rawFence,
    });
    expect(tamperedResult).toMatchObject({ ok: false });
  });

  it('aborts execution and reports 工作区已变更 when workspace changes between proposal and approval', async () => {
    const h = await setup({
      beforeExecute: async (input) => {
        // 模拟审批期间会话工作区切换，执行前复核应 fail closed
        h.sessionRef.workspacePath = newWorkspace;
        const check = await verifyContractExportWorkspaceTarget({
          payload: input.request.payload,
          currentWorkspacePath: h.sessionRef.workspacePath,
          fence: h.rawFence,
        });
        return check.ok ? { ok: true } : { ok: false, message: check.message };
      },
    });
    const newWorkspace = join(h.base, 'ws-switched');
    await mkdir(newWorkspace, { recursive: true });
    const result = await h.service.export(request());
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('EXPORT_WORKSPACE_CHANGED');
    expect(result.error?.message).toContain('工作区已变更，请重新导出');
    expect(result.error?.retryable).toBe(true);
    expect(existsSync(join(h.workspace, 'output'))).toBe(false);
    expect(existsSync(join(newWorkspace, 'output'))).toBe(false);
    const log = await readJson<{ entries: Array<Record<string, unknown>> }>(join(h.reviewDir, 'export-log.json'));
    expect(log.entries.at(-1)).toMatchObject({ status: 'failed', errorCode: 'EXPORT_WORKSPACE_CHANGED' });
  });
});

describe('contract export service — approval failure & retry semantics', () => {
  it('approval denied: no file, persistent human-readable error, failure logged', async () => {
    const h = await setup({ modes: ['deny'] });
    const result = await h.service.export(request());
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'EXPORT_DENIED', retryable: true });
    expect(result.error?.message).toContain('审批未通过');
    expect(result.error?.message).not.toMatch(/at |\{"/);
    expect(existsSync(join(h.workspace, 'output'))).toBe(false);
    const log = await readJson<{ entries: Array<Record<string, unknown>> }>(join(h.reviewDir, 'export-log.json'));
    expect(log.entries).toHaveLength(1);
    expect(log.entries[0]).toMatchObject({ status: 'denied', errorCode: 'EXPORT_DENIED' });
    expect(h.sessionEntries).toHaveLength(1);
    expect(h.sessionEntries[0]!.data.status).toBe('denied');
  });

  it('approval expired: retry creates a fresh proposal and re-prompts (no免重审 promise)', async () => {
    const h = await setup({ modes: ['expire', 'approve'] });
    const first = await h.service.export(request());
    expect(first.ok).toBe(false);
    expect(first.error).toMatchObject({ code: 'EXPORT_APPROVAL_EXPIRED', retryable: true });
    expect(first.error?.message).toContain('审批已过期');
    expect(first.error?.message).toContain('再次提示');
    expect(existsSync(join(h.workspace, 'output'))).toBe(false);
    expect(h.harness.calls).toBe(1);

    const second = await h.service.export(request());
    expect(second.ok).toBe(true);
    expect(h.harness.calls).toBe(2);
    const ids = h.harness.proposals.map((p) => p.id);
    expect(new Set(ids).size).toBe(2);
    expect(fileExists(second.targetPath!)).toBe(true);
    const log = await readJson<{ entries: Array<Record<string, unknown>> }>(join(h.reviewDir, 'export-log.json'));
    expect(log.entries.map((e) => e.status)).toEqual(['expired', 'succeeded']);
    expect(log.entries[0]).toMatchObject({ errorCode: 'EXPORT_APPROVAL_EXPIRED' });
  });

  it('write failure: no partial file, retryable human error, failed log; report.export atomic writer cleans temp file', async () => {
    const h = await setup({ failWrite: true });
    const result = await h.service.export(request());
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'EXPORT_WRITE_FAILED', retryable: true });
    expect(result.error?.message).toContain('写入失败');
    expect(result.error?.message).not.toMatch(/at |\{"/);
    expect(existsSync(join(h.workspace, 'output'))).toBe(false);
    const log = await readJson<{ entries: Array<Record<string, unknown>> }>(join(h.reviewDir, 'export-log.json'));
    expect(log.entries[0]).toMatchObject({ status: 'failed', errorCode: 'EXPORT_WRITE_FAILED' });
    expect(h.sessionEntries[0]!.data.status).toBe('failed');

    // 真实 report.export 写入失败时清理临时文件并返回人类可读错误
    const dir = await mkdtemp(join(process.env.TEMP ?? process.env.TMP ?? '/tmp', 'report-fail-'));
    dirs.push(dir);
    const targetDir = join(dir, 'taken.docx');
    await mkdir(targetDir, { recursive: true });
    const tool = reportConnector.tools.find((t) => t.name === 'report.export')!;
    const r = await tool.handler(
      { title: 'x', format: 'docx', path: targetDir, content: Buffer.from('PK content').toString('base64') },
      { profileId: 'p', sessionId: 's', actor: 'u', requestId: 'r1' },
    );
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('CONNECTOR_IO');
    expect(r.error?.message).not.toMatch(/at |\{"/);
    const leftovers = readdirSync(dir).filter((name) => name.includes('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('N3: approval presentation and contractReview payload counts.needsLegal use decisions-summarized counts', async () => {
    for (const scenario of [
      { manualPay: true, manualBreach: true, expected: 2 },
      { manualPay: false, manualBreach: false, expected: 0 },
    ]) {
      const h = await setup({
        decisions: makeDecisionsFile(
          {
            'rule:pay-001#cp1': makeDecision({
              reviewPointId: 'rule:pay-001#cp1',
              status: 'accepted',
              chosenTier: 'must_hold',
              finalText: '验收后 30 日内付款',
              edited: false,
              needsLegal: scenario.manualPay,
            }),
            'rule:breach-004#cp1': makeDecision({
              reviewPointId: 'rule:breach-004#cp1',
              status: 'pending',
              chosenTier: 'legal_confirm',
              finalText: '乙方赔偿以合同总价为上限',
              edited: false,
              needsLegal: scenario.manualBreach,
            }),
          },
          TEST_REVIEW_ID,
        ),
      });
      // 生成时 result.summary.needsLegal 固定为 1；审批摘要/预览/payload 必须用 decisions 重算值
      expect(h.result.summary.needsLegal).toBe(1);
      const res = await h.service.export(request());
      expect(res.ok).toBe(true);
      const req = h.harness.proposals[0]!.request;
      expect(req.summary).toContain(`需法务 ${scenario.expected}`);
      const preview = (req.preview?.lines ?? []).join('\n');
      expect(preview).toContain(`需法务确认 ${scenario.expected}`);
      const payload = req.payload as Record<string, any>;
      expect(payload.contractReview.counts.needsLegal).toBe(scenario.expected);
    }
  });

  it('freezes decisions at proposal time: mid-approval decisions change does not affect generated bytes or digest', async () => {
    const h = await setup({
      decisions: makeDecisionsFile(
        {
          'rule:pay-001#cp1': makeDecision({
            reviewPointId: 'rule:pay-001#cp1',
            status: 'accepted',
            chosenTier: 'must_hold',
            finalText: '验收合格后 30 日内付款（原始采纳文本）',
            edited: false,
            needsLegal: false,
          }),
          'rule:breach-004#cp1': makeDecision({
            reviewPointId: 'rule:breach-004#cp1',
            status: 'pending',
            chosenTier: 'legal_confirm',
            finalText: '乙方赔偿以合同总价为上限',
            edited: false,
            needsLegal: true,
          }),
        },
        TEST_REVIEW_ID,
      ),
      onSubmitted: async () => {
        // 模拟审批等待期间用户改 decisions.json
        const changed = makeDecisionsFile(
          {
            'rule:pay-001#cp1': makeDecision({
              reviewPointId: 'rule:pay-001#cp1',
              status: 'accepted',
              chosenTier: 'must_hold',
              finalText: '审批期间被修改的文本',
              edited: true,
              needsLegal: false,
            }),
            'rule:breach-004#cp1': makeDecision({
              reviewPointId: 'rule:breach-004#cp1',
              status: 'pending',
              chosenTier: 'legal_confirm',
              finalText: '乙方赔偿以合同总价为上限',
              edited: false,
              needsLegal: true,
            }),
          },
          TEST_REVIEW_ID,
        );
        await writeFile(join(h.reviewDir, 'decisions.json'), JSON.stringify(changed), 'utf8');
      },
    });
    const initialDigest = h.decisions.digest;
    const result = await h.service.export(request({ kind: 'clean', fileName: '采购合同_清洁版.docx' }));
    expect(result.ok).toBe(true);
    const written = await readFile(result.targetPath!);
    const text = visibleText(zipText(written, 'word/document.xml'));
    expect(text).toContain('验收合格后 30 日内付款（原始采纳文本）');
    expect(text).not.toContain('审批期间被修改的文本');
    const log = await readJson<{ entries: Array<Record<string, unknown>> }>(join(h.reviewDir, 'export-log.json'));
    expect(log.entries[0]!.decisionsDigest).toBe(initialDigest);
  });

  it('concurrent duplicate submit for same reviewId+kind shares one pending proposal and one written file', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    let submitted!: () => void;
    const submittedPromise = new Promise<void>((resolvePromise) => { submitted = resolvePromise; });
    const h = await setup({
      onSubmitted: async () => {
        submitted();
        await gate;
      },
    });
    const p1 = h.service.export(request());
    await submittedPromise;
    const p2 = h.service.export(request());
    expect(h.harness.calls).toBe(1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1.targetPath).toBe(r2.targetPath);
    expect(h.harness.calls).toBe(1);
    expect(h.harness.proposals).toHaveLength(1);
    expect(fileExists(r1.targetPath!)).toBe(true);
    const log = await readJson<{ entries: Array<Record<string, unknown>> }>(join(h.reviewDir, 'export-log.json'));
    expect(log.entries).toHaveLength(1);
  });
});

import { createContractExportProposeContext } from '../electron/main/contract-review/propose-context.js';
it('contract export propose missing admission throws TASK_REVOKED and revokes once; forged shape throws INVALID_ADMISSION_TOKEN', async () => {
  const input = { sessionId: 's1', profileId: 'contract-review', request: { requestId: 'r1', toolName: 'report.export', targetSystem: 'report', summary: '导出', payload: {}, risk: 'write' }, workspaceRoot: 'C:/ws', workspaceCanonicalRoot: 'C:/ws', targetPath: 'C:/ws/output/contract-review/a.docx', reviewId: 'rv', kind: 'opinion', fileName: 'a.docx' } as any;
  const makeDeps = (startResult: any, current = true) => {
    const errors: any[] = [];
    const revokeTask = vi.fn(async () => {});
    const broker = { route: vi.fn() };
    const rt: any = {
      chatSessions: { get: () => ({ id: 's1', profileId: 'contract-review', workspacePath: 'C:/ws' }) },
      errors: { append: (rec: any) => errors.push(rec) },
      gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true) },
      security: { taskLifecycle: { owner: () => undefined, assertOwner: () => {}, assertCurrentAdmission: () => {}, revokeTask } },
    };
    return {
      deps: { rt, broker, startSessionTask: vi.fn(async () => startResult), captureRuntimeBinding: () => ({ assertBinding: () => {} }), isCurrentAdmissionToken: () => current, toMainAdmissionToken, buildBusinessAction, executionStatePort: { assertExecutable: () => true, completeExecution: async () => undefined, failExecution: async () => undefined } },
      errors, revokeTask, broker,
    };
  };
  const noGrant = makeDeps({});
  await expect(createContractExportProposeContext(noGrant.deps as any)(input)).rejects.toThrow('TASK_REVOKED');
  expect(noGrant.revokeTask).toHaveBeenCalledTimes(0);
  const grantNoAdmission = makeDeps({ grant: { taskId: 't1', sessionId: 's1', profileId: 'contract-review', agentId: 'a1', actorId: 'u1' } });
  await expect(createContractExportProposeContext(grantNoAdmission.deps as any)(input)).rejects.toThrow('TASK_REVOKED');
  expect(grantNoAdmission.revokeTask).toHaveBeenCalledTimes(1);
  expect(grantNoAdmission.revokeTask).toHaveBeenCalledWith('t1', 'runtime-released', undefined);
  const grantAdmission = makeDeps({ grant: { taskId: 't1', sessionId: 's1', profileId: 'contract-review', agentId: 'a1', actorId: 'u1' }, admission: { sessionId: 's1', generation: 1 } }, false);
  await expect(createContractExportProposeContext(grantAdmission.deps as any)(input)).rejects.toThrow('TASK_REVOKED');
  expect(grantAdmission.revokeTask).toHaveBeenCalledTimes(1);
  expect(noGrant.errors.every((e) => e.source === 'contract-export' && typeof e.id === 'string' && typeof e.createdAt === 'number')).toBe(true);
  const startReject = makeDeps({});
  startReject.deps.startSessionTask = vi.fn(async () => { throw new Error('boom'); });
  await expect(createContractExportProposeContext(startReject.deps as any)(input)).rejects.toThrow('TASK_REVOKED');
  expect(startReject.errors[0]).toMatchObject({ source: 'contract-export' });
  expect(startReject.errors[0]!.message).toContain('startSessionTask failed:');
  const badToken = makeDeps({ grant: { taskId: 't1', sessionId: 's1', profileId: 'contract-review', agentId: 'a1', actorId: 'u1' }, admission: { sessionId: 's1', generation: 1 } });
  badToken.deps.toMainAdmissionToken = () => { throw new Error('forged shape'); };
  await expect(createContractExportProposeContext(badToken.deps as any)(input)).rejects.toThrow('INVALID_ADMISSION_TOKEN');
  expect(badToken.revokeTask).toHaveBeenCalledTimes(1);
});
