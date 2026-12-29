import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import { adaptContractConfig, buildConfigSummary } from '../shared/contract-review/config/platform-adapter.js';
import { CONTRACT_IPC_CHANNELS, type ContractConfigViewState, type PinnedConfigSnapshot } from '../shared/contract-review/types-config.js';
import { CONTRACT_REVIEW_PROGRESS_EVENT, type ContractReviewRunArgs } from '../shared/contract-review/runtime-types.js';
import { reviewConfigSnapshotPath, contractUserKey } from '../electron/main/contract-review/config-cache.js';
import {
  createReviewMeta,
  readDecisionsFile,
  readPinnedSnapshot,
  readReviewMeta,
  writeReviewMeta,
} from '../electron/main/contract-review/review-store.js';
import { runContractOrchestrator } from '../electron/main/contract-review/orchestrator.js';
import {
  deleteContractSessionOwnerRecord,
  writeContractSessionOwnerRecord,
} from '../electron/main/contract-review/session-owner-meta.js';
import { createContractRunRegistry } from '../electron/main/contract-review/run-registry.js';
import type { ContractReviewRuntime } from '../electron/main/contract-review/contract-ipc.js';
import { loadGoldenText, structureFromText } from './contract-fixture-helpers.js';

const mocks = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { mocks.handlers.set(channel, fn); } },
  shell: { openExternal: vi.fn(async () => undefined) },
}));

const { registerContractReviewIpc } = await import('../electron/main/contract-review/contract-ipc.js');

const FIXTURE_DIR = join(__dirname, 'fixtures', 'contract-review', 'config');
const ORIGIN = 'https://rag.corp.com';
const USER_A = contractUserKey(ORIGIN, { platformUserId: 'u-a', email: 'a@corp.com' });
const USER_B = contractUserKey(ORIGIN, { platformUserId: 'u-b', email: 'b@corp.com' });
const QUOTE = '合同总价为人民币壹佰贰拾万元整（¥1,000,000）。';
const NOW = () => 1766500000000;

let dir = '';
afterEach(async () => {
  mocks.handlers.clear();
  await removeTempTree(dir);
  dir = '';
});

function enterpriseConfig() {
  const fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, 'config-published-v3-ok.json'), 'utf8'));
  return adaptContractConfig(fixture.response.body.data);
}

function viewState(config: ReturnType<typeof enterpriseConfig>): ContractConfigViewState {
  return {
    phase: 'ready',
    source: 'enterprise',
    userKey: USER_A,
    active: { configVersion: 3, fetchedAt: '2026-12-24T10:00:00.000Z', stale: false, etagMatched: false },
    knowledge: {
      datasetIds: config.knowledge.datasetIds,
      datasets: config.knowledge.datasets,
      missingDatasetCount: config.knowledge.missingDatasetCount,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
    },
    lawLibrary: {
      configuredId: 'prc-contract-law', configuredVersion: '2026.12', configuredChecksum: 'a'.repeat(64),
      snapshotId: 'prc-contract-law', snapshotVersion: '2026.12', snapshotChecksum: 'a'.repeat(64),
      snapshotSource: 'bundled', versionAligned: true, snapshotValid: true,
    },
    configSummary: buildConfigSummary(config, 'enterprise'),
  };
}

function makeSnapshot(reviewId: string, userKey: string): PinnedConfigSnapshot {
  const config = enterpriseConfig();
  return {
    schemaVersion: 1,
    reviewId,
    userKey,
    source: 'enterprise',
    configVersion: 3,
    updatedAt: config.updatedAt,
    publishedAt: config.publishedAt,
    publishedBy: config.publishedBy,
    etag: '"cr-3-1a2b3c4d5e6f7081"',
    config,
    seedVersion: '2026.12.0',
    lawLibrary: { id: 'prc-contract-law', version: '2026.12', checksum: 'a'.repeat(64) },
    lawSnapshotSource: 'platform',
    knowledge: config.knowledge,
  };
}

interface SetupOpts {
  userKey?: string;
  scopeKey?: string;
  runMode?: 'real' | 'pending' | 'cancel-aware';
  ensureFreshImpl?: () => Promise<unknown>;
}

