import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import { adaptContractConfig, buildConfigSummary } from '../shared/contract-review/config/platform-adapter.js';
import { CONTRACT_IPC_CHANNELS, type ContractConfigViewState } from '../shared/contract-review/types-config.js';
import { localContractUserKey } from '../electron/main/contract-review/review-store.js';
import type { ContractReviewRuntime } from '../electron/main/contract-review/contract-ipc.js';
import { loadGoldenText, structureFromText } from './contract-fixture-helpers.js';

const mocks = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => { mocks.handlers.set(channel, fn); },
  },
  shell: { openExternal: vi.fn(async () => undefined) },
}));

const { registerContractReviewIpc } = await import('../electron/main/contract-review/contract-ipc.js');

const FIXTURE_DIR = join(__dirname, 'fixtures', 'contract-review', 'config');
const USER_KEY = localContractUserKey();
const ORIGIN = 'https://rag.corp.com';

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

function viewState(config: ReturnType<typeof enterpriseConfig> | null): ContractConfigViewState {
  return {
    phase: 'ready',
    source: config ? 'enterprise' : 'builtin',
    userKey: USER_KEY,
    ...(config ? { active: { configVersion: 3, fetchedAt: '2026-12-24T10:00:00.000Z', stale: false, etagMatched: false } } : {}),
    knowledge: {
      datasetIds: config?.knowledge.datasetIds ?? [],
      datasets: config?.knowledge.datasets ?? [],
      missingDatasetCount: config?.knowledge.missingDatasetCount ?? 0,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
    },
    lawLibrary: {
      configuredId: 'prc-contract-law', configuredVersion: '2026.12', configuredChecksum: 'a'.repeat(64),
      snapshotId: 'prc-contract-law', snapshotVersion: '2026.12', snapshotChecksum: 'a'.repeat(64),
      snapshotSource: 'bundled', versionAligned: true, snapshotValid: true,
    },
    configSummary: config
      ? buildConfigSummary(config, 'enterprise')
      : buildConfigSummary(null, 'builtin'),
  };
}

