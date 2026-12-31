// @vitest-environment node
import JSZip from 'jszip';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerTexts } from '@sparkii/approval';
import { buildBundle, readSessionFileForBundle, projectSessionContent, type BuildBundleInput } from '../../electron/main/diagnostics/bundle-builder.js';
import { verifyBundle } from '../../../../scripts/diagnostics/verify-bundle.mjs';
import type { AuditReadRow } from '../../electron/main/diagnostics/audit-readonly.js';
import type { ProblemsWindowResult } from '../../electron/main/diagnostics/error-store-readonly.js';
import type { DiagnosticsSnapshot } from '../../shared/diagnostics/types.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-bundle-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function snapshot(overrides: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot {
  return {
    app: { version: '0.2.6', electron: '44.0.0', chrome: '140.0.0', node: '26.0.0', platform: 'win32', arch: 'x64' },
    runtime: { ready: true, bashVersion: '5.2.26', gitVersion: '2.55.0', fdVersion: '10.5.0', rgVersion: '15.2.0', fdReady: true, rgReady: true, error: null },
    platform: { state: 'live', managed: true, lastRequestId: null, managedSince: null, managedSaveFailed: false, legacyCleanupFailed: false, legacyCleanupErrorCode: null },
    knowledgeScrub: { at: null, scanned: null, scrubbed: null, failed: 0 },
    update: { phase: 'idle', currentVersion: '0.2.6', availableVersion: null, lastReason: 'none' },
    settingsSafe: { logLevel: 'info', maxAgents: 4, queueEnabled: true, chatDetailLevel: 'standard' },
    health: { logger: { ok: true, segments: 1 }, errorsDb: { ok: true, count: 1 }, auditDb: { ok: true, count: 1 }, privacyRecoveryFailed: false, privacyRecoveryCodes: [] },
    environment: { os: 'win32-x64', locale: 'zh-CN', timezone: 'UTC', displayScale: 1, runtimeProvisioned: true },
    ...overrides,
  };
}

function fp(n: number): string {
  return n.toString(16).padStart(64, '0');
}

function problemRow(n: number, over: Partial<ProblemsWindowResult['rows'][number]> = {}): ProblemsWindowResult['rows'][number] {
  return {
    id: `err-${n}`, message: `template ${n}`, source: 'main', createdAt: 1000 + n, read: false,
    fingerprint: fp(n), problemCode: `E-${fp(n).slice(0, 12).toUpperCase()}`, component: 'main', errorCode: 'MAIN_ERROR',
    messageTemplate: '错误模板 <FILE>', occurrences: 1, firstSeen: 1000 + n, lastSeen: 1000 + n, lastTraceId: null,
    ...over,
  };
}

function baseInput(over: Partial<BuildBundleInput> = {}): BuildBundleInput {
  const rows = over.problems?.rows ?? [problemRow(1, { messageTemplate: '错误 <FILE> 解析失败' })];
  return {
    bundleId: 'bundle-test-1',
    generatedAt: 2000,
    request: { range: '24h', includeSessions: false, keepFileNames: false },
    window: { from: 0, to: 5000, range: '24h', clamped: false },
    snapshot: snapshot(),
    logSegments: [],
    auditRows: [],
    problems: { rows, totalGroups: rows.length, totalOccurrences: rows.reduce((s, r) => s + r.occurrences, 0) },
    ...over,
  };
}

function auditRow(over: Partial<AuditReadRow> = {}): AuditReadRow {
  return {
    id: 'audit-1', ts: 2000, actor: 'C:\\Users\\alice', action: 'tool.read', decision: 'executed',
    ruleId: 'rule-1', capability: 'connector.invoke', payloadHash: 'a'.repeat(64), risk: 'write', scope: 'team',
    eventCount: 3, firstTs: 1500, sessionId: 'sess-1', taskId: 'task-1', actionId: 'action-1', ...over,
  };
}

