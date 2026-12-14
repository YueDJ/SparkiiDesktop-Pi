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
        if ('connectorRead' in envelope) {
          receive?.({
            direction: 'main-to-runtime',
            requestId: envelope.connectorRead.requestId,
            sessionGeneration: envelope.sessionGeneration,
            connectorReadResult: {
              ok: true,
              data: {
                chunks: [
                  { documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test', content: BODY },
                ],
                documents: [{ documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test' }],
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
});
