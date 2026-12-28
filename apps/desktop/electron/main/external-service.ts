import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import type { ContextFileBytes } from './context-files.js';
import type { RadarLifecycleService } from './radar-lifecycle-service.js';
import type { RadarAccountResolution } from './tender-radar-account.js';
import {
  BID_IMPORT_ACTION,
  type BidImportResult,
  type BidImportSource,
} from './bid-import.js';
import {
  declareExternalTool, isValidIfMatch, normalizeAccountConflictCurrent, normalizeConflictCurrent,
  normalizeContactConflictCurrent, normalizeOpportunityConflictCurrent, normalizeStageList, validateExternalArgs,
  type ExternalToolDefinition, type ToolResult,
} from '@sparkii/connectors';
import type {
  AgentDataSimpleResult, ConnectorConfigResult, ConnectorMode,
  ConnectorPublicConfig, ConnectorRequest, ConnectorRequestResult, ConnectorSubscribeResult,
} from '../preload/api-types.js';

/**
 * 工具通道的交接入口（PR-2）。**只留一个函数**：与按钮路径调的是**同一个**
 * `sparkii:bidImportTender` 实现（`bid-import.ts` 的 `createBidImportCommand`），
 * 这里不再有第二份「建会话」代码。
 *
 * 返回值就是命令的类型化结果，`invokeTool` 只负责把它翻译成 `ToolResult`。
 */
export type ExternalBidImporter = (request: {
  owner: string;
  serviceId: string;
  agentId: string;
  action: string;
  targetTenderId: string;
  source: BidImportSource;
}) => Promise<BidImportResult>;

export type ExternalLocalActionResult = { ok: true; data?: unknown } | Extract<AgentDataSimpleResult, { ok: false }>;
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
  /** Name of the immutable target argument revalidated at proposal execution. */
  targetArgument?: string;
  /** Optional main-owned bytes fetched from an already verified team target for cross-agent handoff. */
  contextFiles?(input: {
    owner: string;
    targetTenderId: string;
    target: Record<string, unknown>;
    request(request: ConnectorRequest): Promise<ConnectorRequestResult>;
    log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  }): Promise<{ ok: true; files: ContextFileBytes[] } | { ok: false; error: { code: string; message: string; requestId?: string } }>;
}

export interface ExternalServiceOptions {
  dataDir: string;
  audit: AuditStore;
  safeStorage: import('./agent-data-service.js').AgentDataStorage;
  fetchImpl?: typeof fetch;
  confirmAction?(owner: string, serviceId: string, action: string, summary: string): Promise<boolean>;
  now?: () => number;
  /**
   * 平台票（设计 v1.2 §3.3 / D1）：平台模式下 `/v1/*` 直接吃 `spk_`，不再换 12h 票；
   * 返回值只在本进程内使用，绝不交给 renderer。
   */
  platformTicket?(): Promise<string | null> | string | null;
  /**
   * `/v1/*` 可用的唯一判据（设计 v8 §2.0）：有票即可。
   * `effectiveToken` 先判它再判旧闸门，否则「有票 ⇒ 被闸门挡住」会让平台分支永不执行。
   */
  platformRoute?(): boolean;
  /** 托管态：票被 expired/revoked 清掉后仍为真（持久化 managedSince）。 */
  platformManaged?(): boolean;
  /**
   * 旧连接闸门：平台托管（含 expired/revoked/登录回滚后的无票态）或 `legacy.supersededAt`
   * 已写时，旧 Key 取不出来。这是「界面上没有输入框」与「数据层不再使用旧 Key」之间
   * 唯一可靠的那道门。
   */
  legacyBlocked?(): Promise<boolean> | boolean;
  /** 平台票被判 401/112：顺序由 platform-session 负责，这里只报告。 */
  onPlatformAuthFailure?(): void;
  /** 应用版本：每个平台/雷达请求都带 x-client-version（契约第 ③ 步版本闸）。 */
  clientVersion?: string;
  /** 平台模式下的同源地址（来自 bootstrap.server.base_url）：雷达地址随平台下发。 */
  platformBaseUrl?(): string | null;
  /** 用户登录时填的平台地址 origin：明文 HTTP 例外必须同时与它同源。 */
  platformLoginOrigin?(): string | null;
  /** 主进程日志：明文 origin 放行只记一次（可数），不刷屏。 */
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  /** 雷达信封 error.code=ACCESS_DISABLED：部署关闭客户端接入，不是会话失效。 */
  onPlatformAccessDisabled?(): void;
  /** Any `/v1` read GET 403 (FORBIDDEN/ACCESS_DISABLED): clear metadata cache/reset token, never clear login token. */
  onReadForbidden?(input: { serviceId: string; status: number; code?: string; owner: string; accountKey?: string }): Promise<void> | void;
  /** Main radar lifecycle cache (detail ETag/304, read-403 revocation, detail caching). */
  radarLifecycle?(): RadarLifecycleService | undefined;
  radarAccount?(): RadarAccountResolution;
  /** Any `/v1` read GET returning 403 FORBIDDEN/ACCESS_DISABLED enters the whole-permission revocation branch. */
  onRadarReadForbidden?(code: 'FORBIDDEN' | 'ACCESS_DISABLED', accountKey: string | undefined): void | Promise<void>;
  /** Any `/v1` read GET returning 401 flips sync status to auth_required (login clearing stays in platform-session). */
  onRadarAuthRequired?(accountKey: string | undefined): void | Promise<void>;
}
interface StoredConfig {
  mode: ConnectorMode | 'disabled'; baseUrl?: string; timeoutMs?: number;
  tokenEncrypted?: string; tokenOrigin?: string;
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
  'authorization', 'proxy-authorization', 'host', 'cookie', 'set-cookie', 'connection', 'x-client-version', 'x-request-id',
  'content-length', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer',
]);
const SENSITIVE_RESPONSE_HEADERS = new Set(['authorization', 'proxy-authorization', 'set-cookie', 'cookie']);
/**
 * timeoutMs semantics: ordinary request timeout AND SSE connect timeout (waiting for response
 * headers). It is NOT the SSE stream lifetime/idle timeout — long-lived streams and quiet periods
 * longer than timeoutMs stay open until the caller aborts or the server ends the stream. Half-open
 * streams are detected by the renderer supervisor's stall watchdog (GET /status reconcile).
 */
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
function validateBaseUrl(raw: unknown, platformOrigin?: string): URL {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) throw new Error('baseUrl is required');
  const url = new URL(raw);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || url.pathname !== '/' || !url.hostname) throw new Error('baseUrl must be an HTTPS origin');
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    || /^10\./.test(url.hostname) || /^192\.168\./.test(url.hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    // 平台同源反代例外：地址由平台下发，且**必须与用户登录时填的 base_url 同源**
    // （由调用方把两端 origin 对过再传进来）。登录/bootstrap 已经走同一条连接，
    // 再拒绝雷达请求只会让部署方“登录成功但雷达永远网络错误”。
    // 手填的旧地址、或被篡改的 bootstrap（server.base_url 与登录地址不同源）仍拒绝。
    //
    // TODO(tls): 部署域名与证书到位后删除这条例外，雷达与登录一起强制 HTTPS；
    // 不要把它留成“客户端接受任意明文”的永久口子。
    let sameAsLogin = false;
    if (platformOrigin) {
      try { sameAsLogin = new URL(platformOrigin).origin === url.origin; } catch { sameAsLogin = false; }
    }
    if (!sameAsLogin) throw new Error('cleartext HTTP is allowed only for loopback/private development origins');
  }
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
  if (raw.idempotencyKey !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(raw.idempotencyKey)) throw new ConnectorServiceError('INVALID_ARGS', 'invalid idempotency key');
  if (raw.maxRetries !== undefined && raw.maxRetries !== 0) throw new ConnectorServiceError('INVALID_ARGS', 'invalid maxRetries');
  if (raw.signalId !== undefined && !/^[A-Za-z0-9:_-]{1,200}$/.test(raw.signalId)) throw new Error('invalid signal id');
  if (raw.responseType !== undefined && raw.responseType !== 'bytes') throw new Error('invalid response type');
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.headers ?? {})) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower) || lower.startsWith('x-sparkii-')) throw new Error('renderer cannot override protected headers');
    if (typeof value !== 'string' || value.includes('\r') || value.includes('\0') || value.length > 8192) throw new Error('invalid header');
    if (lower === 'if-match' && !isValidIfMatch(value)) throw new ConnectorServiceError('INVALID_ARGS', 'If-Match must be W/"<revision>"');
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

