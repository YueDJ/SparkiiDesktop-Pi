import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import {
  detectAssistantFailureEvent,
  createPiSdkSessionHost,
  normalizeHistoryMessagesForProvider,
  wrapSessionManagerPersistence,
  type PiRuntimeEnvelope,
} from '../src/index.js';

let dir = '';
afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

describe('session errors systemic regression', () => {
  it('reports the same broken entry once across repeated getBranch/rewrite/persist (dedupe)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wrap-dedupe-'));
    const errors: Array<{ code: string; message: string }> = [];
    const bad = {
      type: 'message',
      id: 'bad-entry',
      get message(): never { throw new Error('serialize boom'); },
    };
    const file = join(dir, 's.jsonl');
    await writeFile(file, '', 'utf8');
    const manager: any = {
      appendMessage() {},
      persist: true,
      sessionFile: file,
      flushed: true,
      get fileEntries() { return [bad]; },
      getBranch() { return [bad]; },
    };
    wrapSessionManagerPersistence(manager, { onError: (e) => errors.push(e) });
    for (let i = 0; i < 5; i += 1) manager.getBranch();
    manager._rewriteFile();
    manager._rewriteFile();
    manager._persist(bad);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'serialize-error', message: 'serialize boom' });
  });

  it('detects Pi model/stream failures and empty assistant responses', () => {
    expect(detectAssistantFailureEvent({
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' },
    })).toEqual({ code: 'MODEL_REQUEST_FAILED', message: 'Request timed out.' });
    expect(detectAssistantFailureEvent({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', errorMessage: '400 Bad Request' },
    })).toEqual({ code: 'MODEL_REQUEST_FAILED', message: '400 Bad Request' });
    expect(detectAssistantFailureEvent({
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'aborted' },
    })).toMatchObject({ code: 'STREAM_ABORTED' });
    expect(detectAssistantFailureEvent({
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'stop' },
    })).toMatchObject({ code: 'EMPTY_ASSISTANT_RESPONSE' });
    expect(detectAssistantFailureEvent({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }], stopReason: 'toolUse' },
    })).toBeNull();
  });

  it('normalizes history: no serialize-error, schema-valid write/edit placeholders, paired toolResults, empty failure dropped, idempotent', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 1, lineCount: 1, redacted: true } },
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', redacted: true, edits: [{ range: { startLine: 1, endLine: 1 }, oldTextSha256: 'b'.repeat(64), newTextSha256: 'c'.repeat(64) }] } },
        { type: 'toolCall', id: 'c3', name: 'write', arguments: 'not-an-object' },
      ] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: '{"redacted":"serialize-error","note":"内容序列化失败，已省略原始正文"}' }] },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'edit', content: [{ type: 'text', text: '{"redacted":"serialize-error","note":"内容序列化失败，已省略原始正文"}' }], isError: true },
      { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' },
    ];
    const out = normalizeHistoryMessagesForProvider(messages) as any[];
    const text = JSON.stringify(out);
    expect(text).not.toContain('serialize-error');
    expect(text).not.toContain('内容序列化失败');
    const calls = out.flatMap((m: any) => m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'toolCall') : []);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      if (call.name === 'write') {
        expect(typeof call.arguments.path).toBe('string');
        expect(typeof call.arguments.content).toBe('string');
        expect(call.arguments.content.length).toBeGreaterThan(0);
      }
      if (call.name === 'edit') {
        expect(Array.isArray(call.arguments.edits)).toBe(true);
        expect(typeof call.arguments.edits[0].oldText).toBe('string');
        expect(typeof call.arguments.edits[0].newText).toBe('string');
      }
    }
    const results = out.filter((m: any) => m.role === 'toolResult');
    expect(results.map((m: any) => m.toolCallId).sort()).toEqual(['c1', 'c2', 'c3']);
    // 失败的空气泡不进入 provider 历史
    expect(out.filter((m: any) => m.role === 'assistant' && Array.isArray(m.content) && m.content.length === 0)).toHaveLength(0);
    const once = JSON.stringify(out);
    expect(JSON.stringify(normalizeHistoryMessagesForProvider(out))).toBe(once);
  });

  it('real Pi 1.11 success acks persist unchanged and produce zero policy errors', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-ack-'));
    const manager = SessionManager.create(dir, dir);
    const errors: unknown[] = [];
    wrapSessionManagerPersistence(manager, { onError: (e) => errors.push(e) });
    manager.appendMessage({
      role: 'assistant', timestamp: Date.now(),
      content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'C:/ws/a.txt', content: 'x' } }],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'c1', toolName: 'write', timestamp: Date.now(),
      content: [{ type: 'text', text: 'Successfully wrote to C:/ws/a.txt' }],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'c2', toolName: 'edit', timestamp: Date.now(),
      content: [{ type: 'text', text: 'Successfully replaced 2 block(s) in C:/ws/a.txt.' }],
    } as never);
    const raw = await readFile(manager.getSessionFile()!, 'utf8');
    expect(raw).toContain('Successfully wrote to C:/ws/a.txt');
    expect(raw).toContain('Successfully replaced 2 block(s) in C:/ws/a.txt.');
    expect(raw).not.toContain('serialize-error');
    expect(errors).toEqual([]);
  });

  it('old damaged JSONL reopens through real provider context: legal schema, paired results, no serialize-error, reply works', async () => {
    dir = await mkdtemp(join(tmpdir(), 'reopen-bad-'));
    await writeFile(join(dir, 'auth.json'), '{"anthropic":{"type":"apiKey","apiKey":"test-only"}}', 'utf8');
    const now = Date.now();
    const ts = new Date(now).toISOString();
    const file = join(dir, 'bad.jsonl');
    const marker = JSON.stringify({ redacted: 'serialize-error', note: '内容序列化失败，已省略原始正文' });
    const lines = [
      { type: 'session', version: 3, id: 'bad', timestamp: ts, cwd: dir },
      { type: 'message', id: 'm0', parentId: null, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text: '继续写' }] } },
      { type: 'message', id: 'm1', parentId: 'm0', timestamp: ts, message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 3, lineCount: 1, redacted: true } },
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', sha256After: 'b'.repeat(64), redacted: true, edits: [{ range: { startLine: 1, endLine: 1 }, oldTextSha256: 'b'.repeat(64), newTextSha256: 'c'.repeat(64) }] } },
      ] } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: marker }] } },
      { type: 'message', id: 'm3', parentId: 'm2', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'edit', content: [{ type: 'text', text: marker }], isError: true } },
      { type: 'message', id: 'm4', parentId: 'm3', timestamp: ts, message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
    ];
    await writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    const captured: any[] = [];
    let calls = 0;
    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(((model: any, context: any) => {
      calls += 1;
      captured.push(context.messages);
      const message = {
        role: 'assistant', content: [{ type: 'text', text: '这是正文输出' }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        stopReason: 'stop', timestamp: Date.now(),
      };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop' }; }, result: async () => message };
    }) as any);
    const transport = { postMessage: (_e: PiRuntimeEnvelope) => {}, onMessage: () => () => {} };
    const host = await createPiSdkSessionHost({ transport, cwd: dir, agentDir: dir });
    try {
      await host.current().setApiKey('anthropic', 'test-only');
      await host.configureSaddle({ tools: [], cwd: dir, workspaceRoot: dir, systemPrompt: 'test', model: { provider: 'anthropic', modelId: 'claude-haiku-4-5' } });
      await host.switchSession(file);
      await host.current().prompt('继续', { originToken: 'origin', promptId: 'p1' });
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(1), { timeout: 3000 });
      const contextText = JSON.stringify(captured[0]);
      expect(contextText).not.toContain('serialize-error');
      const callsList = captured[0].flatMap((m: any) => m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'toolCall') : []);
      expect(callsList.length).toBeGreaterThanOrEqual(2);
      for (const call of callsList) {
        if (call.name === 'write') expect(typeof call.arguments.content).toBe('string');
        if (call.name === 'edit') {
          expect(Array.isArray(call.arguments.edits)).toBe(true);
          expect(typeof call.arguments.edits[0].oldText).toBe('string');
          expect(typeof call.arguments.edits[0].newText).toBe('string');
        }
      }
      const resultIds = captured[0].filter((m: any) => m.role === 'toolResult').map((m: any) => m.toolCallId).sort();
      expect(resultIds).toEqual(callsList.map((c: any) => c.id).sort());
      expect(contextText).not.toContain('Request timed out.');
    } finally {
      host.current().dispose();
    }
  }, 20_000);
});
