// @vitest-environment node
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { TENDER_RADAR_SERVICE, TenderRadarClient, type TenderConflictCurrent, type TenderRadarTransport, type ToolResult } from '@sparkii/connectors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDataService, AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { ExternalServiceHub } from '../electron/main/external-service.js';
import { registerTenderRadarExternalService, tenderRadarRemoteExecutor } from '../electron/main/external-service-registration.js';
import { handleRadarReadForbidden } from '../electron/main/external-service-registry.js';
import { PLATFORM_SESSION_KEY, PlatformSession } from '../electron/main/platform-session.js';
import { RadarCapabilityProbe, type RadarCapabilitySnapshot } from '../electron/main/radar-capability-probe.js';
import { RadarLifecycleService, type RadarSyncHttpResult, type RadarSyncRequest } from '../electron/main/radar-lifecycle-service.js';
import { wireRadarLifecycleTransport } from '../electron/main/radar-lifecycle-transport.js';
import { TenderRadarAttachmentCache } from '../electron/main/tender-radar-attachment-cache.js';
import type { RadarAccountResolution } from '../electron/main/tender-radar-account.js';
import type { Runtime } from '../electron/main/runtime.js';

const bases: string[] = [];
const OWNER = 'session:session-1';
const PRINCIPAL = { principalId: 'user-1', sessionId: 'session-1' };
const CURRENT: TenderConflictCurrent & { claimedByName?: string } = {
  id: 'T-1', revision: 6, contentVersion: 2, attachmentsVersion: 4, archiveState: 'active',
  archivedAt: null, archiveReason: null, deadline: '2027-01-15T00:00:00+08:00',
  followUpStatus: 'following', claimedBy: 'user-123', title: '新标题',
  updatedAt: '2026-12-24T18:00:00+08:00', deletedAt: null, claimedByName: 'must-not-pass-through',
};
const CURRENT_KEYS = [
  'id', 'revision', 'contentVersion', 'attachmentsVersion', 'archiveState', 'archivedAt',
  'archiveReason', 'deadline', 'followUpStatus', 'claimedBy', 'title', 'updatedAt', 'deletedAt',
].sort();

function tempDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  bases.push(base);
  return base;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function safeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf8'),
  };
}

function fakeProbe(snapshot: Partial<RadarCapabilitySnapshot>): RadarCapabilityProbe {
  const full: RadarCapabilitySnapshot = {
    state: 'ready', legacy: false, confirmed: true,
    enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true },
    ...snapshot,
  };
  return {
    snapshot: () => full,
    deltaEnabled: () => full.state === 'ready' && full.enabled.delta === true,
    lifecycleEnabled: () => full.state === 'ready' && full.enabled.lifecycle === true,
    annotationsEnabled: () => full.state === 'ready' && full.enabled.annotations === true,
    writeIdempotencyEnabled: () => full.state === 'ready' && full.enabled.writeIdempotency === true,
    toolWriteAllowed: () => full.confirmed,
    toolWriteRequiresIfMatch: () => full.state === 'ready' && full.enabled.lifecycle === true,
  } as unknown as RadarCapabilityProbe;
}

const baseTender = (over: Record<string, unknown> = {}) => ({
  id: 'T-1', title: '商机一', kind: 'announcement', buyer: '采购人', region: '深圳', category: '直饮水',
  publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 2,
  contentVersion: 2, attachmentsVersion: 1, revision: 1, archiveState: 'active', archivedAt: null, archiveReason: null,
  sources: [], summary: '', hasDetail: false, privacy: 'team', ...over,
});

function deltaPage(over: Record<string, unknown> = {}) {
  return { items: [], removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-initial', ...over };
}

function http(status: number, data: unknown, headers: Record<string, string> = {}): RadarSyncHttpResult {
  return { status, data, headers };
}

describe('P1-1b delta sync token rules, multi-page failure and removed handling', () => {
  it('首次全量多页：hasMore=true 绝不写 token/不把中间页当完成；中途失败无半截 token，重试无 since 从全量重来并只落末页 token', async () => {
    const base = tempDir('radar-p1-1b-full-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const requests: RadarSyncRequest[] = [];
    let attempt = 0;
    lifecycle.setSyncRequester(async (request) => {
      requests.push(request);
      attempt += 1;
      if (attempt === 1) {
        expect(request.query).toEqual({ limit: 100, archiveState: 'all', includeReject: 0 });
        expect(request.query).not.toHaveProperty('since');
        return http(200, deltaPage({
          items: [baseTender({ id: 'T-1', revision: 1, title: '第一页' })],
          nextCursor: 'cursor-page-2', hasMore: true, syncToken: null,
        }, ));
      }
      // 第二页请求前：中间页 hasMore=true 绝不能落 token，也不能解除 rebuilding。
      expect(request.query).toEqual({ limit: 100, archiveState: 'all', includeReject: 0, since: 'cursor-page-2' });
      const state = lifecycle.getSyncState('user-A');
      expect(state?.syncToken).toBeNull();
      expect(state?.rebuilding).toBe(1);
      // 负向断言：第一页之后 token 列没有被写入（只可能是 null）。
      const rawToken = lifecycle.database.prepare("SELECT sync_token FROM radar_sync_state WHERE account_key = 'user-A'").get() as { sync_token: string | null };
      expect(rawToken.sync_token).toBeNull();
      // 模拟第二页网络失败/取消。
      throw new Error('network down on page 2');
    });
    const readyLifecycle = { state: 'ready' as const, confirmed: true, enabled: { delta: true, lifecycle: true } };
    const failed = await lifecycle.sync({ accountKey: 'user-A', capabilities: readyLifecycle });
    expect(failed).toMatchObject({ ok: false, status: 'offline_stale' });
    expect(attempt).toBe(2);
    const afterFailure = lifecycle.getSyncState('user-A');
    expect(afterFailure).toMatchObject({ syncToken: null, rebuilding: 1 });
    // 中途失败不展示半截新 generation 行。
    expect(lifecycle.listTenders('user-A')).toEqual([]);

    // 重试：无 since 重新首次全量（新 generation 清场），只有末页 hasMore=false 才写 syncToken。
    const retryRequests: RadarSyncRequest[] = [];
    let attempt2 = 0;
    lifecycle.setSyncRequester(async (request) => {
      retryRequests.push(request);
      attempt2 += 1;
      if (attempt2 === 1) {
        expect(request.query).not.toHaveProperty('since');
        return http(200, deltaPage({
          items: [baseTender({ id: 'T-1', revision: 2, title: '第一页-重试' })],
          nextCursor: 'cursor-retry-2', hasMore: true, syncToken: null,
        }));
      }
      expect(request.query.since).toBe('cursor-retry-2');
      return http(200, deltaPage({
        items: [baseTender({ id: 'T-2', revision: 3, title: '第二页' })],
        hasMore: false, nextCursor: null, syncToken: 'sync-token-final',
      }));
    });
    const ok = await lifecycle.sync({ accountKey: 'user-A', capabilities: readyLifecycle });
    expect(ok).toMatchObject({ ok: true, status: 'synced', pages: 2, items: 2, syncToken: 'sync-token-final' });
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'sync-token-final', rebuilding: 0 });
    expect(lifecycle.listTenders('user-A').map((row) => row.id).sort()).toEqual(['T-1', 'T-2']);
    expect(lifecycle.listTenders('user-A').find((row) => row.id === 'T-1')?.title).toBe('第一页-重试');
    lifecycle.close();
  });

  it('增量多页第 2 页失败：持久 token 保持旧值且已合并行幂等；重试成功后用新 token 无重复行', async () => {
    const base = tempDir('radar-p1-1b-incremental-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 1, title: '旧标题' }));
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'token-old', { full: true });
    let phase = 0;
    const requests: RadarSyncRequest[] = [];
    lifecycle.setSyncRequester(async (request) => {
      requests.push(request);
      phase += 1;
      if (phase === 1) {
        expect(request.query.since).toBe('token-old');
        return http(200, deltaPage({
          items: [baseTender({ id: 'T-1', revision: 2, title: '增量新标题' })],
          nextCursor: 'inc-2', hasMore: true, syncToken: 'token-old',
        }));
      }
      if (phase === 2) {
        expect(request.query.since).toBe('inc-2');
        // 第 1 页 hasMore=true 后旧 token 必须保持不变。
        expect(lifecycle.getSyncState('user-A')?.syncToken).toBe('token-old');
        throw new Error('page 2 failed');
      }
      // 重试：仍从旧 token 开始，不是失败时页游标。
      expect(request.query.since).toBe('token-old');
      return http(200, deltaPage({
        items: [baseTender({ id: 'T-1', revision: 2, title: '增量新标题' })],
        nextCursor: null, hasMore: false, syncToken: 'token-new',
      }));
    });
    const failed = await lifecycle.sync({ accountKey: 'user-A' });
    expect(failed.ok).toBe(false);
    expect(lifecycle.getSyncState('user-A')?.syncToken).toBe('token-old');
    expect(lifecycle.getTender('user-A', 'T-1')?.title).toBe('增量新标题');
    const ok = await lifecycle.sync({ accountKey: 'user-A' });
    expect(ok.ok).toBe(true);
    expect(lifecycle.getSyncState('user-A')?.syncToken).toBe('token-new');
    expect(lifecycle.listTenders('user-A')).toHaveLength(1);
    expect(lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 2, title: '增量新标题', detailRevision: null });
    lifecycle.close();
  });

  it('首次全量响应异常带 removed：防御性忽略，不删本地行/不写 tombstone（仍只落 hasMore=false token）', () => {
    const base = tempDir('radar-p1-1b-full-removed-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-keep', revision: 2, title: '保留' }));
    lifecycle.ensureSyncState('user-A');
    const result = lifecycle.applyDeltaPage('user-A', {
      items: [], removed: [{ id: 'T-keep', reason: 'deleted', revision: 3 }],
      nextCursor: null, hasMore: false, syncToken: 'tok-full-done',
    }, { full: true, archiveState: 'all', includeReject: 0, hasMore: false, syncToken: 'tok-full-done' });
    expect(result.tokenCommitted).toBe(true);
    expect(lifecycle.getTender('user-A', 'T-keep')).toMatchObject({ revision: 2, title: '保留' });
    expect(lifecycle.getRemoved('user-A', 'T-keep')).toBeUndefined();
    expect(lifecycle.getSyncState('user-A')?.syncToken).toBe('tok-full-done');
    lifecycle.close();
  });

  it('增量 removed：未知名幂等忽略；deleted 清行/附件索引并写 tombstone；band_reject 隐藏不算删除；恢复 item 清 tombstone/hidden', async () => {
    const base = tempDir('radar-p1-1b-removed-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    for (const row of [
      baseTender({ id: 'T-del', revision: 2, title: '待删除' }),
      baseTender({ id: 'T-rej', revision: 2, title: '待拒' }),
    ]) lifecycle.upsertTenderFromList('user-A', row);
    lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T-del', attachmentId: 'a1', attachmentsVersion: 1, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'tok-0', { full: true });
    let phase = 0;
    lifecycle.setSyncRequester(async () => {
      phase += 1;
      if (phase === 1) return http(200, deltaPage({
        items: [],
        removed: [
          { id: 'T-unknown', reason: 'deleted', revision: 5 },
          { id: 'T-del', reason: 'deleted', revision: 3 },
          { id: 'T-rej', reason: 'band_reject', revision: 3 },
        ],
        hasMore: false, syncToken: 'tok-1',
      }));
      return http(200, deltaPage({
        items: [baseTender({ id: 'T-rej', revision: 4, title: '恢复了', archiveState: 'active' })],
        removed: [], hasMore: false, syncToken: 'tok-2',
      }));
    });
    const first = await lifecycle.sync({ accountKey: 'user-A' });
    expect(first).toMatchObject({ ok: true, removed: 2 });
    expect(lifecycle.getRemoved('user-A', 'T-unknown')).toBeUndefined();
    expect(lifecycle.getTender('user-A', 'T-del')).toBeUndefined();
    expect(lifecycle.getRemoved('user-A', 'T-del')).toMatchObject({ reason: 'deleted', revision: 3, lastTitle: '待删除' });
    // Equal-revision lower-priority duplicate must not overwrite deleted tombstone.
    expect(lifecycle.writeRemoved('user-A', { id: 'T-del', reason: 'excluded', revision: 3 })).toBe(false);
    expect(lifecycle.getRemoved('user-A', 'T-del')).toMatchObject({ reason: 'deleted' });
    expect(lifecycle.listAttachmentIndex('user-A', 'T-del')).toEqual([]);
    const rejected = lifecycle.getTender('user-A', 'T-rej');
    expect(rejected).toMatchObject({ revision: 2, hidden: 1, hiddenReason: 'band_reject' });
    expect(lifecycle.getRemoved('user-A', 'T-rej')).toMatchObject({ reason: 'band_reject', revision: 3 });
    expect(lifecycle.listTenders('user-A')).toEqual([]);
    expect(lifecycle.listTenders('user-A', { includeHidden: true }).map((row) => row.id)).toEqual(['T-rej']);
    const second = await lifecycle.sync({ accountKey: 'user-A' });
    expect(second.ok).toBe(true);
    expect(lifecycle.getRemoved('user-A', 'T-rej')).toBeUndefined();
    expect(lifecycle.listTenders('user-A').map((row) => row.id)).toEqual(['T-rej']);
    expect(lifecycle.getTender('user-A', 'T-rej')).toMatchObject({ revision: 4, hidden: 0, hiddenReason: null });
    lifecycle.close();
  });
});

