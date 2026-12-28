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
 * 平台未下发 `context_window`（缺失/0）时写进 Pi models.json 的哨兵值：
 * 足够大以关闭 Pi 本地上下文压缩/超限判断（契约 §13.1.3：不判超限，由网关 400 invalid_max_tokens 兜），
 * 界面侧的占比由 IPC 在 contextWindow<=0 时返回 null 隐藏。
 */
export const UNKNOWN_CONTEXT_WINDOW = 1_000_000_000;
const PLATFORM_DEFAULT_MAX_TOKENS = 16_384;
/**
 * 平台 provider 是 `sparkii-gateway` + loopback baseUrl，Pi 自动探测会误判为普通 OpenAI：
 * 发 `max_completion_tokens` 而不是平台网关认的 `max_tokens`，thinkingFormat 也退化为 openai。
 * 显式写与内置 deepseek 一致的 compat（字段名以实装 @earendil-works/pi-ai 1.11.0 为准）。
 */
const PLATFORM_MODEL_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  maxTokensField: 'max_tokens' as const,
  requiresReasoningContentOnAssistantMessages: true,
  thinkingFormat: 'deepseek' as const,
  supportsStrictMode: true,
};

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
    const knownContextWindow = typeof platform.contextWindow === 'number'
      && Number.isFinite(platform.contextWindow) && platform.contextWindow > 0
      ? platform.contextWindow
      : 0;
    const contextWindow = knownContextWindow > 0 ? knownContextWindow : UNKNOWN_CONTEXT_WINDOW;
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
        maxTokens: knownContextWindow > 0
          ? Math.min(PLATFORM_DEFAULT_MAX_TOKENS, knownContextWindow)
          : PLATFORM_DEFAULT_MAX_TOKENS,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: PLATFORM_MODEL_COMPAT,
      }],
    };
  }
  const config = { providers: entries };
  await mkdir(piAgentDir, { recursive: true });
  await writeFile(join(piAgentDir, 'models.json'), JSON.stringify(config, null, 2), 'utf8');
}
