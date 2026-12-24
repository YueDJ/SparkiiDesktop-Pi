import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  effectiveAccountId,
  newProject,
  normalizeProject,
  normalizeSourceSnapshot,
  readProject,
  snapshotFromTender,
  type ProjectFile,
} from '../shared/bid-project/project-store.js';
import { canExportProject, partitionProjects, projectOwnership } from '../shared/bid-project/project-ownership.js';
import {
  LEGACY_PROJECT_LIST_CACHE_KEY,
  PROJECT_LIST_CACHE_KEY_PREFIX,
  clearProjectListCache,
  dropLegacyProjectListCache,
  planProjectListPaint,
  projectListCacheKey,
  readProjectListCache,
  seedProjectListPaint,
  writeProjectListCache,
  type ProjectListCache,
} from '../shared/bid-project/project-list-cache.js';
import { buildImportedFallbackView } from '../agents/tender-radar/surface/imported-fallback.js';
import { createProjectTitleResolver } from '../electron/main/chat-session-titles.js';
import {
  claimProjects,
  claimedProjectContent,
  parseClaimCandidate,
  precheckProjectClaim,
  type ProjectClaimHost,
} from '../electron/main/project-claim.js';
import { writeProjectClaimAtomic } from '../electron/main/security/project-claim-write.js';

function baseProject(over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    ...newProject({ id: 'bid-1', name: '项目一', workspacePath: 'C:/w/p1' }),
    status: 'drafting',
    updatedAt: 1234,
    progress: { done: 2, total: 5 },
    ...over,
  };
}

function radarProject(accountId: string | undefined, name: string, id = 'bid-r'): ProjectFile {
  return baseProject({
    id,
    name,
    source: {
      kind: 'tender-radar',
      targetTenderId: 'T-1',
      importedAt: 1700000000000,
      ...(accountId !== undefined ? { accountId } : {}),
      snapshot: { title: `${name} 原标题`, buyer: '采购人', deadline: '2026-12-31T09:00:00+08:00', contentVersion: 3, fetchedAt: 1700000000000 },
    },
  });
}

