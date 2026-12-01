import { describe, expect, it } from 'vitest';
import { isFoldedToolCall, saveChatDetailLevel } from '../src/patterns/chat-detail-level.js';

const message = { kind: 'message', id: 'm1', role: 'assistant', text: 'hi', streaming: false } as const;
const tool = (over: Record<string, unknown> = {}) => ({ kind: 'tool', id: 't1', toolName: 'bash', input: {}, ...over }) as never;

describe('isFoldedToolCall', () => {
  it('folds ordinary finished tools only in the minimal level', () => {
    expect(isFoldedToolCall(tool({ result: { ok: true } }), 'minimal')).toBe(true);
    expect(isFoldedToolCall(tool({ result: { ok: true } }), 'standard')).toBe(false);
    expect(isFoldedToolCall(tool({ result: { ok: true } }), 'debug')).toBe(false);
  });

  it('keeps messages out of the folded summary', () => {
    expect(isFoldedToolCall(message as never, 'minimal')).toBe(false);
  });

  it('never folds a tool that still needs the user', () => {
    expect(isFoldedToolCall(tool({ awaitingApproval: true }), 'minimal')).toBe(false);
    expect(isFoldedToolCall(tool({ result: { exitCode: 1 } }), 'minimal')).toBe(false);
  });
});

const providers = [{ id: 'local-vllm', name: '本地 vLLM', baseUrl: 'http://127.0.0.1:8000/v1', api: 'openai-completions' }];

function port(settings: unknown, saveResult: unknown = { ok: true }) {
  const calls: unknown[] = [];
  return {
    calls,
    getSettings: async () => settings,
    saveSettings: async (patch: unknown) => { calls.push(patch); return saveResult; },
  };
}

describe('saveChatDetailLevel', () => {
  it('writes the level into the one settings file and keeps custom providers', async () => {
    const api = port({ chatDetailLevel: 'standard', providers });
    await expect(saveChatDetailLevel(api, 'minimal')).resolves.toEqual({ ok: true });
    // providers 必须原样带上：saveSettings 会用它重写 Pi 的 models.json。
    expect(api.calls).toEqual([{ chatDetailLevel: 'minimal', providers }]);
  });

  it('omits providers when the user has none', async () => {
    const api = port({ chatDetailLevel: 'standard' });
    await saveChatDetailLevel(api, 'debug');
    expect(api.calls).toEqual([{ chatDetailLevel: 'debug' }]);
  });

  it('surfaces a refused save instead of pretending it stuck', async () => {
    const api = port({}, { ok: false, error: '设置未保存' });
    await expect(saveChatDetailLevel(api, 'minimal')).resolves.toEqual({ ok: false, error: '设置未保存' });
  });
});
