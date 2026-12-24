import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import {
  assertReviewId,
  createReviewMeta,
  isValidReviewId,
  listReviewIds,
  newReviewId,
  readDecisionsFile,
  readEngineSnapshot,
  readEffectiveRules,
  readPartialGroup,
  readPinnedSnapshot,
  readProgress,
  readResultPackage,
  readReviewMeta,
  reviewDirPath,
  scanReviewOwners,
  updateReviewMeta,
  writeDecisionsFile,
  writeEffectiveRules,
  writeEngineSnapshot,
  writePartialGroup,
  writeProgress,
  writeResultPackage,
  writeReviewMeta,
} from '../electron/main/contract-review/review-store.js';
import { contractUserKey } from '../electron/main/contract-review/config-cache.js';
import { createBuiltinConfig, adaptContractConfig } from '../shared/contract-review/config/platform-adapter.js';
import { createDecisionsFile } from '../shared/contract-review/decisions.js';
import { createInitialProgress, advanceProgressPhase, markProgressStatus } from '../electron/main/contract-review/progress.js';
import type { PinnedConfigSnapshot } from '../shared/contract-review/types-config.js';
import type { ReviewResultPackage } from '../shared/contract-review/domain.js';
import { readFileSync } from 'node:fs';

const ORIGIN = 'https://rag.corp.com';
const USER_A = contractUserKey(ORIGIN, { platformUserId: 'u-a', email: 'a@corp.com' });
const USER_B = contractUserKey(ORIGIN, { platformUserId: 'u-b', email: 'b@corp.com' });
const REVIEW_ID = 'rv_11111111-1111-4111-8111-111111111111';
const REVIEW_ID_2 = 'rv_22222222-2222-4222-8222-222222222222';

let dir = '';
afterEach(async () => {
  await removeTempTree(dir);
  dir = '';
});

function snapshot(reviewId = REVIEW_ID, userKey = USER_A, source: 'enterprise' | 'builtin' = 'builtin'): PinnedConfigSnapshot {
  const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'contract-review', 'config', 'config-published-v3-ok.json'), 'utf8'));
  const enterprise = adaptContractConfig(fixture.response.body.data);
  const config = source === 'enterprise' ? enterprise : createBuiltinConfig();
  return {
    schemaVersion: 1,
    reviewId,
    userKey,
    source,
    configVersion: source === 'enterprise' ? 3 : null,
    ...(source === 'enterprise' ? { updatedAt: config.updatedAt, publishedAt: config.publishedAt, publishedBy: config.publishedBy, etag: '"cr-3-1a2b3c4d5e6f7081"' } : {}),
    config,
    seedVersion: '2026.12.0',
    lawLibrary: { id: 'prc-contract-law', version: '2026.12', checksum: 'a'.repeat(64) },
    lawSnapshotSource: source === 'enterprise' ? 'platform' : 'bundled',
    knowledge: config.knowledge,
  };
}