describe('P1-1b SYNC_TOKEN_INVALID / 403 / ETag detail and capabilities gating', () => {
  it('SYNC_TOKEN_INVALID：只清元数据缓存与附件索引（附件字节保留）、清 token 后无 since 全量、不循环', async () => {
    const base = tempDir('radar-p1-1b-token-invalid-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    const attachments = new TenderRadarAttachmentCache({ agentData, lifecycle, resolveAccount: () => resolution, now: () => 1000 });
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-old', revision: 1, title: '旧缓存' }));
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'token-old', { full: true });
    lifecycle.upsertAnnotation('user-A', { id: 'N-1', tenderId: 'T-old', body: 'x', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    lifecycle.writeRemoved('user-A', { id: 'T-old', reason: 'deleted', revision: 2 });
    const written = await attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-old' }), 'a1', 'a.pdf', new Uint8Array([1, 2, 3]));
    expect(written.ok).toBe(true);
    const bytesPath = written.ok ? written.path : '';
    // Local user data (account bucket overlays/annotationDrafts, project.json, privacy) must stay byte-identical.
    const userStoreContent = JSON.stringify({
      manual: [], overlays: { 'T-old': [{ id: 'n1', text: '本机批注' }] },
      annotationDrafts: { 'T-old': { body: '草稿', updatedAt: '2026-01-01T00:00:00Z', baseRevision: 0 } },
    });
    const userStoreWrite = await agentData.write('tender-radar', 'personal/accounts/user-A/store.json', userStoreContent, PRINCIPAL);
    expect(userStoreWrite.ok).toBe(true);
    const projectPath = join(base, 'project.json');
    const projectBytes = JSON.stringify({ source: { kind: 'tender-radar', targetTenderId: 'T-old' } });
    writeFileSync(projectPath, projectBytes);
    const privacyBytes = '{"epoch":7}';
    expect((await agentData.write('tender-radar', 'privacy/epoch.json', privacyBytes, PRINCIPAL)).ok).toBe(true);
    const requests: RadarSyncRequest[] = [];
    lifecycle.setSyncRequester(async (request) => {
      requests.push(request);
      if (request.query?.since) {
        return http(400, { error: { code: 'SYNC_TOKEN_INVALID', message: '同步游标已失效' } });
      }
      return http(200, deltaPage({
        items: [baseTender({ id: 'T-new', revision: 3, title: '重建后' })],
        hasMore: false, syncToken: 'token-rebuilt',
      }));
    });
    const result = await lifecycle.sync({ accountKey: 'user-A' });
    expect(result).toMatchObject({ ok: true, status: 'synced', syncToken: 'token-rebuilt' });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.query?.since).toBe('token-old');
    expect(requests[1]?.query).not.toHaveProperty('since');
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'token-rebuilt', rebuilding: 0 });
    expect(lifecycle.getTender('user-A', 'T-old')).toBeUndefined();
    expect(lifecycle.listAnnotations('user-A')).toEqual([]);
    expect(lifecycle.getRemoved('user-A', 'T-old')).toBeUndefined();
    expect(lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(lifecycle.getTender('user-A', 'T-new')).toMatchObject({ title: '重建后', revision: 3 });
    // 负向对照：附件字节索引被清但字节仍在（按 attachmentsVersion 键可重新命中）。
    const cachedBytes = await agentData.read('tender-radar', bytesPath, PRINCIPAL);
    expect(cachedBytes.ok).toBe(true);
    // 负向断言：SYNC_TOKEN_INVALID 不触碰用户桶/project.json/privacy 字节。
    expect(await agentData.read('tender-radar', 'personal/accounts/user-A/store.json', PRINCIPAL))
      .toMatchObject({ ok: true, content: userStoreContent });
    expect(readFileSync(projectPath, 'utf8')).toBe(projectBytes);
    expect(await agentData.read('tender-radar', 'privacy/epoch.json', PRINCIPAL)).toMatchObject({ ok: true, content: privacyBytes });
    lifecycle.close();
  });

  it('403 FORBIDDEN/ACCESS_DISABLED：清元数据缓存/索引/字节并重置 token，不触发登录清除；恢复后无 since 全量', async () => {
    const base = tempDir('radar-p1-1b-403-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    const attachments = new TenderRadarAttachmentCache({ agentData, lifecycle, resolveAccount: () => resolution, now: () => 1000 });
    const cleaner = vi.fn(async (accountKey: string) => {
      if (accountKey === 'user-A') await attachments.clearAccountAttachments(accountKey, PRINCIPAL);
    });
    lifecycle.setAttachmentCleaner(cleaner);
    const authCleared = vi.fn();
    lifecycle.setAuthRequiredHandler(authCleared);
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 1 }));
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'token-old', { full: true });
    await attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-1' }), 'a1', 'a.pdf', new Uint8Array([7]));
    let mode: 'forbidden' | 'recover' = 'forbidden';
    const requests: RadarSyncRequest[] = [];
    lifecycle.setSyncRequester(async (request) => {
      requests.push(request);
      if (mode === 'forbidden') return http(403, { error: { code: 'FORBIDDEN', message: '无雷达权限' } });
      return http(200, deltaPage({ items: [baseTender({ id: 'T-2', revision: 4, title: '恢复' })], hasMore: false, syncToken: 'token-recover' }));
    });
    const blocked = await lifecycle.sync({ accountKey: 'user-A' });
    expect(blocked).toMatchObject({ ok: false, status: 'forbidden', forbidden: true });
    expect(blocked.error?.code).toBe('FORBIDDEN');
    expect(authCleared).not.toHaveBeenCalled();
    expect(cleaner).toHaveBeenCalledWith('user-A');
    expect(lifecycle.listTenders('user-A')).toEqual([]);
    expect(lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1, lastErrorCode: 'FORBIDDEN' });
    expect(await agentData.read('tender-radar', 'radar-cache/accounts/user-A/attachments/T-1/v1/a1.pdf', PRINCIPAL))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    mode = 'recover';
    const recovered = await lifecycle.sync({ accountKey: 'user-A' });
    expect(recovered).toMatchObject({ ok: true, status: 'synced', syncToken: 'token-recover' });
    // 恢复后第一条请求不带旧 token（无 since 首次全量）。
    expect(requests.at(-1)?.query).not.toHaveProperty('since');
    expect(lifecycle.getTender('user-A', 'T-2')).toMatchObject({ revision: 4, title: '恢复' });
    expect(lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: 'token-recover', rebuilding: 0, lastErrorCode: null });
    lifecycle.close();
  });

  it('ACCESS_DISABLED 读 403 与 FORBIDDEN 同分支：清缓存/重置 token、不清登录令牌', async () => {
    const base = tempDir('radar-p1-1b-access-disabled-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const authCleared = vi.fn();
    lifecycle.setAuthRequiredHandler(authCleared);
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 1 }));
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'token-old', { full: true });
    lifecycle.setSyncRequester(async () => http(403, { error: { code: 'ACCESS_DISABLED', message: '接入关闭' } }));
    const result = await lifecycle.sync({ accountKey: 'user-A' });
    expect(result).toMatchObject({ ok: false, status: 'forbidden', forbidden: true, error: { code: 'ACCESS_DISABLED' } });
    expect(authCleared).not.toHaveBeenCalled();
    expect(lifecycle.listTenders('user-A')).toEqual([]);
    expect(lifecycle.getSyncState('user-A')?.syncToken).toBeNull();
    expect(lifecycle.getSyncState('user-A')?.lastErrorCode).toBe('ACCESS_DISABLED');
    lifecycle.close();
  });

  it('ETag/304 详情门控：列表/delta 行不带 If-None-Match；仅 detail_revision==revision 可 304；403/404 不 304；delta 304 不推进 token', async () => {
    const base = tempDir('radar-p1-1b-etag-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5, title: '列表行' }));
    const detailRequests: RadarSyncRequest[] = [];
    let detailMode: 'ok' | 'not-modified' | 'forbidden' | 'not-found' = 'ok';
    const detailRequester = async (request: RadarSyncRequest): Promise<RadarSyncHttpResult> => {
      detailRequests.push(request);
      if (detailMode === 'not-modified') return http(304, null, { etag: 'W/"5"' });
      if (detailMode === 'forbidden') return http(403, { error: { code: 'FORBIDDEN', message: 'no' } });
      if (detailMode === 'not-found') return http(404, { error: { code: 'NOT_FOUND', message: 'gone' } });
      return http(200, baseTender({ id: 'T-1', revision: 5, title: '完整详情', attachments: [] }), { etag: 'W/"5"' });
    };
    const first = await lifecycle.refreshTenderDetailWithEtag('user-A', 'T-1', detailRequester);
    expect(first).toMatchObject({ ok: true, notModified: false });
    expect(detailRequests[0]?.headers?.['If-None-Match']).toBeUndefined();
    expect(lifecycle.canUseDetail304('user-A', 'T-1')).toBe(true);
    detailMode = 'not-modified';
    const second = await lifecycle.refreshTenderDetailWithEtag('user-A', 'T-1', detailRequester);
    expect(detailRequests[1]?.headers?.['If-None-Match']).toBe('W/"5"');
    expect(second).toMatchObject({ ok: true, notModified: true });
    expect(lifecycle.getTender('user-A', 'T-1')).toMatchObject({ title: '完整详情', detailRevision: 5 });
    // 列表/delta 再更新同 revision 后 detail_revision=NULL，不得带 If-None-Match。
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5, title: '列表覆盖' }));
    expect(lifecycle.canUseDetail304('user-A', 'T-1')).toBe(false);
    detailMode = 'ok';
    await lifecycle.refreshTenderDetailWithEtag('user-A', 'T-1', detailRequester);
    expect(detailRequests[2]?.headers?.['If-None-Match']).toBeUndefined();
    // 404 即使持有 ETag 也绝不被 304 吞掉：转 tombstone。
    detailMode = 'not-found';
    const notFound = await lifecycle.refreshTenderDetailWithEtag('user-A', 'T-1', detailRequester);
    expect(notFound).toMatchObject({ ok: false, status: 404 });
    expect(lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
    expect(lifecycle.getRemoved('user-A', 'T-1')).toMatchObject({ reason: 'deleted' });
    // 403 同理不被 304 绕过（清元数据缓存并返回 FORBIDDEN）。
    lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, title: '再次详情', attachments: [] }));
    detailMode = 'forbidden';
    const forbidden = await lifecycle.refreshTenderDetailWithEtag('user-A', 'T-1', detailRequester);
    expect(forbidden).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN' });
    expect(lifecycle.getTender('user-A', 'T-1')).toBeUndefined();

    // Delta 304 不能替代 hasMore/syncToken：不带 If-None-Match，且 304 不推进/清 token。
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-2', revision: 1 }));
    lifecycle.ensureSyncState('user-A');
    lifecycle.commitSyncToken('user-A', 'token-stable', { full: true });
    const deltaRequests: RadarSyncRequest[] = [];
    lifecycle.setSyncRequester(async (request) => {
      deltaRequests.push(request);
      return http(304, null, { etag: 'W/"dtag"' });
    });
    const delta304 = await lifecycle.sync({ accountKey: 'user-A' });
    expect(deltaRequests[0]?.headers?.['If-None-Match']).toBeUndefined();
    expect(deltaRequests[0]?.query?.since).toBe('token-stable');
    expect(delta304.ok).toBe(true);
    expect(lifecycle.getSyncState('user-A')?.syncToken).toBe('token-stable');
    lifecycle.close();
  });

  it('capabilities 门控：缺失/legacy 不碰 /delta；delta=false 不碰 /delta；annotations=false 不碰批注端点', async () => {
    const base = tempDir('radar-p1-1b-caps-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
    const sessions = new AgentDataSessionRegistry();
    sessions.register('session-1', 'user-1');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    let requesterCalls = 0;
    const requestPaths: string[] = [];
    const requestQueries: Array<Record<string, string | number>> = [];
    lifecycle.setSyncRequester(async (request) => {
      requesterCalls += 1;
      requestPaths.push(request.path);
      if (request.query) requestQueries.push({ ...request.query });
      return http(200, deltaPage({ items: [baseTender({ id: 'T-1', revision: 1 })], hasMore: false, syncToken: 'tok' }));
    });
    const runtime = {
      dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions: sessions,
      chatSessions: new Map(), executor: { register: vi.fn() },
      platform: { resolveAccount: () => resolution, knowledgeConnection: () => null },
      radarLifecycle: lifecycle,
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({ dataDir: base, audit, safeStorage: safeStorage(), fetchImpl: vi.fn(async () => json({}, 404)) as unknown as typeof fetch });
    registerTenderRadarExternalService(hub, runtime);

    runtime.radarCapabilities = fakeProbe({ state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } });
    const legacy = await hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.lifecycle.sync', {});
    expect(legacy).toMatchObject({ ok: true, data: { ok: true, skipped: true, reason: 'legacy' } });
    expect(requesterCalls).toBe(0);

    runtime.radarCapabilities = fakeProbe({ state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: false, annotations: false, writeIdempotency: true } });
    const deltaOff = await hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.lifecycle.sync', {});
    expect(deltaOff).toMatchObject({ ok: true, data: { ok: true, skipped: true, reason: 'delta-disabled' } });
    expect(requesterCalls).toBe(0);

    runtime.radarCapabilities = fakeProbe({ state: 'capability_unknown', confirmed: false, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } });
    const unknown = await hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.lifecycle.sync', {});
    expect(unknown).toMatchObject({ ok: true, data: { ok: true, skipped: true, reason: 'capability-unknown' } });
    expect(requesterCalls).toBe(0);
    // 无 capability probe 也按 legacy 处理（绝不请求 /delta）。
    delete (runtime as unknown as { radarCapabilities?: unknown }).radarCapabilities;
    const missing = await hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.lifecycle.sync', {});
    expect(missing).toMatchObject({ ok: true, data: { ok: true, skipped: true, reason: 'legacy' } });
    expect(requesterCalls).toBe(0);

    // annotations=false, delta=true: sync works but never hits annotation endpoints.
    runtime.radarCapabilities = fakeProbe({ state: 'ready', confirmed: true, enabled: { lifecycle: true, delta: true, annotations: false, writeIdempotency: true } });
    const enabled = await hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.lifecycle.sync', { archiveState: 'active', includeReject: 1 });
    expect(enabled).toMatchObject({ ok: true, data: { ok: true, status: 'synced' } });
    expect(requesterCalls).toBe(1);
    expect(requestPaths).toEqual(['/v1/tenders/delta']);
    // B5: caller-supplied active/includeReject=1 is ignored; single bucket all/0 is used.
    expect(requestQueries[0]).toEqual({ limit: 100, archiveState: 'all', includeReject: 0 });
    await lifecycle.sync({
      accountKey: 'user-A', archiveState: 'active', includeReject: 1,
      capabilities: { state: 'ready', confirmed: true, enabled: { delta: true, lifecycle: true } },
    });
    expect(requestQueries[1]).toEqual({ limit: 100, archiveState: 'all', includeReject: 0, ...(lifecycle.getSyncState('user-A')?.syncToken ? { since: lifecycle.getSyncState('user-A')?.syncToken } : {}) });
    expect(requestPaths.some((path) => path.includes('annotation'))).toBe(false);
    lifecycle.close();
  });
});

