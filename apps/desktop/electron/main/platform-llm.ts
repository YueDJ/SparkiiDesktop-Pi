/**
 * 平台大模型路由：领取 Key + 状态机 A/B/C/D（契约 §5 / §9 / §13）。
 *
 * 约束（硬性）：
 *  - `key` 只进 keyring 独立命名空间 `platform.llmKey`（DPAPI），绝不写 settings.json，
 *    绝不覆盖用户本地 `apiKey.<provider>` / providers；
 *  - 支持 `token_source: api_key | session`（缺失按 session）；
 *  - `base_url` 以 `/api/v1/client/llm` 下发为准，bootstrap 的 `gateway_base_url` 只用于 A/B 判定；
 *  - `/client/llm` 网络失败/5xx 是「配置暂不可用，重试」（state=unavailable），不是 B；
 *  - 只有 ping 连续两次失败才进 D；网关 4xx/5xx/402/429/502 一律不判 D；
 *  - 登出/撤销/换号清 `platform.llmKey` 与平台模型缓存，旧账号 Key 绝不跨账号复用；
 *  - 本模块不 import electron，fetch / keyring / 定时器全部可注入，单测可跑完整状态机。
 */

import { randomUUID } from 'node:crypto';
import { LocalPlatformGatewayProxy } from './platform-gateway-proxy.js';
import { PLATFORM_PROVIDER_ID } from './provider-catalog.js';
import type {
  PlatformLlmCapability,
  PlatformLlmErrorView,
  PlatformLlmState,
  PlatformLlmTokenSource,
  PlatformLlmView,
  PlatformStatusView,
} from '../preload/api-types.js';

export { PLATFORM_PROVIDER_ID };
export const PLATFORM_LLM_KEY = 'platform.llmKey';
export const PLATFORM_LLM_KEY_OWNER = 'platform.llmKeyOwner';
export const LOCAL_FALLBACK_DISABLED_MESSAGE = '管理员已关闭本地模型后备，请稍后重试或联系管理员';
export const LOCAL_MODE_UNAVAILABLE_IN_A_MESSAGE = '平台模型正常时不能切换到本地模型';
export const PLATFORM_CONFIG_UNAVAILABLE_MESSAGE = '平台模型配置暂不可用，请稍后重试或联系管理员';

const CAPABILITY_SET = new Set<PlatformLlmCapability>([
  'chat', 'toolCall', 'reasoning', 'thinking', 'vision', 'longContext',
]);

export interface PlatformLlmSecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
  isEncryptionAvailable?(): boolean;
}

export interface PlatformLlmSessionLike {
  platformSessionExists(): boolean;
  ticket(): string | null;
  status(): PlatformStatusView;
  subscribe(listener: (status: PlatformStatusView) => void): () => void;
  bootstrap(): Promise<'ok' | 'degraded' | 'auth' | 'blocked' | 'no-session'>;
  handleAuthFailure(reason: 'expired' | 'revoked'): Promise<void>;
  platformUserId?(): string | undefined;
  secretAccountKey?(): string | undefined;
  knowledgeConnection?(): { baseUrl: string; credential: string } | null;
}

export interface PlatformLlmScheduler {
  setTimeout(fn: () => void, ms: number): { cancel(): void };
}

const defaultScheduler: PlatformLlmScheduler = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    (handle as unknown as { unref?: () => void }).unref?.();
    return { cancel: () => clearTimeout(handle) };
  },
};

export interface PlatformLlmSecretResult {
  ok: boolean;
  pending?: string[];
  failed?: string[];
  blocked?: boolean;
}

export type PlatformLlmOnSecret = (secret: string) => void | boolean | PlatformLlmSecretResult;

export interface PlatformLlmOptions {
  platform: PlatformLlmSessionLike;
  secrets: PlatformLlmSecretStore;
  clientVersion?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  scheduler?: PlatformLlmScheduler;
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  /** 领取到平台 Key 时立即登记到隐私脱敏（logger/audit/error/chat-store）。 */
  onSecret?: PlatformLlmOnSecret;
  /** 检查各 store 是否仍有待回填的隐私挂起工作（P0-2 周期/刷新重试）。 */
  hasPendingPrivacyWork?: () => boolean;
  /** 单飞恢复 pending 隐私工作；不重复冻结/重写 pending。 */
  recoverPendingPrivacy?: () => Promise<void | PlatformLlmSecretResult> | void | PlatformLlmSecretResult;
  onChange?: (view: PlatformLlmView) => void;
  requestTimeoutMs?: number;
  pingTimeoutMs?: number;
  /** A 态例行探活间隔（默认 30s）。 */
  healthIntervalMs?: number;
  /** 连续失败两次之间的间隔（契约 2s）。 */
  pingFailGapMs?: number;
  /** D 态恢复探活间隔（契约 30s）。 */
  recoveryIntervalMs?: number;
  /** 定时重拉 bootstrap + /client/llm 的间隔（契约 5 分钟）。 */
  refreshIntervalMs?: number;
}

export interface ParsedClientLlm {
  mode?: string;
  wire: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  capabilities: PlatformLlmCapability[];
  capabilitiesDeclared: boolean;
  tokenSource: PlatformLlmTokenSource;
  key?: string;
}

export function normalizePlatformCapabilities(raw: unknown): {
  capabilities: PlatformLlmCapability[];
  declared: boolean;
} {
  if (!Array.isArray(raw)) return { capabilities: ['chat'], declared: false };
  const filtered: PlatformLlmCapability[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item as PlatformLlmCapability;
    if (!CAPABILITY_SET.has(value) || filtered.includes(value)) continue;
    filtered.push(value);
  }
  const declared = filtered.length > 0;
  if (!filtered.includes('chat')) filtered.unshift('chat');
  return { capabilities: filtered, declared };
}

export function isHttpBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try { return new URL(baseUrl).protocol === 'http:'; } catch { return false; }
}

function str(value: unknown, max = 4096): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max ? value.trim() : undefined;
}

