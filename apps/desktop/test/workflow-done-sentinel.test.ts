import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sendPromptForSession } from '../electron/main/workflow.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function promptWithAssistantText(text: string, provider?: string): Promise<string> {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-done-sentinel-'));
  dirs.push(dataDir);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
    activeProviderId: 'deepseek',
    defaultModel: 'deepseek-flash',
  }));
  const listeners = new Set<(event: any) => void>();
  const sent: any[] = [];
  const client = {
    send: async (command: any) => { sent.push(command); return { success: true }; },
    onEvent: (callback: (event: any) => void) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
  };
  const rt: any = {
    dataDir,
    chatSessions: { get: () => ({ model: null }) },
    pool: { get: () => client, getBinding: () => ({ client, lease: 1 }) },
    keyFor: async () => null,
    promptTurn: async ({ onPromptId }: any) => {
      onPromptId?.('p1');
      for (const listener of [...listeners]) {
        listener({ type: 'message_update', message: { role: 'assistant', ...(provider ? { provider } : {}), content: [{ type: 'text', text }] } });
        listener({ type: 'agent_end' });
      }
      return { promptId: 'p1' };
    },
  };
  const reply = await sendPromptForSession(rt, 'hi', 'chat', 's1');
  expect(sent.some((command) => command.type === 'set_model')).toBe(true);
  return reply;
}

describe('sendPromptForSession assistant text normalization', () => {
  it('strips repeated trailing [DONE] sentinels from platform assistant text', async () => {
    expect(await promptWithAssistantText('你好[DONE][DONE]', 'sparkii-gateway')).toBe('你好');
  });

  it('never strips local provider text that happens to end in [DONE]', async () => {
    expect(await promptWithAssistantText('你好[DONE]', 'deepseek')).toBe('你好[DONE]');
    expect(await promptWithAssistantText('{"x":1}[DONE]', 'ollama')).toBe('{"x":1}[DONE]');
  });

  it('does not delete normal body/code mentions of [DONE] even for platform provider', async () => {
    for (const text of [
      '请解释 [DONE] 标记',
      '结束标记是 [DONE]',
      'data: [DONE]',
      '```ts\nconst x = "[DONE]";\n```',
      '```ts\nconsole.log(1)\n[DONE]',
    ]) {
      expect(await promptWithAssistantText(text, 'sparkii-gateway')).toBe(text);
    }
  });
});