class MemorySecrets {
  data = new Map<string, string>();
  async get(name: string) { return this.data.get(name) ?? null; }
  async set(name: string, value: string) { this.data.set(name, value); }
  async delete(name: string) { return this.data.delete(name); }
  isEncryptionAvailable() { return true; }
}

const PEM = (() => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
})();

function platformRouter() {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/public_key')) return json({ pem: PEM });
    if (url.endsWith('/api/v1/client/login')) {
      return json({ code: 0, data: { token: 'spk_user_a', session_id: 's-a', expires_at: '2030-01-01T00:00:00Z', user: { id: 'user-A', email: 'a@example.com' } } });
    }
    if (url.endsWith('/api/v1/client/bootstrap')) {
      return json({
        code: 0,
        data: {
          contract_version: 'v1',
          server: { base_url: 'https://platform.example', api_prefix: '/api/v1', radar_prefix: '/v1' },
          user: { id: 'user-A', display_name: 'user-A', roles: ['sales'], email: 'a@example.com' },
          tenant: { knowledge_datasets: [], features: { tenderRadar: true } },
          session: { session_id: 's-a', expires_at: '2030-01-01T00:00:00Z' },
          policy: {},
        },
      });
    }
    if (url.endsWith('/api/v1/client/logout')) return json({ code: 0 });
    return json({ code: 404 }, 404);
  };
}

async function loggedInPlatformSession(base: string) {
  const secrets = new MemorySecrets();
  const session = new PlatformSession({
    dataDir: base, secrets, clientVersion: '0.1.8',
    fetchImpl: platformRouter() as unknown as typeof fetch,
    deviceName: 'TEST / user', probeTimeoutMs: 100, requestTimeoutMs: 100,
  });
  await session.init();
  expect(await session.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
  expect(session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
  return { secrets, session };
}

function radarRuntimeFixture(base: string, options: { platform: PlatformSession | { resolveAccount: () => RadarAccountResolution; knowledgeConnection: () => { baseUrl: string; credential: string } | null }; fetchImpl: typeof fetch; capabilities?: RadarCapabilityProbe }) {
  const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
  const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
  const agentDataSessions = new AgentDataSessionRegistry();
  agentDataSessions.register('session-1', 'user-1');
  const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => options.platform.resolveAccount(), now: () => 1000 });
  const attachments = new TenderRadarAttachmentCache({ agentData, lifecycle, resolveAccount: () => options.platform.resolveAccount(), now: () => 1000 });
  const runtime = {
    dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions,
    chatSessions: new Map(), executor: { register: vi.fn() },
    platform: options.platform,
    radarLifecycle: lifecycle,
    radarAttachments: attachments,
    ...(options.capabilities ? { radarCapabilities: options.capabilities } : {}),
  } as unknown as Runtime;
  const hub = new ExternalServiceHub({
    dataDir: base, audit, safeStorage: safeStorage(), fetchImpl: options.fetchImpl,
    platformTicket: () => 'spk_platform_ticket',
    platformRoute: () => true,
    platformManaged: () => false,
    legacyBlocked: () => false,
    platformBaseUrl: () => 'https://platform.example',
    platformLoginOrigin: () => 'https://platform.example',
    onPlatformAuthFailure: () => {
      const session = (options.platform as PlatformSession).handleAuthFailure;
      if (typeof session === 'function') void (options.platform as PlatformSession).handleAuthFailure('expired');
    },
    onPlatformAccessDisabled: () => {
      const note = (options.platform as PlatformSession).noteAccessDisabled;
      if (typeof note === 'function') (options.platform as PlatformSession).noteAccessDisabled();
    },
    onReadForbidden: async ({ serviceId, code }) => {
      await handleRadarReadForbidden(runtime, { serviceId, ...(code ? { code } : {}) });
    },
  });
  registerTenderRadarExternalService(hub, runtime);
  runtime.externalServices = hub;
  wireRadarLifecycleTransport(runtime, hub);
  return { runtime, hub, lifecycle, attachments, agentData, audit };
}

describe('P1-1b login token pair: SYNC_TOKEN_INVALID keeps token; 401 clears token via existing platform path; 403 keeps token', () => {
  it('SYNC_TOKEN_INVALID 保留登录票并重建；随后 401 才清登录票', async () => {
    const base = tempDir('radar-p1-1b-auth-pair-');
    const { secrets, session } = await loggedInPlatformSession(base);
    let mode: 'invalid' | 'auth-401' = 'invalid';
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/tenders/delta') {
        if (mode === 'auth-401') return json({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'expired' } }, 401);
        if (url.searchParams.has('since')) return json({ error: { code: 'SYNC_TOKEN_INVALID', message: 'bad token' } }, 400);
        return json(deltaPage({ items: [baseTender({ id: 'T-1', revision: 2 })], hasMore: false, syncToken: 'tok-new' }));
      }
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = radarRuntimeFixture(base, { platform: session, fetchImpl });
    fixture.lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-old', revision: 1 }));
    fixture.lifecycle.ensureSyncState('user-A');
    fixture.lifecycle.commitSyncToken('user-A', 'token-old', { full: true });
    const ok = await fixture.lifecycle.sync({ accountKey: 'user-A' });
    expect(ok).toMatchObject({ ok: true, status: 'synced', syncToken: 'tok-new' });
    expect(await secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();
    expect(session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });

    mode = 'auth-401';
    const unauthorized = await fixture.lifecycle.sync({ accountKey: 'user-A' });
    expect(unauthorized).toMatchObject({ ok: false, status: 'auth_required', authRequired: true });
    await vi.waitFor(async () => {
      expect(await secrets.get(PLATFORM_SESSION_KEY)).toBeNull();
      expect(session.resolveAccount().state).not.toBe('confirmed');
    });
    // 401 保留本地缓存，只清登录令牌。
    expect(fixture.lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 2 });
    fixture.lifecycle.close();
  });

  it('读 GET 403：不清登录票/不登出，清空云缓存/索引/字节并重置 token；恢复后无 since 全量；写 403 不清缓存/不改 token', async () => {
    const base = tempDir('radar-p1-1b-403-session-');
    const { secrets, session } = await loggedInPlatformSession(base);
    let mode: 'forbidden' | 'recover' | 'write-forbidden' = 'forbidden';
    const deltaQueries: URLSearchParams[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/tenders/delta') {
        deltaQueries.push(url.searchParams);
        if (mode === 'forbidden') return json({ error: { code: 'FORBIDDEN', message: '无雷达权限' } }, 403);
        return json(deltaPage({ items: [baseTender({ id: 'T-recovered', revision: 4 })], hasMore: false, syncToken: 'tok-recover' }));
      }
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
      if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json(baseTender({ id: 'T-1', revision: 6 }));
      if (url.pathname === '/v1/tenders/T-1/status' && method === 'POST') {
        return mode === 'write-forbidden'
          ? json({ error: { code: 'FORBIDDEN', message: '只有认领人或管理员可以更新这条商机。' } }, 403)
          : json({ status: 'following', updatedAt: '2026-12-24T00:00:00+08:00', revision: 6 });
      }
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = radarRuntimeFixture(base, { platform: session, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    fixture.lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5 }));
    fixture.lifecycle.ensureSyncState('user-A');
    fixture.lifecycle.commitSyncToken('user-A', 'token-old', { full: true });
    const written = await fixture.attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-1', revision: 5 }), 'a1', 'a.pdf', new Uint8Array([9]));
    expect(written.ok).toBe(true);
    const blocked = await fixture.lifecycle.sync({ accountKey: 'user-A' });
    expect(blocked).toMatchObject({ ok: false, status: 'forbidden', error: { code: 'FORBIDDEN' } });
    expect(await secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();
    expect(session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    expect(session.status().state).not.toBe('loggedOut');
    expect(fixture.lifecycle.listTenders('user-A')).toEqual([]);
    expect(fixture.lifecycle.listAttachmentIndex('user-A')).toEqual([]);
    expect(fixture.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1 });
    const bytesPath = written.ok ? written.path : '';
    expect(await fixture.agentData.read('tender-radar', bytesPath, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    mode = 'recover';
    const recovered = await fixture.lifecycle.sync({ accountKey: 'user-A' });
    expect(recovered).toMatchObject({ ok: true, status: 'synced', syncToken: 'tok-recover' });
    expect(deltaQueries.at(-1)?.has('since')).toBe(false);
    expect(fixture.lifecycle.getTender('user-A', 'T-recovered')).toMatchObject({ revision: 4 });

    // 写 403（对照断言）：动作级错误，保留缓存与 token，不清登录票。
    mode = 'write-forbidden';
    const tokenBefore = fixture.lifecycle.getSyncState('user-A')?.syncToken;
    const writeForbidden = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'write-403-key',
    });
    expect(writeForbidden).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(fixture.lifecycle.getTender('user-A', 'T-recovered')).toMatchObject({ revision: 4 });
    expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBe(tokenBefore);
    expect(await secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();
    fixture.lifecycle.close();
  }, 20_000);
});

