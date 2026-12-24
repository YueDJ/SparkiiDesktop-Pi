import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Keyring } from './keyring.js';
import { normalizeCustomProvider, type CustomProvider } from './provider-catalog.js';
import type { LogLevel } from './logger.js';
import { SHELL_REVIEWER_POLICY_VERSION } from './security/reviewer-policy.js';

export interface AppSettings {
  activeProviderId?: string;
  providers?: CustomProvider[];
  defaultModel?: string;
  routes?: Record<string, string>;
  defaultThinkingLevel?: string;
  modelThinkingLevels?: Record<string, string>;
  maxAgents?: number;
  queueEnabled?: boolean;
  chatDetailLevel?: 'minimal' | 'standard' | 'debug';
  approvalTimeoutMs?: number;
  theme?: 'light' | 'dark';
  language?: string;
  logLevel?: LogLevel;
  rag?: {
    baseUrl?: string;
    similarityThreshold?: number;
    vectorSimilarityWeight?: number;
    bindings?: Array<{ agentId: string; defaultDatasetId: string }>;
  };
  sparkiionto?: {
    baseUrl?: string;
    similarityThreshold?: number;
    bindings?: Array<{ agentId: string; defaultDatasetId: string }>;
  };
  documentParse?: {
    idleMinutes?: number;
    keepResident?: boolean;
  };
  /**
   * 自动更新设置（§7.4）。独立于 rag.baseUrl：更新源是静态文件目录，不复用 RAG 业务地址。
   * autoDownload 恒为 false（写死，不提供开启入口）；其单测覆盖在 G3。
   * loadSettings / saveSettings 的 merge 语义保持不变，normalize 只处理 providers，
   * 不得丢弃本字段。
   */
  update?: {
    baseUrl?: string;
    autoCheck?: boolean;
    checkIntervalHours?: number;
    checkOnStartup?: boolean;
    startupDelaySeconds?: number;
    checkOnNetworkResume?: boolean;
    checkOnSystemResume?: boolean;
    remindIntervalHours?: number;
    requestTimeoutMs?: number;
    autoDownload?: false;
  };
  /**
   * 平台登录后只允许非密钥字段落盘（设计 v1.2 §3.3；P1 补 §2.3 userId 代际绑定）：
   * `baseUrl` / `email` / `lastLoginAt` / `revoked` / `skippedLoginAt`，以及
   * 非密钥的 `userId` + `userIdBinding`（记录写入时的 auth generation 与票指纹，绝不存 token 明文）。
   * 票与设备 ID 在 keyring，数据集、features、policy 等一律只在内存（`platform-session.ts` 的 read model）。
   * `skippedLoginAt` 是「用户点过先不登录」的可审计事实：它不抑制登录门，也不代表账号状态。
   */
  platform?: {
    baseUrl?: string;
    email?: string;
    lastLoginAt?: string;
    revoked?: { at: string; sessionId?: string };
    skippedLoginAt?: string;
    /** Radar account identity (§2.3); only written with a matching ticket generation binding. */
    userId?: string;
    userIdBinding?: {
      generation: number;
      ticketFingerprint: string;
      sessionId?: string;
    };
  };
  /**
   * 旧手填连接的迁移状态。`supersededAt` 一写入，旧凭据在数据层就取不出来；
   * `purgedAt` 是 30 天清理完成的时间，只作诊断。
   * `managedSince` 是「这台机器已交给平台托管」的持久化事实：票会被 expired/revoked
   * 清掉，但托管不能跟着丢（否则降级后旧表单与旧 Key 会重新复活）。
   */
  legacy?: {
    supersededAt?: string;
    purgedAt?: string;
    managedSince?: string;
  };
  /**
   * Only the operational knobs of the platform reviewer live here. The system
   * prompt, the policy version and the output schema stay in reviewer-policy.ts.
   */
  permissionModes?: {
    reviewer?: {
      provider?: string;
      modelId?: string;
      timeoutMs?: number;
      idleMs?: number;
    };
  };
}

export interface ReviewerConfig {
  provider: string;
  modelId: string;
  timeoutMs: number;
  idleMs: number;
  policyVersion: string;
}

export const REVIEWER_DEFAULT_TIMEOUT_MS = 15_000;
export const REVIEWER_DEFAULT_IDLE_MS = 5 * 60_000;

/**
 * Resolves where the reviewer runs. A non-positive timeout or idle window is a
 * configuration mistake, so it falls back to the platform default instead of
 * producing an unbounded or permanently hot worker.
 */
