import type { ProjectSourceSnapshot } from '../../../shared/bid-project/project-store.js';
import {
  TenderRadarClient,
  TenderRadarError,
  TenderRadarMockTransport,
  type TenderRadarSseEvent,
  type TenderRadarErrorCode,
  type TenderConflictCurrent,
  type OpportunityConflictCurrent,
  type AccountConflictCurrent,
  type ContactConflictCurrent,
  type Stage,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '@sparkii/connectors/src/tender-radar/index.js';

export const SERVICE = 'tender-radar';
export type ConnectorConfig = { ok: true; configured: boolean; mode: 'mock' | 'live' | 'disabled'; source?: 'platform' | 'local'; managed?: boolean; superseded?: boolean; baseUrl?: string; timeoutMs?: number } | { ok: false; error: ConnectorError };
export type ConnectorSaveInput = { mode: 'mock' | 'live'; baseUrl?: string; timeoutMs?: number; token?: string };
export type ConnectorError = string | { code: string; status?: number; requestId?: string; retryable?: boolean; retryAfterMs?: number; message: string; current?: unknown; opportunityCurrent?: unknown; accountCurrent?: unknown; contactCurrent?: unknown; allowedNextStages?: string[] };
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
  bidImportLookup?(agentId: string, targetTenderId: string): Promise<{ sessionId: string; projectName?: string; status?: string; importedAt?: number; snapshot?: ProjectSourceSnapshot } | null>;
  /**
   * 只读判重的批量版（PR-4 列表行）：**一次** IPC 拿整张列表的「哪条已导入」
   * （`targetTenderId → 最新一份`；没导入过的商机不在结果里）。
   */
  bidImportLookupBatch?(agentId: string, targetTenderIds: string[]): Promise<Record<string, { sessionId: string; projectName?: string; status?: string; importedAt?: number; snapshot?: ProjectSourceSnapshot }> | null>;
  /**
   * PR-2 的唯一导入命令：主进程一次性完成「复核 → 附件 → 建会话 → 交接单 → 写 project.json
   * → 导航」。`ok:true` 只在提交点之后；失败已在主进程回滚（`residue` 是残留清单）。
   * `force: true` = F4 的「新建一份」：显式新建第二份（判重只看最新一份，旧的不删）。
   */
  bidImportTender?(request: { agentId: string; targetTenderId: string; source?: 'renderer' | 'tool'; force?: boolean; opportunityId?: string }): Promise<{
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
  // TARGET_UNKNOWN / TARGET_CATALOG_UNAVAILABLE are legacy defensive fallbacks: the local
  // catalogue pre-filter that produced them is gone; keep the copy so older envelopes still render.
  TARGET_UNKNOWN: { code: 'NOT_FOUND', copy: '这条商机还没同步到本机的团队商机列表，请刷新列表后重新打开它再试。' },
  TARGET_DENIED: { code: 'FORBIDDEN', copy: '这条商机不是团队商机，或你已无权操作它，请刷新列表后重新选择。' },
  TARGET_CHANGED: { code: 'CONFLICT', copy: '这条团队商机在校验过程中被改动了，请刷新后重试。' },
  TARGET_CATALOG_UNAVAILABLE: { code: 'SERVICE_UNAVAILABLE', copy: '本机的团队商机列表读不出来，请到 设置 → 知识与数据 检查后重试。' },
  // 托管态由平台管理员统一管理知识与数据：同码的文案在 errorCode 里按 managed 切换。
  ROLE_DENIED: { code: 'FORBIDDEN', copy: '当前账号没有操作团队商机的权限，请联系管理员或换用有权限的账号。' },
  ROLE_UNAVAILABLE: { code: 'SERVICE_UNAVAILABLE', copy: '暂时无法确认当前账号的权限，请稍后重试。' },
  ANALYSIS_UNAVAILABLE: { code: 'NOT_FOUND', copy: '这条团队商机还没有可用的团队详评。' },
  APPROVAL_DENIED: { code: 'CANCELLED', copy: '你取消了这次操作，没有任何内容被修改。' },
  ANALYSIS_DENIED: { code: 'CONFLICT', copy: '这份团队详评和当前商机对不上（可能已被重新生成），请刷新后重试。' },
  INVALID_ARGS: { code: 'VALIDATION_ERROR', copy: '提交的内容不符合要求，请刷新页面后重试。' },
  PRIVACY_DENIED: { code: 'VALIDATION_ERROR', copy: '内容里含不能被共享的私人联系方式，请去掉后再提交。' },
  // P1 capability probe not confirmed yet: never collapse to legacy; say we are still checking.
  CAPABILITY_UNKNOWN: { code: 'SERVICE_UNAVAILABLE', copy: '正在确认平台能力，请稍后重试' },
  IDENTITY_UNCONFIRMED: { code: 'AUTHENTICATION_REQUIRED', copy: '当前账号尚未确认，请联网后重试' },
};
/** 服务端确实回了响应、但信封里没有可识别的雷达码：按状态码说话，不冒充传输失败。 */
function statusCode(status: number): TenderRadarErrorCode {
  if (status >= 500) return 'SERVICE_UNAVAILABLE';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 428) return 'PRECONDITION_REQUIRED';
  if (status === 409) return 'CONFLICT';
  if (status === 404) return 'NOT_FOUND';
  if (status === 401) return 'AUTHENTICATION_REQUIRED';
  return 'VALIDATION_ERROR';
}
const NEW_RADAR_CODES: ReadonlySet<string> = new Set([
  'REVISION_CONFLICT', 'TENDER_ARCHIVED', 'TENDER_DELETED', 'PRECONDITION_REQUIRED',
  'STAGE_TRANSITION_INVALID', 'PAUSED_REQUIRES_FOLLOWING', 'ACCOUNT_CONFLICT',
  'SYNC_TOKEN_INVALID', 'IDEMPOTENCY_CONFLICT', 'RESULT_NOT_EXPORTABLE',
  'ACCESS_DISABLED', 'CLIENT_UPGRADE_REQUIRED',
]);
interface ErrorCurrentFields {
  current?: unknown;
  opportunityCurrent?: unknown;
  accountCurrent?: unknown;
  contactCurrent?: unknown;
  allowedNextStages?: string[];
}
const managedErrors = new WeakSet<object>();
const MANAGED_CATALOG_UNAVAILABLE_COPY = '本机的团队商机列表读不出来，请联系平台管理员在平台侧检查后重试。';
/** 最近一次初始化的连接器是否由平台托管（describeFailure 对无码错误的兜底）。 */
let platformManagedRuntime = false;

