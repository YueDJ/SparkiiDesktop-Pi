import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { evaluatePolicy, ApprovalGate, AuditStore, TaskGrantRegistry, type TaskGrant } from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import { loadProfile } from '@sparkii/config';
import type { AppSettings } from '../electron/main/settings.js';
import {
  createActionNormalizer,
  mergeToolDescriptors,
  DEFAULT_TOOL_DESCRIPTORS,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
} from '../electron/main/security/action-normalizer.js';
import { fetchAndCacheDocument, SAFE_CACHE_EXTENSIONS } from '../electron/main/rag-open.js';
import { P0B_UNIFIED_TOOLS } from '../electron/main/security/p0b-rollout.js';
import { createConnectorActionExecutor } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { validateApproval } from '../electron/main/security/approval-settlement.js';
import { buildOldFileSummaryLines } from '../electron/main/security/approval-preview.js';

const grant: TaskGrant = {
  taskId: 't1', sessionId: 's1', agentId: 'knowledge-qa', profileId: 'knowledge-qa', actorId: 'u1',
  unattended: false, planMode: 'execute', permissionMode: 'ask',
  workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch',
  networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999,
};
const probe = {
  inspect: async (p: string) => ({
    displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p,
    isDirectory: false, isReparsePoint: false, exists: false,
  }),
  isSameOrDescendant: async (root: string, target: string) => {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const t = target.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return t === r || t.startsWith(`${r}/`);
  },
  isSameObject: async (left: string, right: string) => left.toLowerCase() === right.toLowerCase(),
} as any;
const memoryCallbacks = {
  resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line,
  containsValue: () => false, recordPreviewDrop: () => {},
};
const tmpDirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tmpDirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('P0b-A4/A10 knowledge-qa', () => {
  it('knowledge fetch document rag-cache write stays allow without high-risk ask', async () => {
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks,
    });
    const action = await normalizer.normalize(
      { requestId: 'r1', toolName: 'knowledge.fetch_document', args: { datasetId: 'ds', documentId: 'doc1', fileName: 'a.pdf' } },
      grant,
    );
    expect(action.resources).toEqual([{ kind: 'connector', value: 'knowledge.fetch_document', scope: 'external' }]);
    expect(evaluatePolicy({
      action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true,
    })).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    expect(P0B_UNIFIED_TOOLS.has('knowledge.fetch_document')).toBe(true);
    expect(P0B_UNIFIED_TOOLS.has('knowledge.search')).toBe(true);
  });

  it('rag-cache path guard rejects traversal/unsafe extension and keeps writes inside cacheDir', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'p0b-rag-'));
    tmpDirs.push(cacheDir);
    const client = { fetchDocument: vi.fn(async () => new Uint8Array([1, 2, 3])) };
    const ok = await fetchAndCacheDocument({ client, cacheDir, datasetId: '..\\..\\escape', documentId: '../bad', fileName: 'safe.PDF' });
    expect(relative(cacheDir, ok.path).startsWith('..')).toBe(false);
    expect(ok.path.toLowerCase().endsWith('.pdf')).toBe(true);
    expect(SAFE_CACHE_EXTENSIONS.has('.pdf')).toBe(true);
    const badExt = await fetchAndCacheDocument({ client, cacheDir, datasetId: 'ds', documentId: 'doc1', fileName: 'evil.exe' });
    expect(badExt.path.endsWith('.exe')).toBe(false);
    expect(relative(cacheDir, badExt.path).startsWith('..')).toBe(false);
    expect(existsSync(badExt.path)).toBe(true);
    // legacy 扁平路径：写入 .env 旧文件；请求同名安全扩展时不得返回 .env，也不允许写出 cacheDir
    writeFileSync(join(cacheDir, 'secret.env'), 'OLD-SECRET');
    const req = await fetchAndCacheDocument({ client, cacheDir, datasetId: 'ds', documentId: 'secret', fileName: 'secret.env' });
    expect(req.path.endsWith('.env')).toBe(false);
    expect(req.path.startsWith(cacheDir)).toBe(true);
    expect(relative(cacheDir, req.path).startsWith('..')).toBe(false);
    expect(req.path).not.toBe(join(cacheDir, 'secret.env'));
    const legacyOk = join(cacheDir, 'doc2.txt');
    writeFileSync(legacyOk, 'LEGACY');
    const req2 = await fetchAndCacheDocument({ client, cacheDir, datasetId: 'ds', documentId: 'doc2', fileName: 'doc2.txt' });
    expect(req2.path).toBe(legacyOk);
  });

  it('knowledge tools are not blocked by sessionPromptGuard', async () => {
    const guard = vi.fn(async () => ({ ok: false, error: { code: 'SESSION_ISOLATED', message: 'must not apply to knowledge' } }));
    const runSearch = vi.fn(async () => ({ ok: true, chunks: [] }));
    const fetchDocument = vi.fn(async () => ({ ok: true, data: { path: 'C:/cache/a.pdf' } }));
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe,
      buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }),
      dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined,
      external: { sessionPromptGuard: guard }, document: {} as any,
      knowledge: { runSearch, fetchDocument },
    });
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks,
    });
    const action = await normalizer.normalize({ requestId: 'r-kb', toolName: 'knowledge.search', args: { query: 'x' } }, grant);
    const out = await executor.executeConnectorRead(
      action, grant, { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: action.payloadHash }, audit,
      { assertOwner: () => {} },
    );
    expect(out).toMatchObject({ result: { ok: true, chunks: [] } });
    const fetchAction = await normalizer.normalize(
      { requestId: 'r-fetch', toolName: 'knowledge.fetch_document', args: { datasetId: 'ds', documentId: 'doc1', fileName: 'a.pdf' } },
      grant,
    );
    const fetchOut = await executor.executeConnectorRead(
      fetchAction, grant, { approvedHighRisk: false, actionId: fetchAction.id, approvedPayloadHash: fetchAction.payloadHash }, audit,
      { assertOwner: () => {} },
    );
    expect(fetchOut).toMatchObject({ result: { ok: true, data: { path: 'C:/cache/a.pdf' } } });
    expect(guard).not.toHaveBeenCalled();
    expect(runSearch).toHaveBeenCalledTimes(1);
    expect(fetchDocument).toHaveBeenCalledTimes(1);
  });

  it('knowledge.fetch_document executes through real Router/Gate/AuditStore with zero ask, no action.allowed, metadata-only tool.read and failure audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-kb-real-'));
    tmpDirs.push(dir);
    const profile = await loadProfile(join(__dirname, '..', 'agents', 'knowledge-qa'), { allowUnsigned: true });
    const rbac = new Rbac(profile.security.roles);
    const audit = new AuditStore(join(dir, 'audit.db'));
    const gate = new ApprovalGate({ audit, policy: profile.security.approval, rbac });
    gate.configureProfile('knowledge-qa', { policy: profile.security.approval, rbac });
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const activeGrant: TaskGrant = {
      ...grant, taskId: 'kb-t1', sessionId: 'kb-s1', workspaceRoot: dir,
      workspaceIdentity: `id:${dir}`, scratchRoot: join(dir, 'scratch'), expiresAt: Date.now() + 600_000,
    };
    await lifecycle.start(async () => activeGrant, undefined, undefined, 'kb-s1');
    const admission = lifecycle.currentAdmission('kb-s1')!;
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks,
    });
    const exportAudit = createConnectorExportAudit({ audit, actor: () => 'u1', containsValue: (v) => audit.containsValue(v) });
    let fetchOutcome: { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } } = {
      ok: true, data: { path: join(dir, 'rag-cache', 'sparkiirag', 'ds', 'doc1.pdf') },
    };
    const fetchDocument = vi.fn(async () => fetchOutcome);
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate, audit: exportAudit,
      isCurrentAdmission: (sid, token) => lifecycle.isCurrentAdmission(sid, token as any),
      pathProbe: probe, buildOldFileSummaryLines,
      authorizeTarget: (t, g) => normalizer.authorizeTarget(t, g),
      dataDir: dir, capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a, _l, _g, run) => run() },
      resolveExportPath: async () => undefined, external: {},
      document: { executeDocumentRead: vi.fn(), agentDisplayName: () => 'kb' },
      knowledge: { runSearch: vi.fn(), fetchDocument },
    });
    const requestApproval = vi.fn();
    const router = createRuntimeActionRouter({
      lifecycle, normalizer, allowShellExecution: false,
      approvalMemory: createSessionApprovalMemory(),
      declaredToolsOf: () => new Set(profile.agent.tools.map((tool) => tool.toLowerCase())),
      proposalOfApproval: (id) => gate.get(id),
      profilePolicyOf: () => profile.security.approval,
      platformReady: () => true,
      requestApproval,
      validateApproval: (action) => action,
      revalidate: async () => true,
      audit: { append: async (event) => { await audit.append(event as never); } },
      actor: () => 'u1',
      async execute(action, active, auth, context) {
        return executor.executeConnectorRead(action, active, auth, exportAudit, {
          assertOwner: context!.assertOwner, hints: context!.executionHints,
        });
      },
    });
    const out = await router.route({
      requestId: 'kb-fetch-1', toolName: 'knowledge.fetch_document',
      args: { datasetId: 'ds', documentId: 'doc1', fileName: 'doc1.pdf' },
    }, 'kb-s1', admission, () => {});
    expect(out.status).toBe('executed');
    expect(out.result).toMatchObject({ ok: true, data: { path: join(dir, 'rag-cache', 'sparkiirag', 'ds', 'doc1.pdf') } });
    expect(requestApproval).not.toHaveBeenCalled();
    let rows = await audit.query({});
    expect(rows.some((r) => r.action === 'action.ask')).toBe(false);
    expect(rows.some((r) => r.action === 'action.allowed')).toBe(false);
    const readRows = rows.filter((r) => r.action === 'tool.read');
    expect(readRows).toHaveLength(1);
    expect(String(readRows[0].payloadSummary)).not.toContain('doc1.pdf');
    expect(String(readRows[0].payloadSummary)).not.toContain('secret-body');

    fetchOutcome = { ok: false, error: { code: 'CONNECTOR_IO', message: 'rag-cache 路径非法或写入失败' } };
    const failed = await router.route({
      requestId: 'kb-fetch-2', toolName: 'knowledge.fetch_document',
      args: { datasetId: 'ds', documentId: 'doc1', fileName: 'bad.exe' },
    }, 'kb-s1', admission, () => {});
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ code: 'CONNECTOR_IO' });
    rows = await audit.query({});
    expect(rows.filter((r) => r.action === 'action.failed')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'tool.read.failed')).toHaveLength(1);
    audit.close();
  });

  it('migrated workflow SparkiiRAG routing persists default dataset binding', async () => {
    const { runMainKnowledgeSearch } = await import('../electron/main/rag-search.js');
    const { knowledgeBackendSettings, patchKnowledgeSettings } = await import('../electron/main/knowledge-settings.js');
    const dataDir = mkdtempSync(join(tmpdir(), 'wf-rag-p0b-'));
    tmpDirs.push(dataDir);
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ rag: { baseUrl: 'http://rag.example:9380' } }));
    const paths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === '/api/v1/datasets') return new Response('{"code":0,"data":[{"id":"law","name":"法规"}]}', { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('{"code":0,"data":{"chunks":[],"doc_aggs":[]}}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const parsedSettings = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')) as AppSettings;
    const local = knowledgeBackendSettings('sparkiirag', parsedSettings);
    const out = await runMainKnowledgeSearch({
      args: { query: '高温津贴怎么发' }, profileId: 'rag-agent', sessionId: 's1', backend: 'sparkiirag', selection: null,
      knowledge: { enabled: true, picker: 'hidden', backend: 'sparkiirag' } as any,
      rag: { ...local, baseUrl: 'http://rag.example:9380' }, apiKey: 'rag-key',
      bm25: async () => { throw new Error('no bm25'); },
      persistDefault: async (id) => { await patchKnowledgeSettings(dataDir, 'sparkiirag', { bindings: [{ agentId: 'rag-agent', defaultDatasetId: id }] }); },
    });
    expect(out.ok).toBe(true);
    expect(paths).toContain('/api/v1/retrieval');
    const settings = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')) as AppSettings & { sparkiionto?: unknown };
    expect(settings.rag?.bindings).toEqual([{ agentId: 'rag-agent', defaultDatasetId: 'law' }]);
    expect(settings.sparkiionto).toBeUndefined();
  });

  it('migrated workflow platform search uses platform origin/ticket never local key', async () => {
    const { runMainKnowledgeSearch } = await import('../electron/main/rag-search.js');
    const { knowledgeBackendSettings, resolveKnowledgeConnection } = await import('../electron/main/knowledge-settings.js');
    const dataDir = mkdtempSync(join(tmpdir(), 'wf-platform-p0b-'));
    tmpDirs.push(dataDir);
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ rag: { baseUrl: 'http://127.0.0.1:9380' } }));
    const local = knowledgeBackendSettings('sparkiirag', { rag: { baseUrl: 'http://127.0.0.1:9380' } } as AppSettings);
    const route = resolveKnowledgeConnection({
      backend: 'sparkiirag', managedByPlatform: () => true,
      knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_platform' }),
      localBaseUrl: local.baseUrl, localCredential: 'local-key-must-not-be-used',
    });
    if (!route.ok) throw new Error('platform connection should be available');
    const seen: Array<{ origin: string; auth: string | null }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ origin: new URL(String(url)).origin, auth: new Headers(init?.headers).get('authorization') });
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/datasets') return new Response('{"code":0,"data":[{"id":"kb-1","name":"Test"}]}', { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('{"code":0,"data":{"chunks":[],"doc_aggs":[]}}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const out = await runMainKnowledgeSearch({
      args: { query: '高温津贴怎么发' }, profileId: 'rag-agent', sessionId: 's1', backend: 'sparkiirag', selection: null,
      knowledge: { enabled: true, picker: 'hidden', backend: 'sparkiirag' } as any,
      rag: { ...local, baseUrl: route.baseUrl }, apiKey: route.credential,
      bm25: async () => { throw new Error('no bm25'); },
    });
    expect(out.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((row) => row.origin))).toEqual(new Set(['https://platform.example']));
    expect(seen.every((row) => row.auth === 'Bearer spk_platform')).toBe(true);
  });
});