export function resolveReviewerConfig(settings: AppSettings): ReviewerConfig {
  const reviewer = settings.permissionModes?.reviewer;
  const positive = (value: number | undefined, fallback: number): number =>
    Number.isFinite(value) && (value as number) > 0 ? Math.floor(value as number) : fallback;
  return {
    provider: reviewer?.provider || settings.activeProviderId || 'deepseek',
    modelId: reviewer?.modelId || settings.defaultModel || 'deepseek-v4-flash',
    timeoutMs: positive(reviewer?.timeoutMs, REVIEWER_DEFAULT_TIMEOUT_MS),
    idleMs: positive(reviewer?.idleMs, REVIEWER_DEFAULT_IDLE_MS),
    policyVersion: SHELL_REVIEWER_POLICY_VERSION,
  };
}

export type { CustomProvider } from './provider-catalog.js';

/**
 * Keyring 名不能带冒号（Windows 会把它当成 ADS，见 keyring.ts）。历史上用的是
 * `apiKey:<id>`，这里改名并保留只读旧名做一次性迁移：读到旧键后立即写回新名。
 * 服务商 id 未做字符集校验，非法字符编码成 base64url，避免名字校验挡掉保存路径。
 */
function keyringPart(id: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(id) ? id : `x${Buffer.from(id, 'utf8').toString('base64url')}`;
}
const apiKeyName = (providerId: string): string => `apiKey.${keyringPart(providerId)}`;
const legacyApiKeyName = (providerId: string): string => `apiKey:${providerId}`;

function normalizeSettings(settings: AppSettings): AppSettings {
  return settings.providers
    ? { ...settings, providers: settings.providers.map(normalizeCustomProvider) }
    : settings;
}

/**
 * 进程内串行队列（设计 v8 §2.0 / 步 1a）。
 *
 * `settings.json` 是**整文件覆盖**，而写它的人不止一个：平台登录、旧连接迁移、
 * 默认库绑定、更新设置……两个「读 → 改 → 写」交错时后写的会把先写的字段整个抹掉
 * （真机上表现为默认库莫名丢失）。所有写入都经这里排队，`updateSettings` 的
 * 读-改-写在同一格队列里完成，因此不会读到别人改之前的旧快照。
 *
 * 队列按 `dataDir` 分开：单测会并发使用多个临时目录，不能互相阻塞。
 */
const settingsQueues = new Map<string, Promise<void>>();

function enqueue<T>(dataDir: string, task: () => Promise<T>): Promise<T> {
  const previous = settingsQueues.get(dataDir) ?? Promise.resolve();
  // 前一个任务失败不能毒化队列：后一个照常执行。
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  settingsQueues.set(dataDir, tail);
  void tail.then(() => {
    if (settingsQueues.get(dataDir) === tail) settingsQueues.delete(dataDir);
  });
  return run;
}

async function writeSettingsFile(dataDir: string, settings: AppSettings): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, 'settings.json'), JSON.stringify(normalizeSettings(settings), null, 2), 'utf8');
}

export async function loadSettings(dataDir: string): Promise<AppSettings> {
  try {
    const settings = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')) as AppSettings;
    return normalizeSettings(settings);
  } catch {
    return {};
  }
}

/**
 * 整文件覆盖写。仍然保留（调用点若只持有完整快照就用它），
 * 但与 `updateSettings` 共用同一条串行队列。
 */
export async function saveSettings(
  dataDir: string,
  settings: AppSettings,
): Promise<void> {
  await enqueue(dataDir, () => writeSettingsFile(dataDir, settings));
}

/**
 * 原子读-改-写：`mutate` 拿到的是队列里的最新快照，返回值落盘后再释放队列。
 * 所有「先 load 再 save」的调用点都应改用它，否则串行化只挡住了写、挡不住过期的读。
 */
export async function updateSettings(
  dataDir: string,
  mutate: (current: AppSettings) => AppSettings | Promise<AppSettings>,
): Promise<AppSettings> {
  return enqueue(dataDir, async () => {
    const current = await loadSettings(dataDir);
    const next = normalizeSettings(await mutate(current));
    await writeSettingsFile(dataDir, next);
    return next;
  });
}

export async function loadApiKey(keyring: Keyring, providerId: string): Promise<string | null> {
  const current = await keyring.get(apiKeyName(providerId));
  if (current !== null) return current;
  const legacy = await keyring.getLegacy(legacyApiKeyName(providerId));
  if (legacy === null) return null;
  // 迁移：旧名（含冒号 / ADS）只读一次，往后只写新名。
  await keyring.set(apiKeyName(providerId), legacy).catch(() => undefined);
  return legacy;
}

export async function saveApiKey(keyring: Keyring, providerId: string, key: string): Promise<void> {
  await keyring.set(apiKeyName(providerId), key);
}
