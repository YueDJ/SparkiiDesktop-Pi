/**
 * 平台登录会话（Main 进程）。
 *
 * 这个模块是「票不出 Main」的唯一出口：票只在这里读、且只交给平台 HTTP 请求。
 * renderer 永远只拿到 {@link PlatformStatusView} 派生视图（设计 v1.2 §3.3）。
 *
 * 状态机（§4.4）：`loggedOut / probing / live / degraded / expired / revoked`。
 * 三个「未登录」值只差动作与文案：`revoked` 额外进入「只许用户点击触发」模式，
 * `degraded` 保留票、绝不降级（与 112 是两套代码）。
 *
 * 不 import electron：keyring / fetch / 时钟 / 日志全部注入，单测可跑完整状态机。
 */

import { constants, createPublicKey, publicEncrypt, randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import type {
  PlatformLlmView,
  PlatformLocalFallback,
  PlatformLoginResult,
  PlatformStatusView,
} from '../preload/api-types.js';
import { loadSettings, updateSettings, type AppSettings } from './settings.js';
import { pruneStaleRagBindings } from './rag-settings.js';
import type { BootstrapContractSlice } from '../../shared/contract-review/types-config.js';
import { contractUserKey } from './contract-review/config-cache.js';
import { parseBootstrapContractSlice } from '../../shared/contract-review/config/platform-adapter.js';
import {
  isValidPlatformUserId, normalizeUserIdBinding, resolveAccount as resolveRadarAccount, ticketFingerprint,
  type PlatformUserIdBinding, type RadarAccountResolution,
} from './tender-radar-account.js';

export type PlatformState = PlatformStatusView['state'];

/** keyring 的最小面（`Keyring` 直接满足；测试用内存实现）。 */
export interface PlatformSecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
  isEncryptionAvailable?(): boolean;
}

export const PLATFORM_SESSION_KEY = 'platform-session';
export const DEVICE_ID_KEY = 'device-id';

/** 票 + 会话标识，只在 keyring 与内存里存在。 */
interface StoredSession {
  version: 1;
  token: string;
  sessionId?: string;
  expiresAt?: string;
  baseUrl: string;
  email?: string;
}

interface BootstrapModel {
  contractVersion?: string;
  server: { baseUrl?: string; apiPrefix?: string; radarPrefix?: string };
  user: { id?: string; displayName?: string; email?: string; roles: string[] };
  tenant: {
    datasets: Array<{ id: string; name: string; docCount: number }>;
    features: Record<string, unknown>;
    /** 平台知识库部分读取失败（如 DB/ACL 抖动）：datasets 为空不代表真的没有库，不能据此清本地绑定。 */
    partial: boolean;
    /** 原始 tenant.partial（只作合同审核 bootstrap 失败态判定，不混入缺 knowledge_datasets）。 */
    contractPartial: boolean;
    /** 合同审核 bootstrap 切片（features.contractReview / app_configs.contract_review / roles）。 */
    contractSlice: BootstrapContractSlice;
  };
  session: { sessionId?: string; expiresAt?: string };
  policy: Record<string, unknown>;
  /** `policy.gateway_base_url`：契约已下发。空/缺省 = 平台不提供模型路由，客户端回落本地手配。 */
  gatewayBaseUrl?: string;
  /** `policy.local_fallback`：仅策略位，缺失按 `on`；只约束已登录态 B/D，C 不受约束。 */
  localFallback: PlatformLocalFallback;
}

type ProbeKind = 'ok' | 'unsupported' | 'network';
interface ProbeEntry { kind: ProbeKind; at: number; pem?: string }

export type PlatformAuditEvent =
  | { action: 'client_login_success'; detail: Record<string, string> }
  | { action: 'client_login_failed'; detail: Record<string, string> }
  | { action: 'client_session_revoked'; detail: Record<string, string> }
  | { action: 'legacy_credentials_superseded'; detail: Record<string, string> }
  | { action: 'legacy_credentials_purged'; detail: Record<string, string> }
  | { action: 'platform_managed_set'; detail: Record<string, string> }
  | { action: 'platform_managed_cleared'; detail: Record<string, string> };

export interface PlatformAccountChange {
  reason: 'login' | 'bootstrap' | 'logout' | 'auth_failure';
  previousAccountKey?: string;
  nextAccountKey?: string;
  state: 'confirmed' | 'unconfirmed' | 'local';
}

export interface PlatformSessionOptions {
  dataDir: string;
  secrets: PlatformSecretStore;
  clientVersion: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  deviceName?: string;
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  onStatus?: (status: PlatformStatusView) => void;
  onAudit?: (event: PlatformAuditEvent) => void;
  /** bootstrap 更新且包含合同审核切片（app_configs / features / partial / roles）。 */
  onBootstrapChanged?: (slice: BootstrapContractSlice, userKey: string) => void;
  /** 登出 / 401·112 失效 / 换账号：通知上层清理 prevUserKey 的配置缓存。 */
  onAuthOrLogout?: (prevUserKey?: string) => void;
  /** Radar account generation/binding changes (login/switch/logout/auth failure). */
  onAccountChanged?: (change: PlatformAccountChange) => void | Promise<void>;
  /** Called after a confirmed account is established (login/bootstrap/retry) so capabilities can be probed. */
  onAccountConfirmed?: (accountKey: string) => void | Promise<void>;
  /** 旧连接 superseded 事务第 ② 步：把 external-services/*.json 置 disabled。 */
  disableLegacyServices?: () => Promise<void>;
  /** 第 ③ 步：清掉内存里的旧地址 / 旧凭据引用。 */
  clearLegacyRuntimeRefs?: () => void;
  /** 30 天清理：删除旧 keyring 条目与 external-services 里的旧凭据。 */
  purgeLegacySecrets?: () => Promise<void>;
  /** 清扫失败必须可见：写 error-store（30 天保留），并在设置 → 诊断里出现。 */
  registerError?: (rec: { message: string; source: string }) => void;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
}

const UNSUPPORTED_TTL_MS = 10 * 60_000;
const SUPERSEDED_TTL_MS = 30 * 24 * 60 * 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RawResponse {
  status: number;
  headers: Headers;
  json: unknown;
}

type RequestOutcome =
  | { ok: true; response: RawResponse }
  | { ok: false; kind: 'network' | 'server' | 'aborted' };

