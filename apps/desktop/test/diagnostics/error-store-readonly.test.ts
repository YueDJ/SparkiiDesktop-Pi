// @vitest-environment node
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorStore } from '../../electron/main/error-store.js';
import {
  listFingerprintsReadOnly,
  openReadonlyErrors,
  readErrorStoreHealth,
  readProblemsWindow,
} from '../../electron/main/diagnostics/error-store-readonly.js';
import { DiagnosticsSourceError } from '../../electron/main/diagnostics/source-errors.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-errors-ro-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('C-13 error-store-readonly (W4)', () => {
  it('reads problems window/totals/codes with zero file-side effects and never prunes 31-day rows', () => {
    const dir = tempDir();
    const dbPath = join(dir, 'errors.db');
    const store = new ErrorStore(dbPath, { now: () => 1_800_000_000_000 });
    store.upsert({ id: 'new-1', message: 'new error B', source: 'main', component: 'document-parse', errorCode: 'DOCUMENT_PARSE_FAILED', createdAt: 1_800_000_000_000, traceId: 'trace-new' });
    store.upsert({ id: 'new-2', message: 'new error C', source: 'main', component: 'settings', errorCode: 'SETTINGS_ERROR', createdAt: 1_800_000_000_001, traceId: 'trace-new-2' });
    store.close();
    const old = 1_800_000_000_000 - 31 * 24 * 60 * 60 * 1000;
    const raw = new Database(dbPath);
    raw.prepare('INSERT INTO error_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'old-1', 'old error A', 'main', old, 0, 'b'.repeat(64), 'update', 'E_OLD', 'old error A', 1, old, old, 'trace-old',
    );
    raw.close();

    const bytes = readFileSync(dbPath);
    const mtime = statSync(dbPath).mtimeMs;
    const filesBefore = readdirSync(dir).sort();
    const window = readProblemsWindow(dbPath, { from: 1_700_000_000_000, to: 1_900_000_000_000 });
    expect(window.rows.length).toBeGreaterThanOrEqual(2);
    expect(window.rows.some((row) => row.component === 'document-parse')).toBe(true);
    expect(window.rows.every((row) => /^E-[0-9A-F]{12}$/.test(row.problemCode))).toBe(true);
    expect(window.totalGroups).toBe(3);
    expect(window.totalOccurrences).toBe(3);
    expect(listFingerprintsReadOnly(dbPath).length).toBe(3);
    expect(readErrorStoreHealth(dbPath)).toMatchObject({ ok: true, count: 3 });
    expect(readFileSync(dbPath).equals(bytes)).toBe(true);
    expect(statSync(dbPath).mtimeMs).toBe(mtime);
    expect(readdirSync(dir).sort()).toEqual(filesBefore);
    expect(readdirSync(dir).some((name) => name.includes('-wal') || name.includes('-shm'))).toBe(false);

    const handle = openReadonlyErrors(dbPath);
    expect(() => handle.db.prepare('DELETE FROM error_events').run()).toThrow();
    handle.close();
    // 31-day old row still exists after read-only preview.
    expect(readErrorStoreHealth(dbPath).count).toBe(3);
  }, 20_000);

  it('aggregates >5000 groups correctly (rows capped, totals exact)', () => {
    const dir = tempDir();
    const dbPath = join(dir, 'errors.db');
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE error_events (
      id TEXT PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL,
      read INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL, component TEXT NOT NULL,
      error_code TEXT NOT NULL, message_template TEXT NOT NULL, occurrences INTEGER NOT NULL DEFAULT 1,
      first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, last_trace_id TEXT
    )`);
    const insert = db.prepare('INSERT INTO error_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    db.transaction(() => {
      for (let i = 0; i < 5001; i += 1) {
        const fp = i.toString(16).padStart(64, '0');
        insert.run(`id-${i}`, `msg ${i}`, 'main', 1000 + i, 0, fp, 'main', 'CODE', 'msg <N>', 1, 1000 + i, 1000 + i, null);
      }
    })();
    db.close();
    const result = readProblemsWindow(dbPath, { from: 0, to: 10000 });
    expect(result.rows).toHaveLength(5000);
    expect(result.totalGroups).toBe(5001);
    expect(result.totalOccurrences).toBe(5001);
  }, 20_000);

  it('maps unavailable/corrupt DB to structured codes and does not import/construct ErrorStore', () => {
    const dir = tempDir();
    expect(readErrorStoreHealth(join(dir, 'missing.db'))).toMatchObject({ ok: false, errorCode: 'DIAG_ERROR_STORE_UNAVAILABLE' });
    expect(() => readProblemsWindow(join(dir, 'missing.db'))).toThrow(DiagnosticsSourceError);
    const bad = join(dir, 'bad.db');
    writeFileSync(bad, 'not sqlite secret ERROR_TEXT');
    let error: unknown;
    try { readProblemsWindow(bad); } catch (caught) { error = caught; }
    expect((error as { code?: string }).code).toBe('DIAG_ERROR_STORE_UNAVAILABLE');
    expect(String((error as Error).message)).not.toContain('ERROR_TEXT');
    const source = readFileSync(join(__dirname, '../../electron/main/diagnostics/error-store-readonly.ts'), 'utf8');
    expect(/from ['"]\.\.\/error-store/.test(source)).toBe(false);
    expect(/new ErrorStore/.test(source)).toBe(false);
  });
});
