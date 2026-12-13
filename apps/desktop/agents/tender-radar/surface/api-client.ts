import {
  TenderRadarClient,
  TenderRadarError,
  TenderRadarMockTransport,
  type TenderRadarSseEvent,
  type TenderRadarErrorCode,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '@sparkii/connectors/src/tender-radar/index.js';

export const SERVICE = 'tender-radar';
export type ConnectorConfig = { ok: true; configured: boolean; mode: 'mock' | 'live' | 'disabled'; source?: 'platform' | 'local'; managed?: boolean; superseded?: boolean; baseUrl?: string; timeoutMs?: number } | { ok: false; error: ConnectorError };
export type ConnectorSaveInput = { mode: 'mock' | 'live'; baseUrl?: string; timeoutMs?: number; token?: string };
export type ConnectorError = string | { code: string; status?: number; message: string };
export type ConnectorResponse<T = unknown> = { ok: true; status: number; headers: Record<string, string>; data: T; requestId?: string } | { ok: false; status?: number; error: ConnectorError };
export interface ConnectorEvent { subscriptionId: string; event: TenderRadarSseEvent<unknown> }
/** Local declarations only: platform preload types are owned by another agent. */
export interface TenderRadarPlatformApi {
  connectorGetConfig?(service: string): Promise<ConnectorConfig>;
  connectorSaveConfig?(service: string, config: ConnectorSaveInput, sessionId?: string): Promise<ConnectorConfig>;
  connectorValidateTarget?(service: string, targetTenderId: string, action?: string, sessionId?: string): Promise<{ ok: boolean; error?: string | { message: string } }>;
  /** 把已有会话交回壳层（壳层负责切过去）：导入成功后「已导入 · 打开标书项目」只调它，不新建。 */
  openAgentSession?(agentId: string, sessionId: string): Promise<{ ok: boolean; error?: string }>;
  /**
   * 只读判重（PR-4a）：这条商机是不是已经导入过一份项目。命中的话
   * `project.json.source.targetTenderId` 就是它——跨导航（surface 重挂载）也不会重复建。
   */
  bidImportLookup?(agentId: string, targetTenderId: string): Promise<{ sessionId: string; projectName?: string; status?: string; importedAt?: number } | null>;
  /**
   * 只读判重的批量版（PR-4 列表行）：**一次** IPC 拿整张列表的「哪条已导入」
   * （`targetTenderId → 最新一份`；没导入过的商机不在结果里）。
   */
  bidImportLookupBatch?(agentId: string, targetTenderIds: string[]): Promise<Record<string, { sessionId: string; projectName?: string; status?: string; importedAt?: number }> | null>;
  /**
   * PR-2 的唯一导入命令：主进程一次性完成「复核 → 附件 → 建会话 → 交接单 → 写 project.json
   * → 导航」。`ok:true` 只在提交点之后；失败已在主进程回滚（`residue` 是残留清单）。
   * `force: true` = F4 的「新建一份」：显式新建第二份（判重只看最新一份，旧的不删）。
   */
  bidImportTender?(request: { agentId: string; targetTenderId: string; source?: 'renderer' | 'tool'; force?: boolean }): Promise<{
    ok: boolean;
    sessionId?: string;
    projectId?: string;
    workspacePath?: string;
    importedMaterials?: number;
    reused?: boolean;
    code?: string;
    message?: string;
    retryable?: boolean;
    residue?: string[];
  }>;
  /** Local (main-side) action, e.g. the view snapshot push from this surface. */
  connectorLocalAction?(service: string, action: string, args?: Record<string, unknown>, sessionId?: string): Promise<{ ok: boolean; data?: unknown; error?: string | { code?: string; message: string } }>;
  connectorRequest?(service: string, request: (Omit<TenderRadarTransportRequest, 'signal'> & { signalId?: string; action?: string })): Promise<ConnectorResponse>;
  connectorSubscribe?(service: string, request: Omit<TenderRadarTransportRequest, 'signal'>): Promise<{ ok: true; subscriptionId: string } | { ok: false; error: string }>;
  connectorUnsubscribe?(subscriptionId: string): Promise<unknown>;
  connectorCancel?(service: string, operationId: string): Promise<unknown>;
  on?(event: 'connector-event', listener: (payload: ConnectorEvent) => void): () => void;
}
export function platformApi(): TenderRadarPlatformApi {
  return ((window as unknown as { sparkii?: TenderRadarPlatformApi }).sparkii ?? {});
}
/**
 * 主进程闸门错误码：写操作在「目标校验 / 权限 / 参数」被挡下，语义与传输无关。
 * 每条给一句用户能看懂的话（发生什么 + 下一步做什么），并挂到语义最近的枚举位上，
 * 否则它们会统一落进 TRANSPORT_ERROR，把真实原因盖成「网络连接中断」。
 */
const GATE_COPY: Record<string, { code: TenderRadarErrorCode; copy: string }> = {
  TARGET_UNKNOWN: { code: 'NOT_FOUND', copy: '这条商机还没同步到本机的团队商机列表，请刷新列表后重新打开它再试。' },
  TARGET_DENIED: { code: 'FORBIDDEN', copy: '这条商机不是团队商机，或你已无权操作它，请刷新列表后重新选择。' },
  TARGET_CHANGED: { code: 'CONFLICT', copy: '这条团队商机在校验过程中被改动了，请刷新后重试。' },
  TARGET_CATALOG_UNAVAILABLE: { code: 'SERVICE_UNAVAILABLE', copy: '本机的团队商机列表读不出来，请到 设置 → 知识与数据 检查后重试。' },
  APPROVAL_DENIED: { code: 'CANCELLED', copy: '你取消了这次操作，没有任何内容被修改。' },
  ANALYSIS_DENIED: { code: 'CONFLICT', copy: '这份团队详评和当前商机对不上（可能已被重新生成），请刷新后重试。' },
  INVALID_ARGS: { code: 'VALIDATION_ERROR', copy: '提交的内容不符合要求，请刷新页面后重试。' },
  PRIVACY_DENIED: { code: 'VALIDATION_ERROR', copy: '内容里含不能被共享的私人联系方式，请去掉后再提交。' },
};
/** 服务端确实回了响应、但信封里没有可识别的雷达码：按状态码说话，不冒充传输失败。 */
function statusCode(status: number): TenderRadarErrorCode {
  if (status >= 500) return 'SERVICE_UNAVAILABLE';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 409) return 'CONFLICT';
  if (status === 404) return 'NOT_FOUND';
  if (status === 401) return 'AUTHENTICATION_REQUIRED';
  return 'VALIDATION_ERROR';
}
function errorCode(error: string, status = 0): TenderRadarError {
  const known: Record<string, ConstructorParameters<typeof TenderRadarError>[0]> = {
    AUTHENTICATION_REQUIRED: 'AUTHENTICATION_REQUIRED', FORBIDDEN: 'FORBIDDEN', NOT_FOUND: 'NOT_FOUND', CONFLICT: 'CONFLICT',
    QUOTA_EXCEEDED: 'QUOTA_EXCEEDED', RATE_LIMITED: 'RATE_LIMITED', SOURCE_UNAVAILABLE: 'SOURCE_UNAVAILABLE',
    SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE', ROUTE_NOT_FOUND: 'SERVICE_UNAVAILABLE', CANCELLED: 'CANCELLED', INTERNAL_ERROR: 'INTERNAL_ERROR', VALIDATION_ERROR: 'VALIDATION_ERROR',
    // 主进程自己的「这一步根本没拿到响应」标记（连接失败 / 对端断了）：这才是传输问题。
    CONNECTOR_IO: 'TRANSPORT_ERROR',
  };
  const gate = GATE_COPY[error];
  if (gate) return new TenderRadarError(gate.code, gate.copy, { status: status || undefined });
  // 403 只有一个枚举位：无雷达资格（requireRadarAccess）与无配置权（CanConfigure）
  // 在雷达信封里都是 FORBIDDEN，客户端分辨不出，文案只能是权限语义、不能写角色名。
  if (status === 403) return new TenderRadarError('FORBIDDEN', 'CONNECTOR_FORBIDDEN', { status });
  if (known[error]) return new TenderRadarError(known[error], error, { status });
  if (status >= 400) return new TenderRadarError(statusCode(status), error, { status });
  // 有码但不认识：对方回了信封，只是码表还没跟上 ⇒ 不能冒充传输失败
  // （TRANSPORT_ERROR 的文案是「网络连接中断」，会把真实原因盖成查网线）。
  if (typeof error === 'string' && error.trim()) return new TenderRadarError('INTERNAL_ERROR', error, { status });
  // 主进程连响应都没拿到（IPC 断开、连接失败）才是传输问题。
  return new TenderRadarError('TRANSPORT_ERROR', error, { status });
}
/** Main-process transport. No URL, credential, fetch or mock fallback exists in the renderer. */
export class ConnectorTransport implements TenderRadarTransport {
  constructor(private readonly api: TenderRadarPlatformApi = platformApi()) {}
  async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
    const signal = request.signal;
    if (signal?.aborted) throw new TenderRadarError('CANCELLED', '请求已取消');
    if (typeof this.api.connectorRequest !== 'function') throw new TenderRadarError('SERVICE_UNAVAILABLE', '连接器暂不可用');
    const signalId = signal ? globalThis.crypto?.randomUUID?.() ?? `request-${Date.now()}-${Math.random().toString(36).slice(2)}` : undefined;
    let onAbort: (() => void) | undefined;
    const aborted = signal ? new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        void this.api.connectorCancel?.(SERVICE, signalId!).catch(() => undefined);
        reject(new TenderRadarError('CANCELLED', '请求已取消'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }) : undefined;
    try {
      const { signal: _signal, ...wire } = request;
      const action = request.method === 'GET' ? undefined
        : request.path === '/v1/uploads' ? 'attachment.upload'
        : request.path === '/v1/opportunities' ? 'opportunity.share'
        : request.path === '/v1/config/tenant' ? 'tenant.update'
        : /^\/v1\/tenders\/[^/]+\/analyses$/.test(request.path) ? 'analysis.create'
        : /^\/v1\/tenders\/[^/]+\/claim$/.test(request.path) ? (request.method === 'DELETE' ? 'tender.release' : 'tender.claim')
        : /^\/v1\/tenders\/[^/]+\/status$/.test(request.path) ? 'tender.status'
        : /^\/v1\/analyses\/[^/]+\/cancel$/.test(request.path) ? 'analysis.cancel'
        : /^\/v1\/analyses\/[^/]+\/feedback$/.test(request.path) ? 'analysis.feedback'
        : /^\/v1\/analyses\/[^/]+\/export$/.test(request.path) ? 'analysis.export'
        : undefined;
      const pending = this.api.connectorRequest(SERVICE, signalId ? { ...wire, signalId, ...(action ? { action } : {}) } : { ...wire, ...(action ? { action } : {}) });
      const response = await (aborted ? Promise.race([pending, aborted]) : pending);
      if (signal?.aborted) throw new TenderRadarError('CANCELLED', '请求已取消');
      if (!response.ok) {
        const detail = typeof response.error === 'string' ? { message: response.error, code: 'CONNECTOR_ERROR', status: undefined } : response.error;
        // 主进程已把两套信封各自解析成这两个内部码；这里只负责给用户可见文案，
        // 不再把平台 reason 或雷达 error.code 混回对方的枚举。
        if (detail.code === 'PLATFORM_ACCESS_DISABLED') {
          throw new TenderRadarError('SERVICE_UNAVAILABLE', detail.message || '该部署未开放客户端接入', { status: detail.status ?? 403 });
        }
        if (detail.code === 'PLATFORM_SESSION_EXPIRED') {
          throw new TenderRadarError('AUTHENTICATION_REQUIRED', detail.message || '平台登录已失效，请重新登录', { status: detail.status ?? 401 });
        }
        throw errorCode(detail.code, detail.status ?? response.status);
      }
      return { status: response.status, headers: response.headers ?? {}, data: response.data as T };
    } catch (error) {
      if (error instanceof TenderRadarError) throw error;
      throw new TenderRadarError('TRANSPORT_ERROR', error instanceof Error ? error.message : '连接请求失败', { cause: error });
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }
  subscribe<T>(request: TenderRadarTransportRequest, options?: { signal?: AbortSignal; lastEventId?: string }): AsyncIterable<TenderRadarSseEvent<T>> {
    const api = this.api;
    return {
      async *[Symbol.asyncIterator]() {
        if (typeof api.connectorSubscribe !== 'function' || typeof api.on !== 'function') throw new TenderRadarError('SERVICE_UNAVAILABLE', '事件订阅暂不可用');
        const signal = options?.signal ?? request.signal;
        if (signal?.aborted) throw new TenderRadarError('CANCELLED', '订阅已取消');
        const wire = { ...request };
        delete wire.signal;
        const pending: Array<TenderRadarSseEvent<T> | Error> = [];
        const earlyEvents: ConnectorEvent[] = [];
        let wake: (() => void) | undefined;
        let ended = false;
        const push = (value: TenderRadarSseEvent<T> | Error) => { pending.push(value); wake?.(); };
        const off = api.on('connector-event', (payload) => {
          if (subscriptionId) {
            if (payload.subscriptionId === subscriptionId) push(payload.event as TenderRadarSseEvent<T>);
          } else if (payload.subscriptionId) {
            earlyEvents.push(payload);
          }
        });
        let subscriptionId: string | undefined;
        try {
          const response = await api.connectorSubscribe(SERVICE, wire);
          if (!response.ok) {
            const error = typeof response.error === 'string' ? { message: response.error, code: 'CONNECTOR_ERROR', status: undefined } : response.error;
            throw errorCode(error.code, error.status);
          }
          subscriptionId = response.subscriptionId;
          for (const event of earlyEvents.splice(0)) {
            if (event.subscriptionId === subscriptionId) push(event.event as TenderRadarSseEvent<T>);
          }
          // Subscription creation and event subscription may race on some IPC implementations.
          // Events without an id cannot be matched safely, so only accept the matching id.
          const onAbort = () => { ended = true; wake?.(); };
          signal?.addEventListener('abort', onAbort, { once: true });
          while (!ended && !signal?.aborted) {
            if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; });
            wake = undefined;
            while (pending.length) {
              const value = pending.shift()!;
              if (value instanceof Error) throw value;
              const record = value as unknown as TenderRadarSseEvent<T> & { type?: string; error?: { code?: string; message?: string } };
              if (record.type === 'error') throw new TenderRadarError('SERVICE_UNAVAILABLE', record.error?.message ?? '事件订阅已断开');
              if (value.id && options?.lastEventId && value.id === options.lastEventId) continue;
              yield value;
            }
          }
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) throw new TenderRadarError('CANCELLED', '订阅已取消');
        } finally {
          off?.();
          if (subscriptionId) await api.connectorUnsubscribe?.(subscriptionId).catch(() => undefined);
        }
      },
    };
  }
}
export class RadarApi {
  client: TenderRadarClient;
  mode: 'mock' | 'live' | null = null;
  configured = false;
  error: string | null = null;
  config: Extract<ConnectorConfig, { ok: true }> | null = null;
  private readonly injectedTransport?: TenderRadarTransport;
  constructor(private readonly api: TenderRadarPlatformApi = platformApi(), transport?: TenderRadarTransport) {
    this.injectedTransport = transport;
    this.client = new TenderRadarClient({ transport: transport ?? new ConnectorTransport(api) });
  }
  /** Explicit mock config or fixture injection only; a live failure never reaches this branch. */
  async initialize(injectedMock?: TenderRadarMockTransport): Promise<'mock' | 'live'> {
    this.error = null;
    if (injectedMock ?? (this.injectedTransport instanceof TenderRadarMockTransport ? this.injectedTransport : undefined)) {
      const transport = injectedMock ?? this.injectedTransport!;
      this.mode = 'mock'; this.configured = true; this.config = { ok: true, configured: true, mode: 'mock' }; this.client = new TenderRadarClient({ transport }); return 'mock';
    }
    if (typeof this.api.connectorGetConfig !== 'function') throw new TenderRadarError('SERVICE_UNAVAILABLE', '连接器配置暂不可用');
    const config = await this.api.connectorGetConfig(SERVICE);
    if (!config.ok || !config.configured) {
      this.mode = null; this.configured = false; this.config = config.ok ? config : null;
      throw new TenderRadarError('SERVICE_UNAVAILABLE', config.ok ? '招标雷达尚未配置' : typeof config.error === 'string' ? config.error : config.error.message);
    }
    this.mode = config.mode === 'mock' ? 'mock' : 'live'; this.configured = true; this.config = config;
    // 平台托管的连接没有 mock/live 之分：界面只关心能不能取数据。
    return this.mode;
  }
}
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return String(error);
}