describe('P1-6 §8.1 ProjectSource accountId/snapshot normalization', () => {
  it('round-trips accountId and snapshot fields, trimming accountId and keeping title raw', () => {
    const longTitle = '长'.repeat(200);
    const normalized = normalizeProject(baseProject({
      source: {
        kind: 'tender-radar',
        targetTenderId: ' T-1 ',
        importedAt: 10,
        accountId: '  user-A  ',
        snapshot: {
          title: longTitle,
          buyer: ' 某采购人 ',
          deadline: '2026-12-31T09:00:00+08:00',
          contentVersion: 7,
          fetchedAt: 123,
        },
      },
    }));
    expect(normalized.source).toEqual({
      kind: 'tender-radar',
      targetTenderId: 'T-1',
      importedAt: 10,
      accountId: 'user-A',
      snapshot: {
        title: longTitle,
        buyer: ' 某采购人 ',
        deadline: '2026-12-31T09:00:00+08:00',
        contentVersion: 7,
        fetchedAt: 123,
      },
    });
    expect(effectiveAccountId(normalized.source)).toBe('user-A');
  });

  it('treats missing/empty accountId as local and drops invalid snapshot fields without dropping source', () => {
    const missing = normalizeProject(baseProject({
      source: { kind: 'tender-radar', targetTenderId: 'T-1', importedAt: 1, accountId: '   ' } as never,
    }));
    expect(missing.source).toEqual({ kind: 'tender-radar', targetTenderId: 'T-1', importedAt: 1 });
    expect(effectiveAccountId(missing.source)).toBe('local');
    expect(effectiveAccountId(undefined)).toBe('local');

    const invalidSnapshot = normalizeProject(baseProject({
      source: {
        kind: 'tender-radar',
        targetTenderId: 'T-2',
        importedAt: 2,
        accountId: 'user-A',
        snapshot: {
          title: '有效标题',
          buyer: 42,
          deadline: null,
          contentVersion: '3',
          fetchedAt: 99,
          archived: true,
        } as never,
      },
    }));
    expect(invalidSnapshot.source).toEqual({
      kind: 'tender-radar',
      targetTenderId: 'T-2',
      importedAt: 2,
      accountId: 'user-A',
      snapshot: { title: '有效标题', fetchedAt: 99 },
    });
    // 缺 title / fetchedAt -> snapshot 视为缺失，但 source 保留
    expect(normalizeSourceSnapshot({ buyer: 'x', fetchedAt: 1 })).toBeUndefined();
    expect(normalizeSourceSnapshot({ title: 'x' })).toBeUndefined();
    expect(normalizeSourceSnapshot(null)).toBeUndefined();
    expect(normalizeSourceSnapshot({ title: 123, fetchedAt: 'x' })).toBeUndefined();
  });

  it('sourceTag round-trips accountId and snapshot through the main-process resolver cache', async () => {
    const source = {
      kind: 'tender-radar', targetTenderId: 'T-1', importedAt: 1700000000000, accountId: 'user-A',
      snapshot: { title: '平台标题', buyer: '采购人', deadline: '2026-12-31T09:00:00+08:00', contentVersion: 3, fetchedAt: 5 },
    };
    const resolver = createProjectTitleResolver({
      readProjectFile: async () => ({ ok: true, content: JSON.stringify({ id: 'bid-1', name: '项目', status: 'setup', source }) }),
      projectMtime: async () => 1,
    });
    const hit = await resolver.findLatestBySource([{ id: 's1', workspacePath: 'C:/w/s1' }], () => true);
    expect(hit?.source).toEqual(source);
  });

  it('dropLegacyProjectListCache removes old v1 and legacy userId-keyed v2 entries but keeps opaque scopes', () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value); },
      removeItem: (key: string) => { backing.delete(key); },
      key: (index: number) => [...backing.keys()][index] ?? null,
      get length() { return backing.size; },
    };
    backing.set(LEGACY_PROJECT_LIST_CACHE_KEY, '{}');
    backing.set(projectListCacheKey('user-A'), '{}');
    backing.set(projectListCacheKey('scope_a'), '{}');
    dropLegacyProjectListCache(storage);
    expect(backing.has(LEGACY_PROJECT_LIST_CACHE_KEY)).toBe(false);
    expect(backing.has(projectListCacheKey('user-A'))).toBe(false);
    expect(backing.has(projectListCacheKey('scope_a'))).toBe(true);
  });

  it('maps buyer field too and validates malformed accountId on claim', () => {
    expect(snapshotFromTender({ title: '用 buyer 的商机', buyer: 'buyer 采购人', version: 1 }, 42)).toEqual({
      title: '用 buyer 的商机', buyer: 'buyer 采购人', contentVersion: 1, fetchedAt: 42,
    });
    const malformed = { ...radarProject(undefined, '畸形'), source: { kind: 'tender-radar', targetTenderId: 'T-1', importedAt: 1, accountId: 123 } };
    expect(parseClaimCandidate(JSON.stringify(malformed))).toMatchObject({ ok: false, code: 'CLAIM_FAILED' });
    const invalid = { ...radarProject(undefined, '畸形2'), source: { kind: 'tender-radar', targetTenderId: 'T-1', importedAt: 1, accountId: 'bad/id' } };
    expect(parseClaimCandidate(JSON.stringify(invalid))).toMatchObject({ ok: false, code: 'CLAIM_FAILED' });
  });

  it('reading an old project treats it as local without rewriting project.json', async () => {
    const legacy = { ...baseProject(), source: { kind: 'tender-radar', targetTenderId: 'T-old', importedAt: 1 } };
    const content = JSON.stringify(legacy, null, 2);
    const workspaceWrite = vi.fn();
    (globalThis as any).window = globalThis;
    (globalThis as any).sparkii = {
      workspaceRead: vi.fn(async () => ({ ok: true, op: 'read', path: 'project.json', content })),
      workspaceWrite,
    };
    try {
      const read = await readProject('s-old');
      expect(read?.source).toEqual(legacy.source);
      expect(effectiveAccountId(read?.source)).toBe('local');
      expect(workspaceWrite).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as any).sparkii;
    }
  });

  it('builds snapshot from verified tender using purchaser and contentVersion ?? version', () => {
    expect(snapshotFromTender({
      title: '平台原题',
      purchaser: '平台采购人',
      deadline: '2026-12-31T09:00:00+08:00',
      contentVersion: 5,
      version: 2,
    }, 1000)).toEqual({
      title: '平台原题',
      buyer: '平台采购人',
      deadline: '2026-12-31T09:00:00+08:00',
      contentVersion: 5,
      fetchedAt: 1000,
    });
    expect(snapshotFromTender({ title: '旧响应', version: 2 }, 1000)).toEqual({
      title: '旧响应', contentVersion: 2, fetchedAt: 1000,
    });
    expect(snapshotFromTender({ purchaser: '缺失标题' }, 1000)).toBeUndefined();
  });
});

