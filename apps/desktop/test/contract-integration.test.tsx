/**
 * 合同审核 P0 集成对齐测试：
 * 真实 preload buildApi（window.sparkii）→ 真实 W1/W4/W5 contract-ipc handlers
 * （含真实文件持久化 / ContractExportService）→ W6 UI 消费。
 *
 * 覆盖：
 * - 工作台配置状态 / 只读设置（真实 platformStatus roles → 管理员入口 → openPlatformContractSettings）
 * - 配置事件全频道（sparkii:event:contract-config）
 * - 上传 preflight → startReview → progress 事件（sparkii:event:contract-review-progress，含跨页保持）→
 *   getReview → saveDecision（accept + edit_text 真实 finalText 字段）→ contractExport（真实 W5 服务）
 * - getReview resultState=invalid 分支
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import type { ContractConfigViewState } from '../shared/contract-review/types-config.js';
import { CONTRACT_REVIEW_PROGRESS_EVENT } from '../shared/contract-review/runtime-types.js';
import { adaptContractConfig, buildConfigSummary } from '../shared/contract-review/config/platform-adapter.js';
import { contractUserKey, reviewConfigSnapshotPath } from '../electron/main/contract-review/config-cache.js';
import {
  readDecisionsFile,
  readReviewMeta,
  updateReviewMeta,
  writeProgress,
  writeResultPackage,
} from '../electron/main/contract-review/review-store.js';
import {
  advanceProgressPhase,
  createInitialProgress,
  markProgressStatus,
} from '../electron/main/contract-review/progress.js';
import type { ContractReviewRuntime } from '../electron/main/contract-review/contract-ipc.js';
import type { ContractReviewRunArgs } from '../shared/contract-review/runtime-types.js';
import { ContractExportService, type ContractExportSessionLike, type ExportProposeInput } from '../electron/main/contract-review/export-service.js';
import { writeContractSessionOwnerRecord } from '../electron/main/contract-review/session-owner-meta.js';
import {
  findQuoteAnchor,
  makeFence,
  makePlainStructure,
  makeResult,
  makeReviewItem,
} from './contract-export-helpers.js';
import { clearSparkii, makeActions, makeSession } from './contract-review-ui-helpers.js';
import { hashPayload } from '@sparkii/approval';
import { buildBusinessAction, toMainAdmissionToken } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: any[]) => any>(),
  listeners: new Map<string, Set<(event: unknown, payload: unknown) => void>>(),
  openExternal: vi.fn(async (_url: string) => undefined),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: any[]) => any) => {
      mocks.handlers.set(channel, fn);
    },
  },
  shell: { openExternal: mocks.openExternal },
  dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true })) },
  webUtils: { getPathForFile: () => 'C:/mock/file' },
}));

const { buildApi } = await import('../electron/preload/api.js');
const { registerContractReviewIpc } = await import('../electron/main/contract-review/contract-ipc.js');

const AGENT = { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' as const };
const ORIGIN = 'https://rag.corp.com';
const SESSION_ID = 's-int-1';
const USER_KEY = contractUserKey(ORIGIN, { platformUserId: 'u-int', email: 'int@corp.com' });
const STRUCTURE_TEXT = '第一条 付款\n甲方应于验收后 60 日内付款。\n第二条 违约\n乙方承担全部赔偿责任。';
const QUOTE = '验收后 60 日内付款';

const dirs: string[] = [];
afterEach(async () => {
  cleanup();
  clearSparkii();
  mocks.handlers.clear();
  mocks.listeners.clear();
  mocks.openExternal.mockClear();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

function emitToRenderer(channel: string, payload: unknown) {
  for (const cb of [...(mocks.listeners.get(channel) ?? [])]) cb({}, payload);
}

function enterpriseState(config: ReturnType<typeof adaptContractConfig>, version = config.configVersion): ContractConfigViewState {
  return {
    phase: 'ready',
    source: 'enterprise',
    userKey: USER_KEY,
    active: {
      configVersion: version,
      updatedAt: config.updatedAt,
      publishedAt: config.publishedAt,
      publishedBy: config.publishedBy,
      fetchedAt: '2026-12-24T10:00:00.000Z',
      stale: false,
      etagMatched: true,
    },
    knowledge: {
      datasetIds: config.knowledge.datasetIds,
      datasets: config.knowledge.datasets,
      missingDatasetCount: config.knowledge.missingDatasetCount,
      datasetIdsEmptySemantics: 'none',
      topK: config.knowledge.topK,
      similarityThreshold: config.knowledge.similarityThreshold,
    },
    lawLibrary: {
      configuredId: config.lawLibrary.id,
      configuredVersion: config.lawLibrary.version,
      configuredChecksum: config.lawLibrary.checksum,
      snapshotId: config.lawLibrary.id,
      snapshotVersion: config.lawLibrary.version,
      snapshotChecksum: config.lawLibrary.checksum,
      snapshotSource: 'bundled',
      versionAligned: true,
      snapshotValid: true,
    },
    configSummary: buildConfigSummary(config, 'enterprise'),
    lastCheckedAt: '2026-12-24T10:00:00.000Z',
  };
}

interface SetupOpts {
  roles?: string[];
  text?: string;
}

async function setupIntegration(opts: SetupOpts = {}) {
  const base = await mkdtemp(join(tmpdir(), 'contract-integration-'));
  dirs.push(base);
  const dataDir = join(base, 'data');
  const workspace = join(base, 'workspace');
  await mkdir(dataDir, { recursive: true });
  await mkdir(join(workspace, 'input'), { recursive: true });
  await writeContractSessionOwnerRecord(dataDir, { sessionId: SESSION_ID, userKey: USER_KEY, scopeKey: USER_KEY });
  const documentPath = join(workspace, 'input', '合同.txt');
  const text = opts.text ?? STRUCTURE_TEXT;
  await writeFile(documentPath, text, 'utf8');
  const structure = makePlainStructure(text);

  const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'contract-review', 'config', 'config-published-v3-ok.json'), 'utf8'));
  const config = adaptContractConfig(fixture.response.body.data);
  let state = enterpriseState(config);
  const stateListeners = new Set<(s: ContractConfigViewState) => void>();
  const ensureFresh = vi.fn(async () => state);
  const refresh = vi.fn(async () => state);
  const configUpdateNow = vi.fn(async () => state);
  const pinForReview = vi.fn(async (reviewId: string) => {
    const snapshot = {
      schemaVersion: 1 as const,
      reviewId,
      userKey: USER_KEY,
      source: 'enterprise' as const,
      configVersion: config.configVersion,
      updatedAt: config.updatedAt,
      publishedAt: config.publishedAt,
      publishedBy: config.publishedBy,
      config,
      seedVersion: '2026.12.0',
      lawLibrary: { id: config.lawLibrary.id, version: config.lawLibrary.version, checksum: config.lawLibrary.checksum },
      lawSnapshotSource: 'bundled' as const,
      knowledge: config.knowledge,
    };
    const file = reviewConfigSnapshotPath(dataDir, USER_KEY, reviewId);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(snapshot), 'utf8');
    return snapshot;
  });
  const configService = {
    getState: () => state,
    getActiveConfig: () => config,
    onChange: (cb: (s: ContractConfigViewState) => void) => {
      stateListeners.add(cb);
      return () => { stateListeners.delete(cb); };
    },
    ensureFresh,
    refresh,
    configUpdateNow,
    pinForReview,
  };
  let roles = opts.roles ?? ['admin'];
  const platform = {
    ticket: () => 'spk_integration',
    contractAccount: () => ({ origin: ORIGIN, platformUserId: 'u-int', email: 'int@corp.com' }),
    knowledgeConnection: () => ({ baseUrl: ORIGIN, credential: 'spk_integration' }),
    handleAuthFailure: vi.fn(),
    noteAccessDisabled: vi.fn(),
    contractRoles: () => [...roles],
    contractServerBaseUrl: () => ORIGIN,
  };

  const sessionEntries = new Map<string, Record<string, unknown>>();
  const runGate: { release: (() => void) | null } = { release: null };
  const runArgs: ContractReviewRunArgs[] = [];
  const runtime: ContractReviewRuntime = {
    getSession: (sessionId) => sessionId === SESSION_ID
      ? { id: SESSION_ID, profileId: 'contract-review', workspacePath: workspace }
      : null,
    currentUserKey: () => USER_KEY,
    scopeKey: () => USER_KEY,
    assertDocumentAccess: async (_sessionId, documentPathArg) => ({ ok: true, path: documentPathArg }),
    parseDocument: async () => ({
      ok: true,
      structure,
      fileName: '合同.txt',
      kind: 'txt',
      parserVersion: 'doc-struct-v1',
    }),
    runReview: async (args) => {
      runArgs.push(args);
      const now = '2026-12-24T10:00:00.000Z';
      const initial = createInitialProgress({ reviewId: args.reviewId, sessionId: args.sessionId, runId: args.runId, now });
      const running = advanceProgressPhase(initial, 'review', now);
      await writeProgress(dataDir, USER_KEY, args.reviewId, running);
      // 故意在 startReview 响应尚未回到 renderer 时就发第一帧进度事件（验证 race 兜底）。
      emitToRenderer(CONTRACT_REVIEW_PROGRESS_EVENT, { reviewId: args.reviewId, sessionId: args.sessionId, progress: running });
      await new Promise<void>((resolve) => { runGate.release = resolve; });
      const quote = QUOTE;
      const anchor = findQuoteAnchor(structure, quote);
      const item = makeReviewItem({
        reviewPointId: 'rule:pay-001#cp1',
        ruleId: 'pay-001',
        checkPointId: 'cp-pay-001',
        quote,
        anchor,
        rationale: '账期超过公司上限',
        proposedText: '验收后 30 日内付款',
        legalBasisStatus: 'not_found',
        legalBasisRefs: [],
        evidence: [
          { kind: 'rule', ruleId: 'pay-001', title: '付款账期上限' },
          { kind: 'contract', quote, anchor: { ...anchor, clauseNo: '第一条', verified: true, confidence: 'exact' } },
        ],
        legalConfirmDefault: false,
        needsConfirm: false,
      });
      const result = makeResult({
        reviewId: args.reviewId,
        sessionId: args.sessionId,
        items: [item],
        configVersion: config.configVersion,
        configSource: 'enterprise',
        seedVersion: '2026.12.0',
        document: { fileName: '合同.txt', kind: 'txt', parserVersion: 'doc-struct-v1' },
        input: {
          contractType: 'procurement',
          contractTypeSource: 'detected',
          contractTypeConfidence: 0.9,
          myRole: 'party_b',
          myRoleLabel: '乙方',
          businessLines: ['procurement'],
          checklistLabel: config.checklistName,
        },
      });
      await writeResultPackage(dataDir, USER_KEY, args.reviewId, result);
      const completed = markProgressStatus(advanceProgressPhase(running, 'finalize', now), 'completed', now);
      await writeProgress(dataDir, USER_KEY, args.reviewId, completed);
      await updateReviewMeta(dataDir, USER_KEY, args.reviewId, { status: 'completed' }, now).catch(() => null);
      emitToRenderer(CONTRACT_REVIEW_PROGRESS_EVENT, { reviewId: args.reviewId, sessionId: args.sessionId, progress: completed });
    },
    appendSessionEntry: async (_sessionId, customType, data) => {
      sessionEntries.set(customType, data);
    },
    cancelSession: vi.fn(async () => undefined),
    readSessionCustomEntry: async (_sessionId, customType) => sessionEntries.get(customType) ?? null,
  };

  const exportSession: ContractExportSessionLike = { id: SESSION_ID, profileId: 'contract-review', workspacePath: workspace };
  const exportService = new ContractExportService({
    dataDir,
    resolveUserKey: () => USER_KEY,
    readSession: (id) => id === SESSION_ID ? exportSession : undefined,
    fence: makeFence(),
    propose: async (input: ExportProposeInput) => {
      const payload = input.request.payload as Record<string, unknown>;
      const proposal = { id: 'proposal-int-1', requestId: input.request.requestId, profileId: input.profileId, sessionId: input.sessionId, taskId: 'task-int-1', toolName: 'report.export', targetSystem: 'report', summary: '导出', payload, payloadHash: hashPayload(payload), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: Date.now() } as any;
      const grant = { taskId: 'task-int-1', sessionId: input.sessionId, agentId: 'contract-review', profileId: input.profileId, actorId: 'admin', workspaceRoot: input.workspaceRoot, scratchRoot: '/tmp', inputRoots: [], networkDomains: [], externalCapabilities: [], planMode: 'execute', permissionMode: 'ask', unattended: false, createdAt: 1, expiresAt: 9_999_999_999_999, workspaceIdentity: 'ws' } as any;
      return {
        decision: { approved: true, status: 'approved', proposalId: proposal.id }, proposal,
        action: buildBusinessAction(proposal, grant), grant,
        state: { assertExecutable: () => true, completeExecution: async () => proposal, failExecution: async () => proposal },
        assertOwner: () => {}, admission: toMainAdmissionToken({ sessionId: input.sessionId, generation: 1 }), release: vi.fn(async () => {}),
      };
    },
    connectorExecutor: {
      executeApprovedExport: async (req) => {
        const payload = req.proposal.payload as Record<string, unknown>;
        const target = String(payload.path ?? '');
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(String(payload.content ?? ''), 'base64'));
        return { ok: true as const, path: target, canonicalProposalId: req.proposal.id };
      },
    } as any,
    audit: createConnectorExportAudit({ audit: { append: async () => ({}) }, actor: () => 'admin', containsValue: () => false }),
    bindSavePath: vi.fn(async () => ({ ok: false as const, error: { code: 'EXPORT_PATH_CANCELED' as const, message: 'unused', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel' as const, audited: false })) as any,
    loadStructure: async () => structure,
  });

  registerContractReviewIpc({
    configService: configService as never,
    platform: platform as never,
    dataDir,
    reviewRuntime: runtime,
    exportService,
    reviewEnsureFreshTimeoutMs: 200,
    getWindow: () => ({
      webContents: {
        send: (channel: string, payload: unknown) => emitToRenderer(channel, payload),
      },
    }),
    now: () => 1766500000000,
  });
  // 非合同 IPC：W6 只读设置用 platformStatus 判断管理员入口（真实 Main 由 ipc.ts 注册）。
  mocks.handlers.set('sparkii:platformStatus', () => ({
    state: 'live',
    baseUrl: ORIGIN,
    source: 'platform',
    features: { tenderRadar: false },
    datasets: [],
    firstRun: false,
    remembered: false,
    managed: true,
    roles: [...roles],
  }));
  mocks.handlers.set('sparkii:parseDocumentPreview', () => ({
    ok: true,
    text: structure.text,
    engine: 'txt',
    structure,
  }));
  mocks.handlers.set('sparkii:workspaceMkdir', (_event: unknown, req: { sessionId?: string; path?: string }) => ({
    ok: true,
    op: 'mkdir',
    path: String(req?.path ?? ''),
  }));

  const ipcLike = {
    invoke: (channel: string, ...args: unknown[]) => {
      const handler = mocks.handlers.get(channel);
      if (!handler) return Promise.reject(new Error(`no ipc handler: ${channel}`));
      return Promise.resolve(handler({ sender: { id: 1 } }, ...args));
    },
    on: (channel: string, cb: (event: unknown, payload: unknown) => void) => {
      const set = mocks.listeners.get(channel) ?? new Set();
      set.add(cb);
      mocks.listeners.set(channel, set);
    },
    removeListener: (channel: string, cb: (event: unknown, payload: unknown) => void) => {
      mocks.listeners.get(channel)?.delete(cb);
    },
  };
  // 真实 preload 构建（会归一化短名/全频道名，绑 window.sparkii 给 W6）。
  const api = buildApi(ipcLike);
  (window as any).sparkii = api;

  const actions = makeActions({
    path: documentPath,
    fileName: '合同.txt',
    text,
  });
  const session = makeSession({ meta: { currentStep: null, inputs: [{ path: documentPath, name: '合同.txt' }] } });

  const emitConfigState = (next: ContractConfigViewState) => {
    state = next;
    for (const cb of [...stateListeners]) cb(next);
  };

  return {
    base,
    dataDir,
    workspace,
    documentPath,
    config,
    actions,
    session,
    api,
    pinForReview,
    runGate,
    runArgs,
    emitConfigState,
    setRoles: (next: string[]) => { roles = next; },
  };
}

function renderSurface(ctx: Awaited<ReturnType<typeof setupIntegration>>) {
  return render(
    <ContractAgentSurface
      agent={AGENT}
      sessionId={SESSION_ID}
      mode="live"
      session={ctx.session}
      actions={ctx.actions}
    />,
  );
}

describe('合同审核 P0 集成（真实 preload → Main handlers → W6 UI）', () => {
  it('最近列表消费 W4 真实平铺计数（total/mustFix/negotiate/lowConfirm/needsLegal）', async () => {
    const { normalizeReviewListResult } = await import('../agents/contract-review/surface/state/types.js');
    const list = normalizeReviewListResult({
      ok: true,
      reviews: [{
        reviewId: 'rv_11111111-1111-4111-8111-111111111111',
        sessionId: SESSION_ID,
        fileName: '合同.txt',
        documentPath: 'C:/ws/input/合同.txt',
        status: 'completed',
        progressStatus: 'completed',
        configVersion: 3,
        configSource: 'enterprise',
        seedVersion: '2026.12.0',
        createdAt: '2026-12-24T10:00:00.000Z',
        updatedAt: '2026-12-24T10:01:00.000Z',
        total: 5,
        mustFix: 2,
        negotiate: 1,
        lowConfirm: 2,
        needsLegal: 1,
      }],
    });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      reviewId: 'rv_11111111-1111-4111-8111-111111111111',
      fileName: '合同.txt',
      configVersion: 3,
      configSource: 'enterprise',
      summary: { total: 5, mustFix: 2, negotiate: 1, lowConfirm: 2, needsLegal: 1 },
    });

    // N1 残留：UI 只消费 camelCase 字段，忽略 snake_case 旧字段（不散落迁移兜底）
    const snakeOnly = normalizeReviewListResult({
      ok: true,
      reviews: [{
        reviewId: 'rv_22222222-2222-4222-8222-222222222222',
        sessionId: SESSION_ID,
        fileName: '旧合同.txt',
        status: 'completed',
        configVersion: 3,
        configSource: 'enterprise',
        checklist_label: 'SNAKE_CHECKLIST_SHOULD_NOT_LEAK',
        updated_at: '2000-01-01T00:00:00.000Z',
        created_at: '1999-01-01T00:00:00.000Z',
        document_path: 'C:/snake/should-not-leak.txt',
      }],
    });
    expect(snakeOnly).toHaveLength(1);
    expect(snakeOnly[0]!.checklistLabel).not.toContain('SNAKE_CHECKLIST');
    expect(snakeOnly[0]!.updatedAt).toBeUndefined();
    expect(snakeOnly[0]!.createdAt).toBeUndefined();
    expect(snakeOnly[0]!.documentPath).toBeUndefined();
  });
  it('配置状态/只读设置管理员入口（真实 openPlatformContractSettings）→ preflight → start → 进度事件跨页 → getReview → saveDecision → export 全链路', async () => {
    const ctx = await setupIntegration({ roles: ['admin'] });
    renderSurface(ctx);

    // 1) 工作台从真实 contractConfigState handler 拿到企业配置 v3
    await screen.findByTestId('dropzone');
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3 · 已同步'));
    expect(screen.getByTestId('contract-workbench').textContent).toContain('辰普森标准清单 v3');

    // 2) 只读设置：真实 platformStatus roles=['admin'] → 管理员入口 → 真实 openPlatformContractSettings
    fireEvent.click(screen.getByTestId('open-settings'));
    await screen.findByTestId('contract-settings');
    const adminBtn = await screen.findByTestId('open-platform-settings');
    fireEvent.click(adminBtn);
    await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith(`${ORIGIN}/user-setting/contract-review-settings`));
    fireEvent.click(screen.getByLabelText('返回工作台'));
    await screen.findByTestId('dropzone');

    // 3) 上传 → 真实 contractPreflight handler
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    expect(ctx.actions.chooseDocument).toHaveBeenCalled();
    expect(screen.getByTestId('confirm-checklist').textContent).toContain('辰普森标准清单 v3');
    // 企业模板 ok（fixture comparisonEnabled=true），名称来自真实 configSummary
    expect(screen.getByTestId('confirm-template').textContent).toContain('2026 版软件委托开发合同模板.docx');

    // 4) 开始审核 → 真实 contractStartReview handler + runReview 进度事件（可能先于 start 响应到达）
    fireEvent.click(screen.getByTestId('start-review'));
    await screen.findByTestId('contract-progress');
    await waitFor(() => expect(ctx.runArgs).toHaveLength(1));
    const reviewId = ctx.runArgs[0]!.reviewId;

    // 5) 进度跨页保持：返回工作台显示继续条，再回进度页
    fireEvent.click(screen.getByLabelText('返回工作台'));
    await screen.findByTestId('dropzone');
    await waitFor(() => expect(screen.getByTestId('resume-strip')).toBeTruthy());
    fireEvent.click(screen.getByTestId('resume-review'));
    await screen.findByTestId('contract-progress');
    // 进度页仍显示事件带来的阶段（真实 progress 形状，无轮询竞态依赖）
    await waitFor(() => expect(screen.getByTestId('contract-progress').textContent).toContain('核对原文'));

    // 6) 完成：事件 completed → open-result → 真实 contractGetReview
    await waitFor(() => expect(ctx.runGate.release).toBeTruthy());
    await act(async () => {
      ctx.runGate.release?.();
    });
    await waitFor(() => expect((screen.getByTestId('open-result') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('open-result'));
    await screen.findByTestId('result-summary');
    expect(screen.getByTestId('finding-list').textContent).toContain('付款账期上限');

    // 7) 复核决策：accept（真实 contractSaveDecision 落盘 decisions.json）
    fireEvent.click(screen.getByTestId('accept-finding'));
    await waitFor(() => expect(screen.getByTestId('count-accepted').textContent).toContain('1'), { timeout: 5000 });
    const afterAccept = await readDecisionsFile(ctx.dataDir, USER_KEY, reviewId, () => 1766500000000);
    expect(afterAccept.file?.decisions['rule:pay-001#cp1']?.status).toBe('accepted');

    // 8) 编辑改法：UI 必须发 W4 实际字段 finalText（不是 text）
    fireEvent.click(screen.getByTestId('reset-finding'));
    await waitFor(async () => {
      const file = await readDecisionsFile(ctx.dataDir, USER_KEY, reviewId, () => 1766500000000);
      expect(file.file?.decisions['rule:pay-001#cp1']?.status).toBe('pending');
    }, { timeout: 5000 });
    fireEvent.change(screen.getByTestId('finding-final-text'), { target: { value: '验收后 20 个工作日内付款。' } });
    fireEvent.click(screen.getByTestId('save-edit'));
    await waitFor(async () => {
      const file = await readDecisionsFile(ctx.dataDir, USER_KEY, reviewId, () => 1766500000000);
      expect(file.file?.decisions['rule:pay-001#cp1']?.finalText).toBe('验收后 20 个工作日内付款。');
      expect(file.file?.decisions['rule:pay-001#cp1']?.edited).toBe(true);
    }, { timeout: 5000 });

    // 9) 导出：真实 W5 ContractExportService（审批门 stub 写盘到当前工作区固定目录）
    fireEvent.click(screen.getByTestId('open-export'));
    await screen.findByTestId('export-panel');
    const fileInput = screen.getByTestId('export-filename') as HTMLInputElement;
    expect(fileInput.value).toBe('合同_审查意见书.docx');
    fireEvent.click(screen.getByTestId('export-submit'));
    const success = await screen.findByTestId('export-success', {}, { timeout: 15000 });
    expect(success.textContent).toContain('导出成功');
    const exportedPath = join(ctx.workspace, 'output', 'contract-review', '合同_审查意见书.docx');
    expect(existsSync(exportedPath)).toBe(true);
    expect(screen.getByTestId('export-target').textContent).toContain(exportedPath);

    // 落盘证据：meta/decisions 与真实 handler 一致
    const meta = await readReviewMeta(ctx.dataDir, USER_KEY, reviewId);
    expect(meta.ok && meta.meta.status).toBe('completed');
    const bytes = await readFile(exportedPath);
    expect(bytes.length).toBeGreaterThan(1000);
    expect(bytes.subarray(0, 2).toString('utf8')).toBe('PK');
  }, 20000);

  it('配置事件全频道 sparkii:event:contract-config 经 preload → W6 实时更新工作台', async () => {
    const ctx = await setupIntegration();
    renderSurface(ctx);
    await screen.findByTestId('dropzone');
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3 · 已同步'));

    const v4 = enterpriseState(ctx.config, 4);
    v4.configSummary = { ...v4.configSummary, configVersion: 4 };
    act(() => { ctx.emitConfigState(v4); });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v4 · 已同步'));
  });

  it('getReview resultState=invalid：损坏结果文件经真实 handler 返回 invalid，UI 显示可读错误且不裸出原始内容', async () => {
    const ctx = await setupIntegration();
    // 造一条真实 review meta + 损坏 result.json
    const reviewId = 'rv_44444444-4444-4444-8444-444444444444';
    const snapshotFile = reviewConfigSnapshotPath(ctx.dataDir, USER_KEY, reviewId);
    await mkdir(dirname(snapshotFile), { recursive: true });
    await writeFile(snapshotFile, JSON.stringify({
      schemaVersion: 1,
      reviewId,
      userKey: USER_KEY,
      source: 'enterprise',
      configVersion: 3,
      config: ctx.config,
      seedVersion: '2026.12.0',
      lawLibrary: { id: ctx.config.lawLibrary.id, version: ctx.config.lawLibrary.version, checksum: ctx.config.lawLibrary.checksum },
      lawSnapshotSource: 'bundled',
      knowledge: ctx.config.knowledge,
    }), 'utf8');
    const { createReviewMeta, writeReviewMeta } = await import('../electron/main/contract-review/review-store.js');
    await writeReviewMeta(ctx.dataDir, USER_KEY, createReviewMeta({
      reviewId,
      sessionId: SESSION_ID,
      userKey: USER_KEY,
      scopeKey: USER_KEY,
      documentPath: ctx.documentPath,
      input: { contractType: 'procurement', myRole: 'party_b', businessLines: ['procurement'] },
      snapshot: {
        schemaVersion: 1,
        reviewId,
        userKey: USER_KEY,
        source: 'enterprise',
        configVersion: 3,
        config: ctx.config,
        seedVersion: '2026.12.0',
        lawLibrary: { id: ctx.config.lawLibrary.id, version: ctx.config.lawLibrary.version, checksum: ctx.config.lawLibrary.checksum },
        lawSnapshotSource: 'bundled',
        knowledge: ctx.config.knowledge,
      },
      now: '2026-12-24T10:00:00.000Z',
    }));
    await writeFile(join(dirname(snapshotFile), 'result.json'), '{"schemaVersion":2,"secret":"RAW_RESULT_SECRET"}', 'utf8');

    renderSurface(ctx);
    await screen.findByTestId('dropzone');
    // 最近列表（真实 contractListReviews handler）展示该记录
    const row = await screen.findByTestId('recent-row');
    expect(row.textContent).toContain('合同.txt');
    fireEvent.click(screen.getByTestId('open-review'));
    const missing = await screen.findByTestId('result-missing');
    expect(missing.getAttribute('data-result-state')).toBe('invalid');
    expect(missing.textContent).toContain('审查结果无法读取');
    expect(document.body.textContent).not.toContain('RAW_RESULT_SECRET');
  });
});