describe('P1-3 main-process If-Match injection, tool writes, conflict current merge and write backfill', () => {
  function runtimeForTool(options: { capabilities: RadarCapabilityProbe; lifecycle?: RadarLifecycleService; accountKey?: string }) {
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: options.accountKey ?? 'user-A' };
    return {
      platform: { resolveAccount: () => resolution },
      radarCapabilities: options.capabilities,
      ...(options.lifecycle ? { radarLifecycle: options.lifecycle } : {}),
      radarAttachments: undefined,
      agentDataSessions: undefined,
    } as unknown as Runtime;
  }

  it('tool write uses cached radar_tender.revision for If-Match + one Idempotency-Key; success backfills 6 fields and detail_revision=NULL', async () => {
    const base = tempDir('radar-p1-3-tool-cache-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5 }));
    expect(lifecycle.canUseDetail304('user-A', 'T-1')).toBe(true);
    const calls: Array<{ method: string; path: string; headers?: Record<string, string>; idempotencyKey?: string; json?: unknown }> = [];
    const request = vi.fn(async (input: typeof calls[number]): Promise<ToolResult> => {
      calls.push(input);
      return {
        ok: true,
        data: {
          status: 'following', updatedAt: '2026-12-24T00:00:00+08:00', ownerUserId: 'u1',
          revision: 6, contentVersion: 2, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null,
        },
      };
    });
    const executor = tenderRadarRemoteExecutor(runtimeForTool({ capabilities: fakeProbe({ state: 'ready', confirmed: true }), lifecycle }));
    const result = await executor({ toolName: 'tender.status', args: { status: 'following' }, owner: OWNER, targetTenderId: 'T-1', target: { id: 'T-1' }, request });
    expect(result).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers).toEqual({ 'If-Match': 'W/"5"' });
    expect(calls[0]?.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(calls.filter((call) => call.idempotencyKey).map((call) => call.idempotencyKey)).toHaveLength(1);
    expect(calls[0]?.json).toEqual({ status: 'following' });
    const row = lifecycle.getTender('user-A', 'T-1');
    expect(row).toMatchObject({ revision: 6, attachmentsVersion: 1, archiveState: 'active', detailRevision: null });
    expect(row?.payload).toMatchObject({ followUp: { status: 'following', ownerUserId: 'u1' } });
    expect(lifecycle.canUseDetail304('user-A', 'T-1')).toBe(false);

    // 下一次工具写使用新 revision（body 里绝不出现 revision/ifMatch）。
    await executor({ toolName: 'tender.status', args: { status: 'won' }, owner: OWNER, targetTenderId: 'T-1', target: { id: 'T-1' }, request });
    expect(calls[1]?.headers).toEqual({ 'If-Match': 'W/"6"' });
    expect(calls[1]?.idempotencyKey).toBeTruthy();
    expect(calls[1]?.idempotencyKey).not.toBe(calls[0]?.idempotencyKey);
    expect(JSON.stringify(calls[1]?.json)).not.toMatch(/revision|ifMatch/);
    lifecycle.close();
  });

  it('lifecycle=true 无缓存先 GET 详情取 revision 并写 detail_revision，再带 If-Match 发唯一写请求', async () => {
    const base = tempDir('radar-p1-3-tool-detail-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const calls: Array<{ method: string; path: string; headers?: Record<string, string>; idempotencyKey?: string }> = [];
    const request = vi.fn(async (input: typeof calls[number]): Promise<ToolResult> => {
      calls.push(input);
      if (input.method === 'GET') return { ok: true, data: baseTender({ id: 'T-1', revision: 5, attachments: [] }) };
      return { ok: true, data: { status: 'following', updatedAt: '2026-12-24T00:00:00+08:00', revision: 6, contentVersion: 2, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null } };
    });
    const executor = tenderRadarRemoteExecutor(runtimeForTool({ capabilities: fakeProbe({ state: 'ready', confirmed: true }), lifecycle }));
    const result = await executor({ toolName: 'tender.status', args: { status: 'following' }, owner: OWNER, targetTenderId: 'T-1', target: { id: 'T-1' }, request });
    expect(result).toMatchObject({ ok: true });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /v1/tenders/T-1', 'POST /v1/tenders/T-1/status']);
    expect(calls[0]?.headers?.['If-None-Match']).toBeUndefined();
    expect(calls[1]?.headers).toEqual({ 'If-Match': 'W/"5"' });
    expect(calls[1]?.idempotencyKey).toBeTruthy();
    expect(lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 6, detailRevision: null });
    lifecycle.close();
  });

  it('lifecycle=false 与 legacy：不带 If-Match 且不先 GET 详情；capability_unknown 不发起写（写请求数 0）', async () => {
    for (const snapshot of [
      { state: 'ready' as const, legacy: false, confirmed: true, enabled: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true } },
      { state: 'legacy' as const, legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } },
    ]) {
      const base = tempDir('radar-p1-3-tool-nolifecycle-');
      const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
      const calls: Array<{ method: string; path: string; headers?: Record<string, string>; idempotencyKey?: string }> = [];
      const request = vi.fn(async (input: typeof calls[number]): Promise<ToolResult> => {
        calls.push(input);
        return { ok: true, data: { status: 'following', updatedAt: '2026-12-24T00:00:00+08:00' } };
      });
      const executor = tenderRadarRemoteExecutor(runtimeForTool({ capabilities: fakeProbe(snapshot), lifecycle }));
      const result = await executor({ toolName: 'tender.status', args: { status: 'following' }, owner: OWNER, targetTenderId: 'T-1', target: { id: 'T-1' }, request });
      expect(result).toMatchObject({ ok: true });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers).toBeUndefined();
      expect(calls[0]?.idempotencyKey).toBeTruthy();
      lifecycle.close();
    }
    const base = tempDir('radar-p1-3-tool-unknown-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    const request = vi.fn(async (): Promise<ToolResult> => ({ ok: true, data: {} }));
    const executor = tenderRadarRemoteExecutor(runtimeForTool({
      capabilities: fakeProbe({ state: 'capability_unknown', confirmed: false, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } }),
      lifecycle,
    }));
    expect(await executor({ toolName: 'tender.status', args: { status: 'following' }, owner: OWNER, targetTenderId: 'T-1', target: { id: 'T-1' }, request }))
      .toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNKNOWN' } });
    expect(request).not.toHaveBeenCalled();
    lifecycle.close();
  });

  it('tool write 409：不自动重放（写 1 次），applyConflictCurrent 合并缓存 + detail_revision 清空 + 至多 1 次无 If-None-Match 详情刷新，结果带 error.current', async () => {
    const base = tempDir('radar-p1-3-tool-409-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, title: '旧' }));
    const calls: Array<{ method: string; path: string; headers?: Record<string, string>; idempotencyKey?: string }> = [];
    const request = vi.fn(async (input: typeof calls[number]): Promise<ToolResult> => {
      calls.push(input);
      if (input.method === 'GET') return { ok: true, data: baseTender({
        id: 'T-1', revision: 6, title: '刷新标题', attachments: [],
        followUp: { status: 'following', ownerUserId: 'user-123', ownerName: '本地名', updatedAt: CURRENT.updatedAt },
        claim: { userId: 'user-123', userName: '', claimedAt: CURRENT.updatedAt },
      }) };
      return {
        ok: false,
        error: { code: 'REVISION_CONFLICT', message: '商机已被更新，请刷新后重试', status: 409, current: CURRENT },
      };
    });
    const events: Array<Record<string, unknown>> = [];
    lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    const executor = tenderRadarRemoteExecutor(runtimeForTool({ capabilities: fakeProbe({ state: 'ready', confirmed: true }), lifecycle }));
    const result = await executor({ toolName: 'tender.status', args: { status: 'following' }, owner: OWNER, targetTenderId: 'T-1', target: { id: 'T-1' }, request });
    expect(result).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT', status: 409 } });
    expect(result.error?.current).toBeDefined();
    expect(Object.keys(result.error?.current as object).sort()).toEqual(CURRENT_KEYS);
    expect(result.error?.current).not.toHaveProperty('claimedByName');
    const writes = calls.filter((call) => call.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0]?.headers).toEqual({ 'If-Match': 'W/"5"' });
    const detailGets = calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T-1');
    expect(detailGets).toHaveLength(1);
    expect(detailGets[0]?.headers?.['If-None-Match']).toBeUndefined();
    const row = lifecycle.getTender('user-A', 'T-1');
    expect(row).toMatchObject({ revision: 6, title: '刷新标题', detailRevision: 6 });
    expect(row?.payload).toMatchObject({
      followUp: { status: 'following', updatedAt: CURRENT.updatedAt },
      claim: { userId: 'user-123', userName: '' },
    });
    expect(JSON.stringify(row)).not.toContain('must-not-pass-through');
    expect(events.some((event) => event.reason === 'conflict-current' && event.code === 'REVISION_CONFLICT')).toBe(true);
    lifecycle.close();
  });

  it('tool write 428：带 current 同 409 合并/刷新；无 current 也刷新 1 次；均不自动重发写', async () => {
    for (const withCurrent of [true, false]) {
      const base = tempDir('radar-p1-3-tool-428-');
      const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
      lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, title: '旧' }));
      const calls: Array<{ method: string; path: string }> = [];
      const request = vi.fn(async (input: { method: string; path: string }): Promise<ToolResult> => {
        calls.push(input);
        if (input.method === 'GET') return { ok: true, data: baseTender({ id: 'T-1', revision: 6, title: '刷新', attachments: [] }) };
        return { ok: false, error: { code: 'PRECONDITION_REQUIRED', message: '缺少 If-Match 请求头', status: 428, ...(withCurrent ? { current: CURRENT } : {}) } };
      });
      const executor = tenderRadarRemoteExecutor(runtimeForTool({ capabilities: fakeProbe({ state: 'ready', confirmed: true }), lifecycle }));
      const result = await executor({ toolName: 'tender.status', args: { status: 'paused' }, owner: OWNER, targetTenderId: 'T-1', target: { id: 'T-1' }, request });
      expect(result).toMatchObject({ ok: false, error: { code: 'PRECONDITION_REQUIRED' } });
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
      expect(calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T-1')).toHaveLength(1);
      expect(lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 6, title: '刷新', detailRevision: 6 });
      lifecycle.close();
    }
  });

  it('applyConflictCurrent: merges fact fields, keeps local ownerName, clears detail_revision, deletes newer tombstone safely; deletedAt branch writes tombstone/clears caches', async () => {
    const base = tempDir('radar-p1-3-conflict-merge-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    lifecycle.upsertTenderFromDetail('user-A', baseTender({
      id: 'T-1', revision: 5, title: '旧',
      followUp: { status: 'new', ownerName: '本地已知名', ownerUserId: 'user-123', updatedAt: '2026-12-01T00:00:00+08:00' },
      claim: { userId: 'user-123', userName: '本地已知名', claimedAt: '2026-12-01T00:00:00+08:00' },
      attachments: [],
    }));
    expect(lifecycle.canUseDetail304('user-A', 'T-1')).toBe(true);
    const merged = await lifecycle.applyConflictCurrent('user-A', { ...CURRENT, archiveState: 'archived', archivedAt: '2026-12-24T00:00:00+08:00', archiveReason: 'manual' }, 'REVISION_CONFLICT');
    expect(merged?.deleted).toBe(false);
    expect(merged?.row).toMatchObject({
      revision: 6, contentVersion: 2, attachmentsVersion: 4, archiveState: 'archived',
      archivedAt: '2026-12-24T00:00:00+08:00', archiveReason: 'manual', title: '新标题',
    });
    expect(lifecycle.canUseDetail304('user-A', 'T-1')).toBe(false);
    expect(merged?.row?.detailRevision).toBeNull();
    expect(JSON.stringify(merged?.row)).not.toContain('claimedByName');
    expect(JSON.stringify(merged?.row)).not.toContain('must-not-pass-through');
    expect((merged?.row?.payload as { followUp?: { ownerName?: string } }).followUp?.ownerName).toBe('本地已知名');
    // No local ownerName: never put claimedBy into userName.
    const base2 = tempDir('radar-p1-3-conflict-noname-');
    const lifecycle2 = new RadarLifecycleService({ dataDir: base2, now: () => 1000 });
    lifecycle2.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5, title: '旧' }));
    const noName = await lifecycle2.applyConflictCurrent('user-A', CURRENT);
    expect((noName?.row?.payload as { claim?: { userName?: string } }).claim?.userName).toBe('');
    expect(JSON.stringify(noName?.row)).not.toContain('claimedByName');
    // deletedAt branch: tombstone + row removed + attachment index removed; stale deleted current cannot revive.
    lifecycle2.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 1, path: 'p', name: 'n', contentType: 'c',
      sizeBytes: 1, downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    const deleted = await lifecycle2.applyConflictCurrent('user-A', { ...CURRENT, revision: 7, deletedAt: '2026-12-25T00:00:00+08:00' });
    expect(deleted?.deleted).toBe(true);
    expect(lifecycle2.getTender('user-A', 'T-1')).toBeUndefined();
    expect(lifecycle2.getRemoved('user-A', 'T-1')).toMatchObject({ reason: 'deleted', revision: 7, lastTitle: '新标题' });
    expect(lifecycle2.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
    lifecycle2.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 6, title: '复活失败' }));
    expect(lifecycle2.getTender('user-A', 'T-1')).toBeUndefined();
    expect(lifecycle2.getRemoved('user-A', 'T-1')).toMatchObject({ revision: 7 });
    lifecycle.close();
    lifecycle2.close();
  });

  it('write success backfill 6 fields updates cache and returns to renderer; legacy response without fields is harmless; 409 integration merges current + auto refresh once (no auto replay)', async () => {
    const base = tempDir('radar-p1-3-write-int-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    let writeResponse: () => Response = () => json({ status: 'following', updatedAt: '2026-12-24T00:00:00+08:00', revision: 6, contentVersion: 2, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null });
    const calls: Array<{ method: string; path: string; headers: Headers; body: unknown }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname, headers, body });
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
      if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json(baseTender({ id: 'T-1', revision: 6, title: '服务端详情', attachments: [] }));
      if (url.pathname === '/v1/tenders/T-1/status' && method === 'POST') return writeResponse();
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    // First: successful write backfills 6 fields and clears detail_revision (non-complete write backfill).
    fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, title: '旧缓存', attachments: [] }));
    expect(fixture.lifecycle.canUseDetail304('user-A', 'T-1')).toBe(true);
    const okResult = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'write-ok-key',
    });
    expect(okResult.ok).toBe(true);
    expect(fixture.lifecycle.getTender('user-A', 'T-1')).toMatchObject({
      revision: 6, contentVersion: 2, attachmentsVersion: 1, archiveState: 'active', detailRevision: null,
    });
    const writeCall = calls.find((call) => call.method === 'POST')!;
    expect(writeCall.headers.get('if-match')).toBe('W/"5"');
    expect(writeCall.headers.get('idempotency-key')).toBe('write-ok-key');
    expect(Object.keys(writeCall.body as Record<string, unknown>)).toEqual(['status']);

    // Legacy response without lifecycle fields: no crash, revision unchanged.
    writeResponse = () => json({ status: 'paused', updatedAt: '2026-12-24T00:00:00+08:00' });
    const legacyOk = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'paused' }, idempotencyKey: 'legacy-key',
    });
    expect(legacyOk.ok).toBe(true);
    expect(fixture.lifecycle.getTender('user-A', 'T-1')?.revision).toBe(6);

    // Conflict: 409 with current + auto detail refresh ONCE (no If-None-Match), write POST exactly once.
    calls.length = 0;
    fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, title: '旧标题', attachments: [] }));
    writeResponse = () => json({ error: { code: 'REVISION_CONFLICT', message: '商机已被更新，请刷新后重试', current: CURRENT } }, 409);
    const events: Array<Record<string, unknown>> = [];
    fixture.lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    const conflict = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'conflict-key',
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT', status: 409 } });
    expect(Object.keys((conflict as { error: { current: object } }).error.current).sort()).toEqual(CURRENT_KEYS);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    const postIndex = calls.findIndex((call) => call.method === 'POST');
    const detailAfterPost = calls.slice(postIndex + 1).filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T-1');
    expect(detailAfterPost).toHaveLength(1);
    expect(detailAfterPost[0]?.headers.get('if-none-match')).toBeNull();
    expect(fixture.lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 6, title: '服务端详情', detailRevision: 6 });
    expect(events.some((event) => event.reason === 'conflict-current' && event.code === 'REVISION_CONFLICT')).toBe(true);

    // 400 VALIDATION_ERROR passes through (no conflict auto refresh/replay).
    calls.length = 0;
    writeResponse = () => json({ error: { code: 'VALIDATION_ERROR', message: 'If-Match must be W/"<revision>"' } }, 400);
    const invalid = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'validation-key',
    });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR', status: 400, message: 'If-Match must be W/"<revision>"' } });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    const validationPostIndex = calls.findIndex((call) => call.method === 'POST');
    expect(calls.slice(validationPostIndex + 1).filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T-1')).toHaveLength(0);

    // Invalid If-Match formats never reach HTTP.
    calls.length = 0;
    for (const invalidHeader of ['"123"', '*', 'W/"0"']) {
      const rejected = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
        method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
        json: { status: 'following' }, headers: { 'If-Match': invalidHeader }, idempotencyKey: 'bad-key',
      });
      expect(rejected).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    }
    expect(calls).toHaveLength(0);
    fixture.lifecycle.close();
  }, 20_000);

  it('409 TENDER_ARCHIVED merges archive state (keeps attachments); 409 TENDER_DELETED tombstones + clears attachment bytes/index without detail refresh', async () => {
    for (const kind of ['archived', 'deleted'] as const) {
      const base = tempDir(`radar-p1-3-${kind}-`);
      const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
      let conflictSent = false;
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
        if (url.pathname === '/v1/tenders/T-1' && (init?.method ?? 'GET') === 'GET') {
          if (conflictSent) {
            return json(kind === 'archived'
              ? baseTender({ id: 'T-1', revision: 7, title: '详情', archiveState: 'archived', archivedAt: '2026-12-24T00:00:00+08:00', archiveReason: 'manual', attachments: [] })
              : baseTender({ id: 'T-1', revision: 7, title: '详情', attachments: [] }));
          }
          return json(baseTender({ id: 'T-1', revision: 6, title: '详情', attachments: [] }));
        }
        if (url.pathname === '/v1/tenders/T-1/claim' && init?.method === 'POST') {
          conflictSent = true;
          const current = kind === 'archived'
            ? { ...CURRENT, revision: 7, archiveState: 'archived', archivedAt: '2026-12-24T00:00:00+08:00', archiveReason: 'manual' }
            : { ...CURRENT, revision: 7, deletedAt: '2026-12-25T00:00:00+08:00' };
          return json({ error: { code: kind === 'archived' ? 'TENDER_ARCHIVED' : 'TENDER_DELETED', message: kind === 'archived' ? '商机已归档，仅支持结果回填、批注、反馈与导出' : '商机已删除', current } }, 409);
        }
        return json({ code: 404 }, 404);
      }) as unknown as typeof fetch;
      const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
      const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
      fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, title: '要归档/删除', attachments: [] }));
      expect(await fixture.attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-1', revision: 5 }), 'a1', 'a.pdf', new Uint8Array([5, 6])))
        .toMatchObject({ ok: true });
      const claimsBefore = fetchImpl.mock.calls.length;
      const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
        method: 'POST', path: '/v1/tenders/T-1/claim', action: 'tender.claim',
        json: {}, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: `conflict-${kind}`,
      });
      expect(result).toMatchObject({ ok: false, error: { code: kind === 'archived' ? 'TENDER_ARCHIVED' : 'TENDER_DELETED', status: 409 } });
      expect(fetchImpl.mock.calls.slice(claimsBefore).filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
      if (kind === 'archived') {
        expect(fixture.lifecycle.getTender('user-A', 'T-1')).toMatchObject({
          revision: 7, archiveState: 'archived', archivedAt: '2026-12-24T00:00:00+08:00', archiveReason: 'manual', detailRevision: 7,
        });
        expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toHaveLength(1);
        const row = fixture.lifecycle.getTender('user-A', 'T-1');
        expect(row).toBeDefined();
      } else {
        expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
        expect(fixture.lifecycle.getRemoved('user-A', 'T-1')).toMatchObject({ reason: 'deleted', revision: 7, lastTitle: '要归档/删除' });
        expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
        const writtenPath = `radar-cache/accounts/user-A/attachments/T-1/v1/a1.pdf`;
        expect(await fixture.agentData.read('tender-radar', writtenPath, PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      }
      fixture.lifecycle.close();
    }
  });

  it('BLOCK 8 write pre-check: soft-deleted target with If-Match passes through to server (409 TENDER_DELETED); old write without If-Match keeps old 404 behavior', async () => {
    const base = tempDir('radar-p1-3-precheck-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
      if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
      if (url.pathname === '/v1/tenders/T-1/claim' && method === 'POST') {
        return json({ error: { code: 'TENDER_DELETED', message: '商机已删除', current: { ...CURRENT, deletedAt: '2026-12-25T00:00:00+08:00' } } }, 409);
      }
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    fixture.lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5 }));
    const withIfMatch = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/claim', action: 'tender.claim',
      json: {}, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'deleted-with-if-match',
    });
    expect(withIfMatch).toMatchObject({ ok: false, error: { code: 'TENDER_DELETED', status: 409 } });
    expect(fetchImpl.mock.calls.filter(([input, init]) => String(input).endsWith('/v1/tenders/T-1/claim') && (init as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
    // Old write path without If-Match still fails at precheck (no extra POST).
    const without = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/claim', action: 'tender.claim', json: {}, idempotencyKey: 'old-write',
    });
    expect(without.ok).toBe(false);
    expect(fetchImpl.mock.calls.filter(([input, init]) => String(input).endsWith('/v1/tenders/T-1/claim') && (init as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
    fixture.lifecycle.close();
  });
});

