// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KnowledgeScrubber, scrubSessionFileBestEffort } from '../electron/main/knowledge-scrub.js';
import { ErrorStore, recordError } from '../electron/main/error-store.js';
import { normalizeHistoryMessagesForProvider } from '@sparkii/agent-host';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('session content scrub × real ErrorStore cross-start', () => {
  it('two starts on old damaged JSONL: zero new error rows/alerts, file neutralized once and untouched on second start', async () => {
    const base = await mkdtemp(join(tmpdir(), 'scrub-cross-'));
    dirs.push(base);
    const sessions = join(base, 'sessions');
    await mkdir(sessions, { recursive: true });
    const now = Date.now();
    const ts = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const marker = JSON.stringify({ redacted: 'serialize-error', note: '内容序列化失败，已省略原始正文' });
    const file = join(sessions, 'old.jsonl');
    await writeFile(file, [
      { type: 'message', id: 'w', timestamp: ts, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'BODY_SECRET' } }] } },
      { type: 'message', id: 'r1', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: marker }], details: { diff: '+DETAIL_DIFF_SECRET', patch: 'DETAIL_PATCH_SECRET', firstChangedLine: 7 } } },
      { type: 'message', id: 'r2', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'edit', isError: true, content: [{ type: 'text', text: 'Could not find the exact text in C:/ws/a.txt' }] } },
      { type: 'message', id: 'm-bad', timestamp: ts, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'write', arguments: { path: 'a.txt', content: { leak: 'BAD_ARGS' } } }] } },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const errors = new ErrorStore(join(base, 'errors.db'));
    try {
    const logs: unknown[] = [];
    let registered = 0;
    const makeScrubber = () => new KnowledgeScrubber({
      dirs: [sessions],
      now: () => now,
      log: (...args) => { logs.push(args); },
      registerError: (rec) => {
        registered += 1;
        recordError(errors, { ...rec, source: rec.source, message: rec.message });
      },
    });

    const first = await makeScrubber().sweep();
    expect(first.failed).toEqual([]);
    expect(first.scrubbed).toBe(1);
    expect(registered).toBe(0);
    expect(errors.listPage().totalGroups).toBe(0);
    // 首次中性化保留一条聚合 info 诊断日志（不进 errors.db/通知中心）。
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual(expect.arrayContaining(['info', 'session content redaction applied']));
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).not.toContain('serialize-error');
    expect(cleaned).not.toContain('内容序列化失败');
    expect(cleaned).not.toContain('BODY_SECRET');
    expect(cleaned).not.toContain('BAD_ARGS');
    expect(cleaned).not.toContain('DETAIL_DIFF_SECRET');
    expect(cleaned).not.toContain('DETAIL_PATCH_SECRET');
    expect(cleaned).toContain('"firstChangedLine":7');

    const before = { content: cleaned, mtimeMs: (await stat(file)).mtimeMs };
    logs.length = 0;
    const second = await makeScrubber().sweep();
    expect(second.scrubbed).toBe(0);
    expect(second.failed).toEqual([]);
    expect(registered).toBe(0);
    expect(errors.listPage().totalGroups).toBe(0);
    expect(logs).toHaveLength(0); // 第二轮零新增日志
    expect(await readFile(file, 'utf8')).toBe(before.content);
    expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
    } finally {
      errors.close();
    }
  });

  it('repeated locked-file open/sweep upserts same fingerprint into one row (occurrences grows, no random new rows)', async () => {
    const base = await mkdtemp(join(tmpdir(), 'scrub-locked-'));
    dirs.push(base);
    const errors = new ErrorStore(join(base, 'errors.db'));
    const record = (rec: { message: string; source: string }) =>
      recordError(errors, { message: rec.message, source: rec.source });
    for (let i = 0; i < 3; i += 1) {
      await scrubSessionFileBestEffort(`C:/sessions/locked-${i}.jsonl`, {
        scrubFile: async () => ({ ok: false, changed: false, error: 'file locked by another process' }),
        registerError: record,
      });
    }
    const page = errors.listPage();
    expect(page.totalGroups).toBe(1);
    expect(page.items[0]!.occurrences).toBe(3);
    expect(page.unreadGroups).toBe(1);
    errors.close();
  });

  it('normalizeHistory repairs old redacted write/edit args and removes serialize-error markers', () => {
    const out = normalizeHistoryMessagesForProvider([
      { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', redacted: true } },
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', redacted: true, edits: [{ range: { startLine: 1, endLine: 1 }, oldTextSha256: 'a'.repeat(64), newTextSha256: 'b'.repeat(64) }] } },
      ] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: '{"redacted":"serialize-error","note":"内容序列化失败，已省略原始正文"}' }] },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'edit', content: [{ type: 'text', text: '{"redacted":"serialize-error","note":"内容序列化失败，已省略原始正文"}' }] },
    ]);
    const text = JSON.stringify(out);
    expect(text).not.toContain('serialize-error');
    expect(text).not.toContain('内容序列化失败');
    const calls = (out as any[])[0].content;
    expect(typeof calls[0].arguments.content).toBe('string');
    expect(typeof calls[1].arguments.edits[0].oldText).toBe('string');
    expect(typeof calls[1].arguments.edits[0].newText).toBe('string');
    const results = (out as any[]).filter((m) => m.role === 'toolResult');
    expect(results.map((m) => m.toolCallId).sort()).toEqual(['c1', 'c2']);
  });
});
