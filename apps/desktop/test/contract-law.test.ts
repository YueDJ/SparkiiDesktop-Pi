import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeEntryChecksum,
  computeManifestChecksum,
  loadBundledLawSnapshot,
  parseLawSnapshotOrThrow,
  validateLawSnapshot,
  type LawEntry,
  type ValidatedLawSnapshot,
} from '../shared/contract-review/law/snapshot.js';
import { lookupLaw } from '../shared/contract-review/law/lookup.js';
import {
  NOT_FOUND_LEGAL_BASIS_TEXT,
  formatLegalBasisRefs,
  validateCitations,
} from '../shared/contract-review/law/validate-citations.js';
import {
  LawLibraryClient,
  compareLawVersions,
  lawCacheDir,
  lawCacheFilePath,
  type LawLibraryFs,
} from '../electron/main/contract-review/law-library-client.js';
import { ContractLawLibraryRuntime, DEFAULT_LAW_LIBRARY_TIMEOUT_MS } from '../electron/main/contract-review/law-library-runtime.js';
import { FIXTURES_ROOT } from './contract-fixture-helpers.js';

function makeEntry(entryId: string, lawName: string, articleNo: string, text: string): LawEntry {
  const base = { entry_id: entryId, law_name: lawName, article_no: articleNo, text };
  return { ...base, checksum: computeEntryChecksum(base) };
}

function makeSnapshot(
  id: string,
  version: string,
  entries: LawEntry[],
): ValidatedLawSnapshot {
  const checksum = computeManifestChecksum(entries);
  return {
    id,
    version,
    checksum,
    entryCount: entries.length,
    entries,
  };
}

function snapshotToWire(snapshot: ValidatedLawSnapshot): any {
  return {
    id: snapshot.id,
    version: snapshot.version,
    updated_at: '2026-12-20T09:00:00+08:00',
    checksum: snapshot.checksum,
    entry_count: snapshot.entryCount,
    entries: snapshot.entries,
  };
}