describe('P1-1b/P1-3 否定式补充：legacy 写无 If-Match、同步单飞与写回包透传', () => {
  it('legacy / lifecycle=false：写请求 header 不含 If-Match（即使调用方传入也不发出），且不会先 GET 详情', async () => {
    for (const snapshot of [
      { state: 'legacy' as const, legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } },
      { state: 'ready' as const, legacy: false, confirmed: true, enabled: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true } },
    ]) {
      const base = tempDir('radar-p1-3-legacy-write-');
      const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
      const calls: Array<{ method: string; path: string; headers: Headers }> = [];
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        calls.push({ method, path: url.pathname, headers: new Headers(init?.headers) });
        if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
        if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json(baseTender({ id: 'T-1', revision: 5 }));
        if (url.pathname === '/v1/tenders/T-1/status' && method === 'POST') return json({ status: 'following', updatedAt: '2026-12-24T00:00:00+08:00' });
        return json({ code: 404 }, 404);
      }) as unknown as typeof fetch;
      const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
      const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: fakeProbe(snapshot) });
      const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
        method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
        json: { status: 'following' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'legacy-key',
      });
      expect(result.ok).toBe(true);
      const post = calls.find((call) => call.method === 'POST');
      expect(post).toBeDefined();
      expect(post?.headers.get('if-match')).toBeNull();
      // lifecycle=false / legacy must not pre-GET detail for If-Match injection.
      expect(calls.filter((call) => call.method === 'GET' && call.path === '/v1/tenders/T-1')).toHaveLength(2); // validateTarget x2 only, no extra injection GET
      fixture.lifecycle.close();
    }
  });

  it('刷新在飞窗口内并发调用 sync：实际 delta 请求序列严格为 1 次；完成后下一次才发新的 1 次', async () => {
    const base = tempDir('radar-p1-1b-singleflight-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    let release!: () => void;
    let calls = 0;
    lifecycle.setSyncRequester(async () => {
      calls += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      return http(200, deltaPage({ items: [baseTender({ id: 'T-1', revision: 1 })], hasMore: false, syncToken: 'tok-1' }));
    });
    const first = lifecycle.sync({ accountKey: 'user-A' });
    const second = lifecycle.sync({ accountKey: 'user-A', force: true });
    const third = lifecycle.sync({ accountKey: 'user-A', force: true });
    expect(calls).toBe(1);
    release();
    const results = await Promise.all([first, second, third]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(calls).toBe(1);
    lifecycle.setSyncRequester(async () => {
      calls += 1;
      return http(200, deltaPage({ items: [], hasMore: false, syncToken: 'tok-2' }));
    });
    const next = await lifecycle.sync({ accountKey: 'user-A' });
    expect(next.ok).toBe(true);
    expect(calls).toBe(2);
    lifecycle.close();
  });

  it('renderer 写成功回包 6 字段原样返回渲染层（不混入 accountKey）并回写缓存', async () => {
    const base = tempDir('radar-p1-3-renderer-echo-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
      if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json(baseTender({ id: 'T-1', revision: 5 }));
      if (url.pathname === '/v1/tenders/T-1/claim' && method === 'POST') {
        return json({ userId: 'u1', userName: '张三', claimedAt: '2026-12-24T00:00:00+08:00', revision: 6, contentVersion: 2, attachmentsVersion: 4, archiveState: 'active', archivedAt: null, archiveReason: null });
      }
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    fixture.lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5 }));
    const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/claim', action: 'tender.claim',
      json: {}, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'echo-key',
    });
    expect(result.ok).toBe(true);
    const data = (result as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      revision: 6, contentVersion: 2, attachmentsVersion: 4, archiveState: 'active', archivedAt: null, archiveReason: null,
    });
    expect(JSON.stringify(result)).not.toContain('accountKey');
    expect(fixture.lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 6, attachmentsVersion: 4, detailRevision: null });
    fixture.lifecycle.close();
  });
});

