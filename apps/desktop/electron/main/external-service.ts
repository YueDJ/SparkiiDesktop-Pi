import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import type { ContextFileBytes } from './context-files.js';
import {
  declareExternalTool, validateExternalArgs,
  type ExternalToolDefinition, type ToolResult,
} from '@sparkii/connectors';
import type {
  AgentDataSimpleResult, ConnectorConfigResult, ConnectorMode,
  ConnectorPublicConfig, ConnectorRequest, ConnectorRequestResult, ConnectorSubscribeResult,
  DraftPromptContext,
} from '../preload/api-types.js';

export interface ExternalContextOpenRequest {
  agentId: string;
  action: string;
  context: DraftPromptContext;
  files?: ContextFileBytes[];
}
export type ExternalContextOpenResult = { ok: true; data?: unknown } | Extract<AgentDataSimpleResult, { ok: false }>;
export type ExternalLocalActionResult = { ok: true; data?: unknown } | Extract<AgentDataSimpleResult, { ok: false }>;
export type ExternalContextOpener = (owner: string, request: ExternalContextOpenRequest) => Promise<ExternalContextOpenResult>;

export interface ExternalServiceDefinition {
  id: string;
  defaultMode: ConnectorMode;
  credentialRequired: boolean;
  mockTransport(request: {
    method: ConnectorRequest['method']; path: string;
    query?: ConnectorRequest['query']; json?: unknown; bytes?: Uint8Array;
    multipart?: ConnectorRequest['multipart'];
    headers?: Record<string, string>; idempotencyKey?: string; signal?: AbortSignal;
  }): Promise<{ status: number; headers: Record<string, string>; data: unknown }>;
  mockSubscribe?(request: { path: string; signal?: AbortSignal; lastEventId?: string }): AsyncIterable<unknown>;
  /** Service-owned terminal-event policy; a clean EOF otherwise resumes the stream. */
  subscriptionComplete?(request: ConnectorRequest, event: unknown): boolean;
  tools?: ExternalToolDefinition[];
  /** Optional main-owned executor for local-only tools; it never enters the HTTP transport. */
  localExecutor?(toolName: string, args: Record<string, unknown>, owner: string): Promise<ToolResult | undefined>;
  /** Optional service-owned remote mapping; the hub retains auth, target checks, transport and audit. */
  remoteExecutor?(input: {
    toolName: string;
    args: Record<string, unknown>;
    owner: string;
    targetTenderId?: string;
    target?: Record<string, unknown>;
    request(request: ConnectorRequest): Promise<ToolResult>;
  }): Promise<ToolResult | undefined>;
  /** Typed renderer adapter for main-owned local mutations; it never enters the HTTP transport. */
  localAction?(owner: string, action: string, args: Record<string, unknown>): Promise<ExternalLocalActionResult>;
  /** High-frequency read projections: successful calls are not audited (failures still are). */
  quietLocalActions?: readonly string[];
  /** Typed renderer write adapter. Arbitrary non-GET requests are denied without one. */
  rendererAction?(input: {
    owner: string;
    action: string;
    request: ConnectorRequest;
    transport(request: ConnectorRequest): Promise<ConnectorRequestResult>;
    validateTarget(targetTenderId: string, action: string): Promise<AgentDataSimpleResult>;
    confirm(summary: string): Promise<boolean>;
  }): Promise<ConnectorRequestResult>;
  configRole?: 'admin';
  /** Exchange a deployment-issued tenant credential for a server-verified user token. */
  userToken?: { path: '/v1/auth/token' };
  /** Optional service-owned catalogue checked before any target id reaches the network. */
  targetCatalog?(owner: string): Promise<{ ok: true; ids: readonly string[] } | { ok: false; error: { code: string; message: string } }>;
  /** Name of the immutable target argument revalidated at proposal execution. */
  targetArgument?: string;
  /** Optional main-owned bytes fetched from an already verified team target for cross-agent handoff. */
  contextFiles?(input: {
    owner: string;
    targetTenderId: string;
    target: Record<string, unknown>;
    request(request: ConnectorRequest): Promise<ConnectorRequestResult>;
  }): Promise<{ ok: true; files: ContextFileBytes[] } | { ok: false; error: { code: string; message: string } }>;
}

export interface ExternalServiceOptions {
  dataDir: string;
  audit: AuditStore;
  safeStorage: import('./agent-data-service.js').AgentDataStorage;
  fetchImpl?: typeof fetch;
  confirmAction?(owner: string, serviceId: string, action: string, summary: string): Promise<boolean>;
  desktopUser?(): string;
  now?: () => number;
  /**
   * 平台票（设计 v1.2 §3.3 / D1）：平台模式下 `/v1/*` 直接吃 `spk_`，不再换 12h 票；
   * 返回值只在本进程内使用，绝不交给 renderer。
   */
  platformTicket?(): Promise<string | null> | string | null;
  /**
   * 旧连接闸门：平台登录存在或 `legacy.supersededAt` 已写时，旧 Key 取不出来。
   * 这是「界面上没有输入框」与「数据层不再使用旧 Key」之间唯一可靠的那道门。
   */
  legacyBlocked?(): Promise<boolean> | boolean;
  /** 平台票被判 401/112：顺序由 platform-session 负责，这里只报告。 */
  onPlatformAuthFailure?(): void;
}
interface StoredConfig {
  mode: ConnectorMode | 'disabled'; baseUrl?: string; timeoutMs?: number;
  tokenEncrypted?: string; tokenOrigin?: string;
  userTokenEncrypted?: string; userTokenOrigin?: string; userTokenExpiresAt?: number; userTokenUserId?: string;
  /** superseded 事务写入；旧连接只保留地址与凭据供诊断，永不参与连接。 */
  superseded?: boolean;
  purgedAt?: string;
}
export interface ExternalServiceIdentity { userId: string; tenantId: string; roles: string[] }
interface Operation { controller: AbortController; owner: string }
interface Subscription extends Operation { service: string; subscriptionId: string }
interface HttpResult { status: number; headers: Record<string, string>; data: unknown }

const SERVICE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FORBIDDEN_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'host', 'cookie', 'set-cookie', 'connection',
  'content-length', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer',
]);
const SENSITIVE_RESPONSE_HEADERS = new Set(['authorization', 'proxy-authorization', 'set-cookie', 'cookie']);
const DEFAULT_TIMEOUT = 30_000;
const MAX_RETRIES = 2;

class ConnectorServiceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function isCancelled(error: unknown): boolean {
  return error instanceof ConnectorServiceError && ['ABORTED', 'CANCELLED'].includes(error.code)
    || error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name);
}