function setup(config: ReturnType<typeof enterpriseConfig> | null = enterpriseConfig(), runtimeOverrides: Partial<ContractReviewRuntime> = {}) {
  const ensureFresh = vi.fn(async () => viewState(config));
  const pinForReview = vi.fn();
  const platform = {
    ticket: () => 'spk_ticket',
    contractAccount: () => ({ origin: ORIGIN, platformUserId: 'u-1', email: 'a@corp.com' }),
    knowledgeConnection: () => ({ baseUrl: ORIGIN, credential: 'spk_ticket' }),
    handleAuthFailure: vi.fn(),
    noteAccessDisabled: vi.fn(),
    contractRoles: () => ['admin'],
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
  const parsedText = loadGoldenText('golden-software-01');
  const runtime: ContractReviewRuntime = {
    getSession: (sessionId) => sessionId === 'sess-1' ? { id: 'sess-1', profileId: 'contract-review', workspacePath: 'C:/ws' } : null,
    currentUserKey: () => USER_KEY,
    scopeKey: () => 'local',
    assertDocumentAccess: async (_sessionId, documentPath) => documentPath.includes('bad')
      ? { ok: false, error: '没有权限读取该合同文档' }
      : { ok: true, path: documentPath },
    parseDocument: async (_sessionId, documentPath) => ({
      ok: true,
      structure: structureFromText(parsedText),
      fileName: 'golden-software-01.txt',
      kind: 'txt',
      parserVersion: 'test-struct-v1',
    }),
    runReview: vi.fn(async () => undefined),
    appendSessionEntry: vi.fn(async () => undefined),
    cancelSession: vi.fn(async () => undefined),
    ...runtimeOverrides,
  };
  registerContractReviewIpc({
    configService: configService as never,
    platform: platform as never,
    dataDir: dir,
    reviewRuntime: runtime,
    now: () => 1766500000000,
  });
  return { ensureFresh, pinForReview, runtime, configService };
}

function handler(channel: string) {
  const fn = mocks.handlers.get(channel);
  if (!fn) throw new Error(`missing handler ${channel}`);
  return fn;
}

describe('contractPreflight IPC (R3/R6)', () => {
  it('returns detected contractType/myRole/checklist preview without leaking rule full text/clauses/etag/ticket', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-'));
    const { ensureFresh, pinForReview } = setup();
    const result = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1',
      documentPath: 'C:/ws/contract.txt',
    }) as any;
    expect(result.contractType).toBe('software');
    expect(result.contractTypeSource).toBe('detected');
    expect(result.contractTypeConfidence).toBeGreaterThan(0.5);
    expect(result.myRole).toBe('party_b');
    expect(result.myRoleLabel).toBe('乙方');
    expect(result.checklistPreview).toMatchObject({ checklistLabel: '辰普森标准清单 v3' });
    expect(result.checklistPreview.effectiveRuleIds).toContain('pay-001');
    expect(result.checklistPreview.enabledCount).toBe(1);
    expect(result.checklistPreview.byCategory.payment).toBe(1);
    expect(result.templateSummary).toMatchObject({ templateAccess: 'ok', lockedCount: 2, fillableCount: 2 });
    const serialized = JSON.stringify(result);
    // 不泄漏规则全文/revisions/clauses/etag/票/服务端 message
    const config = enterpriseConfig();
    expect(serialized).not.toContain(config.reviewRules[0]!.title);
    expect(serialized).not.toContain(config.reviewRules[0]!.revisions.a.slice(0, 12));
    expect(serialized).not.toContain('甲方、乙方的全称、统一社会信用代码');
    expect(serialized).not.toContain('cr-3-');
    expect(serialized).not.toContain('spk_ticket');
    expect(serialized).not.toContain('reviewRules');
    // preflight 不创建 review/pin
    expect(ensureFresh).not.toHaveBeenCalled();
    expect(pinForReview).not.toHaveBeenCalled();
  });

  it('builtin mode uses default party_b/empty company and draftInput reassembles preview (contractType/myRole/businessLines)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-'));
    setup(null);
    const base = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1',
      documentPath: 'C:/ws/contract.txt',
    }) as any;
    expect(base.checklistPreview.checklistLabel).toBe('通用内置清单');
    expect(base.checklistPreview.effectiveRuleIds).not.toContain('software-001');
    expect(base.myRole).toBe('party_b');

    const draft = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1',
      documentPath: 'C:/ws/contract.txt',
      draftInput: { contractType: 'software', myRole: 'party_a', businessLines: ['software'] },
    }) as any;
    expect(draft.contractType).toBe('software');
    expect(draft.myRole).toBe('party_a');
    expect(draft.myRoleLabel).toBe('甲方');
    expect(draft.businessLines).toEqual(['software']);
    expect(draft.checklistPreview.effectiveRuleIds).toContain('software-001');
    // 未选业务线时专项规则不运行
    const noSpecial = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1',
      documentPath: 'C:/ws/contract.txt',
      draftInput: { contractType: 'software', myRole: 'party_b', businessLines: [] },
    }) as any;
    expect(noSpecial.checklistPreview.effectiveRuleIds).not.toContain('software-001');
  });

  it('rejects unauthorized document path, wrong session, owner mismatch, and invalid draftInput with human-readable errors', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-'));
    setup(enterpriseConfig());
    await expect(handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/bad.txt',
    })).rejects.toThrow('没有权限读取该合同文档');
    await expect(handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'missing-session', documentPath: 'C:/ws/contract.txt',
    })).rejects.toThrow(/会话不存在/);
    await expect(handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/contract.txt', draftInput: { contractType: 'unknown-type' },
    })).rejects.toThrow(/合同类型无效/);

    // owner mismatch（session custom owner 指向别的账号）
    setup(enterpriseConfig(), {
      readSessionCustomEntry: async () => ({ scopeKey: 'other-scope', userKey: 'f'.repeat(16) }),
    });
    await expect(handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/contract.txt',
    })).rejects.toThrow(/无权访问该会话/);

    // 非合同审核 profile 会话
    setup(enterpriseConfig(), {
      getSession: () => ({ id: 'sess-1', profileId: 'general', workspacePath: 'C:/ws' }),
    });
    await expect(handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/contract.txt',
    })).rejects.toThrow(/不属于合同审核智能体/);
  });
});