describe('P1-1b 账号路由与 unconfirmed 零写入', () => {
  it('unconfirmed 身份不发起同步请求、不写任何缓存行；delta 同步按 accountKey 隔离（A 的缓存不写进 B）', async () => {
    const base = tempDir('radar-p1-1b-account-sync-');
    const resolution: RadarAccountResolution = { state: 'unconfirmed' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    let calls = 0;
    lifecycle.setSyncRequester(async () => {
      calls += 1;
      return http(200, deltaPage({ items: [baseTender({ id: 'T-1', revision: 1 })], hasMore: false, syncToken: 'tok-a' }));
    });
    const blocked = await lifecycle.sync();
    expect(blocked).toMatchObject({ ok: false, status: 'identity_unconfirmed', error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(calls).toBe(0);
    for (const table of ['radar_tender', 'radar_sync_state', 'radar_attachment_cache', 'radar_tender_removed', 'radar_annotation_cache']) {
      expect((lifecycle.database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count).toBe(0);
    }
    // Explicit account sync routes only to that account bucket.
    const synced = await lifecycle.sync({ accountKey: 'user-A' });
    expect(synced).toMatchObject({ ok: true, syncToken: 'tok-a' });
    expect(lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 1 });
    expect(lifecycle.getTender('user-B', 'T-1')).toBeUndefined();
    expect(lifecycle.getSyncState('user-B')).toBeUndefined();
    lifecycle.close();
  });
});

describe('审核修复 B1/B2/B3/B7 + usage/me 403 豁免 + unconfirmed 补充', () => {
  it('B1 主进程写请求 500/网络/401 自动重试 0 次（1 次 HTTP，同 key 唯一），仅 GET 重试', async () => {
    const base = tempDir('radar-b1-write-retry-');
    const { session } = await loggedInPlatformSession(base);
    let mode: '500' | 'network' | '401' | 'ok' = '500';
    const headersSeen: Array<string | null> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
      if (url.pathname === '/v1/tenders/T-1' && (!init?.method || init.method === 'GET')) return json(baseTender({ id: 'T-1', revision: 5 }));
      if (url.pathname === '/v1/tenders/T-1/status' && init?.method === 'POST') {
        headersSeen.push(new Headers(init?.headers).get('idempotency-key'));
        if (mode === '500') return json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'boom' } }, 500);
        if (mode === 'network') throw new Error('network down');
        if (mode === '401') return json({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'expired' } }, 401);
        return json({ status: 'following', updatedAt: '2026-12-24T00:00:00+08:00', revision: 2 });
      }
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = radarRuntimeFixture(base, { platform: session, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    for (const next of ['500', 'network'] as const) {
      mode = next;
      const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
        method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
        json: { status: 'following' }, headers: { 'If-Match': 'W/"1"' }, idempotencyKey: `write-${next}`,
      });
      expect(result.ok, next).toBe(false);
    }
    const postCalls = () => fetchImpl.mock.calls.filter(([input, init]) => String(input).endsWith('/v1/tenders/T-1/status') && (init as RequestInit | undefined)?.method === 'POST');
    expect(postCalls()).toHaveLength(2);
    expect(headersSeen).toEqual(['write-500', 'write-network']);
    // 401 write: still exactly 1 HTTP attempt, no platform replay loop; ticket handling remains existing path.
    mode = '401';
    const unauthorized = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, headers: { 'If-Match': 'W/"1"' }, idempotencyKey: 'write-401',
    });
    expect(unauthorized).toMatchObject({ ok: false, error: { status: 401 } });
    expect(postCalls()).toHaveLength(3);
    expect(headersSeen).toEqual(['write-500', 'write-network', 'write-401']);
    fixture.lifecycle.close();
  }, 20_000);

  it('B2 旧写 404（预检与 POST 响应）及 TENDER_DELETED(current.deletedAt 空)：写 tombstone、删行、清附件索引+字节+批注、广播', async () => {
    for (const mode of ['precheck-404', 'post-404', 'deleted-without-date'] as const) {
      const base = tempDir(`radar-b2-${mode}-`);
      const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
        if (url.pathname === '/v1/tenders/T-1' && method === 'GET') {
          if (mode === 'precheck-404') return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
          return json(baseTender({ id: 'T-1', revision: 5 }));
        }
        if (url.pathname === '/v1/tenders/T-1/claim' && method === 'POST') {
          if (mode === 'post-404') return json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404);
          return json({
            error: {
              code: 'TENDER_DELETED', message: '商机已删除',
              current: { ...CURRENT, revision: 7, deletedAt: null },
            },
          }, 409);
        }
        return json({ code: 404 }, 404);
      }) as unknown as typeof fetch;
      const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
      const fixture = radarRuntimeFixture(base, {
        platform, fetchImpl,
        capabilities: mode === 'precheck-404'
          ? fakeProbe({ state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } })
          : fakeProbe({ state: 'ready', confirmed: true }),
      });
      fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, title: '旧标题', attachments: [] }));
      fixture.lifecycle.upsertAnnotation('user-A', { id: 'N-1', tenderId: 'T-1', body: 'x', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
      const written = await fixture.attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-1', revision: 5 }), 'a1', 'a.pdf', new Uint8Array([1, 2]));
      expect(written.ok).toBe(true);
      const events: Array<Record<string, unknown>> = [];
      fixture.lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
      // Old write path (no If-Match).
      const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
        method: 'POST', path: '/v1/tenders/T-1/claim', action: 'tender.claim', json: {}, idempotencyKey: `b2-${mode}`,
      });
      expect(result.ok).toBe(false);
      expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
      expect(fixture.lifecycle.getRemoved('user-A', 'T-1'), mode).toMatchObject({ reason: 'deleted', revision: mode === 'deleted-without-date' ? 7 : 5 });
      expect(fixture.lifecycle.listAnnotations('user-A', 'T-1')).toEqual([]);
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
      const bytes = await fixture.agentData.read('tender-radar', written.ok ? written.path : '', PRINCIPAL);
      expect(bytes).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(events.some((event) => event.deleted === true && event.tenderId === 'T-1')).toBe(true);
      const posts = fetchImpl.mock.calls.filter(([input, init]) => String(input).endsWith('/v1/tenders/T-1/claim') && (init as RequestInit | undefined)?.method === 'POST');
      if (mode === 'precheck-404') expect(posts).toHaveLength(0);
      else expect(posts).toHaveLength(1);
      fixture.lifecycle.close();
    }
  }, 20_000);

  it('B3 service 统一事务删除并清字节：markTenderDeleted / detail404 / applyConflictCurrent deleted / local action detail 404', async () => {
    const base = tempDir('radar-b3-delete-bytes-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL) => json({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404)) as unknown as typeof fetch;
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    // markTenderDeleted directly (no outer registration helper) must clear bytes.
    fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-mark', revision: 3, title: 'M', attachments: [] }));
    const markAtt = await fixture.attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-mark', revision: 3 }), 'a1', 'a.pdf', new Uint8Array([1]));
    expect(markAtt.ok).toBe(true);
    expect(await fixture.lifecycle.markTenderDeleted('user-A', 'T-mark', 'deleted', 4)).toBe(true);
    expect(fixture.lifecycle.getRemoved('user-A', 'T-mark')).toMatchObject({ reason: 'deleted', revision: 4 });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-mark')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', markAtt.ok ? markAtt.path : '', PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    // refreshTenderDetailWithEtag 404 path (also used by radar.lifecycle.tender.detail local action).
    fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-detail', revision: 5, title: 'D', attachments: [] }));
    fixture.lifecycle.upsertAnnotation('user-A', { id: 'N-d', tenderId: 'T-detail', body: 'x', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    const detailAtt = await fixture.attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-detail', revision: 5 }), 'a1', 'a.pdf', new Uint8Array([2]));
    expect(detailAtt.ok).toBe(true);
    const detail = await fixture.hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.lifecycle.tender.detail', { id: 'T-detail' });
    expect(detail).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.lifecycle.getTender('user-A', 'T-detail')).toBeUndefined();
    expect(fixture.lifecycle.getRemoved('user-A', 'T-detail')).toMatchObject({ reason: 'deleted' });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-detail')).toEqual([]);
    expect(fixture.lifecycle.listAnnotations('user-A', 'T-detail')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', detailAtt.ok ? detailAtt.path : '', PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    // applyConflictCurrent deleted branch directly (without outer helper) must clear bytes too.
    fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-conflict', revision: 5, title: 'C', attachments: [] }));
    const conflictAtt = await fixture.attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-conflict', revision: 5 }), 'a1', 'a.pdf', new Uint8Array([3]));
    expect(conflictAtt.ok).toBe(true);
    const conflict = await fixture.lifecycle.applyConflictCurrent('user-A', {
      ...CURRENT, id: 'T-conflict', revision: 6, deletedAt: '2026-12-25T00:00:00+08:00',
    }, 'TENDER_DELETED');
    expect(conflict?.deleted).toBe(true);
    expect(fixture.lifecycle.getTender('user-A', 'T-conflict')).toBeUndefined();
    expect(fixture.lifecycle.getRemoved('user-A', 'T-conflict')).toMatchObject({ reason: 'deleted', revision: 6 });
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-conflict')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', conflictAtt.ok ? conflictAtt.path : '', PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    fixture.lifecycle.close();
  });

  it('B7 真实 hub 返回 ACCESS_DISABLED：同步结果/失败码保留 ACCESS_DISABLED（原始 PLATFORM_ACCESS_DISABLED），登录票保留', async () => {
    const base = tempDir('radar-b7-access-disabled-hub-');
    const { secrets, session } = await loggedInPlatformSession(base);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/tenders/delta') return json({ error: { code: 'ACCESS_DISABLED', message: '接入关闭' } }, 403);
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = radarRuntimeFixture(base, { platform: session, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    fixture.lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 1 }));
    fixture.lifecycle.ensureSyncState('user-A');
    fixture.lifecycle.commitSyncToken('user-A', 'token-old', { full: true });
    const generationBefore = fixture.lifecycle.getSyncState('user-A')?.generation;
    const result = await fixture.lifecycle.sync({ accountKey: 'user-A' });
    expect(result).toMatchObject({
      ok: false, status: 'forbidden', forbidden: true,
      error: { code: 'ACCESS_DISABLED', originalCode: 'PLATFORM_ACCESS_DISABLED', status: 403 },
    });
    expect(fixture.lifecycle.getSyncState('user-A')).toMatchObject({ syncToken: null, rebuilding: 1, lastErrorCode: 'ACCESS_DISABLED' });
    // Shared handler + service ensureMetadataCleared must advance generation exactly once (nonblocking #2).
    expect(fixture.lifecycle.getSyncState('user-A')?.generation).toBe((generationBefore ?? 1) + 1);
    expect(fixture.lifecycle.listTenders('user-A')).toEqual([]);
    // Login ticket retained (ACCESS_DISABLED is read 403, not 401).
    expect(await secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();
    expect(session.resolveAccount()).toEqual({ state: 'confirmed', accountKey: 'user-A' });
    fixture.lifecycle.close();
  }, 20_000);

  it('附加：/v1/usage 与 /v1/me 403 不触发雷达缓存/附件索引字节清空与 token 重置；其它读 403 仍清理', async () => {
    const base = tempDir('radar-usage-403-');
    const { secrets, session } = await loggedInPlatformSession(base);
    let pathMode: 'usage' | 'me' | 'tender' = 'usage';
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/tenders/T-1' && pathMode === 'tender') return json({ error: { code: 'FORBIDDEN', message: 'no radar' } }, 403);
      if (url.pathname === '/v1/usage' || url.pathname === '/v1/me') return json({ error: { code: 'FORBIDDEN', message: 'not allowed' } }, 403);
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const fixture = radarRuntimeFixture(base, { platform: session, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, attachments: [] }));
    fixture.lifecycle.ensureSyncState('user-A');
    fixture.lifecycle.commitSyncToken('user-A', 'token-keep', { full: true });
    const att = await fixture.attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-1', revision: 5 }), 'a1', 'a.pdf', new Uint8Array([4]));
    expect(att.ok).toBe(true);
    const generationBefore = fixture.lifecycle.getSyncState('user-A')?.generation;

    for (const mode of ['usage', 'me'] as const) {
      pathMode = mode;
      const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, { method: 'GET', path: `/${'v1'}/${mode}` });
      expect(result, mode).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
      expect(fixture.lifecycle.getTender('user-A', 'T-1'), mode).toMatchObject({ revision: 5 });
      expect(fixture.lifecycle.getSyncState('user-A')?.syncToken, mode).toBe('token-keep');
      expect(fixture.lifecycle.getSyncState('user-A')?.generation, mode).toBe(generationBefore);
      expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1'), mode).toHaveLength(1);
      expect(await fixture.agentData.read('tender-radar', att.ok ? att.path : '', PRINCIPAL), mode).toMatchObject({ ok: true });
      expect(await secrets.get(PLATFORM_SESSION_KEY), mode).not.toBeNull();
    }

    pathMode = 'tender';
    const forbidden = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, { method: 'GET', path: '/v1/tenders/T-1' });
    expect(forbidden).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', status: 403 } });
    expect(fixture.lifecycle.getTender('user-A', 'T-1')).toBeUndefined();
    expect(fixture.lifecycle.getSyncState('user-A')?.syncToken).toBeNull();
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toEqual([]);
    expect(await fixture.agentData.read('tender-radar', att.ok ? att.path : '', PRINCIPAL)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fixture.lifecycle.getSyncState('user-A')?.generation).toBe((generationBefore ?? 1) + 1);
    expect(await secrets.get(PLATFORM_SESSION_KEY)).not.toBeNull();
    fixture.lifecycle.close();
  }, 20_000);

  it('unconfirmed 补充：local action 写/工具写/附件写/同步均拒绝且不创建账号桶文件', async () => {
    const base = tempDir('radar-unconfirmed-supplement-');
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'audit', ts: 1 })) } as unknown as AuditStore;
    const agentData = new AgentDataService({ dataDir: base, audit, storage: safeStorage() });
    const agentDataSessions = new AgentDataSessionRegistry();
    agentDataSessions.register('session-1', 'user-1');
    const resolution: RadarAccountResolution = { state: 'unconfirmed' };
    const lifecycle = new RadarLifecycleService({ dataDir: base, resolveAccount: () => resolution, now: () => 1000 });
    const attachments = new TenderRadarAttachmentCache({ agentData, lifecycle, resolveAccount: () => resolution, now: () => 1000 });
    const runtime = {
      dataDir: base, audit, subject: { userId: 'user-1' }, agentData, agentDataSessions,
      chatSessions: new Map(), executor: { register: vi.fn() },
      platform: { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk' }) },
      radarLifecycle: lifecycle, radarAttachments: attachments,
      radarCapabilities: fakeProbe({ state: 'ready', confirmed: true }),
    } as unknown as Runtime;
    const hub = new ExternalServiceHub({ dataDir: base, audit, safeStorage: safeStorage(), fetchImpl: vi.fn(async () => json({}, 404)) as unknown as typeof fetch });
    registerTenderRadarExternalService(hub, runtime);
    runtime.externalServices = hub;
    wireRadarLifecycleTransport(runtime, hub);
    expect(await hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'personal.manual.save', { item: { id: 'M-1', title: 'x' } }))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(await hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.annotation.draft.save', {
      tenderId: 'T-1', draft: { body: 'x', updatedAt: '2026-01-01T00:00:00Z', baseRevision: 0 },
    })).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(await hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.lifecycle.sync', {}))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    const toolRequest = vi.fn(async () => ({ ok: true as const, data: {} }));
    const toolWrite = await tenderRadarRemoteExecutor(runtime)({
      toolName: 'tender.status', args: { targetTenderId: 'T-1', status: 'following' }, owner: OWNER,
      targetTenderId: 'T-1', target: { id: 'T-1' }, request: toolRequest,
    });
    expect(toolWrite).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(toolRequest).not.toHaveBeenCalled();
    expect(await attachments.writeAttachment(PRINCIPAL, { id: 'T-1', version: 1 }, 'a1', 'a.pdf', new Uint8Array([1])))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    expect(await attachments.readAttachment(PRINCIPAL, { id: 'T-1', version: 1 }, 'a1', 'a.pdf'))
      .toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
    const accountsDir = join(base, 'agent-data', 'tender-radar', 'user-1', 'personal', 'accounts');
    // No account bucket file/dir created for unconfirmed identity.
    expect(existsSync(accountsDir)).toBe(false);
    lifecycle.close();
  });
});