describe('P1-6 §8.2 N4 project ownership and account-scoped cache', () => {
  const accountA = { state: 'confirmed' as const, scopeId: 'scope_a' };
  const accountB = { state: 'confirmed' as const, scopeId: 'scope_b' };
  const localAccount = { state: 'local' as const, scopeId: 'local' };

  it('keeps manual/historical projects visible for every account and excludes them from unclaimed', () => {
    const manual = baseProject({ id: 'm1', name: '手动项目' });
    for (const account of [accountA, accountB, localAccount]) {
      expect(projectOwnership(manual, account)).toBe('manual');
      const part = partitionProjects([manual], account);
      expect(part.visible.map((p) => p.id)).toEqual(['m1']);
      expect(part.unclaimed).toEqual([]);
      expect(canExportProject(manual, account)).toBe(true);
    }
  });

  it('separates current account radar project, local unclaimed, and foreign projects', () => {
    const a = radarProject('scope_a', 'A 的项目', 'a');
    const b = radarProject('scope_b', 'B 的项目', 'b');
    const local = radarProject(undefined, '旧本机项目', 'l');
    const partA = partitionProjects([a, b, local], accountA);
    expect(partA.visible.map((p) => p.id)).toEqual(['a']);
    expect(partA.unclaimed.map((p) => p.id)).toEqual(['l']);
    expect(partA.foreign.map((p) => p.id)).toEqual(['b']);
    expect(canExportProject(a, accountA)).toBe(true);
    expect(canExportProject(b, accountA)).toBe(false);
    expect(canExportProject(local, accountA)).toBe(false);

    const partB = partitionProjects([a, b, local], accountB);
    expect(partB.visible.map((p) => p.id)).toEqual(['b']);
    expect(partB.foreign.map((p) => p.id)).toEqual(['a']);

    // unconfirmed hides everything including manual projects
    const unconfirmed = { state: 'unconfirmed' as const };
    expect(partitionProjects([a, baseProject()], unconfirmed).visible).toEqual([]);
    expect(projectOwnership(baseProject(), unconfirmed)).toBe('foreign');
  });

  it('uses opaque scope keys, never reads v1, strips raw userId from values, and isolates accounts', () => {
    expect(projectListCacheKey('scope_a')).toBe(`${PROJECT_LIST_CACHE_KEY_PREFIX}scope_a`);
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value); },
      removeItem: (key: string) => { backing.delete(key); },
      clear: () => backing.clear(),
      key: (index: number) => [...backing.keys()][index] ?? null,
      get length() { return backing.size; },
    };
    const cacheA: ProjectListCache = {
      'C:/w/p1': {
        workspacePath: 'C:/w/p1', sessionId: 's1', name: 'A 项目', stamp: 1, savedAt: 1, checkedAt: 1,
        updatedAt: 1, project: radarProject('scope_a', 'A 项目'), unreadableReason: null, summaryVersion: null, summary: null,
      },
    };
    const cacheB: ProjectListCache = {
      'C:/w/p2': {
        workspacePath: 'C:/w/p2', sessionId: 's2', name: 'B 项目', stamp: 1, savedAt: 1, checkedAt: 1,
        updatedAt: 1, project: radarProject('scope_b', 'B 项目'), unreadableReason: null, summaryVersion: null, summary: null,
      },
    };
    // legacy v1 row must be ignored after upgrade
    storage.setItem(LEGACY_PROJECT_LIST_CACHE_KEY, JSON.stringify(cacheA));
    expect(readProjectListCache(storage, 'scope_a')).toEqual({});

    // even if a caller passes raw userId in a project source, writeProjectListCache strips it
    const rawLeakCache: ProjectListCache = {
      'C:/w/raw': { ...cacheA['C:/w/p1']!, workspacePath: 'C:/w/raw', project: radarProject('user-A', 'raw') },
    };
    writeProjectListCache(rawLeakCache, storage, 'scope_a');
    expect(storage.getItem(projectListCacheKey('scope_a')) ?? '').not.toContain('user-A');
    storage.removeItem(projectListCacheKey('scope_a'));

    writeProjectListCache(cacheA, storage, 'scope_a');
    writeProjectListCache(cacheB, storage, 'scope_b');
    expect(Object.keys(readProjectListCache(storage, 'scope_a'))).toEqual(['C:/w/p1']);
    expect(readProjectListCache(storage, 'scope_a')['C:/w/p2']).toBeUndefined();
    expect(readProjectListCache(storage, 'scope_b')['C:/w/p1']).toBeUndefined();
    expect([...backing.keys()].every((key) => !key.includes('user-'))).toBe(true);
    expect([...backing.values()].every((value) => !value.includes('user-'))).toBe(true);

    // another account's rows are not painted even if a cache is tampered with
    const mixed: ProjectListCache = { ...cacheA, ...cacheB };
    const paint = planProjectListPaint(
      [
        { workspacePath: 'C:/w/p1', sessionId: 's1', stamp: 1, fallbackName: 'A' },
        { workspacePath: 'C:/w/p2', sessionId: 's2', stamp: 1, fallbackName: 'B' },
      ],
      mixed,
      { now: 2, account: accountA },
    );
    expect(paint.rows.map((row) => row.name)).toEqual(['A 项目']);

    // seedProjectListPaint filters foreign cached rows for the account
    const foreignCache: ProjectListCache = {
      'C:/w/sanitized': {
        workspacePath: 'C:/w/sanitized', sessionId: 's1', name: '当前', stamp: 1, savedAt: 1, checkedAt: 1,
        updatedAt: 1, project: radarProject('scope_a', '当前'), unreadableReason: null, summaryVersion: null, summary: null,
      },
      'C:/w/foreign': {
        workspacePath: 'C:/w/foreign', sessionId: 's2', name: '他号', stamp: 1, savedAt: 1, checkedAt: 1,
        updatedAt: 1, project: radarProject('scope_b', '他号'), unreadableReason: null, summaryVersion: null, summary: null,
      },
    };
    const seeded = seedProjectListPaint(foreignCache, { account: accountA });
    expect(seeded.rows.map((row) => row.name)).toEqual(['当前']);
    expect(seeded.sessions).toEqual({ 'C:/w/sanitized': 's1' });

    clearProjectListCache(storage);
    expect([...backing.keys()]).toEqual([]);
  });
});

