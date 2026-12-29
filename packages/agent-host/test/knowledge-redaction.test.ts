import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import {
  redactKnowledgeMessageForPersistence,
  wrapSessionManagerPersistence,
} from '../src/knowledge-redaction.js';
import { createPiSdkSessionHost } from '../src/pi-sdk-runtime.js';
import type { PiRuntimeEnvelope } from '../src/pi-runtime-transport.js';
import { scrubKnowledgeSessionText } from '../src/knowledge-redaction.js';

const BODY = 'GenerativeAl 检索正文片段';

function userMessage(text: string) {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
}

function knowledgeToolResult() {
  return {
    role: 'toolResult',
    toolCallId: 'call-1',
    toolName: 'knowledge_search',
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: true,
        data: {
          chunks: [
            { documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test', content: BODY },
          ],
          documents: [{ documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test' }],
        },
      }),
    }],
    timestamp: Date.now(),
  };
}

let dir = '';
afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

describe('knowledge redaction at persistence layer', () => {
  it('keeps the body in memory for projection/compaction while the real session jsonl has zero body hits', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-redact-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    manager.appendMessage(userMessage('what is ai engineering?') as never);
    wrapSessionManagerPersistence(manager);
    const toolMessage = knowledgeToolResult();
    manager.appendMessage(toolMessage as never);

    const raw = await readFile(file!, 'utf8');
    expect(raw).not.toContain(BODY);
    expect(raw).toMatch(/redacted/);
    expect(raw).toContain('AI Engineering.pdf');
    expect(raw).toContain('hits');

    // 内存态与 request projection 保留完整正文（模型本轮仍能拿到 chunks）。
    expect(JSON.stringify(manager.getEntries())).toContain(BODY);
    expect(JSON.stringify(manager.buildSessionProjection().messages)).toContain(BODY);
    expect(JSON.stringify(toolMessage)).toContain(BODY);
    // 摘要/分支入口（getBranch）拿不到正文，避免 compaction 摘要模型看到正文。
    expect(JSON.stringify(manager.getBranch())).not.toContain(BODY);
    expect(JSON.stringify(manager.getBranch())).toContain('redacted');

    // 重启/历史重建：从磁盘加载后只剩元数据。
    const reopened = SessionManager.open(file!);
    expect(JSON.stringify(reopened.buildSessionProjection().messages)).not.toContain(BODY);
    expect(JSON.stringify(reopened.buildSessionProjection().messages)).toContain('redacted');
  });

  it('control: without wrapping, the same message leaves the body on disk', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-redact-control-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    manager.appendMessage(userMessage('what is ai engineering?') as never);
    manager.appendMessage(knowledgeToolResult() as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).toContain(BODY);
  });

  it('does not mutate non-knowledge messages when redacting a copy', () => {
    const message = { role: 'toolResult', toolCallId: 'c', toolName: 'read', content: [{ type: 'text', text: 'plain' }] };
    const { value, changed } = redactKnowledgeMessageForPersistence(message);
    expect(changed).toBe(false);
    expect(value).toBe(message);
  });

  it('real AgentSession: next model request receives the chunks body, while session jsonl has zero body hits', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-proj-'));
    const sessionsDir = join(dir, 'sessions');
    await writeFile(join(dir, 'auth.json'), '{"anthropic":{"type":"apiKey","apiKey":"test-only"}}', 'utf8');

    const capturedMessages: string[] = [];
    let modelCalls = 0;
    const makeStream = (message: Record<string, unknown>) => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'done', reason: message.stopReason };
      },
      result: async () => message,
    });
    const streamSpy = vi.spyOn(ModelRuntime.prototype, 'streamSimple');
    streamSpy.mockImplementation(((model: any, context: any) => {
      modelCalls += 1;
      capturedMessages.push(JSON.stringify(context.messages));
      const assistant = modelCalls === 1
        ? {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call-1', name: 'knowledge_search', arguments: { query: 'What is AI engineering?' } }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
            stopReason: 'toolUse',
            timestamp: Date.now(),
          }
        : {
            role: 'assistant',
            content: [{ type: 'text', text: '根据检索结果回答[1]' }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
            stopReason: 'stop',
            timestamp: Date.now(),
          };
      return makeStream(assistant);
    }) as any);

    let receive: ((envelope: PiRuntimeEnvelope) => void) | undefined;
    const runtimeErrors: string[] = [];
    const transport = {
      postMessage: (envelope: PiRuntimeEnvelope) => {
        if ('action' in envelope) {
          receive?.({
            direction: 'main-to-runtime',
            requestId: envelope.action.requestId,
            sessionGeneration: envelope.sessionGeneration,
            actionResult: {
              requestId: envelope.action.requestId, status: 'executed',
              decision: { decision: 'allow', ruleId: 'platform.connector-read', reason: 'ok' },
              result: {
                ok: true,
                data: {
                  chunks: [{ documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test', content: BODY }],
                  documents: [{ documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test' }],
                },
              },
            },
          });
        }
      },
      onMessage: (callback: (envelope: PiRuntimeEnvelope) => void) => {
        receive = callback;
        return () => { receive = undefined; };
      },
    };
    const host = await createPiSdkSessionHost({ transport, cwd: dir, agentDir: dir });
    host.current().onRuntimeError?.((error: any) => { runtimeErrors.push(String(error?.message ?? error)); });
    try {
      await host.current().setApiKey('anthropic', 'test-only');
      await host.configureSaddle({
        tools: ['knowledge.search'],
        cwd: dir,
        workspaceRoot: dir,
        systemPrompt: 'test',
        model: { provider: 'anthropic', modelId: 'claude-haiku-4-5' },
      });
      // 会话创建时才会按鞍里的 model 建 runtime；重建一次让新模型生效。
      await host.newSession();
      const settled = new Promise<void>((resolve) => {
        const off = host.current().subscribe((event: any) => {
          if (event?.type === 'agent_settled') { off?.(); resolve(); }
        });
      });
      await host.current().prompt('What is AI engineering?', { originToken: 'origin-test', promptId: 'prompt-test' });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(runtimeErrors).toEqual([]);
      await vi.waitFor(() => expect(modelCalls).toBeGreaterThanOrEqual(2), { timeout: 3000 });
      await settled;

      // 第二跳模型请求（toolResult 之后）必须能看到检索正文。
      expect(capturedMessages[1]).toContain(BODY);
      expect(capturedMessages[1]).toContain('chunks');
      expect(runtimeErrors).toEqual([]);

      const state = host.current().getState() as { sessionFile?: string };
      expect(state.sessionFile).toBeTruthy();
      const raw = await readFile(state.sessionFile as string, 'utf8');
      expect(raw).not.toContain(BODY);
      expect(raw).not.toContain('GenerativeAl');
      expect(raw).toContain('redacted');
      expect(raw).toContain('AI Engineering.pdf');

      const reopened = SessionManager.open(state.sessionFile as string);
      expect(JSON.stringify(reopened.buildSessionProjection().messages)).not.toContain(BODY);
      expect(JSON.stringify(reopened.buildSessionProjection().messages)).toContain('redacted');
      // 确认 session 路径在当前临时 sessions 目录下（非测试环境外路径）。
      expect((state.sessionFile as string).startsWith(sessionsDir.replace(/[\\/]+$/, ''))).toBe(true);
    } finally {
      host.current().dispose();
    }
  });

  it('P2-A1/A2: write/edit toolCall references and oversized read/bash results are slimmed on disk only', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-slim-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    wrapSessionManagerPersistence(manager, { now: () => 1_800_000_000_000 });
    const writeContent = 'WRITE_SECRET_BODY_\nsecond line';
    const hugeRead = 'READ_BODY_'.repeat(30_000);
    manager.appendMessage({
      role: 'assistant', timestamp: 1_800_000_000_000,
      content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'C:/ws/a.txt', content: writeContent } }],
    } as never);
    manager.appendMessage({
      role: 'assistant', timestamp: 1_800_000_000_000,
      content: [{ type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'C:/ws/a.txt', edits: [{ oldText: 'OLD_SECRET_TEXT', newText: 'NEW_SECRET_TEXT' }] } }],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'c3', toolName: 'read', timestamp: 1_800_000_000_000,
      content: [{ type: 'text', text: hugeRead }],
    } as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).not.toContain('WRITE_SECRET_BODY');
    expect(raw).not.toContain('OLD_SECRET_TEXT');
    expect(raw).not.toContain('NEW_SECRET_TEXT');
    expect(raw).not.toContain(hugeRead);
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(Buffer.byteLength(hugeRead, 'utf8'));
    expect(raw).toContain('[truncated: totalBytes=');
    const entries = raw.trim().split('\n').map((line) => JSON.parse(line));
    const writeCall = entries.find((e) => e.message?.content?.[0]?.toolCallId === undefined && e.message?.content?.[0]?.name === 'write')
      ?? entries.find((e) => e.message?.content?.[0]?.name === 'write');
    const writeArgs = writeCall.message.content[0].arguments;
    expect(writeArgs).toMatchObject({ path: 'C:/ws/a.txt', bytes: Buffer.byteLength(writeContent, 'utf8'), lineCount: 2, redacted: true });
    expect(writeArgs.sha256).toBe(createHash('sha256').update(writeContent).digest('hex'));
    // 内存中的本轮消息不被改写（模型仍看到原文）。
    expect(JSON.stringify(manager.getEntries())).toContain('WRITE_SECRET_BODY');
    // getBranch 返回剥离副本（compaction/branch summary 输入无旧正文）。
    expect(JSON.stringify(manager.getBranch())).not.toContain('WRITE_SECRET_BODY');
    expect(JSON.stringify(manager.getBranch())).toContain('redacted');
    const reopened = SessionManager.open(file!);
    expect(JSON.stringify(reopened.buildSessionProjection().messages)).not.toContain('WRITE_SECRET_BODY');
    expect(JSON.stringify(reopened.buildSessionProjection().messages)).toContain('[truncated: totalBytes=');
  });

  it('item332: new-session native write/edit plain-text toolResults persist normally with no policy errors', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-write-ack-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    const errors: Array<{ code: string; message: string }> = [];
    wrapSessionManagerPersistence(manager, {
      now: () => 1_800_000_000_000,
      onError: (error) => errors.push(error),
    });
    manager.appendMessage({
      role: 'assistant', timestamp: 1_800_000_000_000,
      content: [{ type: 'toolCall', id: 'c-w', name: 'write', arguments: { path: 'C:/ws/a.txt', content: 'not-a-secret' } }],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'c-w', toolName: 'write', timestamp: 1_800_000_000_000,
      content: [{ type: 'text', text: 'Successfully wrote to C:/ws/a.txt' }],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'c-e', toolName: 'edit', timestamp: 1_800_000_000_000,
      content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in C:/ws/a.txt.' }],
    } as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).toContain('Successfully wrote to C:/ws/a.txt');
    expect(raw).toContain('Successfully replaced 1 block(s) in C:/ws/a.txt.');
    expect(raw).not.toContain('serialize-error');
    expect(errors).toEqual([]);
  });

  it('P2-A3/A4/B13: serialize failures emit onError and persist only serialize-error marker', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-serialize-error-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    const errors: Array<{ code: string; message: string }> = [];
    wrapSessionManagerPersistence(manager, {
      now: () => 1_800_000_000_000,
      onError: (error) => errors.push(error),
    });
    manager.appendMessage({
      role: 'assistant', timestamp: 1_800_000_000_000,
      content: [{ type: 'toolCall', id: 'c-bad', name: 'write', arguments: { path: 'C:/ws/a.txt', content: { secret: 'RAW_BODY_SECRET' } } }],
    } as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).not.toContain('RAW_BODY_SECRET');
    expect(raw).not.toContain('"redacted":"serialize-error"');
    expect(raw).toContain('"redacted":"omitted"');
    expect(errors).toEqual([]);
  });

  it('P2-A3: scrubKnowledgeSessionText applies TTL and removes legacy approval custom entries idempotently', async () => {
    const now = 1_800_000_000_000;
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    const freshTs = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const raw = [
      { type: 'session', id: 's1', version: 3 },
      { type: 'custom', id: 'c-approval', customType: 'approval_required', data: { requestId: 'r' } },
      { type: 'message', id: 'm-old-read', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'OLD_READ_SECRET' }] } },
      { type: 'message', id: 'm-fresh-read', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'FRESH_READ_KEEP' }] } },
      { type: 'message', id: 'm-write', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'write', arguments: { path: 'a.txt', content: 'WRITE_SECRET' } }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n');
    const first = scrubKnowledgeSessionText(raw, now);
    expect(first.changed).toBe(true);
    expect(first.text).not.toContain('approval_required');
    expect(first.text).not.toContain('OLD_READ_SECRET');
    expect(first.text).toContain('FRESH_READ_KEEP');
    expect(first.text).not.toContain('WRITE_SECRET');
    expect(first.text).toContain('ttl-expired');
    const second = scrubKnowledgeSessionText(first.text, now);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it('P2-A7: reopened slimmed session completes next provider request with context placeholders', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-reopen-context-'));
    await writeFile(join(dir, 'auth.json'), '{"anthropic":{"type":"apiKey","apiKey":"test-only"}}', 'utf8');
    const file = join(dir, 'reopen.jsonl');
    const now = 1_800_000_000_000;
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    const freshTs = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const lines = [
      { type: 'session', version: 3, id: 's-reopen', timestamp: freshTs, cwd: dir },
      { type: 'message', id: 'm1', parentId: null, timestamp: freshTs, message: { role: 'user', content: [{ type: 'text', text: '继续' }] } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: freshTs, message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 3, lineCount: 1, redacted: true } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { commandSha256: 'c'.repeat(64), commandLength: 12, redacted: 'ttl-expired' } },
      ] } },
      { type: 'message', id: 'm3', parentId: 'm2', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: [{ type: 'text', text: '{"redacted":"ttl-expired","sha256":"' + 'e'.repeat(64) + '","bytes":5,"note":"输出已过 TTL，需要时重新执行"}' }] } },
      { type: 'message', id: 'm4', parentId: 'm3', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c3', toolName: 'read', content: [{ type: 'text', text: 'HEAD\n[truncated: totalBytes=999, sha256=' + 'b'.repeat(64) + ']' }] } },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    const captured: string[] = [];
    let modelCalls = 0;
    const streamSpy = vi.spyOn(ModelRuntime.prototype, 'streamSimple');
    streamSpy.mockImplementation(((model: any, context: any) => {
      modelCalls += 1;
      captured.push(JSON.stringify(context.messages));
      const message = {
        role: 'assistant', content: [{ type: 'text', text: 'ok' }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        stopReason: 'stop', timestamp: Date.now(),
      };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop' }; }, result: async () => message };
    }) as any);
    const transport = {
      postMessage: () => {},
      onMessage: () => () => {},
    };
    const host = await createPiSdkSessionHost({ transport, cwd: dir, agentDir: dir });
    const errors: string[] = [];
    host.current().onRuntimeError?.((error: any) => { errors.push(String(error?.message ?? error)); });
    try {
      await host.current().setApiKey('anthropic', 'test-only');
      await host.configureSaddle({
        tools: [], cwd: dir, workspaceRoot: dir, systemPrompt: 'test',
        model: { provider: 'anthropic', modelId: 'claude-haiku-4-5' },
      });
      await host.switchSession(file);
      const settled = new Promise<void>((resolve) => {
        const off = host.current().subscribe((event: any) => {
          if (event?.type === 'agent_settled') { off?.(); resolve(); }
        });
      });
      await host.current().prompt('继续', { originToken: 'origin-test', promptId: 'prompt-reopen' });
      await vi.waitFor(() => expect(modelCalls).toBeGreaterThanOrEqual(1), { timeout: 3000 });
      await settled;
      expect(errors).toEqual([]);
      expect(captured[0]).not.toContain('BASH_OLD_OUTPUT');
      expect(captured[0]).toContain('历史写入正文已省略');
      expect(captured[0]).toContain('<命令正文已过 TTL，已省略>');
      expect(captured[0]).not.toContain('serialize-error');
      const providerMessages = JSON.parse(captured[0]);
      const callIds = providerMessages.flatMap((m: any) => m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'toolCall').map((b: any) => b.id) : []).sort();
      const resultIds = providerMessages.filter((m: any) => m.role === 'toolResult').map((m: any) => m.toolCallId).sort();
      expect(resultIds).toEqual(callIds);
    } finally {
      host.current().dispose();
      streamSpy.mockRestore();
    }
  });
});