function minimalResult(reviewId = REVIEW_ID): ReviewResultPackage {
  return {
    schemaVersion: 2,
    reviewId,
    sessionId: 'session-1',
    seedVersion: '2026.12.0',
    configVersion: null,
    configSource: 'builtin',
    lawLibraryVersion: '2026.12',
    generatedAt: '2026-12-24T10:00:00.000Z',
    status: 'completed',
    input: {
      contractType: 'other', contractTypeSource: 'fallback', contractTypeConfidence: 0.2,
      myRole: 'party_b', businessLines: [], template: null, checklistLabel: '通用内置清单',
    },
    document: { fileName: 'a.txt', kind: 'txt', parserVersion: 'v1' },
    summary: { total: 0, mustFix: 0, negotiate: 0, lowConfirm: 0, needsLegal: 0, byCategory: {} },
    elements: { parties: [], paymentNodes: [], attachments: [] },
    templateCheck: {
      template: null, templateAccess: 'none', comparisonEnabled: false, status: 'skipped', reason: 'no_template',
      lockedClauseCount: 0, fillableFieldCount: 0,
      usesCurrentTemplate: { verdict: 'unknown', reason: 'n/a', threshold: 0.6 },
      locked: { total: 0, passed: 0, changed: 0, missing: 0 },
      fillable: { total: 0, filled: 0, missing: 0, optionalMissing: 0, unresolved: 0 },
    },
    items: [],
    knowledgeStatus: {
      configured: false, available: false, datasetIds: [], datasets: [], missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none', topK: 8, similarityThreshold: 0.55, retrievedChunks: 0,
      degradedReason: 'no_binding',
    },
    lawLibraryStatus: { versionAligned: true, snapshotValid: true, configVersion: null, snapshotId: '', snapshotVersion: '', snapshotSource: 'none' },
    diagnostics: {
      droppedUnverified: 0, fuzzyAnchored: 0, gradeOverridden: 0, failedGroups: 0, droppedCitations: 0,
      skippedRules: 0, skippedCheckers: 0, unknownSeedRuleIds: [], templateChecksSkipped: true, unboundFillableUnresolved: 0,
    },
  };
}

