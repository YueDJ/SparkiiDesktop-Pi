import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ErrorStore, onErrorRecorded, recordError } from '../electron/main/error-store.js';
import { ERROR_STORE_SCHEMA_VERSION } from '../electron/main/error-store-migrations.js';
import { PrivacyRedactions } from '../electron/main/privacy-redactions.js';

function dbPath() {
  return join(mkdtempSync(join(tmpdir(), 'errors-v2-')), 'errors.db');
}

function columns(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('PRAGMA table_info(error_events)').all() as Array<{ name: string; notnull: number; pk: number }>;
  } finally {
    db.close();
  }
}

function indexes(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'error_events' ORDER BY name").all() as Array<{ name: string; sql: string }>);
  } finally {
    db.close();
  }
}

describe('ErrorStore v2 aggregation', () => {
  it('1000 same-fingerprint appends collapse into 1 row with occurrences=1000 and unreadGroups=1', () => {
    const s = new ErrorStore(dbPath());
    const base = Date.now() - 5000;
    for (let i = 0; i < 1000; i += 1) {
      s.append({ id: `id-${i}`, message: '会话内容处理失败：write/edit toolResult 不是合法 JSON', source: 'session-content-policy', createdAt: base + i });
    }
    const page = s.listPage();
    expect(page.totalGroups).toBe(1);
    expect(page.unreadGroups).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.occurrences).toBe(1000);
    expect(page.items[0]!.id).toBe('id-999');
    expect(page.items[0]!.firstSeen).toBe(base);
    expect(page.items[0]!.lastSeen).toBe(base + 999);
    expect(page.items[0]!.problemCode).toMatch(/^E-[0-9A-F]{12}$/);
    // 不同问题独立
    s.append({ id: 'other', message: '更新清单验签失败', source: 'update', createdAt: base + 1000 });
    expect(s.listPage().totalGroups).toBe(2);
    expect(s.listPage().unreadGroups).toBe(2);
    s.close();
  }, 20_000);

  it('same id keeps legacy first-row semantics even if message differs', () => {
    const s = new ErrorStore(dbPath());
    const now = Date.now();
    s.append({ id: 'e1', message: 'first', source: 'x', createdAt: now - 1 });
    s.append({ id: 'e1', message: 'second', source: 'x', createdAt: now });
    expect(s.list()).toHaveLength(1);
    expect(s.list()[0]).toMatchObject({ id: 'e1', message: 'first', occurrences: 1 });
    s.close();
  });

  it('read cooldown: mark-all-read keeps read within 24h, reappears unread after 24h', () => {
    let now = Date.now();
    const s = new ErrorStore(dbPath(), { now: () => now });
    s.append({ id: 'a', message: '反复错误', source: 'system', createdAt: now });
    s.markAllRead();
    now += 60_000;
    s.append({ id: 'b', message: '反复错误', source: 'system', createdAt: now });
    expect(s.listPage().unreadGroups).toBe(0);
    expect(s.listPage().items[0]!.occurrences).toBe(2);
    now += 25 * 60 * 60 * 1000;
    s.append({ id: 'c', message: '反复错误', source: 'system', createdAt: now });
    expect(s.listPage().unreadGroups).toBe(1);
    expect(s.listPage().items[0]!.occurrences).toBe(3);
    s.close();
  });

  it('migrates 600 legacy storm rows: folded, default read, other sources untouched, second start no change and schema parity', () => {
    const path = dbPath();
    const old = new Database(path);
    old.exec(`CREATE TABLE error_events (id TEXT PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0)`);
    const ins = old.prepare('INSERT INTO error_events (id,message,source,created_at,read) VALUES (?,?,?,?,?)');
    for (let i = 0; i < 600; i += 1) {
      ins.run(`storm-${i}`, '会话内容序列化失败：write/edit toolResult 不是合法 JSON', 'session-content-policy', 1_000 + i, 0);
    }
    ins.run('update-1', '更新清单验签失败（SEQUENCE_REGRESSION）', 'update', 2000, 0);
    ins.run('gate-1', 'failApprovedExecution audit failed proposal=p1 code=AUDIT_FAILED', 'gate', 2001, 1);
    old.close();

    const s = new ErrorStore(path);
    const page = s.listPage({ limit: 500 });
    expect(page.totalGroups).toBe(3);
    // 旧风暴折叠行默认已读；其他来源 read 保持（update 未读，gate 已读）
    expect(page.unreadGroups).toBe(1);
    const storm = s.listReadOnly().find((r) => r.source === 'session-content-policy')!;
    expect(storm.occurrences).toBe(600);
    expect(storm.read).toBe(true);
    expect(storm.firstSeen).toBe(1000);
    expect(storm.lastSeen).toBe(1599);
    expect(s.listReadOnly().find((r) => r.id === 'update-1')!.read).toBe(false);
    expect(s.listReadOnly().find((r) => r.id === 'gate-1')!.read).toBe(true);
    // 所有行 fingerprint/component/error_code/message_template 非空
    for (const row of s.listReadOnly()) {
      expect(row.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(row.component).toBeTruthy();
      expect(row.errorCode).toBeTruthy();
      expect(row.messageTemplate).toBeTruthy();
    }
    s.close();

    // 二启零变更：user_version 不变、行不新增、schema/index 与 fresh 一致。
    const before = readFileSync(path);
    const again = new ErrorStore(path);
    expect(again.listPage().totalGroups).toBe(3);
    again.close();
    expect(readFileSync(path).equals(before)).toBe(true);

    const freshPath = dbPath();
    const fresh = new ErrorStore(freshPath);
    fresh.close();
    expect(columns(path)).toEqual(columns(freshPath));
    expect(indexes(path)).toEqual(indexes(freshPath));
    const versionDb = new Database(path, { readonly: true });
    expect(versionDb.pragma('user_version', { simple: true })).toBe(ERROR_STORE_SCHEMA_VERSION);
    versionDb.close();
  }, 20_000);

  it('migrates legacy rows without retaining filename/secret in message, id, trace or disk columns; second start is byte-identical', () => {
    const path = dbPath();
    const old = new Database(path);
    old.exec(`CREATE TABLE error_events (id TEXT PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0, last_trace_id TEXT)`);
    old.prepare('INSERT INTO error_events (id,message,source,created_at,read,last_trace_id) VALUES (?,?,?,?,?,?)').run(
      'doc-parse-s1-机密标书.docx',
      '机密标书 解析失败（格式损坏） MIGRATE_SECRET_77',
      '文档解析',
      1000,
      0,
      'trace-MIGRATE_SECRET_77',
    );
    old.close();
    const secret = 'MIGRATE_SECRET_77';
    new PrivacyRedactions(`${path}.privacy-redactions.json`).register([secret]);

    const s = new ErrorStore(path);
    const item = s.listPage().items[0]!;
    expect(item.message).not.toContain('机密标书');
    expect(item.message).not.toContain(secret);
    expect(item.message).not.toContain('docx');
    expect(item.messageTemplate).not.toContain('机密标书');
    expect(item.messageTemplate).not.toContain(secret);
    expect(item.id).not.toContain('机密标书');
    expect(item.id).not.toContain(secret);
    expect(item.id).toMatch(/^legacy-[0-9a-f]{16}$/);
    expect(item.lastTraceId ?? '').not.toContain(secret);
    expect(item.lastTraceId ?? '').not.toContain('机密标书');
    expect(item.source).toBe('文档解析');
    s.close();

    const db = new Database(path, { readonly: true });
    try {
      const rows = db.prepare('SELECT id,message,source,message_template,last_trace_id FROM error_events').all();
      const dumped = JSON.stringify(rows);
      expect(dumped).not.toContain('机密标书');
      expect(dumped).not.toContain(secret);
      expect(dumped).not.toContain('docx');
    } finally {
      db.close();
    }
    const before = readFileSync(path);
    const again = new ErrorStore(path);
    expect(again.listPage().items[0]!.id).toBe(item.id);
    expect(again.listPage().items[0]!.message).toBe(item.message);
    again.close();
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('migrates space+no-extension legacy message/id/trace/template without leaking filename fragments; second start byte-identical', () => {
    const path = dbPath();
    const old = new Database(path);
    old.exec(`CREATE TABLE error_events (id TEXT PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0, last_trace_id TEXT, message_template TEXT)`);
    old.prepare('INSERT INTO error_events (id,message,source,created_at,read,last_trace_id,message_template) VALUES (?,?,?,?,?,?,?)').run(
      'doc-parse-s1-my report',
      '写入失败：C:/Users/alice/我的 方案 于 2026-12-01 10:00:00',
      '文档解析',
      1000,
      0,
      'trace-my report',
      '写入失败：<PATH> 方案 于 <TIME>',
    );
    old.close();

    const s = new ErrorStore(path);
    const item = s.listPage().items[0]!;
    expect(item.message).toBe('写入失败：<PATH> 于 <TIME>');
    expect(item.messageTemplate).toBe('写入失败：<PATH> 于 <TIME>');
    expect(item.id).toMatch(/^legacy-[0-9a-f]{16}$/);
    expect(item.lastTraceId).toMatch(/^legacy-[0-9a-f]{16}$/);
    const serialized = JSON.stringify(item);
    for (const leak of ['方案', 'alice', 'C:/Users', 'my report', 'doc-parse-s1', 'trace-my']) {
      expect(serialized).not.toContain(leak);
    }
    expect(serialized).not.toContain('docx');
    s.close();

    const db = new Database(path, { readonly: true });
    try {
      const rows = db.prepare('SELECT id,message,message_template,last_trace_id FROM error_events').all();
      const dumped = JSON.stringify(rows);
      for (const leak of ['方案', 'alice', 'C:/Users', 'my report', 'doc-parse-s1', 'trace-my']) {
        expect(dumped).not.toContain(leak);
      }
    } finally {
      db.close();
    }
    const before = readFileSync(path);
    const again = new ErrorStore(path);
    expect(again.listPage().items[0]!.message).toBe('写入失败：<PATH> 于 <TIME>');
    expect(again.listPage().items[0]!.id).toBe(item.id);
    again.close();
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('expands colliding 12-prefix fingerprints to 16 hex consistently in append/listPage/list and shrinks after partner removal', () => {
    const s = new ErrorStore(dbPath());
    const now = Date.now();
    const fpA = 'a'.repeat(12) + '1' + '0'.repeat(51);
    const fpB = 'a'.repeat(12) + '2' + '0'.repeat(51);
    const a = s.append({ id: 'a', message: '碰撞问题 A', source: 'ui', createdAt: now, fingerprint: fpA });
    const b = s.append({ id: 'b', message: '碰撞问题 B', source: 'ui', createdAt: now + 1, fingerprint: fpB });
    expect(a.problemCode).toMatch(/^E-[0-9A-F]{12}$/);
    expect(b.problemCode).toMatch(/^E-[0-9A-F]{16}$/);
    const page = s.listPage();
    for (const item of page.items) expect(item.problemCode).toMatch(/^E-[0-9A-F]{16}$/);
    expect(new Set(page.items.map((item) => item.problemCode)).size).toBe(2);
    for (const item of s.list()) expect(item.problemCode).toMatch(/^E-[0-9A-F]{16}$/);
    s.clearOne('b');
    const single = s.listPage();
    expect(single.items).toHaveLength(1);
    expect(single.items[0]!.problemCode).toMatch(/^E-[0-9A-F]{12}$/);
    s.close();
  });

  it('list() resolves problem codes against the full library even when collision partner is outside limit', () => {
    const s = new ErrorStore(dbPath());
    const now = Date.now();
    const fpA = 'a'.repeat(12) + '1' + '0'.repeat(51);
    const fpB = 'a'.repeat(12) + '2' + '0'.repeat(51);
    s.append({ id: 'older', message: '旧问题', source: 'ui', createdAt: now, fingerprint: fpA });
    s.append({ id: 'newer', message: '新问题', source: 'ui', createdAt: now + 1, fingerprint: fpB });
    const one = s.list(1);
    expect(one).toHaveLength(1);
    expect(one[0]!.problemCode).toMatch(/^E-[0-9A-F]{16}$/);
    s.close();
  });

  it('listPage offset pagination is stable/non-overlapping and redactTexts tolerates concurrent read-only connection', () => {
    const path = dbPath();
    const s = new ErrorStore(path);
    const base = Date.now() - 1000;
    for (let i = 0; i < 3; i += 1) {
      s.append({ id: `p-${i}`, message: `分页问题 ${String.fromCharCode(65 + i)}`, source: 'ui', createdAt: base + i });
    }
    const p0 = s.listPage({ limit: 1, offset: 0 });
    const p1 = s.listPage({ limit: 1, offset: 1 });
    const p2 = s.listPage({ limit: 1, offset: 2 });
    expect([p0.items[0]!.id, p1.items[0]!.id, p2.items[0]!.id].sort()).toEqual(['p-0', 'p-1', 'p-2']);
    expect(new Set([p0.items[0]!.id, p1.items[0]!.id, p2.items[0]!.id]).size).toBe(3);
    expect(p2.hasMore).toBe(false);

    const secret = 'REDACT_CONCURRENT_SECRET_7C';
    s.append({ id: `secret-${secret}`, message: `含密 ${secret}`, source: `src-${secret}`, createdAt: Date.now() });
    const reader = new Database(path, { readonly: true });
    try {
      // 只读连接保持打开时执行全列重写 + VACUUM 不应破坏聚合/唯一索引。
      const beforeRow = reader.prepare('SELECT occurrences FROM error_events ORDER BY created_at DESC LIMIT 1').get() as { occurrences?: number } | undefined;
      expect(beforeRow?.occurrences).toBeGreaterThanOrEqual(1);
      s.redactTexts([secret]);
      const rowsAfter = reader.prepare('SELECT id,message,source,message_template FROM error_events').all() as Array<Record<string, unknown>>;
      expect(JSON.stringify(rowsAfter)).not.toContain(secret);
      expect(s.listPage().totalGroups).toBeGreaterThanOrEqual(4);
    } finally {
      reader.close();
      s.close();
    }
  });

  it('listPage/listReadOnly/listFingerprintsReadOnly are pure SELECT (no prune/write) and report true totals beyond 500', () => {
    const path = dbPath();
    const s = new ErrorStore(path);
    const twoLetters = (n: number) => String.fromCharCode(65 + Math.floor(n / 26) % 26) + String.fromCharCode(65 + n % 26);
    const base = Date.now() - 20000;
    for (let i = 0; i < 600; i += 1) {
      s.append({ id: `id-${i}`, message: `独立问题 ${twoLetters(i)} 类别 ${twoLetters(Math.floor(i / 3) + 7)}`, source: 'ui', createdAt: base + i });
    }
    const page = s.listPage({ limit: 500 });
    expect(page.items).toHaveLength(500);
    expect(page.totalGroups).toBe(600);
    expect(page.unreadGroups).toBe(600);
    expect(page.hasMore).toBe(true);
    expect(page.nextOffset).toBe(500);
    const pageNext = s.listPage({ limit: 500, offset: 500 });
    expect(pageNext.items).toHaveLength(100);
    expect(pageNext.nextOffset).toBe(600);
    expect(pageNext.hasMore).toBe(false);
    expect(s.list(500)).toHaveLength(500);
    expect(s.listFingerprintsReadOnly()).toHaveLength(600);
    s.close();

    // 手动插入一条 31 天前旧行，确认只读查询不 prune（list() 仍兼容 prune）
    const raw = new Database(path);
    raw.prepare('INSERT INTO error_events (id,message,source,created_at,read,fingerprint,component,error_code,message_template,occurrences,first_seen,last_seen,last_trace_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('old-manual', '旧记录', 'ui', 1, 0, 'f'.repeat(64), 'ui', 'OLD', '旧记录', 1, 1, 1, null);
    raw.close();
    const beforeBytes = readFileSync(path);
    const beforeStat = statSync(path);
    const ro = new ErrorStore(path);
    const snapshot = ro.listReadOnly();
    const page2 = ro.listPage({ limit: 10 });
    const fps = ro.listFingerprintsReadOnly();
    expect(snapshot.length).toBeGreaterThanOrEqual(601);
    expect(page2.totalGroups).toBeGreaterThanOrEqual(601);
    expect(fps.length).toBeGreaterThanOrEqual(601);
    ro.close();
    expect(readFileSync(path).equals(beforeBytes)).toBe(true);
    expect(statSync(path).mtimeMs).toBe(beforeStat.mtimeMs);
  }, 20_000);

  it('redactTexts rewrites all columns, preserves aggregate fields/index/user_version, and stays clean after restart', () => {
    const path = dbPath();
    const secret = 'R8_V2_SECRET_71C';
    const s = new ErrorStore(path);
    const base = Date.now() - 1000;
    s.append({ id: `id-${secret}`, message: `message ${secret}`, source: `source-${secret}`, createdAt: base });
    s.append({ id: `id2-${secret}`, message: `message ${secret}`, source: `source-${secret}`, createdAt: base + 100 });
    const before = s.listPage().items[0]!;
    expect(before.occurrences).toBe(2);
    s.redactTexts([secret]);
    const after = s.listPage().items[0]!;
    expect(after.occurrences).toBe(2);
    expect(after.firstSeen).toBe(before.firstSeen);
    expect(after.lastSeen).toBe(before.lastSeen);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(JSON.stringify(s.listReadOnly())).not.toContain(secret);
    s.close();
    // 重启/只读后仍无明文；user_version/唯一索引仍在
    const reopened = new ErrorStore(path);
    expect(JSON.stringify(reopened.listReadOnly())).not.toContain(secret);
    expect(reopened.listPage().items[0]!.occurrences).toBe(2);
    reopened.close();
    const db = new Database(path, { readonly: true });
    expect(db.pragma('user_version', { simple: true })).toBe(ERROR_STORE_SCHEMA_VERSION);
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_error_events_fingerprint'").get() as { sql?: string } | undefined;
    expect(idx?.sql).toContain('UNIQUE');
    db.close();
    const files = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`].filter(existsSync);
    expect(files.map((f) => readFileSync(f).toString('utf8')).join('\n')).not.toContain(secret);
  });

  it('recordError normalizes codes, returns authoritative record with problemCode/traceId, and notifies onErrorRecorded', () => {
    const s = new ErrorStore(dbPath());
    const seen: Array<{ record: unknown; meta: unknown }> = [];
    const off = onErrorRecorded((record, meta) => seen.push({ record, meta }));
    const rec = recordError(s, {
      source: 'renderer',
      message: '会话处理失败 C:/Users/alice/a.docx',
      component: 'agent-host',
      errorCode: 'serialize-error',
      traceId: 'trace-fixed-1',
      sessionId: 's1',
    });
    off();
    expect(rec.id).toBeTruthy();
    expect(rec.errorId).toBe(rec.id);
    expect(rec.problemCode).toMatch(/^E-[0-9A-F]{12}$/);
    expect(rec.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.errorCode).toBe('SERIALIZE_ERROR');
    expect(rec.traceId).toBe('trace-fixed-1');
    expect(rec.lastTraceId).toBe('trace-fixed-1');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.meta).toMatchObject({ traceId: 'trace-fixed-1', sessionId: 's1', created: true });
    // 同一问题第二次聚合、更新最新 id/occurrences/lastTraceId
    const rec2 = recordError(s, {
      source: 'renderer',
      message: '会话处理失败 D:/work/b.docx',
      component: 'agent-host',
      errorCode: 'serialize-error',
      traceId: 'trace-fixed-2',
      createdAt: Date.now() + 1000,
    });
    expect(rec2.fingerprint).toBe(rec.fingerprint);
    const page = s.listPage();
    expect(page.totalGroups).toBe(1);
    expect(page.items[0]!.id).toBe(rec2.id);
    expect(page.items[0]!.occurrences).toBe(2);
    expect(page.items[0]!.lastTraceId).toBe('trace-fixed-2');
    s.close();
  });
});