function errorCode(error: string, status = 0, message?: string, detail: ErrorCurrentFields = {}, requestId?: string, platformManaged = false): TenderRadarError {
  const id = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : undefined;
  const known: Record<string, ConstructorParameters<typeof TenderRadarError>[0]> = {
    AUTHENTICATION_REQUIRED: 'AUTHENTICATION_REQUIRED', FORBIDDEN: 'FORBIDDEN', NOT_FOUND: 'NOT_FOUND', CONFLICT: 'CONFLICT',
    REVISION_CONFLICT: 'REVISION_CONFLICT', TENDER_ARCHIVED: 'TENDER_ARCHIVED', TENDER_DELETED: 'TENDER_DELETED',
    STAGE_TRANSITION_INVALID: 'STAGE_TRANSITION_INVALID', PAUSED_REQUIRES_FOLLOWING: 'PAUSED_REQUIRES_FOLLOWING', ACCOUNT_CONFLICT: 'ACCOUNT_CONFLICT',
    PRECONDITION_REQUIRED: 'PRECONDITION_REQUIRED', SYNC_TOKEN_INVALID: 'SYNC_TOKEN_INVALID', IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
    RESULT_NOT_EXPORTABLE: 'RESULT_NOT_EXPORTABLE', ACCESS_DISABLED: 'ACCESS_DISABLED', CLIENT_UPGRADE_REQUIRED: 'CLIENT_UPGRADE_REQUIRED',
    QUOTA_EXCEEDED: 'QUOTA_EXCEEDED', RATE_LIMITED: 'RATE_LIMITED', SOURCE_UNAVAILABLE: 'SOURCE_UNAVAILABLE',
    SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE', ROUTE_NOT_FOUND: 'SERVICE_UNAVAILABLE', CANCELLED: 'CANCELLED', INTERNAL_ERROR: 'INTERNAL_ERROR', VALIDATION_ERROR: 'VALIDATION_ERROR',
    // 主进程自己的「这一步根本没拿到响应」标记（连接失败 / 对端断了）：这才是传输问题。
    CONNECTOR_IO: 'TRANSPORT_ERROR',
  };
  const fields: ErrorCurrentFields = error === 'ACCOUNT_CONFLICT' ? {} : {
    ...(detail.current === undefined ? {} : { current: detail.current }),
    ...(detail.opportunityCurrent === undefined ? {} : { opportunityCurrent: detail.opportunityCurrent }),
    ...(detail.accountCurrent === undefined ? {} : { accountCurrent: detail.accountCurrent }),
    ...(detail.contactCurrent === undefined ? {} : { contactCurrent: detail.contactCurrent }),
    ...(detail.allowedNextStages === undefined ? {} : { allowedNextStages: detail.allowedNextStages }),
  };
  const base = { status: status || undefined, ...(id ? { requestId: id } : {}), ...fields };
  const gate = GATE_COPY[error];
  if (gate) {
    const copy = error === 'TARGET_CATALOG_UNAVAILABLE' && platformManaged ? MANAGED_CATALOG_UNAVAILABLE_COPY : gate.copy;
    return new TenderRadarError(gate.code, copy, base);
  }
  if (error === 'CONNECTOR_DENIED') {
    // Main preserves the original preflight/config failure text now; surface it instead of "未知错误".
    const supplied = typeof message === 'string' ? message.trim() : '';
    const reason = supplied && !/^[A-Z][A-Z0-9_]+$/.test(supplied) ? supplied : 'external service request denied';
    return new TenderRadarError('INTERNAL_ERROR', `连接器配置错误（${SERVICE}）：${reason}`, base);
  }
  // P1/P2 new envelope codes keep code/message/status/current fields intact; never collapse to legacy CONFLICT.
  if (NEW_RADAR_CODES.has(error)) {
    const text = typeof message === 'string' ? message.trim() : '';
    return new TenderRadarError(known[error]!, text && !/^[A-Z][A-Z0-9_]+$/.test(text) ? text : error, base);
  }
  // 403 只有一个枚举位：无雷达资格（requireRadarAccess）与无配置权（CanConfigure）
  // 在雷达信封里都是 FORBIDDEN，客户端分辨不出，文案只能是权限语义、不能写角色名。
  if (status === 403) return new TenderRadarError('FORBIDDEN', 'CONNECTOR_FORBIDDEN', { ...base, status });
  if (known[error]) {
    const supplied = typeof message === 'string' ? message.trim() : '';
    const humanMessage = supplied && !/^[A-Z][A-Z0-9_]+$/.test(supplied);
    return new TenderRadarError(known[error], humanMessage ? supplied : error, { ...base, status });
  }
  if (status >= 400) return new TenderRadarError(statusCode(status), error, { ...base, status });
  // 有码但不认识：对方回了信封，只是码表还没跟上 ⇒ 不能冒充传输失败
  // （TRANSPORT_ERROR 的文案是「连不上平台」，会把真实原因盖成查网线）。
  if (typeof error === 'string' && error.trim()) {
    const supplied = typeof message === 'string' ? message.trim() : '';
    return new TenderRadarError('INTERNAL_ERROR', supplied || error, base);
  }
  // 连码都没有：未知，不是网络。文案走 describeFailure 的「未知错误 + 诊断 id」。
  return new TenderRadarError('INTERNAL_ERROR', 'unknown error code', base);
}

