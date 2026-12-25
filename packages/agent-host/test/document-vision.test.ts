import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { buildPiRuntimeTools } from '../src/pi-runtime-tools.js';
import {
  scrubKnowledgeSessionText,
  wrapSessionManagerPersistence,
} from '../src/knowledge-redaction.js';
import { createPiSdkSessionHost } from '../src/pi-sdk-runtime.js';
import { type PiRuntimeEnvelope } from '../src/pi-runtime-transport.js';
import { actionResultEnvelope } from '../src/runtime-actions.js';

const IMAGE_DATA = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
let dir = '';
afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

function documentResult() {
  return {
    ok: true,
    data: { text: '已附上第 1 页图片', kind: 'pdf', engine: 'vision', meta: { fileName: '29f.pdf', pageCount: 5 } },
    images: [{
      page: 1, total: 5, mimeType: 'image/jpeg' as const, data: IMAGE_DATA, width: 1, height: 1, bytes: 3,
    }],
  };
}

function documentToolResultMessage() {
  return {
    role: 'toolResult',
    toolCallId: 'call-1',
    toolName: 'document_read',
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          data: { text: '已附上第 1 页图片', engine: 'vision', meta: { fileName: '29f.pdf', pageCount: 5 } },
          images: [{ page: 1, total: 5, mimeType: 'image/jpeg', width: 1, height: 1, bytes: 3 }],
        }),
      },
      { type: 'image', data: IMAGE_DATA, mimeType: 'image/jpeg' },
    ],
    timestamp: Date.now(),
  };
}

