// @vitest-environment node
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', async () => {
  const { tmpdir: osTmp } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return {
    ipcMain: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); },
    },
    app: {
      getVersion: () => '0.2.6',
      getLocale: () => 'zh-CN',
      getPath: (name: string) => joinPath(osTmp(), `sparkii-ipc-diag-${name}`),
    },
    dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true })), showOpenDialog: vi.fn() },
    shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  };
});

import { createDiagnosticsIpcRegistrars } from '../../electron/main/ipc/diagnostics.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-ipc-diag-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); handlers.clear(); });

function makeCtx() {
  const root = tempDir();
  const dataDir = join(root, 'data');
  const logsDir = join(dataDir, 'logs');
  const piAgentDir = join(dataDir, 'pi-agent');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(join(piAgentDir, 'sessions'), { recursive: true });
  writeFileSync(join(piAgentDir, 'sessions', 's.jsonl'), JSON.stringify({ type: 'message', ts: Date.now(), message: { role: 'user', content: 'hello' } }) + '\n');
  const errorsDb = join(dataDir, 'errors.db');
  const db = new Database(errorsDb);
  db.exec(`CREATE TABLE error_events (
    id TEXT PRIMARY KEY, message TEXT, source TEXT, created_at INTEGER, read INTEGER, fingerprint TEXT,
    component TEXT, error_code TEXT, message_template TEXT, occurrences INTEGER, first_seen INTEGER, last_seen INTEGER, last_trace_id TEXT
  )`);
  const now = Date.now();
  db.prepare('INSERT INTO error_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'e1', 'message', 'main', now - 1000, 0, 'c'.repeat(64), 'main', 'MAIN_ERROR', '模板 <FILE>', 1, now - 2000, now - 1000, null,
  );
  db.close();
  const auditDb = join(dataDir, 'audit.db');
  const adb = new Database(auditDb);
  adb.exec(`CREATE TABLE audit (
    id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT, decision TEXT, rule_id TEXT, capability TEXT,
    payload_hash TEXT, risk TEXT, scope TEXT, event_count INTEGER, first_ts INTEGER, session_id TEXT, task_id TEXT, action_id TEXT
  )`);
  adb.close();
  const recentLogs = vi.fn(async (opts: unknown) => ({ ok: true, rows: [{ ts: 1, level: 'info', kind: 'log', event: 'legacy.unclassified', component: 'unknown', summary: 'x' }], truncated: false, echoed: opts }));
  const logger = {
    recentLogs,
    privacyHealth: () => ({ ok: true, segments: 1, pending: false, blocking: false }),
    hasPendingScrub: () => false,
    hasBlockingPrivacyCorruption: () => false,
    export: async () => '',
  };
  const rt = {
    dataDir,
    piAgentDir,
    appVersion: '0.2.6',
    logger,
    platform: {
      status: () => ({ state: 'loggedOut', managed: false }),
      managedByPlatform: () => false,
      diagnostics: () => ({}),
    },
    knowledgeScrub: null,
    errors: {
      hasPendingScrub: () => false,
      hasBlockingPrivacyCorruption: () => false,
      append: vi.fn(),
    },
    audit: {
      hasPendingBackfill: () => false,
      hasBlockingPrivacyCorruption: () => false,
      append: vi.fn(async () => ({})),
      query: vi.fn(async () => []),
    },
    chatSessions: {
      list: () => [
        { id: 'session-abcdef12', updatedAt: 2000, title: 'SECRET TITLE', workspacePath: 'C:/secret', piSessionFile: 'C:/secret/file.jsonl' },
        { id: 'bad id', updatedAt: 1000 },
      ],
      rawPiSessionFile: (id: string) => id === 'session-abcdef12' ? join(piAgentDir, 'sessions', 's.jsonl') : undefined,
    },
  } as any;
  const ctx = { rt, logger, getWindow: () => null } as any;
  const registrars = createDiagnosticsIpcRegistrars(ctx);
  for (const register of Object.values(registrars)) register();
  return { ctx, root, dataDir, logsDir, errorsDb, auditDb, piAgentDir, logger, recentLogs, handlers };
}

