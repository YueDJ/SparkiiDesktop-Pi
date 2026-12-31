// @vitest-environment node
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readAuditEventsWindow, readAuditHealth } from '../../electron/main/diagnostics/audit-readonly.js';
import { DiagnosticsSourceError } from '../../electron/main/diagnostics/source-errors.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-audit-ro-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function makeAuditDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE audit (
    id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT, resource TEXT, payload_summary TEXT,
    decision TEXT, model_route TEXT, session_id TEXT, task_id TEXT, action_id TEXT, rule_id TEXT,
    capability TEXT, payload_hash TEXT, platform TEXT, sandbox_version TEXT, risk TEXT, scope TEXT,
    event_count INTEGER NOT NULL DEFAULT 1, first_ts INTEGER, coalesce_key TEXT
  )`);
  return db;
}

describe('audit-readonly policy A (W4)', () => {
  it('reads whitelist columns from WAL DB while writer stays open, ignores free-text columns, keeps source data', () => {
    const dir = tempDir();
    const dbPath = join(dir, 'audit.db');
    const writer = makeAuditDb(dbPath);
    writer.prepare(`INSERT INTO audit (id, ts, actor, action, resource, payload_summary, decision, model_route, session_id, task_id, action_id, rule_id, capability, payload_hash, platform, sandbox_version, risk, scope, event_count, first_ts, coalesce_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'audit-1', 5000, 'C:\\Users\\alice', 'tool.read', 'C:/secret/file.docx', 'payload secret C:/tmp/x', 'executed',
      'https://platform.example', 'sess-1', 'task-1', 'action-1', 'rule-1', 'connector.invoke',
      'a'.repeat(64), 'win32', 'v1', 'write', 'team', 3, 4500, 'k',
    );
    writer.prepare(`INSERT INTO audit (id, ts, actor, action, decision, risk, scope)
      VALUES (?,?,?,?,?,?,?)`).run('audit-2', 6000, 'agent', 'proposal.created', 'approved', 'high-risk', 'workspace');
    const dataBefore = writer.prepare('SELECT id,ts,actor,action,payload_summary FROM audit ORDER BY id').all();

    const rows = readAuditEventsWindow(dbPath, { from: 4000, to: 7000 });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: 'audit-1', ts: 5000, actor: 'C:\\Users\\alice', action: 'tool.read', decision: 'executed',
      sessionId: 'sess-1', taskId: 'task-1', actionId: 'action-1', ruleId: 'rule-1',
      capability: 'connector.invoke', payloadHash: 'a'.repeat(64), risk: 'write', scope: 'team',
      eventCount: 3, firstTs: 4500,
    });
    for (const row of rows) {
      expect(row).not.toHaveProperty('payloadSummary');
      expect(row).not.toHaveProperty('resource');
      expect(row).not.toHaveProperty('modelRoute');
      expect(row).not.toHaveProperty('platform');
      expect(row).not.toHaveProperty('sandboxVersion');
    }
    expect(readAuditHealth(dbPath)).toEqual({ ok: true, count: 2 });
    expect(writer.prepare('SELECT id,ts,actor,action,payload_summary FROM audit ORDER BY id').all()).toEqual(dataBefore);
    expect(readAuditEventsWindow(dbPath, { from: 0, to: 4999 }).map((row) => row.id)).toEqual([]);
    writer.close();
    // policy A may allow -wal/-shm; source rows unchanged verified above.
    const source = readFileSync(join(__dirname, '../../electron/main/diagnostics/audit-readonly.ts'), 'utf8');
    expect(/journal_mode|wal_checkpoint|CREATE TABLE|ALTER TABLE|DROP TABLE/i.test(source)).toBe(false);
    expect(/payload_summary|resource,|model_route|sandbox_version/.test(source.replace(/\/\/.*$/gm, ''))).toBe(false);
  });

  it('maps missing/corrupt DB to DIAG_SOURCE_UNAVAILABLE without leaking paths/content', () => {
    const dir = tempDir();
    expect(readAuditHealth(join(dir, 'missing.db'))).toMatchObject({ ok: false, errorCode: 'DIAG_SOURCE_UNAVAILABLE' });
    expect(() => readAuditEventsWindow(join(dir, 'missing.db'))).toThrow(DiagnosticsSourceError);
    const bad = join(dir, 'bad.db');
    writeFileSync(bad, 'not sqlite secret PAYLOAD_TEXT');
    let caught: unknown;
    try { readAuditEventsWindow(bad); } catch (error) { caught = error; }
    expect((caught as { code?: string }).code).toBe('DIAG_SOURCE_UNAVAILABLE');
    expect(String((caught as Error).message)).not.toContain('PAYLOAD_TEXT');
    expect(readAuditHealth(bad)).toMatchObject({ ok: false, errorCode: 'DIAG_SOURCE_UNAVAILABLE' });
  });
});