describe('PI native tool-result image blocks', () => {
  it('returns text JSON metadata (no base64) plus native image block, and gates capability in request', async () => {
    const read = {
      name: 'document.read',
      description: 'read',
      sideEffect: 'read' as const,
      host: 'main' as const,
      params: { type: 'object', properties: {} },
      handler: vi.fn(),
    };
    const requestAction = vi.fn(async (req: any) => ({ requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' }, result: documentResult() }));
    const [tool] = buildPiRuntimeTools({ tools: [read], requestAction });
    const result = await tool.execute(
      'call-1',
      { documents: ['input/29f.pdf'] },
      undefined,
      undefined,
      { model: { input: ['text', 'image'], inputLimits: { images: { resize: { maxWidth: 1999, maxHeight: 1500, maxBytes: 4000000, jpegQuality: 70 } } } } },
    );
    expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'call-1', toolName: 'document.read', toolCallId: 'call-1',
      executionHints: { supportsImages: true, imageLimits: { maxWidth: 1999, maxHeight: 1500, maxBytes: 4000000, jpegQuality: 70 } },
    }));
    expect(result.content).toHaveLength(2);
    const textBlock = result.content[0] as { type: string; text: string };
    expect(textBlock.type).toBe('text');
    expect(textBlock.text).toContain('vision');
    expect(textBlock.text).toContain('"page":1');
    expect(textBlock.text).toContain('"width":1');
    expect(textBlock.text).toContain('"bytes":3');
    expect(textBlock.text).not.toContain(IMAGE_DATA);
    expect(textBlock.text).not.toMatch(/"images":\[\{[^}]*"data"/);
    expect(result.content[1]).toEqual({ type: 'image', data: IMAGE_DATA, mimeType: 'image/jpeg' });
  });

  it('gate false when model input has no image', async () => {
    const read = {
      name: 'document.read', description: 'read', sideEffect: 'read' as const, host: 'main' as const,
      params: { type: 'object', properties: {} }, handler: vi.fn(),
    };
    const requestAction = vi.fn(async (req: any) => ({ requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' }, result: { ok: true, data: { text: 'ok', engine: 'native' } } }));
    const [tool] = buildPiRuntimeTools({ tools: [read], requestAction });
    await tool.execute('c1', { documents: ['a.txt'] }, undefined, undefined, { model: { input: ['text'] } });
    expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({ executionHints: { supportsImages: false } }));
  });

  it('defensively strips data from invalid images entries and blocks images for non-vision ctx', async () => {
    const read = {
      name: 'document.read', description: 'read', sideEffect: 'read' as const, host: 'main' as const,
      params: { type: 'object', properties: {} }, handler: vi.fn(),
    };
    const invalid = vi.fn(async (req: any) => ({ requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' }, result: {
      ok: true, data: { engine: 'vision' }, images: [{ page: 1, data: IMAGE_DATA }],
    } }));
    const [tool1] = buildPiRuntimeTools({ tools: [read], requestAction: invalid });
    const out1 = await tool1.execute('c-invalid', { documents: ['a.pdf'] });
    expect(JSON.stringify(out1)).not.toContain(IMAGE_DATA);
    expect(out1.content).toHaveLength(1);
    expect(out1.content[0].type).toBe('text');
    expect((out1.content[0] as { text: string }).text).toContain('"page":1');

    const vision = vi.fn(async (req: any) => ({ requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' }, result: documentResult() }));
    const [tool2] = buildPiRuntimeTools({ tools: [read], requestAction: vision });
    const out2 = await tool2.execute('c-no-vision', { documents: ['a.pdf'] }, undefined, undefined, { model: { input: ['text'] } });
    expect(out2.content).toHaveLength(1);
    expect((out2.content[0] as { text: string }).text).not.toContain(IMAGE_DATA);
  });

  it('unified wrapper gates images on supportsImages and forwards executionHints', async () => {
    const read = {
      name: 'document.read', description: 'read', sideEffect: 'read' as const, host: 'main' as const,
      params: { type: 'object', properties: {} }, handler: vi.fn(),
    };
    const requestAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed',
      decision: { decision: 'allow', ruleId: 'platform.connector-read', reason: 'ok' },
      result: documentResult(),
    }));
    const [tool] = buildPiRuntimeTools({ tools: [read], requestAction });
    const noVision = await tool.execute('c1', { documents: ['a.pdf'] }, undefined, undefined, { model: { input: ['text'] } });
    expect(JSON.stringify(noVision)).not.toContain(IMAGE_DATA);
    expect(noVision.content).toHaveLength(1);
    expect(requestAction).toHaveBeenLastCalledWith(expect.objectContaining({
      executionHints: { supportsImages: false },
    }));
    const vision = await tool.execute('c2', { documents: ['a.pdf'] }, undefined, undefined, {
      model: { input: ['text', 'image'], inputLimits: { images: { resize: { maxWidth: 1200 } } } },
    });
    expect(vision.content.some((block: any) => block.type === 'image')).toBe(true);
    expect(requestAction).toHaveBeenLastCalledWith(expect.objectContaining({
      executionHints: { supportsImages: true, imageLimits: { maxWidth: 1200 } },
    }));
  });

  it('transport envelope round-trips action result images without dropping them', () => {
    const envelope = actionResultEnvelope('r1', {
      requestId: 'r1', status: 'executed', decision: { decision: 'allow', ruleId: 'x', reason: 'ok' }, result: documentResult(),
    });
    if (!('actionResult' in envelope)) throw new Error('expected actionResult envelope');
    const parsed = JSON.parse(JSON.stringify(envelope)) as typeof envelope;
    if (!('actionResult' in parsed)) throw new Error('expected actionResult');
    expect((parsed.actionResult.result as any).images?.[0]).toMatchObject({ page: 1, data: IMAGE_DATA, mimeType: 'image/jpeg' });
  });

  it('leaves existing non-image tool results byte-for-byte unchanged', async () => {
    const read = {
      name: 'document.read', description: 'read', sideEffect: 'read' as const,
      params: { type: 'object', properties: {} },
      handler: vi.fn(),
    };
    const requestAction = vi.fn(async (req: any) => ({ requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' }, result: { ok: true, data: { text: 'hello' } } }));
    const [tool] = buildPiRuntimeTools({ tools: [read], requestAction });
    const result = await tool.execute('c1', { path: 'a.txt' });
    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({ type: 'text', text: JSON.stringify({ ok: true, data: { text: 'hello' } }) });
  });
});

describe('R2 document image redaction (disk/getBranch/scrub)', () => {
  it('strips image blocks from JSONL and getBranch while memory keeps this-turn image', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-doc-redact-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: '读附件' }], timestamp: Date.now() } as never);
    wrapSessionManagerPersistence(manager);
    const message = documentToolResultMessage();
    manager.appendMessage(message as never);

    const raw = await readFile(file!, 'utf8');
    expect(raw).not.toContain(IMAGE_DATA);
    expect(raw).toContain('页图已从历史记录剥离');
    expect(raw).toContain('29f.pdf');
    expect(raw).toContain('vision');

    expect(JSON.stringify(manager.getEntries())).toContain(IMAGE_DATA);
    expect(JSON.stringify(manager.buildSessionProjection().messages)).toContain(IMAGE_DATA);
    expect(JSON.stringify(manager.getBranch())).not.toContain(IMAGE_DATA);
    expect(JSON.stringify(manager.getBranch())).toContain('页图已从历史记录剥离');

    const reopened = SessionManager.open(file!);
    expect(JSON.stringify(reopened.buildSessionProjection().messages)).not.toContain(IMAGE_DATA);
    expect(JSON.stringify(reopened.buildSessionProjection().messages)).toContain('页图已从历史记录剥离');
  });

  it('scrubs legacy JSONL containing embedded images data in text JSON', () => {
    const line = JSON.stringify({
      type: 'message',
      id: 'm1',
      message: {
        role: 'toolResult',
        toolName: 'document_read',
        content: [
          { type: 'text', text: JSON.stringify({ ok: true, data: { engine: 'vision' }, images: [{ page: 1, data: IMAGE_DATA }] }) },
          { type: 'image', data: IMAGE_DATA, mimeType: 'image/jpeg' },
        ],
      },
    });
    const scrubbed = scrubKnowledgeSessionText(`${line}\n`);
    expect(scrubbed.changed).toBe(true);
    expect(scrubbed.text).not.toContain(IMAGE_DATA);
    expect(scrubbed.text).toContain('redacted');
    expect(scrubbed.text).toContain('页图');
  });

  it('control: without wrapping the same tool result leaves base64 on disk', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-doc-redact-control-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: '读附件' }], timestamp: Date.now() } as never);
    manager.appendMessage(documentToolResultMessage() as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).toContain(IMAGE_DATA);
  });
});

