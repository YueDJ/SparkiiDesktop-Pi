import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ErrorStore, recordError } from '../electron/main/error-store.js';
import { PrivacyRedactions } from '../electron/main/privacy-redactions.js';
import { normalizeMessageTemplate } from '../electron/main/problem-identity.js';

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'errors-privacy-p0a-'));
  const path = join(dir, 'errors.db');
  return { dir, path };
}

describe('ErrorStore read-path redaction and pending journal', () => {
  it('maps live pending snapshot on reads/writes after registry failure and retries same secret', () => {
    const { path } = tempDb();
    const secret = 'P0A_ERROR_LIVE_PENDING_SECRET';
    const store = new ErrorStore(path);
    store.append({ id: `id-${secret}`, message: `message ${secret}`, source: `source-${secret}`, createdAt: Date.now() });
    const originalPersist = store['redactions'].persistRegistry.bind(store['redactions']);
    let fail = true;
    store['redactions'].persistRegistry = (snapshot) => {
      if (fail) throw new Error('injected error registry failure');
      return originalPersist(snapshot);
    };
    expect(() => store.redactTexts([secret])).toThrow('injected error registry failure');
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(true);
    const listed = store.list();
    const page = store.listPage();
    const readOnly = store.listReadOnly();
    for (const output of [JSON.stringify(listed), JSON.stringify(page), JSON.stringify(readOnly)]) {
      expect(output).not.toContain(secret);
    }
    const item = page.items[0]!;
    expect(item.messageTemplate).toBe(normalizeMessageTemplate(item.message));
    expect(item.id).not.toContain(secret);
    expect(item.source).not.toContain(secret);
    const future = store.append({ id: `future-${secret}`, message: `future ${secret}`, source: `source-${secret}`, createdAt: Date.now() });
    expect(JSON.stringify(future)).not.toContain(secret);
    fail = false;
    store.redactTexts([secret]);
    expect(existsSync(`${path}.scrub-pending.json`)).toBe(false);
    expect(existsSync(`${path}.scrub-state.json`)).toBe(true);
    const raw = [path, `${path}-wal`].filter(existsSync).map((file) => readFileSync(file).toString('utf8')).join('\n');
    expect(raw).not.toContain(secret);
    const redactedId = store.listPage().items[0]!.id;
    expect(store.clearOne(redactedId)).toBe(true);
    expect(store.listReadOnly().some((event) => event.id === redactedId)).toBe(false);
    store.close();
  });

  it('clearOne accepts both raw and redacted ids', () => {
    const { path } = tempDb();
    const store = new ErrorStore(path);
    store.append({ id: 'raw-id', message: 'raw', source: 'x', createdAt: Date.now() });
    expect(store.clearOne('raw-id')).toBe(true);
    const secret = 'P0A_CLEAR_ONE_SECRET';
    store.append({ id: `x-${secret}`, message: 'm', source: 's', createdAt: Date.now() });
    store.redactTexts([secret]);
    const visibleId = store.listReadOnly()[0]!.id;
    expect(visibleId).not.toContain(secret);
    expect(store.clearOne(visibleId)).toBe(true);
    expect(store.listReadOnly()).toHaveLength(0);
    store.close();
  });

  it('blocks list/upsert/recordError on corrupt pendingUnknown without writing plaintext', async () => {
    const { dir, path } = tempDb();
    const secret = 'P0A_ERROR_CORRUPT_SECRET';
    const store = new ErrorStore(path);
    store.append({ id: 'keep', message: `old ${secret}`, source: 'x', createdAt: Date.now() });
    store.redactTexts([secret]);
    store.close();
    const state = JSON.parse(readFileSync(`${path}.scrub-state.json`, 'utf8')) as { completedGeneration: number };
    writeFileSync(`${path}.scrub-journal.json`, '{broken', 'utf8');
    writeFileSync(`${path}.scrub-pending.marker`, JSON.stringify({ v: 1, generation: state.completedGeneration + 1, freezeCount: 0 }), 'utf8');
    const dbBefore = readFileSync(path);
    const reopened = new ErrorStore(path);
    expect(() => reopened.list()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
    expect(() => reopened.listPage()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
    expect(() => reopened.listReadOnly()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
    expect(() => reopened.upsert({ id: 'new-secret', message: `new ${secret}`, source: 'x' })).toThrow(/PRIVACY_PENDING_UNKNOWN/);
    expect(() => recordError(reopened, { id: 'new-secret', message: `new ${secret}`, source: 'x' })).toThrow(/PRIVACY_PENDING_UNKNOWN/);
    expect(readFileSync(path).equals(dbBefore)).toBe(true);
    expect(existsSync(`${path}.scrub-journal.json`)).toBe(true);
    expect(() => reopened.recoverPendingScrub()).toThrow(/PRIVACY_PENDING_UNKNOWN/);
    reopened.recoverPendingScrub({ confirmCorrupt: true });
    const corruptDirs = readdirSync(dir).filter((name) => name.startsWith('.corrupt-'));
    expect(corruptDirs).toHaveLength(1);
    expect(readFileSync(join(dir, corruptDirs[0]!, 'recovery.json'), 'utf8')).toContain('lost_pending_sessions');
    expect(() => reopened.list()).not.toThrow();
    reopened.close();
  });

  it('keeps read path working from valid redundant copy when another pending copy is corrupt, blocking mutations', () => {
    const { dir, path } = tempDb();
    const secret = 'P0A_ERROR_REDUNDANT_SECRET';
    const store = new ErrorStore(path);
    store.append({ id: 'row', message: 'plain', source: 'x', createdAt: Date.now() });
    const originalPersist = store['redactions'].persistRegistry.bind(store['redactions']);
    store['redactions'].persistRegistry = () => { throw new Error('injected registry failure'); };
    try { store.redactTexts([secret]); } catch { /* pending remains */ }
    store.close();
    store['redactions'].persistRegistry = originalPersist;
    // 制造有效 pending sidecar/marker + 损坏 journal
    const pending = readFileSync(`${path}.scrub-pending.json`, 'utf8');
    writeFileSync(`${path}.scrub-journal.json`, '{broken', 'utf8');
    expect(pending).not.toContain(secret);
    const reopened = new ErrorStore(path);
    const listed = reopened.listReadOnly();
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(existsSync(`${path}.scrub-journal.json`)).toBe(true);
    reopened.append({ id: 'future', message: `future ${secret}`, source: 'x', createdAt: Date.now() });
    expect(JSON.stringify(reopened.listReadOnly())).not.toContain(secret);
    expect(() => reopened.recoverPendingScrub()).toThrow(/JOURNAL_CORRUPT/);
    reopened.recoverPendingScrub({ confirmCorrupt: true });
    expect(readdirSync(dir).some((name) => name.startsWith('.corrupt-'))).toBe(true);
    expect(JSON.stringify(reopened.listReadOnly())).not.toContain(secret);
    reopened.close();
  });

  it('migrates old registry on construction and second start keeps database bytes stable', () => {
    const { path } = tempDb();
    const secret = 'P0A_ERROR_UPGRADE_SECRET';
    const old = new Database(path);
    old.exec(`CREATE TABLE error_events (id TEXT PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0)`);
    old.prepare('INSERT INTO error_events (id,message,source,created_at,read) VALUES (?,?,?,?,?)')
      .run('legacy', `old ${secret}`, 'x', 1000, 0);
    old.close();
    const redactions = new PrivacyRedactions(`${path}.privacy-redactions.json`);
    redactions.register([secret]);
    const store = new ErrorStore(path);
    expect(JSON.stringify(store.listReadOnly())).not.toContain(secret);
    expect(existsSync(`${path}.scrub-state.json`)).toBe(true);
    store.close();
    const before = readFileSync(path);
    const again = new ErrorStore(path);
    expect(JSON.stringify(again.listReadOnly())).not.toContain(secret);
    again.close();
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});
