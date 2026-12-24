/**
 * 合同审核 P0 · 平台配置消费服务（W1；Main 唯一读取 PlatformSession.ticket() 拉配置的模块）。
 *
 * 判定顺序（spec §3.1.5 / 契约 §4.3，严格按序）：
 *   304 空体 → 缓存命中；HTTP 404（JSON/HTML 均）→ platform-unsupported（TTL 10 分钟、不重试）；
 *   非 JSON/传输失败（含 200 HTML/502 非 JSON）→ network 保留登录+缓存+退避重试；
 *   JSON → HTTP>=500 / body.code=500 → server 重试；其余按 body.code 分支。
 *
 * 视图（跨 IPC）只输出脱敏 ContractConfigViewState；opaque etag/完整配置/ticket 永不跨 IPC。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import bundledLawLibrary from '../../../shared/contract-review/law/library.json';
import seedRules from '../../../shared/contract-review/seed/general-rules.json';
import type {
  BootstrapContractSlice,
  ConfigCacheFile,
  ConfigLastErrorKind,
  ConfigPhase,
  ConfigSource,
  ConfigViewKnowledge,
  ConfigViewLawLibrary,
  ContractConfigRefreshReason,
  ContractConfigViewState,
  InternalActiveConfig,
  InternalContractConfigState,
  LawLibraryPointer,
  NormalizedContractConfig,
  PinnedConfigSnapshot,
} from '../../../shared/contract-review/types-config.js';
import {
  ContractConfigValidationError,
  adaptContractConfig,
  buildConfigSummary,
  createBuiltinConfig,
} from '../../../shared/contract-review/config/platform-adapter.js';
import {
  clearConfigCache,
  contractUserKey,
  platformOriginOf,
  readConfigCache,
  reviewConfigSnapshotPath,
  writeConfigCache,
} from './config-cache.js';

export interface ContractPlatformSession {
  ticket(): string | null;
  contractAccount?(): { origin: string | null; platformUserId?: string; email?: string };
  knowledgeConnection?(): { baseUrl: string; credential: string } | null;
  handleAuthFailure(reason: 'expired' | 'revoked'): Promise<void> | void;
  noteAccessDisabled(): void;
}

export type RetryScheduler = (delayMs: number, run: () => void) => () => void;

export interface ContractConfigServiceOptions {
  dataDir: string;
  platform: ContractPlatformSession;
  clientVersion: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  onState?: (state: ContractConfigViewState) => void;
  retryDelaysMs?: readonly number[];
  scheduleRetry?: RetryScheduler;
  requestTimeoutMs?: number;
  /** W3/W4 可注入已验证的法规快照指针；缺省用 bundled library.json manifest。 */
  resolveLawSnapshot?: () => { id: string; version: string; checksum: string; source: 'platform' | 'cache' | 'bundled' | 'none' } | null;
  seedVersion?: string;
}

const DEFAULT_RETRY_DELAYS = [2000, 10000, 30000] as const;
const UNSUPPORTED_TTL_MS = 10 * 60_000;
const NORMAL_POLL_SKIP_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const BUNDLED_LAW_POINTER: LawLibraryPointer = {
  id: String((bundledLawLibrary as { id?: unknown }).id ?? ''),
  version: String((bundledLawLibrary as { version?: unknown }).version ?? ''),
  updatedAt: String((bundledLawLibrary as { updated_at?: unknown }).updated_at ?? ''),
  checksum: String((bundledLawLibrary as { checksum?: unknown }).checksum ?? ''),
  entryCount: Number((bundledLawLibrary as { entry_count?: unknown }).entry_count ?? 0),
};
const DEFAULT_SEED_VERSION = String((seedRules as { seedVersion?: unknown }).seedVersion ?? 'unknown');

const DEFAULT_KNOWLEDGE: ConfigViewKnowledge = {
  datasetIds: [],
  datasets: [],
  missingDatasetCount: 0,
  datasetIdsEmptySemantics: 'none',
  topK: 8,
  similarityThreshold: 0.55,
};

interface ServiceState {
  phase: ConfigPhase;
  source: ConfigSource;
  userKey: string;
  active?: InternalActiveConfig;
  newVersion?: ContractConfigViewState['newVersion'];
  lastError?: ContractConfigViewState['lastError'];
  lastCheckedAt?: string;
  /** bootstrap status:none 显式未配置：后续 5xx 不把旧缓存复活成 stale/active。 */
  explicitUnconfigured: boolean;
  platformUnsupportedAt?: number;
  lastNetworkSuccessAt?: number;
  loadedCacheFor?: string;
  bootstrap?: BootstrapContractSlice;
}

