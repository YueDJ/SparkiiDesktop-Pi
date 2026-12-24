import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditStore, ensureAuditV2Columns } from '../src/audit.js';

const stores: AuditStore[] = [];
const dirs: string[] = [];
afterEach(() => {
  stores.splice(0).forEach((s) => s.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'audit-migration-'));
  dirs.push(dir);
  return join(dir, 'audit.db');
}

const OLD_SCHEMA = `CREATE TABLE audit (
  id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT,
  resource TEXT, payload_summary TEXT, decision TEXT, model_route TEXT,
  session_id TEXT, task_id TEXT, action_id TEXT, rule_id TEXT,
  capability TEXT, payload_hash TEXT, platform TEXT, sandbox_version TEXT,
  event_count INTEGER NOT NULL DEFAULT 1, first_ts INTEGER, coalesce_key TEXT)`;

describe('audit v2 schema migration', () => {
  it('adds risk/scope columns and rewrites legacy proposal.created / ontology query rows idempotently', async () => {
    const file = tempDbPath();
    const db = new Database(file);
    db.exec(OLD_SCHEMA);
    const insert = db.prepare(`INSERT INTO audit
      (id, ts, actor, action, resource, payload_summary, decision, payload_hash, event_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`);
    insert.run('row-proposal-0001-abcdef', 1_700_000_000_000, 'agent', 'proposal.created', 'bash',
      '{"command":"echo SECRET_TOKEN_123456","content":"TOP-SECRET-BODY"}', null, null);
    insert.run('row-onto-0001-abcdef', 1_700_000_000_001, 'agent', 'tool.read', 'ontology.query',
      'ontology.query SELECT ?s WHERE { ?s ?p ?o }', null, 'hash-old-onto');
    insert.run('row-allowed-0001-abcdef', 1_700_000_000_002, 'agent', 'action.allowed', 'write',
      'workspace.crud: 工作区内', null, 'hash-old-allowed');
    insert.run('row-executed-0001-abcdef', 1_700_000_000_003, 'agent', 'action.executed', 'write',
      '', null, 'hash-old-executed');
    db.close();

    const store = new AuditStore(file);
    stores.push(store);

    const cols = (store as unknown as { db: Database.Database }).db.prepare('PRAGMA table_info(audit)').all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining(['risk', 'scope']));

    const created = (await store.query({ action: 'proposal.created' }))[0]!;
    expect(created.id).toBe('row-proposal-0001-abcdef');
    expect(created.payloadHash).toBeUndefined();
    expect(created.payloadSummary).toBe('legacy-proposal:bash:row-proposal-000');
    expect(String(created.payloadSummary)).not.toContain('SECRET_TOKEN');
    expect(created.ts).toBe(1_700_000_000_000);

    const onto = (await store.query({ action: 'tool.read' }))[0]!;
    const expectedHash = createHash('sha256')
      .update('ontology.query SELECT ?s WHERE { ?s ?p ?o }')
      .digest('hex').slice(0, 16);
    expect(onto.payloadSummary).toBe(`legacy-ontology-query:${expectedHash}`);
    expect(String(onto.payloadSummary)).not.toContain('SELECT');
    expect(onto.payloadHash).toBe('hash-old-onto');

    // 旧 allowed/executed 不删不改。
    expect(await store.count({ action: 'action.allowed' })).toBe(1);
    expect(await store.count({ action: 'action.executed' })).toBe(1);
    expect((await store.query({ action: 'action.allowed' }))[0]!.payloadSummary).toBe('workspace.crud: 工作区内');
    const marker = (store as unknown as { db: Database.Database }).db
      .prepare('SELECT name FROM audit_migrations WHERE name = ?').get('2026-12-24-audit-v2');
    expect(marker).toBeTruthy();

    // 二次打开幂等：不再改写、不抛错。
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new AuditStore(file);
    stores.push(reopened);
    expect((await reopened.query({ action: 'proposal.created' }))[0]!.payloadSummary).toBe('legacy-proposal:bash:row-proposal-000');
    expect((await reopened.query({ action: 'tool.read' }))[0]!.payloadSummary).toBe(`legacy-ontology-query:${expectedHash}`);
    expect((await reopened.query({ action: 'proposal.created' }))[0]!.payloadHash).toBeUndefined();
  });

  it('round-trips risk/scope through append, query and exportJsonl', async () => {
    const store = new AuditStore(tempDbPath());
    stores.push(store);
    await store.append({
      actor: 'agent', action: 'action.ask', resource: 'write', decision: 'allowed',
      payloadSummary: 'platform.external-write: 写入未授权外部目录需要确认',
      risk: 'write', scope: 'external', ruleId: 'platform.external-write',
    });
    const rows = await store.query({ action: 'action.ask' });
    expect(rows[0]).toMatchObject({ risk: 'write', scope: 'external' });
    const exported = JSON.parse((await store.exportJsonl()).trim().split('\n')[0]!);
    expect(exported).toMatchObject({ risk: 'write', scope: 'external' });
  });

  it('ensureAuditV2Columns is idempotent on an archive db created with the old 19-column schema', () => {
    const db = new Database(':memory:');
    db.exec(OLD_SCHEMA);
    ensureAuditV2Columns(db);
    ensureAuditV2Columns(db);
    const cols = db.prepare('PRAGMA table_info(audit)').all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === 'risk')).toHaveLength(1);
    expect(cols.filter((c) => c.name === 'scope')).toHaveLength(1);
    db.close();
  });
});