describe('B4 主进程 status.note trim 校验与逐字透传', () => {
  it('trim 后 4000 emoji 通过且原文逐字到达传输层；trim 后 4001 emoji 本地拒绝零 HTTP', async () => {
    const base = tempDir('radar-b4-note-main-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const statusBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
      if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json(baseTender({ id: 'T-1', revision: 5 }));
      if (url.pathname === '/v1/tenders/T-1/status' && method === 'POST') {
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : {};
        statusBodies.push(body);
        return json({ status: 'won', updatedAt: '2026-12-24T18:00:00+08:00', revision: 6, contentVersion: 2, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null });
      }
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    fixture.lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5 }));
    const emoji4000 = '😀'.repeat(4000);
    const spacedShort = '  已中标：含首尾空格逐字发送  ';
    const ok = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'won', note: emoji4000 }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'note-ok',
    });
    expect(ok.ok).toBe(true);
    expect(statusBodies).toHaveLength(1);
    expect(statusBodies[0]).toEqual({ status: 'won', note: emoji4000 });
    const okSpaced = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'won', note: spacedShort }, headers: { 'If-Match': 'W/"6"' }, idempotencyKey: 'note-spaced',
    });
    expect(okSpaced.ok).toBe(true);
    expect(statusBodies[1]).toEqual({ status: 'won', note: spacedShort });
    // N1: platform counts raw runes; whitespace-padded 4000 emoji is 4004 raw runes -> local reject zero HTTP.
    const rawTooLong = '  ' + emoji4000 + '  ';
    const rawRejected = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'won', note: rawTooLong }, headers: { 'If-Match': 'W/"7"' }, idempotencyKey: 'note-raw-too-long',
    });
    expect(rawRejected).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    const trimmedTooLong = '  ' + '😀'.repeat(4001) + '  ';
    const rejected = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'won', note: trimmedTooLong }, headers: { 'If-Match': 'W/"7"' }, idempotencyKey: 'note-too-long',
    });
    expect(rejected).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    expect(statusBodies).toHaveLength(2);
    fixture.lifecycle.close();
  });
});