interface Envelope {
  code?: unknown;
  data?: unknown;
  message?: unknown;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function str(value: unknown, max = 4096): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

/** 只接受 http(s) 且无 userinfo / query / hash 的部署地址。 */
export function normalizePlatformBaseUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** 登录 body 的密码：`base64(RSA_PKCS1v15(base64(明文)))`（契约 §4，双层 base64）。 */
export function encryptLoginPassword(pem: string, password: string): string {
  const key = createPublicKey(pem);
  const inner = Buffer.from(password, 'utf8').toString('base64');
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(inner, 'utf8')).toString('base64');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** server.base_url 必须是纯 origin（scheme + host + port）；带路径时只保留 origin。 */
function platformOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * 平台模式下知识库请求的失败归类。两套信封各写各的：
 *  · 平台信封只认 data.reason=client_access_disabled（不是会话失效，不清票、不提示重登）；
 *  · 401 / 112 才走会话失效序列；
 *  · 5xx / 传输失败只报「无法连接平台」。
 */
export function platformKnowledgeFailure(
  error: unknown,
  platform: {
    platformSessionExists(): boolean;
    noteAccessDisabled(): void;
    handleAuthFailure(reason: 'expired' | 'revoked'): Promise<void> | void;
  },
): { code: string; message: string } | null {
  if (!platform.platformSessionExists()) return null;
  const rec = (error ?? {}) as { code?: string; status?: number; remoteCode?: number; remoteReason?: string };
  if (rec.remoteReason === 'client_access_disabled') {
    platform.noteAccessDisabled();
    return { code: 'PLATFORM_ACCESS_DISABLED', message: '该部署未开放客户端接入' };
  }
  if (rec.status === 401 || rec.remoteCode === 112 || rec.remoteCode === 401) {
    // 112 的 data.reason 决定下一步动作：设备被注销时要说「该设备已被注销」，
    // 登录过期才说「登录已失效」。两者都返回同一个工具错误码（契约单轨），
    // 但状态机必须分开落，否则界面会把用户引到错误的路。
    const reason = rec.remoteReason === 'revoked' ? 'revoked' : 'expired';
    void platform.handleAuthFailure(reason);
    return {
      code: 'PLATFORM_SESSION_EXPIRED',
      message: reason === 'revoked' ? '该设备已被注销，请重新登录' : '平台登录已失效，请重新登录',
    };
  }
  if ((typeof rec.status === 'number' && rec.status >= 500) || rec.code === 'CONNECTOR_IO') {
    return { code: 'PLATFORM_UNREACHABLE', message: '无法连接平台，请稍后重试' };
  }
  return null;
}

export class PlatformSession {
  private state: PlatformState = 'loggedOut';
  private stored: StoredSession | null = null;
  private model: BootstrapModel | null = null;
  private firstRun = false;
  private blocked: 'version' | 'unsupported' | 'access' | null = null;
  private requiredVersion: string | undefined;
  private notice: PlatformStatusView['notice'];
  private failure: PlatformStatusView['failure'];
  private revokedAt: string | undefined;
  private deviceId: string | undefined;
  private readonly probeCache = new Map<string, ProbeEntry>();
  private readonly listeners = new Set<(status: PlatformStatusView) => void>();
  private readonly running = new Set<AbortController>();
  private cleanupFailure: string | undefined;
  private lastRequestId: string | undefined;
  /** 平台模型状态机只读视图（由平台模型控制器写入；不含 Key/票）。 */
  private platformLlm: PlatformLlmView | undefined;
  /** 旧连接迁移的串行尾：每个触发点各尝试一次，但不并排跑两个迁移。 */
  private supersedeTail: Promise<void> = Promise.resolve();
  /** 最近一次 bootstrap 是否成功：触发点③只看「非 ok → ok」的转换。 */
  private lastBootstrapOk = false;
  /** fire-and-forget 的完成点：见 {@link whenIdle}。 */
  private readonly background = new Set<Promise<void>>();
  /** 后台任务代数：等待期间新接入的任务也要等，用它判断集合有没有变过。 */
  private idleEpoch = 0;
  private persistedBaseUrl = '';
  private persistedEmail: string | undefined;
  private persistedUserId: string | undefined;
  private persistedUserIdBinding: PlatformUserIdBinding | undefined;
  private authGeneration = 0;
  private modelGeneration = -1;
  /** 托管标记：票被清也不丢（expired/revoked/登录回滚），只由用户显式登出并确认后删。 */
  private managedSince: string | undefined;
  private managedSaveFailed = false;
  private abortGeneration = 0;
  private persistedTicket = true;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly probeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly deviceName: string;

  constructor(private readonly options: PlatformSessionOptions) {
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.deviceName = options.deviceName ?? defaultDeviceName();
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────

  /** 同步读本机状态，不发网络。窗口 ready 后调用一次。 */
  async init(): Promise<PlatformStatusView> {
    const settings = await loadSettings(this.options.dataDir);
    this.firstRun = settings.platform === undefined;
    this.persistedBaseUrl = settings.platform?.baseUrl ?? '';
    this.persistedEmail = settings.platform?.email;
    this.persistedUserId = typeof settings.platform?.userId === 'string' ? settings.platform.userId : undefined;
    this.persistedUserIdBinding = normalizeUserIdBinding(settings.platform?.userIdBinding);
    this.authGeneration = this.persistedUserIdBinding?.generation ?? 0;
    this.revokedAt = settings.platform?.revoked?.at;
    this.managedSince = settings.legacy?.managedSince;
    this.stored = await this.readStored();
    this.state = this.stored?.token ? 'probing' : 'loggedOut';
    // 设备 ID 在首启生成并落 keyring（不是凭据，但不可搬运）；换机/拷贝数据目录后解不开时会换新。
    this.deviceId = (await this.ensureDeviceId()) ?? undefined;
    // 30 天清理只在启动跑；失败不影响启动，但必须留痕。
    // 这里 await 只为了“启动状态可判定”（测试与诊断都要求 purgedAt 已落盘），
    // 真正的耗时只发生在过期后的一次性清理。
    await this.cleanupLegacy().catch((error) => this.reportCleanupFailure(error));
    // 触发点②（§2.4）：上次登录后迁移可能因网络/权限失败，每次启动补做一次。
    // 未登录时不迁移（内部自查），否则会把从没连过平台的人的本地连接停掉。
    this.trackBackground(this.supersedeLegacyIfNeeded('startup'), 'startup-migration');
    return this.status();
  }

  /** 启动后台探测：有票直接 bootstrap，**不 await 在启动路径上**。 */
  start(): void {
    if (!this.stored?.token) return;
    this.trackBackground(this.bootstrap(), 'startup-bootstrap');
  }

  /**
   * 等**已经发起**的后台工作全部结束：启动探测、旧连接迁移（启动 / bootstrap 转换）、
   * 托管标记写入。
   *
   * 这不是「多等一会儿」：它等的是那些 fire-and-forget 调用自己返回的 promise，
   * 所以先后关系是确定的。产品路径不需要调用它，迁移仍然不阻塞 `init()` / `bootstrap()`；
   * 需要确定完成点的只有测试与诊断。
   */
  async whenIdle(): Promise<void> {
    for (;;) {
      const epoch = this.idleEpoch;
      await Promise.all(this.background);
      // 等待期间可能又接入了新的后台任务（例如 bootstrap 成功后又触发迁移）：再等一轮。
      if (epoch === this.idleEpoch) return;
    }
  }

  /** 登记 fire-and-forget 任务；失败不静默，但也不向调用方抛出。 */
  private trackBackground(task: Promise<unknown>, what: string): void {
    this.idleEpoch += 1;
    const settled = task.then(
      () => undefined,
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.options.log?.('error', 'background task failed', { error: message, task: what });
      },
    );
    this.background.add(settled);
    void settled.then(() => { this.background.delete(settled); });
  }

  status(): PlatformStatusView {
    return {
      state: this.state,
      baseUrl: this.model?.server.baseUrl ?? this.persistedBaseUrl,
      ...(this.model?.user.displayName ? { displayName: this.model.user.displayName } : {}),
      ...(this.model?.user.email ?? this.persistedEmail
        ? { email: this.model?.user.email ?? this.persistedEmail }
        : {}),
      source: this.model ? 'platform' : 'local',
      ...(this.model?.session.expiresAt ?? this.stored?.expiresAt
        ? { expiresAt: this.model?.session.expiresAt ?? this.stored?.expiresAt }
        : {}),
      features: { tenderRadar: this.model?.tenant.features.tenderRadar === true },
      // 模型路由：契约已下发 `gateway_base_url`；空串表示本期不提供，界面据此回落本机配置。
      ...(this.model?.gatewayBaseUrl ? { gatewayBaseUrl: this.model.gatewayBaseUrl } : {}),
      localFallback: this.model?.localFallback ?? 'on',
      ...(this.platformLlm ? { platformLlm: this.platformLlm } : {}),
      datasets: this.model?.tenant.datasets.map((item) => ({ ...item })) ?? [],
      knowledgePartial: this.model?.tenant.partial === true,
      firstRun: this.firstRun,
      ...(this.blocked ? { blocked: this.blocked } : {}),
      ...(this.requiredVersion ? { requiredVersion: this.requiredVersion } : {}),
      ...(this.notice ? { notice: this.notice } : {}),
      ...(this.failure ? { failure: this.failure } : {}),
      remembered: this.persistedTicket && this.options.secrets.isEncryptionAvailable?.() !== false,
      ...(this.deviceName ? { deviceName: this.deviceName } : {}),
      ...(this.revokedAt ? { revokedAt: this.revokedAt } : {}),
      // 托管 ≠ 可登录：票清了但托管标记还在时，界面仍不给手填入口（B3）。
      managed: this.managedByPlatform(),
      ...(this.managedSince ? { managedSince: this.managedSince } : {}),
      ...(this.managedSaveFailed ? { managedSaveFailed: true } : {}),
      // 只读角色列表（bootstrap user.roles）；供界面判断管理员入口可见性，Main 仍独立校验。
      roles: this.model ? [...this.model.user.roles] : [],
    };
  }

  /** 平台模型控制器写入派生视图；状态事件仍走同一 emit，不暴露票/Key。 */
  setPlatformLlm(view: PlatformLlmView | undefined): void {
    this.platformLlm = view;
    this.emit();
  }

