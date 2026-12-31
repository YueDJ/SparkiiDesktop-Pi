// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Logger, markFirstPaint } from '../electron/main/logger.js';
import { ErrorStore, recordError } from '../electron/main/error-store.js';
import { registerErrorRecordedLoggerSink } from '../electron/main/diagnostics/error-recorded-sink.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-logger-w3-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('W3 Logger.event typed raw lines + unified selector + deferred/export fail-closed', () => {
  it('writes typed raw diag line with whitelist fields, no msg/ctx; invalid fields/attrs dropped with health', async () => {
    const dir = tempDir();
    const logger = new Logger(dir, false);
    await logger.event('document.parse', {
      level: 'warn',
      component: 'document-parse',
      phase: 'preview',
      outcome: 'ok',
      traceId: 'trace-1234567890123456',
      sessionId: 'session-1',
      errorCode: 'DOCUMENT_PARSE_FAILED',
      problemCode: 'E-0123456789AB',
      fingerprint: 'a'.repeat(64),
      durationMs: 12,
      count: 2,
      attrs: { code: 'OK', bytes: 10, evil: 'drop-me' },
      msg: 'should-not-appear',
    } as never);
    await logger.event('bad name!', {});
    await logger.event('valid.event', { component: 'BAD COMPONENT', attrs: { secretKey: 'x', stage: 'parse' } });
    const lines = readFileSync(join(dir, 'sparkii.log.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const typed = lines.find((line) => line.event === 'document.parse');
    expect(typed).toMatchObject({
      v: 1, kind: 'diag', level: 'warn', component: 'document-parse', event: 'document.parse',
      phase: 'preview', outcome: 'ok', traceId: 'trace-1234567890123456', sessionId: 'session-1',
      errorCode: 'DOCUMENT_PARSE_FAILED', problemCode: 'E-0123456789AB', fingerprint: 'a'.repeat(64),
      durationMs: 12, count: 2, attrs: { code: 'OK', bytes: 10 },
    });
    expect(typed.msg).toBeUndefined();
    expect(typed.ctx).toBeUndefined();
    expect(Object.keys(typed).sort()).toEqual([
      'attrs', 'component', 'count', 'durationMs', 'errorCode', 'event', 'fingerprint', 'kind', 'level',
      'outcome', 'phase', 'problemCode', 'sessionId', 'traceId', 'ts', 'v',
    ].sort());
    expect(lines.some((line) => line.event === 'bad name!')).toBe(false);
    const valid = lines.find((line) => line.event === 'valid.event');
    expect(valid.component).toBe('unknown');
    expect(valid.attrs).toEqual({ stage: 'parse' });
    const health = logger.privacyHealth();
    expect(health.ok).toBe(true);
    expect(health.lastErrorCode).toBeTruthy();
  });

  it('unified session selector removes both legacy ctx.sessionId and typed top-level sessionId across segments', async () => {
    const dir = tempDir();
    const logger = new Logger(dir, false);
    await logger.log({ level: 'info', msg: 'legacy removed', ctx: { sessionId: 'removed-session' } });
    await logger.log({ level: 'info', msg: 'legacy kept', ctx: { sessionId: 'kept-session' } });
    await logger.event('typed.removed', { sessionId: 'removed-session' });
    await logger.event('typed.kept', { sessionId: 'kept-session' });
    logger.redactSession('removed-session', ['REMOVED_SECRET_W3']);
    const raw = readFileSync(join(dir, 'sparkii.log.jsonl'), 'utf8');
    expect(raw).not.toContain('removed-session');
    expect(raw).not.toContain('typed.removed');
    expect(raw).toContain('legacy kept');
    expect(raw).toContain('typed.kept');
  });

  it('redactSessionDeferred is O(1) pending + export/redactLines/recentLogs fail-closed until flush', async () => {
    const dir = tempDir();
    const logger = new Logger(dir, false);
    const secret = 'DEFERRED_SECRET_W3_42';
    const legacySecret = JSON.stringify({ ts: 1700000000000, level: 'warn', msg: `old ${secret}`, ctx: { sessionId: 'removed-session' } });
    const legacyKept = JSON.stringify({ ts: 1700000000001, level: 'info', msg: 'kept line', ctx: { sessionId: 'kept-session' } });
    const typedSecret = JSON.stringify({ v: 1, ts: 1700000000002, kind: 'diag', level: 'info', component: 'ui', event: 'typed.secret', sessionId: 'removed-session' });
    const typedKept = JSON.stringify({ v: 1, ts: 1700000000003, kind: 'diag', level: 'info', component: 'ui', event: 'typed.kept', sessionId: 'kept-session' });
    writeFileSync(join(dir, 'sparkii.log.jsonl'), `${legacySecret}\n${legacyKept}\n${typedSecret}\n${typedKept}\n`, 'utf8');

    logger.redactSessionDeferred('removed-session', [secret]);
    // O(1) pending visible; active was frozen to a historical segment, history not yet rewritten
    const frozenText = logger.listLogFiles().map((segment) => readFileSync(segment.path, 'utf8')).join('');
    expect(frozenText).toContain(secret);
    const health = logger.privacyHealth();
    expect(health.pending).toBe(true);
    expect(health.ok).toBe(false);

    const exportedPending = await logger.export();
    expect(exportedPending).not.toContain(secret);
    expect(exportedPending).not.toContain('removed-session');
    expect(exportedPending).not.toContain('kept line');
    expect(exportedPending).toContain('[已删除]');
    const lines = logger.redactLines([JSON.stringify({ msg: secret, ctx: { sessionId: 'removed-session' } }), 'second']);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain(secret);
      expect(line).not.toContain('removed-session');
      expect(() => JSON.parse(line)).not.toThrow();
    }
    const recentBlocked = await logger.recentLogs({ limit: 10 });
    expect(recentBlocked).toMatchObject({ ok: false, code: 'DIAG_PRIVACY_VERIFY_FAILED' });
    await logger.event('dropped.pending.event', { sessionId: 'removed-session' });
    await logger.event('kept.pending.event', { sessionId: 'kept-session' });

    markFirstPaint();
    await new Promise((resolve) => setImmediate(resolve));
    await logger.flushPendingScrub();
    const rawAfter = logger.listLogFiles().map((segment) => readFileSync(segment.path, 'utf8')).join('');
    expect(rawAfter).not.toContain(secret);
    expect(rawAfter).not.toContain('removed-session');
    expect(rawAfter).not.toContain('dropped.pending.event');
    expect(rawAfter || '').toContain('kept line');
    expect(logger.privacyHealth().pending).toBe(false);
    const normalExport = await logger.export();
    expect(normalExport).toContain('kept line');
    expect(normalExport).not.toContain(secret);
    expect(normalExport).not.toContain('removed-session');
  });

  it('recentLogs reads cross-segment tail DTO without sessionId/msg/ctx and filters legacy safely', async () => {
    const dir = tempDir();
    const logger = new Logger(dir, false);
    const secret = 'RECENT_SECRET_W3_123456';
    logger.registerSecret([secret]);
    const path = 'C:\\Users\\alice\\Documents\\secret.docx';
    writeFileSync(join(dir, 'sparkii.log.1.jsonl'), [
      JSON.stringify({ ts: 1000, level: 'info', msg: `older ${secret}` }),
      JSON.stringify({ ts: 1001, level: 'warn', msg: `${path} 解析失败` }),
    ].join('\n') + '\n', 'utf8');
    writeFileSync(join(dir, 'sparkii.log.2.jsonl'), [
      JSON.stringify({ ts: 1500, level: 'info', msg: 'middle readable 中文文本' }),
      JSON.stringify({ v: 1, ts: 1600, kind: 'diag', level: 'error', component: 'document-parse', event: 'document.parse', sessionId: 'sess-1', errorCode: 'DOCUMENT_PARSE_FAILED', problemCode: 'E-0123456789AB', attrs: { code: 'DOCUMENT_PARSE_FAILED', bytes: 12 } }),
    ].join('\n') + '\n', 'utf8');
    mkdirSync(join(dir, 'empty'), { recursive: true });
    writeFileSync(join(dir, 'sparkii.log.jsonl'), `${JSON.stringify({ ts: 1700, level: 'info', msg: '{"password":"json-real-secret"} https://example.com/?email=user@example.com user:abc:def@host/path' })}\n`, 'utf8');
    const all = await logger.recentLogs({ limit: 10 });
    expect(all.ok).toBe(true);
    if (!all.ok) return;
    expect(all.rows.length).toBe(5);
    const timestamps = all.rows.map((row) => row.ts);
    expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b));
    for (const row of all.rows) {
      expect(row).not.toHaveProperty('sessionId');
      expect(row).not.toHaveProperty('msg');
      expect(row).not.toHaveProperty('ctx');
      expect(typeof row.summary).toBe('string');
      expect(row.summary.length).toBeLessThanOrEqual(200);
      expect(JSON.stringify(row)).not.toContain(secret);
      expect(JSON.stringify(row)).not.toContain('alice');
      expect(JSON.stringify(row)).not.toContain('secret.docx');
    }
    const typed = all.rows.find((row) => row.event === 'document.parse');
    expect(typed).toMatchObject({ kind: 'diag', component: 'document-parse', errorCode: 'DOCUMENT_PARSE_FAILED', problemCode: 'E-0123456789AB', attrs: { code: 'DOCUMENT_PARSE_FAILED', bytes: 12 } });
    const legacyPath = all.rows.find((row) => row.ts === 1001);
    expect(legacyPath?.summary).toContain('<PATH>');
    expect(legacyPath?.summary).not.toContain('alice');
    expect(legacyPath?.summary).not.toContain('secret.docx');
    const activeRow = all.rows.find((row) => row.ts === 1700);
    expect(activeRow?.summary).toContain('https://example.com/?email=user@example.com');
    for (const part of ['json-real-secret', 'abc', 'def']) expect(activeRow?.summary).not.toContain(part);
    const limited = await logger.recentLogs({ limit: 2 });
    expect(limited.ok && limited.rows.map((row) => row.ts)).toEqual([1600, 1700]);
    const ranged = await logger.recentLogs({ limit: 10, from: 1500, to: 1700 });
    expect(ranged.ok && ranged.rows.map((row) => row.ts)).toEqual([1500, 1600, 1700]);
  });

  it('recentLogs marks oversized legacy lines as safe placeholder and supports rotated/empty active', async () => {
    const dir = tempDir();
    const logger = new Logger(dir, false);
    const huge = JSON.stringify({ ts: 2000, level: 'info', msg: 'x'.repeat(70 * 1024) });
    writeFileSync(join(dir, 'sparkii.log.1.jsonl'), `${huge}\n${JSON.stringify({ ts: 2001, level: 'info', msg: 'small' })}\n`, 'utf8');
    writeFileSync(join(dir, 'sparkii.log.jsonl'), '', 'utf8');
    const result = await logger.recentLogs({ limit: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.truncated).toBe(true);
    expect(result.rows.some((row) => row.summary === 'legacy line omitted (oversized)')).toBe(true);
    expect(result.rows.some((row) => row.summary === 'small')).toBe(true);
    expect(JSON.stringify(result.rows)).not.toContain('x'.repeat(1000));
  });

  it('scrubs all five credential shapes and preserves sk-learn; error.recorded sink writes structured typed event', async () => {
    const dir = tempDir();
    const logger = new Logger(dir, false);
    await logger.log({
      level: 'info',
      msg: 'sk-12345678 sk-proj-abcdef123456 sk-learn Bearer abc.def.ghi api_key=supersecret user:pass@db.example.com spk_legacy123 sk-spk-ticket123',
    });
    const raw = readFileSync(join(dir, 'sparkii.log.jsonl'), 'utf8');
    for (const leaked of ['sk-12345678', 'sk-proj-abcdef123456', 'abc.def.ghi', 'supersecret', 'pass@db.example.com', 'spk_legacy123', 'sk-spk-ticket123']) {
      expect(raw).not.toContain(leaked);
    }
    expect(raw).toContain('sk-learn');

    const errors = new ErrorStore(join(dir, 'errors.db'));
    registerErrorRecordedLoggerSink(logger);
    registerErrorRecordedLoggerSink(logger);
    const recorded = recordError(errors, {
      id: 'err-sink-1',
      message: 'sink test hidden message',
      source: 'main',
      component: 'document-parse',
      errorCode: 'DOCUMENT_PARSE_FAILED',
      traceId: 'trace-1234567890123456',
      sessionId: 'session-1',
    });
    await new Promise((resolve) => setImmediate(resolve));
    const lines = readFileSync(join(dir, 'sparkii.log.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const sinkLines = lines.filter((line) => line.event === 'error.recorded');
    expect(sinkLines).toHaveLength(1);
    expect(sinkLines[0]).toMatchObject({
      v: 1, kind: 'diag', event: 'error.recorded', component: 'document-parse',
      errorCode: 'DOCUMENT_PARSE_FAILED', fingerprint: recorded.fingerprint,
      problemCode: recorded.problemCode, traceId: 'trace-1234567890123456', sessionId: 'session-1',
    });
    expect(sinkLines[0].msg).toBeUndefined();
    expect(JSON.stringify(sinkLines[0])).not.toContain('hidden message');
    errors.close();
  });
});