interface ActiveRequest {
  controller: AbortController;
  abortByService: boolean;
  timedOut: boolean;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function actionError(
  kind: ConfigLastErrorKind,
  message: string,
  retryable: boolean,
  at: number,
  requestId?: string,
): NonNullable<ContractConfigViewState['lastError']> {
  return { kind, message, retryable, at: iso(at), ...(requestId ? { requestId } : {}) };
}

function cloneViewKnowledge(knowledge: ConfigViewKnowledge): ConfigViewKnowledge {
  return {
    datasetIds: [...knowledge.datasetIds],
    datasets: knowledge.datasets.map((dataset) => ({ ...dataset })),
    missingDatasetCount: knowledge.missingDatasetCount,
    datasetIdsEmptySemantics: 'none',
    topK: knowledge.topK,
    similarityThreshold: knowledge.similarityThreshold,
  };
}

function knowledgeFromConfig(config: NormalizedContractConfig | null): ConfigViewKnowledge {
  if (!config) return cloneViewKnowledge(DEFAULT_KNOWLEDGE);
  const k = config.knowledge;
  return {
    datasetIds: [...k.datasetIds],
    datasets: k.datasets.map((dataset) => ({ ...dataset })),
    missingDatasetCount: k.missingDatasetCount,
    datasetIdsEmptySemantics: 'none',
    topK: k.topK,
    similarityThreshold: k.similarityThreshold,
  };
}

function defaultScheduleRetry(delayMs: number, run: () => void): () => void {
  const timer = setTimeout(run, delayMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}

export class ContractConfigService {
  private readonly dataDir: string;
  private readonly platform: ContractPlatformSession;
  private readonly clientVersion: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly retryDelays: readonly number[];
  private readonly scheduleRetry: RetryScheduler;
  private readonly requestTimeoutMs: number;
  private readonly resolveLawSnapshot?: ContractConfigServiceOptions['resolveLawSnapshot'];
  private readonly seedVersion: string;
  private readonly listeners = new Set<(state: ContractConfigViewState) => void>();
  private readonly inflight = new Map<string, Promise<ContractConfigViewState>>();
  private readonly requests = new Set<ActiveRequest>();
  private readonly background = new Set<Promise<void>>();
  private idleEpoch = 0;

  private state: ServiceState;
  private requestSeq = 0;
  private lastAppliedSeq = 0;
  private retryCancel: (() => void) | null = null;
  private retryAttempt = 0;
  private retryForceAcl = false;
  private disposed = false;

  constructor(private readonly options: ContractConfigServiceOptions) {
    this.dataDir = options.dataDir;
    this.platform = options.platform;
    this.clientVersion = options.clientVersion;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
    this.scheduleRetry = options.scheduleRetry ?? defaultScheduleRetry;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.resolveLawSnapshot = options.resolveLawSnapshot;
    this.seedVersion = options.seedVersion ?? DEFAULT_SEED_VERSION;
    this.state = {
      phase: 'idle',
      source: 'builtin',
      userKey: this.currentIdentity().userKey,
      explicitUnconfigured: false,
    };
  }

  // ── 对外只读视图 / 订阅 ────────────────────────────────────────────────

  getState(): ContractConfigViewState {
    return this.getViewState();
  }

  /** 跨 IPC 唯一视图形状：脱敏 configSummary；绝不含 etag/票/规则全文/clauses 原文/服务端 message。 */
  getViewState(): ContractConfigViewState {
    const state = this.state;
    const active = state.active;
    const config = active?.config ?? null;
    const view: ContractConfigViewState = {
      phase: state.phase,
      source: state.source,
      userKey: state.userKey,
      ...(active
        ? {
            active: {
              configVersion: active.configVersion,
              ...(active.updatedAt ? { updatedAt: active.updatedAt } : {}),
              ...(active.publishedAt ? { publishedAt: active.publishedAt } : {}),
              ...(active.publishedBy ? { publishedBy: { ...active.publishedBy } } : {}),
              fetchedAt: active.fetchedAt,
              stale: active.stale,
              etagMatched: active.etagMatched,
            },
          }
        : {}),
      ...(state.newVersion ? { newVersion: { ...state.newVersion } } : {}),
      ...(state.lastError ? { lastError: { ...state.lastError } } : {}),
      knowledge: knowledgeFromConfig(config),
      lawLibrary: this.lawLibraryView(config),
      configSummary: buildConfigSummary(config, active ? 'enterprise' : 'builtin'),
      ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
    };
    return view;
  }

  /** Main 内部状态（含 opaque etag + 完整配置）；永不跨 IPC/不序列化给 renderer。 */
  getInternal(): InternalContractConfigState {
    return this.internalSnapshot();
  }

  private internalSnapshot(): InternalContractConfigState {
    const state = this.state;
    const config = state.active?.config ?? null;
    return {
      phase: state.phase,
      source: state.source,
      userKey: state.userKey,
      ...(state.active
        ? {
            active: {
              ...state.active,
              ...(state.active.publishedBy ? { publishedBy: { ...state.active.publishedBy } } : {}),
              config: structuredCloneSafe(state.active.config),
              etag: state.active.etag,
            },
          }
        : {}),
      ...(state.newVersion ? { newVersion: { ...state.newVersion } } : {}),
      ...(state.lastError ? { lastError: { ...state.lastError } } : {}),
      knowledge: knowledgeFromConfig(config),
      lawLibrary: this.lawLibraryView(config),
      configSummary: buildConfigSummary(config, state.active ? 'enterprise' : 'builtin'),
      ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
    };
  }

  onChange(cb: (state: ContractConfigViewState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    const view = this.getViewState();
    try {
      this.options.onState?.(view);
    } catch (error) {
      this.log('warn', 'contract config onState listener failed', error);
    }
    for (const listener of this.listeners) {
      try {
        listener(view);
      } catch (error) {
        this.log('warn', 'contract config listener failed', error);
      }
    }
  }

  private log(level: 'info' | 'warn' | 'error', msg: string, error?: unknown): void {
    this.options.log?.(level, msg, error === undefined
      ? undefined
      : { error: error instanceof Error ? error.message : String(error) });
  }

  private lawLibraryView(config: NormalizedContractConfig | null): ConfigViewLawLibrary {
    const configured = config?.lawLibrary;
    const hasConfigured = Boolean(configured && (configured.id || configured.version || configured.checksum));
    const resolved = this.resolveLawSnapshot?.();
    const snapshot = resolved && resolved.source !== 'none'
      ? {
          id: resolved.id || null,
          version: resolved.version || null,
          checksum: resolved.checksum || null,
          source: resolved.source,
          valid: true,
        }
      : {
          id: BUNDLED_LAW_POINTER.id || null,
          version: BUNDLED_LAW_POINTER.version || null,
          checksum: BUNDLED_LAW_POINTER.checksum || null,
          source: 'bundled' as const,
          valid: Boolean(BUNDLED_LAW_POINTER.id && BUNDLED_LAW_POINTER.checksum),
        };
    const versionAligned = hasConfigured && configured
      ? configured.id === (snapshot.id ?? '')
        && configured.version === (snapshot.version ?? '')
        && configured.checksum === (snapshot.checksum ?? '')
      : true;
    return {
      configuredId: configured?.id || null,
      configuredVersion: configured?.version || null,
      configuredChecksum: configured?.checksum || null,
      snapshotId: snapshot.id,
      snapshotVersion: snapshot.version,
      snapshotChecksum: snapshot.checksum,
      snapshotSource: snapshot.valid ? snapshot.source : 'none',
      versionAligned,
      snapshotValid: snapshot.valid,
    };
  }

  // ── 账号/缓存 ──────────────────────────────────────────────────────────

  private currentIdentity(): {
    origin: string | null;
    userKey: string;
    platformUserId?: string;
    email?: string;
  } {
    const account = this.platform.contractAccount?.();
    let origin = account?.origin ?? null;
    if (!origin) {
      const conn = this.platform.knowledgeConnection?.();
      origin = conn ? platformOriginOf(conn.baseUrl) : null;
    }
    const platformUserId = account?.platformUserId;
    const email = account?.email;
    const userKey = contractUserKey(origin ?? '', {
      ...(platformUserId ? { platformUserId } : {}),
      ...(email ? { email } : {}),
    });
    return {
      origin,
      userKey,
      ...(platformUserId ? { platformUserId } : {}),
      ...(email ? { email } : {}),
    };
  }

  private resetMemoryState(nextUserKey: string): void {
    this.state = {
      phase: 'idle',
      source: 'builtin',
      userKey: nextUserKey,
      explicitUnconfigured: false,
    };
  }

  private async ensureIdentityCache(identity: ReturnType<ContractConfigService['currentIdentity']>): Promise<void> {
    if (this.state.userKey !== identity.userKey) {
      this.resetMemoryState(identity.userKey);
    }
    if (!identity.origin || !this.platform.ticket()) {
      this.state.loadedCacheFor = undefined;
      return;
    }
    if (this.state.loadedCacheFor === identity.userKey) return;
    this.state.loadedCacheFor = identity.userKey;
    const cache = await readConfigCache(this.dataDir, {
      platformOrigin: identity.origin,
      userKey: identity.userKey,
      now: this.now,
      onCorrupt: ({ reason }) => this.log('warn', 'contract config cache discarded', { reason }),
    });
    if (!cache) return;
    this.state.active = {
      configVersion: cache.configVersion,
      updatedAt: cache.config.updatedAt,
      publishedAt: cache.config.publishedAt,
      publishedBy: { ...cache.config.publishedBy },
      fetchedAt: cache.fetchedAt,
      stale: false,
      etagMatched: false,
      etag: cache.etag,
      config: cache.config,
    };
    this.state.phase = 'ready';
    this.state.source = 'cache';
    this.state.lastCheckedAt = cache.lastCheckedAt;
    this.state.lastError = undefined;
    this.state.explicitUnconfigured = false;
    this.state.newVersion = undefined;
  }

  /** 启动读缓存（仅登录且存在当前用户缓存时；未登录不展示企业配置）。 */
  async init(): Promise<ContractConfigViewState> {
    const identity = this.currentIdentity();
    if (!this.platform.ticket()) {
      this.resetMemoryState(identity.userKey);
      this.state.phase = 'auth-required';
      this.emit();
      return this.getViewState();
    }
    await this.ensureIdentityCache(identity);
    this.emit();
    return this.getViewState();
  }

  // ── bootstrap 切片 ─────────────────────────────────────────────────────

  async onBootstrapChanged(slice: BootstrapContractSlice, userKey: string): Promise<void> {
    const identity = this.currentIdentity();
    const effectiveKey = identity.userKey || userKey;
    await this.ensureIdentityCache(identity);
    if (this.state.userKey !== effectiveKey) this.state.userKey = effectiveKey;
    this.state.bootstrap = {
      featureEnabled: slice.featureEnabled,
      ...(slice.appConfig !== undefined
        ? { appConfig: slice.appConfig === null ? null : { ...slice.appConfig } }
        : {}),
      partial: slice.partial,
      roles: [...slice.roles],
    };

    if (slice.appConfig && slice.appConfig.status === 'none') {
      // 明确未配置：立即降级内置并清 active 企业缓存（pin 快照不碰）。
      this.state.explicitUnconfigured = true;
      this.state.active = undefined;
      this.state.newVersion = undefined;
      this.state.lastError = undefined;
      this.state.platformUnsupportedAt = undefined;
      this.state.phase = 'unconfigured';
      this.state.source = 'builtin';
      this.state.lastNetworkSuccessAt = undefined;
      this.cancelAutoRetry();
      this.retryAttempt = 0;
      if (identity.origin) {
        await clearConfigCache(this.dataDir, effectiveKey).catch((error) => {
          this.log('warn', 'clear config cache failed', error);
        });
      }
      this.emit();
      return;
    }

    if (slice.appConfig === null || (slice.appConfig === undefined && slice.partial === true)) {
      // 读取失败/解析异常：保留缓存 + 常驻可重试错误条，禁止标未配置/清缓存。
      if (!this.platform.ticket()) return;
      await this.ensureIdentityCache(identity);
      this.state.explicitUnconfigured = false;
      this.state.phase = 'stale';
      if (this.state.active) {
        this.state.source = 'cache';
        this.state.active.stale = true;
        this.state.lastError = actionError(
          'bootstrap-partial',
          '平台配置信息未完整下发，已保留本地缓存',
          true,
          this.now(),
        );
      } else {
        this.state.source = 'builtin';
        this.state.lastError = actionError(
          'bootstrap-partial',
          '平台配置信息未完整下发，已使用通用内置清单',
          true,
          this.now(),
        );
      }
      this.emit();
      return;
    }

    if (slice.appConfig && slice.appConfig.status === 'published') {
      this.state.explicitUnconfigured = false;
      const pointer = slice.appConfig.configVersion;
      const activeVersion = this.state.active?.config.configVersion ?? 0;
      if (pointer > activeVersion) {
        this.state.newVersion = {
          configVersion: pointer,
          updatedAt: slice.appConfig.updatedAt,
          discoveredFrom: 'bootstrap',
        };
      }
      this.emit();
      return;
    }

    // 键缺失且 partial=false / features=false 单独出现：不阻止请求、不清缓存、不标未配置。
    this.emit();
  }

  /** 登出/401/112/换号：清当前用户配置缓存并 abort 在飞请求；不动进行中 review pin。 */
  async onAuthOrLogout(prevUserKey?: string): Promise<void> {
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    this.abortActiveRequests();
    const currentKey = this.state.userKey;
    const keysToClear = new Set<string>();
    if (prevUserKey) keysToClear.add(prevUserKey);
    if (prevUserKey && prevUserKey !== currentKey) {
      // 换账号：只清旧账号缓存，不打断/重置当前新账号状态。
      for (const key of keysToClear) {
        await clearConfigCache(this.dataDir, key).catch((error) => this.log('warn', 'clear config cache failed', error));
      }
      return;
    }
    keysToClear.add(currentKey);
    for (const key of keysToClear) {
      await clearConfigCache(this.dataDir, key).catch((error) => this.log('warn', 'clear config cache failed', error));
    }
    const preservedAuthError = this.state.phase === 'auth-required' && this.state.lastError?.kind === 'auth'
      ? { ...this.state.lastError }
      : undefined;
    this.resetMemoryState(this.currentIdentity().userKey);
    if (preservedAuthError) {
      this.state.phase = 'auth-required';
      this.state.lastError = preservedAuthError;
    }
    this.emit();
  }

  // ── 刷新 / 单飞 ────────────────────────────────────────────────────────

  async ensureFresh(opts: {
    forceAcl?: boolean;
    reason?: ContractConfigRefreshReason;
  } = {}): Promise<ContractConfigViewState> {
    if (this.disposed) return this.getViewState();
    const forceAcl = opts.forceAcl === true;
    const reason = opts.reason ?? (forceAcl ? 'login' : 'open');
    const ticket = this.platform.ticket();
    const identity = this.currentIdentity();
    if (!ticket) {
      if (this.state.active || this.state.phase !== 'auth-required') {
        this.resetMemoryState(identity.userKey);
        this.state.phase = 'auth-required';
        this.emit();
      }
      return this.getViewState();
    }
    await this.ensureIdentityCache(identity);
    const now = this.now();

    // 404 平台不支持：10 分钟 TTL 内不重复打点（不清票、不重试）。
    if (this.state.platformUnsupportedAt !== undefined
      && now - this.state.platformUnsupportedAt < UNSUPPORTED_TTL_MS) {
      return this.getViewState();
    }
    // 普通轮询 60s 内成功可跳过（强制/手动/立即更新不跳过）。
    if (!forceAcl
      && reason !== 'manual'
      && reason !== 'update'
      && this.state.active
      && !this.state.lastError
      && this.state.lastNetworkSuccessAt !== undefined
      && now - this.state.lastNetworkSuccessAt < NORMAL_POLL_SKIP_MS) {
      return this.getViewState();
    }

    this.cancelAutoRetry();
    this.retryAttempt = 0;
    const key = `${identity.userKey}:${forceAcl ? 'force' : 'normal'}`;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const task = this.performRequest(forceAcl, identity)
      .catch((error) => {
        this.log('error', 'contract config request failed unexpectedly', error);
        return this.getViewState();
      })
      .finally(() => {
        if (this.inflight.get(key) === task) this.inflight.delete(key);
      });
    this.inflight.set(key, task);
    return task;
  }

  async refresh(req: { forceAcl?: boolean } = {}): Promise<ContractConfigViewState> {
    return this.ensureFresh({ forceAcl: req.forceAcl === true, reason: 'manual' });
  }

  /** 手动「立即更新」：强制无 If-None-Match 拉取、应用并清 newVersion。 */
  async configUpdateNow(): Promise<ContractConfigViewState> {
    const state = await this.ensureFresh({ forceAcl: true, reason: 'update' });
    if (state.phase === 'ready' && state.source === 'enterprise' && this.state.newVersion) {
      this.state.newVersion = undefined;
      this.emit();
      return this.getViewState();
    }
    return state;
  }

  private buildHeaders(identity: { origin: string | null }, forceAcl: boolean): Record<string, string> | null {
    const ticket = this.platform.ticket();
    if (!ticket) return null;
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${ticket}`,
      'x-client-version': this.clientVersion,
      'x-request-id': randomUUID(),
    };
    if (!forceAcl && this.state.active?.etag) {
      headers['if-none-match'] = this.state.active.etag;
    }
    void identity;
    return headers;
  }

  private async performRequest(
    forceAcl: boolean,
    identity: ReturnType<ContractConfigService['currentIdentity']>,
  ): Promise<ContractConfigViewState> {
    const origin = identity.origin;
    if (!origin) {
      await this.applyNetworkFailure('network', forceAcl, undefined);
      return this.getViewState();
    }
    const seq = ++this.requestSeq;
    const url = `${origin}/api/v1/client/contract-review/config`;
    let noConditionalRetried = false;

    for (;;) {
      if (this.disposed) return this.getViewState();
      const headers = this.buildHeaders(identity, forceAcl);
      if (!headers) return this.getViewState();
      const sentRequestId = headers['x-request-id'];
      const request: ActiveRequest = {
        controller: new AbortController(),
        abortByService: false,
        timedOut: false,
      };
      this.requests.add(request);
      const timer = setTimeout(() => {
        request.timedOut = true;
        try { request.controller.abort(); } catch { /* already aborted */ }
      }, this.requestTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers,
          signal: request.controller.signal,
        });
      } catch {
        clearTimeout(timer);
        this.requests.delete(request);
        if (request.abortByService || this.disposed) return this.getViewState();
        await this.applyNetworkFailure('network', forceAcl, undefined);
        return this.getViewState();
      }

      const responseRequestId = response.headers.get('x-request-id') ?? sentRequestId;
      try {
        // 1) 304 空体：不解析 body、不写缓存、不调 handleAuthFailure。
        if (response.status === 304) {
          if (request.abortByService || this.disposed) return this.getViewState();
          if (!this.state.active && !noConditionalRetried) {
            noConditionalRetried = true;
            clearTimeout(timer);
            this.requests.delete(request);
            // 防御：无缓存却 304 → 去掉 If-None-Match 重拉一次 200。
            continue;
          }
          if (seq < this.lastAppliedSeq) return this.getViewState();
          if (this.state.active) {
            this.lastAppliedSeq = seq;
            const checkedAt = this.now();
            this.state.lastCheckedAt = iso(checkedAt);
            this.state.lastNetworkSuccessAt = checkedAt;
            this.state.active.stale = false;
            this.state.active.etagMatched = true;
            this.state.phase = 'ready';
            this.state.source = 'cache';
            this.state.lastError = undefined;
            this.state.explicitUnconfigured = false;
            this.cancelAutoRetry();
            this.retryAttempt = 0;
            this.emit();
            return this.getViewState();
          }
          // 无缓存且重拉仍 304：按网络失败处理（不解析 body）。
          await this.applyNetworkFailure('network', forceAcl, responseRequestId);
          return this.getViewState();
        }

        // 2) HTTP 404（无论 JSON 信封或 HTML/非 JSON）：平台不支持，不重试。
        if (response.status === 404) {
          if (request.abortByService || this.disposed) return this.getViewState();
          if (seq < this.lastAppliedSeq) return this.getViewState();
          this.lastAppliedSeq = seq;
          this.state.platformUnsupportedAt = this.now();
          this.state.active = undefined;
          this.state.newVersion = undefined;
          this.state.lastError = actionError(
            'platform-unsupported',
            '平台暂不支持企业配置，已使用通用内置清单',
            false,
            this.now(),
            responseRequestId,
          );
          this.state.phase = 'platform-unsupported';
          this.state.source = 'builtin';
          this.state.explicitUnconfigured = false;
          this.state.lastCheckedAt = iso(this.now());
          this.state.lastNetworkSuccessAt = undefined;
          this.cancelAutoRetry();
          this.retryAttempt = 0;
          this.emit();
          return this.getViewState();
        }

        // 3) HTTP 503 / body.code=321：授权未激活降级（保留票+缓存、不重试）。
        if (response.status === 503) {
          if (request.abortByService || this.disposed) return this.getViewState();
          if (seq < this.lastAppliedSeq) return this.getViewState();
          this.applyAuthNotActive(seq, responseRequestId);
          return this.getViewState();
        }

        // 3b) 非 JSON / 传输失败（含 200 HTML / 502 HTML）。
        let text: string;
        try {
          text = await response.text();
        } catch {
          if (request.abortByService || this.disposed) return this.getViewState();
          await this.applyNetworkFailure('network', forceAcl, responseRequestId);
          return this.getViewState();
        }
        if (request.abortByService || this.disposed) return this.getViewState();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          await this.applyNetworkFailure('network', forceAcl, responseRequestId);
          return this.getViewState();
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          await this.applyNetworkFailure('network', forceAcl, responseRequestId);
          return this.getViewState();
        }
        const envelope = parsed as Record<string, unknown>;
        const code = Number(envelope.code);
        if (!Number.isFinite(code)) {
          await this.applyNetworkFailure('network', forceAcl, responseRequestId);
          return this.getViewState();
        }

        // 4) JSON 响应：先判 HTTP>=500 或 body.code=500（server failure，可重试）。
        if (response.status >= 500 || code === 500) {
          await this.applyNetworkFailure('server', forceAcl, responseRequestId);
          return this.getViewState();
        }
        if (seq < this.lastAppliedSeq) return this.getViewState();

        if (code === 0) {
          const data = envelope.data;
          if (data === null || data === undefined) {
            this.lastAppliedSeq = seq;
            await this.applyUnconfigured(identity, seq);
            return this.getViewState();
          }
          let config: NormalizedContractConfig;
          try {
            config = adaptContractConfig(data);
          } catch (error) {
            this.lastAppliedSeq = seq;
            this.applyInvalid(seq, error);
            return this.getViewState();
          }
          const etag = response.headers.get('etag') ?? '';
          await this.applyEnterpriseConfig(identity, config, etag, seq, responseRequestId);
          return this.getViewState();
        }
        if (code === 401) {
          this.lastAppliedSeq = seq;
          await this.applyAuthFailure('expired', 'expired', responseRequestId);
          return this.getViewState();
        }
        if (code === 112) {
          this.lastAppliedSeq = seq;
          const reason = ((envelope.data as Record<string, unknown> | null)?.reason === 'revoked')
            ? 'revoked'
            : 'expired';
          await this.applyAuthFailure(reason, reason, responseRequestId);
          return this.getViewState();
        }
        if (code === 403) {
          this.lastAppliedSeq = seq;
          const reasonRaw = (envelope.data as Record<string, unknown> | null)?.reason;
          const reason = typeof reasonRaw === 'string' ? reasonRaw : '';
          await this.applyForbidden(reason, responseRequestId);
          return this.getViewState();
        }
        if (code === 404) {
          this.lastAppliedSeq = seq;
          this.state.platformUnsupportedAt = this.now();
          this.state.active = undefined;
          this.state.newVersion = undefined;
          this.state.lastError = actionError(
            'platform-unsupported',
            '平台暂不支持企业配置，已使用通用内置清单',
            false,
            this.now(),
            responseRequestId,
          );
          this.state.phase = 'platform-unsupported';
          this.state.source = 'builtin';
          this.cancelAutoRetry();
          this.retryAttempt = 0;
          this.emit();
          return this.getViewState();
        }
        if (code === 115) {
          this.lastAppliedSeq = seq;
          const required = (envelope.data as Record<string, unknown> | null)?.required_version;
          this.applyVersionBlocked(typeof required === 'string' ? required : undefined, responseRequestId);
          return this.getViewState();
        }
        if (code === 321) {
          this.lastAppliedSeq = seq;
          this.applyAuthNotActive(seq, responseRequestId);
          return this.getViewState();
        }

        this.lastAppliedSeq = seq;
        this.applyUnknownCode(code, responseRequestId);
        return this.getViewState();
      } finally {
        clearTimeout(timer);
        this.requests.delete(request);
      }
    }
  }

  // ── 响应应用 ──────────────────────────────────────────────────────────

  private async applyEnterpriseConfig(
    identity: ReturnType<ContractConfigService['currentIdentity']>,
    incoming: NormalizedContractConfig,
    etag: string,
    seq: number,
    requestId?: string,
  ): Promise<void> {
    const nowMs = this.now();
    const currentActive = this.state.active;
    if (currentActive && incoming.configVersion < currentActive.config.configVersion) {
      this.state.phase = 'stale';
      this.state.source = currentActive ? 'cache' : 'builtin';
      this.state.lastError = actionError(
        'regression',
        `服务端返回的配置版本（v${incoming.configVersion}）低于当前版本（v${currentActive.config.configVersion}），已忽略`,
        false,
        nowMs,
        requestId,
      );
      this.cancelAutoRetry();
      this.retryAttempt = 0;
      this.emit();
      return;
    }

    const sameVersion = currentActive && incoming.configVersion === currentActive.config.configVersion;
    if (sameVersion && currentActive) {
      // 同版本 ETag 变化（ACL）：只刷 knowledge/etag，保留规则/模板等内容，不产生 newVersion。
      const merged: NormalizedContractConfig = {
        ...currentActive.config,
        knowledge: incoming.knowledge,
      };
      const active: InternalActiveConfig = {
        ...currentActive,
        etag,
        etagMatched: true,
        fetchedAt: iso(nowMs),
        stale: false,
        config: merged,
        updatedAt: merged.updatedAt,
        publishedAt: merged.publishedAt,
        publishedBy: { ...merged.publishedBy },
      };
      this.state.active = active;
      this.state.phase = 'ready';
      this.state.source = 'enterprise';
      this.state.lastError = undefined;
      this.state.lastCheckedAt = iso(nowMs);
      this.state.lastNetworkSuccessAt = nowMs;
      this.state.explicitUnconfigured = false;
      this.state.platformUnsupportedAt = undefined;
      this.cancelAutoRetry();
      this.retryAttempt = 0;
      await this.writeCache(identity, active).catch((error) => this.log('warn', 'write config cache failed', error));
      this.emit();
      return;
    }

    const hadActive = Boolean(currentActive);
    const active: InternalActiveConfig = {
      configVersion: incoming.configVersion,
      updatedAt: incoming.updatedAt,
      publishedAt: incoming.publishedAt,
      publishedBy: { ...incoming.publishedBy },
      fetchedAt: iso(nowMs),
      stale: false,
      etagMatched: false,
      etag,
      config: incoming,
    };
    this.state.active = active;
    this.state.phase = 'ready';
    this.state.source = 'enterprise';
    this.state.lastError = undefined;
    this.state.lastCheckedAt = iso(nowMs);
    this.state.lastNetworkSuccessAt = nowMs;
    this.state.explicitUnconfigured = false;
    this.state.platformUnsupportedAt = undefined;
    if (hadActive && currentActive && incoming.configVersion > currentActive.config.configVersion) {
      this.state.newVersion = {
        configVersion: incoming.configVersion,
        updatedAt: incoming.updatedAt,
        discoveredFrom: 'config',
      };
    } else if (!hadActive && this.state.newVersion
      && this.state.newVersion.configVersion <= incoming.configVersion) {
      this.state.newVersion = undefined;
    }
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    await this.writeCache(identity, active).catch((error) => this.log('warn', 'write config cache failed', error));
    this.emit();
  }

  private async writeCache(
    identity: ReturnType<ContractConfigService['currentIdentity']>,
    active: InternalActiveConfig,
  ): Promise<void> {
    if (!identity.origin) return;
    const cache: ConfigCacheFile = {
      cacheVersion: 3,
      platformOrigin: identity.origin,
      userKey: identity.userKey,
      etag: active.etag,
      configVersion: active.config.configVersion,
      updatedAt: active.config.updatedAt,
      fetchedAt: active.fetchedAt,
      lastCheckedAt: this.state.lastCheckedAt ?? active.fetchedAt,
      config: active.config,
    };
    await writeConfigCache(this.dataDir, cache);
  }

  private async applyUnconfigured(
    identity: ReturnType<ContractConfigService['currentIdentity']>,
    seq: number,
  ): Promise<void> {
    void seq;
    const nowMs = this.now();
    this.state.phase = 'unconfigured';
    this.state.source = 'builtin';
    this.state.active = undefined;
    this.state.newVersion = undefined;
    this.state.lastError = undefined;
    this.state.explicitUnconfigured = true;
    this.state.lastCheckedAt = iso(nowMs);
    this.state.platformUnsupportedAt = undefined;
    this.state.lastNetworkSuccessAt = nowMs;
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    if (identity.origin) {
      await clearConfigCache(this.dataDir, identity.userKey).catch((error) => {
        this.log('warn', 'clear config cache failed', error);
      });
    }
    this.emit();
  }

  private applyInvalid(seq: number, error: unknown): void {
    void seq;
    const nowMs = this.now();
    const message = error instanceof ContractConfigValidationError
      ? `企业配置内容无效：${error.message}`
      : '企业配置内容无效';
    this.state.lastError = actionError('invalid', message, false, nowMs);
    this.state.phase = 'stale';
    this.state.source = this.state.active ? 'cache' : 'builtin';
    if (this.state.active) this.state.active.stale = true;
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    this.emit();
  }

  private async applyAuthFailure(
    reason: 'expired' | 'revoked',
    mode: 'expired' | 'revoked',
    requestId?: string,
  ): Promise<void> {
    const identity = this.currentIdentity();
    await Promise.resolve(this.platform.handleAuthFailure(reason)).catch((error) => {
      this.log('warn', 'platform handleAuthFailure failed', error);
    });
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    this.abortActiveRequests();
    this.resetMemoryState(identity.userKey);
    this.state.phase = 'auth-required';
    this.state.source = 'builtin';
    this.state.lastError = actionError(
      'auth',
      mode === 'revoked' ? '该设备已被注销，请重新登录' : '平台登录已失效，请重新登录',
      false,
      this.now(),
      requestId,
    );
    if (identity.origin) {
      await clearConfigCache(this.dataDir, identity.userKey).catch((error) => {
        this.log('warn', 'clear config cache failed', error);
      });
    }
    this.emit();
  }

  private async applyForbidden(reason: string, requestId?: string): Promise<void> {
    const nowMs = this.now();
    if (reason === 'client_access_disabled') {
      this.platform.noteAccessDisabled();
      this.state.phase = 'access-disabled';
      this.state.source = this.state.active ? 'cache' : 'builtin';
      this.state.lastError = actionError(
        'forbidden',
        '该部署未开放客户端接入',
        false,
        nowMs,
        requestId,
      );
      this.cancelAutoRetry();
      this.retryAttempt = 0;
      this.emit();
      return;
    }
    if (reason === 'acl_not_ready') {
      // 保留票与缓存文件；本次不展示企业内容，回退通用内置并标「权限未就绪」，不重试。
      this.state.active = undefined;
      this.state.newVersion = undefined;
      this.state.phase = 'ready';
      this.state.source = 'builtin';
      this.state.lastError = actionError('forbidden', '权限未就绪', false, nowMs, requestId);
      this.state.explicitUnconfigured = false;
      this.cancelAutoRetry();
      this.retryAttempt = 0;
      this.emit();
      return;
    }
    if (reason === 'account_disabled') {
      await this.applyAuthFailure('expired', 'expired', requestId);
      this.state.lastError = actionError('auth', '账号已停用，请联系管理员', false, nowMs, requestId);
      this.emit();
      return;
    }
    this.state.phase = this.state.active ? 'stale' : 'stale';
    this.state.source = this.state.active ? 'cache' : 'builtin';
    this.state.lastError = actionError('forbidden', '无权访问企业配置', false, nowMs, requestId);
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    this.emit();
  }

  private applyVersionBlocked(requiredVersion: string | undefined, requestId?: string): void {
    const message = requiredVersion
      ? `客户端版本过低，请升级到 ${requiredVersion} 后使用`
      : '客户端版本过低，请升级后使用';
    this.state.phase = 'stale';
    this.state.source = this.state.active ? 'cache' : 'builtin';
    this.state.lastError = actionError('server', message, false, this.now(), requestId);
    if (this.state.active) this.state.active.stale = true;
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    this.emit();
  }

  private applyAuthNotActive(seq: number, requestId?: string): void {
    if (seq < this.lastAppliedSeq) return;
    this.lastAppliedSeq = seq;
    this.state.phase = 'stale';
    this.state.source = this.state.active ? 'cache' : 'builtin';
    this.state.lastError = actionError(
      'server',
      '平台授权尚未激活，请联系管理员',
      false,
      this.now(),
      requestId,
    );
    if (this.state.active) this.state.active.stale = true;
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    this.emit();
  }

  private applyUnknownCode(code: number, requestId?: string): void {
    this.state.phase = 'stale';
    this.state.source = this.state.active ? 'cache' : 'builtin';
    this.state.lastError = actionError(
      'invalid',
      `平台返回了无法识别的配置状态（${Number.isFinite(code) ? code : '未知'}）`,
      false,
      this.now(),
      requestId,
    );
    if (this.state.active) this.state.active.stale = true;
    this.cancelAutoRetry();
    this.retryAttempt = 0;
    this.emit();
  }

  private async applyNetworkFailure(
    kind: 'network' | 'server',
    forceAcl: boolean,
    requestId?: string,
  ): Promise<void> {
    const nowMs = this.now();
    this.state.lastError = actionError(
      kind,
      kind === 'server' ? '平台服务暂时不可用，请稍后重试' : '无法连接平台，请稍后重试',
      true,
      nowMs,
      requestId,
    );
    if (this.state.active) {
      this.state.phase = 'stale';
      this.state.source = 'cache';
      this.state.active.stale = true;
    } else if (this.state.explicitUnconfigured) {
      // status:none 显式未配置：5xx 不复活旧缓存，保持未配置/内置 + 可重试错误条。
      this.state.phase = 'unconfigured';
      this.state.source = 'builtin';
    } else {
      this.state.phase = 'stale';
      this.state.source = 'builtin';
    }
    this.emit();
    this.scheduleAutoRetry(forceAcl);
  }

  // ── 自动退避重试（2s/10s/30s 最多 3 次 + 手动）────────────────────────

  private cancelAutoRetry(): void {
    if (this.retryCancel) {
      const cancel = this.retryCancel;
      this.retryCancel = null;
      try { cancel(); } catch { /* ignore */ }
    }
  }

  private scheduleAutoRetry(forceAcl: boolean): void {
    if (this.disposed || this.retryCancel) return;
    const maxAttempts = this.retryDelays.length;
    if (maxAttempts === 0 || this.retryAttempt >= maxAttempts) return;
    const delay = this.retryDelays[Math.min(this.retryAttempt, maxAttempts - 1)];
    this.retryAttempt += 1;
    this.retryForceAcl = forceAcl;
    let ran = false;
    this.retryCancel = this.scheduleRetry(delay, () => {
      if (ran) return;
      ran = true;
      this.retryCancel = null;
      if (this.disposed) return;
      const task = this.runAutoRetry().catch((error) => {
        this.log('warn', 'contract config auto retry failed', error);
      });
      this.trackBackground(task);
    });
  }

  private async runAutoRetry(): Promise<void> {
    const ticket = this.platform.ticket();
    if (!ticket || this.disposed) return;
    const identity = this.currentIdentity();
    if (identity.userKey !== this.state.userKey) return;
    await this.ensureIdentityCache(identity);
    await this.performRequest(this.retryForceAcl, identity);
  }

  private trackBackground(task: Promise<unknown>): void {
    this.idleEpoch += 1;
    const settled = task.then(() => undefined, () => undefined);
    this.background.add(settled);
    void settled.then(() => { this.background.delete(settled); });
  }

  async whenIdle(): Promise<void> {
    for (;;) {
      const epoch = this.idleEpoch;
      await Promise.all([...this.inflight.values()]);
      await Promise.all([...this.background]);
      if (epoch === this.idleEpoch && this.inflight.size === 0) return;
    }
  }

  private abortActiveRequests(): void {
    for (const request of this.requests) {
      request.abortByService = true;
      try { request.controller.abort(); } catch { /* already aborted */ }
    }
    this.requests.clear();
    this.lastAppliedSeq = ++this.requestSeq;
  }

  /** W4 可用：active 完整归一化配置（含规则全文，仅 Main）。 */
  getActiveConfig(): NormalizedContractConfig | null {
    return this.state.active?.config ?? null;
  }

  /** W4 startReview 用：原子写 users/<userKey>/reviews/<reviewId>/config-snapshot.json。 */
  async pinForReview(reviewId: string): Promise<PinnedConfigSnapshot> {
    const identity = this.currentIdentity();
    await this.ensureIdentityCache(identity);
    const active = this.state.active;
    const law = this.resolveLawSnapshot?.();
    const resolvedLawRef = law && law.source !== 'none'
      ? { id: law.id, version: law.version, checksum: law.checksum }
      : { id: BUNDLED_LAW_POINTER.id, version: BUNDLED_LAW_POINTER.version, checksum: BUNDLED_LAW_POINTER.checksum };
    // N4b：pin 顶层 lawLibrary 保留配置 pointer（不是已解析本地快照指针），否则 orchestrator 二次
    // resolve 会把「配置 pointer ≠ 本地快照」误判为 aligned，丢失 D4「快照版本 ≠ 平台版本」。
    const configured = active?.config.lawLibrary;
    const configuredPointer = configured && configured.id && configured.version && configured.checksum
      ? { id: configured.id, version: configured.version, checksum: configured.checksum }
      : null;
    const lawRef = active ? (configuredPointer ?? resolvedLawRef) : resolvedLawRef;
    const lawSnapshotSource = law && law.source !== 'none' ? law.source : 'bundled';
    const builtin = createBuiltinConfig(
      resolvedLawRef.id
        ? { id: resolvedLawRef.id, version: resolvedLawRef.version, updatedAt: BUNDLED_LAW_POINTER.updatedAt, checksum: resolvedLawRef.checksum, entryCount: BUNDLED_LAW_POINTER.entryCount }
        : undefined,
    );
    const snapshot: PinnedConfigSnapshot = {
      schemaVersion: 1,
      reviewId,
      userKey: identity.userKey,
      source: active ? 'enterprise' : 'builtin',
      configVersion: active ? active.config.configVersion : null,
      ...(active && active.etag ? { etag: active.etag } : {}),
      ...(active ? {
        updatedAt: active.config.updatedAt,
        publishedAt: active.config.publishedAt,
        publishedBy: { ...active.config.publishedBy },
      } : {}),
      config: active ? structuredCloneSafe(active.config) : builtin,
      seedVersion: this.seedVersion,
      lawLibrary: lawRef,
      lawSnapshotSource,
      knowledge: active
        ? structuredCloneSafe(active.config.knowledge)
        : structuredCloneSafe(builtin.knowledge),
    };
    const file = reviewConfigSnapshotPath(this.dataDir, identity.userKey, reviewId);
    await mkdir(dirname(file), { recursive: true });
    const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await writeFile(temp, JSON.stringify(snapshot), 'utf8');
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return snapshot;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAutoRetry();
    this.abortActiveRequests();
    this.listeners.clear();
  }
}

function structuredCloneSafe<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}