describe('R2 only-this-turn projection replacement', () => {
  it('sends image blocks to the model this turn, then appends context edit so next turn has no image', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-doc-turn-'));
    await writeFile(join(dir, 'auth.json'), '{"anthropic":{"type":"apiKey","apiKey":"test-only"}}', 'utf8');
    const capturedMessages: string[] = [];
    let modelCalls = 0;
    const makeStream = (message: Record<string, unknown>) => ({
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason }; },
      result: async () => message,
    });
    vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(((model: any, context: any) => {
      modelCalls += 1;
      capturedMessages.push(JSON.stringify(context.messages));
      const assistant = modelCalls === 1
        ? {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call-1', name: 'document_read', arguments: { documents: ['input/29f.pdf'] } }],
            api: model.api, provider: model.provider, model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
            stopReason: 'toolUse', timestamp: Date.now(),
          }
        : {
            role: 'assistant', content: [{ type: 'text', text: `answer-${modelCalls}` }],
            api: model.api, provider: model.provider, model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
            stopReason: 'stop', timestamp: Date.now(),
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
              decision: { decision: 'allow', ruleId: 'workspace.read', reason: 'ok' },
              result: documentResult(),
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
        tools: ['document.read'],
        cwd: dir,
        workspaceRoot: dir,
        systemPrompt: 'test',
        model: { provider: 'anthropic', modelId: 'claude-haiku-4-5' },
      });
      await host.newSession();
      // remove generated session files name confusion; use current session file from state after prompt
      const promptAndWait = async (text: string, promptId: string) => {
        const settled = new Promise<void>((resolve) => {
          const off = host.current().subscribe((event: any) => {
            if (event?.type === 'agent_settled') { off?.(); resolve(); }
          });
        });
        await host.current().prompt(text, { originToken: `origin-${promptId}`, promptId });
        await vi.waitFor(() => expect(runtimeErrors).toEqual([]), { timeout: 1000 }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 150));
        await settled;
        await new Promise((resolve) => setTimeout(resolve, 50));
      };

      await promptAndWait('读附件', 'p1');
      expect(runtimeErrors).toEqual([]);
      expect(modelCalls).toBeGreaterThanOrEqual(2);
      // 本轮 toolResult 之后模型请求里确实有 image block（数据在本轮到达模型）。
      expect(capturedMessages[1]).toContain(IMAGE_DATA);
      expect(capturedMessages[1]).toContain('"type":"image"');

      const state = host.current().getState() as { sessionFile?: string };
      expect(state.sessionFile).toBeTruthy();
      const raw = await readFile(state.sessionFile as string, 'utf8');
      expect(raw).not.toContain(IMAGE_DATA);
      expect(raw).toContain('context_edit');

      // 下一轮请求投影已不含 image block（仅本轮）。
      const callsBefore = modelCalls;
      await promptAndWait('继续', 'p2');
      expect(modelCalls).toBeGreaterThan(callsBefore);
      const nextTurnRequest = capturedMessages[callsBefore];
      expect(nextTurnRequest).toBeDefined();
      expect(nextTurnRequest).not.toContain(IMAGE_DATA);
      expect(nextTurnRequest).toContain('页图已从历史记录剥离');
    } finally {
      host.current().dispose();
    }
  }, 20_000);
});