async function setup(opts: SetupOpts = {}) {
  let currentUserKey = opts.userKey ?? USER_A;
  let currentScopeKey = opts.scopeKey ?? USER_A;
  await writeContractSessionOwnerRecord(dir, { sessionId: 'sess-1', userKey: USER_A, scopeKey: USER_A });
  await writeContractSessionOwnerRecord(dir, { sessionId: 'sess-2', userKey: USER_A, scopeKey: USER_A });
  const config = enterpriseConfig();
  const goldenText = loadGoldenText('golden-software-01');
  const sessions = new Map<string, { id: string; profileId: string; workspacePath?: string }>([
    ['sess-1', { id: 'sess-1', profileId: 'contract-review', workspacePath: 'C:/ws' }],
    ['sess-2', { id: 'sess-2', profileId: 'contract-review', workspacePath: 'C:/ws2' }],
  ]);
  const sessionEntries = new Map<string, Record<string, Record<string, unknown>>>();
  const sentEvents: Array<{ channel: string; payload: unknown }> = [];
  const runArgs: ContractReviewRunArgs[] = [];
  const promptCalls: string[] = [];
  const ensureFresh = vi.fn(opts.ensureFreshImpl ?? (async () => viewState(config)));
  const pinForReview = vi.fn(async (reviewId: string) => {
    const snapshot = makeSnapshot(reviewId, currentUserKey);
    const file = reviewConfigSnapshotPath(dir, currentUserKey, reviewId);
    await import('node:fs/promises').then(({ mkdir }) => mkdir(join(file, '..'), { recursive: true }));
    await writeFile(file, JSON.stringify(snapshot), 'utf8');
    return snapshot;
  });
  const platform = {
    ticket: () => 'spk_ticket',
    contractAccount: () => ({ origin: ORIGIN, platformUserId: 'u-a', email: 'a@corp.com' }),
    knowledgeConnection: () => ({ baseUrl: ORIGIN, credential: 'spk_ticket' }),
    handleAuthFailure: vi.fn(),
    noteAccessDisabled: vi.fn(),
    contractRoles: () => [],
    contractServerBaseUrl: () => ORIGIN,
  };
  const configService = {
    getState: () => viewState(config),
    getActiveConfig: () => config,
    onChange: () => () => undefined,
    ensureFresh,
    refresh: vi.fn(),
    configUpdateNow: vi.fn(),
    pinForReview,
  };
  const pendingResolvers: Array<() => void> = [];
  const runtime: ContractReviewRuntime = {
    getSession: (sessionId) => sessions.get(sessionId) ?? null,
    currentUserKey: () => currentUserKey,
    scopeKey: () => currentScopeKey,
    assertDocumentAccess: async (_sessionId, documentPath) => documentPath.includes('bad')
      ? { ok: false, error: '没有权限读取该合同文档' }
      : { ok: true, path: documentPath },
    parseDocument: async (_sessionId, documentPath) => ({
      ok: true,
      structure: structureFromText(goldenText),
      fileName: documentPath.split(/[\\/]/).pop() ?? 'contract.txt',
      kind: 'txt',
      parserVersion: 'test-struct-v1',
    }),
    runReview: async (args) => {
      runArgs.push(args);
      if (opts.runMode === 'pending') {
        await new Promise<void>((resolve) => { pendingResolvers.push(resolve); });
        return;
      }
      await runContractOrchestrator({
        reviewId: args.reviewId,
        sessionId: args.sessionId,
        userKey: args.userKey,
        documentPath: args.documentPath,
        input: args.input,
        snapshot: args.snapshot,
        resume: args.resume === true,
        runId: args.runId,
        document: {
          structure: structureFromText(goldenText),
          fileName: args.documentPath.split(/[\\/]/).pop() ?? 'golden-software-01.txt',
          kind: 'txt',
          parserVersion: 'test-struct-v1',
        },
        ...(args.scopeKey ? { scopeKey: args.scopeKey } : {}),
      }, {
        dataDir: dir,
        sendPrompt: async (prompt) => {
          promptCalls.push(prompt);
          const payload = JSON.parse(prompt.slice('/skill:contract_review_group '.length));
          if (payload.group.category === 'payment') {
            const rule = payload.rules.find((r: any) => r.ruleId === 'pay-001');
            const cp = rule?.checkPoints?.[0];
            if (rule && cp) {
              return JSON.stringify({
                items: [{
                  ruleId: 'pay-001',
                  checkpointRef: cp.checkpointId,
                  quote: QUOTE,
                  rationale: '模型发现：金额大小写矛盾',
                  confidence: 0.85,
                }],
              });
            }
          }
          return '{"items":[]}';
        },
        emitProgress: (progress) => {
          sentEvents.push({ channel: CONTRACT_REVIEW_PROGRESS_EVENT, payload: { reviewId: args.reviewId, sessionId: args.sessionId, progress } });
        },
        appendSessionEntry: async (customType, data) => {
          await runtime.appendSessionEntry(args.sessionId, customType, data);
        },
        isCancelled: () => args.isCancelled?.() === true,
        now: () => new Date(NOW()).toISOString(),
        sleep: async () => undefined,
        retryDelayMs: 0,
      });
    },
    appendSessionEntry: async (sessionId, customType, data) => {
      const map = sessionEntries.get(sessionId) ?? {};
      map[customType] = data;
      sessionEntries.set(sessionId, map);
    },
    cancelSession: vi.fn(async () => undefined),
    readSessionCustomEntry: async (sessionId, customType) => sessionEntries.get(sessionId)?.[customType] ?? null,
    authorizeReviewDocument: vi.fn(),
  };
  const registry = createContractRunRegistry();
  const publishSessionTitle = vi.fn(async () => ({ ok: true }));
  registerContractReviewIpc({
    configService: configService as never,
    platform: platform as never,
    dataDir: dir,
    reviewRuntime: runtime,
    contractRunRegistry: registry,
    now: NOW,
    reviewEnsureFreshTimeoutMs: 200,
    publishSessionTitle,
    getWindow: () => ({ webContents: { send: (channel: string, payload: unknown) => { sentEvents.push({ channel, payload }); } } }),
  });
  return {
    runtime, registry, configService, ensureFresh, pinForReview, runArgs, promptCalls, sentEvents, sessionEntries,
    pendingResolvers, publishSessionTitle,
    setIdentity: (userKey: string, scopeKey: string) => { currentUserKey = userKey; currentScopeKey = scopeKey; },
  };
}

