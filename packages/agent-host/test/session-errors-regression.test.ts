import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import {
  createAssistantFailureTracker,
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
  it('reports non-error policy diagnostics once (no error-center alert) across repeated getBranch/rewrite', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wrap-diag-'));
    const errors: unknown[] = [];
    const diagnostics: Array<{ code: string }> = [];
    const entry = {
      type: 'message', id: 'legacy-result',
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: 'LEGACY_BODY_SECRET' }] },
    };
    const file = join(dir, 'd.jsonl');
    await writeFile(file, '', 'utf8');
    const manager: any = {
      appendMessage() {}, persist: true, sessionFile: file, flushed: true,
      get fileEntries() { return [entry]; }, getBranch() { return [entry]; },
    };
    wrapSessionManagerPersistence(manager, {
      onError: (e) => errors.push(e),
      onDiagnostic: (d) => diagnostics.push(d),
    });
    for (let i = 0; i < 5; i += 1) manager.getBranch();
    manager._rewriteFile();
    manager._persist(entry);
    expect(errors).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.code).toBe('write-result-body-omitted');
  });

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

  it('reports only terminal model failures (auto-retry success / user abort emit nothing)', () => {
    const failureEvent = (message: string, stopReason = 'error') => ({
      type: 'message_end', message: { role: 'assistant', content: [], stopReason, ...(message ? { errorMessage: message } : {}) },
    });
    const successEvent = { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '正文' }], stopReason: 'stop' } };

    // 可恢复超时：Pi 自动重试成功 → 不 emit
    const recovered: unknown[] = [];
    const track1 = createAssistantFailureTracker((f) => recovered.push(f));
    track1(failureEvent('Request timed out.'));
    track1({ type: 'agent_end', willRetry: true });
    track1({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3 });
    track1(successEvent);
    track1({ type: 'auto_retry_end', success: true, attempt: 1 });
    track1({ type: 'agent_end', willRetry: false });
    track1({ type: 'agent_settled' });
    expect(recovered).toEqual([]);

    // 重试耗尽：只在终态 emit 一次
    const exhausted: unknown[] = [];
    const track2 = createAssistantFailureTracker((f) => exhausted.push(f));
    track2(failureEvent('Request timed out.'));
    track2({ type: 'agent_end', willRetry: true });
    track2({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3 });
    track2(failureEvent('Request timed out.'));
    track2({ type: 'agent_end', willRetry: false });
    track2({ type: 'auto_retry_end', success: false, attempt: 1, finalError: 'Request timed out.' });
    track2({ type: 'agent_settled' });
    expect(exhausted).toEqual([{ code: 'MODEL_REQUEST_FAILED', message: 'Request timed out.' }]);

    // 用户主动 abort：不 emit
    const aborted: unknown[] = [];
    const track3 = createAssistantFailureTracker((f) => aborted.push(f));
    track3(failureEvent('Operation aborted', 'aborted'));
    track3({ type: 'agent_end', willRetry: false });
    track3({ type: 'agent_settled' });
    expect(aborted).toEqual([]);

    // 重试等待期间用户中止：Retry cancelled 不 emit
    const cancelled: unknown[] = [];
    const track4 = createAssistantFailureTracker((f) => cancelled.push(f));
    track4(failureEvent('timeout'));
    track4({ type: 'agent_end', willRetry: true });
    track4({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3 });
    track4({ type: 'auto_retry_end', success: false, attempt: 1, finalError: 'Retry cancelled' });
    expect(cancelled).toEqual([]);

    // 空响应：agent_end 不是终态，agent_settled 才 emit 一次
    const empty: unknown[] = [];
    const track5 = createAssistantFailureTracker((f) => empty.push(f));
    track5({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } });
    track5({ type: 'agent_end', willRetry: false });
    expect(empty).toEqual([]);
    track5({ type: 'agent_settled', aborted: false });
    expect(empty).toHaveLength(1);
    expect(empty[0]).toMatchObject({ code: 'EMPTY_ASSISTANT_RESPONSE' });
  });

  it('does not emit on agent_end(willRetry:false) when Pi recovers via context-overflow compaction and later success', () => {
    const failureEvent = {
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'context_length_exceeded' },
    };
    const successEvent = { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '压缩后续写成功' }], stopReason: 'stop' } };

    // 溢出恢复成功：agent_end(willRetry:false) 后还有 compaction → continue → success，全程不 emit。
    const recovered: unknown[] = [];
    const track = createAssistantFailureTracker((f) => recovered.push(f));
    track(failureEvent);
    track({ type: 'agent_end', willRetry: false });
    expect(recovered).toEqual([]);
    track({ type: 'compaction_start', reason: 'overflow' });
    track({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true, result: { tokensBefore: 1000, estimatedTokensAfter: 200 } });
    expect(recovered).toEqual([]);
    track(successEvent);
    track({ type: 'agent_end', willRetry: false });
    track({ type: 'agent_settled', aborted: false });
    expect(recovered).toEqual([]);

    // 溢出恢复失败（压缩报错/不再重试）：等 agent_settled 才 emit 一次。
    const overflowFailed: unknown[] = [];
    const trackFailed = createAssistantFailureTracker((f) => overflowFailed.push(f));
    trackFailed(failureEvent);
    trackFailed({ type: 'agent_end', willRetry: false });
    trackFailed({ type: 'compaction_start', reason: 'overflow' });
    trackFailed({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, errorMessage: 'Context overflow recovery failed' });
    expect(overflowFailed).toEqual([]);
    trackFailed({ type: 'agent_settled', aborted: false });
    expect(overflowFailed).toHaveLength(1);
    expect(overflowFailed[0]).toMatchObject({ message: 'Context overflow recovery failed' });

    // 用户中止：agent_settled(aborted:true) 不 emit。
    const aborted: unknown[] = [];
    const trackAborted = createAssistantFailureTracker((f) => aborted.push(f));
    trackAborted(failureEvent);
    trackAborted({ type: 'agent_end', willRetry: false });
    trackAborted({ type: 'agent_settled', aborted: true });
    expect(aborted).toEqual([]);
  });

  it('normalizeHistory drops failed assistants even with partial text/toolCalls and their orphan toolResults (idempotent)', () => {
    const out = normalizeHistoryMessagesForProvider([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      { role: 'assistant', content: [{ type: 'text', text: '失败前写了一半 PARTIAL_FAILED_9A' }], stopReason: 'error', errorMessage: 'Request timed out.' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'failed_call_1', name: 'read', arguments: { path: 'a.txt' } }], stopReason: 'error', errorMessage: 'Request timed out.' },
      { role: 'toolResult', toolCallId: 'failed_call_1', toolName: 'read', content: [{ type: 'text', text: 'STALE_TOOL_OUTPUT_7B' }] },
      { role: 'assistant', content: [{ type: 'text', text: '成功回复' }], stopReason: 'stop' },
    ]) as any[];
    const json = JSON.stringify(out);
    expect(json).not.toContain('PARTIAL_FAILED_9A');
    expect(json).not.toContain('STALE_TOOL_OUTPUT_7B');
    expect(json).not.toContain('failed_call_1');
    expect(json).toContain('成功回复');
    expect(JSON.stringify(normalizeHistoryMessagesForProvider(out))).toBe(json);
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

  it('normalizeHistory outputs existing toolResults before synthesizing missing ones (order stable)', () => {
    const out = normalizeHistoryMessagesForProvider([
      { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a' } },
        { type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'b' } },
      ] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'EXISTING_C1' }] },
    ]) as any[];
    const results = out.filter((m) => m.role === 'toolResult');
    expect(results.map((m) => m.toolCallId)).toEqual(['c1', 'c2']);
    expect(results[0].content[0].text).toBe('EXISTING_C1');
    expect(results[1].isError).toBe(true);
  });

  it('idle release/resume continues successfully with schema-valid history and renders model reply', async () => {
    dir = await mkdtemp(join(tmpdir(), 'resume-ok-'));
    await writeFile(join(dir, 'auth.json'), '{"anthropic":{"type":"apiKey","apiKey":"test-only"}}', 'utf8');
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile()!;
    wrapSessionManagerPersistence(manager, { now: () => 1_800_000_000_000 });
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: '写第一章' }], timestamp: 1_800_000_000_000 } as never);
    manager.appendMessage({
      role: 'assistant', timestamp: 1_800_000_000_000,
      content: [{ type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'C:/ws/ch1.txt', content: 'CHAPTER_BODY_SECRET' } }],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'w1', toolName: 'write', timestamp: 1_800_000_000_000, isError: true,
      content: [{ type: 'text', text: 'Could not find the exact text in C:/ws/ch1.txt' }],
      details: { diff: '+DETAIL_SECRET', patch: 'PATCH_SECRET', firstChangedLine: 4 },
    } as never);
    const disk = await readFile(file, 'utf8');
    expect(disk).not.toContain('CHAPTER_BODY_SECRET');
    expect(disk).not.toContain('DETAIL_SECRET');
    expect(disk).not.toContain('PATCH_SECRET');
    expect(disk).toContain('Could not find the exact text');

    const captured: any[] = [];
    let calls = 0;
    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(((model: any, context: any) => {
      calls += 1;
      captured.push(context.messages);
      const message = {
        role: 'assistant', content: [{ type: 'text', text: '续写成功正文' }],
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
      const emitted: any[] = [];
      host.current().subscribe((ev: any) => emitted.push(ev));
      await host.current().prompt('继续', { originToken: 'origin', promptId: 'resume-1' });
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(1), { timeout: 3000 });
      await vi.waitFor(() => expect(emitted.some((e) => e.type === 'message_end' && e.message?.role === 'assistant' && String(e.message.content?.[0]?.text ?? '').includes('续写成功正文'))).toBe(true), { timeout: 3000 });
      const contextText = JSON.stringify(captured[0]);
      expect(contextText).not.toContain('serialize-error');
      expect(contextText).not.toContain('DETAIL_SECRET');
      const writes = captured[0].flatMap((m: any) => m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'toolCall' && b.name === 'write') : []);
      expect(writes.length).toBeGreaterThanOrEqual(1);
      expect(typeof writes[0].arguments.content).toBe('string');
      const resultIds = captured[0].filter((m: any) => m.role === 'toolResult').map((m: any) => m.toolCallId);
      expect(resultIds).toContain('w1');
    } finally {
      host.current().dispose();
    }
  }, 20_000);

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