describe('W6 diagnostics IPC handlers', () => {
  it('registers six literal channels and bounds recentLogs with privacy gate first', async () => {
    const fx = makeCtx();
    expect([...fx.handlers.keys()].sort()).toEqual([
      'sparkii:diagnosticsExport', 'sparkii:diagnosticsListSessions', 'sparkii:diagnosticsPreview',
      'sparkii:listDiagnosticsExports', 'sparkii:recentLogs', 'sparkii:showDiagnosticsInFolder',
    ]);
    const handler = fx.handlers.get('sparkii:recentLogs')!;
    const res = await handler({}, { limit: 9999, from: 10, to: 20, extra: 'drop' }) as any;
    expect(res.ok).toBe(true);
    expect(fx.recentLogs).toHaveBeenCalledWith({ limit: 200, from: 10, to: 20 });
    await handler({}, { limit: -5 });
    expect(fx.recentLogs).toHaveBeenLastCalledWith({ limit: 1 });
    // gate blocks without touching logger.recentLogs
    fx.logger.hasPendingScrub = () => true;
    fx.recentLogs.mockClear();
    const blocked = await handler({}, { limit: 10 }) as any;
    expect(blocked).toMatchObject({ ok: false, code: 'DIAG_PRIVACY_VERIFY_FAILED' });
    expect(fx.recentLogs).not.toHaveBeenCalled();
  });

  it('listSessions exposes only sessionId/updatedAt and preview issues token with readonly data', async () => {
    const fx = makeCtx();
    const sessions = await fx.handlers.get('sparkii:diagnosticsListSessions')!({}) as any[];
    expect(sessions).toEqual([{ sessionId: 'session-abcdef12', updatedAt: 2000 }]);
    const preview = await fx.handlers.get('sparkii:diagnosticsPreview')!({}, { range: '24h', includeSessions: true, sessionIds: ['session-abcdef12'] }) as any;
    expect(preview.previewToken).toMatch(/^[0-9a-f]{32}$/);
    expect(preview.requestEcho).toEqual({ range: '24h', includeSessions: true, sessionIds: ['session-abcdef12'], keepFileNames: false });
    expect(preview.sessions).toEqual([{ sessionId: 'session-abcdef12', updatedAt: 2000 }]);
    expect(JSON.stringify(preview)).not.toContain('SECRET TITLE');
    expect(JSON.stringify(preview)).not.toContain('C:/secret');
    expect(preview.problems[0].problemCode).toMatch(/^E-[0-9A-F]{12}$/);
    await expect(fx.handlers.get('sparkii:diagnosticsPreview')!({}, { range: 'problem', problemCode: 'E-000000000000' }))
      .rejects.toMatchObject({ code: 'DIAG_UNKNOWN_PROBLEM' });
  });

  it('invalid export/preview requests fail closed; showDiagnosticsInFolder rejects unknown bundleId', async () => {
    const fx = makeCtx();
    const res = await fx.handlers.get('sparkii:diagnosticsExport')!({}, {
      request: { range: '1h', window: { from: 0, to: 1 } }, previewToken: 'x',
    }) as any;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('DIAG_INVALID_REQUEST');
    const cancelled = await fx.handlers.get('sparkii:diagnosticsExport')!({}, { request: { range: '1h' }, previewToken: 'bad' }) as any;
    expect(cancelled.ok).toBe(false);
    expect(cancelled.error.code).toBe('DIAG_INVALID_REQUEST');
    const folder = await fx.handlers.get('sparkii:showDiagnosticsInFolder')!({}, { bundleId: 'unknown' }) as any;
    expect(folder).toMatchObject({ ok: false, error: { code: 'DIAG_INVALID_REQUEST' } });
    const list = await fx.handlers.get('sparkii:listDiagnosticsExports')!({}) as any;
    expect(list).toEqual([]);
  });
});
