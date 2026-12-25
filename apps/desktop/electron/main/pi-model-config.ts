import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeCustomProvider, type CustomProvider } from './provider-catalog.js';

export interface PiPlatformProviderConfig {
  id: string;
  baseUrl: string;
  model: string;
  contextWindow?: number;
  capabilities?: string[];
}

/**
 * 把自定义 provider（baseUrl + api 类型）写进 Pi agentDir 的 models.json。
 * 内置 provider 不落盘；API key 也不落盘，key 由 setRuntimeApiKey 注入。
 *
 * A 态平台模型仅写入本地 loopback proxy 的地址（不含平台 Key），
 * 自定义 provider 原样保留（本地配置不删）。
 */
export async function writePiModelsConfig(
  piAgentDir: string,
  providers: CustomProvider[],
  platform?: PiPlatformProviderConfig | null,
): Promise<void> {
  const normalizedProviders = providers.map(normalizeCustomProvider);
  const entries: Record<string, unknown> = Object.fromEntries(
    normalizedProviders.map((p) => [p.id, { baseUrl: p.baseUrl, api: p.api }]),
  );
  if (platform) {
    const caps = platform.capabilities ?? [];
    const contextWindow = platform.contextWindow && platform.contextWindow > 0
      ? platform.contextWindow
      : 128_000;
    entries[platform.id] = {
      name: 'Sparkii 平台模型',
      baseUrl: platform.baseUrl,
      api: 'openai-completions',
      models: [{
        id: platform.model,
        name: platform.model,
        reasoning: caps.includes('reasoning') || caps.includes('thinking'),
        input: caps.includes('vision') ? ['text', 'image'] : ['text'],
        contextWindow,
        maxTokens: Math.min(16_384, contextWindow),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    };
  }
  const config = { providers: entries };
  await mkdir(piAgentDir, { recursive: true });
  await writeFile(join(piAgentDir, 'models.json'), JSON.stringify(config, null, 2), 'utf8');
}