  /**
   * 平台密钥代际绑定的账号标识（非秘密）：origin + 已确认账号（或票指纹）。
   * 多账号切换时用于拒绝跨账号复用旧 `platform.llmKey`。
   */
  secretAccountKey(): string | undefined {
    if (!this.stored?.token) return undefined;
    const origin = platformOrigin(this.stored.baseUrl) ?? platformOrigin(this.persistedBaseUrl) ?? '';
    const confirmed = this.currentConfirmedAccountKey();
    return `${origin}|${confirmed ?? ticketFingerprint(this.stored.token)}`;
  }

  /** 供设置 → 诊断使用：清理失败的可见载体（不静默）。 */
  diagnostics(): { legacyCleanupFailure?: string; lastRequestId?: string; managedSince?: string; managedSaveFailed?: boolean } {
    return {
      ...(this.cleanupFailure ? { legacyCleanupFailure: this.cleanupFailure } : {}),
      // 报障时用它对服务端日志；界面先不展示。
      ...(this.lastRequestId ? { lastRequestId: this.lastRequestId } : {}),
      ...(this.managedSince ? { managedSince: this.managedSince } : {}),
      ...(this.managedSaveFailed ? { managedSaveFailed: true } : {}),
    };
  }

  // ── 三个具名谓词（设计 v8 §2.0；不许再出现第四种判断） ────────────────

  /** 票未清即托管（含 expired / revoked / 登录回滚后的无票态）；或已写过持久化标记。 */
  managedByPlatform(): boolean {
    return Boolean(this.managedSince) || this.platformSessionExists();
  }

  /** 旧 Key 取不出来。必须包含托管标记，否则「managedSince=1 + 无票」时三个谓词全 false。 */
  async legacyKeyBlocked(): Promise<boolean> {
    if (this.managedByPlatform()) return true;
    return Boolean((await loadSettings(this.options.dataDir)).legacy?.supersededAt);
  }

  /** `/v1/*` 可用：有票即可（scheme+host 来自 server.base_url，路径是客户端常量 `/v1`）。 */
  platformRoute(): boolean {
    return this.platformSessionExists();
  }

  /**
   * 用户登录时填的平台地址的 origin（scheme+host+port）。
   * 明文 HTTP 例外只认这个 origin：bootstrap 的 server.base_url 必须与它同源，
   * 否则一个被篡改的 bootstrap 就能把客户端引到任意明文地址。
   */
  loginOrigin(): string | null {
    const base = this.stored?.baseUrl ?? this.persistedBaseUrl;
    if (!base) return null;
    try { return new URL(base).origin; } catch { return null; }
  }

  // ── 设置落盘（失败必须可见，不许 .catch(() => undefined)） ─────────────

  /**
   * 写 `settings.json` 并把失败变成可观察事件：日志 + error-store + 状态位。
   * 返回是否成功；登录不会因失败而回滚（票已在 keyring 里）。
   */
  private async persistSettings(
    mutate: Parameters<typeof updateSettings>[1],
    what: string,
  ): Promise<boolean> {
    try {
      await updateSettings(this.options.dataDir, mutate);
      return true;
    } catch (error) {
      this.reportSettingsFailure(what, error);
      return false;
    }
  }

  private reportSettingsFailure(what: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.managedSaveFailed = true;
    this.options.log?.('error', `${what} save failed`, { error: message });
    this.options.registerError?.({
      message: `${what}无法保存：${message}`,
      source: 'platform-session.settings',
    });
    this.emit();
  }

  /** 登录信息（baseUrl / email / lastLoginAt）。失败不改登录结果，但必须留痕。 */
  private async persistPlatformSettings(
    mutate: (current: AppSettings) => AppSettings,
    what: string,
  ): Promise<boolean> {
    return this.persistSettings(mutate, what);
  }

  /**
   * 托管标记（§2.0）：票落地后立即写，不依赖 bootstrap；票被清后仍保留。
   * 只由 `logout({ clearManaged: true })` 显式删除。
   */
  private async ensureManagedSince(source: 'login' | 'bootstrap'): Promise<void> {
    if (this.managedSince) return;
    let written = false;
    const ok = await this.persistSettings((current) => {
      if (current.legacy?.managedSince) return current;
      written = true;
      return {
        ...current,
        legacy: { ...(current.legacy ?? {}), managedSince: iso(this.now()) },
      };
    }, '登录状态');
    if (!ok) return;
    const stored = (await loadSettings(this.options.dataDir)).legacy?.managedSince;
    if (!stored) {
      this.reportSettingsFailure('登录状态', new Error('托管标记未落盘'));
      return;
    }
    this.managedSince = stored;
    this.managedSaveFailed = false;
    if (written) {
      this.options.onAudit?.({ action: 'platform_managed_set', detail: { at: stored, source } });
    }
    this.emit();
  }

  // ── 票存取（唯一出口） ──────────────────────────────────────────────────

  /** 只允许平台 HTTP 与雷达 hub 调用；renderer 没有任何路径能拿到它。 */
  ticket(): string | null {
    return this.stored?.token ?? null;
  }

  /**
   * 仅主进程自动更新器使用：当前平台会话 origin + 登录票（spk_...）。
   * 绝不进入 status() / preload / renderer；登出或换号后立即返回新值或 null。
   */
  updateAuthContext(): { origin: string; ticket: string } | null {
    const ticket = this.stored?.token;
    if (!ticket) return null;
    const base = this.model?.server.baseUrl ?? this.stored?.baseUrl ?? this.persistedBaseUrl;
    if (!base) return null;
    const origin = platformOrigin(base);
    if (!origin) return null;
    return { origin, ticket };
  }

  /** 旧连接闸门：平台票在，旧 Key 就取不出来。 */
  platformSessionExists(): boolean {
    return Boolean(this.stored?.token);
  }

  /** 合同审核 bootstrap 切片（当前模型；未 bootstrap/未登录时为空缺口径）。 */
  contractBootstrapSlice(): BootstrapContractSlice {
    if (!this.model) return { featureEnabled: false, partial: false, roles: [] };
    return cloneContractSlice(this.model.tenant.contractSlice);
  }

  /** bootstrap user.roles（未登录/未 bootstrap 为空）。 */
  contractRoles(): string[] {
    return this.model ? [...this.model.user.roles] : [];
  }

  /** server.base_url（bootstrap 优先，其次已保存/已存票地址）；用于管理员跳转同源校验。 */
  contractServerBaseUrl(): string | null {
    return this.model?.server.baseUrl ?? this.stored?.baseUrl ?? this.persistedBaseUrl ?? null;
  }

  /** 合同配置账号身份（origin + 平台用户主键/邮箱）；不含票。 */
  contractAccount(): { origin: string | null; platformUserId?: string; email?: string } {
    const base = this.model?.server.baseUrl ?? this.stored?.baseUrl ?? this.persistedBaseUrl;
    const origin = base ? platformOrigin(base) : null;
    const platformUserId = this.model?.user.id;
    const email = this.model?.user.email ?? this.stored?.email ?? this.persistedEmail;
    return {
      origin,
      ...(platformUserId ? { platformUserId } : {}),
      ...(email ? { email } : {}),
    };
  }

  contractUserKey(): string {
    const account = this.contractAccount();
    return contractUserKey(account.origin ?? '', {
      ...(account.platformUserId ? { platformUserId: account.platformUserId } : {}),
      ...(account.email ? { email: account.email } : {}),
    });
  }