/** 主进程超时 / 主动 abort 后回乘的形状。两者都是 AbortError 家族，区分不了。 */
function isAbortLike(error: unknown, message: string): boolean {
  const name = error !== null && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name ?? '') : '';
  return name === 'AbortError' || /^(?:ABORTED|AbortError)$/i.test(message) || /\bAbortError\b|operation was aborted/i.test(message);
}

/** “本机根本没拿到响应”的具体嗂噪。只有这一类才配叫传输问题。 */
const OFFLINE_CAUSE = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network request failed|连接失败|连不上|无法连接/i;
/** Main-process transport. No URL, credential, fetch or mock fallback exists in the renderer. */
export class ConnectorTransport implements TenderRadarTransport {
  /** 主进程的超时时限（来自连接器配置）。只用来把“多久超时”写进文案，不参与任何判断。 */
  timeoutMs?: number;
  /** 平台托管标记（由 RadarApi.initialize 根据连接器配置写入）。 */
  platformManaged = false;
  constructor(private readonly api: TenderRadarPlatformApi = platformApi()) {}
  private markManaged<T extends TenderRadarError>(error: T): T {
    if (this.platformManaged) managedErrors.add(error);
    return error;
  }
  /** 超时是配置项：告诉用户“多久没回”比“网络屢断”更接近事实。 */
  setTimeoutMs(timeoutMs?: number): void {
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) this.timeoutMs = timeoutMs;
  }
  private timeoutCopy(): string {
    const seconds = this.timeoutMs ? Math.round(this.timeoutMs / 1000) : undefined;
    return seconds ? `平台在 ${seconds} 秒内没有返回结果` : '平台在规定时限内没有返回结果';
  }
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
        : request.method === 'PUT' && /^\/v1\/opportunities\/[^/]+\/stage$/.test(request.path) ? 'opportunity.stage'
        : request.method === 'POST' && /^\/v1\/opportunities\/[^/]+\/archive$/.test(request.path) ? 'opportunity.archive'
        : request.method === 'POST' && /^\/v1\/accounts\/[^/]+\/contacts$/.test(request.path) ? 'account.contact.create'
        : request.method === 'PATCH' && /^\/v1\/contacts\/[^/]+$/.test(request.path) ? 'contact.update'
        : request.path === '/v1/config/tenant' ? 'tenant.update'
        : /^\/v1\/tenders\/[^/]+\/annotations$/.test(request.path) ? 'annotation.create'
        : request.path === '/v1/annotations/import' ? 'annotation.import'
        : /^\/v1\/annotations\/[^/]+$/.test(request.path) ? (request.method === 'DELETE' ? 'annotation.delete' : 'annotation.update')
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
        const detail = typeof response.error === 'string'
          ? { message: response.error, code: 'CONNECTOR_ERROR', status: undefined, requestId: undefined, current: undefined, opportunityCurrent: undefined, accountCurrent: undefined, contactCurrent: undefined, allowedNextStages: undefined }
          : response.error;
        const requestId = typeof detail.requestId === 'string' && detail.requestId.trim() ? detail.requestId.trim() : undefined;
        const requestIdOption = requestId ? { requestId } : {};
        // 主进程已把两套信封各自解析成这两个内部码；这里只负责给用户可见文案，
        // 不再把平台 reason 或雷达 error.code 混回对方的枚举。
        if (detail.code === 'PLATFORM_ACCESS_DISABLED') {
          throw new TenderRadarError('ACCESS_DISABLED', detail.message || '该部署未开放客户端接入', { status: detail.status ?? 403, ...requestIdOption });
        }
        if (detail.code === 'PLATFORM_SESSION_EXPIRED') {
          throw new TenderRadarError('AUTHENTICATION_REQUIRED', detail.message || '平台登录已失效，请重新登录', { status: detail.status ?? 401, ...requestIdOption });
        }
        throw errorCode(detail.code, detail.status ?? response.status, detail.message, {
          current: detail.current,
          opportunityCurrent: detail.opportunityCurrent,
          accountCurrent: detail.accountCurrent,
          contactCurrent: detail.contactCurrent,
          allowedNextStages: detail.allowedNextStages,
        }, requestId, this.platformManaged);
      }
      return { status: response.status, headers: response.headers ?? {}, data: response.data as T };
    } catch (error) {
      if (error instanceof TenderRadarError) throw this.markManaged(error);
      const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
      // 超时 / abort 是两件不同的事：主进程超时时把信号 abort 掉，回到渲染层就只剩 AbortError。
      // 用户主动取消已经在上面走 CANCELLED 分支，这里剩下的就是超时。
      if (signal?.aborted) throw this.markManaged(new TenderRadarError('CANCELLED', '请求已取消', { cause: error }));
      if (isAbortLike(error, message.trim())) {
        throw this.markManaged(new TenderRadarError('TIMEOUT', this.timeoutCopy(), { retryable: true, cause: error }));
      }
      if (OFFLINE_CAUSE.test(message)) {
        throw this.markManaged(new TenderRadarError('TRANSPORT_ERROR', '没有连上招标雷达平台', { retryable: true, cause: error }));
      }
      // 其余都是“我们不知道发生了什么”：不要冒充网络，也不要透传英文嗂噪。
      throw this.markManaged(new TenderRadarError('INTERNAL_ERROR', message || 'unknown transport failure', { cause: error }));
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }
  subscribe<T>(request: TenderRadarTransportRequest, options?: { signal?: AbortSignal; lastEventId?: string }): AsyncIterable<TenderRadarSseEvent<T>> {
    const api = this.api;
    const platformManaged = this.platformManaged;
    const markManaged = <E extends TenderRadarError>(error: E): E => {
      if (platformManaged) managedErrors.add(error);
      return error;
    };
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
            const error = typeof response.error === 'string'
              ? { message: response.error, code: 'CONNECTOR_ERROR', status: undefined, current: undefined, opportunityCurrent: undefined, accountCurrent: undefined, contactCurrent: undefined, allowedNextStages: undefined }
              : response.error;
            throw markManaged(errorCode(error.code, error.status, error.message, {
              current: error.current,
              opportunityCurrent: error.opportunityCurrent,
              accountCurrent: error.accountCurrent,
              contactCurrent: error.contactCurrent,
              allowedNextStages: error.allowedNextStages,
            }, undefined, platformManaged));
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
  private readonly wire?: ConnectorTransport;
  constructor(private readonly api: TenderRadarPlatformApi = platformApi(), transport?: TenderRadarTransport) {
    this.injectedTransport = transport;
    const wire = transport ?? new ConnectorTransport(api);
    this.wire = wire instanceof ConnectorTransport ? wire : undefined;
    // Design §3.7 N6: desktop client never layers retries on top of main transport
    // (sync GET maxRetries=0, non-sync GET single-layer <=1+2, writes 0).
    this.client = new TenderRadarClient({ transport: wire, maxRetries: 0 });
  }
  /** Explicit mock config or fixture injection only; a live failure never reaches this branch. */
  async initialize(injectedMock?: TenderRadarMockTransport, isStale?: () => boolean): Promise<'mock' | 'live'> {
    this.error = null;
    if (injectedMock ?? (this.injectedTransport instanceof TenderRadarMockTransport ? this.injectedTransport : undefined)) {
      const transport = injectedMock ?? this.injectedTransport!;
      platformManagedRuntime = false;
      this.mode = 'mock'; this.configured = true; this.config = { ok: true, configured: true, mode: 'mock' }; this.client = new TenderRadarClient({ transport, maxRetries: 0 }); return 'mock';
    }
    if (typeof this.api.connectorGetConfig !== 'function') throw new TenderRadarError('SERVICE_UNAVAILABLE', '连接器配置暂不可用');
    const config = await this.api.connectorGetConfig(SERVICE);
    // RR1: an account-switched/stale initialize must not mutate the shared RadarApi mode/config.
    if (isStale?.()) return this.mode ?? (config.ok && config.mode === 'mock' ? 'mock' : 'live');
    if (!config.ok || !config.configured) {
      platformManagedRuntime = config.ok && config.managed === true;
      this.mode = null; this.configured = false; this.config = config.ok ? config : null;
      throw new TenderRadarError('SERVICE_UNAVAILABLE', config.ok ? '招标雷达尚未配置' : typeof config.error === 'string' ? config.error : config.error.message);
    }
    platformManagedRuntime = config.managed === true;
    this.mode = config.mode === 'mock' ? 'mock' : 'live'; this.configured = true; this.config = config;
    if (this.wire) this.wire.platformManaged = config.managed === true;
    // 超时是连接器配置项：给传输层，超时文案才能写出“多少秒”。
    this.wire?.setTimeoutMs(config.timeoutMs);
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
const INTERNAL_MESSAGE = /^(?:unhandled|ABORTED|CONNECTOR_[A-Z_]+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)$/;
/**
 * 运行时的英文嗂噪（`Cannot read properties of undefined` / `fetch failed`）不是给人看的话，
 * 即使不进 `INTERNAL_MESSAGE` 也不能透传：用户看不懂，我们也不该冒充“服务写的提示”。
 */
const RUNTIME_NOISE = /\b(?:Cannot|undefined|null|TypeError|ReferenceError|SyntaxError|Error:|failed|failure|ECONN\w*|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up)\b/;
const TOKEN_COPY: Record<string, string> = {
  unhandled: '这次操作没有完成，请重试；如果一直失败，请到 设置 → 知识与数据 查看平台连接。',
  CONNECTOR_DENIED: '当前操作被安全策略拦截，请稍后重试。',
  CONNECTOR_ERROR: '服务返回了无法识别的结果，请稍后重试。',
};
const MANAGED_UNHANDLED_COPY = '这次操作没有完成，请重试；如果一直失败，请联系平台管理员在平台侧查看平台连接。';
/**
 * 每个已知码一句人话。TRANSPORT_ERROR 只留给“真的没拿到响应（断网 / 连不上）”这一类，
 * 它不再是未知错误的垃圾桶（那个桶现在叫 INTERNAL_ERROR，文案不暗示网络）。
 */
const CODE_COPY: Record<TenderRadarErrorCode, string> = {
  VALIDATION_ERROR: '提交的内容不符合要求，请检查后重试。',
  AUTHENTICATION_REQUIRED: '平台登录已失效，请重新登录。',
  FORBIDDEN: '无权限。',
  NOT_FOUND: '这条商机或详评已不存在，请刷新后重试。',
  CONFLICT: '这条商机已被其他人更新，请刷新后重试。',
  REVISION_CONFLICT: '这条商机已被其他人更新，请刷新后重试。',
  TENDER_ARCHIVED: '这条商机已归档，仅支持结果回填、批注、反馈与导出。',
  TENDER_DELETED: '这条商机已删除，无法继续操作。',
  STAGE_TRANSITION_INVALID: '服务端不允许这次阶段变更，没有提交。',
  PAUSED_REQUIRES_FOLLOWING: '已暂停仅适用于跟进阶段，没有提交。',
  ACCOUNT_CONFLICT: '客户名称、信用代码或别名已被占用，或该客户仍有关联联系人，没有提交。',
  PRECONDITION_REQUIRED: '需要先刷新这条商机再操作。',
  SYNC_TOKEN_INVALID: '同步游标已失效，请重新同步。',
  IDEMPOTENCY_CONFLICT: '请求标识冲突，本次操作没有提交。',
  RESULT_NOT_EXPORTABLE: '这份详评暂不支持导出。',
  ACCESS_DISABLED: '该部署未开放客户端接入。',
  CLIENT_UPGRADE_REQUIRED: '当前客户端版本过旧，请升级后再试。',
  ANALYSIS_ALREADY_COMPLETE: '这条商机的团队详评已生成，请刷新查看。',
  QUOTA_EXCEEDED: '额度已用完（QUOTA_EXCEEDED）：平台没有说是哪一档额度（每人每日次数 / 每月 token / 每月成本 / 今日正文抓取），请稍后再试或联系管理员。',
  RATE_LIMITED: '操作太频繁了，请稍后重试。',
  SOURCE_UNAVAILABLE: '平台的数据源暂时不可用，请稍后重试。',
  SERVICE_UNAVAILABLE: '平台服务暂时不可用，请稍后重试。',
  TRANSPORT_ERROR: '连不上招标雷达平台（本机没有拿到响应），请检查网络或平台地址后重试。',
  TIMEOUT: '请求超时：平台没有在规定时间内返回结果，可以重试。',
  CANCELLED: '你取消了这次操作，没有任何内容被修改。',
  INTERNAL_ERROR: '未知错误：这次操作没有完成。',
};

/** 这五类是五种不同的事实：超时 / 取消 / 没拿到响应 / 平台回错 / 未知。 */
export interface FailureCopy {
  message: string;
  /** 再点一次有没有意义。取消、鉴权、权限、额度、校验类都不给 false 以外的答案。 */
  retryable: boolean;
  code?: TenderRadarErrorCode;
  /** 未知错误的诊断 id：只给管理员对着日志查，不往“网络”上引。 */
  diagnosticId?: string;
  /** 409/428 冲突摘要（contract-v1 §4 精确键集；调用方按本地 ownerName 回退显示名）。 */
  current?: TenderConflictCurrent;
  opportunityCurrent?: OpportunityConflictCurrent;
  accountCurrent?: AccountConflictCurrent;
  contactCurrent?: ContactConflictCurrent;
  allowedNextStages?: Stage[];
}

const TIMEOUT_WITH_SECONDS = /(\d+)\s*秒/;
const diagnosticIdOf = (error: unknown): string => {
  const rawId = error instanceof TenderRadarError
    ? error.requestId
    : error !== null && typeof error === 'object' && 'requestId' in error
      ? (error as { requestId?: unknown }).requestId
      : undefined;
  const requestId = typeof rawId === 'string' ? rawId.trim() : undefined;
  if (requestId) return requestId;
  // Local-only failures have no main requestId: keep the id deterministic (no Date.now/Math.random)
  // so the same failure is always the same diagnostic id.
  const seed = `${error instanceof Error ? error.name : typeof error}|${messageOf(error)}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `err-${(hash >>> 0).toString(16).padStart(8, '0')}`;
};

function statusLine(error: TenderRadarError): string {
  const parts = [error.status ? `HTTP ${error.status}` : undefined, error.code].filter(Boolean);
  return parts.length ? `（${parts.join('，')}）` : '';
}

/** 5xx 带码：说清是平台回的错，并把码原样给出（客服/管理员能对上日志）。 */
function serverSideCopy(error: TenderRadarError): string {
  const detail = statusLine(error);
  return `平台服务出错${detail}，可以稍后重试。`;
}

/**
 * 失败 → 可以显示的一句话 + 能不能重试。
 *
 * 判据只看“我们真知道的东西”：
 * - `TIMEOUT` → 多久超时 + 可以重试；
 * - `CANCELLED` → 不是错误，是用户取消；
 * - `TRANSPORT_ERROR` → 确实没拿到响应（断网 / 连不上平台）；
 * - 5xx / 鉴权 / 权限 / 额度 / 校验 → 按码说，不冒充传输问题；
 * - `INTERNAL_ERROR`（包括不认识的码、空码、运行时嗂噪）→ “未知错误 + 诊断 id”，文案里不出现“网络”。
 */
export function describeFailure(error: unknown, options: { platformManaged?: boolean } = {}): FailureCopy {
  const platformManaged = options.platformManaged === true
    || (error instanceof TenderRadarError && managedErrors.has(error))
    || (options.platformManaged === undefined && platformManagedRuntime);
  const code = error instanceof TenderRadarError ? error.code : undefined;
  const status = error instanceof TenderRadarError ? error.status : undefined;
  const current = error instanceof TenderRadarError ? error.current : undefined;
  const opportunityCurrent = error instanceof TenderRadarError ? error.opportunityCurrent : undefined;
  const accountCurrent = error instanceof TenderRadarError ? error.accountCurrent : undefined;
  const contactCurrent = error instanceof TenderRadarError ? error.contactCurrent : undefined;
  const allowedNextStages = error instanceof TenderRadarError ? error.allowedNextStages : undefined;
  const currentPart = {
    ...(current === undefined ? {} : { current }),
    ...(opportunityCurrent === undefined ? {} : { opportunityCurrent }),
    ...(accountCurrent === undefined ? {} : { accountCurrent }),
    ...(contactCurrent === undefined ? {} : { contactCurrent }),
    ...(allowedNextStages === undefined ? {} : { allowedNextStages }),
  };
  const raw = messageOf(error).trim();
  const human = Boolean(raw) && !INTERNAL_MESSAGE.test(raw) && !RUNTIME_NOISE.test(raw);
  const retryableByCode = code === 'RATE_LIMITED' || code === 'SOURCE_UNAVAILABLE' || code === 'SERVICE_UNAVAILABLE';
  const NEW_P2_CODES = new Set(['STAGE_TRANSITION_INVALID', 'PAUSED_REQUIRES_FOLLOWING', 'ACCOUNT_CONFLICT']);
  const unknown = (): FailureCopy => {
    const diagnosticId = diagnosticIdOf(error);
    // 未知错误的文案里绝不出现“网络”：那是把“我们不知道”写成“你网线坏了”。
    return { message: `未知错误（诊断 id：${diagnosticId}）：这次操作没有完成，请把诊断 id 告诉管理员查日志。`, retryable: false, ...(code ? { code } : {}), diagnosticId, ...currentPart };
  };
  // 取消不是错误：不写“失败”，也不给重试按钮。
  if (code === 'CANCELLED') return { message: CODE_COPY.CANCELLED, retryable: false, code, ...currentPart };
  // CONNECTOR_DENIED (preflight/config failure): keep the concrete reason and main requestId, never "未知错误".
  if (code === 'INTERNAL_ERROR' && error instanceof TenderRadarError && raw.startsWith('连接器配置错误（')) {
    const diagnosticId = diagnosticIdOf(error);
    return {
      message: `${raw}（诊断 id：${diagnosticId}）。请把该 id 告诉管理员，在主进程日志或审计里按它查找 external_request_failed。`,
      retryable: false, code, ...(diagnosticId ? { diagnosticId } : {}), ...currentPart,
    };
  }
  if (code === 'TIMEOUT' || /^(?:ABORTED|AbortError)$/i.test(raw) || /\bAbortError\b/.test(raw)) {
    const seconds = TIMEOUT_WITH_SECONDS.exec(raw)?.[1];
    const base = seconds ? `平台在 ${seconds} 秒内没有返回结果（超时）` : human ? raw : '请求超时：平台没有在规定时间内返回结果';
    return { message: `${base}；可以重试。`, retryable: true, code: 'TIMEOUT', ...currentPart };
  }
  // 只有“本机没拿到响应”才配叫传输问题；这句已经写清楚了怎么办。
  if (code === 'TRANSPORT_ERROR') return { message: CODE_COPY.TRANSPORT_ERROR, retryable: true, code, ...currentPart };
  // 平台真的回了 HTTP 错：状态码 + 雷达码一起说（英文原文对用户不是人话）。
  if ((status ?? 0) >= 500) {
    return { message: serverSideCopy(error as TenderRadarError), retryable: true, ...(code ? { code } : {}), ...currentPart };
  }
  // PR-1 new P2 error codes always speak the frozen client copy (retryable: false, no status field).
  if (code && NEW_P2_CODES.has(code)) {
    return { message: CODE_COPY[code], retryable: false, code, ...currentPart };
  }
  // 主进程闸门 / 平台内部码给的是中文句子：那是服务写给人的，原样透出。
  if (human && code !== 'INTERNAL_ERROR') return { message: raw, retryable: retryableByCode, ...(code ? { code } : {}), ...currentPart };
  if (retryableByCode) {
    return { message: CODE_COPY[code as TenderRadarErrorCode], retryable: true, ...(code ? { code } : {}), ...currentPart };
  }
  // 未知 / 空码：有诊断 id，没有“网络”。
  if (!code) {
    if (raw === 'unhandled' && platformManaged) return { message: MANAGED_UNHANDLED_COPY, retryable: false, ...currentPart };
    const token = TOKEN_COPY[raw];
    if (token) return { message: token, retryable: false, ...currentPart };
    return unknown();
  }
  if (code === 'INTERNAL_ERROR') return unknown();
  return { message: CODE_COPY[code], retryable: false, code, ...currentPart };
}

/** `describeFailure` 的兼容包装：界面只需要那一句话的地方用它。 */
export function describeError(error: unknown, options: { platformManaged?: boolean } = {}): string {
  return describeFailure(error, options).message;
}
export { TenderRadarError };

export { WriteGate, createWriteGate } from './write-gate.js';
