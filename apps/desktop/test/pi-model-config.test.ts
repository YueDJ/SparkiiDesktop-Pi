import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { writePiModelsConfig } from '../electron/main/pi-model-config.js';

describe('pi-model-config', () => {
  it('writes only custom providers to models.json without builtin ids', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-model-'));
    await writePiModelsConfig(dir, [
      { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
      { id: 'claude-compat', name: 'Claude 兼容', baseUrl: 'https://x', api: 'anthropic-messages' },
    ]);
    const cfg = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8'));
    expect(cfg.providers).toEqual({
      ollama: { baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
      'claude-compat': { baseUrl: 'https://x', api: 'anthropic-messages' },
    });
    expect(cfg.providers.deepseek).toBeUndefined();
  });

  it('writes DeepSeek-compatible compat for the platform model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-model-platform-'));
    await writePiModelsConfig(dir, [], {
      id: 'sparkii-gateway',
      baseUrl: 'http://127.0.0.1:58874/api/v1/llm/v1',
      model: 'd892cb07cebe4f248afcadfe58f394b7',
      contextWindow: 131072,
      capabilities: ['chat', 'toolCall', 'reasoning'],
    });
    const cfg = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8'));
    const model = cfg.providers['sparkii-gateway'].models[0];
    expect(model.compat).toEqual({
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: 'max_tokens',
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: 'deepseek',
      supportsStrictMode: true,
    });
  });

  it('writes the Kimi Coding v1 endpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-model-kimi-'));
    await writePiModelsConfig(dir, [{
      id: 'kimi-coding',
      name: 'Kimi Coding',
      baseUrl: 'https://api.kimi.com/coding',
      api: 'openai-completions',
    }]);
    const cfg = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8'));
    expect(cfg.providers['kimi-coding']).toEqual({
      baseUrl: 'https://api.kimi.com/coding/v1',
      api: 'openai-completions',
    });
  });
});