function responseLike(status: number, body: unknown, headers: Record<string, string> = {}): any {
  const h = new Headers(headers);
  return {
    status,
    headers: h,
    text: async () => (body === null || body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function memoryFs(): LawLibraryFs & { files: Map<string, string>; writes: string[] } {
  const files = new Map<string, string>();
  const writes: string[] = [];
  return {
    files,
    writes,
    async readdir(path: string) {
      const out: string[] = [];
      for (const key of files.keys()) {
        if (dirname(key) === path) out.push(key.slice(path.length + 1));
      }
      return out;
    },
    async readFile(path: string) {
      const value = files.get(path);
      if (value === undefined) throw new Error(`ENOENT ${path}`);
      return value;
    },
    async writeFile(path: string, data: string) {
      writes.push(path);
      files.set(path, data);
    },
    async rename(from: string, to: string) {
      const value = files.get(from);
      if (value === undefined) throw new Error(`ENOENT ${from}`);
      files.delete(from);
      files.set(to, value);
    },
    async mkdir() {
      return undefined;
    },
    async unlink(path: string) {
      files.delete(path);
    },
  };
}

describe('law snapshot checksum & validation (B4 / §8.1)', () => {
  it('built-in library validates and matches expected-checksums fixture (manifest + 96 entries)', () => {
    const expected = JSON.parse(
      readFileSync(join(FIXTURES_ROOT, 'law/expected-checksums.json'), 'utf8'),
    );
    const snapshot = loadBundledLawSnapshot();
    expect(snapshot.id).toBe(expected.id);
    expect(snapshot.version).toBe(expected.version);
    expect(snapshot.checksum).toBe(expected.checksum);
    expect(snapshot.entryCount).toBe(expected.entry_count);
    expect(snapshot.entryCount).toBe(96);
    expect(expected.entries).toHaveLength(96);
    for (const exp of expected.entries) {
      const entry = snapshot.entries.find((candidate) => candidate.entry_id === exp.entry_id);
      expect(entry).toBeDefined();
      expect(entry!.checksum).toBe(exp.checksum);
      expect(computeEntryChecksum(entry!)).toBe(exp.checksum);
    }
    expect(computeManifestChecksum(snapshot.entries)).toBe(expected.checksum);
  });

  it('detects tampered entry text/checksum, manifest checksum, entry_count and id mismatch', () => {
    const library = JSON.parse(readFileSync(join(FIXTURES_ROOT, '../../../shared/contract-review/law/library.json'), 'utf8'));
    expect(validateLawSnapshot(library).valid).toBe(true);

    const tamperText = structuredClone(library);
    tamperText.entries[0].text += '（篡改）';
    const r1 = validateLawSnapshot(tamperText);
    expect(r1.valid).toBe(false);
    expect(r1.errors.join(' ')).toMatch(/checksum mismatch|manifest checksum/);

    const tamperChecksum = structuredClone(library);
    tamperChecksum.entries[1].checksum = '0'.repeat(64);
    expect(validateLawSnapshot(tamperChecksum).valid).toBe(false);

    const tamperManifest = structuredClone(library);
    tamperManifest.checksum = '1'.repeat(64);
    expect(validateLawSnapshot(tamperManifest).valid).toBe(false);

    const tamperCount = structuredClone(library);
    tamperCount.entry_count = 95;
    const r4 = validateLawSnapshot(tamperCount);
    expect(r4.valid).toBe(false);
    expect(r4.errors.join(' ')).toMatch(/entry_count mismatch/);

    const wrongId = validateLawSnapshot(library, { expectedId: 'other-law' });
    expect(wrongId.valid).toBe(false);
    expect(wrongId.errors.join(' ')).toMatch(/id mismatch/);

    expect(() => parseLawSnapshotOrThrow(tamperText, 'tamper')).toThrow(/invalid law snapshot/);
  });
});

describe('local deterministic law lookup', () => {
  it('matches seed legal_basis_refs exact hints (law_name + article_no)', () => {
    const snapshot = loadBundledLawSnapshot();
    const hits = lookupLaw(snapshot, {
      hints: [
        { law_name: '中华人民共和国民法典', article_no: '第四百九十六条' },
        { law_name: '中华人民共和国民法典', article_no: '第五百七十七条' },
      ],
      keywords: [],
    });
    expect(hits.map((hit) => hit.entryId)).toEqual(['civil-496', 'civil-577']);
    expect(hits[0]).toMatchObject({
      lawName: '中华人民共和国民法典',
      articleNo: '第四百九十六条',
      version: '2026.12',
    });
    expect(hits[0]!.checksum).toBe(snapshot.entries.find((e) => e.entry_id === 'civil-496')!.checksum);
    expect(hits[0]!.quote.length).toBeGreaterThan(10);
  });

  it('matches keywords as normalized substrings and excludes non-matching old law', () => {
    const snapshot = loadBundledLawSnapshot();
    const hits = lookupLaw(snapshot, {
      keywords: ['知识产权', '著作权'],
      limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(5);
    expect(hits.every((hit) => hit.version === snapshot.version)).toBe(true);
    expect(hits.some((hit) => hit.lawName.includes('著作权'))).toBe(true);
    // 已废止《合同法》不在快照中
    const old = lookupLaw(snapshot, { hints: [{ lawName: '中华人民共和国合同法', articleNo: '第六十条' }] });
    expect(old).toEqual([]);
  });
});

describe('citation validation: model output untrusted (B4)', () => {
  const snapshot = loadBundledLawSnapshot();
  const hits = lookupLaw(snapshot, {
    hints: [
      { law_name: '中华人民共和国民法典', article_no: '第五百七十七条' },
      { law_name: '中华人民共和国民法典', article_no: '第四百九十六条' },
    ],
  });
  const entry577 = snapshot.entries.find((e) => e.entry_id === 'civil-577')!;

  it('accepts hit entryId with matching checksum/version/quote and rewrites metadata', () => {
    const quote = entry577.text.slice(0, 18);
    const result = validateCitations({
      rawCitations: [{
        entryId: 'civil-577',
        checksum: entry577.checksum,
        version: '2026.12',
        lawName: '伪造法名',
        articleNo: '伪造条号',
        quote,
      }],
      hits,
      snapshot,
    });
    expect(result.legalBasisStatus).toBe('found');
    expect(result.droppedCitations).toBe(0);
    expect(result.legalBasisRefs).toHaveLength(1);
    expect(result.legalBasisRefs[0]).toMatchObject({
      entryId: 'civil-577',
      checksum: entry577.checksum,
      lawName: '中华人民共和国民法典',
      articleNo: '第五百七十七条',
      version: '2026.12',
    });
    expect(entry577.text).toContain(result.legalBasisRefs[0]!.quote);
    expect(result.displayText).toContain('《中华人民共和国民法典》第五百七十七条（v2026.12）');
  });

  it('drops old law / outside-library / fabricated citations and returns exact not_found wording', () => {
    const result = validateCitations({
      rawCitations: [
        { entryId: 'contract-law-60', lawName: '中华人民共和国合同法', articleNo: '第六十条', quote: '当事人应当按照约定全面履行自己的义务' },
        { entryId: '民法典-第九千九百条', lawName: '中华人民共和国民法典', articleNo: '第九千九百条', quote: '编造条文内容十个字以上' },
      ],
      hits,
      snapshot,
    });
    expect(result.legalBasisStatus).toBe('not_found');
    expect(result.legalBasisRefs).toEqual([]);
    expect(result.droppedCitations).toBe(2);
    expect(result.displayText).toBe(NOT_FOUND_LEGAL_BASIS_TEXT);
    expect(result.displayText).toBe('未在法规库找到对应依据');
  });

  it('drops when input lawHits is empty regardless of model output', () => {
    const result = validateCitations({
      rawCitations: [{
        entryId: 'civil-577',
        checksum: entry577.checksum,
        version: '2026.12',
        quote: entry577.text.slice(0, 20),
      }],
      hits: [],
      snapshot,
    });
    expect(result.legalBasisStatus).toBe('not_found');
    expect(result.droppedCitations).toBe(1);
    expect(result.displayText).toBe('未在法规库找到对应依据');
  });

  it('drops on checksum/version mismatch, un-hit snapshot entry, short or non-substring quote', () => {
    const base = {
      entryId: 'civil-577',
      checksum: entry577.checksum,
      version: '2026.12',
      quote: entry577.text.slice(0, 20),
    };
    const wrongChecksum = validateCitations({
      rawCitations: [{ ...base, checksum: '0'.repeat(64) }],
      hits,
      snapshot,
    });
    expect(wrongChecksum.droppedCitations).toBe(1);

    const wrongVersion = validateCitations({
      rawCitations: [{ ...base, version: '2025.01' }],
      hits,
      snapshot,
    });
    expect(wrongVersion.droppedCitations).toBe(1);

    const notHitEntry = snapshot.entries.find((e) => e.entry_id === 'civil-509')!;
    const notHit = validateCitations({
      rawCitations: [{
        entryId: 'civil-509',
        checksum: notHitEntry.checksum,
        version: '2026.12',
        quote: notHitEntry.text.slice(0, 20),
      }],
      hits,
      snapshot,
    });
    expect(notHit.droppedCitations).toBe(1);
    expect(notHit.legalBasisStatus).toBe('not_found');

    const shortQuote = validateCitations({
      rawCitations: [{ ...base, quote: '当事人应' }],
      hits,
      snapshot,
    });
    expect(shortQuote.droppedCitations).toBe(1);

    const fakeQuote = validateCitations({
      rawCitations: [{ ...base, quote: '本条内容不存在于法条原文中' }],
      hits,
      snapshot,
    });
    expect(fakeQuote.droppedCitations).toBe(1);

    // 命中集合 version 与快照 version 不一致 → 丢弃
    const mismatchHit = hits.map((hit) => ({ ...hit, version: '2025.01' }));
    const versionMismatch = validateCitations({
      rawCitations: [base],
      hits: mismatchHit,
      snapshot,
    });
    expect(versionMismatch.droppedCitations).toBe(1);
  });

  it('mismatch snapshot (valid but different pointer version) still cites with snapshot version', () => {
    const localSnapshot = makeSnapshot('prc-contract-law', '2026.11', [
      makeEntry('civil-577', '中华人民共和国民法典', '第五百七十七条', '当事人一方不履行合同义务或者履行合同义务不符合约定的，应当承担继续履行、采取补救措施或者赔偿损失等违约责任。'),
    ]);
    const localHits = lookupLaw(localSnapshot, {
      hints: [{ lawName: '中华人民共和国民法典', articleNo: '第五百七十七条' }],
    });
    expect(localHits).toHaveLength(1);
    const result = validateCitations({
      rawCitations: [{
        entryId: 'civil-577',
        checksum: localSnapshot.entries[0]!.checksum,
        version: '2026.11',
        quote: localSnapshot.entries[0]!.text.slice(0, 20),
      }],
      hits: localHits,
      snapshot: localSnapshot,
    });
    expect(result.legalBasisStatus).toBe('found');
    expect(result.legalBasisRefs[0]!.version).toBe('2026.11');
    expect(formatLegalBasisRefs(result.legalBasisRefs)).toContain('v2026.11');
  });
});

describe('law-library-client (N6 error semantics / ETag / cache / D4)', () => {
  const snapA = makeSnapshot('prc-contract-law', '2026.12', [
    makeEntry('civil-496', '中华人民共和国民法典', '第四百九十六条', '格式条款是当事人为了重复使用而预先拟定，并在订立合同时未与对方协商的条款。'),
    makeEntry('civil-577', '中华人民共和国民法典', '第五百七十七条', '当事人一方不履行合同义务或者履行合同义务不符合约定的，应当承担继续履行、采取补救措施或者赔偿损失等违约责任。'),
  ]);
  const snapB = makeSnapshot('prc-contract-law', '2026.13', [
    makeEntry('civil-496', '中华人民共和国民法典', '第四百九十六条', '格式条款是当事人为了重复使用而预先拟定，并在订立合同时未与对方协商的条款。'),
  ]);

  it('200 validates, atomically writes cache path, and 304 uses cache with opaque ETag', async () => {
    const fs = memoryFs();
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    let step = 0;
    const fetchImpl = (async (url: string, init: any) => {
      calls.push({ url, headers: init.headers });
      step++;
      if (step === 1) {
        return responseLike(200, { code: 0, data: snapshotToWire(snapA) }, { etag: '"law-prc-contract-law-2026.12-abc"' });
      }
      return responseLike(304, null, { etag: '"law-prc-contract-law-2026.12-abc"' });
    }) as unknown as typeof fetch;
    const client = new LawLibraryClient({
      baseUrl: 'https://platform.example/',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fetchImpl,
      fs,
      bundledSnapshot: null,
    });
    const pointer = { id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum };
    const first = await client.resolve(pointer);
    expect(first.snapshot).not.toBeNull();
    expect(first.source).toBe('platform');
    expect(first.versionAligned).toBe(true);
    expect(first.mismatch).toBe(false);
    expect(first.citationAllowed).toBe(true);
    expect(first.status.snapshotSource).toBe('platform');
    expect(first.status.snapshotVersion).toBe('2026.12');
    expect(first.status.snapshotChecksum).toBe(snapA.checksum);
    expect(first.etag).toBe('"law-prc-contract-law-2026.12-abc"');
    expect(calls[0]!.url).toBe('https://platform.example/api/v1/client/contract-review/law-library/prc-contract-law?version=2026.12');
    expect(calls[0]!.headers.Authorization).toBe('Bearer spk_test');
    const expectedPath = lawCacheFilePath('/data', 'u1', 'prc-contract-law', '2026.12', snapA.checksum);
    expect(expectedPath.replace(/\\/g, '/')).toMatch(/^\/data\/contract-review\/users\/u1\/law-library\/prc-contract-law\/2026\.12-[0-9a-f]{16}\.json$/);
    expect(lawCacheDir('/data', 'u1', 'prc-contract-law').replace(/\\/g, '/')).toBe('/data/contract-review/users/u1/law-library/prc-contract-law');
    expect(fs.files.has(expectedPath)).toBe(true);
    const written = JSON.parse(fs.files.get(expectedPath)!);
    expect(written.id).toBe('prc-contract-law');
    expect(written.entry_count).toBe(2);
    expect(validateLawSnapshot(written).valid).toBe(true);

    const writesBefore = fs.writes.length;
    const second = await client.resolve(pointer);
    expect(calls[1]!.headers['If-None-Match']).toBe('"law-prc-contract-law-2026.12-abc"');
    expect(second.etagMatched).toBe(true);
    expect(second.source).toBe('cache');
    expect(second.snapshot?.checksum).toBe(snapA.checksum);
    expect(second.citationAllowed).toBe(true);
    expect(fs.writes.length).toBe(writesBefore);

    // 新实例通过缓存读取，仍可对齐并引用
    const offlineClient = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fetchImpl: (async () => { throw new Error('offline'); }) as unknown as typeof fetch,
      fs,
      bundledSnapshot: null,
    });
    const offline = await offlineClient.resolve(pointer);
    expect(offline.source).toBe('cache');
    expect(offline.versionAligned).toBe(true);
    expect(offline.mismatch).toBe(false);
    expect(offline.citationAllowed).toBe(true);
    expect(offline.error?.kind).toBe('network');
  });

  it('401/112 triggers auth failure without deleting cache/bundled and keeps citation usable', async () => {
    const fs = memoryFs();
    const cachePath = lawCacheFilePath('/data', 'u1', 'prc-contract-law', '2026.12', snapA.checksum);
    fs.files.set(cachePath, JSON.stringify(snapshotToWire(snapA)));
    const authCalls: string[] = [];
    const client = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs,
      bundledSnapshot: snapB,
      onAuthFailure: (reason) => { authCalls.push(reason); },
      fetchImpl: (async () => responseLike(200, { code: 112, data: { reason: 'revoked' } })) as unknown as typeof fetch,
    });
    const result = await client.resolve({ id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum });
    expect(authCalls).toEqual(['revoked']);
    expect(result.error?.kind).toBe('auth');
    expect(result.citationAllowed).toBe(true);
    expect(result.source).toBe('cache');
    expect(fs.files.has(cachePath)).toBe(true);
  });

  it('403 retains session/cache and does not call auth failure; 404 uses local valid snapshot with mismatch', async () => {
    const fs = memoryFs();
    const cachePath = lawCacheFilePath('/data', 'u1', 'prc-contract-law', '2026.12', snapA.checksum);
    fs.files.set(cachePath, JSON.stringify(snapshotToWire(snapA)));
    let authCount = 0;
    const client403 = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs,
      bundledSnapshot: null,
      onAuthFailure: () => { authCount++; },
      fetchImpl: (async () => responseLike(403, { code: 403, data: { reason: 'client_access_disabled' } })) as unknown as typeof fetch,
    });
    const r403 = await client403.resolve({ id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum });
    expect(authCount).toBe(0);
    expect(r403.error?.kind).toBe('forbidden');
    expect(r403.citationAllowed).toBe(true);
    expect(r403.source).toBe('cache');

    const client404 = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs,
      bundledSnapshot: null,
      fetchImpl: (async () => responseLike(404, { code: 404, data: { reason: 'law_library_not_found' } })) as unknown as typeof fetch,
    });
    const r404 = await client404.resolve({ id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum });
    expect(r404.error?.kind).toBe('not_found');
    expect(r404.citationAllowed).toBe(true);
    expect(r404.mismatch).toBe(true);
    expect(r404.versionAligned).toBe(false);
    expect(r404.snapshot?.version).toBe('2026.12');
  });

  it('409 version mismatch uses local valid snapshot, exposes current_version/checksum and D4 update hint', async () => {
    const fs = memoryFs();
    const cachePath = lawCacheFilePath('/data', 'u1', 'prc-contract-law', '2026.12', snapA.checksum);
    fs.files.set(cachePath, JSON.stringify(snapshotToWire(snapA)));
    const client = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs,
      bundledSnapshot: null,
      fetchImpl: (async () => responseLike(409, {
        code: 409,
        data: { reason: 'law_library_version_mismatch', current_version: '2026.13', current_checksum: snapB.checksum },
      })) as unknown as typeof fetch,
    });
    const result = await client.resolve({ id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum });
    expect(result.error?.kind).toBe('version_mismatch');
    expect(result.error?.currentVersion).toBe('2026.13');
    expect(result.error?.currentChecksum).toBe(snapB.checksum);
    expect(result.mismatchInfo).toEqual({ currentVersion: '2026.13', currentChecksum: snapB.checksum });
    expect(result.citationAllowed).toBe(true);
    expect(result.snapshot?.version).toBe('2026.12');
    expect(result.versionAligned).toBe(false);
    expect(result.mismatch).toBe(true);
    expect(result.updateAvailable).toBe(true);
    expect(result.updateHint).toBeTruthy();
    expect(compareLawVersions('2026.13', '2026.12')).toBe(1);
    expect(compareLawVersions('2026.12', '2026.12')).toBe(0);
    expect(compareLawVersions('bad', '2026.12')).toBeNull();
  });

  it('5xx retries per maxAttempts and falls back to local/cache; invalid 200 does not overwrite cache', async () => {
    const fs = memoryFs();
    const cachePath = lawCacheFilePath('/data', 'u1', 'prc-contract-law', '2026.12', snapA.checksum);
    fs.files.set(cachePath, JSON.stringify(snapshotToWire(snapA)));
    let fetchCalls = 0;
    let sleepCalls = 0;
    const serverErr = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs,
      bundledSnapshot: null,
      maxAttempts: 3,
      retryDelayMs: 5,
      sleep: async () => { sleepCalls++; },
      fetchImpl: (async () => {
        fetchCalls++;
        return responseLike(502, '<html>bad gateway</html>');
      }) as unknown as typeof fetch,
    });
    const r5 = await serverErr.resolve({ id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum });
    expect(fetchCalls).toBe(3);
    expect(sleepCalls).toBe(2);
    expect(r5.error?.kind).toBe('server');
    expect(r5.error?.retryable).toBe(true);
    expect(r5.citationAllowed).toBe(true);
    expect(r5.source).toBe('cache');

    const before = fs.writes.length;
    const invalidServer = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs,
      bundledSnapshot: null,
      fetchImpl: (async () => {
        const tampered = snapshotToWire(snapB);
        tampered.entries[0].text += '篡改';
        return responseLike(200, { code: 0, data: tampered });
      }) as unknown as typeof fetch,
    });
    const rInvalid = await invalidServer.resolve({ id: 'prc-contract-law', version: '2026.13', checksum: snapB.checksum });
    expect(rInvalid.error?.kind).toBe('invalid');
    expect(rInvalid.source).toBe('cache');
    expect(rInvalid.citationAllowed).toBe(true);
    expect(fs.writes.length).toBe(before);
  });

  it('offline bundled fallback with D4 update hint; no valid snapshot forbids citations', async () => {
    const offline = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs: memoryFs(),
      bundledSnapshot: snapA,
      fetchImpl: (async () => { throw new Error('offline'); }) as unknown as typeof fetch,
    });
    const rOffline = await offline.resolve({ id: 'prc-contract-law', version: '2026.13', checksum: snapB.checksum });
    expect(rOffline.source).toBe('bundled');
    expect(rOffline.citationAllowed).toBe(true);
    expect(rOffline.versionAligned).toBe(false);
    expect(rOffline.mismatch).toBe(true);
    expect(rOffline.updateAvailable).toBe(true);
    expect(rOffline.updateHint).toContain('2026.13');

    const noValid = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs: memoryFs(),
      bundledSnapshot: null,
      fetchImpl: (async () => responseLike(404, { code: 404, data: { reason: 'law_library_not_found' } })) as unknown as typeof fetch,
    });
    const rNone = await noValid.resolve({ id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum });
    expect(rNone.snapshot).toBeNull();
    expect(rNone.source).toBe('none');
    expect(rNone.citationAllowed).toBe(false);
    expect(rNone.status.snapshotValid).toBe(false);
    expect(rNone.status.snapshotSource).toBe('none');
    expect(rNone.error?.kind).toBe('not_found');
  });

  it('N4: 路径围栏拒绝恶意 id/version/checksum/userKey（不触网/不写盘）', async () => {
    expect(() => lawCacheDir('/data', 'u1', '../evil')).toThrow(/不安全|越界/);
    expect(() => lawCacheDir('/data', 'u1', 'a/b')).toThrow(/不安全|越界/);
    expect(() => lawCacheDir('/data', '../u', 'prc-contract-law')).toThrow(/不安全|越界/);
    expect(() => lawCacheFilePath('/data', 'u1', 'prc-contract-law', '../x', snapA.checksum)).toThrow(/不安全|越界/);
    expect(() => lawCacheFilePath('/data', 'u1', 'prc-contract-law', '2026.12', '../' + snapA.checksum)).toThrow(/不安全|越界/);
    expect(lawCacheDir('/data', 'u1', 'prc-contract-law').replace(/\\/g, '/'))
      .toBe('/data/contract-review/users/u1/law-library/prc-contract-law');

    const fs = memoryFs();
    let fetchCalls = 0;
    const client = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs,
      bundledSnapshot: null,
      fetchImpl: (async () => { fetchCalls++; return responseLike(200, { code: 0, data: snapshotToWire(snapA) }); }) as unknown as typeof fetch,
    });
    const rejected = await client.resolve({ id: '../evil', version: '2026.12', checksum: snapA.checksum });
    expect(rejected.citationAllowed).toBe(false);
    expect(rejected.source).toBe('none');
    expect(rejected.error?.kind).toBe('invalid');
    expect(fetchCalls).toBe(0);
    expect(fs.writes).toEqual([]);

    // 平台返回恶意 snapshot.id 时也拒绝缓存写入（不越界）
    const evilSnapshot = makeSnapshot('../evil', '2026.12', [
      makeEntry('civil-577', '中华人民共和国民法典', '第五百七十七条', '当事人一方不履行合同义务或者履行合同义务不符合约定的，应当承担继续履行、采取补救措施或者赔偿损失等违约责任。'),
    ]);
    let fetchCalls2 = 0;
    const client2 = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs,
      bundledSnapshot: null,
      fetchImpl: (async () => { fetchCalls2++; return responseLike(200, { code: 0, data: snapshotToWire(evilSnapshot) }); }) as unknown as typeof fetch,
    });
    const maliciousServer = await client2.resolve({ version: '2026.12', checksum: evilSnapshot.checksum });
    expect(fetchCalls2).toBe(1);
    expect(maliciousServer.citationAllowed).toBe(false);
    expect(maliciousServer.error?.kind).toBe('invalid');
    expect(fs.writes).toEqual([]);
  });

  it('N4: ContractLawLibraryRuntime 复用同一 client（第二审核发 If-None-Match 收 304）并反映来源 platform→cache', async () => {
    const fs = memoryFs();
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    let step = 0;
    const etag = '"law-prc-contract-law-2026.12-abc"';
    const runtime = new ContractLawLibraryRuntime({
      dataDir: '/data',
      platform: {
        knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_test' }),
        handleAuthFailure: () => {},
        contractUserKey: () => 'u1',
      },
      fs,
      timeoutMs: 1000,
      fetchImpl: (async (url: string, init: any) => {
        calls.push({ url, headers: init.headers });
        step++;
        if (step === 1) return responseLike(200, { code: 0, data: snapshotToWire(snapA) }, { etag });
        return responseLike(304, null, { etag });
      }) as unknown as typeof fetch,
    });
    const pointer = { id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum };
    const first = await runtime.resolve(pointer);
    expect(first.source).toBe('platform');
    expect(runtime.resolveSnapshot()).toEqual({ id: snapA.id, version: snapA.version, checksum: snapA.checksum, source: 'platform' });
    const second = await runtime.resolve(pointer);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers['If-None-Match']).toBe(etag);
    expect(second.etagMatched).toBe(true);
    expect(second.source).toBe('cache');
    expect(second.snapshot?.checksum).toBe(snapA.checksum);
    expect(runtime.resolveSnapshot()?.source).toBe('cache');
    // 同一 client 实例（不再新建）：第三次仍带 If-None-Match
    await runtime.resolve(pointer);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.headers['If-None-Match']).toBe(etag);
  });

  it('N4a: ContractLawLibraryRuntime 默认 timeout=5000（可注入）；fetch 挂起时界内失败并回退内置，不永久卡审核', async () => {
    expect(DEFAULT_LAW_LIBRARY_TIMEOUT_MS).toBe(5000);
    let fetchCalls = 0;
    const runtime = new ContractLawLibraryRuntime({
      dataDir: '/data',
      platform: {
        knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_test' }),
        handleAuthFailure: () => {},
        contractUserKey: () => 'u1',
      },
      fs: memoryFs(),
      timeoutMs: 25,
      fetchImpl: (async (_url: string, init: any) => {
        fetchCalls++;
        return await new Promise((_resolve, reject) => {
          const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (init?.signal?.aborted) fail();
          else init?.signal?.addEventListener('abort', fail);
        });
      }) as unknown as typeof fetch,
    });
    const started = Date.now();
    const result = await runtime.resolve({ id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum });
    expect(fetchCalls).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.error?.kind).toBe('network');
    expect(result.source).toBe('bundled');
    expect(result.snapshotValid).toBe(true);
    expect(result.citationAllowed).toBe(true);
    expect(result.versionAligned).toBe(false);
  });

  it('200 with id mismatch is rejected (invalid) and falls back', async () => {
    const wrong = makeSnapshot('other-law', '2026.12', [
      makeEntry('x-1', '其他法', '第一条', '这是一条足够长的测试法条文本内容。'),
    ]);
    const client = new LawLibraryClient({
      baseUrl: 'https://platform.example',
      token: 'spk_test',
      userKey: 'u1',
      dataDir: '/data',
      fs: memoryFs(),
      bundledSnapshot: snapA,
      fetchImpl: (async () => responseLike(200, { code: 0, data: snapshotToWire(wrong) })) as unknown as typeof fetch,
    });
    const result = await client.resolve({ id: 'prc-contract-law', version: '2026.12', checksum: snapA.checksum });
    expect(result.error?.kind).toBe('invalid');
    expect(result.source).toBe('bundled');
    expect(result.citationAllowed).toBe(true);
  });
});