describe('P1-6 §8.3 snapshot fallback is neutral and never fabricates fields', () => {
  it('renders recorded snapshot fields line', () => {
    const view = buildImportedFallbackView({
      projectName: '项目名',
      importedAt: 1700000000000,
      snapshot: { title: '原始标题', buyer: '采购人', deadline: '2026-12-31T09:00:00+08:00', contentVersion: 2, fetchedAt: 1 },
    });
    expect(view.title).toBe('原始标题');
    expect(view.buyer).toBe('采购人');
    expect(view.deadline).not.toBe('未记录');
    expect(view.line).toContain('来源：原始标题');
    expect(view.line).toContain('采购人 采购人');
    expect(view.line).toContain('导入于');
  });

  it.each([
    ['all missing', undefined, '项目名'],
    ['all null', { title: null, buyer: null, deadline: null, contentVersion: null, fetchedAt: null }, '项目名'],
    ['invalid types', { title: 42, buyer: [], deadline: {}, contentVersion: 'x', fetchedAt: 'y' }, '项目名'],
    ['old project no snapshot', undefined, undefined],
  ] as const)('degrades neutrally for %s', (_label, snapshot, projectName) => {
    const view = buildImportedFallbackView({ projectName, snapshot, importedAt: undefined });
    expect(view.line).toContain('来源：');
    expect(view.line).toContain('采购人 未记录');
    expect(view.line).toContain('截止 未记录');
    expect(view.line).not.toContain('undefined');
    expect(view.line).not.toContain('null');
    expect(view.buyer).toBe('未记录');
    expect(view.deadline).toBe('未记录');
    if (!projectName) expect(view.title).toBe('招标雷达（本机项目）');
  });

  it('keeps valid buyer/deadline even when required snapshot fields are missing (neutral fallback)', () => {
    const view = buildImportedFallbackView({
      projectName: '旧项目',
      snapshot: { buyer: '局部采购人', deadline: '2026-12-31T09:00:00+08:00' },
      importedAt: 1700000000000,
    });
    expect(view.title).toBe('旧项目');
    expect(view.buyer).toBe('局部采购人');
    expect(view.deadline).not.toBe('未记录');
  });

  it('accepts deadline=null without crashing and keeps title fallback to project name', () => {
    const view = buildImportedFallbackView({
      projectName: '旧项目',
      snapshot: { title: '', buyer: 'B', deadline: null, fetchedAt: 1 },
      importedAt: 1700000000000,
    });
    expect(view.title).toBe('旧项目');
    expect(view.deadline).toBe('未记录');
    expect(view.line).toContain('采购人 B');
  });
});