function error(code: string, message: string): AgentDataSimpleResult {
  return { ok: false, error: { code, message } };
}
function requestError(code: string, message: string, extra: Partial<Extract<ConnectorRequestResult, { ok: false }>['error']> = {}): ConnectorRequestResult {
  return { ok: false, error: { code, message, ...extra } };
}
function header(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}
function retryAfterMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.min(date - Date.now(), 30_000)) : undefined;
}
function validateBaseUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) throw new Error('baseUrl is required');
  const url = new URL(raw);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || url.pathname !== '/' || !url.hostname) throw new Error('baseUrl must be an HTTPS origin');
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    || /^10\./.test(url.hostname) || /^192\.168\./.test(url.hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('cleartext HTTP is allowed only for loopback/private development origins');
  return url;
}
function validatePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/v1/') || raw.length > 2048 || /[?#\\\0]/.test(raw)) {
    throw new Error('connector path must begin with /v1/ and cannot change origin');
  }
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw new Error('invalid connector path encoding'); }
  const parts = decoded.split('/').slice(1);
  if (parts.some((part) => part === '.' || part === '..' || part.includes('\\') || part.includes(':') || !part.trim())) {
    throw new Error('connector path traversal is not allowed');
  }
  if (decoded !== raw) {
    // Percent-encoded ids are permitted, but encoded separators/dot segments are not.
    if (/%2f|%5c/i.test(raw)) throw new Error('encoded path separators are not allowed');
  }
  let nested = decoded;
  for (let depth = 0; depth < 3 && /%[0-9a-f]{2}/i.test(nested); depth += 1) {
    try { nested = decodeURIComponent(nested); }
    catch { throw new Error('invalid connector path encoding'); }
    if (/%2f|%5c/i.test(nested) || nested.split('/').some((part) => part === '.' || part === '..' || part.includes('\\'))) {
      throw new Error('nested encoded path traversal is not allowed');
    }
  }
  return raw;
}
function validateRequest(raw: ConnectorRequest): ConnectorRequest {
  if (!raw || typeof raw !== 'object') throw new Error('invalid connector request');
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(raw.method)) throw new Error('unsupported method');
  const path = validatePath(raw.path);
  if (raw.json !== undefined && raw.bytes !== undefined) throw new Error('choose json or bytes, not both');
  if (raw.idempotencyKey !== undefined && !/^[A-Za-z0-9._:-]{1,200}$/.test(raw.idempotencyKey)) throw new Error('invalid idempotency key');
  if (raw.signalId !== undefined && !/^[A-Za-z0-9:_-]{1,200}$/.test(raw.signalId)) throw new Error('invalid signal id');
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.headers ?? {})) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower) || lower.startsWith('x-sparkii-')) throw new Error('renderer cannot override protected headers');
    if (typeof value !== 'string' || value.includes('\r') || value.includes('\0') || value.length > 8192) throw new Error('invalid header');
    headers[key] = value;
  }
  if (raw.bytes !== undefined && (!(raw.bytes instanceof Uint8Array) || raw.bytes.length > 32 * 1024 * 1024)) throw new Error('invalid request bytes');
  if (raw.multipart !== undefined) {
    const multipart = raw.multipart;
    if (!multipart || typeof multipart !== 'object' || Array.isArray(multipart)
      || Object.keys(multipart).some((key) => !['field', 'filename', 'contentType'].includes(key))
      || typeof multipart.field !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(multipart.field)
      || typeof multipart.filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(multipart.filename)
      || typeof multipart.contentType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(multipart.contentType)
      || !(raw.bytes instanceof Uint8Array) || raw.json !== undefined) throw new Error('invalid multipart request');
  }
  const query = Object.fromEntries(Object.entries(raw.query ?? {}).filter(([, value]) => value !== undefined));
  return { ...raw, path, headers, query };
}
function multipartBody(request: ConnectorRequest): { contentType: string; body: ArrayBuffer } {
  const boundary = `----sparkii-${randomUUID()}`;
  const multipart = request.multipart!;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${multipart.field}"; filename="${multipart.filename}"\r\nContent-Type: ${multipart.contentType}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([head, Buffer.from(request.bytes!), tail]);
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
  };
}

function abortError(): ConnectorServiceError {
  return new ConnectorServiceError('ABORTED', 'operation cancelled');
}
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const done = () => { signal.removeEventListener('abort', onAbort); resolve(); };
    const timer = setTimeout(done, ms);
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Generic main-side service hub. Tokens and config stay in this process. */
export class ExternalServiceHub {
  private readonly services = new Map<string, ExternalServiceDefinition>();
  private readonly operations = new Map<string, Operation>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly subscriptionOwners = new Map<string, string>();
  private readonly configDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly userTokenExchanges = new Map<string, Promise<StoredConfig>>();
  private contextOpener: ExternalContextOpener | undefined;