describe('W5 bundle-builder + verify-bundle', () => {
  it('builds schema v1 zip with safe event/audit/error projection, traceIds map, and verify passes', async () => {
    const rows = [
      problemRow(1, {
        messageTemplate: '接口失败 api_key=supersecret sk-12345678 sk-learn C:/Users/alice/secret.docx',
        lastTraceId: 'trace-seed-1234567890123456', lastSeen: 2500, occurrences: 3,
      }),
    ];
    const logSegments = [{
      name: 'sparkii.log.1.jsonl',
      lines: [
        JSON.stringify({ ts: 1000, level: 'info', msg: `legacy secret api_key=supersecret C:\\Users\\alice\\secret.docx`, ctx: { sessionId: 'sess-1', profileId: 'general', errorCode: 'MAIN_ERROR', durationMs: 12, count: 2, ignored: 'drop' } }),
        JSON.stringify({ v: 1, ts: 1500, kind: 'diag', level: 'warn', component: 'document-parse', event: 'document.parse', traceId: 'trace-seed-1234567890123456', sessionId: 'sess-1', errorCode: 'DOCUMENT_PARSE_FAILED', problemCode: `E-${fp(1).slice(0, 12).toUpperCase()}`, fingerprint: fp(1), durationMs: 20, count: 1, attrs: { code: 'DOCUMENT_PARSE_FAILED', bytes: 10, evil: 'x' } }),
        JSON.stringify({ v: 1, ts: 1600, kind: 'diag', level: 'info', component: 'main', event: 'error.recorded', fingerprint: fp(1), traceId: 'trace-1-1234567890123456' }),
        JSON.stringify({ v: 1, ts: 1700, kind: 'diag', level: 'info', component: 'main', event: 'error.recorded', fingerprint: fp(1), traceId: 'trace-2-1234567890123456' }),
        JSON.stringify({ v: 1, ts: 1800, kind: 'diag', level: 'info', component: 'main', event: 'error.recorded', fingerprint: fp(1), traceId: 'trace-3-1234567890123456' }),
        JSON.stringify({ v: 1, ts: 1900, kind: 'diag', level: 'info', component: 'main', event: 'error.recorded', fingerprint: fp(1), traceId: 'trace-4-1234567890123456' }),
        JSON.stringify({ v: 1, ts: 2000, kind: 'diag', level: 'info', component: 'main', event: 'error.recorded', fingerprint: fp(1), traceId: 'trace-5-1234567890123456' }),
        JSON.stringify({ v: 1, ts: 2100, kind: 'diag', level: 'info', component: 'main', event: 'error.recorded', fingerprint: fp(1), traceId: 'trace-6-1234567890123456' }),
        '{bad json',
        JSON.stringify({ level: 'info', msg: 'missing ts' }),
      ],
    }];
    const built = await buildBundle(baseInput({
      problems: { rows, totalGroups: 1, totalOccurrences: 3 },
      logSegments,
      auditRows: [auditRow()],
      registrySnapshots: [],
    }));
    expect(built.manifest.schemaVersion).toBe('1.0');
    expect(built.manifest.counts).toMatchObject({ events: 9, problems: 1, sessions: 0, logSegments: 1 });
    expect(built.manifest.containsSensitive).toBe(false);
    // traceIds map: 5 newest error.recorded traces (+ seed) sorted desc, capped 5.
    expect(built.traceIdsByFingerprint[fp(1)]).toEqual([
      'trace-seed-1234567890123456', 'trace-6-1234567890123456', 'trace-5-1234567890123456',
      'trace-4-1234567890123456', 'trace-3-1234567890123456',
    ]);
    const errorRow = JSON.parse(built.errorsText.trim());
    expect(errorRow.messageTemplate).toBe('接口失败 api_key=[已删除] [已删除] sk-learn <PATH>');
    expect(errorRow.occurrenceBasis).toBe('error-store-30d');
    expect(errorRow.occurrences).toBe(3);
    expect(errorRow.lastTraceId).toBe('trace-seed-1234567890123456');
    expect(built.errorsText).not.toContain('supersecret');
    expect(built.errorsText).not.toContain('sk-12345678');
    // Events: legacy line projected without msg/ctx; audit projection maps executed->other, actor->other, team->other.
    const events = built.eventsText.trim().split('\n').map((line) => JSON.parse(line));
    const legacy = events.find((e) => e.kind === 'log');
    expect(legacy).toMatchObject({ event: 'legacy.unclassified', component: 'unknown', sessionId: 'sess-1', profileId: 'general', errorCode: 'MAIN_ERROR', durationMs: 12, count: 2 });
    expect(legacy.msg).toBeUndefined();
    expect(legacy.ctx).toBeUndefined();
    const audit = events.find((e) => e.kind === 'audit');
    expect(audit).toMatchObject({
      kind: 'audit', event: 'tool.read', component: 'audit', sessionId: 'sess-1', taskId: 'task-1', actionId: 'action-1',
      attrs: { decision: 'other', risk: 'write', scopeKind: 'other', actorRole: 'other', ruleId: 'rule-1', capability: 'connector.invoke', payloadHash: 'a'.repeat(64), eventCount: 3, firstTs: 1500 },
    });
    expect(JSON.stringify(events)).not.toContain('alice');
    expect(JSON.stringify(events)).not.toContain('secret.docx');
    expect(JSON.stringify(events)).not.toContain('msg');
    expect(built.sourcesDegraded).toEqual(expect.arrayContaining([
      { source: 'logs', code: 'LOG_LINE_MALFORMED', count: 2 },
    ]));
    // manifest.files hashes + manifestSha256 + zip verify
    expect(built.files.map((f) => f.path)).toEqual([
      'README.txt', 'summary.md', 'events.jsonl', 'errors.jsonl', 'diagnostics.json', 'environment.txt',
    ]);
    for (const meta of built.files) expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(built.manifestText.length).toBeLessThanOrEqual(256 * 1024);
    const zip = await JSZip.loadAsync(built.zip);
    expect(Object.keys(zip.files).sort()).toEqual([
      'README.txt', 'diagnostics.json', 'environment.txt', 'errors.jsonl', 'events.jsonl', 'manifest.json', 'summary.md',
    ]);
    const zipPath = join(tempDir(), 'bundle.zip');
    writeFileSync(zipPath, built.zip);
    const verified = await verifyBundle(zipPath);
    expect(verified.ok).toBe(true);
    expect(verified.manifest.bundleId).toBe('bundle-test-1');
  }, 20_000);

  it('projects sessions with privacy folding, registry redaction, and keepFileNames semantics; verify accepts', async () => {
    const secretSnap = registerTexts({ patterns: [], characters: new Set(), physicalNewline: false, marker: '[已删除]' }, ['REG_SECRET_W5_1']).snapshot;
    const sessionId = 'session-abc';
    const rawLines = [
      JSON.stringify({ type: 'session', id: sessionId }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-31T00:00:01.000Z', message: { role: 'user', content: '请审阅 C:\\Users\\alice\\Documents\\机密标书.docx 以及 机密标书.docx，api_key=supersecret REG_SECRET_W5_1 {"password":"json-real-secret"} https://example.com/?email=user@example.com' } }),
      JSON.stringify({ type: 'message', timestamp: 1000, message: { role: 'assistant', content: [{ type: 'text', text: '已审阅 机密标书.docx' }, { type: 'toolCall', id: 't1', name: 'write', arguments: { content: 'TOOL_SECRET_BODY' } }] } }),
      JSON.stringify({ type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: 'TOOL_RESULT_SECRET' }] } }),
      '{broken',
    ];
    const content = `${rawLines.join('\n')}\n`;
    const sessions = [{ sessionId, content }];
    const knownPaths = { dataDir: 'C:\\Users\\alice\\AppData\\Local\\SparkiiDesktop\\data', homeDir: 'C:\\Users\\alice', piAgentDir: 'C:\\Users\\alice\\AppData\\Local\\SparkiiDesktop\\data\\pi-agent' };

    const folded = await buildBundle(baseInput({
      request: { range: '24h', includeSessions: true, sessionIds: [sessionId], keepFileNames: false },
      sessions,
      knownPaths,
      registrySnapshots: [secretSnap],
      problems: { rows: [problemRow(1)], totalGroups: 1, totalOccurrences: 1 },
    }));
    expect(folded.sessionFiles).toHaveLength(1);
    const foldedText = folded.sessionFiles[0]!.text;
    expect(foldedText).not.toContain('alice');
    expect(foldedText).not.toContain('机密标书.docx');
    expect(foldedText).not.toContain('supersecret');
    expect(foldedText).not.toContain('json-real-secret');
    expect(foldedText).toContain('https://example.com/?email=user@example.com');
    expect(foldedText).not.toContain('REG_SECRET_W5_1');
    expect(foldedText).not.toContain('TOOL_SECRET_BODY');
    expect(foldedText).not.toContain('TOOL_RESULT_SECRET');
    expect(foldedText).toContain('<USER>');
    expect(foldedText).toContain('<FILE>');
    expect(foldedText).toContain('[已删除]');
    expect(folded.manifest.containsSensitive).toBe(true);
    expect(folded.manifest.scope).toMatchObject({ includeSessions: true, keepFileNames: false, sessionIds: [sessionId] });
    expect(folded.sourcesDegraded).toEqual(expect.arrayContaining([{ source: 'sessions', code: 'SESSION_CORRUPT', count: 1 }]));
    const zipPath = join(tempDir(), 'folded.zip');
    writeFileSync(zipPath, folded.zip);
    expect((await verifyBundle(zipPath)).ok).toBe(true);

    const kept = await buildBundle(baseInput({
      request: { range: '24h', includeSessions: true, sessionIds: [sessionId], keepFileNames: true },
      sessions,
      knownPaths,
      registrySnapshots: [secretSnap],
      problems: { rows: [problemRow(1)], totalGroups: 1, totalOccurrences: 1 },
    }));
    const keptText = kept.sessionFiles[0]!.text;
    expect(keptText).toContain('机密标书.docx');
    expect(keptText).not.toContain('alice');
    expect(keptText).not.toContain('REG_SECRET_W5_1');
    const keptZip = join(tempDir(), 'kept.zip');
    writeFileSync(keptZip, kept.zip);
    expect((await verifyBundle(keptZip)).ok).toBe(true);
  }, 20_000);

  it('caps errors/summary/manifest deterministically at worst-case limits and verify passes', async () => {
    const rows: ProblemsWindowResult['rows'] = [];
    for (let i = 1; i <= 500; i += 1) {
      rows.push(problemRow(i, {
        messageTemplate: `${'中'.repeat(64)}${i.toString(36)}`,
        lastSeen: 4000 - i, firstSeen: 100 + i, occurrences: 2,
        lastTraceId: `${i.toString().padStart(4, '0')}`,
      }));
    }
    const built = await buildBundle(baseInput({
      problems: { rows, totalGroups: 500, totalOccurrences: 1000 },
      window: { from: 0, to: 5000, range: '24h', clamped: false },
    }));
    expect(built.manifest.counts.problems).toBe(500);
    expect(built.manifest.problems.length).toBeLessThanOrEqual(500);
    expect(built.manifest.truncated.summaryProblemsOmitted).toBe(500 - Math.min(100, (built.summaryText.match(/^- E-/gm) ?? []).length));
    expect((built.summaryText.match(/^- E-/gm) ?? []).length).toBeLessThanOrEqual(100);
    expect(Buffer.byteLength(built.summaryText, 'utf8')).toBeLessThanOrEqual(256 * 1024);
    expect(Buffer.byteLength(built.manifestText, 'utf8')).toBeLessThanOrEqual(256 * 1024);
    expect(Buffer.byteLength(built.errorsText, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(built.manifest.truncated.manifestProblemsOmitted).toBe(500 - built.manifest.problems.length);
    const zipPath = join(tempDir(), 'worst.zip');
    writeFileSync(zipPath, built.zip);
    expect((await verifyBundle(zipPath)).ok).toBe(true);
  }, 20_000);

  it('handles >5000 problem groups totals/omitted and manifest/summary byte caps with 5 long traceIds', async () => {
    const rows: ProblemsWindowResult['rows'] = [];
    for (let i = 0; i < 5001; i += 1) {
      rows.push(problemRow(i, {
        lastSeen: 5000 - i, messageTemplate: `${i.toString(36)} ${'x'.repeat(32)}`, occurrences: 1,
        lastTraceId: `${String(i).padStart(8, '0')}`,
      }));
    }
    const built = await buildBundle(baseInput({
      problems: { rows, totalGroups: 5001, totalOccurrences: 5001 },
      window: { from: 0, to: 5000, range: '24h', clamped: false },
    }));
    expect(built.manifest.counts.problems).toBe(5001);
    expect(built.manifest.truncated.problemsOmitted).toBeGreaterThan(0);
    expect(built.manifest.truncated.problemsOmittedOccurrences).toBe(built.manifest.truncated.problemsOmitted);
    expect(built.manifest.truncated.errors).toBe(true);
    expect((built.errorsText.match(/\n/g) ?? []).length).toBeLessThanOrEqual(5000);
    expect(Buffer.byteLength(built.errorsText, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024);
    const zipPath = join(tempDir(), 'many.zip');
    writeFileSync(zipPath, built.zip);
    expect((await verifyBundle(zipPath)).ok).toBe(true);
  }, 30_000);

  it('rejects tampered sha, msg/ctx event, unknown entry and directory entries in verify', async () => {
    const built = await buildBundle(baseInput({ problems: { rows: [problemRow(1)], totalGroups: 1, totalOccurrences: 1 } }));
    const goodPath = join(tempDir(), 'good.zip');
    writeFileSync(goodPath, built.zip);
    expect((await verifyBundle(goodPath)).ok).toBe(true);

    // 1) tampered sha
    const zip1 = await JSZip.loadAsync(built.zip);
    const manifest = JSON.parse(await zip1.file('manifest.json')!.async('string'));
    manifest.files[0].sha256 = '0'.repeat(64);
    zip1.file('manifest.json', JSON.stringify(manifest));
    const p1 = join(tempDir(), 'tampered.zip');
    writeFileSync(p1, await zip1.generateAsync({ type: 'nodebuffer' }));
    await expect(verifyBundle(p1)).rejects.toThrow();

    // 2) events with msg/ctx
    const zip2 = await JSZip.loadAsync(built.zip);
    zip2.file('events.jsonl', `${JSON.stringify({ v: 1, ts: 1000, kind: 'log', level: 'info', component: 'unknown', event: 'legacy.unclassified', msg: 'secret' })}\n`);
    const manifest2 = JSON.parse(await zip2.file('manifest.json')!.async('string'));
    const ev = zip2.file('events.jsonl');
    const evBuf = await ev!.async('nodebuffer');
    const { createHash } = await import('node:crypto');
    manifest2.files.find((f: any) => f.path === 'events.jsonl').sha256 = createHash('sha256').update(evBuf).digest('hex');
    manifest2.files.find((f: any) => f.path === 'events.jsonl').bytes = evBuf.length;
    manifest2.counts.events = 1;
    zip2.file('manifest.json', JSON.stringify(manifest2));
    const p2 = join(tempDir(), 'msg-event.zip');
    writeFileSync(p2, await zip2.generateAsync({ type: 'nodebuffer' }));
    await expect(verifyBundle(p2)).rejects.toThrow();

    // 3) unknown entry
    const zip3 = await JSZip.loadAsync(built.zip);
    zip3.file('evil.txt', 'x');
    const p3 = join(tempDir(), 'unknown.zip');
    writeFileSync(p3, await zip3.generateAsync({ type: 'nodebuffer' }));
    await expect(verifyBundle(p3)).rejects.toThrow();

    // 4) directory entry
    const zip4 = new JSZip();
    zip4.file('sessions/', '');
    const p4 = join(tempDir(), 'dir.zip');
    writeFileSync(p4, await zip4.generateAsync({ type: 'nodebuffer' }));
    await expect(verifyBundle(p4)).rejects.toThrow();
  });

  it('B1: sessions keepFileNames=false folds quoted/book-title/JSON filenames; verify rejects leaked quoted filename bundle', async () => {
    const sid = 'quoted-session';
    const sessionId = sid;
    const raw = [
      JSON.stringify({ type: 'message', timestamp: '2026-12-31T00:00:01.000Z', message: { role: 'user', content: '请发送 "秘密标书.docx" 给我 《秘密标书.docx》 ' + JSON.stringify({ x: 'my report.docx' }) + ' "/tmp/secret/report.pdf"' } }),
    ].join('\n') + '\n';
    const built = await buildBundle(baseInput({
      request: { range: '24h', includeSessions: true, sessionIds: [sessionId], keepFileNames: false },
      sessions: [{ sessionId, content: raw }],
      knownPaths: { dataDir: 'C:\\data', homeDir: 'C:\\Users\\alice', piAgentDir: 'C:\\data\\pi-agent' },
      problems: { rows: [problemRow(1)], totalGroups: 1, totalOccurrences: 1 },
    }));
    const sessionText = built.sessionFiles[0]!.text;
    for (const secret of ['秘密标书.docx', 'my report.docx', 'report.pdf', '/tmp/secret']) {
      expect(sessionText, secret).not.toContain(secret);
    }
    expect(sessionText).toContain('<FILE>');
    const zipPath = join(tempDir(), 'quoted-folded.zip');
    writeFileSync(zipPath, built.zip);
    expect((await verifyBundle(zipPath)).ok).toBe(true);
    // Craft a bundle with a leaked quoted filename session row and verify must reject it.
    const leakedZip = await JSZip.loadAsync(built.zip);
    const leakedRow = JSON.stringify({ v: 1, ts: 1, role: 'user', sessionId, text: '请发送 "秘密标书.docx" 给我' }) + '\n';
    const leakedBuf = Buffer.from(leakedRow, 'utf8');
    leakedZip.file(`sessions/${sessionId}.jsonl`, leakedBuf);
    const { createHash } = await import('node:crypto');
    const manifest = JSON.parse(await leakedZip.file('manifest.json')!.async('string'));
    const meta = manifest.files.find((f: any) => f.path === `sessions/${sessionId}.jsonl`);
    meta.bytes = leakedBuf.length;
    meta.sha256 = createHash('sha256').update(leakedBuf).digest('hex');
    leakedZip.file('manifest.json', JSON.stringify(manifest));
    const leakedPath = join(tempDir(), 'quoted-leak.zip');
    writeFileSync(leakedPath, await leakedZip.generateAsync({ type: 'nodebuffer' }));
    await expect(verifyBundle(leakedPath)).rejects.toThrow();
  });

  it('B2/r2 accepts already-redacted assignment templates in JSONL and verify passes; raw secrets are scrubbed', async () => {
    const rows = [
      problemRow(1, { fingerprint: '1'.repeat(64), messageTemplate: '错误 "<QUOTED>" api_key=<REDACTED>' }),
      problemRow(2, { fingerprint: '2'.repeat(64), messageTemplate: '失败 password=[已删除]' }),
      problemRow(3, { fingerprint: '3'.repeat(64), messageTemplate: 'token=<REDACTED>' }),
      problemRow(4, { fingerprint: '4'.repeat(64), messageTemplate: 'api_key=supersecret-raw-token' }),
    ];
    const built = await buildBundle(baseInput({
      problems: { rows, totalGroups: rows.length, totalOccurrences: rows.length },
    }));
    expect(built.errorsText).toContain('api_key=[已删除]');
    expect(built.errorsText).toContain('password=[已删除]');
    expect(built.errorsText).not.toContain('supersecret-raw-token');
    const zipPath = join(tempDir(), 'redacted-templates.zip');
    writeFileSync(zipPath, built.zip);
    expect((await verifyBundle(zipPath)).ok).toBe(true);
  });

  it('fails closed with DIAG_PRIVACY_VERIFY_FAILED when manifest/snapshot text violates privacy rules', async () => {
    const bad = snapshot({ environment: { ...snapshot().environment, timezone: 'secret sk-spk-1234567890' } });
    await expect(buildBundle(baseInput({ snapshot: bad, problems: { rows: [problemRow(1)], totalGroups: 1, totalOccurrences: 1 } })))
      .rejects.toMatchObject({ code: 'DIAG_PRIVACY_VERIFY_FAILED' });
  });

  it('session file reader rejects symlink/outside and handles stable truncation/tail line semantics', () => {
    const root = tempDir();
    const sessions = join(root, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const file = join(sessions, 's1.jsonl');
    writeFileSync(file, [
      JSON.stringify({ type: 'message', ts: 1, message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'message', ts: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
    ].join('\n'), 'utf8'); // no trailing newline
    const read = readSessionFileForBundle(file, 's1', sessions);
    expect(read.missing).toBe(false);
    expect(read.changed).toBe(false);
    expect(read.lines.map((l) => l.text)).toEqual(['hi', 'ok']);
    const missing = readSessionFileForBundle(join(sessions, 'missing.jsonl'), 's1', sessions);
    expect(missing.missing).toBe(true);
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, JSON.stringify({ type: 'message', ts: 1, message: { role: 'user', content: 'x' } }));
    expect(readSessionFileForBundle(outside, 's1', sessions).missing).toBe(true);
    const proj = projectSessionContent('s1', `${JSON.stringify({ type: 'message', ts: 1, message: { role: 'user', content: 'x' } })}\n{"partial":`, { truncatedTail: true });
    expect(proj.lines).toHaveLength(1);
    expect(proj.truncated).toBe(true);
  });
});