function obj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function parseClientLlmPayload(raw: unknown): ParsedClientLlm | null {
  const data = obj(raw);
  if (!data) return null;
  const { capabilities, declared } = normalizePlatformCapabilities(data.capabilities);
  const rawContext = Number(data.context_window);
  const contextWindow = Number.isFinite(rawContext) && rawContext > 0 ? Math.floor(rawContext) : 0;
  return {
    ...(str(data.mode, 64) ? { mode: str(data.mode, 64) } : {}),
    wire: str(data.wire, 64) ?? 'openai-completions',
    baseUrl: str(data.base_url, 2048) ?? '',
    model: str(data.model, 1024) ?? '',
    contextWindow,
    capabilities,
    capabilitiesDeclared: declared,
    tokenSource: data.token_source === 'api_key' ? 'api_key' : 'session',
    ...(str(data.key, 4096) ? { key: str(data.key, 4096) } : {}),
  };
}

interface ModelConfig {
  mode?: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  capabilities: PlatformLlmCapability[];
  capabilitiesDeclared: boolean;
  wire: 'openai-completions';
  tokenSource: PlatformLlmTokenSource;
}

interface GatewayCredential {
  baseUrl: string;
  tokenSource: PlatformLlmTokenSource;
  bearer: string;
}

type HttpOutcome = {
  kind: 'ok';
  status: number;
  headers: Headers;
  json: unknown;
  text: string;
  requestId: string;
} | {
  kind: 'network' | 'server';
  status: number | null;
  requestId: string;
  code?: string;
};

function normalizeOrigin(raw: string | undefined): string {
  if (!raw) return '';
  try { return new URL(raw).origin; } catch { return ''; }
}

export class PlatformLlmController {
  private state: PlatformLlmState = 'C';
  private config: ModelConfig | null = null;
  private key: string | null = null;
  /** 当前 config/key 所属的账号代际标识（非秘密）。 */
  private owner: string | undefined;
  /** 已成功完成 onSecret 登记的 key/owner（仅内存）。 */
  private registeredKey?: string;
  private registeredOwner?: string;
  /** 已成功写入 keyring 的 key/owner（仅内存；两条都成功才匹配）。 */
  private persistedKey?: string;
  private persistedOwner?: string;
  private privacyPending = false;
  private privacyBlocked = false;
  private privacyBlockedWarned = false;
  private pendingPrivacyRetryPromise: Promise<void> | null = null;
  private localMode = false;
  private disconnectId = 0;
  private recoverySeq = 0;
  private error: PlatformLlmErrorView | undefined;
  private unsubscribe?: () => void;
  private started = false;
  private disposed = false;
  private opGeneration = 0;
  private refreshPromise: Promise<PlatformLlmView> | null = null;
  private reloadPromise: Promise<GatewayCredential | null> | null = null;
  private maintenancePromise: Promise<void> | null = null;
  private probePromise: Promise<boolean> | null = null;
  private probeTimer: { cancel(): void } | null = null;
  private refreshTimer: { cancel(): void } | null = null;
  private pingFailures = 0;
  private pingSuccesses = 0;
  private lastPlatformSnapshot = '';
  private proxy: LocalPlatformGatewayProxy | null = null;
  private retiredProxies = new Set<LocalPlatformGatewayProxy>();
  private proxyTokenValue = randomUUID();

  private readonly fetchImpl: typeof fetch;
  private readonly scheduler: PlatformLlmScheduler;
  private readonly requestTimeoutMs: number;
  private readonly pingTimeoutMs: number;
  private readonly healthIntervalMs: number;
  private readonly pingFailGapMs: number;
  private readonly recoveryIntervalMs: number;
  private readonly refreshIntervalMs: number;