describe('P1-6 §8.4 claim pure decision/write rules', () => {
  const accountA = { state: 'confirmed' as const, accountKey: 'user-A' };

  it('claim changes only source.accountId in parsed JSON (updatedAt/progress untouched)', () => {
    const original = radarProject(undefined, '旧本机项目');
    const parsed = parseClaimCandidate(JSON.stringify(original, null, 2));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const next = JSON.parse(claimedProjectContent(parsed.candidate, 'user-A')) as ProjectFile;
    expect(next.source?.accountId).toBe('user-A');
    const { source: nextSource, ...nextRest } = next;
    const { source: origSource, ...origRest } = original;
    expect(nextRest).toEqual(origRest);
    expect(next.updatedAt).toBe(original.updatedAt);
    expect(next.progress).toEqual(original.progress);
    expect(nextSource?.snapshot).toEqual(origSource?.snapshot);
    expect({ ...nextSource, accountId: undefined }).toEqual({ ...origSource, accountId: undefined });
  });

  it('rejects manual projects and already claimed projects', () => {
    const manual = parseClaimCandidate(JSON.stringify(baseProject()));
    expect(manual).toMatchObject({ ok: false, code: 'CLAIM_FAILED' });
    const claimed = parseClaimCandidate(JSON.stringify(radarProject('user-A', 'A')));
    expect(claimed).toMatchObject({ ok: false, code: 'CLAIM_CONFLICT' });
  });

  function fakeHost(over: Partial<ProjectClaimHost> & { files: Record<string, string> }): ProjectClaimHost & { writes: Array<{ sessionId: string; content: string }>; cleared: () => number } {
    const files = over.files;
    const writes: Array<{ sessionId: string; content: string }> = [];
    let clears = 0;
    return {
      writes,
      cleared: () => clears,
      resolveAccount: () => accountA,
      sessionProfileId: async () => 'bid-writing',
      readProject: async (sessionId) => files[sessionId] !== undefined
        ? { ok: true, content: files[sessionId] }
        : { ok: false, reason: 'missing' },
      findExisting: vi.fn(async () => new Map()),
      atomicWrite: async (input) => {
        writes.push({ sessionId: input.sessionId, content: input.content });
        files[input.sessionId] = input.content;
        return { ok: true as const };
      },
      onClaimed: () => { clears += 1; },
      ...over,
    } as ProjectClaimHost & { writes: typeof writes; cleared: () => number };
  }

  it('unconfirmed identity rejects precheck and claim with zero reads/writes', async () => {
    const readProject = vi.fn();
    const atomicWrite = vi.fn();
    const host = fakeHost({
      files: {},
      resolveAccount: () => ({ state: 'unconfirmed' }),
      readProject,
      atomicWrite,
    });
    expect(await precheckProjectClaim(host, [{ sessionId: 's1' }])).toMatchObject({ ok: false, code: 'IDENTITY_UNCONFIRMED' });
    expect(await claimProjects(host, [{ sessionId: 's1' }])).toMatchObject({ ok: false, code: 'IDENTITY_UNCONFIRMED' });
    expect(readProject).not.toHaveBeenCalled();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('rejects non-bid-writing session profile ids during precheck and claim', async () => {
    const files: Record<string, string> = { s1: JSON.stringify(radarProject(undefined, '本机'), null, 2) };
    const host = fakeHost({ files, sessionProfileId: async () => 'tender-radar' });
    expect(await precheckProjectClaim(host, [{ sessionId: 's1' }])).toMatchObject({
      ok: true, conflicts: [], failed: [{ sessionId: 's1', code: 'CLAIM_FAILED' }],
    });
    expect(await claimProjects(host, [{ sessionId: 's1' }])).toMatchObject({ ok: false, code: 'CLAIM_FAILED' });
    expect(host.writes).toHaveLength(0);
  });

  it('detects same-tender conflict and writes nothing; only conflict-free items are written in batch', async () => {
    const old1 = JSON.stringify(radarProject(undefined, '本机 A'), null, 2);
    const old2 = JSON.stringify(radarProject(undefined, '本机 B'), null, 2);
    const files: Record<string, string> = { s1: old1, s2: old2 };
    const existing = new Map([['T-1', { sessionId: 'existing', projectId: 'bid-existing', name: '已有项目' }]]);
    const host = fakeHost({ files, findExisting: async () => existing });
    const pre = await precheckProjectClaim(host, [{ sessionId: 's1' }, { sessionId: 's2' }]);
    expect(pre.ok).toBe(true);
    expect(pre.conflicts).toHaveLength(2);

    const result = await claimProjects(host, [{ sessionId: 's1' }, { sessionId: 's2' }]);
    expect(result).toMatchObject({ ok: false, code: 'CLAIM_CONFLICT', succeeded: [] });
    expect(result.conflicts).toHaveLength(2);
    expect(host.writes).toHaveLength(0);
    expect(files.s1).toBe(old1);
    expect(files.s2).toBe(old2);

    // only conflict-free item written
    const file3 = JSON.stringify({
      ...radarProject(undefined, '本机 C'),
      source: { ...radarProject(undefined, '本机 C').source!, targetTenderId: 'T-2' },
    }, null, 2);
    files.s3 = file3;
    const host2 = fakeHost({ files, findExisting: async () => new Map([['T-1', { sessionId: 'existing', name: '已有项目' }]]) });
    const mixed = await claimProjects(host2, [{ sessionId: 's1' }, { sessionId: 's3' }]);
    expect(mixed.ok).toBe(true);
    expect(mixed.succeeded.map((x) => x.sessionId)).toEqual(['s3']);
    expect(mixed.conflicts.map((x) => x.sessionId)).toEqual(['s1']);
    expect(host2.writes.map((x) => x.sessionId)).toEqual(['s3']);
    expect(JSON.parse(files.s3).source.accountId).toBe('user-A');
    expect(files.s1).toBe(old1);
  });

  it('double-claim within batch conflicts the second item and partial success is not rolled back', async () => {
    const files: Record<string, string> = {
      s1: JSON.stringify(radarProject(undefined, '本机 A', 'p1')),
      s2: JSON.stringify(radarProject(undefined, '本机 B', 'p2')),
    };
    const host = fakeHost({ files });
    const result = await claimProjects(host, [{ sessionId: 's1' }, { sessionId: 's2' }]);
    expect(result.succeeded.map((x) => x.sessionId)).toEqual(['s1']);
    expect(result.conflicts.map((x) => x.sessionId)).toEqual(['s2']);
    expect(host.writes).toHaveLength(1);
    expect(JSON.parse(files.s1).source.accountId).toBe('user-A');
    expect(JSON.parse(files.s2).source.accountId).toBeUndefined();
  });

  it('write failure leaves failed item local and keeps succeeded items (retryable)', async () => {
    const old1 = JSON.stringify(radarProject(undefined, '本机 A', 'p1'));
    const old2 = JSON.stringify(radarProject(undefined, '本机 B', 'p2'));
    const files: Record<string, string> = { s1: old1, s2: old2 };
    const writes: string[] = [];
    const host = fakeHost({
      files,
      atomicWrite: async (input) => {
        if (input.sessionId === 's1') return { ok: false, code: 'CLAIM_FAILED' as const, reason: 'disk full' };
        writes.push(input.sessionId);
        files[input.sessionId] = input.content;
        return { ok: true as const };
      },
    });
    const result = await claimProjects(host, [{ sessionId: 's1' }, { sessionId: 's2' }]);
    expect(result.ok).toBe(true);
    expect(result.succeeded.map((x) => x.sessionId)).toEqual(['s2']);
    expect(result.failed).toMatchObject([{ sessionId: 's1', code: 'CLAIM_FAILED' }]);
    expect(files.s1).toBe(old1);
    expect(writes).toEqual(['s2']);
  });

  it('fenced atomic writer cleans temp and keeps original bytes on write/rename failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sparkii-claim-write-'));
    try {
      const target = join(dir, 'project.json');
      const original = '{\n  "id": "bid-1",\n  "source": { "kind": "tender-radar", "targetTenderId": "T-1" }\n}\n';
      await writeFile(target, original, 'utf8');

      // success path writes temp + rename
      const ok = await writeProjectClaimAtomic({ target, temp: join(dir, 'project.json.claim-ok.tmp'), content: '{"x":1}' });
      expect(ok).toEqual({ ok: true });
      expect(await readFile(target, 'utf8')).toBe('{"x":1}');

      await writeFile(target, original, 'utf8');
      const renameFail = await writeProjectClaimAtomic({
        target,
        temp: join(dir, 'project.json.claim-fail.tmp'),
        content: '{"x":2}',
        io: { rename: async () => { throw new Error('rename failed'); } },
      });
      expect(renameFail).toMatchObject({ ok: false, code: 'CLAIM_FAILED' });
      expect(await readFile(target, 'utf8')).toBe(original);
      expect(await readFile(join(dir, 'project.json.claim-fail.tmp'), 'utf8').catch(() => null)).toBeNull();

      const openFail = await writeProjectClaimAtomic({
        target,
        temp: join(dir, 'project.json.claim-open-fail.tmp'),
        content: '{"x":3}',
        io: { open: async () => { throw new Error('open failed'); } },
      });
      expect(openFail).toMatchObject({ ok: false, code: 'CLAIM_FAILED' });
      expect(await readFile(target, 'utf8')).toBe(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