describe('R3 反例：分析子资源 cancel/feedback/export 404 不删除 tender 缓存/附件字节/列表行', () => {
  it.each([
    ['analysis.cancel', '/v1/analyses/A-1/cancel'],
    ['analysis.feedback', '/v1/analyses/A-1/feedback'],
    ['analysis.export', '/v1/analyses/A-1/export?format=md'],
  ] as const)('%s 404 NOT_FOUND 仅动作级错误：父 tender/附件索引/字节/批注仍在，无删除事件', async (action, rawPath) => {
    const base = tempDir('radar-r3-analysis-404-');
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const postPath = rawPath.split('?')[0]!;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['admin', 'sales'] });
      if (url.pathname === '/v1/analyses/A-1' && method === 'GET') {
        return json({ analysisId: 'A-1', tenderId: 'T-1', type: 'team', visibility: 'team', status: 'running', version: 2, tenantId: 't1' });
      }
      if (url.pathname === '/v1/tenders/T-1' && method === 'GET') {
        return json(baseTender({
          id: 'T-1', revision: 5, tenantId: 't1',
          analysisSummary: { analysisId: 'A-1', type: 'team', version: 2, status: 'running' },
        }));
      }
      if (url.pathname === postPath && method === 'POST') {
        return json({ error: { code: 'NOT_FOUND', message: 'analysis not found' } }, 404);
      }
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: fakeProbe({ state: 'ready', confirmed: true }) });
    fixture.lifecycle.upsertTenderFromDetail('user-A', baseTender({ id: 'T-1', revision: 5, title: '仍存在', attachments: [] }));
    fixture.lifecycle.upsertAnnotation('user-A', { id: 'N-1', tenderId: 'T-1', body: 'x', authorId: 'u', authorName: 'u', createdAt: 't', updatedAt: 't' });
    const written = await fixture.attachments.writeAttachment(PRINCIPAL, baseTender({ id: 'T-1', revision: 5 }), 'a1', 'a.pdf', new Uint8Array([1, 2]));
    expect(written.ok).toBe(true);
    const events: Array<Record<string, unknown>> = [];
    fixture.lifecycle.onCacheChanged((event) => events.push(event as unknown as Record<string, unknown>));
    const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: postPath, action,
      ...(action === 'analysis.feedback' ? { json: { verdict: 'worthwhile', reason: '值得' } } : { json: {} }),
      headers: { 'If-Match': 'W/"5"' }, idempotencyKey: `r3-${action}`,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', status: 404 } });
    expect(fixture.lifecycle.getTender('user-A', 'T-1')).toMatchObject({ revision: 5, title: '仍存在' });
    expect(fixture.lifecycle.getRemoved('user-A', 'T-1')).toBeUndefined();
    expect(fixture.lifecycle.listAttachmentIndex('user-A', 'T-1')).toHaveLength(1);
    expect(fixture.lifecycle.listAnnotations('user-A', 'T-1')).toHaveLength(1);
    expect(await fixture.agentData.read('tender-radar', written.ok ? written.path : '', PRINCIPAL)).toMatchObject({ ok: true });
    expect(events.some((event) => event.deleted === true || event.reason === 'tender-removed')).toBe(false);
    fixture.lifecycle.close();
  }, 20_000);
});

describe('P1-7 legacy 0.1.7 main-process regression: no /delta, no sync_state, old query/write bodies, capability unknown', () => {
  it('old /v1/me without capabilities + empty list => legacy; no /delta; no radar_sync_state rows; no P1 list query keys', async () => {
    const base = tempDir('radar-p1-7-legacy-main-');
    const requests: Array<{ path: string; method: string; query: URLSearchParams; headers: Headers }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      requests.push({ path: url.pathname, method, query: url.searchParams, headers: new Headers(init?.headers) });
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', displayName: '旧用户', tenantId: 't1', roles: ['sales'], permissions: [] });
      if (url.pathname === '/v1/tenders') return json({ items: [], page: { hasMore: false, total: 0 }, counts: { all: 0 } });
      if (url.pathname === '/v1/tenders/delta') return json({ error: { code: 'NOT_FOUND', message: 'old stub' } }, 404);
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const probe = new RadarCapabilityProbe({ fetchImpl });
    const snapshot = await probe.probe({ accountKey: 'user-A', baseUrl: 'https://platform.example', token: 'spk_ticket' });
    expect(snapshot).toMatchObject({ state: 'legacy', legacy: true, confirmed: true });
    const fixture = radarRuntimeFixture(base, { platform, fetchImpl, capabilities: probe });

    // Empty tender list does not misclassify the server (capability detection is /v1/me only).
    // Drive the legacy list through the real renderer client -> hub chain (never self-compose the
    // query in the test): the captured wire query/headers must be exactly old-params-only.
    const hubTransport: TenderRadarTransport = {
      request: async <T>(request: Parameters<TenderRadarTransport['request']>[0]) => {
        const result = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
          method: request.method, path: request.path,
          ...(request.query ? { query: request.query } : {}),
          ...(request.headers ? { headers: request.headers } : {}),
        });
        if (!result.ok) return { status: result.error.status ?? 500, headers: {}, data: { error: result.error } } as never;
        return { status: result.status, headers: result.headers ?? {}, data: result.data as T };
      },
      subscribe: () => (async function* () {})() as AsyncIterable<never>,
    };
    const legacyClient = new TenderRadarClient({ transport: hubTransport, maxRetries: 0 });
    const list = await legacyClient.listTenders({ limit: 100 });
    expect(list.items).toEqual([]);
    const listRequest = requests.filter((entry) => entry.path === '/v1/tenders').at(-1)!;
    expect([...listRequest.query.keys()].sort()).toEqual(['limit']);
    expect([...listRequest.query.entries()]).toEqual([['limit', '100']]);
    expect(listRequest.query.has('archiveState')).toBe(false);
    expect(listRequest.query.has('buyer')).toBe(false);
    expect(listRequest.query.has('deadlineFrom')).toBe(false);
    expect(listRequest.query.has('deadlineTo')).toBe(false);
    expect(listRequest.headers.get('if-match')).toBeNull();
    expect([...listRequest.headers.keys()].some((key) => key.toLowerCase() === 'if-match')).toBe(false);
    // The legacy server must not be asked for /delta by the renderer path either.
    expect(requests.some((entry) => entry.path === '/v1/tenders/delta')).toBe(false);

    const sync = await fixture.hub.invokeLocalAction(OWNER, TENDER_RADAR_SERVICE, 'radar.lifecycle.sync', { archiveState: 'active' });
    expect(sync).toMatchObject({ ok: true, data: { ok: true, skipped: true, reason: 'legacy' } });
    expect(requests.some((entry) => entry.path === '/v1/tenders/delta')).toBe(false);
    expect(fixture.lifecycle.getSyncState('user-A')).toBeUndefined();
    const rows = fixture.lifecycle.database.prepare('SELECT COUNT(*) AS count FROM radar_sync_state').get() as { count: number };
    expect(rows.count).toBe(0);
    fixture.lifecycle.close();
  });

  it('old status write body is exactly {status}; new note body keys [note,status] with note verbatim and no revision/ifMatch', async () => {
    const base = tempDir('radar-p1-7-legacy-body-');
    const bodies: unknown[] = [];
    const headersSeen: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['sales'] });
      if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json(baseTender({ id: 'T-1', revision: 5 }));
      if (url.pathname === '/v1/tenders/T-1/status' && method === 'POST') {
        bodies.push(typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body);
        headersSeen.push(Object.fromEntries(new Headers(init?.headers).entries()));
        return json({ status: 'following', updatedAt: '2026-12-24T00:00:00+08:00' });
      }
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const fixture = radarRuntimeFixture(base, {
      platform, fetchImpl,
      capabilities: fakeProbe({ state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } }),
    });
    fixture.lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5 }));
    const oldBody = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, headers: { 'If-Match': 'W/"5"' }, idempotencyKey: 'legacy-old-body',
    });
    expect(oldBody).toMatchObject({ ok: true });
    expect(bodies[0]).toEqual({ status: 'following' });
    expect(Object.keys(bodies[0] as Record<string, unknown>)).toEqual(['status']);
    expect(headersSeen[0]?.['if-match']).toBeUndefined();
    expect(headersSeen[0]?.['idempotency-key']).toBe('legacy-old-body');

    const withNote = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'won', note: '  已中标，说明  ' }, idempotencyKey: 'legacy-note-body',
    });
    expect(withNote).toMatchObject({ ok: true });
    expect(bodies[1]).toEqual({ status: 'won', note: '  已中标，说明  ' });
    expect(Object.keys(bodies[1] as Record<string, unknown>).sort()).toEqual(['note', 'status']);
    expect(JSON.stringify(bodies[1])).not.toMatch(/revision|ifMatch/);
    fixture.lifecycle.close();
  });

  it('legacy 409/404 without current keeps one old-semantic error, no auto replay; old key is not assumed to dedupe', async () => {
    const base = tempDir('radar-p1-7-legacy-errors-');
    let mode: 'conflict' | 'notfound' = 'conflict';
    let statusPosts = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/me') return json({ userId: 'user-A', tenantId: 't1', roles: ['sales'] });
      if (url.pathname === '/v1/tenders/T-1/status' && method === 'POST') {
        statusPosts += 1;
        return mode === 'conflict'
          ? json({ error: { code: 'CONFLICT', message: '已被他人认领' } }, 409)
          : json({ error: { code: 'NOT_FOUND', message: '商机不存在' } }, 404);
      }
      if (url.pathname === '/v1/tenders/T-1' && method === 'GET') return json(baseTender({ id: 'T-1', revision: 5 }));
      return json({ code: 404 }, 404);
    }) as unknown as typeof fetch;
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const platform = { resolveAccount: () => resolution, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }) };
    const fixture = radarRuntimeFixture(base, {
      platform, fetchImpl,
      capabilities: fakeProbe({ state: 'legacy', legacy: true, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } }),
    });
    fixture.lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 5 }));
    const conflict = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, idempotencyKey: 'old-key-1',
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect((conflict as { error?: { current?: unknown } }).error?.current).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(statusPosts).toBe(1);

    mode = 'notfound';
    const notFound = await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, idempotencyKey: 'old-key-2',
    });
    expect(notFound).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(statusPosts).toBe(2);
    // Repeating an old write with the same key still hits the server (old endpoints ignore Idempotency-Key).
    await fixture.hub.request(OWNER, TENDER_RADAR_SERVICE, {
      method: 'POST', path: '/v1/tenders/T-1/status', action: 'tender.status',
      json: { status: 'following' }, idempotencyKey: 'old-key-2',
    });
    expect(statusPosts).toBe(3);
    fixture.lifecycle.close();
  });

  it('confirmed account without capability probe: tool write returns CAPABILITY_UNKNOWN with zero HTTP', async () => {
    const resolution: RadarAccountResolution = { state: 'confirmed', accountKey: 'user-A' };
    const runtime = {
      platform: { resolveAccount: () => resolution },
      radarCapabilities: undefined,
    } as unknown as Runtime;
    const request = vi.fn(async () => ({ ok: true as const, data: {} }));
    const result = await tenderRadarRemoteExecutor(runtime)({
      toolName: 'tender.status', args: { status: 'following' }, owner: OWNER,
      targetTenderId: 'T-1', target: { id: 'T-1' }, request,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNKNOWN' } });
    expect(request).not.toHaveBeenCalled();
  });

  it('hook-only account-level attachment cleanup calls the hook (undefined tenderId) and keeps index rows on failure', async () => {
    const base = tempDir('radar-p1-7-hook-only-');
    const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
    lifecycle.upsertTenderFromList('user-A', baseTender({ id: 'T-1', revision: 3 }));
    lifecycle.upsertAttachmentIndex('user-A', {
      tenderId: 'T-1', attachmentId: 'a1', attachmentsVersion: 1,
      name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 3, path: 'x',
      downloadedAt: 1, lastAccessAt: 1, superseded: 0, archivedOwner: 0,
    });
    const hook = vi.fn(async () => ({ ok: false, failedCount: 1, failureCodes: { EACCES: 1 } }));
    lifecycle.setAttachmentCleanupHook(hook);
    const outcome = await lifecycle.cleanupAccountAttachments('user-A', 'forbidden');
    expect(outcome.ok).toBe(false);
    expect(hook).toHaveBeenCalledWith('user-A', undefined, 'forbidden');
    expect(lifecycle.listAttachmentIndex('user-A')).toHaveLength(1);
    lifecycle.close();
  });
});