  constructor(private readonly options: ExternalServiceOptions) {
    this.configDir = join(options.dataDir, 'external-services');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  register(definition: ExternalServiceDefinition): void {
    if (!SERVICE_ID.test(definition.id) || this.services.has(definition.id)) throw new Error('invalid or duplicate service id');
    for (const tool of definition.tools ?? []) {
      if (tool.contextHandoff && (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(tool.contextHandoff.agentId)
        || typeof tool.contextHandoff.action !== 'string' || !tool.contextHandoff.action)) {
        throw new Error('invalid external tool context handoff');
      }
    }
    this.services.set(definition.id, definition);
  }

  setContextOpener(opener: ExternalContextOpener): void { this.contextOpener = opener; }

  private service(id: unknown): ExternalServiceDefinition {
    if (typeof id !== 'string' || !SERVICE_ID.test(id) || !this.services.has(id)) throw new ConnectorServiceError('UNKNOWN_SERVICE', 'unknown external service');
    return this.services.get(id)!;
  }

  private configFile(service: string): string {
    return join(this.configDir, `${service}.json`);
  }

  private credentialOrigin(config: StoredConfig): string {
    return config.baseUrl ? validateBaseUrl(config.baseUrl).origin : '';
  }

  private assertCredentialOrigin(config: StoredConfig): void {
    const origin = this.credentialOrigin(config);
    if (config.tokenEncrypted && (typeof config.tokenOrigin !== 'string' || config.tokenOrigin !== origin)) {
      throw Object.assign(new Error('credential is bound to a different service origin'), { code: 'CREDENTIAL_ORIGIN_MISMATCH' });
    }
    if (config.userTokenEncrypted && (typeof config.userTokenOrigin !== 'string' || config.userTokenOrigin !== origin)) {
      throw Object.assign(new Error('user credential is bound to a different service origin'), { code: 'CREDENTIAL_ORIGIN_MISMATCH' });
    }
  }

  private readConfig(service: ExternalServiceDefinition, allowCredentialMismatch = false): StoredConfig {
    const file = this.configFile(service.id);
    if (!existsSync(file)) return { mode: service.defaultMode };
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    // Config is main-owned; reject replacement/link attacks rather than following them.
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 1024 * 1024) throw new Error('unsafe service config');
    let parsed: StoredConfig;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredConfig; }
    catch { throw Object.assign(new Error('service config is corrupt'), { code: 'CONFIG_CORRUPT' }); }
    if (!parsed || !['mock', 'live', 'disabled'].includes(parsed.mode)) throw Object.assign(new Error('service config is corrupt'), { code: 'CONFIG_CORRUPT' });
    if (parsed.baseUrl !== undefined) validateBaseUrl(parsed.baseUrl);
    if (parsed.timeoutMs !== undefined && (!Number.isInteger(parsed.timeoutMs) || parsed.timeoutMs < 1000 || parsed.timeoutMs > 120_000)) throw new Error('invalid service timeout');
    if (parsed.tokenEncrypted !== undefined && (typeof parsed.tokenEncrypted !== 'string' || parsed.tokenEncrypted.length > 1024 * 1024)) throw new Error('invalid encrypted credential');
    if (parsed.tokenOrigin !== undefined && (typeof parsed.tokenOrigin !== 'string' || parsed.tokenOrigin.length > 2048)) throw new Error('invalid credential origin');
    if (parsed.userTokenEncrypted !== undefined && (typeof parsed.userTokenEncrypted !== 'string' || parsed.userTokenEncrypted.length > 1024 * 1024)) throw new Error('invalid encrypted user credential');
    if (parsed.userTokenOrigin !== undefined && (typeof parsed.userTokenOrigin !== 'string' || parsed.userTokenOrigin.length > 2048)) throw new Error('invalid user credential origin');
    if (parsed.userTokenExpiresAt !== undefined && (!Number.isSafeInteger(parsed.userTokenExpiresAt) || parsed.userTokenExpiresAt < 0)) throw new Error('invalid user credential expiry');
    if (parsed.userTokenUserId !== undefined && (typeof parsed.userTokenUserId !== 'string' || !parsed.userTokenUserId || parsed.userTokenUserId.length > 256 || /[\r\n\0]/.test(parsed.userTokenUserId))) throw new Error('invalid user credential subject');
    if (parsed.userTokenEncrypted && (!parsed.userTokenOrigin || parsed.userTokenExpiresAt === undefined || !parsed.userTokenUserId)) throw new Error('incomplete user credential');
    if (!allowCredentialMismatch) this.assertCredentialOrigin(parsed);
    return parsed;
  }

  private writeConfig(service: ExternalServiceDefinition, config: StoredConfig): void {
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    const file = this.configFile(service.id);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
      if (!lstatSync(file, { bigint: true }).isFile()) throw new Error('unsafe service config');
    } finally { rmSync(temp, { force: true }); }
  }

  private token(config: StoredConfig): string | undefined {
    if (!config.tokenEncrypted) return undefined;
    this.assertCredentialOrigin(config);
    if (!this.options.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('DPAPI unavailable'), { code: 'DPAPI_UNAVAILABLE' });
    try { return this.options.safeStorage.decryptString(Buffer.from(config.tokenEncrypted, 'base64')); }
    catch { throw Object.assign(new Error('credential is corrupt'), { code: 'CREDENTIAL_CORRUPT' }); }
  }

  private async exchangeUserToken(
    service: ExternalServiceDefinition, config: StoredConfig, bootstrapOverride?: string, persist = true,
  ): Promise<StoredConfig> {
    if (!service.userToken || config.mode !== 'live') return config;
    const userId = this.options.desktopUser?.();
    if (!userId || userId.length > 256 || /[\r\n\0]/.test(userId)) throw Object.assign(new Error('desktop user assertion is unavailable'), { code: 'USER_ASSERTION_UNAVAILABLE' });
    const bootstrap = bootstrapOverride ?? this.token(config);
    if (!bootstrap) throw Object.assign(new Error('tenant exchange credential is required'), { code: 'NOT_CONFIGURED' });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT);
    try {
      const result = await this.once(service, config, {
        method: 'POST', path: service.userToken.path, json: { userId },
      }, controller, bootstrap);
      const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
        ? result.data as Record<string, unknown> : null;
      const accessToken = data?.accessToken;
      if (result.status < 200 || result.status >= 300 || typeof accessToken !== 'string'
        || !accessToken || accessToken.length > 64 * 1024 || /[\r\n\0]/.test(accessToken)) {
        throw Object.assign(new Error('user token exchange failed'), { code: 'USER_TOKEN_EXCHANGE_FAILED' });
      }
      const now = this.options.now?.() ?? Date.now();
      const expiresAt = typeof data?.expiresAt === 'string' ? Date.parse(data.expiresAt) : NaN;
      const expiresIn = data?.expiresIn;
      const expiry = Number.isFinite(expiresAt) ? expiresAt
        : typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0 && expiresIn <= 86_400
          ? now + expiresIn * 1000 : NaN;
      if (!Number.isSafeInteger(expiry) || expiry <= now + 30_000) {
        throw Object.assign(new Error('user token expiry is missing or invalid'), { code: 'USER_TOKEN_EXCHANGE_FAILED' });
      }
      if (!this.options.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('DPAPI unavailable'), { code: 'DPAPI_UNAVAILABLE' });
      const next: StoredConfig = {
        ...config,
        userTokenEncrypted: this.options.safeStorage.encryptString(accessToken).toString('base64'),
        userTokenOrigin: this.credentialOrigin(config),
        userTokenExpiresAt: expiry,
        userTokenUserId: userId,
      };
      if (persist) {
        const current = this.readConfig(service, true);
        if (current.baseUrl !== config.baseUrl || current.tokenEncrypted !== config.tokenEncrypted || current.tokenOrigin !== config.tokenOrigin) {
          throw Object.assign(new Error('service configuration changed during token exchange'), { code: 'CONFIG_CHANGED' });
        }
        this.writeConfig(service, next);
      }
      return next;
    } finally { clearTimeout(timeout); }
  }

  private async ensureUserToken(service: ExternalServiceDefinition, config: StoredConfig): Promise<{ config: StoredConfig; token?: string; platform?: boolean }> {
    // 旧连接闸门（设计 v1.2 §6.5 第 1 条）：平台票存在或已标 superseded，旧 Key 取不出来。
    if (config.mode === 'disabled' || await this.options.legacyBlocked?.()) return { config, token: undefined };
    const platform = await this.options.platformTicket?.() ?? null;
    if (platform) {
      // 平台票就是 `/v1/*` 的唯一凭据：不换票、不落盘、不进 renderer。
      return { config, token: platform, platform: true };
    }
    if (!service.userToken || config.mode === 'mock') return { config, token: this.token(config) };
    if (config.userTokenEncrypted && config.userTokenExpiresAt !== undefined
      && config.userTokenUserId === this.options.desktopUser?.()
      && config.userTokenExpiresAt > (this.options.now?.() ?? Date.now()) + 30_000) {
      this.assertCredentialOrigin(config);
      if (!this.options.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('DPAPI unavailable'), { code: 'DPAPI_UNAVAILABLE' });
      try {
        return { config, token: this.options.safeStorage.decryptString(Buffer.from(config.userTokenEncrypted, 'base64')) };
      } catch { throw Object.assign(new Error('user credential is corrupt'), { code: 'CREDENTIAL_CORRUPT' }); }
    }
    const pending = this.userTokenExchanges.get(service.id) ?? this.exchangeUserToken(service, config);
    this.userTokenExchanges.set(service.id, pending);
    try {
      const next = await pending;
      return { config: next, token: this.options.safeStorage.decryptString(Buffer.from(next.userTokenEncrypted!, 'base64')) };
    } finally {
      if (this.userTokenExchanges.get(service.id) === pending) this.userTokenExchanges.delete(service.id);
    }
  }

  private async assertConfigRole(service: ExternalServiceDefinition, config: StoredConfig, tokenOverride?: string): Promise<StoredConfig> {
    if (!service.configRole || config.mode === 'mock' || config.mode === 'disabled') return config;
    const platform = await this.options.platformTicket?.() ?? null;
    const authenticated = service.userToken && !platform
      ? await this.exchangeUserToken(service, config, tokenOverride, false)
      : config;
    const token = platform
      ?? (service.userToken
        ? this.options.safeStorage.decryptString(Buffer.from(authenticated.userTokenEncrypted!, 'base64'))
        : tokenOverride ?? this.token(config));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT);
    try {
      const result = await this.once(service, authenticated, { method: 'GET', path: '/v1/me' }, controller, token);
      const claims = result.data as { userId?: unknown; roles?: unknown } | null;
      const expectedUser = this.options.desktopUser?.();
      if (result.status < 200 || result.status >= 300 || !claims || !Array.isArray(claims.roles) || !claims.roles.includes(service.configRole)
        || service.userToken && expectedUser !== undefined && claims.userId !== expectedUser) {
        throw Object.assign(new Error('administrator role required'), { code: 'ROLE_DENIED' });
      }
      return authenticated;
    } finally { clearTimeout(timeout); }
  }

  private async audit(owner: string, action: string, service: string, decision: string, metadata: Record<string, string> = {}): Promise<void> {
    await this.options.audit.append({
      actor: owner, action: `connector.${action}`, resource: `external-service:${service}`,
      decision, payloadSummary: Object.entries(metadata).map(([key, value]) => `${key}=${value}`).join(' '),
    });
  }

  private ownerSession(owner: string): string | undefined {
    return owner.startsWith('session:') ? owner.slice('session:'.length) : undefined;
  }

  async identity(owner: string, serviceId: string): Promise<ExternalServiceIdentity> {
    const service = this.service(serviceId);
    const config = this.readConfig(service);
    const authenticated = await this.ensureUserToken(service, config);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT);
    try {
      const result = await this.once(service, authenticated.config, { method: 'GET', path: '/v1/me' }, controller, authenticated.token);
      const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
        ? result.data as Record<string, unknown> : null;
      const expectedUser = this.options.desktopUser?.();
      const roles = Array.isArray(data?.roles)
        ? [...new Set(data.roles.filter((role): role is string => typeof role === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(role)))]
        : [];
      if (result.status < 200 || result.status >= 300 || typeof data?.userId !== 'string' || !data.userId
        || typeof data.tenantId !== 'string' || !data.tenantId || !roles.length
        || config.mode === 'live' && service.userToken && expectedUser !== undefined && data.userId !== expectedUser) {
        throw Object.assign(new Error('service identity verification failed'), { code: 'IDENTITY_DENIED' });
      }
      await this.audit(owner, 'identity.verified', serviceId, 'allowed', { userId: data.userId, tenantId: data.tenantId });
      return { userId: data.userId, tenantId: data.tenantId, roles };
    } finally { clearTimeout(timeout); }
  }

  getConfig(serviceId: string): ConnectorPublicConfig {
    const service = this.service(serviceId);
    const config = this.readConfig(service);
    const hasToken = Boolean(config.tokenEncrypted);
    return {
      ok: true, mode: config.mode === 'disabled' ? 'mock' : config.mode,
      // superseded 的旧连接只作诊断，永远不算「已配置」。
      configured: config.mode !== 'disabled' && (config.mode === 'mock' || Boolean(config.baseUrl && (!service.credentialRequired || hasToken))),
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
    };
  }

  /** 旧连接 superseded 事务第 ② 步：改 disabled + superseded，保留地址与凭据供诊断。 */
  async supersedeLegacy(): Promise<void> {
    for (const service of this.services.values()) {
      if (!existsSync(this.configFile(service.id))) continue;
      const config = this.readConfig(service, true);
      this.writeConfig(service, { ...config, mode: 'disabled', superseded: true });
    }
  }

  /** 30 天清理：删掉旧凭据（票 / 兑换凭据），保留 baseUrl 与 supersededAt。 */
  async purgeLegacyCredentials(): Promise<void> {
    for (const service of this.services.values()) {
      if (!existsSync(this.configFile(service.id))) continue;
      const config = this.readConfig(service, true);
      const {
        tokenEncrypted: _token, tokenOrigin: _tokenOrigin,
        userTokenEncrypted: _userToken, userTokenOrigin: _userTokenOrigin,
        userTokenExpiresAt: _userTokenExpiresAt, userTokenUserId: _userTokenUserId,
        ...rest
      } = config;
      this.writeConfig(service, {
        ...rest,
        mode: 'disabled',
        superseded: true,
        purgedAt: new Date(this.options.now?.() ?? Date.now()).toISOString(),
      });
    }
  }

  async saveConfig(owner: string, serviceId: string, raw: { mode: ConnectorMode; baseUrl?: string; timeoutMs?: number; token?: string }): Promise<ConnectorConfigResult> {
    try {
      const service = this.service(serviceId);
      if (!raw || !['mock', 'live'].includes(raw.mode)) throw new Error('invalid connector mode');
      if (raw.timeoutMs !== undefined && (!Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1000 || raw.timeoutMs > 120_000)) throw new Error('invalid connector timeout');
      if (raw.token !== undefined && (typeof raw.token !== 'string' || !raw.token || raw.token.length > 64 * 1024 || /[\r\n\0]/.test(raw.token))) throw new Error('invalid credential');
      const previous = this.readConfig(service, true);
      const baseUrl = raw.baseUrl === undefined ? previous.baseUrl : validateBaseUrl(raw.baseUrl).origin;
      if (raw.mode === 'live' && !baseUrl) throw new Error('live mode requires baseUrl');
      const origin = baseUrl ? validateBaseUrl(baseUrl).origin : '';
      let tokenEncrypted = previous.tokenEncrypted;
      let tokenOrigin = previous.tokenOrigin;
      if (raw.token !== undefined) {
        if (!this.options.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('DPAPI unavailable'), { code: 'DPAPI_UNAVAILABLE' });
        tokenEncrypted = this.options.safeStorage.encryptString(raw.token).toString('base64');
        tokenOrigin = origin;
      } else if (tokenEncrypted && tokenOrigin !== origin) {
        if (raw.mode === 'live') throw Object.assign(new Error('credential is bound to a different service origin'), { code: 'CREDENTIAL_ORIGIN_MISMATCH' });
        tokenEncrypted = undefined;
        tokenOrigin = undefined;
      }
      if (raw.mode === 'live' && service.credentialRequired && !tokenEncrypted) throw new Error('live mode requires a credential');
      const candidate: StoredConfig = { mode: raw.mode, ...(baseUrl ? { baseUrl } : {}), ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}), ...(tokenEncrypted ? { tokenEncrypted } : {}), ...(tokenOrigin ? { tokenOrigin } : {}) };
      const authenticated = await this.assertConfigRole(service, candidate, raw.token);
      await this.audit(owner, 'config.save', serviceId, 'allowed');
      this.writeConfig(service, authenticated);
      await this.audit(owner, 'config.saved', serviceId, 'allowed', { mode: raw.mode });
      return this.getConfig(serviceId);
    } catch (e) {
      await this.audit(owner, 'config.denied', String(serviceId), 'denied').catch(() => undefined);
      return { ok: false, error: { code: (e as Error & { code?: string }).code ?? 'INVALID_CONFIG', message: 'external service configuration denied' } };
    }
  }

  async deleteCredential(owner: string, serviceId: string): Promise<AgentDataSimpleResult> {
    try {
      const service = this.service(serviceId);
      const previous = this.readConfig(service, true);
      await this.assertConfigRole(service, previous);
      await this.audit(owner, 'credential.delete', serviceId, 'allowed');
      const { tokenEncrypted: _token, tokenOrigin: _origin, userTokenEncrypted: _userToken, userTokenOrigin: _userOrigin, userTokenExpiresAt: _expiry, userTokenUserId: _userId, ...safe } = previous;
      this.writeConfig(service, safe);
      await this.audit(owner, 'credential.deleted', serviceId, 'allowed');
      return { ok: true };
    } catch {
      return error('DENIED', 'credential deletion denied');
    }
  }

  private url(config: StoredConfig, request: ConnectorRequest): URL {
    if (!config.baseUrl) throw new Error('live service has no baseUrl');
    const base = validateBaseUrl(config.baseUrl);
    const url = new URL(base.origin + request.path);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(key)) throw new Error('invalid query key');
      url.searchParams.append(key, String(value));
    }
    return url;
  }

  private async responseData(response: Response): Promise<unknown> {
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('application/json')) return await response.json();
    if (type.includes('text/') || type.includes('xml')) return await response.text();
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > 32 * 1024 * 1024) throw new Error('response too large');
    return bytes;
  }

  private async http(config: StoredConfig, request: ConnectorRequest, signal: AbortSignal, token: string | undefined): Promise<HttpResult> {
    const headers: Record<string, string> = { ...request.headers, accept: request.headers?.accept ?? 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (request.json !== undefined) headers['content-type'] = request.headers?.['content-type'] ?? 'application/json';
    if (request.idempotencyKey) headers['idempotency-key'] = request.idempotencyKey;
    const multipart = request.multipart ? multipartBody(request) : undefined;
    if (multipart) {
      for (const key of Object.keys(headers)) if (key.toLowerCase() === 'content-type') delete headers[key];
      headers['content-type'] = multipart.contentType;
    }
    const body = request.json !== undefined
      ? JSON.stringify(request.json)
      : multipart?.body ?? (request.bytes ? Uint8Array.from(request.bytes).buffer : undefined);
    const response = await this.fetchImpl(this.url(config, request), {
      method: request.method,
      headers,
      body,
      redirect: 'error',
      signal,
    });
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      throw new ConnectorServiceError('REDIRECT_DENIED', 'external service redirects are not allowed');
    }
    const rawHeaders = Object.fromEntries(response.headers.entries());
    const safeHeaders = Object.fromEntries(Object.entries(rawHeaders).filter(([key]) => !SENSITIVE_RESPONSE_HEADERS.has(key.toLowerCase())));
    const data = await this.responseData(response);
    return { status: response.status, headers: safeHeaders, data };
  }

  private async once(service: ExternalServiceDefinition, config: StoredConfig, request: ConnectorRequest, controller: AbortController, token: string | undefined): Promise<HttpResult> {
    if (config.mode === 'mock') {
      const result = await service.mockTransport({ ...request, signal: controller.signal });
      return { ...result, headers: Object.fromEntries(Object.entries(result.headers ?? {}).filter(([key]) => !SENSITIVE_RESPONSE_HEADERS.has(key.toLowerCase()))) };
    }
    return this.http(config, request, controller.signal, token);
  }

  async request(owner: string, serviceId: string, raw: ConnectorRequest, signalId?: string): Promise<ConnectorRequestResult> {
    if (raw?.method === 'GET') return this.transportRequest(owner, serviceId, raw, signalId);
    const requestId = randomUUID();
    try {
      const service = this.service(serviceId);
      const request = validateRequest(raw);
      if (request.multipart !== undefined) throw new ConnectorServiceError('ACTION_DENIED', 'renderer cannot supply multipart metadata');
      if (!request.action || !/^[a-z][a-z0-9._-]{0,63}$/.test(request.action) || !service.rendererAction) {
        throw new ConnectorServiceError('ACTION_REQUIRED', 'renderer writes require a declared action');
      }
      const result = await service.rendererAction({
        owner,
        action: request.action,
        request,
        transport: (next) => this.transportRequest(owner, serviceId, next, signalId),
        validateTarget: (targetTenderId, action) => this.validateTarget(owner, serviceId, targetTenderId, action),
        confirm: async (summary) => {
          if (!this.options.confirmAction) return false;
          return this.options.confirmAction(owner, serviceId, request.action!, summary);
        },
      });
      await this.audit(owner, `action.${result.ok ? 'completed' : 'denied'}`, serviceId, result.ok ? 'allowed' : 'denied', { action: request.action, requestId });
      return result;
    } catch (e) {
      const err = e instanceof ConnectorServiceError ? e : new ConnectorServiceError('ACTION_DENIED', 'external service action denied');
      await this.audit(owner, 'action.denied', String(serviceId), 'denied', { action: raw?.action ?? '', requestId }).catch(() => undefined);
      return requestError(err.code, err.message, { requestId });
    }
  }

  private async transportRequest(owner: string, serviceId: string, raw: ConnectorRequest, signalId?: string): Promise<ConnectorRequestResult> {
    const requestId = randomUUID();
    let operationId = '';
    let registeredController: AbortController | undefined;
    try {
      const service = this.service(serviceId);
      const request = validateRequest(raw);
      if (service.userToken && request.path === service.userToken.path) throw new ConnectorServiceError('ACTION_DENIED', 'token exchange is main-owned');
      let config = this.readConfig(service);
      if (config.mode === 'disabled') throw new ConnectorServiceError('NOT_CONFIGURED', 'legacy connection is superseded');
      if (config.mode === 'live' && !this.getConfig(serviceId).configured) throw new ConnectorServiceError('NOT_CONFIGURED', 'live service is not configured; mock fallback is disabled');
      if (!config.mode || !['mock', 'live'].includes(config.mode)) throw new Error('invalid connector mode');
      const authenticated = await this.ensureUserToken(service, config);
      config = authenticated.config;
      let token = authenticated.token;
      const usingPlatform = authenticated.platform === true;
      const controller = new AbortController();
      operationId = signalId ?? randomUUID();
      if (this.operations.has(operationId)) throw new ConnectorServiceError('OPERATION_EXISTS', 'signal id is already registered');
      this.operations.set(operationId, { controller, owner });
      registeredController = controller;
      const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT;
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      await this.audit(owner, 'request', serviceId, 'allowed', { method: request.method, path: request.path, requestId });
      try {
        let result: HttpResult | undefined;
        let lastError: unknown;
        let refreshed = false;
        const retryAllowed = request.method === 'GET' || Boolean(request.idempotencyKey);
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
          if (controller.signal.aborted) throw abortError();
          try {
            result = await this.once(service, config, request, controller, token);
            if (result.status === 401 && usingPlatform) {
              if (!refreshed) {
                // 契约 §3.2：至多一次重放，不带任何换票动作，仍 401 就地降级。
                refreshed = true;
                continue;
              }
              this.options.onPlatformAuthFailure?.();
              return requestError('PLATFORM_SESSION_EXPIRED', '平台登录已失效，请重新登录', { status: 401, requestId });
            }
            if (result.status === 401 && service.userToken && !refreshed) {
              const { userTokenEncrypted: _encrypted, userTokenOrigin: _origin, userTokenExpiresAt: _expiry, userTokenUserId: _userId, ...withoutUserToken } = config;
              config = withoutUserToken;
              this.writeConfig(service, config);
              const renewed = await this.ensureUserToken(service, config);
              config = renewed.config;
              token = renewed.token;
              refreshed = true;
              continue;
            }
            const retryAfter = retryAfterMs(header(result.headers, 'retry-after'));
            const retryable = result.status === 429 || result.status >= 500;
            if ((!retryable || !retryAllowed || attempt === MAX_RETRIES) && result.status < 400) break;
            lastError = requestError('HTTP_ERROR', 'external service returned an error', {
              status: result.status, requestId, retryable: retryable && retryAllowed && attempt < MAX_RETRIES,
              retryAfterMs: retryAfter,
            });
            if (!retryable || !retryAllowed || attempt === MAX_RETRIES) break;
          } catch (e) {
            if (isCancelled(e)) throw abortError();
            if (e instanceof ConnectorServiceError && e.code === 'REDIRECT_DENIED') throw e;
            lastError = e;
            if (!retryAllowed || attempt === MAX_RETRIES) break;
          }
          const wait = lastError && typeof lastError === 'object' && 'error' in lastError
            ? (lastError as { error?: { retryAfterMs?: number } }).error?.retryAfterMs
            : undefined;
          await delay(wait ?? Math.min(250 * 2 ** attempt, 2000), controller.signal);
        }
        if (!result) throw lastError instanceof ConnectorServiceError ? lastError : new ConnectorServiceError('CONNECTOR_IO', 'external service request failed');
        if (result.status >= 400) return lastError as ConnectorRequestResult;
        const publicRequestId = header(result.headers, 'x-request-id')?.slice(0, 200) || requestId;
        await this.audit(owner, 'request.completed', serviceId, 'allowed', { requestId: publicRequestId, status: String(result.status) });
        return { ok: true, status: result.status, headers: result.headers, data: result.data, requestId: publicRequestId };
      } finally { clearTimeout(timeout); }
    } catch (e) {
      const err = e instanceof ConnectorServiceError ? e : new ConnectorServiceError((e as Error & { code?: string }).code ?? 'CONNECTOR_DENIED', 'external service request denied');
      await this.audit(owner, 'request.denied', String(serviceId), err.code === 'ABORTED' ? 'failed' : 'denied', { requestId }).catch(() => undefined);
      return requestError(err.code, err.message, { requestId, retryable: err.code === 'CONNECTOR_IO' });
    } finally {
      if (registeredController && this.operations.get(operationId)?.controller === registeredController) this.operations.delete(operationId);
    }
  }

  cancel(owner: string, serviceId: string, operationId: string): AgentDataSimpleResult {
    this.service(serviceId);
    const operation = this.operations.get(operationId);
    if (!operation || operation.owner !== owner) return error('NOT_FOUND', 'operation not found');
    operation.controller.abort();
    this.operations.delete(operationId);
    return { ok: true };
  }

  async subscribe(owner: string, serviceId: string, raw: ConnectorRequest, emit: (event: unknown, subscriptionId: string) => void): Promise<ConnectorSubscribeResult> {
    let subscriptionId = '';
    try {
      const service = this.service(serviceId);
      const request = validateRequest(raw);
      if (request.method !== 'GET') throw new Error('SSE subscriptions must use GET');
      let config = this.readConfig(service);
      if (config.mode === 'disabled') throw new ConnectorServiceError('NOT_CONFIGURED', 'legacy connection is superseded');
      if (config.mode === 'live' && !this.getConfig(serviceId).configured) throw new ConnectorServiceError('NOT_CONFIGURED', 'live service is not configured; mock fallback is disabled');
      if (!service.mockSubscribe && config.mode === 'mock') throw new Error('service has no mock SSE transport');
      const authenticated = await this.ensureUserToken(service, config);
      config = authenticated.config;
      const token = authenticated.token;
      const controller = new AbortController();
      subscriptionId = randomUUID();
      this.subscriptions.set(subscriptionId, { service: serviceId, subscriptionId, owner, controller });
      this.subscriptionOwners.set(owner, subscriptionId);
      await this.audit(owner, 'subscribe', serviceId, 'allowed', { subscriptionId });
      void this.runSubscription(service, config, request, token, controller, emit, subscriptionId).catch(async (e) => {
        await this.audit(owner, 'subscribe.failed', serviceId, 'failed', { subscriptionId }).catch(() => undefined);
        if (!controller.signal.aborted) emit({ type: 'error', error: { code: e instanceof ConnectorServiceError ? e.code : 'SSE_IO', message: 'SSE stream failed' } }, subscriptionId);
      }).finally(() => {
        this.subscriptions.delete(subscriptionId);
        if (this.subscriptionOwners.get(owner) === subscriptionId) this.subscriptionOwners.delete(owner);
      });
      return { ok: true, subscriptionId };
    } catch (e) {
      if (subscriptionId) {
        this.subscriptions.delete(subscriptionId);
        if (this.subscriptionOwners.get(owner) === subscriptionId) this.subscriptionOwners.delete(owner);
      }
      return { ok: false, error: { code: (e as Error & { code?: string }).code ?? 'DENIED', message: 'subscription denied' } };
    }
  }

  private async runSubscription(
    service: ExternalServiceDefinition, config: StoredConfig, request: ConnectorRequest,
    token: string | undefined, controller: AbortController, emit: (event: unknown, subscriptionId: string) => void, subscriptionId: string,
  ): Promise<void> {
    let lastEventId: string | undefined;
    let reconnectMs = 1000;
    for (let attempt = 0; attempt < 3 && !controller.signal.aborted; attempt += 1) {
      try {
        const iterable = config.mode === 'mock'
          ? service.mockSubscribe!({ path: request.path, signal: controller.signal, lastEventId })
          : this.sse(config, request, token, controller.signal, lastEventId);
        for await (const event of iterable) {
          const record = event && typeof event === 'object' ? event as Record<string, unknown> : { data: event };
          if (typeof record.id === 'string') lastEventId = record.id;
          if (typeof record.retry === 'number' && record.retry >= 0) reconnectMs = Math.min(record.retry, 30_000);
          emit(record, subscriptionId);
          if (service.subscriptionComplete?.(request, record)) return;
        }
        if (attempt === 2) throw new ConnectorServiceError('SSE_RECONNECT_EXHAUSTED', 'SSE stream ended before a terminal event');
        await delay(reconnectMs, controller.signal);
        reconnectMs = Math.min(reconnectMs * 2, 30_000);
      } catch (e) {
        if (controller.signal.aborted || e instanceof ConnectorServiceError && ['ABORTED', 'REDIRECT_DENIED'].includes(e.code)) return;
        if (e instanceof ConnectorServiceError && e.code === 'SSE_AUTH' && service.userToken && attempt < 2) {
          const { userTokenEncrypted: _encrypted, userTokenOrigin: _origin, userTokenExpiresAt: _expiry, userTokenUserId: _userId, ...withoutUserToken } = config;
          config = withoutUserToken;
          this.writeConfig(service, config);
          const renewed = await this.ensureUserToken(service, config);
          config = renewed.config;
          token = renewed.token;
          continue;
        }
        if (attempt === 2) throw e;
        await delay(reconnectMs, controller.signal);
        reconnectMs = Math.min(reconnectMs * 2, 30_000);
      }
    }
  }

  private async *sse(config: StoredConfig, request: ConnectorRequest, token: string | undefined, signal: AbortSignal, lastEventId?: string): AsyncGenerator<unknown> {
    const headers: Record<string, string> = { ...request.headers, accept: 'text/event-stream' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (lastEventId) headers['last-event-id'] = lastEventId;
    const streamSignal = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT)]);
    try {
      const response = await this.fetchImpl(this.url(config, request), { method: 'GET', headers, redirect: 'error', signal: streamSignal });
      if (response.redirected || (response.status >= 300 && response.status < 400)) throw new ConnectorServiceError('REDIRECT_DENIED', 'SSE redirects are not allowed');
      if (!response.ok || !response.body) throw new ConnectorServiceError(response.status === 401 ? 'SSE_AUTH' : header(Object.fromEntries(response.headers.entries()), 'retry-after') ? 'SSE_RETRY' : 'SSE_IO', 'SSE connection failed');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!streamSignal.aborted) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          const event: Record<string, unknown> = {};
          const data: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('id:')) event.id = line.slice(3).trim();
            else if (line.startsWith('event:')) event.event = line.slice(6).trim();
            else if (line.startsWith('retry:') && Number.isFinite(Number(line.slice(6).trim()))) event.retry = Number(line.slice(6).trim());
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          }
          if (data.length) {
            const text = data.join('\n');
            try { event.data = JSON.parse(text); } catch { event.data = text; }
            yield event;
          }
        }
        if (done) return;
      }
    } catch (e) {
      if (signal.aborted) throw new ConnectorServiceError('ABORTED', 'SSE stream aborted');
      if (streamSignal.aborted) throw new ConnectorServiceError('SSE_TIMEOUT', 'SSE connection timed out');
      throw e;
    }
  }

  unsubscribe(owner: string, subscriptionId: string): AgentDataSimpleResult {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription || subscription.owner !== owner) return error('NOT_FOUND', 'subscription not found');
    subscription.controller.abort();
    this.subscriptions.delete(subscriptionId);
    if (this.subscriptionOwners.get(owner) === subscriptionId) this.subscriptionOwners.delete(owner);
    return { ok: true };
  }

  closeOwner(owner: string): void {
    for (const [id, op] of this.operations) if (op.owner === owner) { op.controller.abort(); this.operations.delete(id); }
    for (const [id, sub] of this.subscriptions) if (sub.owner === owner) { sub.controller.abort(); this.subscriptions.delete(id); }
    this.subscriptionOwners.delete(owner);
  }

  closeSession(sessionId: string): void { this.closeOwner(`session:${sessionId}`); }

  toolDefinitions(serviceId: string): ExternalServiceDefinition['tools'] { return this.service(serviceId).tools ?? []; }
  definitions(): ExternalToolDefinition[] { return [...this.services.values()].flatMap((service) => service.tools ?? []); }
  executableTools(serviceId: string) {
    this.service(serviceId);
    return (this.toolDefinitions(serviceId) ?? []).map((declaration) => declareExternalTool(
      declaration,
      (args, context) => this.invokeTool(serviceId, declaration.name, args, `session:${context.sessionId}`),
    ));
  }

  private async externalRole(owner: string, serviceId: string): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }> {
    try {
      const me = await this.transportRequest(owner, serviceId, { method: 'GET', path: '/v1/me' });
      if (!me.ok) return { ok: false, error: { code: 'ROLE_UNAVAILABLE', message: 'current user claims are unavailable' } };
      const claims = me.data as { roles?: unknown; userId?: unknown; tenantId?: unknown };
      if (!claims || typeof claims !== 'object' || !Array.isArray(claims.roles)
        || typeof claims.userId !== 'string' || !claims.userId
        || typeof claims.tenantId !== 'string' || !claims.tenantId
        || !claims.roles.some((role) => role === 'sales' || role === 'admin')) {
        return { ok: false, error: { code: 'ROLE_DENIED', message: 'no external service role is available' } };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: { code: 'ROLE_UNAVAILABLE', message: 'current user claims are unavailable' } };
    }
  }

  private safeTargetId(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value) && !/^[A-Za-z]:/.test(value);
  }

  private async teamTarget(owner: string, serviceId: string, targetTenderId: string, action: string): Promise<{ ok: true; target: Record<string, unknown> } | { ok: false; error: { code: string; message: string } }> {
    try {
      if (!this.safeTargetId(targetTenderId)) throw new Error('invalid target tender id');
      if (this.service(serviceId).targetCatalog) {
        const catalog = await this.service(serviceId).targetCatalog!(owner);
        if (!catalog.ok || !catalog.ids.includes(targetTenderId)) {
          await this.audit(owner, 'target.unknown_denied', serviceId, 'denied', { action }).catch(() => undefined);
          return catalog.ok
            ? { ok: false, error: { code: 'TARGET_UNKNOWN', message: 'target is not in the known team catalogue' } }
            : catalog;
        }
      }
      const role = await this.externalRole(owner, serviceId);
      if (!role.ok) return role;
      const result = await this.transportRequest(owner, serviceId, { method: 'GET', path: `/v1/tenders/${encodeURIComponent(targetTenderId)}` });
      if (!result.ok) return { ok: false, error: { code: result.error.code, message: 'target tender could not be verified' } };
      const target = result.data as Record<string, unknown> | null;
      if (!target || typeof target !== 'object' || target.id !== targetTenderId || target.privacy !== 'team') {
        await this.audit(owner, 'target.denied', serviceId, 'denied', { action, targetTenderId }).catch(() => undefined);
        return { ok: false, error: { code: 'TARGET_DENIED', message: 'target is missing, forged, or not a team tender' } };
      }
      await this.audit(owner, 'target.allowed', serviceId, 'allowed', { action, targetTenderId });
      return { ok: true, target };
    } catch {
      return { ok: false, error: { code: 'TARGET_DENIED', message: 'target could not be verified' } };
    }
  }

  serviceForTool(toolName: string): ExternalServiceDefinition | undefined {
    for (const service of this.services.values()) {
      if (service.tools?.some((tool) => tool.name === toolName)) return service;
    }
    return undefined;
  }

  async validateProposalTarget(owner: string, serviceId: string, toolName: string, payload: unknown): Promise<AgentDataSimpleResult> {
    const service = this.service(serviceId);
    const tool = service.tools?.find((candidate) => candidate.name === toolName);
    if (!tool || tool.local || tool.sideEffect === 'read' || !service.targetArgument) return { ok: true };
    const args = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const target = args[service.targetArgument];
    if (typeof target !== 'string') return error('TARGET_DENIED', 'frozen proposal has no target id');
    return this.validateTarget(owner, serviceId, target, `approval:${toolName}`);
  }

  async validateTarget(owner: string, serviceId: string, targetTenderId: string, action = 'button'): Promise<AgentDataSimpleResult> {
    const result = await this.teamTarget(owner, serviceId, targetTenderId, action);
    return result.ok ? { ok: true } : error(result.error.code, result.error.message);
  }

  async contextFiles(owner: string, serviceId: string, targetTenderId: string, action = 'openAgentWithContext'): Promise<{ ok: true; files: ContextFileBytes[]; target: Record<string, unknown> } | { ok: false; error: { code: string; message: string } }> {
    const service = this.service(serviceId);
    const target = await this.teamTarget(owner, serviceId, targetTenderId, action);
    if (!target.ok) return target;
    if (!service.contextFiles) return { ok: true, files: [], target: target.target };
    try {
      const result = await service.contextFiles({
        owner, targetTenderId, target: target.target,
        request: (request) => this.transportRequest(owner, serviceId, request),
      });
      if (!result.ok || !Array.isArray(result.files)) return { ok: false, error: { code: 'CONTEXT_FILES_DENIED', message: 'context files are unavailable' } };
      const rechecked = await this.teamTarget(owner, serviceId, targetTenderId, `${action}:context-files`);
      if (!rechecked.ok) return { ok: false, error: rechecked.error };
      if (JSON.stringify(rechecked.target) !== JSON.stringify(target.target)) {
        await this.audit(owner, 'target.changed_denied', serviceId, 'denied', { action, targetTenderId }).catch(() => undefined);
        return { ok: false, error: { code: 'TARGET_CHANGED', message: 'team target changed while context files were loaded' } };
      }
      await this.audit(owner, 'context.files_loaded', serviceId, 'allowed', { action, targetTenderId, count: String(result.files.length) }).catch(() => undefined);
      return { ok: true, files: result.files, target: rechecked.target };
    } catch {
      return { ok: false, error: { code: 'CONTEXT_FILES_DENIED', message: 'context files are unavailable' } };
    }
  }

  async invokeLocalAction(owner: string, serviceId: string, action: unknown, raw: unknown): Promise<ExternalLocalActionResult> {
    let requestId = '';
    try {
      const service = this.service(serviceId);
      if (typeof action !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(action) || !service.localAction) {
        throw new ConnectorServiceError('LOCAL_ACTION_REQUIRED', 'local renderer action is not declared');
      }
      requestId = randomUUID();
      const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const result = await service.localAction(owner, action, args);
      const quiet = result.ok && (service.quietLocalActions ?? []).includes(action);
      if (!quiet) await this.audit(owner, `local-action.${result.ok ? 'completed' : 'denied'}`, serviceId, result.ok ? 'allowed' : 'denied', { action, requestId }).catch(() => undefined);
      return result;
    } catch (e) {
      const err = e instanceof ConnectorServiceError ? e : new ConnectorServiceError('LOCAL_ACTION_DENIED', 'local renderer action denied');
      await this.audit(owner, 'local-action.denied', String(serviceId), 'denied', { action: typeof action === 'string' ? action : '', requestId }).catch(() => undefined);
      return { ok: false, error: { code: err.code, message: err.message } };
    }
  }

  /** Called by proposal execution as well as the button-path guard, immediately before a write. */
  async invokeTool(serviceId: string, toolName: string, value: unknown, owner = `session:platform`): Promise<ToolResult> {
    let service: ExternalServiceDefinition;
    try { service = this.service(serviceId); }
    catch { return { ok: false, error: { code: 'UNKNOWN_SERVICE', message: 'unknown external service' } }; }
    const declaration = service.tools?.find((tool) => tool.name === toolName);
    if (!declaration) return { ok: false, error: { code: 'UNKNOWN_TOOL', message: 'unknown external tool' } };
    const valid = validateExternalArgs(declaration, value);
    if (!valid.ok) return { ok: false, error: { code: 'INVALID_ARGS', message: valid.message } };
    const args = valid.args;
    if (declaration.local && service.localExecutor) {
      try {
        const result = await service.localExecutor(toolName, args, owner);
        if (result) {
          await this.audit(owner, `local-tool.${result.ok ? 'completed' : 'denied'}`, serviceId, result.ok ? 'allowed' : 'denied', { action: toolName, ...(this.safeTargetId(args.targetTenderId) ? { targetTenderId: args.targetTenderId } : {}) });
          return result;
        }
      } catch {
        await this.audit(owner, 'local-tool.failed', serviceId, 'failed', { action: toolName }).catch(() => undefined);
        return { ok: false, error: { code: 'LOCAL_TOOL_FAILED', message: 'local tool execution failed' } };
      }
    }
    if (declaration.local) return { ok: false, error: { code: 'LOCAL_TOOL_UNAVAILABLE', message: 'local tool executor is unavailable' } };
    const targetArgument = service.targetArgument;
    const hasTarget = Boolean(targetArgument && Object.prototype.hasOwnProperty.call(declaration.params.properties ?? {}, targetArgument));
    let targetTenderId: string | undefined;
    let target: { ok: true; target: Record<string, unknown> } | { ok: false; error: { code: string; message: string } } | undefined;
    if (hasTarget) {
      if (!targetArgument || !this.safeTargetId(args[targetArgument])) return { ok: false, error: { code: 'INVALID_ARGS', message: 'targetTenderId must be a safe string id' } };
      targetTenderId = args[targetArgument];
      target = await this.teamTarget(owner, serviceId, targetTenderId, toolName);
      if (!target.ok) return { ok: false, error: target.error };
    } else {
      const role = await this.externalRole(owner, serviceId);
      if (!role.ok) return { ok: false, error: role.error };
    }
    if (service.remoteExecutor) {
      try {
        const result = await service.remoteExecutor({
          toolName, args, owner,
          ...(targetTenderId ? { targetTenderId } : {}),
          ...(target?.ok ? { target: target.target } : {}),
          request: (request) => this.transportRequest(owner, serviceId, request).then((result) => result.ok
            ? { ok: true, data: result.data }
            : { ok: false, error: { code: result.error.code, message: result.error.message } }),
        });
        if (result) {
          await this.audit(owner, `tool.${result.ok ? 'completed' : 'denied'}`, serviceId, result.ok ? 'allowed' : 'denied', { action: toolName, ...(targetTenderId ? { targetTenderId } : {}) });
          return result;
        }
      } catch {
        await this.audit(owner, 'tool.failed', serviceId, 'failed', { action: toolName, ...(targetTenderId ? { targetTenderId } : {}) }).catch(() => undefined);
        return { ok: false, error: { code: 'TOOL_FAILED', message: 'external tool execution failed' } };
      }
    }
    if (declaration.contextHandoff) {
      if (!target?.ok) return { ok: false, error: { code: 'TARGET_DENIED', message: 'context handoff requires a team target' } };
      if (!this.contextOpener) {
        await this.audit(owner, 'context.blocked', serviceId, 'denied', { action: toolName, targetTenderId: targetTenderId ?? '' });
        return { ok: false, error: { code: 'CONTEXT_OPEN_UNAVAILABLE', message: 'cross-agent session creation is unavailable' } };
      }
      const files = await this.contextFiles(owner, serviceId, targetTenderId ?? '', toolName);
      if (!files.ok) {
        await this.audit(owner, 'context.blocked', serviceId, 'denied', { action: toolName, targetTenderId: targetTenderId ?? '' });
        return { ok: false, error: files.error };
      }
      const opened = await this.contextOpener(owner, {
        agentId: declaration.contextHandoff.agentId,
        action: declaration.contextHandoff.action,
        context: {
          profileId: declaration.contextHandoff.agentId,
          promptContext: { targetTenderId, tender: files.target, sourceTool: toolName },
        },
        files: files.files,
      });
      if (!opened.ok) {
        await this.audit(owner, 'context.blocked', serviceId, 'denied', { action: toolName, targetTenderId: targetTenderId ?? '' });
        return { ok: false, error: opened.error };
      }
      await this.audit(owner, 'context.opened', serviceId, 'allowed', { action: toolName, targetTenderId: targetTenderId ?? '' });
      return opened;
    } else return { ok: false, error: { code: 'UNKNOWN_TOOL', message: 'tool has no registered executor' } };
  }
}

