import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import { adaptContractConfig, buildConfigSummary } from '../shared/contract-review/config/platform-adapter.js';
import { CONTRACT_IPC_CHANNELS, type ContractConfigViewState } from '../shared/contract-review/types-config.js';
import { localContractUserKey } from '../electron/main/contract-review/review-store.js';
import {
  grantDocumentPathFromDrop,
  readGrantedDocumentBytes,
  resetGrantedDocumentPaths,
} from '../electron/main/document-bytes.js';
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
  resetGrantedDocumentPaths();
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

function setup(
  config: ReturnType<typeof enterpriseConfig> | null = enterpriseConfig(),
  runtimeOverrides: Partial<ContractReviewRuntime> = {},
  contextOverrides: { publishSessionTitle?: (sessionId: string, title: string, source?: 'user' | 'agent') => Promise<{ ok?: boolean; reason?: string }>; logDiagnostic?: (...args: unknown[]) => void } = {},
) {
  const ensureFresh = vi.fn(async () => viewState(config));
  const pinForReview = vi.fn();
  const publishSessionTitle = vi.fn(contextOverrides.publishSessionTitle ?? (async () => ({ ok: true })));
  const logDiagnostic = vi.fn(contextOverrides.logDiagnostic ?? (() => undefined));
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
    publishSessionTitle,
    logDiagnostic,
  });
  return { ensureFresh, pinForReview, runtime, configService, publishSessionTitle, logDiagnostic };
}

function handler(channel: string) {
  const fn = mocks.handlers.get(channel);
  if (!fn) throw new Error(`missing handler ${channel}`);
  return fn;
}

describe('contractPreflight IPC (R3/R6)', () => {
  it('returns detected contractType/myRole/checklist preview without leaking rule full text/clauses/etag/ticket', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-'));
    const setupResult = setup();
    const { ensureFresh, pinForReview } = setupResult;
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
    // 领域层发布标题（不依赖 surface），同文件重复 preflight 幂等
    expect(setupResult.publishSessionTitle).toHaveBeenCalledWith('sess-1', 'golden-software-01.txt', 'agent');
    await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1',
      documentPath: 'C:/ws/contract.txt',
    });
    expect(setupResult.publishSessionTitle).toHaveBeenCalledTimes(1);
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

  it('returns structured document error, logs diagnostics without content, and publishes locked-safe title', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-'));
    const setupResult = setup(enterpriseConfig(), {
      assertDocumentAccess: async () => ({
        ok: false as const,
        error: '文件尚未下载到本地，请在 OneDrive 中设为「始终保留在此设备上」或下载完成后重试',
        code: 'DOCUMENT_CLOUD_NOT_LOCAL',
        fsCode: 'EBUSY',
        errno: -16,
      }),
    });
    const result = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1',
      documentPath: 'D:/OneDrive/项目/采购合同.pdf',
      source: 'drop',
    }) as any;
    expect(result).toMatchObject({ ok: false, error: { code: 'DOCUMENT_CLOUD_NOT_LOCAL' } });
    expect(result.error.message).toContain('尚未下载到本地');
    expect(setupResult.logDiagnostic).toHaveBeenCalledWith('warn', 'contract preflight failed', expect.objectContaining({
      code: 'DOCUMENT_CLOUD_NOT_LOCAL',
      fileName: '采购合同.pdf',
      extension: '.pdf',
      source: 'drop',
      errorCode: 'EBUSY',
    }));
    const logged = JSON.stringify(setupResult.logDiagnostic.mock.calls);
    expect(logged).not.toContain('OneDrive/项目');
    expect(logged).not.toContain('%PDF');

    // parse 失败同样结构化 + 诊断日志
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-'));
    const parseCtx = setup(enterpriseConfig(), {
      parseDocument: async () => ({ ok: false, error: '合同文档解析失败', code: 'DOCUMENT_PARSE_FAILED', parseCode: 'OCR_FAILED' }),
    });
    const parseRes = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/合同.docx', source: 'chooser',
    }) as any;
    expect(parseRes).toMatchObject({ ok: false, error: { code: 'DOCUMENT_PARSE_FAILED' } });
    expect(parseCtx.logDiagnostic).toHaveBeenCalledWith('warn', 'contract preflight failed', expect.objectContaining({
      code: 'DOCUMENT_PARSE_FAILED', fileName: '合同.docx', extension: '.docx', source: 'chooser', errorCode: 'OCR_FAILED',
    }));

    // 锁定标题不阻断 preflight
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-'));
    setup(enterpriseConfig(), {}, { publishSessionTitle: async () => ({ ok: false, reason: 'locked' }) });
    const locked = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/contract.txt',
    }) as any;
    expect(locked.contractType).toBe('software');
  });

  it('drop 未授权必 denied；主进程校验授权后 preflight 成功；任意路径/非法扩展名授权被拒', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-drop-'));
    const allowed = join(dir, '合同（中文路径）.pdf');
    const arbitrary = join(dir, 'other.pdf');
    const missing = join(dir, 'missing.pdf');
    const badExt = join(dir, 'tool.exe');
    await writeFile(allowed, '%PDF-1.4');
    await writeFile(arbitrary, '%PDF-1.4');
    await writeFile(badExt, 'MZ');
    const parsedText = loadGoldenText('golden-software-01');
    setup(enterpriseConfig(), {
      assertDocumentAccess: async (_sessionId, documentPath) => {
        const res = await readGrantedDocumentBytes(documentPath, {});
        if ('error' in res) {
          const payload = (await import('../shared/contract-review/document-errors.js')).documentPreflightError(res);
          return { ok: false as const, error: payload.message, code: payload.code, ...(payload.fsCode ? { fsCode: payload.fsCode } : {}) };
        }
        return { ok: true as const, path: documentPath };
      },
      parseDocument: async () => ({
        ok: true as const, structure: structureFromText(parsedText), fileName: '合同（中文路径）.pdf', kind: 'pdf' as const, parserVersion: 'test-struct-v1',
      }),
    });

    const denied = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: allowed, source: 'drop',
    }) as any;
    expect(denied).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
    expect(denied.error.message).toContain('没有权限');

    await expect(grantDocumentPathFromDrop(missing)).resolves.toMatchObject({ ok: false, error: { code: 'DOCUMENT_MISSING' } });
    await expect(grantDocumentPathFromDrop(badExt)).resolves.toMatchObject({ ok: false, error: { code: 'DOCUMENT_UNSUPPORTED' } });
    await expect(grantDocumentPathFromDrop(arbitrary)).resolves.toMatchObject({ ok: true });
    await expect(readGrantedDocumentBytes(arbitrary, {})).resolves.toMatchObject({ kind: 'pdf' });
    const stillDenied = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: allowed, source: 'drop',
    }) as any;
    expect(stillDenied).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });

    await expect(grantDocumentPathFromDrop(allowed)).resolves.toMatchObject({ ok: true });
    const ok = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: allowed, source: 'drop',
    }) as any;
    expect(ok.contractType).toBe('software');
  });

  it('returns human-readable error for unauthorized path and still rejects invalid session/input', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-preflight-'));
    setup(enterpriseConfig());
    const denied = await handler(CONTRACT_IPC_CHANNELS.preflight)({}, {
      sessionId: 'sess-1', documentPath: 'C:/ws/bad.txt',
    }) as any;
    expect(denied).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
    expect(denied.error.message).toContain('没有权限读取该合同文档');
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
