import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { writePiModelsConfig } from '../../../apps/desktop/electron/main/pi-model-config.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('platform model request payload (real pi-ai)', () => {
  it('sends max_tokens and DeepSeek thinking fields, never max_completion_tokens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-platform-compat-'));
    dirs.push(dir);
    await writePiModelsConfig(dir, [], {
      id: 'sparkii-gateway',
      baseUrl: 'http://127.0.0.1:58874/api/v1/llm/v1',
      model: 'd892cb07cebe4f248afcadfe58f394b7',
      contextWindow: 131072,
      capabilities: ['chat', 'toolCall', 'reasoning'],
    });
    const cfg = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8'));
    const entry = cfg.providers['sparkii-gateway'];
    const written = entry.models[0];
    const model = {
      id: written.id,
      name: written.name,
      provider: 'sparkii-gateway',
      api: 'openai-completions' as const,
      baseUrl: entry.baseUrl,
      reasoning: written.reasoning,
      input: written.input,
      contextWindow: written.contextWindow,
      maxTokens: written.maxTokens,
      cost: written.cost,
      compat: written.compat,
    };
    let captured: Record<string, unknown> | undefined;
    const sse = [
      `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: written.id, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}`,
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const stream = streamSimple(model as any, {
      systemPrompt: '',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: Date.now() }],
    } as any, {
      apiKey: 'local-proxy-token',
      reasoning: 'medium',
      maxTokens: 16_384,
      onPayload: (payload: unknown) => { captured = payload as Record<string, unknown>; },
      fetch: (async () => new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch,
    });
    await stream.result();
    expect(captured).toBeDefined();
    expect(captured?.max_tokens).toBe(16_384);
    expect(captured).not.toHaveProperty('max_completion_tokens');
    expect(captured?.thinking).toEqual({ type: 'enabled' });
    expect(captured?.reasoning_effort).toBe('medium');
    expect(captured).not.toHaveProperty('store');
  });
});