  constructor(private readonly options: PlatformLlmOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.pingTimeoutMs = options.pingTimeoutMs ?? 2_000;
    this.healthIntervalMs = options.healthIntervalMs ?? 30_000;
    this.pingFailGapMs = options.pingFailGapMs ?? 2_000;
    this.recoveryIntervalMs = options.recoveryIntervalMs ?? 30_000;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 5 * 60_000;
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────

  start(): void {
    if (this.started) return;
    this.started = true;
    this.lastPlatformSnapshot = this.platformSnapshot(this.options.platform.status());
    this.unsubscribe = this.options.platform.subscribe((status) => {
      if (this.disposed) return;
      void this.onPlatformStatus(status);
    });
  }

  /** index 在 `platform.init()` 读取 keyring 票之后再调用：无票/未登录时清掉上次进程残留的旧 Key。 */
  async syncInitialState(): Promise<void> {
    const status = this.options.platform.status();
    if (!this.options.platform.platformSessionExists()
      || status.state === 'loggedOut' || status.state === 'expired' || status.state === 'revoked') {
      await this.deleteStoredKey();
    }
  }

  close(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.cancelProbeTimer();
    this.cancelRefreshTimer();
    const proxies = [this.proxy, ...this.retiredProxies].filter((p): p is LocalPlatformGatewayProxy => Boolean(p));
    this.proxy = null;
    this.retiredProxies.clear();
    for (const proxy of proxies) void proxy.close();
  }

  /** 账号切换/登出/失效时由 runtime 显式调用（也由 platform-status 订阅兜底）。 */
  async onAccountChanged(
    changeOrPrevious?: { reason?: string; previousAccountKey?: string; nextAccountKey?: string } | string,
    nextAccountKey?: string,
  ): Promise<void> {
    if (changeOrPrevious && typeof changeOrPrevious === 'object') {
      const reason = changeOrPrevious.reason;
      if (reason === 'logout' || reason === 'auth_failure'
        || changeOrPrevious.previousAccountKey !== changeOrPrevious.nextAccountKey) {
        await this.clearForLogout();
      }
      return;
    }
    // 旧两参数形式：任何代际变化都清理。
    if (changeOrPrevious !== nextAccountKey) await this.clearForLogout();
  }

  async clearForLogout(): Promise<void> {
    this.opGeneration += 1;
    this.cancelProbeTimer();
    this.cancelRefreshTimer();
    this.refreshPromise = null;
    this.reloadPromise = null;
    // 退场 proxy：不在当前响应写回前立刻关闭 listener（401 session_revoked 需要写回摘要），
    // 但立刻解除引用并轮换 token，下一次登录会起新的 listener/token；旧 listener 稍后关闭。
    const oldProxy = this.proxy;
    this.proxy = null;
    this.proxyTokenValue = randomUUID();
    if (oldProxy) {
      // listener 立即停止接新连接并等待进行中的响应写完（不截断长流）；旧 token getter 立即失效。
      this.retiredProxies.add(oldProxy);
      void oldProxy.retire().finally(() => { this.retiredProxies.delete(oldProxy); });
    }
    await this.deleteStoredKey();
    this.key = null;
    this.config = null;
    this.owner = undefined;
    this.registeredKey = undefined;
    this.registeredOwner = undefined;
    this.persistedKey = undefined;
    this.persistedOwner = undefined;
    this.privacyPending = false;
    this.privacyBlocked = false;
    this.privacyBlockedWarned = false;
    this.pendingPrivacyRetryPromise = null;
    this.localMode = false;
    this.pingFailures = 0;
    this.pingSuccesses = 0;
    this.error = undefined;
    const changed = this.state !== 'C' || Boolean(this.config);
    this.state = 'C';
    if (changed || this.started) this.emit();
  }

  // ── 只读派生视图 ────────────────────────────────────────────────────────

  view(): PlatformLlmView {
    return {
      state: this.state,
      localMode: this.localMode,
      ...(this.disconnectId > 0 ? { disconnectId: this.disconnectId } : {}),
      ...(this.recoverySeq > 0 ? { recoverySeq: this.recoverySeq } : {}),
      ...(this.config ? {
        baseUrl: this.config.baseUrl,
        model: this.config.model,
        contextWindow: this.config.contextWindow,
        capabilities: [...this.config.capabilities],
        capabilitiesDeclared: this.config.capabilitiesDeclared,
        wire: this.config.wire,
        ...(this.config.mode ? { mode: this.config.mode } : {}),
        tokenSource: this.config.tokenSource,
        http: isHttpBaseUrl(this.config.baseUrl),
      } : {}),
      ...(this.error ? { error: { ...this.error } } : {}),
      refreshing: Boolean(this.refreshPromise),
    };
  }

  status(): PlatformLlmView {
    return this.view();
  }

  localFallback(): 'on' | 'off' {
    return this.options.platform.status().localFallback === 'off' ? 'off' : 'on';
  }

  /**
   * 模型调用目标：A/D/unavailable 且已有最后有效配置时都指向平台网关（proxy 如实回错，
   * 绝不自动切本地）；只有用户显式 localMode 或 C 态才走本地。
   */
  activeModelTarget(): { provider: string; modelId: string } | null {
    if (this.localMode) return null;
    // B/D/unavailable + local_fallback=off：优先返回冻结阻断文案，不能走 proxy 503。
    if (this.blocksLocalFallback()) return null;
    const model = this.config?.model;
    if (!model) return null;
    if (this.state !== 'A' && this.state !== 'D' && this.state !== 'unavailable') return null;
    if (this.owner && this.currentOwnerKey() && this.owner !== this.currentOwnerKey()) return null;
    return { provider: PLATFORM_PROVIDER_ID, modelId: model };
  }

  /**
   * B/D/unavailable + `local_fallback=off` 阻断本地模型解析；A 态由平台目标覆盖。
   * unavailable 是否自动回落本地由目标/策略决定，但 local_fallback=off 时绝不给本地。
   */
  blocksLocalFallback(): boolean {
    if (this.localMode) return false;
    if (this.state === 'unavailable') {
      // 平台配置不可用且没有最后有效配置（108/103、初始 5xx/404、B 后刷新失败）或管理员关闭本地后备：
      // 阻断自动回落本地；用户手动 useLocalModel() 进入 localMode 后才解除。
      return this.localFallback() === 'off' || !this.config;
    }
    if (this.state === 'B' || this.state === 'D') return this.localFallback() === 'off';
    return false;
  }

  modelConfig(): {
    baseUrl: string; model: string; contextWindow: number;
    capabilities: PlatformLlmCapability[]; capabilitiesDeclared: boolean;
    tokenSource: PlatformLlmTokenSource;
  } | null {
    if (this.localMode || !this.config) return null;
    if (this.state !== 'A' && this.state !== 'D' && this.state !== 'unavailable') return null;
    return {
      baseUrl: this.config.baseUrl,
      model: this.config.model,
      contextWindow: this.config.contextWindow,
      capabilities: [...this.config.capabilities],
      capabilitiesDeclared: this.config.capabilitiesDeclared,
      tokenSource: this.config.tokenSource,
    };
  }

  currentModelTarget(): { provider: string; modelId: string } | null {
    return this.activeModelTarget();
  }

  private emit(): void {
    if (this.disposed) return;
    try { this.options.onChange?.(this.view()); } catch (error) {
      this.options.log?.('warn', 'platform_llm_change_callback_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ── 状态切换 ────────────────────────────────────────────────────────────

  private setUnavailable(code: string, message: string): void {
    if (this.localMode) {
      // D + 用户手动本地模式：刷新失败不得改变 D/localMode，也不停止恢复探活；
      // unavailable + localMode 继续挂 5 分钟刷新，自动恢复后可切回平台。
      this.error = { code, message };
      if (this.state === 'D') this.armProbe(this.recoveryIntervalMs);
      else this.armRefreshTimer();
      this.emit();
      return;
    }
    this.state = 'unavailable';
    this.error = { code, message };
    this.localMode = false;
    this.cancelProbeTimer();
    // 从 D 恢复/刷新失败转出到 unavailable 时也要重新挂上 5 分钟刷新。
    this.armRefreshTimer();
    this.emit();
  }

  private applyRefreshFailure(
    code: string,
    message: string,
    meta?: { status?: number | null; code?: string; requestId?: string | null },
  ): void {
    this.options.log?.('warn', 'platform_llm_refresh_failed', {
      status: meta?.status ?? null,
      code: meta?.code ?? code,
      requestId: meta?.requestId ?? null,
    });
    if (this.state === 'D' || this.localMode) {
      // 断连/本地模式下刷新失败只保留状态，恢复探活继续跑。
      this.error = { code, message };
      if (this.state === 'D') this.armProbe(this.recoveryIntervalMs);
      else this.armRefreshTimer();
      return;
    }
    this.setUnavailable(code, message);
  }

  private setB(): void {
    this.state = 'B';
    this.config = null;
    this.error = undefined;
    this.localMode = false;
    this.pingFailures = 0;
    this.pingSuccesses = 0;
    this.cancelProbeTimer();
    // BLOCK-8：从 D 恢复回到 B 时 enterDisconnected 已取消 refresh 定时器，这里必须重新挂上。
    this.armRefreshTimer();
    this.emit();
  }

  private enterDisconnected(): void {
    if (this.state === 'D') return;
    this.state = 'D';
    this.error = undefined;
    this.localMode = false;
    this.disconnectId += 1;
    this.pingFailures = 0;
    this.pingSuccesses = 0;
    // D 态暂停 5 分钟配置刷新，只做 30s 恢复探活。
    this.cancelRefreshTimer();
    this.armProbe(this.recoveryIntervalMs);
    this.options.log?.('warn', 'platform_llm_disconnected', { disconnectId: this.disconnectId });
    this.emit();
  }

  /**
   * ping 达标后重新校验平台配置（bootstrap + `/client/llm`）再恢复；
   * 失败保持 D/localMode，不清票、不登出。
   */
  private async recoverFromDisconnect(manual = false): Promise<void> {
    if (this.state !== 'D' && !this.localMode) return;
    const result = await this.options.platform.bootstrap();
    if (result === 'auth' || result === 'no-session') {
      await this.clearForLogout();
      return;
    }
    const view = await this.refreshFromPlatform('manual', { allowWhileDisconnected: true });
    if (view.state === 'A') {
      this.options.log?.('info', 'platform_llm_recovered', { manual, state: view.state });
    }
  }

  // ── 登出 / 账号代际 ─────────────────────────────────────────────────────

  private currentOwnerKey(): string | undefined {
    const platform = this.options.platform;
    if (!platform.platformSessionExists()) return undefined;
    const direct = platform.secretAccountKey?.();
    if (direct) return direct;
    const status = platform.status();
    const origin = normalizeOrigin(status.baseUrl);
    const uid = platform.platformUserId?.() ?? status.email ?? platform.ticket() ?? '';
    return `${origin}|${uid}`;
  }

  private async deleteStoredKey(): Promise<void> {
    try { await this.options.secrets.delete(PLATFORM_LLM_KEY); } catch { /* best effort */ }
    try { await this.options.secrets.delete(PLATFORM_LLM_KEY_OWNER); } catch { /* best effort */ }
    this.persistedKey = undefined;
    this.persistedOwner = undefined;
    this.registeredKey = undefined;
    this.registeredOwner = undefined;
    this.privacyPending = false;
    this.privacyBlocked = false;
    this.privacyBlockedWarned = false;
  }

  private normalizeSecretResult(raw: void | boolean | PlatformLlmSecretResult): PlatformLlmSecretResult {
    if (raw === undefined) return { ok: true, pending: [], failed: [] };
    if (typeof raw === 'boolean') return { ok: raw, pending: [], failed: raw ? [] : ['onSecret'] };
    const failed = Array.isArray(raw.failed) ? raw.failed.filter((item): item is string => typeof item === 'string') : [];
    const pending = Array.isArray(raw.pending) ? raw.pending.filter((item): item is string => typeof item === 'string') : [];
    const blocked = raw.blocked === true;
    const ok = raw.ok === true && failed.length === 0 && !blocked;
    return { ok, pending, failed, ...(blocked ? { blocked: true } : {}) };
  }

  private warnSecretRegisterFailed(detail?: string): void {
    this.options.log?.('warn', 'platform_llm_secret_register_failed', {
      ...(detail ? { error: detail } : {}),
    });
  }

  private registerSecret(key: string, owner?: string): PlatformLlmSecretResult {
    if (!key) return { ok: true, pending: [], failed: [] };
    try {
      const result = this.normalizeSecretResult(this.options.onSecret?.(key));
      if (result.blocked) {
        this.privacyBlocked = true;
        this.privacyPending = false;
        if (!this.privacyBlockedWarned) {
          this.privacyBlockedWarned = true;
          this.warnSecretRegisterFailed((result.failed ?? ['privacy']).join(','));
        }
        return result;
      }
      if (!result.ok || (result.failed && result.failed.length > 0)) {
        this.warnSecretRegisterFailed((result.failed ?? []).join(','));
        this.privacyPending = false;
        return result;
      }
      this.privacyBlocked = false;
      this.privacyBlockedWarned = false;
      this.registeredKey = key;
      if (owner !== undefined) this.registeredOwner = owner;
      this.privacyPending = (result.pending ?? []).length > 0;
      return result;
    } catch (error) {
      this.warnSecretRegisterFailed(error instanceof Error ? error.message : String(error));
      this.privacyPending = false;
      return { ok: false, pending: [], failed: ['onSecret'] };
    }
  }

  private hasPendingPrivacyWork(): boolean {
    if (this.options.hasPendingPrivacyWork) {
      try { return Boolean(this.options.hasPendingPrivacyWork()); } catch { return true; }
    }
    return this.privacyPending;
  }

  private async recoverPendingPrivacy(): Promise<void> {
    if (this.pendingPrivacyRetryPromise) return this.pendingPrivacyRetryPromise;
    const task = (async () => {
      try {
        if (this.options.recoverPendingPrivacy) {
          const result = this.normalizeSecretResult(await this.options.recoverPendingPrivacy());
          if (result.blocked) {
            this.privacyBlocked = true;
            this.privacyPending = false;
            if (!this.privacyBlockedWarned) {
              this.privacyBlockedWarned = true;
              this.warnSecretRegisterFailed((result.failed ?? ['privacy']).join(','));
            }
            return;
          }
          if (!result.ok) this.warnSecretRegisterFailed((result.failed ?? []).join(','));
          this.privacyPending = (result.pending ?? []).length > 0;
          return;
        }
        if (this.privacyPending && this.key) {
          const result = this.normalizeSecretResult(this.options.onSecret?.(this.key));
          if (!result.ok) this.warnSecretRegisterFailed((result.failed ?? []).join(','));
          this.privacyPending = (result.pending ?? []).length > 0;
        }
      } catch (error) {
        this.warnSecretRegisterFailed(error instanceof Error ? error.message : String(error));
      }
    })();
    const wrapped = task.finally(() => {
      if (this.pendingPrivacyRetryPromise === wrapped) this.pendingPrivacyRetryPromise = null;
    });
    this.pendingPrivacyRetryPromise = wrapped;
    return wrapped;
  }

  private async storeKey(key: string, owner: string): Promise<void> {
    this.key = key;
    this.owner = owner;
    if (this.privacyBlocked) {
      if (this.hasPendingPrivacyWork()) return;
      this.privacyBlocked = false;
      this.privacyBlockedWarned = false;
    }
    const registeredMatches = this.registeredKey === key && this.registeredOwner === owner;
    if (!registeredMatches) {
      this.registerSecret(key, owner);
    } else if (this.hasPendingPrivacyWork()) {
      void this.recoverPendingPrivacy();
    }
    const needPersist = !(this.persistedKey === key && this.persistedOwner === owner);
    if (needPersist) {
      let allOk = true;
      try {
        await this.options.secrets.set(PLATFORM_LLM_KEY, key);
      } catch (error) {
        allOk = false;
        this.options.log?.('warn', 'platform_llm_key_persist_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        await this.options.secrets.set(PLATFORM_LLM_KEY_OWNER, owner);
      } catch (error) {
        allOk = false;
        this.options.log?.('warn', 'platform_llm_key_persist_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (allOk) {
        this.persistedKey = key;
        this.persistedOwner = owner;
      } else {
        this.persistedKey = undefined;
        this.persistedOwner = undefined;
      }
    }
  }

  /** 读取已存 Key 并校验账号代际：旧账号的 Key 一律删除，不跨账号复用。 */
  private async readStoredKey(owner: string): Promise<string | null> {
    try {
      const storedOwner = await this.options.secrets.get(PLATFORM_LLM_KEY_OWNER);
      const storedKey = await this.options.secrets.get(PLATFORM_LLM_KEY);
      if (!storedKey) return null;
      if (storedOwner !== owner) {
        await this.deleteStoredKey();
        return null;
      }
      if (this.privacyBlocked && this.hasPendingPrivacyWork()) return storedKey;
      if (this.registeredKey === storedKey && this.registeredOwner === owner) {
        if (this.hasPendingPrivacyWork()) void this.recoverPendingPrivacy();
        return storedKey;
      }
      this.registerSecret(storedKey, owner);
      return storedKey;
    } catch {
      return null;
    }
  }

  // ── 平台状态订阅 ────────────────────────────────────────────────────────

  private platformSnapshot(status: PlatformStatusView): string {
    return [
      status.state, status.managed ? '1' : '0',
      this.options.platform.platformSessionExists() ? '1' : '0',
      status.baseUrl ?? '', status.email ?? '', status.gatewayBaseUrl ?? '',
      status.localFallback ?? 'on',
      this.options.platform.ticket() ? 't' : '-',
    ].join('|');
  }

  private async onPlatformStatus(status: PlatformStatusView): Promise<void> {
    if (this.disposed) return;
    const snapshot = this.platformSnapshot(status);
    if (snapshot === this.lastPlatformSnapshot) return;
    this.lastPlatformSnapshot = snapshot;
    if (!this.options.platform.platformSessionExists()
      || status.state === 'loggedOut' || status.state === 'expired' || status.state === 'revoked') {
      // 无条件清理：即使内存中尚未加载过 key/config（新进程窗口），keyring 旧 Key/owner 也必须删。
      await this.clearForLogout();
      return;
    }
    if (status.state === 'live' && status.managed) {
      const owner = this.currentOwnerKey();
      if (this.owner && owner && this.owner !== owner) {
        await this.clearForLogout();
      }
      if (this.state === 'D' || (this.localMode && this.state !== 'unavailable')) return;
      this.armRefreshTimer();
      await this.refreshFromPlatform('session');
    }
  }

  // ── 定时刷新（5 分钟 bootstrap + /client/llm）──────────────────────────

  private armRefreshTimer(): void {
    if (this.disposed || this.refreshTimer) return;
    if (!this.options.platform.platformSessionExists()) return;
    if (this.state === 'D' || (this.localMode && this.state !== 'unavailable')) return;
    this.refreshTimer = this.scheduler.setTimeout(() => {
      this.refreshTimer = null;
      void this.maintenanceTick();
    }, this.refreshIntervalMs);
  }

  private cancelRefreshTimer(): void {
    this.refreshTimer?.cancel();
    this.refreshTimer = null;
  }

  /** 每 5 分钟：重拉 bootstrap + `/client/llm`（失败不清票、不阻塞）。 */
  async maintenanceTick(): Promise<void> {
    if (this.disposed) return;
    if (!this.options.platform.platformSessionExists()) {
      await this.clearForLogout();
      return;
    }
    // D / 用户手动本地模式下暂停 5 分钟配置刷新，只做 30s 恢复探活；unavailable+localMode 仍保持自动恢复。
    if (this.state === 'D' || (this.localMode && this.state !== 'unavailable')) return;
    if (this.maintenancePromise) return this.maintenancePromise;
    this.maintenancePromise = (async () => {
      try {
        if (this.hasPendingPrivacyWork()) void this.recoverPendingPrivacy();
        const result = await this.options.platform.bootstrap();
        if (result === 'auth' || result === 'no-session') {
          await this.clearForLogout();
          return;
        }
        if (this.state === 'D' || (this.localMode && this.state !== 'unavailable')) return;
        await this.refreshFromPlatform('periodic');
      } catch (error) {
        this.options.log?.('warn', 'platform_llm_maintenance_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.maintenancePromise = null;
        if (this.options.platform.platformSessionExists() && this.state !== 'C' && this.state !== 'D'
          && (this.state === 'unavailable' || !this.localMode)) {
          this.armRefreshTimer();
        }
      }
    })();
    await this.maintenancePromise;
  }

  // ── `/api/v1/client/llm` ────────────────────────────────────────────────

  private async sendPlatform(
    url: string,
    opts: { method?: string; authToken?: string; timeoutMs: number; headers?: Record<string, string> },
  ): Promise<HttpOutcome> {
    const controller = new AbortController();
    const timer = this.scheduler.setTimeout(() => controller.abort(), opts.timeoutMs);
    const requestId = randomUUID();
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        'x-client-version': this.options.clientVersion ?? '0.0.0',
        'x-request-id': requestId,
        ...(opts.headers ?? {}),
      };
      if (opts.authToken) headers.authorization = `Bearer ${opts.authToken}`;
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: opts.method ?? 'GET',
          headers,
          signal: controller.signal,
          redirect: 'manual',
        });
      } catch {
        return { kind: 'network', status: null, requestId, code: 'network_error' };
      }
      const responseRequestId = response.headers.get('x-request-id')?.trim() || requestId;
      if (response.status >= 500) {
        const text = await response.text().catch(() => '');
        let code: string | undefined;
        try {
          const parsed = obj(JSON.parse(text));
          if (parsed && parsed.code !== undefined && parsed.code !== null) code = String(parsed.code);
        } catch { /* non-json error body */ }
        return { kind: 'server', status: response.status, requestId: responseRequestId, code: code ?? 'server_error' };
      }
      const type = response.headers.get('content-type') ?? '';
      if (!type.includes('application/json')) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        return { kind: 'server', status: response.status, requestId: responseRequestId, code: 'non_json_response' };
      }
      const text = await response.text().catch(() => '');
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { json = null; }
      if (json === null) return { kind: 'server', status: response.status, requestId: responseRequestId, code: 'invalid_json' };
      return { kind: 'ok', status: response.status, headers: response.headers, json, text, requestId: responseRequestId };
    } finally {
      timer.cancel();
    }
  }

  async refreshFromPlatform(
    source: 'session' | 'manual' | 'periodic' | 'reload' = 'manual',
    opts: { allowWhileDisconnected?: boolean } = {},
  ): Promise<PlatformLlmView> {
    if (this.disposed) return this.view();
    if (!this.options.platform.platformSessionExists()) {
      await this.clearForLogout();
      return this.view();
    }
    // D/localMode 下只允许显式恢复流程重拉配置；unavailable+localMode 仍允许例行刷新自动恢复。
    if (!opts.allowWhileDisconnected && (this.state === 'D' || (this.localMode && this.state !== 'unavailable')) && source !== 'reload') {
      return this.view();
    }
    if (this.refreshPromise && source !== 'reload' && !opts.allowWhileDisconnected) return this.refreshPromise;
    const generation = this.opGeneration;
    const task = (async () => {
      const platform = this.options.platform;
      const status = platform.status();
      const gatewayBaseUrl = status.gatewayBaseUrl?.trim() ?? '';
      if (!gatewayBaseUrl) {
        // policy.gateway_base_url 空 → B（不发请求也能判定）。
        if (generation === this.opGeneration) this.setB();
        return this.view();
      }
      const base = status.baseUrl?.trim().replace(/\/+$/, '');
      const ticket = platform.ticket();
      if (!base || !ticket) {
        if (generation === this.opGeneration) this.applyRefreshFailure('config_unavailable', '配置暂不可用，重试');
        return this.view();
      }
      const outcome = await this.sendPlatform(`${base}/api/v1/client/llm`, {
        method: 'GET',
        authToken: ticket,
        timeoutMs: this.requestTimeoutMs,
      });
      if (generation !== this.opGeneration) return this.view();
      if (outcome.kind !== 'ok') {
        this.applyRefreshFailure('config_unavailable', '配置暂不可用，重试', {
          status: outcome.status,
          code: outcome.code ?? 'config_unavailable',
          requestId: outcome.requestId,
        });
        return this.view();
      }
      const envelope = obj(outcome.json);
      const code = Number(envelope?.code);
      const message = typeof envelope?.message === 'string' ? envelope.message : '';
      if (outcome.status === 401 || code === 112) {
        this.options.log?.('warn', 'platform_llm_refresh_failed', {
          status: outcome.status,
          code: outcome.status === 401 ? '401' : '112',
          requestId: outcome.requestId,
        });
        const reason = obj(envelope?.data)?.reason === 'revoked' ? 'revoked' : 'expired';
        await platform.handleAuthFailure(reason);
        await this.clearForLogout();
        return this.view();
      }
      if (code === 108 || (outcome.status === 403 && message.includes('desktop_key_revoked'))) {
        this.options.log?.('warn', 'platform_llm_refresh_failed', {
          status: outcome.status,
          code: code === 108 ? '108' : String(outcome.status),
          requestId: outcome.requestId,
        });
        await this.deleteStoredKey();
        this.key = null;
        this.config = null;
        this.owner = undefined;
        this.setUnavailable('desktop_key_revoked', '平台模型 Key 已失效，请联系管理员重新签发或轮换');
        return this.view();
      }
      if (code === 103 && message.includes('client_api_key_decrypt_failed')) {
        this.options.log?.('warn', 'platform_llm_refresh_failed', {
          status: outcome.status,
          code: '103',
          requestId: outcome.requestId,
        });
        await this.deleteStoredKey();
        this.key = null;
        this.config = null;
        this.owner = undefined;
        this.setUnavailable('client_api_key_decrypt_failed', '平台模型 Key 解密失败，请重新登录或联系管理员');
        return this.view();
      }
      if (code === 113) {
        this.setB();
        return this.view();
      }
      if (code !== 0) {
        this.applyRefreshFailure(
          Number.isFinite(code) && code !== 0 ? `platform_code_${code}` : 'config_unavailable',
          '配置暂不可用，重试',
          {
            status: outcome.status,
            code: Number.isFinite(code) && code !== 0 ? String(code) : 'config_unavailable',
            requestId: outcome.requestId,
          },
        );
        return this.view();
      }
      const parsed = parseClientLlmPayload(envelope?.data);
      if (!parsed || !parsed.baseUrl || !parsed.model) {
        this.setB();
        return this.view();
      }
      // 契约 P1：mode 必须是 gateway；旧 direct/未知 mode 不得静默当 A。
      if (parsed.mode !== undefined && parsed.mode !== 'gateway') {
        this.applyRefreshFailure('unsupported_mode', '配置暂不可用，重试', {
          status: outcome.status, code: 'unsupported_mode', requestId: outcome.requestId,
        });
        return this.view();
      }
      if (parsed.wire !== 'openai-completions') {
        this.applyRefreshFailure('unsupported_wire', '配置暂不可用，重试', {
          status: outcome.status, code: 'unsupported_wire', requestId: outcome.requestId,
        });
        return this.view();
      }
      if (parsed.tokenSource === 'api_key' && !parsed.key) {
        this.applyRefreshFailure('invalid_llm_config', '配置暂不可用，重试', {
          status: outcome.status, code: 'invalid_llm_config', requestId: outcome.requestId,
        });
        return this.view();
      }
      const owner = this.currentOwnerKey();
      if (!owner) {
        this.applyRefreshFailure('config_unavailable', '配置暂不可用，重试', {
          status: outcome.status, code: 'config_unavailable', requestId: outcome.requestId,
        });
        return this.view();
      }
      if (parsed.tokenSource === 'api_key' && parsed.key) {
        await this.storeKey(parsed.key, owner);
      } else {
        await this.deleteStoredKey();
        this.key = null;
        this.owner = owner;
      }
      const hadConfig = this.config !== null;
      const wasDisconnected = this.state === 'D' || this.localMode;
      this.config = {
        ...(parsed.mode ? { mode: parsed.mode } : {}),
        baseUrl: parsed.baseUrl,
        model: parsed.model,
        contextWindow: parsed.contextWindow,
        capabilities: parsed.capabilities,
        capabilitiesDeclared: parsed.capabilitiesDeclared,
        wire: 'openai-completions',
        tokenSource: parsed.tokenSource,
      };
      this.owner = owner;
      this.state = 'A';
      this.error = undefined;
      this.localMode = false;
      this.pingFailures = 0;
      this.pingSuccesses = 0;
      if (wasDisconnected) this.recoverySeq += 1;
      this.emit();
      this.armProbe(this.healthIntervalMs);
      this.armRefreshTimer();
      this.options.log?.('info', 'platform_llm_config_loaded', {
        source,
        tokenSource: parsed.tokenSource,
        hasModel: Boolean(parsed.model),
        http: isHttpBaseUrl(parsed.baseUrl),
        hadConfig,
        model: parsed.model,
        capabilities: [...parsed.capabilities],
        capabilitiesDeclared: parsed.capabilitiesDeclared,
        baseUrlOrigin: normalizeOrigin(parsed.baseUrl),
        mode: parsed.mode ?? null,
        wire: this.config.wire,
      });
      return this.view();
    })();
    this.refreshPromise = task;
    try {
      return await task;
    } finally {
      if (this.refreshPromise === task) this.refreshPromise = null;
    }
  }

  // ── 网关调用支持（本地 proxy / Pi runtime）───────────────────────────────

  /** Pi 子进程拿到的 loopback 一次性 token（不是平台 Key）。 */
  proxyToken(): string {
    return this.proxyTokenValue;
  }

  /**
   * A 态平台 provider 配置（给 Pi models.json 用）：baseUrl 指向本地 loopback proxy，
   * 平台 Key 只留在 Main 进程，绝不写进 models.json 或交给子进程。
   */
  async proxyProvider(): Promise<{
    id: string;
    baseUrl: string;
    token: string;
    model: string;
    contextWindow: number;
    capabilities: PlatformLlmCapability[];
    capabilitiesDeclared: boolean;
    tokenSource: PlatformLlmTokenSource;
  } | null> {
    // A/D/unavailable 且非 localMode 都保留 loopback provider：D/unavailable 下请求由 proxy 回 503，
    // 而不是把 provider 从 models.json 删掉导致 Pi 报 unknown model。
    if (!this.config || this.localMode) return null;
    if (this.state !== 'A' && this.state !== 'D' && this.state !== 'unavailable') return null;
    if (!this.proxy) {
      const token = this.proxyTokenValue;
      let createdProxy: LocalPlatformGatewayProxy | null = null;
      const proxy: LocalPlatformGatewayProxy = new LocalPlatformGatewayProxy({
        // 退场后 this.proxy 不再指向该 listener -> expectedToken 为 null，旧 token 立即失效。
        authToken: (): string | null => (createdProxy && this.proxy === createdProxy ? token : null),
        credential: async () => {
          const cred = await this.gatewayCredential();
          return cred ? { baseUrl: cred.baseUrl, bearer: cred.bearer } : null;
        },
        onInvalidApiKey: async () => {
          const cred = await this.reloadAfterInvalidApiKey();
          return cred ? { baseUrl: cred.baseUrl, bearer: cred.bearer } : null;
        },
        onSessionInvalid: (code) => this.onGatewaySessionInvalid(code),
        onModelNotConfigured: () => this.onGatewayModelNotConfigured(),
        fetchImpl: this.fetchImpl,
        ...(this.options.log ? { log: this.options.log } : {}),
      });
      createdProxy = proxy;
      this.proxy = proxy;
    }
    const activeProxy = this.proxy;
    if (!activeProxy) return null;
    const origin = await activeProxy.ensureStarted();
    return {
      id: PLATFORM_PROVIDER_ID,
      baseUrl: `${origin}/api/v1/llm/v1`,
      token: this.proxyTokenValue,
      model: this.config.model,
      contextWindow: this.config.contextWindow,
      capabilities: [...this.config.capabilities],
      capabilitiesDeclared: this.config.capabilitiesDeclared,
      tokenSource: this.config.tokenSource,
    };
  }

  async gatewayCredential(): Promise<GatewayCredential | null> {
    if (this.state !== 'A' || this.localMode || !this.config) return null;
    const owner = this.currentOwnerKey();
    if (!owner || (this.owner && owner !== this.owner)) {
      await this.deleteStoredKey();
      this.key = null;
      return null;
    }
    if (this.config.tokenSource === 'api_key') {
      if (!this.key || this.owner !== owner) {
        const stored = await this.readStoredKey(owner);
        if (!stored) return null;
        this.key = stored;
        this.owner = owner;
      }
      if (!this.key) return null;
      return { baseUrl: this.config.baseUrl, tokenSource: 'api_key', bearer: this.key };
    }
    const ticket = this.options.platform.ticket();
    if (!ticket) return null;
    return { baseUrl: this.config.baseUrl, tokenSource: 'session', bearer: ticket };
  }

  /**
   * 网关 401 invalid_api_key：用会话重拉 `/client/llm` **一次** → 返回新凭据。
   * 不改 D、不切本地、不登出；刷新失败或已回 C 时返回 null，由调用方如实报错。
   */
  async reloadAfterInvalidApiKey(): Promise<GatewayCredential | null> {
    if (this.reloadPromise) return this.reloadPromise;
    const task = (async () => {
      const generation = this.opGeneration;
      const beforeState = this.state;
      const beforeError = this.error;
      const before = this.key;
      await this.refreshFromPlatform('reload');
      if (generation !== this.opGeneration) return null;
      // 401 invalid_api_key 的刷新遇到网络/5xx：保持 A，不因重领失败自动切本地/判 D。
      if (beforeState === 'A' && this.state === 'unavailable'
        && (this.error?.code === 'config_unavailable' || this.error?.code?.startsWith('platform_code_'))) {
        this.state = 'A';
        this.error = beforeError;
        // BLOCK-9：setUnavailable() 已取消 ping 探活，恢复 A 后必须重新 armProbe。
        this.armProbe(this.healthIntervalMs);
        this.emit();
        return null;
      }
      if (this.state !== 'A' || !this.config) return null;
      const cred = await this.gatewayCredential();
      if (!cred) return null;
      // 契约语义是「换 Key 重试原请求一次」：哪怕服务端返回同一把 active Key 也重试一次。
      void before;
      return cred;
    })();
    this.reloadPromise = task;
    try {
      return await task;
    } finally {
      if (this.reloadPromise === task) this.reloadPromise = null;
    }
  }

  async onGatewaySessionInvalid(code: string): Promise<void> {
    await this.options.platform.handleAuthFailure(code === 'session_revoked' ? 'revoked' : 'expired');
    await this.clearForLogout();
  }

  onGatewayModelNotConfigured(): void {
    if (this.state === 'C') return;
    this.setB();
  }

  // ── ping 探活（主站 baseUrl，匿名，2s 超时，单飞）───────────────────────

  private armProbe(delayMs: number): void {
    if (this.disposed) return;
    this.cancelProbeTimer();
    if (this.state !== 'A' && this.state !== 'D') return;
    if (!this.options.platform.platformSessionExists()) return;
    if (this.state === 'A' && this.localMode) return;
    this.probeTimer = this.scheduler.setTimeout(() => {
      this.probeTimer = null;
      void this.probeNow();
    }, delayMs);
  }

  private cancelProbeTimer(): void {
    this.probeTimer?.cancel();
    this.probeTimer = null;
  }

  private canProbe(): boolean {
    const platform = this.options.platform;
    if (!platform.platformSessionExists()) return false;
    if (this.state !== 'A' && this.state !== 'D') return false;
    const base = platform.status().baseUrl?.trim();
    return Boolean(base);
  }

  async probeNow(): Promise<boolean> {
    if (this.probePromise) return this.probePromise;
    if (!this.canProbe()) return false;
    const task = (async () => {
      const platform = this.options.platform;
      const base = platform.status().baseUrl.trim().replace(/\/+$/, '');
      const controller = new AbortController();
      const timer = this.scheduler.setTimeout(() => controller.abort(), this.pingTimeoutMs);
      let alive = false;
      try {
        const response = await this.fetchImpl(`${base}/api/v1/client/ping`, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'x-client-version': this.options.clientVersion ?? '0.0.0',
          },
          signal: controller.signal,
          redirect: 'manual',
        });
        alive = response.status === 200 || response.status === 204;
        // 200/204 都算活，不消费 body。
        try { await response.body?.cancel(); } catch { /* ignore */ }
      } catch {
        alive = false;
      } finally {
        timer.cancel();
      }
      if (this.disposed) return alive;
      if (this.state === 'A' && !this.localMode) {
        if (alive) {
          this.pingFailures = 0;
          this.armProbe(this.healthIntervalMs);
          return true;
        }
        this.pingFailures += 1;
        if (this.pingFailures >= 2) {
          this.enterDisconnected();
          return false;
        }
        this.armProbe(this.pingFailGapMs);
        return false;
      }
      if (this.state === 'D') {
        if (alive) {
          this.pingSuccesses += 1;
          if (this.pingSuccesses >= 2) {
            await this.recoverFromDisconnect();
            return true;
          }
          this.armProbe(this.recoveryIntervalMs);
          return true;
        }
        this.pingSuccesses = 0;
        this.armProbe(this.recoveryIntervalMs);
        return false;
      }
      return alive;
    })();
    this.probePromise = task;
    try {
      return await task;
    } finally {
      if (this.probePromise === task) this.probePromise = null;
    }
  }

  // ── 用户操作 ────────────────────────────────────────────────────────────

  /** 用户点「重试」：D 态直接重探；其他已登录态重拉 bootstrap + `/client/llm`。 */
  async retry(): Promise<{ ok: boolean }> {
    if (!this.options.platform.platformSessionExists()) {
      await this.clearForLogout();
      return { ok: false };
    }
    if (this.state === 'D') {
      this.pingFailures = 0;
      this.pingSuccesses = 0;
      const alive = await this.probeNow();
      if (!alive) return { ok: false };
      // §13.2：用户点重试也要重拉 bootstrap + `/client/llm`，不能只靠旧缓存回 A。
      if ((this.state as PlatformLlmState) === 'D' || this.localMode) {
        this.pingSuccesses = 0;
        await this.recoverFromDisconnect(true);
      }
      const after = this.view();
      return { ok: after.state === 'A' || after.state === 'B' };
    }
    const result = await this.options.platform.bootstrap();
    if (result === 'auth' || result === 'no-session') {
      await this.clearForLogout();
      return { ok: false };
    }
    const view = await this.refreshFromPlatform('manual');
    return { ok: view.state === 'A' || view.state === 'B' };
  }

  /** D/B 态用户手动选择「配置本地模型」：进入本地模式（不自动切回，靠 30s 恢复探活）。 */
  async useLocalModel(): Promise<{ ok: boolean; error?: string }> {
    if (this.localFallback() === 'off') return { ok: false };
    if (!this.options.platform.platformSessionExists()) return { ok: false };
    if (this.state === 'C') return { ok: false };
    // A 态 IPC 不得强行切本地。
    if (this.state === 'A') return { ok: false, error: LOCAL_MODE_UNAVAILABLE_IN_A_MESSAGE };
    // B(on) 本来就允许直接使用本地配置，无需特别 localMode；D 需手动选本地以避免自动切本地。
    if (this.state === 'B') return { ok: true };
    // unavailable 下手动选本地进入 localMode（不静默切本地）；保留 5 分钟刷新自动恢复。
    if (this.state === 'unavailable') {
      this.localMode = true;
      this.armRefreshTimer();
      this.emit();
      return { ok: true };
    }
    this.localMode = true;
    this.cancelRefreshTimer();
    this.emit();
    if (this.state === 'D') this.armProbe(this.recoveryIntervalMs);
    return { ok: true };
  }

  /** 供设置页/诊断：当前是否处于平台网关 A 态（不含 Key）。 */
  isActive(): boolean {
    return this.state === 'A' && !this.localMode;
  }
}
