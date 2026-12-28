import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { selectModel, resolveSessionModel, resolveThinkingLevel } from '../electron/main/workflow.js';
import { PLATFORM_PROVIDER_ID } from '../electron/main/platform-llm.js';

describe('resolveSessionModel', () => {
  it('prefers an explicit model and splits provider/modelId', () => {
    expect(resolveSessionModel({ activeProviderId: 'deepseek' }, { model: 'zai/glm-5' }))
      .toEqual({ provider: 'zai', modelId: 'glm-5' });
  });
  it('uses the active provider for a bare model id', () => {
    expect(resolveSessionModel({ activeProviderId: 'zai' }, { model: 'glm-5' }))
      .toEqual({ provider: 'zai', modelId: 'glm-5' });
  });
  it('falls back to chat route when no model is set', () => {
    expect(resolveSessionModel(
      { activeProviderId: 'zai', defaultModel: 'glm-5' },
      { model: null },
    )).toEqual({ provider: 'zai', modelId: 'glm-5' });
  });
  it('falls back to defaultModel when the chat route is an empty string', () => {
    expect(resolveSessionModel(
      { activeProviderId: 'deepseek', defaultModel: 'kimi-for-coding', routes: { chat: '' } },
      { model: null },
    )).toEqual({ provider: 'deepseek', modelId: 'kimi-for-coding' });
  });

  it('treats a legacy sparkii-gateway session model as unspecified when platformTarget is empty', () => {
    for (const platformTarget of [null, undefined] as const) {
      expect(resolveSessionModel(
        { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' },
        { model: `${PLATFORM_PROVIDER_ID}/d892cb07cebe4f248afcadfe58f394b7` },
        platformTarget,
        false,
      )).toEqual({ provider: 'deepseek', modelId: 'deepseek-flash' });
    }
    expect(resolveSessionModel(
      { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' },
      { model: `${PLATFORM_PROVIDER_ID}/d892cb07cebe4f248afcadfe58f394b7` },
      null,
      true,
    )).toBeNull();
  });

  it('still prefers a live platform target over the legacy session model', () => {
    expect(resolveSessionModel(
      { activeProviderId: 'deepseek', defaultModel: 'deepseek-flash' },
      { model: `${PLATFORM_PROVIDER_ID}/old-model` },
      { provider: PLATFORM_PROVIDER_ID, modelId: 'new-model' },
      false,
    )).toEqual({ provider: PLATFORM_PROVIDER_ID, modelId: 'new-model' });
  });
});

describe('selectModel legacy platform session fallback', () => {
  it('sends a local set_model and never sparkii-gateway when platformTarget is empty', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'select-model-legacy-'));
    try {
      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
        activeProviderId: 'deepseek',
        defaultModel: 'deepseek-flash',
      }));
      const sent: any[] = [];
      const client = { send: vi.fn(async (command: any) => { sent.push(command); return { success: true }; }) };
      const syncPiModelConfig = vi.fn(async () => {});
      const rt: any = {
        dataDir,
        platformLlm: { activeModelTarget: () => null, blocksLocalFallback: () => false },
        pool: { get: () => client },
        chatSessions: { get: () => ({ model: `${PLATFORM_PROVIDER_ID}/d892cb07cebe4f248afcadfe58f394b7` }) },
        keyFor: async (provider: string) => provider === 'deepseek' ? 'sk-local' : null,
        syncPiModelConfig,
      };
      await selectModel(rt, 'chat', 's1');
      expect(sent).toContainEqual({ type: 'set_model', provider: 'deepseek', modelId: 'deepseek-flash' });
      expect(sent.some((command) => command.provider === PLATFORM_PROVIDER_ID)).toBe(false);
      expect(syncPiModelConfig).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('resolveThinkingLevel', () => {
  const target = { provider: 'deepseek', modelId: 'deepseek-v4-pro' };
  it('prefers the session override', () => {
    expect(resolveThinkingLevel(
      { defaultThinkingLevel: 'low', modelThinkingLevels: { 'deepseek/deepseek-v4-pro': 'high' } },
      { thinkingLevel: 'max' },
      target,
    )).toBe('max');
  });
  it('falls back to per-model memory', () => {
    expect(resolveThinkingLevel(
      { defaultThinkingLevel: 'low', modelThinkingLevels: { 'deepseek/deepseek-v4-pro': 'high' } },
      { thinkingLevel: null },
      target,
    )).toBe('high');
  });
  it('falls back to global default then null', () => {
    expect(resolveThinkingLevel({ defaultThinkingLevel: 'low' }, { thinkingLevel: null }, target)).toBe('low');
    expect(resolveThinkingLevel({}, { thinkingLevel: null }, target)).toBeNull();
  });
});