describe('review store (reviewId/path fence, isolation, atomic write, corruption)', () => {
  it('validates reviewId format and rejects path traversal/absolute/separator ids', () => {
    const id = newReviewId();
    expect(id).toMatch(/^rv_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isValidReviewId(id)).toBe(true);
    for (const bad of ['../../x', 'rv_notuuid', '/abs/rv_11111111-1111-4111-8111-111111111111', 'rv_11111111-1111-4111-8111-111111111111/../x', '']) {
      expect(isValidReviewId(bad)).toBe(false);
      expect(() => assertReviewId(bad)).toThrow();
      expect(() => reviewDirPath('C:/data', USER_A, bad)).toThrow();
    }
    expect(() => reviewDirPath('C:/data', '../evil', REVIEW_ID)).toThrow();
  });

  it('writes/reads meta, snapshot, effective-rules, engine, result, progress and partial groups; missing snapshot does not create dirs', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-store-'));
    const snap = snapshot();
    const meta = createReviewMeta({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_A,
      scopeKey: 'local',
      documentPath: 'C:/contracts/a.txt',
      input: { contractType: 'software' },
      snapshot: snap,
      now: '2026-12-24T10:00:00.000Z',
    });
    await writeReviewMeta(dir, USER_A, meta);
    const readMeta = await readReviewMeta(dir, USER_A, REVIEW_ID);
    expect(readMeta.ok).toBe(true);
    if (readMeta.ok) {
      expect(readMeta.meta).toMatchObject({
        reviewId: REVIEW_ID, sessionId: 'session-1', userKey: USER_A,
        owner: { userKey: USER_A, sessionId: 'session-1' }, scopeKey: 'local',
        documentPath: 'C:/contracts/a.txt', configSource: 'builtin', configVersion: null, seedVersion: '2026.12.0',
      });
    }
    await updateReviewMeta(dir, USER_A, REVIEW_ID, { status: 'completed' });
    expect((await readReviewMeta(dir, USER_A, REVIEW_ID)).ok).toBe(true);

    // 跨 userKey 不可见
    const other = await readReviewMeta(dir, USER_B, REVIEW_ID);
    expect(other.ok).toBe(false);
    expect(await listReviewIds(dir, USER_A)).toEqual([REVIEW_ID]);
    expect(await listReviewIds(dir, USER_B)).toEqual([]);

    // snapshot: 缺失不新建目录，损坏给人类可读错误
    const missingSnap = await readPinnedSnapshot(dir, USER_A, REVIEW_ID_2);
    expect(missingSnap.ok).toBe(false);
    if (!missingSnap.ok) expect(missingSnap.code).toBe('MISSING');
    await expect(readFile(reviewDirPath(dir, USER_A, REVIEW_ID_2))).rejects.toThrow();

    await mkdir(reviewDirPath(dir, USER_A, REVIEW_ID), { recursive: true });
    await writeFile(join(reviewDirPath(dir, USER_A, REVIEW_ID), 'config-snapshot.json'), JSON.stringify(snap), 'utf8');
    const goodSnap = await readPinnedSnapshot(dir, USER_A, REVIEW_ID);
    expect(goodSnap.ok).toBe(true);
    await writeFile(join(reviewDirPath(dir, USER_A, REVIEW_ID), 'config-snapshot.json'), '{broken', 'utf8');
    const badSnap = await readPinnedSnapshot(dir, USER_A, REVIEW_ID);
    expect(badSnap.ok).toBe(false);
    if (!badSnap.ok) {
      expect(badSnap.code).toBe('CORRUPT');
      expect(badSnap.message).toContain('配置快照已损坏');
    }

    // result
    await writeResultPackage(dir, USER_A, REVIEW_ID, minimalResult());
    const readResult = await readResultPackage(dir, USER_A, REVIEW_ID);
    expect(readResult.ok).toBe(true);
    expect(await readFile(join(reviewDirPath(dir, USER_A, REVIEW_ID), 'result.json'), 'utf8')).toContain('"schemaVersion":2');

    // engine / effective rules
    const fakeEngine = {
      engineVersion: 'contract-engine-v1', clauses: [], elements: { parties: [], paymentNodes: [], attachments: [] },
      checks: [], findings: [], stats: { clauseCount: 0, failCount: 0, unknownCount: 0, elementFieldCount: 0 },
    };
    await writeEngineSnapshot(dir, USER_A, REVIEW_ID, fakeEngine);
    expect(await readEngineSnapshot(dir, USER_A, REVIEW_ID)).toMatchObject({ engineVersion: 'contract-engine-v1' });
    const fakeRules = { seedVersion: '2026.12.0', source: 'seed', rules: [], allRules: [], businessLines: [], diagnostics: { skippedRules: 0, skippedCheckers: 0, unknownSeedRuleIds: [] } };
    await writeEffectiveRules(dir, USER_A, REVIEW_ID, fakeRules as never);
    expect(await readEffectiveRules(dir, USER_A, REVIEW_ID)).toMatchObject({ seedVersion: '2026.12.0' });

    // progress + partial group
    let progress = createInitialProgress({ reviewId: REVIEW_ID, sessionId: 'session-1', runId: 'run-1', now: '2026-12-24T10:00:00.000Z' });
    progress = markProgressStatus(advanceProgressPhase(progress, 'finalize', '2026-12-24T10:00:01.000Z'), 'completed', '2026-12-24T10:00:02.000Z');
    await writeProgress(dir, USER_A, REVIEW_ID, progress);
    expect(await readProgress(dir, USER_A, REVIEW_ID)).toMatchObject({ reviewId: REVIEW_ID, status: 'completed' });
    await writePartialGroup(dir, USER_A, REVIEW_ID, {
      schemaVersion: 1, reviewId: REVIEW_ID, groupId: 'g_payment_1', status: 'completed',
      drafts: [{ ruleId: 'pay-001', quote: 'x' }], attempts: 1, updatedAt: '2026-12-24T10:00:00.000Z',
    });
    expect(await readPartialGroup(dir, USER_A, REVIEW_ID, 'g_payment_1')).toMatchObject({ status: 'completed' });
    await expect(writePartialGroup(dir, USER_A, REVIEW_ID, {
      schemaVersion: 1, reviewId: REVIEW_ID, groupId: '../evil', status: 'completed', drafts: [], attempts: 1,
      updatedAt: '2026-12-24T10:00:00.000Z',
    })).rejects.toThrow();
    const files = await readdir(reviewDirPath(dir, USER_A, REVIEW_ID));
    expect(files.some((name) => name.includes('.tmp-'))).toBe(false);
  });

  it('corrupt result.json -> human-readable invalid error (no raw JSON); corrupt decisions -> quarantined + defaults continue', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-store-'));
    await mkdir(reviewDirPath(dir, USER_A, REVIEW_ID), { recursive: true });
    await writeFile(join(reviewDirPath(dir, USER_A, REVIEW_ID), 'result.json'), '{not-json', 'utf8');
    const invalid = await readResultPackage(dir, USER_A, REVIEW_ID);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.code).toBe('INVALID');
      expect(invalid.message).toContain('审查结果无法读取');
      expect(invalid.message).not.toContain('{not-json');
    }
    // result reviewId mismatch
    await writeResultPackage(dir, USER_A, REVIEW_ID, minimalResult());
    await writeFile(join(reviewDirPath(dir, USER_A, REVIEW_ID), 'result.json'), JSON.stringify(minimalResult(REVIEW_ID_2)), 'utf8');
    const mismatch = await readResultPackage(dir, USER_A, REVIEW_ID);
    expect(mismatch.ok).toBe(false);

    // corrupt decisions quarantined
    await writeFile(join(reviewDirPath(dir, USER_A, REVIEW_ID), 'decisions.json'), '{broken', 'utf8');
    const decisions = await readDecisionsFile(dir, USER_A, REVIEW_ID, () => 1766500000000);
    expect(decisions.file).toBeNull();
    expect(decisions.recovered).toBe(true);
    const names = await readdir(reviewDirPath(dir, USER_A, REVIEW_ID));
    expect(names.some((name) => name.startsWith('decisions.json.corrupt-'))).toBe(true);

    // valid decisions write/read; digest tamper rejected (quarantined)
    const file = createDecisionsFile({ reviewId: REVIEW_ID, items: [], now: '2026-12-24T10:00:00.000Z' });
    await writeDecisionsFile(dir, USER_A, REVIEW_ID, file);
    expect((await readDecisionsFile(dir, USER_A, REVIEW_ID)).file?.digest).toBe(file.digest);
    await writeFile(join(reviewDirPath(dir, USER_A, REVIEW_ID), 'decisions.json'), JSON.stringify({ ...file, digest: '0'.repeat(64) }), 'utf8');
    const tampered = await readDecisionsFile(dir, USER_A, REVIEW_ID, () => 1766500000001);
    expect(tampered.file).toBeNull();
    expect(tampered.recovered).toBe(true);
  });

  it('scanReviewOwners resolves session owner scope across users for R6 filtering without exposing content', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-store-'));
    const metaA = createReviewMeta({
      reviewId: REVIEW_ID, sessionId: 'session-a', userKey: USER_A, scopeKey: USER_A,
      documentPath: 'C:/a.txt', input: {}, snapshot: snapshot(REVIEW_ID, USER_A), now: '2026-12-24T10:00:00.000Z',
    });
    const metaB = createReviewMeta({
      reviewId: REVIEW_ID_2, sessionId: 'session-b', userKey: USER_B, scopeKey: 'local',
      documentPath: 'C:/b.txt', input: {}, snapshot: snapshot(REVIEW_ID_2, USER_B), now: '2026-12-24T10:01:00.000Z',
    });
    await writeReviewMeta(dir, USER_A, metaA);
    await writeReviewMeta(dir, USER_B, metaB);
    await writeReviewMeta(dir, USER_A, createReviewMeta({
      reviewId: 'rv_33333333-3333-4333-8333-333333333333', sessionId: 'session-a', userKey: USER_A, scopeKey: USER_A,
      documentPath: 'C:/a.txt', input: {}, snapshot: snapshot('rv_33333333-3333-4333-8333-333333333333', USER_A),
      now: '2026-12-24T10:02:00.000Z',
    }));
    const owners = await scanReviewOwners(dir);
    expect(owners.get('session-a')).toMatchObject({ userKey: USER_A, scopeKey: USER_A });
    expect(owners.get('session-a')?.reviewId).toBe('rv_33333333-3333-4333-8333-333333333333');
    expect(owners.get('session-b')).toMatchObject({ userKey: USER_B, scopeKey: 'local' });
    expect(JSON.stringify([...owners.values()])).not.toContain('a.txt');
  });
});
