import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sendPromptForSession } from '../electron/main/workflow.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function promptWithAssistantText(text: string): Promise<string> {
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
        listener({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text }] } });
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
  it('strips repeated trailing [DONE] sentinels from assistant text', async () => {
    expect(await promptWithAssistantText('你好[DONE][DONE]')).toBe('你好');
  });

  it('does not delete normal body mentions of [DONE]', async () => {
    expect(await promptWithAssistantText('请解释 [DONE] 标记')).toBe('请解释 [DONE] 标记');
    expect(await promptWithAssistantText('```ts\nconst x = "[DONE]";\n```')).toBe('```ts\nconst x = "[DONE]";\n```');
  });
});