/** 诊断 / 审计用的纯 origin：解析不了就留空，绝不写字面量地址。 */
function originOf(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try { return new URL(baseUrl).origin; } catch { return undefined; }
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
  /**
   * 唯一的导入入口（与按钮入 `sparkii:bidImportTender` 共用一个实例）。
   * 未注入时工具通道 fail-closed（`CONTEXT_OPEN_UNAVAILABLE`）。
   */
  private bidImporter: ExternalBidImporter | undefined;
  /** 已记过日志的明文平台 origin：只记一次，发版后能数部署数。 */
  private readonly plaintextOriginsLogged = new Set<string>();
  /** List/search ETag cache keyed by account + exact request fingerprint (never cross account/cursor/filter). */
  private readonly listEtagCache = new Map<string, { etag: string; data: unknown }>();
  private lastRadarAccountKey: string | undefined;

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

  setBidImporter(importer: ExternalBidImporter): void { this.bidImporter = importer; }

  /** Account switch/logout/permission revocation: never reuse list/search ETag or cached 304 data across scopes. */
  clearRadarEtagCache(): void {
    this.listEtagCache.clear();
    this.lastRadarAccountKey = undefined;
  }

  private clearRadarEtagCacheFor(accountKey: string | undefined): void {
    if (!accountKey) {
      this.listEtagCache.clear();
      return;
    }
    const prefix = `${accountKey}|`;
    for (const key of [...this.listEtagCache.keys()]) {
      if (key.startsWith(prefix)) this.listEtagCache.delete(key);
    }
  }

  /** Account switch/logout/auth failure: abort every in-flight external request (no old-account result lands later). */
  abortAllOperations(): void {
    for (const operation of this.operations.values()) operation.controller.abort();
    this.operations.clear();
  }

  private service(id: unknown): ExternalServiceDefinition {
    if (typeof id !== 'string' || !SERVICE_ID.test(id) || !this.services.has(id)) throw new ConnectorServiceError('UNKNOWN_SERVICE', 'unknown external service');
    return this.services.get(id)!;
  }

  private configFile(service: string): string {
    return join(this.configDir, `${service}.json`);
  }

  private credentialOrigin(config: StoredConfig): string {
    // 旧文件里可能存着平台同一个明文 origin（owner 的 tender-radar.json 就是
    // `http://1.94.55.61`）：读取时要与请求路径用同一条白名单，否者连
    // supersede 都无法读取旧文件（真机日志：legacy superseded failed: cleartext…）。
    return config.baseUrl ? validateBaseUrl(config.baseUrl, this.plaintextPlatformOrigin()).origin : '';
  }

  private assertCredentialOrigin(config: StoredConfig): void {
    const origin = this.credentialOrigin(config);
    if (config.tokenEncrypted && (typeof config.tokenOrigin !== 'string' || config.tokenOrigin !== origin)) {
      throw Object.assign(new Error('credential is bound to a different service origin'), { code: 'CREDENTIAL_ORIGIN_MISMATCH' });
    }
  }

  /**
   * 平台托管/平台路由态下，旧 external-services/*.json 只作历史诊断读取：
   * 不再校验旧 baseUrl 的明文规则，也不校验旧 credential 的 origin 绑定。
   * 非平台（纯本地/旧连接）路径保持原有校验语义不变。
   */
  private platformConfigBypass(): boolean {
    if (this.options.platformManaged?.() === true) return true;
    if (this.options.platformRoute?.() === true) return true;
    if (this.options.platformBaseUrl?.() && this.options.platformLoginOrigin?.()) return true;
    const ticket = this.options.platformTicket?.();
    if (ticket && typeof (ticket as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(ticket).catch(() => undefined);
      return false;
    }
    return Boolean(ticket);
  }

  private async platformActive(): Promise<boolean> {
    if (this.platformConfigBypass()) return true;
    const platform = await this.options.platformTicket?.() ?? null;
    return platform !== null && (this.options.platformRoute?.() ?? true);
  }

  private readConfig(service: ExternalServiceDefinition, allowCredentialMismatch = false, skipLegacyOriginValidation = false): StoredConfig {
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
    if (!skipLegacyOriginValidation && parsed.baseUrl !== undefined) validateBaseUrl(parsed.baseUrl, this.plaintextPlatformOrigin());
    if (parsed.timeoutMs !== undefined && (!Number.isInteger(parsed.timeoutMs) || parsed.timeoutMs < 1000 || parsed.timeoutMs > 120_000)) throw new Error('invalid service timeout');
    if (parsed.tokenEncrypted !== undefined && (typeof parsed.tokenEncrypted !== 'string' || parsed.tokenEncrypted.length > 1024 * 1024)) throw new Error('invalid encrypted credential');
    if (parsed.tokenOrigin !== undefined && (typeof parsed.tokenOrigin !== 'string' || parsed.tokenOrigin.length > 2048)) throw new Error('invalid credential origin');
    if (!skipLegacyOriginValidation && !allowCredentialMismatch) this.assertCredentialOrigin(parsed);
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

  /** 雷达信封的唯一枚举位是 error.code；平台信封的 data.reason 不在这条路径上解析。 */
  private radarErrorCode(result: HttpResult): string | undefined {
    const data = result.data !== null && typeof result.data === 'object' && !Array.isArray(result.data)
      ? result.data as { error?: unknown }
      : null;
    const error = data?.error;
    if (!error || typeof error !== 'object' || Array.isArray(error)) return undefined;
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }

  /** Parse a fixed `/v1/*` error envelope: `{error:{code,message,current?,allowedNextStages?}}` (contract v1.2 §7). */
  private radarEnvelopeError(result: HttpResult): {
    code: string; message?: string; current?: unknown; opportunityCurrent?: unknown;
    accountCurrent?: unknown; contactCurrent?: unknown; allowedNextStages?: string[];
  } | undefined {
    const data = result.data !== null && typeof result.data === 'object' && !Array.isArray(result.data)
      ? result.data as { error?: unknown }
      : null;
    const error = data?.error;
    if (!error || typeof error !== 'object' || Array.isArray(error)) return undefined;
    const source = error as Record<string, unknown>;
    const code = typeof source.code === 'string' && source.code ? source.code : undefined;
    if (!code) return undefined;
    const message = typeof source.message === 'string' && source.message.trim() ? source.message : undefined;
    const rawCurrent = source.current;
    // ACCOUNT_CONFLICT never carries/parses `current` (contract v1.2 §7.3).
    const skipCurrent = code === 'ACCOUNT_CONFLICT';
    const current = skipCurrent ? undefined : normalizeConflictCurrent(rawCurrent);
    let opportunityCurrent = skipCurrent ? undefined : normalizeOpportunityConflictCurrent(source.opportunityCurrent);
    let accountCurrent = skipCurrent ? undefined : normalizeAccountConflictCurrent(source.accountCurrent);
    let contactCurrent = skipCurrent ? undefined : normalizeContactConflictCurrent(source.contactCurrent);
    if (!skipCurrent && current === undefined) {
      if (opportunityCurrent === undefined) opportunityCurrent = normalizeOpportunityConflictCurrent(rawCurrent);
      if (accountCurrent === undefined && opportunityCurrent === undefined) accountCurrent = normalizeAccountConflictCurrent(rawCurrent);
      if (contactCurrent === undefined && opportunityCurrent === undefined && accountCurrent === undefined) {
        contactCurrent = normalizeContactConflictCurrent(rawCurrent);
      }
    }
    const allowedNextStages = skipCurrent ? undefined : normalizeStageList(source.allowedNextStages);
    return {
      code,
      ...(message ? { message } : {}),
      ...(current === undefined ? {} : { current }),
      ...(opportunityCurrent === undefined ? {} : { opportunityCurrent }),
      ...(accountCurrent === undefined ? {} : { accountCurrent }),
      ...(contactCurrent === undefined ? {} : { contactCurrent }),
      ...(allowedNextStages === undefined ? {} : { allowedNextStages }),
    };
  }

  private token(config: StoredConfig): string | undefined {
    if (!config.tokenEncrypted) return undefined;
    this.assertCredentialOrigin(config);
    if (!this.options.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('DPAPI unavailable'), { code: 'DPAPI_UNAVAILABLE' });
    try { return this.options.safeStorage.decryptString(Buffer.from(config.tokenEncrypted, 'base64')); }
    catch { throw Object.assign(new Error('credential is corrupt'), { code: 'CREDENTIAL_CORRUPT' }); }
  }


  private async effectiveToken(_service: ExternalServiceDefinition, config: StoredConfig): Promise<{ config: StoredConfig; token?: string; platform?: boolean }> {
    // ① 平台路由优先（B1）：有票就带平台票。原先旧闸门在平台分支之上，
    //    而「有票」恰好也满足旧闸门，于是平台分支永远不可达、雷达带着空 token 出去。
    const platform = await this.options.platformTicket?.() ?? null;
    if (platform !== null && (this.options.platformRoute?.() ?? true)) {
      // P1：平台态下地址一律取平台下发的同源 origin。旧文件里的 host 是旧连接，
      // 不能因为它存在就优先（否则「本机恰好已经改对」的机器绿灯、其它机器复发）。
      const baseUrl = this.options.platformBaseUrl?.() ?? config.baseUrl ?? undefined;
      return { config: baseUrl ? { ...config, baseUrl, mode: 'live' } : config, token: platform, platform: true };
    }
    // ② 旧连接闸门：disabled，或平台托管 / 已 superseded 时旧 Key 取不出来。
    if (config.mode === 'disabled' || await this.options.legacyBlocked?.()) return { config, token: undefined };
    return { config, token: this.token(config) };
  }

  private async assertConfigRole(service: ExternalServiceDefinition, config: StoredConfig, tokenOverride?: string): Promise<StoredConfig> {
    if (!service.configRole || config.mode === 'mock' || config.mode === 'disabled') return config;
    const platform = await this.options.platformTicket?.() ?? null;
    const token = platform ?? tokenOverride ?? this.token(config);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT);
    try {
      const result = await this.once(service, config, { method: 'GET', path: '/v1/me' }, controller, token);
      const claims = result.data as { userId?: unknown; roles?: unknown } | null;
      if (result.status < 200 || result.status >= 300 || !claims || !Array.isArray(claims.roles) || !claims.roles.includes(service.configRole)) {
        throw Object.assign(new Error('administrator role required'), { code: 'ROLE_DENIED' });
      }
      return config;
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
    const config = this.readConfig(service, false, await this.platformActive());
    const authenticated = await this.effectiveToken(service, config);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT);
    try {
      const result = await this.once(service, authenticated.config, { method: 'GET', path: '/v1/me' }, controller, authenticated.token);
      const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
        ? result.data as Record<string, unknown> : null;
      const roles = Array.isArray(data?.roles)
        ? [...new Set(data.roles.filter((role): role is string => typeof role === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(role)))]
        : [];
      if (result.status < 200 || result.status >= 300 || typeof data?.userId !== 'string' || !data.userId
        || typeof data.tenantId !== 'string' || !data.tenantId || !roles.length) {
        throw Object.assign(new Error('service identity verification failed'), { code: 'IDENTITY_DENIED' });
      }
      await this.audit(owner, 'identity.verified', serviceId, 'allowed', { userId: data.userId, tenantId: data.tenantId });
      return { userId: data.userId, tenantId: data.tenantId, roles };
    } finally { clearTimeout(timeout); }
  }

  getConfig(serviceId: string): ConnectorPublicConfig {
    const service = this.service(serviceId);
    const config = this.readConfig(service, false, this.platformConfigBypass());
    const hasToken = Boolean(config.tokenEncrypted);
    const managed = this.options.platformManaged?.() === true;
    // B2：不再把 `disabled` 翻译成 `mock`——那个谎言让「旧连接已停用」在界面上
    // 长得像「正在演示数据」。真相分两个字段说：mode 原样回带，managed/source 说明来源。
    const configured = managed || (config.mode !== 'disabled'
      && (config.mode === 'mock' || Boolean(config.baseUrl && (!service.credentialRequired || hasToken))));
    const baseUrl = managed
      ? this.options.platformBaseUrl?.() ?? config.baseUrl
      : config.baseUrl;
    return {
      ok: true,
      configured,
      mode: config.mode,
      source: managed ? 'platform' : 'local',
      managed,
      ...(config.mode === 'disabled' ? { superseded: true } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
    };
  }

  /** 旧连接 superseded 事务第 ② 步：改 disabled + superseded，保留地址与凭据供诊断。 */
  async supersedeLegacy(): Promise<void> {
    const skipLegacyOriginValidation = await this.platformActive();
    for (const service of this.services.values()) {
      if (!existsSync(this.configFile(service.id))) continue;
      const config = this.readConfig(service, true, skipLegacyOriginValidation);
      this.writeConfig(service, { ...config, mode: 'disabled', superseded: true });
    }
  }

  /** 30 天清理：删掉旧凭据（票 / 兑换凭据），保留 baseUrl 与 supersededAt。 */
  async purgeLegacyCredentials(): Promise<void> {
    const skipLegacyOriginValidation = await this.platformActive();
    for (const service of this.services.values()) {
      if (!existsSync(this.configFile(service.id))) continue;
      const config = this.readConfig(service, true, skipLegacyOriginValidation);
      const {
        tokenEncrypted: _token, tokenOrigin: _tokenOrigin,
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
    // 托管态整页不再提供入口（§2.1/§3.2），但旧 IPC / 旧渲染进程仍可能调用：
    // 直接返回 PLATFORM_MANAGED，不落盘、不碰旧凭据。
    if (this.options.platformManaged?.() === true) {
      await this.audit(owner, 'config.save', serviceId, 'denied', { reason: 'platform-managed' }).catch(() => undefined);
      return { ok: false, error: { code: 'PLATFORM_MANAGED', message: '连接由平台提供，无法在本机修改' } };
    }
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
      const { tokenEncrypted: _token, tokenOrigin: _origin, ...safe } = previous;
      this.writeConfig(service, safe);
      await this.audit(owner, 'credential.deleted', serviceId, 'allowed');
      return { ok: true };
    } catch {
      return error('DENIED', 'credential deletion denied');
    }
  }

  /**
   * 允许明文 HTTP 的平台 origin：**bootstrap 下发的地址与登录地址必须同源**。
   * 任何一端不同（或解析失败）都不放行——防止被篡改的 bootstrap 指向任意明文地址。
   */
  private plaintextPlatformOrigin(): string | undefined {
    const platform = this.options.platformBaseUrl?.();
    const login = this.options.platformLoginOrigin?.();
    if (!platform || !login) return undefined;
    try {
      const platformOrigin = new URL(platform).origin;
      return platformOrigin === new URL(login).origin ? platformOrigin : undefined;
    } catch {
      return undefined;
    }
  }

  /** Failure logging only: derive an origin hint from the stored config without trusting it for transport. */
  private configOriginHint(serviceId: string): string | undefined {
    try {
      const file = this.configFile(serviceId);
      if (!existsSync(file)) return undefined;
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 1024 * 1024) return undefined;
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { baseUrl?: unknown };
      return typeof parsed.baseUrl === 'string' ? originOf(parsed.baseUrl) : undefined;
    } catch { return undefined; }
  }

  /** Failure logs/returned errors must never carry tokens/keys. */
  private safeErrorText(text: string, secrets: string[] = []): string {
    let output = text.slice(0, 2000);
    for (const secret of secrets) {
      if (secret && secret.length >= 4) output = output.split(secret).join('[redacted]');
    }
    return output
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
      .replace(/sk-spk-[A-Za-z0-9_-]+/g, '[redacted]')
      .replace(/spk_[A-Za-z0-9_-]+/g, '[redacted]')
      .replace(/((?:token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]');
  }

  private notePlaintextOrigin(origin: string): void {
    if (this.plaintextOriginsLogged.has(origin)) return;
    this.plaintextOriginsLogged.add(origin);
    // 一次性、可数：event=plaintext_origin_allowed origin=… reason=platform_issued
    this.options.log?.('info', `plaintext_origin_allowed origin=${origin} reason=platform_issued`, {
      event: 'plaintext_origin_allowed',
      origin,
      reason: 'platform_issued',
    });
  }

  private url(config: StoredConfig, request: ConnectorRequest): URL {
    if (!config.baseUrl) throw new Error('live service has no baseUrl');
    const cleartextPlatform = this.plaintextPlatformOrigin();
    const base = validateBaseUrl(config.baseUrl, cleartextPlatform);
    if (cleartextPlatform && base.protocol === 'http:' && base.origin === cleartextPlatform) {
      this.notePlaintextOrigin(base.origin);
    }
    const url = new URL(base.origin + request.path);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(key)) throw new Error('invalid query key');
      url.searchParams.append(key, String(value));
    }
    return url;
  }

  private async responseData(response: Response, responseType?: ConnectorRequest['responseType']): Promise<unknown> {
    // Attachment downloads ask for bytes explicitly: content-type application/json / text/* / xml
    // must NOT be decoded into objects/strings, or the importer would reject a valid text attachment.
    if (responseType !== 'bytes') {
      const type = response.headers.get('content-type') ?? '';
      if (type.includes('application/json')) return await response.json();
      if (type.includes('text/') || type.includes('xml')) return await response.text();
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > 32 * 1024 * 1024) throw new Error('response too large');
    return bytes;
  }

  private async http(serviceId: string, config: StoredConfig, request: ConnectorRequest, signal: AbortSignal, token: string | undefined, onBeforeFetch?: () => void): Promise<HttpResult> {
    const headers: Record<string, string> = { ...request.headers, accept: request.headers?.accept ?? 'application/json' };
    if (this.options.clientVersion) headers['x-client-version'] = this.options.clientVersion;
    headers['x-request-id'] = randomUUID();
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
    const url = this.url(config, request);
    onBeforeFetch?.();
    const response = await this.fetchImpl(url, {
      method: request.method,
      headers,
      body,
      redirect: 'error',
      signal,
    });
    if (response.redirected || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
      throw new ConnectorServiceError('REDIRECT_DENIED', 'external service redirects are not allowed');
    }
    const rawHeaders = Object.fromEntries(response.headers.entries());
    const safeHeaders = Object.fromEntries(Object.entries(rawHeaders).filter(([key]) => !SENSITIVE_RESPONSE_HEADERS.has(key.toLowerCase())));
    // 304 Not Modified is a valid conditional-GET result (detail/list ETag boundary), not a redirect;
    // it has an empty body by contract: never try to parse JSON/bytes as an error payload.
    const data = response.status === 304 ? null : await this.responseData(response, request.responseType);
    // 每个请求都记服务端生成的 X-Request-Id：一个 id 可同时对上 ragflow 与 radar 日志。
    // 只记状态、枚举码、origin，不落票/口令/响应正文。
    const requestId = header(safeHeaders, 'x-request-id') ?? headers['x-request-id'];
    const origin = originOf(config.baseUrl);
    const routeMissing = response.status === 404 && typeof data === 'string';
    const errorCode = response.status >= 400
      ? this.radarErrorCode({ status: response.status, headers: safeHeaders, data }) ?? (routeMissing ? 'ROUTE_NOT_FOUND' : undefined)
      : undefined;
    this.options.log?.(response.status >= 400 ? 'warn' : 'info',
      response.status >= 400 ? 'external_request_failed' : 'external_request', {
        service: serviceId, method: request.method, path: request.path, origin,
        ...(response.status >= 400 ? { phase: 'transport' } : {}),
        status: response.status, requestId,
        ...(routeMissing ? { nonJson: 'text/plain' } : {}),
        ...(errorCode ? { errorCode } : {}),
      });
    return { status: response.status, headers: safeHeaders, data };
  }

  private async once(service: ExternalServiceDefinition, config: StoredConfig, request: ConnectorRequest, controller: AbortController, token: string | undefined, onBeforeFetch?: () => void): Promise<HttpResult> {
    if (config.mode === 'mock') {
      onBeforeFetch?.();
      const result = await service.mockTransport({ ...request, signal: controller.signal });
      return { ...result, headers: Object.fromEntries(Object.entries(result.headers ?? {}).filter(([key]) => !SENSITIVE_RESPONSE_HEADERS.has(key.toLowerCase()))) };
    }
    return this.http(service.id, config, request, controller.signal, token, onBeforeFetch);
  }

  /** Main-process coordinator sync GET: forced transport maxRetries=0 (coordinator owns retries). */
  async requestSync(
    owner: string,
    serviceId: string,
    raw: ConnectorRequest,
    opts: { signal?: AbortSignal; maxRetries?: number } = {},
  ): Promise<ConnectorRequestResult> {
    return this.transportRequest(owner, serviceId, raw, undefined, {
      maxRetries: opts.maxRetries ?? 0,
      ...(opts.signal ? { signal: opts.signal } : {}),
      internalSync: true,
    });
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

  private async transportRequest(
    owner: string,
    serviceId: string,
    raw: ConnectorRequest,
    signalId?: string,
    opts: { maxRetries?: number; signal?: AbortSignal; internalSync?: boolean } = {},
  ): Promise<ConnectorRequestResult> {
    const requestId = randomUUID();
    let operationId = '';
    let failureOrigin: string | undefined;
    let failureToken: string | undefined;
    let phase: 'preflight' | 'transport' = 'preflight';
    let registeredController: AbortController | undefined;
    try {
      const service = this.service(serviceId);
      let request = validateRequest(raw);
      const platformBypass = await this.platformActive();
      let config = this.readConfig(service, false, platformBypass);
      // 先拆谓词让平台分支可达（B1）：平台票在时旧闸门不再早退。
      const authenticated = await this.effectiveToken(service, config);
      config = authenticated.config;
      failureToken = authenticated.token;
      failureOrigin = originOf(config.baseUrl);
      // 平台态下 supersede 写的 `disabled` 是「平台接管」，不是失败；仅非平台时硬失败。
      if (config.mode === 'disabled' && !authenticated.platform) throw new ConnectorServiceError('NOT_CONFIGURED', 'legacy connection is superseded');
      if (!config.mode || !['mock', 'live'].includes(config.mode)) throw new Error('invalid connector mode');
      if (config.mode === 'live' && !authenticated.platform && !this.getConfig(serviceId).configured) throw new ConnectorServiceError('NOT_CONFIGURED', 'live service is not configured; mock fallback is disabled');
      const token = authenticated.token;
      const usingPlatform = authenticated.platform === true;
      const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? (request.maxRetries === 0 ? 0 : MAX_RETRIES)));
      const radarAccount = serviceId === 'tender-radar' ? this.options.radarAccount?.() : undefined;
      const radarAccountKey = radarAccount?.state === 'confirmed' ? radarAccount.accountKey : undefined;
      const radarLifecycle = serviceId === 'tender-radar' ? this.options.radarLifecycle?.() : undefined;
      const radarAccountCurrent = (): boolean => {
        if (!radarAccountKey) return false;
        const current = this.options.radarAccount?.();
        return current?.state === 'confirmed' && current.accountKey === radarAccountKey;
      };
      if (serviceId === 'tender-radar' && radarAccountKey !== this.lastRadarAccountKey) {
        this.listEtagCache.clear();
        this.lastRadarAccountKey = radarAccountKey;
      }
      let listCacheKey: string | undefined;
      let listEtagApplied = false;
      if (request.method === 'GET' && radarAccountKey && request.path === '/v1/tenders') {
        const fingerprint = Object.entries(request.query ?? {})
          .filter(([, value]) => value !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
          .join('&');
        listCacheKey = `${radarAccountKey}|${request.path}|${fingerprint}`;
        const cached = this.listEtagCache.get(listCacheKey);
        const hasIfNoneMatch = Object.keys(request.headers ?? {}).some((key) => key.toLowerCase() === 'if-none-match');
        if (cached && !hasIfNoneMatch) {
          request = { ...request, headers: { ...(request.headers ?? {}), 'If-None-Match': cached.etag } };
          listEtagApplied = true;
        }
      }
      let detailId: string | undefined;
      if (request.method === 'GET' && radarAccountKey && radarLifecycle && request.path !== '/v1/tenders/delta') {
        const match = /^\/v1\/tenders\/([^/]+)$/.exec(request.path);
        if (match) {
          try { detailId = decodeURIComponent(match[1]); } catch { detailId = undefined; }
          if (detailId) {
            const etag = radarLifecycle.detailEtag(radarAccountKey, detailId);
            const hasIfNoneMatch = Object.keys(request.headers ?? {}).some((key) => key.toLowerCase() === 'if-none-match');
            if (etag && !hasIfNoneMatch) {
              request = { ...request, headers: { ...(request.headers ?? {}), 'If-None-Match': etag } };
            }
          }
        }
      }
      const controller = new AbortController();
      const externalSignal = opts.signal;
      const onExternalAbort = (): void => controller.abort();
      if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
      operationId = signalId ?? randomUUID();
      if (this.operations.has(operationId)) throw new ConnectorServiceError('OPERATION_EXISTS', 'signal id is already registered');
      this.operations.set(operationId, { controller, owner });
      registeredController = controller;
      const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT;
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      // 审计带 origin（§4.1 前置）：没有它，「票到没到、打到哪」只能靠拓包。
      const origin = originOf(config.baseUrl);
      await this.audit(owner, 'request', serviceId, 'allowed', {
        method: request.method, path: request.path, requestId, ...(origin ? { origin } : {}),
      });
      try {
        let result: HttpResult | undefined;
        let lastError: unknown;
        let servedFrom304 = false;
        // Design §3.7 N6: only GET retries at the transport layer; every write (even with an
        // Idempotency-Key, including legacy writes) is exactly one HTTP attempt.
        const retryAllowed = request.method === 'GET';
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          if (controller.signal.aborted) throw abortError();
          try {
            result = await this.once(service, config, request, controller, token, () => { phase = 'transport'; });
            // `/v1` 未匹配路径是**纯文本 404**（4xx 但不是信封）：按路由不存在处理，
            // 不要当成 JSON 信封或权限错误；requestId 仍取服务端回写值。
            if (result.status === 404 && typeof result.data === 'string') {
              return requestError('ROUTE_NOT_FOUND', '平台未提供该接口（404 纯文本）', {
                status: 404, requestId: header(result.headers, 'x-request-id') ?? requestId,
              });
            }
            // 雷达信封：error.code=ACCESS_DISABLED（整个 /v1/* 共用），与平台信封的 data.reason 互不映射。
            const headerRequestId = header(result.headers, 'x-request-id')?.slice(0, 200) || requestId;
            const readForbiddenExempt = request.path === '/v1/usage' || request.path === '/v1/me';
            if (usingPlatform && this.radarErrorCode(result) === 'ACCESS_DISABLED') {
              if (serviceId !== 'tender-radar' || !radarAccountKey || radarAccountCurrent()) this.options.onPlatformAccessDisabled?.();
              if (request.method === 'GET' && !readForbiddenExempt) {
                if (serviceId === 'tender-radar') this.clearRadarEtagCacheFor(radarAccountKey);
                if (!opts.internalSync) {
                  if (serviceId === 'tender-radar') {
                    await this.options.onRadarReadForbidden?.('ACCESS_DISABLED', radarAccountKey);
                  }
                  try { await this.options.onReadForbidden?.({ serviceId, status: result.status, code: 'ACCESS_DISABLED', owner, ...(radarAccountKey ? { accountKey: radarAccountKey } : {}) }); } catch { /* cleanup best effort */ }
                }
              }
              return requestError('PLATFORM_ACCESS_DISABLED', '该部署未开放客户端接入', { status: result.status, requestId: headerRequestId });
            }
            if (result.status === 401 && usingPlatform) {
              // 401 never auto-retries (design §3.7/§4.2; N6 only retries 429/5xx): exactly 1 HTTP.
              if (request.method === 'GET' && serviceId === 'tender-radar') {
                this.clearRadarEtagCacheFor(radarAccountKey);
                if (!opts.internalSync) await this.options.onRadarAuthRequired?.(radarAccountKey);
              }
              if (serviceId !== 'tender-radar' || !radarAccountKey || radarAccountCurrent()) this.options.onPlatformAuthFailure?.();
              return requestError('PLATFORM_SESSION_EXPIRED', '平台登录已失效，请重新登录', { status: 401, requestId: headerRequestId });
            }
            if (result.status === 304 && request.method === 'GET' && listEtagApplied && listCacheKey) {
              const cached = this.listEtagCache.get(listCacheKey);
              if (cached) {
                servedFrom304 = true;
                result = { ...result, status: 200, data: cached.data };
                break;
              }
            }
            if (result.status === 304 && request.method === 'GET' && detailId && radarAccountKey && radarLifecycle && radarAccountCurrent()) {
              radarLifecycle.touchTenderFetchedAt(radarAccountKey, detailId);
              const cached = radarLifecycle.getTender(radarAccountKey, detailId);
              if (cached) {
                servedFrom304 = true;
                result = { ...result, status: 200, data: cached.payload };
                break;
              }
            }
            const retryAfter = retryAfterMs(header(result.headers, 'retry-after'));
            const retryable = result.status === 429 || result.status >= 500;
            if ((!retryable || !retryAllowed || attempt === maxRetries) && result.status < 400) break;
            const envelope = this.radarEnvelopeError(result);
            // B15 / #195: legacy/non-platform connections must not enter the platform read-403 cleanup branch.
            if (usingPlatform && result.status === 403 && request.method === 'GET' && !readForbiddenExempt) {
              const rawCode = this.radarErrorCode(result) ?? envelope?.code ?? 'FORBIDDEN';
              const hookCode = rawCode.includes('ACCESS_DISABLED') ? 'ACCESS_DISABLED' : rawCode === 'FORBIDDEN' ? 'FORBIDDEN' : rawCode;
              if (serviceId === 'tender-radar') this.clearRadarEtagCacheFor(radarAccountKey);
              if (!opts.internalSync) {
                if (serviceId === 'tender-radar' && (hookCode === 'FORBIDDEN' || hookCode === 'ACCESS_DISABLED')) {
                  await this.options.onRadarReadForbidden?.(hookCode, radarAccountKey);
                }
                try {
                  await this.options.onReadForbidden?.({
                    serviceId, status: result.status, code: envelope?.code ?? rawCode, owner,
                    ...(radarAccountKey ? { accountKey: radarAccountKey } : {}),
                  });
                } catch { /* cleanup best effort */ }
              }
            }
            if (result.status === 401 && request.method === 'GET' && serviceId === 'tender-radar') {
              this.clearRadarEtagCacheFor(radarAccountKey);
              if (!opts.internalSync) await this.options.onRadarAuthRequired?.(radarAccountKey);
            }
            lastError = envelope
              ? requestError(envelope.code, envelope.message ?? envelope.code, {
                status: result.status, requestId: headerRequestId, retryable: retryable && retryAllowed && attempt < maxRetries,
                retryAfterMs: retryAfter,
                ...(envelope.current === undefined ? {} : { current: envelope.current }),
                ...(envelope.opportunityCurrent === undefined ? {} : { opportunityCurrent: envelope.opportunityCurrent }),
                ...(envelope.accountCurrent === undefined ? {} : { accountCurrent: envelope.accountCurrent }),
                ...(envelope.contactCurrent === undefined ? {} : { contactCurrent: envelope.contactCurrent }),
                ...(envelope.allowedNextStages === undefined ? {} : { allowedNextStages: envelope.allowedNextStages }),
              })
              : requestError('HTTP_ERROR', 'external service returned an error', {
                status: result.status, requestId: headerRequestId, retryable: retryable && retryAllowed && attempt < maxRetries,
                retryAfterMs: retryAfter,
              });
            if (!retryable || !retryAllowed || attempt === maxRetries) break;
          } catch (e) {
            if (isCancelled(e)) throw abortError();
            if (e instanceof ConnectorServiceError && e.code === 'REDIRECT_DENIED') throw e;
            lastError = e;
            if (!retryAllowed || attempt === maxRetries) break;
          }
          const wait = lastError && typeof lastError === 'object' && 'error' in lastError
            ? (lastError as { error?: { retryAfterMs?: number } }).error?.retryAfterMs
            : undefined;
          await delay(wait ?? Math.min(250 * 2 ** attempt, 2000), controller.signal);
        }
        if (!result) {
          if (lastError instanceof ConnectorServiceError) throw lastError;
          const detail = lastError instanceof Error ? lastError.message : typeof lastError === 'string' ? lastError : '';
          throw new ConnectorServiceError('CONNECTOR_IO', this.safeErrorText(detail || 'external service request failed', failureToken ? [failureToken] : []));
        }
        if (result.status >= 400) return lastError as ConnectorRequestResult;
        const publicRequestId = header(result.headers, 'x-request-id')?.slice(0, 200) || requestId;
        if (!servedFrom304 && request.method === 'GET' && listCacheKey && result.status >= 200 && result.status < 300 && radarAccountCurrent()) {
          const etag = header(result.headers, 'etag');
          if (etag) {
            this.listEtagCache.set(listCacheKey, { etag, data: result.data });
            if (this.listEtagCache.size > 100) {
              const oldest = this.listEtagCache.keys().next().value;
              if (typeof oldest === 'string') this.listEtagCache.delete(oldest);
            }
          } else {
            this.listEtagCache.delete(listCacheKey);
          }
        }
        if (!servedFrom304 && request.method === 'GET' && detailId && radarAccountKey && radarLifecycle && result.status >= 200 && result.status < 300 && radarAccountCurrent()) {
          try { radarLifecycle.upsertTenderFromDetail(radarAccountKey, result.data); }
          catch { /* malformed detail must not fail the read */ }
        }
        await this.audit(owner, 'request.completed', serviceId, 'allowed', { requestId: publicRequestId, status: String(result.status) });
        return { ok: true, status: result.status, headers: result.headers, data: result.data, requestId: publicRequestId };
      } finally {
        clearTimeout(timeout);
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      }
    } catch (e) {
      const rawCode = e !== null && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string'
        ? (e as { code: string }).code
        : undefined;
      const originalMessage = e instanceof Error
        ? e.message
        : typeof e === 'string' ? e : '';
      const err = e instanceof ConnectorServiceError
        ? e
        : new ConnectorServiceError(rawCode || 'CONNECTOR_DENIED', originalMessage || 'external service request denied');
      const safeMessage = this.safeErrorText(err.message, failureToken ? [failureToken] : []);
      const logOrigin = failureOrigin
        ?? originOf(this.options.platformBaseUrl?.() ?? undefined)
        ?? this.configOriginHint(String(serviceId));
      const method = raw !== null && typeof raw === 'object' && typeof raw.method === 'string' ? raw.method : undefined;
      const path = raw !== null && typeof raw === 'object' && typeof raw.path === 'string' ? raw.path : undefined;
      // 失败可定位：枚举码/origin/method/path/phase/原始错误文本 + 同一个 requestId；不落票或正文。
      this.options.log?.('warn', 'external_request_failed', {
        service: serviceId,
        method,
        path,
        origin: logOrigin,
        phase,
        requestId,
        errorCode: err.code,
        error: safeMessage,
      });
      await this.audit(owner, 'request.denied', String(serviceId), err.code === 'ABORTED' ? 'failed' : 'denied', {
        requestId,
        ...(phase === 'preflight' ? { phase: 'preflight' } : {}),
      }).catch(() => undefined);
      return requestError(err.code, safeMessage, { requestId, retryable: err.code === 'CONNECTOR_IO' });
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
      let config = this.readConfig(service, false, await this.platformActive());
      const authenticated = await this.effectiveToken(service, config);
      config = authenticated.config;
      // 平台态下 supersede 写的 `disabled` 是「平台接管」，不是失败。
      if (config.mode === 'disabled' && !authenticated.platform) throw new ConnectorServiceError('NOT_CONFIGURED', 'legacy connection is superseded');
      if (config.mode === 'live' && !authenticated.platform && !this.getConfig(serviceId).configured) throw new ConnectorServiceError('NOT_CONFIGURED', 'live service is not configured; mock fallback is disabled');
      if (!service.mockSubscribe && config.mode === 'mock') throw new Error('service has no mock SSE transport');
      const token = authenticated.token;
      const usingPlatform = authenticated.platform === true;
      const controller = new AbortController();
      subscriptionId = randomUUID();
      this.subscriptions.set(subscriptionId, { service: serviceId, subscriptionId, owner, controller });
      this.subscriptionOwners.set(owner, subscriptionId);
      await this.audit(owner, 'subscribe', serviceId, 'allowed', { subscriptionId });
      void this.runSubscription(service, config, request, token, controller, emit, subscriptionId, usingPlatform).catch(async (e) => {
        await this.audit(owner, 'subscribe.failed', serviceId, 'failed', { subscriptionId }).catch(() => undefined);
        if (!controller.signal.aborted) {
          const accessDisabled = usingPlatform && e instanceof ConnectorServiceError && e.code === 'ACCESS_DISABLED';
          emit({
            type: 'error',
            error: {
              code: accessDisabled ? 'ACCESS_DISABLED' : e instanceof ConnectorServiceError ? e.code : 'SSE_IO',
              message: accessDisabled ? '该部署未开放客户端接入' : 'SSE stream failed',
            },
          }, subscriptionId);
        }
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
    usingPlatform: boolean,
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
        if (e instanceof ConnectorServiceError && e.code === 'ACCESS_DISABLED') {
          if (usingPlatform) this.options.onPlatformAccessDisabled?.();
          throw e;
        }
        if (attempt === 2) throw e;
        await delay(reconnectMs, controller.signal);
        reconnectMs = Math.min(reconnectMs * 2, 30_000);
      }
    }
  }

  private async *sse(config: StoredConfig, request: ConnectorRequest, token: string | undefined, signal: AbortSignal, lastEventId?: string): AsyncGenerator<unknown> {
    const headers: Record<string, string> = { ...request.headers, accept: 'text/event-stream' };
    if (this.options.clientVersion) headers['x-client-version'] = this.options.clientVersion;
    headers['x-request-id'] = randomUUID();
    if (token) headers.authorization = `Bearer ${token}`;
    if (lastEventId) headers['last-event-id'] = lastEventId;
    // Connect timeout (headers only): a clearable manual timer + a dedicated AbortController. The
    // timer is cleared as soon as headers arrive, and the read loop listens only to the caller's
    // signal — do NOT use AbortSignal.timeout here (it cannot be cleared and aborting a fetch
    // signal also aborts an already-returned body).
    const connect = new AbortController();
    let connectTimedOut = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let onSignalAbort: (() => void) | undefined;
    let streamAbortListener: (() => void) | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const headerTimeout = new Promise<never>((_resolve, reject) => {
        connectTimer = setTimeout(() => {
          connectTimedOut = true;
          connect.abort(new Error('connect timeout'));
          reject(new ConnectorServiceError('SSE_TIMEOUT', 'SSE connection timed out'));
        }, config.timeoutMs ?? DEFAULT_TIMEOUT);
      });
      const headerAbort = new Promise<never>((_resolve, reject) => {
        onSignalAbort = () => reject(new ConnectorServiceError('ABORTED', 'SSE stream aborted'));
        if (signal.aborted) onSignalAbort();
        else signal.addEventListener('abort', onSignalAbort, { once: true });
      });
      let response: Response;
      try {
        response = await Promise.race([
          this.fetchImpl(this.url(config, request), {
            method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([signal, connect.signal]),
          }),
          headerTimeout,
          headerAbort,
        ]);
      } finally {
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = undefined; }
        if (onSignalAbort) { signal.removeEventListener('abort', onSignalAbort); onSignalAbort = undefined; }
      }
      // SSE 也记同一个 requestId/origin，便于把断流对回服务端日志。
      this.options.log?.(response.ok ? 'info' : 'warn', response.ok ? 'external_sse' : 'external_sse_failed', {
        path: request.path, origin: originOf(config.baseUrl), status: response.status,
        requestId: response.headers.get('x-request-id') ?? headers['x-request-id'],
      });
      if (response.redirected || (response.status >= 300 && response.status < 400)) throw new ConnectorServiceError('REDIRECT_DENIED', 'SSE redirects are not allowed');
      if (!response.ok || !response.body) {
        if (response.status === 403) {
          const payload = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
          if (payload?.error?.code === 'ACCESS_DISABLED') {
            throw new ConnectorServiceError('ACCESS_DISABLED', 'deployment client access is disabled');
          }
        }
        throw new ConnectorServiceError(response.status === 401 ? 'SSE_AUTH' : header(Object.fromEntries(response.headers.entries()), 'retry-after') ? 'SSE_RETRY' : 'SSE_IO', 'SSE connection failed');
      }
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      // Only the caller signal can end a live stream; timeoutMs no longer bounds stream lifetime.
      // Race a pending read against the caller abort so unsubscribe is immediate even on a quiet stream.
      const callAborted = new Promise<never>((_resolve, reject) => {
        streamAbortListener = () => reject(new ConnectorServiceError('ABORTED', 'SSE stream aborted'));
        if (signal.aborted) streamAbortListener();
        else signal.addEventListener('abort', streamAbortListener, { once: true });
      });
      // The race may not be attached yet if abort happens between reads; keep the rejection observed.
      void callAborted.catch(() => undefined);
      while (!signal.aborted) {
        const { value, done } = await Promise.race([reader.read(), callAborted]);
        if (signal.aborted) break;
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
      if (signal.aborted) throw new ConnectorServiceError('ABORTED', 'SSE stream aborted');
    } catch (e) {
      if (signal.aborted) throw new ConnectorServiceError('ABORTED', 'SSE stream aborted');
      if (connectTimedOut || connect.signal.aborted) throw new ConnectorServiceError('SSE_TIMEOUT', 'SSE connection timed out');
      if (e instanceof ConnectorServiceError) throw e;
      throw new ConnectorServiceError('SSE_IO', 'SSE stream failed');
    } finally {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = undefined; }
      if (streamAbortListener) { signal.removeEventListener('abort', streamAbortListener); streamAbortListener = undefined; }
      if (reader) await reader.cancel().catch(() => undefined);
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

  private async externalRole(owner: string, serviceId: string): Promise<{ ok: true } | { ok: false; error: { code: string; message: string; requestId?: string } }> {
    try {
      const me = await this.transportRequest(owner, serviceId, { method: 'GET', path: '/v1/me' });
      if (!me.ok) {
        return {
          ok: false,
          error: {
            code: 'ROLE_UNAVAILABLE', message: 'current user claims are unavailable',
            ...(me.error.requestId ? { requestId: me.error.requestId } : {}),
          },
        };
      }
      const claims = me.data as { roles?: unknown; userId?: unknown; tenantId?: unknown };
      if (!claims || typeof claims !== 'object' || !Array.isArray(claims.roles)
        || typeof claims.userId !== 'string' || !claims.userId
        || typeof claims.tenantId !== 'string' || !claims.tenantId
        || !claims.roles.some((role) => role === 'sales' || role === 'admin')) {
        return {
          ok: false,
          error: { code: 'ROLE_DENIED', message: 'no external service role is available', requestId: me.requestId },
        };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: { code: 'ROLE_UNAVAILABLE', message: 'current user claims are unavailable' } };
    }
  }

  private safeTargetId(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value) && !/^[A-Za-z]:/.test(value);
  }

  private async teamTarget(owner: string, serviceId: string, targetTenderId: string, action: string): Promise<{ ok: true; target: Record<string, unknown> } | { ok: false; error: { code: string; message: string; requestId?: string } }> {
    try {
      if (!this.safeTargetId(targetTenderId)) throw new Error('invalid target tender id');
      const role = await this.externalRole(owner, serviceId);
      if (!role.ok) return role;
      const result = await this.transportRequest(owner, serviceId, { method: 'GET', path: `/v1/tenders/${encodeURIComponent(targetTenderId)}` });
      if (!result.ok) {
        return {
          ok: false,
          error: {
            code: result.error.code, message: 'target tender could not be verified',
            ...(result.error.requestId ? { requestId: result.error.requestId } : {}),
          },
        };
      }
      const target = result.data as Record<string, unknown> | null;
      if (!target || typeof target !== 'object' || target.id !== targetTenderId || target.privacy !== 'team') {
        await this.audit(owner, 'target.denied', serviceId, 'denied', { action, targetTenderId }).catch(() => undefined);
        return {
          ok: false,
          error: { code: 'TARGET_DENIED', message: 'target is missing, forged, or not a team tender', requestId: result.requestId },
        };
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

  /**
   * 导入命令的服务端复核（PR-2 / plan §6-C1-1）：**整条链只走这上一次**。
   * 语义与 `teamTarget` 逐字一致（角色 + `GET /v1/tenders/:id` 回等 id
   * 且 `privacy === 'team'` + 同语义审计），只是把 target 交回去给调用方复用，
   * 不再要求调用方重复验证（今天那条链是 3 次 `/v1/me` + 3 次 `/v1/tenders`）。
   */
  async resolveImportTarget(
    owner: string, serviceId: string, targetTenderId: string, action = BID_IMPORT_ACTION,
  ): Promise<{ ok: true; target: Record<string, unknown> } | { ok: false; error: { code: string; message: string; requestId?: string } }> {
    return this.teamTarget(owner, serviceId, targetTenderId, action);
  }

  /**
   * 附件 0..n：吃**已验证**的 target，不再复核。
   * `target.attachments` 为空是合法的（`ok:true, files: []` —— item 81 / plan §6-C6）。
   */
  async loadImportAttachments(input: {
    owner: string; serviceId: string; targetTenderId: string;
    target: Record<string, unknown>; action?: string;
  }): Promise<{ ok: true; files: ContextFileBytes[] } | { ok: false; error: { code: string; message: string; requestId?: string } }> {
    const { owner, serviceId, targetTenderId, target } = input;
    const action = input.action ?? BID_IMPORT_ACTION;
    const service = this.service(serviceId);
    if (!service.contextFiles) return { ok: true, files: [] };
    try {
      const result = await service.contextFiles({
        owner, targetTenderId, target,
        request: (request) => this.transportRequest(owner, serviceId, request),
        ...(this.options.log ? { log: this.options.log } : {}),
      });
      if (!result.ok) {
        return {
          ok: false,
          error: {
            code: result.error.code || 'CONTEXT_FILES_DENIED',
            message: result.error.message || 'context files are unavailable',
            ...(result.error.requestId ? { requestId: result.error.requestId } : {}),
          },
        };
      }
      if (!Array.isArray(result.files)) {
        return { ok: false, error: { code: 'CONTEXT_FILES_DENIED', message: 'context files payload is invalid' } };
      }
      await this.audit(owner, 'context.files_loaded', serviceId, 'allowed', {
        action, targetTenderId, count: String(result.files.length),
      }).catch(() => undefined);
      return { ok: true, files: result.files };
    } catch {
      // Do not leak raw exception text: only an allowed enum + generic message cross the boundary.
      return { ok: false, error: { code: 'CONTEXT_FILES_DENIED', message: 'context files are unavailable' } };
    }
  }

  /**
   * `context.opened` / `context.blocked` 的唯一写入点（事件名 / `action` / `targetTenderId`
   * 与今天一字不改）。导入命令两条入口共用它，保证失败时**正好一条** `context.blocked`。
   */
  async recordContextEvent(
    owner: string, serviceId: string,
    event: 'context.opened' | 'context.blocked',
    metadata: { action: string; targetTenderId: string },
  ): Promise<void> {
    await this.audit(owner, event, serviceId, event === 'context.opened' ? 'allowed' : 'denied', {
      action: metadata.action, targetTenderId: metadata.targetTenderId,
    });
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
    // 交接型工具：复核与建会话都在导入命令里做（它只做一次），这里不许先跑 teamTarget，
    // 否则同一条链又多一次 `/v1/me` + `/v1/tenders` 往返。
    const handsOff = Boolean(declaration.contextHandoff);
    let targetTenderId: string | undefined;
    let target: { ok: true; target: Record<string, unknown> } | { ok: false; error: { code: string; message: string } } | undefined;
    if (hasTarget && handsOff) {
      const raw = targetArgument ? args[targetArgument] : undefined;
      if (!this.safeTargetId(raw)) return { ok: false, error: { code: 'INVALID_ARGS', message: 'targetTenderId must be a safe string id' } };
      targetTenderId = raw;
      // 角色先判一次（与 teamTarget 内的顺序一致，但只有角色，没有第二次 target 校验）：
      // 命令内部的 resolveImportTarget 仍会把角色与 GET 走完，因此这里**不**调用。
    } else if (hasTarget) {
      if (!targetArgument || !this.safeTargetId(args[targetArgument])) return { ok: false, error: { code: 'INVALID_ARGS', message: 'targetTenderId must be a safe string id' } };
      targetTenderId = args[targetArgument];
      target = await this.teamTarget(owner, serviceId, targetTenderId, toolName);
      if (!target.ok) return { ok: false, error: target.error };
    } else {
      const role = await this.externalRole(owner, serviceId);
      if (!role.ok) return { ok: false, error: role.error };
    }
    if (!handsOff && service.remoteExecutor) {
      try {
        const result = await service.remoteExecutor({
          toolName, args, owner,
          ...(targetTenderId ? { targetTenderId } : {}),
          ...(target?.ok ? { target: target.target } : {}),
          request: (request) => this.transportRequest(owner, serviceId, request).then((result) => result.ok
            ? { ok: true, data: result.data }
            : {
              ok: false,
              error: {
                code: result.error.code,
                message: result.error.message,
                ...(result.error.status !== undefined ? { status: result.error.status } : {}),
                ...(result.error.requestId ? { requestId: result.error.requestId } : {}),
                ...(result.error.current !== undefined ? { current: result.error.current } : {}),
              },
            }),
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
      // PR-2：交接 = **调同一个命令**（按钮路径的那个），不再在这里建第二份会话，
      // 也不再自己跑 teamTarget / contextFiles（那就成了重复判定 + 重复审计）。
      // 复核、附件、建会话、提交、回滚、`context.opened|blocked` 全在命令内部，
      // 所以这里的 target 校验必须拖到它后面（下面 hasTarget 那段在本分支之前已跳过）。
      if (!this.bidImporter) {
        await this.audit(owner, 'context.blocked', serviceId, 'denied', { action: toolName, targetTenderId: targetTenderId ?? '' });
        return { ok: false, error: { code: 'CONTEXT_OPEN_UNAVAILABLE', message: 'cross-agent session creation is unavailable' } };
      }
      const handed = await this.bidImporter({
        owner, serviceId,
        agentId: declaration.contextHandoff.agentId,
        action: declaration.contextHandoff.action ?? toolName,
        targetTenderId: targetTenderId ?? '',
        source: 'tool',
      });
      if (!handed.ok) {
        return {
          ok: false,
          error: {
            code: handed.code,
            message: handed.message,
            ...(handed.residue?.length ? { residue: handed.residue } : {}),
          },
        };
      }
      return {
        ok: true,
        data: {
          sessionId: handed.sessionId,
          workspacePath: handed.workspacePath,
          projectId: handed.projectId,
          importedMaterials: handed.importedMaterials,
          reused: handed.reused,
          note: handed.reused ? '项目已存在，已为你打开' : '项目已建好，请让用户打开标书写作',
        },
      };
    } else return { ok: false, error: { code: 'UNKNOWN_TOOL', message: 'tool has no registered executor' } };
  }
}

