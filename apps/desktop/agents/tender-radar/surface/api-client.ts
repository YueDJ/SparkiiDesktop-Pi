import {
  TenderRadarClient,
  TenderRadarError,
  TenderRadarMockTransport,
  type TenderRadarSseEvent,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '@sparkii/connectors/src/tender-radar/index.js';

export const SERVICE = 'tender-radar';
export type ConnectorConfig = { ok: true; configured: boolean; mode: 'mock' | 'live'; baseUrl?: string; timeoutMs?: number } | { ok: false; error: ConnectorError };
export type ConnectorSaveInput = { mode: 'mock' | 'live'; baseUrl?: string; timeoutMs?: number; token?: string };
export type ConnectorError = string | { code: string; status?: number; message: string };
export type ConnectorResponse<T = unknown> = { ok: true; status: number; headers: Record<string, string>; data: T; requestId?: string } | { ok: false; status?: number; error: ConnectorError };
export interface ConnectorEvent { subscriptionId: string; event: TenderRadarSseEvent<unknown> }
/** Local declarations only: platform preload types are owned by another agent. */
export interface TenderRadarPlatformApi {
  connectorGetConfig?(service: string): Promise<ConnectorConfig>;
  connectorSaveConfig?(service: string, config: ConnectorSaveInput, sessionId?: string): Promise<ConnectorConfig>;
  connectorValidateTarget?(service: string, targetTenderId: string, action?: string, sessionId?: string): Promise<{ ok: boolean; error?: string | { message: string } }>;
  connectorRequest?(service: string, request: (Omit<TenderRadarTransportRequest, 'signal'> & { signalId?: string; action?: string })): Promise<ConnectorResponse>;
  connectorSubscribe?(service: string, request: Omit<TenderRadarTransportRequest, 'signal'>): Promise<{ ok: true; subscriptionId: string } | { ok: false; error: string }>;
  connectorUnsubscribe?(subscriptionId: string): Promise<unknown>;
  connectorCancel?(service: string, operationId: string): Promise<unknown>;
  on?(event: 'connector-event', listener: (payload: ConnectorEvent) => void): () => void;
}
export function platformApi(): TenderRadarPlatformApi {
  return ((window as unknown as { sparkii?: TenderRadarPlatformApi }).sparkii ?? {});
}
function errorCode(error: string, status = 0): TenderRadarError {
  const known: Record<string, ConstructorParameters<typeof TenderRadarError>[0]> = {
    AUTHENTICATION_REQUIRED: 'AUTHENTICATION_REQUIRED', FORBIDDEN: 'FORBIDDEN', NOT_FOUND: 'NOT_FOUND', CONFLICT: 'CONFLICT',
    QUOTA_EXCEEDED: 'QUOTA_EXCEEDED', RATE_LIMITED: 'RATE_LIMITED', SOURCE_UNAVAILABLE: 'SOURCE_UNAVAILABLE',
    SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE', CANCELLED: 'CANCELLED', INTERNAL_ERROR: 'INTERNAL_ERROR', VALIDATION_ERROR: 'VALIDATION_ERROR',
  };
  return new TenderRadarError(known[error] ?? (status >= 500 ? 'SERVICE_UNAVAILABLE' : 'TRANSPORT_ERROR'), error, { status });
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
    this.mode = config.mode; this.configured = true; this.config = config;
    return config.mode;
  }
  async saveConfig(input: ConnectorSaveInput, sessionId?: string): Promise<void> {
    if (typeof this.api.connectorSaveConfig !== 'function') throw new TenderRadarError('SERVICE_UNAVAILABLE', '连接器配置暂不可用');
    const config = await this.api.connectorSaveConfig(SERVICE, input, sessionId);
    if (!config.ok) throw new TenderRadarError('TRANSPORT_ERROR', typeof config.error === 'string' ? config.error : config.error.message);
    if (!config.configured) throw new TenderRadarError('SERVICE_UNAVAILABLE', '招标雷达尚未配置');
    await this.initialize();
  }
}
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return String(error);
}
export { TenderRadarError };