function handler(channel: string) {
  const fn = mocks.handlers.get(channel);
  if (!fn) throw new Error(`missing handler ${channel}`);
  return fn;
}

async function invokeStart(req: unknown): Promise<any> {
  return await handler(CONTRACT_IPC_CHANNELS.startReview)({}, req) as any;
}

describe('contract review IPC (B13/B15/R4/R6 + decisions)', () => {
  it('startReview order: reviewId -> ensureFresh(forceAcl) -> pinForReview -> meta/owner -> orchestrator (no double reviewId); get/save/list integration', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-review-ipc-'));
    const ctx = await setup();
    const started = await invokeStart({
      sessionId: 'sess-1',
      documentPath: 'C:/ws/golden-software-01.txt',
      input: { contractType: 'software', myRole: 'party_b', businessLines: ['software'] },
    });
    expect(started.ok).toBe(true);
    const reviewId = started.reviewId as string;
    expect(reviewId).toMatch(/^rv_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(started.sessionId).toBe('sess-1');
    expect(started.resumed).toBe(false);
    expect(ctx.ensureFresh).toHaveBeenCalledWith({ forceAcl: true, reason: 'start-review' });
    expect(ctx.pinForReview).toHaveBeenCalledTimes(1);
    expect(ctx.pinForReview).toHaveBeenCalledWith(reviewId);
    expect(ctx.runArgs).toHaveLength(1);
    expect(ctx.runArgs[0]).toMatchObject({ reviewId, sessionId: 'sess-1', userKey: USER_A, resume: false });
    expect(ctx.runArgs[0]!.snapshot.reviewId).toBe(reviewId);
    expect(ctx.sessionEntries.get('sess-1')?.contract_owner).toMatchObject({ reviewId, sessionId: 'sess-1', userKey: USER_A, scopeKey: USER_A });

    const meta = await readReviewMeta(dir, USER_A, reviewId);
    expect(meta.ok).toBe(true);
    if (meta.ok) {
      expect(meta.meta).toMatchObject({
        reviewId, sessionId: 'sess-1', userKey: USER_A, documentPath: 'C:/ws/golden-software-01.txt',
        input: { contractType: 'software', myRole: 'party_b', businessLines: ['software'] },
        configVersion: 3, configSource: 'enterprise', status: 'running',
      });
      expect(meta.meta.owner).toEqual({ userKey: USER_A, sessionId: 'sess-1' });
    }
    const snapshotFile = await readFile(reviewConfigSnapshotPath(dir, USER_A, reviewId), 'utf8');
    expect(JSON.parse(snapshotFile)).toMatchObject({ reviewId, userKey: USER_A, source: 'enterprise', configVersion: 3 });

    await ctx.registry.wait({ reviewId });
    expect(ctx.promptCalls.length).toBeGreaterThan(0);
    expect(ctx.sentEvents.some((event) => event.channel === CONTRACT_REVIEW_PROGRESS_EVENT)).toBe(true);

    const fetched = await handler(CONTRACT_IPC_CHANNELS.getReview)({}, { sessionId: 'sess-1', reviewId }) as any;
    expect(fetched.ok).toBe(true);
    // owner/meta 校验通过后恢复 review 文档授权（TTL 过期后的历史预览）
    expect(ctx.runtime.authorizeReviewDocument).toHaveBeenCalledWith('sess-1', 'C:/ws/golden-software-01.txt');
    expect(fetched.resultState).toBe('completed');
    expect(fetched.result.schemaVersion).toBe(2);
    expect(fetched.result.reviewId).toBe(reviewId);
    expect(fetched.progress.status).toBe('completed');
    expect(fetched.meta.status).toBe('completed');
    expect(fetched.decisions).toBeTruthy();
    expect(Object.keys(fetched.decisions.decisions)).toHaveLength(fetched.result.items.length);
    expect(fetched.decisions.decisions[fetched.result.items[0].reviewPointId].needsLegal).toBe(fetched.result.items[0].legalConfirmDefault);
    expect(fetched.summary.total).toBe(fetched.result.items.length);
    expect((await readDecisionsFile(dir, USER_A, reviewId)).file?.digest).toBe(fetched.decisions.digest);

    // Save decision: accept (idempotent), needs_legal toggle, use_fallback, edit_text empty reject, reset
    const items = fetched.result.items as any[];
    const target = items.find((item) => item.fallbackTexts?.some((f: any) => f.tier === 'concede')) ?? items[0];
    expect(target).toBeTruthy();
    const acceptReq = { sessionId: 'sess-1', reviewId, reviewPointId: target.reviewPointId, action: 'accept' };
    const accepted = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, acceptReq) as any;
    expect(accepted.ok).toBe(true);
    expect(accepted.changed).toBe(true);
    expect(accepted.decision.status).toBe('accepted');
    const entriesAfterFirst = JSON.stringify(ctx.sessionEntries.get('sess-1'));
    const repeated = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, acceptReq) as any;
    expect(repeated.ok).toBe(true);
    expect(repeated.changed).toBe(false);
    expect(JSON.stringify(ctx.sessionEntries.get('sess-1'))).toBe(entriesAfterFirst);

    const marked = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, {
      sessionId: 'sess-1', reviewId, reviewPointId: target.reviewPointId, action: 'needs_legal', needsLegal: true,
    }) as any;
    expect(marked.ok).toBe(true);
    expect(marked.decision.needsLegal).toBe(true);
    expect(marked.summary.needsLegal).toBe(fetched.summary.needsLegal + 1);

    if (target.fallbackTexts.some((f: any) => f.tier === 'concede')) {
      const fallback = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, {
        sessionId: 'sess-1', reviewId, reviewPointId: target.reviewPointId, action: 'use_fallback',
      }) as any;
      expect(fallback.ok).toBe(true);
      expect(fallback.decision.chosenTier).toBe('concede');
      expect(fallback.decision.finalText).toBe(target.fallbackTexts.find((f: any) => f.tier === 'concede').text);
    }
    const emptyEdit = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, {
      sessionId: 'sess-1', reviewId, reviewPointId: target.reviewPointId, action: 'edit_text', finalText: '   ',
    }) as any;
    expect(emptyEdit.ok).toBe(false);
    expect(emptyEdit.error.code).toBe('EMPTY_FINAL_TEXT');
    const validEdit = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, {
      sessionId: 'sess-1', reviewId, reviewPointId: target.reviewPointId, action: 'edit_text', finalText: '用户修改后的改法',
    }) as any;
    expect(validEdit.ok).toBe(true);
    expect(validEdit.decision.edited).toBe(true);
    expect(validEdit.decision.finalText).toBe('用户修改后的改法');
    const reset = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, {
      sessionId: 'sess-1', reviewId, reviewPointId: target.reviewPointId, action: 'reset',
    }) as any;
    expect(reset.ok).toBe(true);
    expect(reset.decision.status).toBe('pending');

    // listReviews only current userKey
    const listed = await handler(CONTRACT_IPC_CHANNELS.listReviews)({}) as any;
    expect(listed.ok).toBe(true);
    expect(listed.reviews.map((r: any) => r.reviewId)).toEqual([reviewId]);
    expect(listed.reviews[0]).toMatchObject({ status: 'completed', fileName: 'golden-software-01.txt', configVersion: 3 });

    // cross-account: user B cannot list/get/save session A's review
    ctx.setIdentity(USER_B, USER_B);
    const listB = await handler(CONTRACT_IPC_CHANNELS.listReviews)({}) as any;
    expect(listB.reviews).toEqual([]);
    const getB = await handler(CONTRACT_IPC_CHANNELS.getReview)({}, { sessionId: 'sess-1', reviewId }) as any;
    expect(getB.ok).toBe(false);
    const saveB = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, acceptReq) as any;
    expect(saveB.ok).toBe(false);
    ctx.setIdentity(USER_A, USER_A);
    // cross-session mismatch rejected
    const crossSession = await handler(CONTRACT_IPC_CHANNELS.getReview)({}, { sessionId: 'sess-2', reviewId }) as any;
    expect(crossSession.ok).toBe(false);
    const saveCrossSession = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, { ...acceptReq, sessionId: 'sess-2' }) as any;
    expect(saveCrossSession.ok).toBe(false);
    // invalid reviewId path traversal rejected
    const traversal = await handler(CONTRACT_IPC_CHANNELS.getReview)({}, { sessionId: 'sess-1', reviewId: '../../x' }) as any;
    expect(traversal.ok).toBe(false);
    const traversalSave = await handler(CONTRACT_IPC_CHANNELS.saveDecision)({}, { ...acceptReq, reviewId: '../../x' }) as any;
    expect(traversalSave.ok).toBe(false);
  }, 30000);

  it('startReview publishes contract session title from document fileName via domain layer (idempotent)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-review-ipc-'));
    const ctx = await setup({ runMode: 'pending' });
    const started = await invokeStart({
      sessionId: 'sess-1',
      documentPath: 'C:/ws/采购合同（2026）.pdf',
      input: { contractType: 'procurement' },
    });
    expect(started.ok).toBe(true);
    expect(ctx.publishSessionTitle).toHaveBeenCalledWith('sess-1', '采购合同（2026）.pdf', 'agent');
    // preflight 之前已发布过同一标题时 startReview 不重复写
    ctx.publishSessionTitle.mockClear();
    await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/采购合同（2026）.pdf', source: 'chooser',
    });
    expect(ctx.publishSessionTitle).not.toHaveBeenCalled();
    ctx.pendingResolvers.forEach((resolve) => resolve());
    await ctx.registry.wait({ reviewId: started.reviewId });
  });

  it('ensureFresh outer timeout does not block pin/orchestrator; forceAcl is always requested', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-review-ipc-'));
    const ctx = await setup({ ensureFreshImpl: () => new Promise(() => { /* never resolves */ }), runMode: 'pending' });
    const started = await invokeStart({
      sessionId: 'sess-1', documentPath: 'C:/ws/golden-software-01.txt', input: { contractType: 'software' },
    });
    expect(started.ok).toBe(true);
    expect(ctx.ensureFresh).toHaveBeenCalledWith({ forceAcl: true, reason: 'start-review' });
    expect(ctx.pinForReview).toHaveBeenCalledTimes(1);
    expect(ctx.runArgs).toHaveLength(1);
    // finish pending run
    ctx.pendingResolvers.forEach((resolve) => resolve());
    await ctx.registry.wait({ reviewId: started.reviewId });
  });

  it('concurrent double start is single-flight (only one pin/run)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-review-ipc-'));
    const ctx = await setup({ runMode: 'pending' });
    const [a, b] = await Promise.all([
      invokeStart({ sessionId: 'sess-1', documentPath: 'C:/ws/golden-software-01.txt', input: {} }),
      invokeStart({ sessionId: 'sess-1', documentPath: 'C:/ws/golden-software-01.txt', input: {} }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const failed = a.ok ? b : a;
    expect(failed.ok).toBe(false);
    expect(failed.error.code).toBe('REVIEW_IN_PROGRESS');
    expect(ctx.pinForReview).toHaveBeenCalledTimes(1);
    expect(ctx.runArgs).toHaveLength(1);
    ctx.pendingResolvers.forEach((resolve) => resolve());
    await ctx.registry.wait({ reviewId: (a.ok ? a : b).reviewId });
  });

  it('resume uses original reviewId/snapshot without ensureFresh/pin/new reviewId; missing/corrupt snapshot is human-readable and creates nothing', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-review-ipc-'));
    const ctx = await setup();
    const started = await invokeStart({
      sessionId: 'sess-1', documentPath: 'C:/ws/golden-software-01.txt', input: { contractType: 'software', myRole: 'party_b', businessLines: ['software'] },
    });
    const reviewId = started.reviewId as string;
    await ctx.registry.wait({ reviewId });
    const snapshotPath = reviewConfigSnapshotPath(dir, USER_A, reviewId);
    const snapshotBytesBefore = await readFile(snapshotPath, 'utf8');
    const ensureCountBefore = ctx.ensureFresh.mock.calls.length;
    const pinCountBefore = ctx.pinForReview.mock.calls.length;
    const runCountBefore = ctx.runArgs.length;

    (ctx.runtime.authorizeReviewDocument as ReturnType<typeof vi.fn>).mockClear();
    const resumed = await invokeStart({ sessionId: 'sess-1', resume: true, reviewId, input: {} });
    expect(resumed.ok).toBe(true);
    expect(ctx.runtime.authorizeReviewDocument).toHaveBeenCalledWith('sess-1', 'C:/ws/golden-software-01.txt');
    expect(resumed.reviewId).toBe(reviewId);
    expect(resumed.resumed).toBe(true);
    expect(ctx.ensureFresh.mock.calls.length).toBe(ensureCountBefore);
    expect(ctx.pinForReview.mock.calls.length).toBe(pinCountBefore);
    expect(ctx.runArgs.length).toBe(runCountBefore + 1);
    expect(ctx.runArgs[runCountBefore]).toMatchObject({ reviewId, sessionId: 'sess-1', resume: true });
    await ctx.registry.wait({ reviewId });
    expect(await readFile(snapshotPath, 'utf8')).toBe(snapshotBytesBefore);
    expect((await readPinnedSnapshot(dir, USER_A, reviewId)).ok).toBe(true);

    // cross-session resume rejected
    const crossSession = await invokeStart({ sessionId: 'sess-2', resume: true, reviewId, input: {} });
    expect(crossSession.ok).toBe(false);
    expect(crossSession.error.code).toBe('FORBIDDEN');
    // invalid/traversal reviewId rejected
    const badId = await invokeStart({ sessionId: 'sess-1', resume: true, reviewId: '../../etc', input: {} });
    expect(badId.ok).toBe(false);
    expect(badId.error.code).toBe('INVALID_REVIEW_ID');

    // missing snapshot -> human-readable error, no new dir/pin
    const reviewId2 = 'rv_22222222-2222-4222-8222-222222222222';
    const meta2 = createReviewMeta({
      reviewId: reviewId2, sessionId: 'sess-1', userKey: USER_A, scopeKey: USER_A,
      documentPath: 'C:/ws/golden-software-01.txt', input: {}, snapshot: makeSnapshot(reviewId2, USER_A),
    });
    await writeReviewMeta(dir, USER_A, meta2);
    const missing = await invokeStart({ sessionId: 'sess-1', resume: true, reviewId: reviewId2, input: {} });
    expect(missing.ok).toBe(false);
    expect(missing.error.message).toContain('配置快照缺失');
    expect(ctx.pinForReview.mock.calls.length).toBe(pinCountBefore);
    expect(ctx.runArgs.length).toBe(runCountBefore + 1);

    // corrupt snapshot -> readable error
    const reviewId3 = 'rv_33333333-3333-4333-8333-333333333333';
    const meta3 = createReviewMeta({
      reviewId: reviewId3, sessionId: 'sess-1', userKey: USER_A, scopeKey: USER_A,
      documentPath: 'C:/ws/golden-software-01.txt', input: {}, snapshot: makeSnapshot(reviewId3, USER_A),
    });
    await writeReviewMeta(dir, USER_A, meta3);
    await writeFile(reviewConfigSnapshotPath(dir, USER_A, reviewId3), '{broken', 'utf8');
    const corrupt = await invokeStart({ sessionId: 'sess-1', resume: true, reviewId: reviewId3, input: {} });
    expect(corrupt.ok).toBe(false);
    expect(corrupt.error.message).toContain('配置快照已损坏');
    expect(ctx.ensureFresh.mock.calls.length).toBe(ensureCountBefore);
  }, 30000);

  it('owner record fills preflight/startReview before review meta; mismatched or missing owner is fail-closed in logged-in scope', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-review-ipc-'));
    const ctx = await setup();
    const preflight = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/contract.txt',
    }) as any;
    expect(preflight).toMatchObject({ contractType: 'software' });

    await writeContractSessionOwnerRecord(dir, { sessionId: 'sess-1', userKey: USER_B, scopeKey: USER_B });
    await expect(Promise.resolve().then(() => handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/contract.txt',
    }))).rejects.toThrow(/无权访问该会话/);
    const blocked = await invokeStart({ sessionId: 'sess-1', documentPath: 'C:/ws/contract.txt', input: {} });
    expect(blocked.ok).toBe(false);
    expect(blocked.error.code).toBe('FORBIDDEN');
    expect(ctx.pinForReview).not.toHaveBeenCalled();
    expect(ctx.runArgs).toHaveLength(0);

    await deleteContractSessionOwnerRecord(dir, 'sess-1');
    const blockedNoOwner = await invokeStart({ sessionId: 'sess-1', documentPath: 'C:/ws/contract.txt', input: {} });
    expect(blockedNoOwner.ok).toBe(false);
    expect(blockedNoOwner.error.code).toBe('FORBIDDEN');
  });

  it('cancel marks registry cancelled and calls abort; progress running with no active run is marked cancelled', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-review-ipc-'));
    const ctx = await setup({ runMode: 'pending' });
    const started = await invokeStart({ sessionId: 'sess-1', documentPath: 'C:/ws/golden-software-01.txt', input: {} });
    const reviewId = started.reviewId as string;
    const cancelled = await handler(CONTRACT_IPC_CHANNELS.cancelReview)({}, { sessionId: 'sess-1', reviewId }) as any;
    expect(cancelled.ok).toBe(true);
    expect(cancelled.cancelled).toBe(true);
    expect(ctx.runtime.cancelSession).toHaveBeenCalledWith('sess-1');
    expect(ctx.runArgs[0]!.isCancelled?.()).toBe(true);
    ctx.pendingResolvers.forEach((resolve) => resolve());
    await ctx.registry.wait({ reviewId });

    // cross-session cancel rejected
    const cross = await handler(CONTRACT_IPC_CHANNELS.cancelReview)({}, { sessionId: 'sess-2', reviewId }) as any;
    expect(cross.ok).toBe(false);
  });
});