  private fireAuthOrLogout(prevUserKey: string | undefined): void {
    try {
      this.options.onAuthOrLogout?.(prevUserKey);
    } catch (error) {
      this.options.log?.('warn', 'onAuthOrLogout callback failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private fireBootstrapChanged(): void {
    if (!this.model) return;
    try {
      this.options.onBootstrapChanged?.(
        cloneContractSlice(this.model.tenant.contractSlice),
        this.contractUserKey(),
      );
    } catch (error) {
      this.options.log?.('warn', 'onBootstrapChanged callback failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 平台模式下的知识库连接（地址与凭据都来自 bootstrap / 票）。 */
  knowledgeConnection(): { baseUrl: string; credential: string } | null {
    const ticket = this.stored?.token;
    const baseUrl = this.model?.server.baseUrl ?? this.persistedBaseUrl;
    if (!ticket || !baseUrl) return null;
    // 雷达/知识库都走**同源反代**：scheme+host 取自 server.base_url，路径由客户端常量 `/v1`。
    // 这里只交出纯 origin，避免下发的地址带路径时被拼成 `/api/v1/v1/...`。
    const origin = platformOrigin(baseUrl);
    if (!origin) return null;
    return { baseUrl: origin, credential: ticket };
  }

  /** Radar account identity (§2.3): the single main-process entry point. */
  resolveAccount(): RadarAccountResolution {
    const ticket = this.stored?.token;
    return resolveRadarAccount({
      hasTicket: Boolean(ticket),
      ...(this.model?.user.id ? { modelUserId: this.model.user.id } : {}),
      modelGeneration: this.modelGeneration,
      authGeneration: this.authGeneration,
      ...(this.persistedUserId ? { persistedUserId: this.persistedUserId } : {}),
      ...(this.persistedUserIdBinding ? { persistedBinding: this.persistedUserIdBinding } : {}),
      ...(ticket ? { currentTicketFingerprint: ticketFingerprint(ticket) } : {}),
      ...(this.stored?.sessionId ? { currentSessionId: this.stored.sessionId } : {}),
      loggedOut: !ticket && (this.state === 'loggedOut' || this.state === 'expired' || this.state === 'revoked'),
    });
  }

  private currentConfirmedAccountKey(): string | undefined {
    const resolved = this.resolveAccount();
    return resolved.state === 'confirmed' ? resolved.accountKey : undefined;
  }

  private async fireAccountChanged(reason: PlatformAccountChange['reason'], previousAccountKey?: string): Promise<void> {
    if (!this.options.onAccountChanged) return;
    const resolved = this.resolveAccount();
    const nextAccountKey = resolved.state === 'confirmed' ? resolved.accountKey : undefined;
    // logout/auth_failure must always notify cleanup, even from unconfirmed/local state where no accountKey is known.
    if (reason !== 'logout' && reason !== 'auth_failure' && !previousAccountKey && !nextAccountKey && resolved.state === 'local') return;
    try {
      await this.options.onAccountChanged({
        reason,
        ...(previousAccountKey ? { previousAccountKey } : {}),
        ...(nextAccountKey ? { nextAccountKey } : {}),
        state: resolved.state,
      });
    } catch (error) {
      this.options.log?.('warn', 'onAccountChanged callback failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private fireAccountConfirmed(accountKey: string | undefined): void {
    if (!accountKey || !this.options.onAccountConfirmed) return;
    // Probe capabilities in the background (bounded by the probe's own timeout) so a
    // hung /v1/me can never keep login/bootstrap pending.
    const task = Promise.resolve()
      .then(() => this.options.onAccountConfirmed!(accountKey))
      .then(() => undefined, (error: unknown) => {
        this.options.log?.('warn', 'onAccountConfirmed callback failed', { error: error instanceof Error ? error.message : String(error) });
      });
    this.trackBackground(task, 'radar-capability-probe');
  }

  private async persistIdentityBinding(userId: string | undefined, binding: PlatformUserIdBinding | undefined, what: string): Promise<void> {
    this.persistedUserId = userId;
    this.persistedUserIdBinding = binding;
    await this.persistPlatformSettings((current) => {
      const platform = { ...(current.platform ?? {}) };
      if (userId) platform.userId = userId; else delete platform.userId;
      if (binding) platform.userIdBinding = { ...binding }; else delete platform.userIdBinding;
      return { ...current, platform };
    }, what);
  }

  /**
   * Reconcile the persisted userId with the bootstrap model after a successful
   * bootstrap. A missing userId clears the binding (never keeps a stale account);
   * a changed userId increments the generation and fires an account change so
   * the previous account's cloud cache can be cleared.
   */
  private async reconcileBootstrapIdentity(): Promise<void> {
    if (!this.stored?.token) return;
    const rawId = this.model?.user.id;
    const userId = isValidPlatformUserId(rawId) ? rawId : undefined;
    if (this.model && !userId) delete this.model.user.id;
    // The bootstrap model was just replaced: never let level-1 resolve treat the
    // NEW model user as the previous confirmed account. Use the persisted binding.
    this.modelGeneration = -1;
    const fingerprint = ticketFingerprint(this.stored.token);
    const previousKey = this.currentConfirmedAccountKey();
    if (!userId) {
      if (this.persistedUserId || this.persistedUserIdBinding || previousKey) {
        this.authGeneration += 1;
        this.modelGeneration = -1;
        await this.persistIdentityBinding(undefined, undefined, '账号绑定');
        await this.fireAccountChanged('bootstrap', previousKey);
      } else {
        this.modelGeneration = -1;
      }
      return;
    }
    const binding = this.persistedUserIdBinding;
    const matches = this.persistedUserId === userId && binding !== undefined
      && binding.generation === this.authGeneration
      && binding.ticketFingerprint === fingerprint
      && (!binding.sessionId || !this.stored.sessionId || binding.sessionId === this.stored.sessionId);
    if (matches) {
      this.modelGeneration = this.authGeneration;
      this.fireAccountConfirmed(userId);
      return;
    }
    // Same-ticket user mismatch (or a manually edited settings binding): never
    // reuse the previous account's generation.
    const bindingStillCurrent = binding !== undefined
      && binding.generation === this.authGeneration
      && binding.ticketFingerprint === fingerprint;
    if (bindingStillCurrent && this.persistedUserId && this.persistedUserId !== userId) {
      this.authGeneration += 1;
    }
    const generation = this.authGeneration;
    this.modelGeneration = generation;
    await this.persistIdentityBinding(userId, {
      generation,
      ticketFingerprint: fingerprint,
      ...(this.stored.sessionId ? { sessionId: this.stored.sessionId } : {}),
    }, '账号绑定');
    await this.fireAccountChanged('bootstrap', previousKey);
    this.fireAccountConfirmed(userId);
  }

  /** 按平台用户主键判断「是不是我认领的」（不再用 OS 用户名）。 */
  platformUserId(): string | undefined {
    return this.model?.user.id;
  }

  /**
   * 403 `client_access_disabled`：部署的客户端接入开关关闭。它不是会话失效——
   * 票仍然有效，重新登录也永远不会成功（登录端点同样被这个开关挡住）。
   * 表现：云端内容灰显、只留本地能力；已有票保留，恢复开关后无需重登。
   */
  noteAccessDisabled(): void {
    this.failure = undefined;
    if (!this.stored?.token) {
      this.state = 'loggedOut';
      this.blocked = 'access';
      this.notice = undefined;
    } else {
      this.state = 'degraded';
      this.notice = 'access_disabled';
    }
    this.emit();
  }

  accessDisabled(): boolean {
    return this.blocked === 'access' || this.notice === 'access_disabled';
  }

  /**
   * 平台 HTTP 返回 401 / 112 时的唯一入口。顺序是规格的一部分（§3.5）：
   * ① 先落状态 ② abort 票相关请求 ③ 删票与内存配置 ④ 保留地址 / 邮箱
   * ⑤ revoked 写标记并只许用户点击触发 ⑥ 不 reload、不切路由。
   */
  async handleAuthFailure(reason: 'expired' | 'revoked'): Promise<void> {
    const previousSessionId = this.stored?.sessionId ?? this.model?.session.sessionId;
    const previousUserKey = this.stored?.token || this.model ? this.contractUserKey() : undefined;
    const previousAccountKey = this.currentConfirmedAccountKey();
    // ① 先落状态，避免 UI 读到半清空状态。
    this.state = reason === 'revoked' ? 'revoked' : 'expired';
    this.blocked = null;
    this.requiredVersion = undefined;
    this.notice = undefined;
    this.failure = undefined;
    this.emit();
    // ② 只 abort 云端数据请求；本地任务不归这里管。
    this.abortPlatformRequests();
    // ③ 删票与内存配置。
    this.stored = null;
    this.model = null;
    this.authGeneration += 1;
    this.modelGeneration = -1;
    this.persistedUserId = undefined;
    this.persistedUserIdBinding = undefined;
    await this.options.secrets.delete(PLATFORM_SESSION_KEY).catch(() => false);
    // ④ 保留 baseUrl / email；⑤ revoked 写标记；userId 绑定随票清除。托管标记不动（降级≠解除托管）。
    await this.persistSettings((current) => {
      const platform = { ...(current.platform ?? {}) };
      delete platform.userId;
      delete platform.userIdBinding;
      if (reason === 'revoked') {
        platform.revoked = {
          at: iso(this.now()),
          ...(previousSessionId ? { sessionId: previousSessionId } : {}),
        };
        this.revokedAt = platform.revoked.at;
      }
      return { ...current, platform };
    }, '会话状态');
    if (reason === 'revoked') {
      this.options.onAudit?.({
        action: 'client_session_revoked',
        detail: { reason: 'revoked', ...(previousSessionId ? { session_id: previousSessionId } : {}) },
      });
    }
    // ⑥ 不 reload、不切路由。
    this.emit();
    await this.fireAccountChanged('auth_failure', previousAccountKey);
    if (previousUserKey) this.fireAuthOrLogout(previousUserKey);
  }

  // ── 探测 ────────────────────────────────────────────────────────────────

  /**
   * `public_key` 探测：结论只在内存。`unsupported` 10 分钟 TTL；
   * 用户点「登录」时 `force` 跳过缓存（那是「刚让 IT 装了平台」的唯一时机）。
   */
  async probePublicKey(opts: { baseUrl?: string; force?: boolean } = {}): Promise<{ kind: ProbeKind }> {
    const settings = await loadSettings(this.options.dataDir);
    const baseUrl = normalizePlatformBaseUrl(opts.baseUrl ?? settings.platform?.baseUrl ?? '');
    if (!baseUrl) return { kind: 'network' };
    const cached = this.probeCache.get(baseUrl);
    if (!opts.force && cached) {
      if (cached.kind === 'ok') return { kind: 'ok' };
      if (cached.kind === 'unsupported' && this.now() - cached.at < UNSUPPORTED_TTL_MS) return { kind: 'unsupported' };
    }
    const outcome = await this.send(`${baseUrl}/api/v1/client/login/public_key`, {
      method: 'GET',
      baseUrl,
      timeoutMs: this.probeTimeoutMs,
      track: false,
    });
    let kind: ProbeKind;
    let pem: string | undefined;
    if (!outcome.ok) {
      kind = 'network';
    } else if (outcome.response.status === 404 || outcome.response.status === 405 || outcome.response.status === 422) {
      kind = 'unsupported';
    } else if (outcome.response.json === null) {
      // 反代 HTML / 空体：按网络失败处理，不判「平台不支持登录」（§3.7 ①）。
      kind = 'network';
    } else {
      pem = str(object(outcome.response.json)?.pem, 64 * 1024);
      kind = outcome.response.status === 200 && pem ? 'ok' : 'unsupported';
    }
    this.probeCache.set(baseUrl, { kind, at: this.now(), ...(pem ? { pem } : {}) });
    return { kind };
  }

  // ── 登录 ────────────────────────────────────────────────────────────────

  async login(input: { baseUrl: string; email: string; password: string; remember?: boolean }): Promise<PlatformLoginResult> {
    const baseUrl = normalizePlatformBaseUrl(input.baseUrl);
    if (!baseUrl) return { ok: false, code: 'INVALID_URL' };
    const email = input.email.trim();
    if (!email) return { ok: false, code: 'BAD_CREDENTIALS' };

    const probe = await this.probePublicKey({ baseUrl, force: true });
    if (probe.kind === 'unsupported') {
      this.blocked = 'unsupported';
      this.emit();
      return { ok: false, code: 'UNSUPPORTED' };
    }
    if (probe.kind === 'network') return { ok: false, code: 'NETWORK' };
    const pem = this.probeCache.get(baseUrl)?.pem;
    if (!pem) return { ok: false, code: 'NETWORK' };

    let encrypted: string;
    try {
      encrypted = encryptLoginPassword(pem, input.password);
    } catch {
      return { ok: false, code: 'NETWORK' };
    }
    const deviceId = await this.ensureDeviceId();
    const outcome = await this.send(`${baseUrl}/api/v1/client/login`, {
      method: 'POST',
      baseUrl,
      timeoutMs: this.requestTimeoutMs,
      json: {
        email,
        password: encrypted,
        device_name: this.deviceName,
        device_id: deviceId,
        client_version: this.options.clientVersion,
      },
      track: false,
    });
    if (!outcome.ok) {
      if (outcome.kind !== 'aborted') {
        this.options.onAudit?.({ action: 'client_login_failed', detail: { code: 'network' } });
      }
      return { ok: false, code: 'NETWORK' };
    }
    const envelope = object(outcome.response.json) as Envelope | null;
    const code = Number(envelope?.code);
    if (code === 0) {
      const data = object(envelope?.data);
      const token = str(data?.token, 512);
      if (!token) return { ok: false, code: 'UNKNOWN' };
      const sessionId = str(data?.session_id, 128);
      const expiresAt = str(data?.expires_at, 64);
      const user = object(data?.user);
      const hadPreviousSession = Boolean(this.stored?.token || this.model);
      const previousUserKey = hadPreviousSession ? this.contractUserKey() : undefined;
      const previousAccountKey = this.currentConfirmedAccountKey();
      const rawUserId = user?.id;
      const loginUserId = isValidPlatformUserId(rawUserId) ? rawUserId : undefined;
      // N3: a new ticket gets a new auth generation. The old userId binding is
      // cleared/replaced BEFORE the new ticket is written, so a failed bootstrap
      // can never fall back to the previous account.
      this.authGeneration += 1;
      const generation = this.authGeneration;
      this.modelGeneration = -1;
      const nextBinding: PlatformUserIdBinding | undefined = loginUserId
        ? { generation, ticketFingerprint: ticketFingerprint(token), ...(sessionId ? { sessionId } : {}) }
        : undefined;
      this.persistedUserId = loginUserId;
      this.persistedUserIdBinding = nextBinding;
      const stored: StoredSession = {
        version: 1,
        token,
        ...(sessionId ? { sessionId } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        baseUrl,
        email: str(user?.email, 320) ?? email,
      };
      const remember = input.remember !== false;
      await this.persistPlatformSettings((current) => {
        const platform = { ...(current.platform ?? {}) };
        delete platform.revoked;
        delete platform.userId;
        delete platform.userIdBinding;
        if (loginUserId) platform.userId = loginUserId;
        if (nextBinding) platform.userIdBinding = { ...nextBinding };
        return {
          ...current,
          platform: remember
            ? { ...platform, baseUrl, email: stored.email, lastLoginAt: iso(this.now()) }
            // remember:false resets previous remembered platform profile fields (including old email)
            // and keeps only the non-secret identity binding required for account resolution.
            : {
                baseUrl, lastLoginAt: iso(this.now()),
                ...(loginUserId ? { userId: loginUserId } : {}),
                ...(nextBinding ? { userIdBinding: { ...nextBinding } } : {}),
              },
        };
      }, '登录信息');
      if (!(await this.writeStored(stored))) {
        // DPAPI 不可用：票只在本次进程内存里，绝不退化成明文落盘（§3.3 第 6 条）。
        // 登录本身仍然成功，只是不会被记住。
        this.persistedTicket = false;
      }
      this.stored = stored;
      this.model = null;
      this.blocked = null;
      this.requiredVersion = undefined;
      this.notice = undefined;
      this.failure = undefined;
      this.revokedAt = undefined;
      this.firstRun = false;
      this.persistedBaseUrl = baseUrl;
      this.persistedEmail = remember ? stored.email : undefined;
      this.state = 'probing';
      this.emit();
      await this.fireAccountChanged('login', previousAccountKey);
      this.fireAccountConfirmed(this.currentConfirmedAccountKey());
      this.options.onAudit?.({
        action: 'client_login_success',
        detail: { code: '0', ...(sessionId ? { session_id: sessionId } : {}) },
      });
      // 托管标记与票同时落地、不依赖 bootstrap：bootstrap 失败（降级）也要记住
      // 「这台机器已交给平台」，否则降级一发生旧表单与旧 Key 就会复活（B3）。
      await this.ensureManagedSince('login');
      // 票有效即登录成功；bootstrap 失败只影响配置区，不算登录失败（§2.2 第 7 步）。
      // 旧连接迁移是登录的副作用，不是登录前提：失败只记日志，不回滚登录（§2.4）。
      await this.supersedeLegacyIfNeeded('login');
      const bootstrap = await this.bootstrap();
      if (hadPreviousSession && previousUserKey) {
        const nextUserKey = this.contractUserKey();
        if (nextUserKey !== previousUserKey) this.fireAuthOrLogout(previousUserKey);
      }
      return { ok: true, ...(bootstrap === 'ok' ? {} : { bootstrapFailed: true }) };
    }
    const reason = str(object(envelope?.data)?.reason, 64);
    const mapped = mapLoginFailure(code, reason, object(envelope?.data));
    if (code === 403 && reason === 'client_access_disabled') {
      // 登录端点被同一个接入开关挡住：给整页「未开放」，不给可重试的死循环。
      this.noteAccessDisabled();
    }
    this.options.onAudit?.({
      action: 'client_login_failed',
      detail: { code: String(code), ...(reason ? { reason } : {}) },
    });
    if (code === 115) {
      this.blocked = 'version';
      this.requiredVersion = str(object(envelope?.data)?.required_version, 64);
      this.emit();
    }
    return mapped;
  }

  /** 事务失败时不留「服务端有会话、客户端没票」的孤儿行（§6.5 第 3 条）。 */
  private async rollbackLogin(): Promise<void> {
    const token = this.stored?.token;
    const baseUrl = this.stored?.baseUrl;
    const previousAccountKey = this.currentConfirmedAccountKey();
    this.stored = null;
    this.model = null;
    this.authGeneration += 1;
    this.modelGeneration = -1;
    this.persistedUserId = undefined;
    this.persistedUserIdBinding = undefined;
    await this.persistIdentityBinding(undefined, undefined, '登录回滚');
    await this.options.secrets.delete(PLATFORM_SESSION_KEY).catch(() => false);
    if (token && baseUrl) {
      await this.send(`${baseUrl}/api/v1/client/logout`, {
        method: 'POST',
        baseUrl,
        timeoutMs: 5_000,
        authToken: token,
        track: false,
      }).catch(() => undefined);
    }
    this.state = 'loggedOut';
    this.notice = 'server_error';
    this.emit();
    await this.fireAccountChanged('logout', previousAccountKey);
  }

  // ── bootstrap ───────────────────────────────────────────────────────────

  async bootstrap(): Promise<'ok' | 'degraded' | 'auth' | 'blocked' | 'no-session'> {
    // 触发点③只看「非 ok → ok」的转换：先把本轮默认为失败，成功分支再置真。
    const wasOk = this.lastBootstrapOk;
    this.lastBootstrapOk = false;
    if (!this.stored?.token) {
      this.state = 'loggedOut';
      this.emit();
      return 'no-session';
    }
    this.state = 'probing';
    this.emit();
    const outcome = await this.send(`${this.stored.baseUrl}/api/v1/client/bootstrap`, {
      method: 'GET',
      baseUrl: this.stored.baseUrl,
      timeoutMs: this.requestTimeoutMs,
      authToken: this.stored.token,
      track: true,
    });
    if (!outcome.ok) {
      if (outcome.kind === 'aborted') return 'auth';
      this.state = 'degraded';
      this.failure = outcome.kind === 'server' ? 'server' : 'network';
      this.emit();
      return 'degraded';
    }
    const response = outcome.response;
    const envelope = object(response.json) as Envelope | null;
    const code = Number(envelope?.code);
    if (response.status === 401) {
      await this.handleAuthFailure('expired');
      return 'auth';
    }
    if (code === 0) {
      const data = object(envelope?.data);
      if (!data) {
        this.state = 'degraded';
        this.failure = 'server';
        this.emit();
        return 'degraded';
      }
      this.model = parseBootstrap(data, response.headers);
      this.state = 'live';
      this.failure = undefined;
      this.notice = undefined;
      // P07：平台下发的库列表是唯一真相源；但知识库部分降级（partial）时列表不可信，
      // 必须保留本地默认绑定，不能因为一次平台抖动永久清空。
      if (!this.model.tenant.partial) {
        await pruneStaleRagBindings(this.options.dataDir, this.model.tenant.datasets.map((dataset) => dataset.id))
          .catch((error: unknown) => this.options.log?.('warn', 'stale dataset bindings were not pruned', {
            error: error instanceof Error ? error.message : String(error),
          }));
      }
      // 触发点③（§2.4）：bootstrap 从非 ok 转 ok。不能写成「本进程只试一次」，
      // 否则「离线启动、后来网络恢复」永远不会补做迁移。
      this.lastBootstrapOk = true;
      // 触发点③同样不阻塞 bootstrap：登记 promise，测试/诊断用 whenIdle 等它。
      if (!wasOk) this.trackBackground(this.supersedeLegacyIfNeeded('bootstrap'), 'bootstrap-migration');
      // 升级上来的机器：票已在 keyring，但没有托管标记。补写一次（失败可观察）。
      if (!this.managedSince) this.trackBackground(this.ensureManagedSince('bootstrap'), 'bootstrap-managed-since');
      if (this.model.session.expiresAt) {
        this.stored = { ...this.stored, expiresAt: this.model.session.expiresAt };
        await this.writeStored(this.stored).catch(() => undefined);
      }
      await this.reconcileBootstrapIdentity();
      this.emit();
      this.fireBootstrapChanged();
      return 'ok';
    }
    if (code === 112) {
      const reason = str(object(envelope?.data)?.reason, 32) === 'revoked' ? 'revoked' : 'expired';
      await this.handleAuthFailure(reason);
      return 'auth';
    }
    if (code === 115) {
      this.blocked = 'version';
      this.requiredVersion = str(object(envelope?.data)?.required_version, 64);
      this.state = 'expired';
      this.emit();
      return 'blocked';
    }
    if (code === 403) {
      const reason = str(object(envelope?.data)?.reason, 64);
      if (reason === 'account_disabled') {
        await this.handleAuthFailure('expired');
        this.notice = 'account_disabled';
        this.emit();
        return 'blocked';
      }
      // client_access_disabled（或未知 403）：部署闸门，不清票、不提示重新登录。
      this.noteAccessDisabled();
      return 'degraded';
    }
    if (code === 321) {
      this.notice = 'auth_not_active';
      this.state = 'degraded';
      this.emit();
      return 'blocked';
    }
    this.state = 'degraded';
    this.failure = 'server';
    this.emit();
    return 'degraded';
  }

  async retry(): Promise<{ ok: boolean }> {
    return { ok: (await this.bootstrap()) === 'ok' };
  }

  /** 只读刷新：平台数据集来自 bootstrap，绝不在本地建索引或落盘。 */
  async refreshKnowledge(): Promise<{ ok: boolean; error?: string }> {
    if (!this.stored?.token) return { ok: false, error: 'NOT_CONNECTED' };
    if (this.state === 'revoked') return { ok: false, error: 'SESSION_REVOKED' };
    const result = await this.bootstrap();
    if (result === 'ok') return { ok: true };
    // 刷新的失败理由不止「网络」与「过期」两种。接入关闭是部署闸门、设备注销是管理员动作，
    // 三者的下一步动作不同，报错文案也必须不同：混成 PLATFORM_UNREACHABLE 时界面会一边写
    // 「该部署未开放客户端接入」一边又顶一句「无法连接平台」（真机 2026-12-11 实测）。
    // 走 status() 而不是直接读字段：bootstrap 会在这条路径上改状态（revoked / expired）。
    const after = this.status().state;
    if (after === 'revoked') return { ok: false, error: 'SESSION_REVOKED' };
    if (this.accessDisabled()) return { ok: false, error: 'PLATFORM_ACCESS_DISABLED' };
    if (after === 'expired') return { ok: false, error: 'PLATFORM_SESSION_EXPIRED' };
    return { ok: false, error: 'PLATFORM_UNREACHABLE' };
  }

  // ── 登出 / 首启标记 ─────────────────────────────────────────────────────

  /**
   * 登出。默认**保留**托管标记（降级/重登仍不给手填）；只有用户显式确认
   * 「同时清除平台托管」时才传 `clearManaged: true`，并留下审计。
   */
  async logout(input?: { clearManaged?: boolean }): Promise<{ ok: boolean }> {
    const token = this.stored?.token;
    const baseUrl = this.stored?.baseUrl;
    const previousUserKey = token || this.model ? this.contractUserKey() : undefined;
    const previousAccountKey = this.currentConfirmedAccountKey();
    if (token && baseUrl) {
      await this.send(`${baseUrl}/api/v1/client/logout`, {
        method: 'POST',
        baseUrl,
        timeoutMs: 5_000,
        authToken: token,
        track: false,
      }).catch(() => undefined);
    }
    this.abortPlatformRequests();
    this.stored = null;
    this.model = null;
    this.authGeneration += 1;
    this.modelGeneration = -1;
    this.persistedUserId = undefined;
    this.persistedUserIdBinding = undefined;
    this.state = 'loggedOut';
    this.notice = undefined;
    this.failure = undefined;
    this.requiredVersion = undefined;
    this.blocked = null;
    await this.options.secrets.delete(PLATFORM_SESSION_KEY).catch(() => false);
    const clearManaged = input?.clearManaged === true && Boolean(this.managedSince);
    await this.persistSettings((current) => {
      const next = { ...current };
      if (current.platform) {
        next.platform = {
          ...(current.platform.baseUrl ? { baseUrl: current.platform.baseUrl } : {}),
          ...(current.platform.email ? { email: current.platform.email } : {}),
          ...(current.platform.lastLoginAt ? { lastLoginAt: current.platform.lastLoginAt } : {}),
        };
      }
      if (clearManaged && current.legacy) {
        const { managedSince: _dropped, ...legacy } = current.legacy;
        next.legacy = legacy;
      }
      return next;
    }, '登出状态');
    if (clearManaged) {
      this.managedSince = undefined;
      this.options.onAudit?.({ action: 'platform_managed_cleared', detail: { at: iso(this.now()) } });
    }
    this.revokedAt = undefined;
    this.emit();
    await this.fireAccountChanged('logout', previousAccountKey);
    if (previousUserKey) this.fireAuthOrLogout(previousUserKey);
    return { ok: true };
  }

  /**
   * 「先不登录，只用本地 Agent」：只在首启写一个空 `platform` 对象作为
   * 「已做过选择」的标记。它没有新增字段，仍落在封闭的落盘清单里。
   */
  async dismissGate(): Promise<{ ok: boolean }> {
    // 显式事实，不是空对象：能回答「哪天跳过的」，也能与新字段共存。
    // 它不抑制下一次启动的登录门（无票启动仍然出登录门）。
    await this.persistSettings((current) => ({
      ...current,
      platform: { ...(current.platform ?? {}), skippedLoginAt: iso(this.now()) },
    }), '首启标记');
    this.firstRun = false;
    this.emit();
    return { ok: true };
  }

  // ── 旧连接 superseded / 30 天清理 ────────────────────────────────────────

  /**
   * 旧连接迁移（§2.4）：幂等重试，失败只记日志，**不影响启动也不回滚登录**。
   *
   * 三个触发点各自尝试一次：登录成功、每次启动、bootstrap 非 ok → ok 的转换。
   * 每次尝试都重新读 `settings.json`，已写过 `legacy.supersededAt` 就直接返回。
   */
  private supersedeLegacyIfNeeded(trigger: 'login' | 'startup' | 'bootstrap'): Promise<void> {
    const run = this.supersedeTail.then(
      () => this.runSupersedeLegacy(trigger),
      () => this.runSupersedeLegacy(trigger),
    );
    this.supersedeTail = run.catch(() => undefined);
    return run;
  }

  private async runSupersedeLegacy(trigger: 'login' | 'startup' | 'bootstrap'): Promise<void> {
    // 只有真的登录过才迁移：没票的本地用户继续用自己的旧连接。
    if (!this.platformSessionExists()) return;
    const settings = await loadSettings(this.options.dataDir);
    if (settings.legacy?.supersededAt) return;
    const legacyConfigured = Boolean(settings.rag?.baseUrl
      || settings.sparkiionto?.baseUrl
      || settings.rag?.bindings?.length
      || settings.sparkiionto?.bindings?.length);
    // 没有旧连接就不写标记，避免把「从来没连过旧服务」的人误标成迁移过。
    if (!legacyConfigured) return;
    try {
      // ① 把 external-services/*.json 置 disabled + superseded，并清内存旧引用。
      await this.options.disableLegacyServices?.();
      this.options.clearLegacyRuntimeRefs?.();
      // ② 成功之后才写标记（原子，入 settings 队列）；并发触发也不会重复写。
      let written = false;
      await updateSettings(this.options.dataDir, (current) => {
        if (current.legacy?.supersededAt) return current;
        written = true;
        return {
          ...current,
          legacy: { ...(current.legacy ?? {}), supersededAt: iso(this.now()) },
        };
      });
      if (written) {
        this.options.onAudit?.({
          action: 'legacy_credentials_superseded',
          detail: { at: iso(this.now()), trigger },
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.log?.('error', 'legacy superseded failed', { error: message, trigger });
      this.options.registerError?.({
        message: `旧连接迁移未完成：${message}`,
        source: 'platform-session.legacy-supersede',
      });
    }
  }

  /** 只在启动跑；幂等。失败必须留痕，不能静默吞。 */
  private async cleanupLegacy(): Promise<void> {
    const settings = await loadSettings(this.options.dataDir);
    const supersededAt = settings.legacy?.supersededAt;
    if (!supersededAt) return;
    const at = Date.parse(supersededAt);
    if (!Number.isFinite(at) || this.now() - at < SUPERSEDED_TTL_MS) return;
    try {
      await this.options.purgeLegacySecrets?.();
      await updateSettings(this.options.dataDir, (current) => ({
        ...current,
        legacy: { ...(current.legacy ?? {}), purgedAt: iso(this.now()) },
      }));
      this.options.onAudit?.({ action: 'legacy_credentials_purged', detail: { at: iso(this.now()) } });
      this.cleanupFailure = undefined;
    } catch (error) {
      this.reportCleanupFailure(error);
    }
  }

  private reportCleanupFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.cleanupFailure = message;
    this.options.log?.('error', 'legacy credential cleanup failed', { error: message });
    this.options.registerError?.({
      message: `旧连接凭据清理失败：${message}`,
      source: 'platform-session.legacy-cleanup',
    });
  }

  // ── AbortController registry ─────────────────────────────────────────────

  /**
   * 票相关请求的 registry。`handleAuthFailure` 只 abort 这里登记的请求，
   * 不动本地文档解析、模型流与标书写作（§3.5 ②）。
   */
  abortPlatformRequests(): void {
    this.abortGeneration += 1;
    for (const controller of this.running) {
      try { controller.abort(); } catch { /* already aborted */ }
    }
    this.running.clear();
  }

  // ── 内部：HTTP / 存储 ────────────────────────────────────────────────────

  private async send(url: string, opts: {
    method: 'GET' | 'POST';
    baseUrl: string;
    timeoutMs: number;
    json?: unknown;
    authToken?: string;
    track: boolean;
  }): Promise<RequestOutcome> {
    const controller = new AbortController();
    const generation = this.abortGeneration;
    if (opts.track) this.running.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, opts.timeoutMs);
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        // 契约 §6.4 第 12/13 条：每次请求都带版本与请求 id；服务端回写的 id 会覆盖传入值。
        'x-client-version': this.options.clientVersion,
        'x-request-id': randomUUID(),
      };
      const sentRequestId = headers['x-request-id'];
      if (opts.authToken) headers.authorization = `Bearer ${opts.authToken}`;
      if (opts.json !== undefined) headers['content-type'] = 'application/json';
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: opts.method,
          headers,
          ...(opts.json !== undefined ? { body: JSON.stringify(opts.json) } : {}),
          signal: controller.signal,
        });
      } catch (error) {
        const aborted = (error as { name?: string })?.name === 'AbortError';
        this.logPlatformRequest(url, opts.method, 0, sentRequestId, aborted ? 'aborted' : 'network');
        // auth abort（撤销/过期）与超时是两件事：前者代表票已作废，后者只是网络慢。
        if (aborted && !timedOut && generation !== this.abortGeneration) return { ok: false, kind: 'aborted' };
        return { ok: false, kind: 'network' };
      }
      // 服务端生成的 X-Request-Id 才是可与日志对上的那个；入站值只作本轮兜底。
      const requestId = response.headers.get('x-request-id') || sentRequestId;
      this.lastRequestId = requestId;
      // ① 传输层：HTTP >= 500 与非 JSON 一律网络/服务不可用，不清票、不降级（M3）。
      if (response.status >= 500) {
        this.logPlatformRequest(url, opts.method, response.status, requestId, 'server');
        return { ok: false, kind: 'server' };
      }
      const type = response.headers.get('content-type') ?? '';
      if (!type.includes('application/json')) {
        this.logPlatformRequest(url, opts.method, response.status, requestId, 'non_json');
        return { ok: false, kind: 'server' };
      }
      let json: unknown = null;
      try { json = await response.json(); } catch { json = null; }
      if (json === null) {
        this.logPlatformRequest(url, opts.method, response.status, requestId, 'invalid_json');
        return { ok: false, kind: 'server' };
      }
      const code = Number((json as { code?: unknown }).code);
      this.logPlatformRequest(url, opts.method, response.status, requestId, 'ok', Number.isFinite(code) ? code : undefined);
      return { ok: true, response: { status: response.status, headers: response.headers, json } };
    } finally {
      clearTimeout(timer);
      if (opts.track) this.running.delete(controller);
    }
  }

  /** 平台请求的结构化日志：一个 X-Request-Id 同时对上 ragflow / radar。不落票、不落口令。 */
  private logPlatformRequest(
    url: string, method: string, status: number, requestId: string, outcome: string, code?: number,
  ): void {
    let path = url;
    let origin = '';
    try { const parsed = new URL(url); path = parsed.pathname; origin = parsed.origin; } catch { /* keep raw */ }
    this.options.log?.(status >= 400 || outcome !== 'ok' ? 'warn' : 'info',
      status >= 400 || outcome !== 'ok' ? 'platform_request_failed' : 'platform_request', {
        method, path, origin, status, requestId, outcome, ...(code !== undefined ? { code } : {}),
      });
  }

  private async readStored(): Promise<StoredSession | null> {
    const raw = await this.options.secrets.get(PLATFORM_SESSION_KEY).catch(() => null);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredSession>;
      if (parsed.version !== 1) return null;
      if (typeof parsed.token !== 'string' || !parsed.token || parsed.token.length > 512) return null;
      if (typeof parsed.baseUrl !== 'string') return null;
      return {
        version: 1,
        token: parsed.token,
        baseUrl: parsed.baseUrl,
        ...(typeof parsed.sessionId === 'string' ? { sessionId: parsed.sessionId } : {}),
        ...(typeof parsed.expiresAt === 'string' ? { expiresAt: parsed.expiresAt } : {}),
        ...(typeof parsed.email === 'string' ? { email: parsed.email } : {}),
      };
    } catch {
      return null;
    }
  }

  private async writeStored(session: StoredSession): Promise<boolean> {
    try {
      // DPAPI 不可用时 set 会抛错：票只留在本次进程内存里，绝不退化成明文落盘。
      await this.options.secrets.set(PLATFORM_SESSION_KEY, JSON.stringify(session));
      return true;
    } catch {
      return false;
    }
  }

  private async readDeviceId(): Promise<string | null> {
    const raw = await this.options.secrets.get(DEVICE_ID_KEY).catch(() => null);
    return raw && DEVICE_ID.test(raw) ? raw : null;
  }

  /**
   * 首启生成并落 keyring。DPAPI 不可用时退回本次进程内存的 UUID：
   * 设备语义（不可搬运）随数据目录；内存值只在本次运行有效。
   */
  private async ensureDeviceId(): Promise<string | undefined> {
    if (this.deviceId) return this.deviceId;
    const existing = await this.readDeviceId();
    if (existing) {
      this.deviceId = existing;
      return existing;
    }
    const fresh = randomUUID();
    try {
      await this.options.secrets.set(DEVICE_ID_KEY, fresh);
    } catch {
      // 失败关闭：不落盘；本次进程仍可用一个设备 ID，重装后会换新（见 §4）。
    }
    this.deviceId = fresh;
    return fresh;
  }

  /** 状态订阅：Main 用它在窗口就绪后推送 platform-status 事件。 */
  subscribe(listener: (status: PlatformStatusView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const status = this.status();
    this.options.onStatus?.(status);
    for (const listener of this.listeners) listener(status);
  }
}

function defaultDeviceName(): string {
  const host = process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? '';
  let user = '';
  try { user = userInfo().username; } catch { user = ''; }
  const joined = [host, user].filter(Boolean).join(' / ');
  return joined.slice(0, 255) || 'Sparkii Desktop';
}

function cloneContractSlice(slice: BootstrapContractSlice): BootstrapContractSlice {
  return {
    featureEnabled: slice.featureEnabled,
    ...(slice.appConfig !== undefined
      ? { appConfig: slice.appConfig === null ? null : { ...slice.appConfig } }
      : {}),
    partial: slice.partial,
    roles: [...slice.roles],
  };
}

function parseBootstrap(data: Record<string, unknown>, headers: Headers): BootstrapModel {
  const server = object(data.server) ?? {};
  const user = object(data.user) ?? {};
  const tenant = object(data.tenant) ?? {};
  const session = object(data.session) ?? {};
  const policy = object(data.policy) ?? {};
  const roles = Array.isArray(user.roles)
    ? user.roles.filter((role): role is string => typeof role === 'string')
    : [];
  const datasetsListed = Array.isArray(tenant.knowledge_datasets);
  const rawDatasets = datasetsListed ? tenant.knowledge_datasets as unknown[] : [];
  const datasets = rawDatasets.flatMap((item) => {
    const rec = object(item);
    const id = str(rec?.id, 128);
    const name = str(rec?.name, 512);
    if (!id || !name) return [];
    const count = Number(rec?.doc_count);
    return [{ id, name, docCount: Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0 }];
  });
  return {
    ...(str(data.contract_version, 32) ? { contractVersion: str(data.contract_version, 32) } : {}),
    server: {
      ...(str(server.base_url, 2048) ? { baseUrl: str(server.base_url, 2048) } : {}),
      ...(str(server.api_prefix, 64) ? { apiPrefix: str(server.api_prefix, 64) } : {}),
      ...(str(server.radar_prefix, 64) ? { radarPrefix: str(server.radar_prefix, 64) } : {}),
    },
    user: {
      ...(str(user.id, 128) ? { id: str(user.id, 128) } : {}),
      ...(str(user.display_name, 255) ? { displayName: str(user.display_name, 255) } : {}),
      ...(str(user.email, 320) ? { email: str(user.email, 320) } : {}),
      roles,
    },
    tenant: {
      datasets,
      features: object(tenant.features) ?? {},
      // 平台 code 0 但知识库读取失败会带 tenant.partial=true；缺字段/非数组同样按不完整处理。
      partial: tenant.partial === true || !datasetsListed,
      contractPartial: tenant.partial === true,
      contractSlice: parseBootstrapContractSlice(tenant, roles),
    },
    session: {
      ...(str(session.session_id, 128) ? { sessionId: str(session.session_id, 128) } : {}),
      // M2：只展示服务端给的值，客户端绝不按本地时钟判过期。
      ...((str(session.expires_at, 64) ?? str(headers.get('x-session-expires-at'), 64))
        ? { expiresAt: str(session.expires_at, 64) ?? str(headers.get('x-session-expires-at'), 64) }
        : {}),
    },
    policy: { ...policy },
    ...(str(policy.gateway_base_url, 2048) ? { gatewayBaseUrl: str(policy.gateway_base_url, 2048) } : {}),
    localFallback: policy.local_fallback === 'off' ? 'off' : 'on',
  };
}

function mapLoginFailure(code: number, reason: string | undefined, data: Record<string, unknown> | null): PlatformLoginResult {
  switch (code) {
    case 109: return { ok: false, code: 'BAD_CREDENTIALS' };
    case 107: return { ok: false, code: 'RATE_LIMITED' };
    case 403:
      if (reason === 'account_disabled') return { ok: false, code: 'ACCOUNT_DISABLED' };
      if (reason === 'client_access_disabled') return { ok: false, code: 'CLIENT_ACCESS_DISABLED' };
      return { ok: false, code: 'FORBIDDEN' };
    case 112:
      return { ok: false, code: reason === 'revoked' ? 'SESSION_REVOKED' : 'SESSION_EXPIRED' };
    case 115:
      return {
        ok: false,
        code: 'VERSION_BLOCKED',
        ...(str(data?.required_version, 64) ? { requiredVersion: str(data?.required_version, 64) } : {}),
      };
    case 321: return { ok: false, code: 'AUTH_NOT_ACTIVE' };
    default: return { ok: false, code: 'UNKNOWN' };
  }
}