/** Internal identifiers that occasionally arrive as a message (main folds some failures into `unhandled`). */
const INTERNAL_MESSAGE = /^(?:unhandled|CONNECTOR_[A-Z_]+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/;
const TOKEN_COPY: Record<string, string> = {
  unhandled: '这次操作没有完成，请重试；如果一直失败，请到 设置 → 知识与数据 查看平台连接。',
  CONNECTOR_DENIED: '当前操作被安全策略拦截，请稍后重试。',
  CONNECTOR_ERROR: '服务返回了无法识别的结果，请稍后重试。',
};
const CODE_COPY: Record<TenderRadarErrorCode, string> = {
  VALIDATION_ERROR: '提交的内容不符合要求，请检查后重试。',
  AUTHENTICATION_REQUIRED: '平台登录已失效，请重新登录。',
  FORBIDDEN: '无权限。',
  NOT_FOUND: '这条商机或详评已不存在，请刷新后重试。',
  CONFLICT: '这条商机已被其他人更新，请刷新后重试。',
  ANALYSIS_ALREADY_COMPLETE: '这条商机的团队详评已生成，请刷新查看。',
  QUOTA_EXCEEDED: '额度已用完，请联系管理员。',
  RATE_LIMITED: '操作太频繁了，请稍后重试。',
  SOURCE_UNAVAILABLE: '数据源暂时不可用，请稍后刷新。',
  SERVICE_UNAVAILABLE: '暂时连不上招标雷达服务，请检查网络后重试。',
  TRANSPORT_ERROR: '网络连接中断，请重试。',
  CANCELLED: '操作已取消。',
  INTERNAL_ERROR: '服务出了点问题，请稍后重试。',
};
/**
 * User-facing error text. A message the service wrote for humans passes through untouched;
 * an internal identifier (`unhandled`, `TRANSPORT_ERROR`, `CONNECTOR_DENIED`) is replaced by
 * a sentence that names the consequence and the next step.
 */
export function describeError(error: unknown): string {
  const raw = messageOf(error).trim();
  if (!INTERNAL_MESSAGE.test(raw)) return raw;
  const token = TOKEN_COPY[raw];
  if (token) return token;
  const code = error instanceof TenderRadarError ? error.code : undefined;
  return (code ? CODE_COPY[code] : undefined) ?? '这次操作没有完成，请稍后重试。';
}
export { TenderRadarError };
