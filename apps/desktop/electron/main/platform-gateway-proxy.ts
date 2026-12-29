/**
 * 平台模型网关本地代理：
 *  - Pi 子进程只拿到本机 loopback 地址与一次性 token，拿不到平台 sk-spk Key；
 *  - 代理发往平台网关时注入 `Authorization: Bearer <sk-spk …>` 并**省略 `model`**；
 *  - 401 `invalid_api_key` → 用会话重拉 `/client/llm` 一次 → 换 Key 重试原请求一次；
 *  - 401 `session_revoked|session_expired` → 回 C；503 `model_not_configured` → B；
 *  - 其余 4xx/5xx（403/429/402/502 等）原样返回，不判 D；
 *  - SSE 透传，不缓存；进行中的流不被打断。
 */

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

export interface GatewayProxyCredential {
  baseUrl: string;
  bearer: string;
}

export interface GatewayProxyHandlerDeps {
  /** loopback 请求必须携带的一次性 token（不是平台 Key）；函数形式用于退场后立即失效。 */
  authToken: string | (() => string | null);
  credential: () => Promise<GatewayProxyCredential | null>;
  /** 第一次 401 invalid_api_key：重拉 `/client/llm` 一次并返回新凭据（失败返回 null）。 */
  onInvalidApiKey: () => Promise<GatewayProxyCredential | null>;
  onSessionInvalid: (code: 'session_revoked' | 'session_expired') => Promise<void>;
  onModelNotConfigured: () => void;
  fetchImpl?: typeof fetch;
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
}

export interface ProxyRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Uint8Array | string;
  signal?: AbortSignal;
}

export interface ProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: string | ReadableStream<Uint8Array>;
}

function jsonError(status: number, code: string, message: string, type = 'invalid_request_error'): ProxyResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ error: { message, type, param: null, code } }),
  };
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function parseGatewayError(text: string): { code?: string; type?: string } {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown; type?: unknown } };
    const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : undefined;
    const type = typeof parsed?.error?.type === 'string' ? parsed.error.type : undefined;
    return { ...(code ? { code } : {}), ...(type ? { type } : {}) };
  } catch {
    return {};
  }
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

function copyResponseHeaders(upstream: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  const contentType = upstream.headers.get('content-type');
  headers['content-type'] = contentType ?? 'application/json';
  const cacheControl = upstream.headers.get('cache-control');
  if (cacheControl) headers['cache-control'] = cacheControl;
  const requestId = upstream.headers.get('x-request-id');
  if (requestId) headers['x-request-id'] = requestId;
  return headers;
}

export function createGatewayProxyHandler(deps: GatewayProxyHandlerDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function sendUpstream(
    credential: GatewayProxyCredential,
    pathname: string,
    payload: Record<string, unknown> | undefined,
    headers: Record<string, string | string[] | undefined>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const base = credential.baseUrl.replace(/\/+$/, '');
    const accept = headerValue(headers, 'accept') ?? 'application/json';
    if (pathname === '/api/v1/llm/v1/models') {
      return fetchImpl(`${base}/models`, {
        method: 'GET',
        headers: {
          accept,
          authorization: `Bearer ${credential.bearer}`,
        },
        signal,
        redirect: 'manual',
      });
    }
    return fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept,
        authorization: `Bearer ${credential.bearer}`,
      },
      body: JSON.stringify(payload ?? {}),
      signal,
      redirect: 'manual',
    });
  }

  async function finalize(upstream: Response): Promise<ProxyResponse> {
    const status = upstream.status;
    if (status >= 200 && status < 300) {
      return {
        status,
        headers: copyResponseHeaders(upstream),
        body: upstream.body ?? '',
      };
    }
    const text = await upstream.text().catch(() => '');
    return {
      status,
      headers: copyResponseHeaders(upstream),
      body: text,
    };
  }

  function wrapStreamForLog(
    body: ReadableStream<Uint8Array>,
    meta: Record<string, unknown>,
  ): ReadableStream<Uint8Array> {
    const reader = body.getReader();
    let ended = false;
    const logEnd = () => {
      if (ended) return;
      ended = true;
      deps.log?.('info', 'platform_gateway_request', {
        ...meta,
        streamEnded: true,
        phase: 'stream_end',
      });
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            logEnd();
            controller.close();
            return;
          }
          if (value) controller.enqueue(value);
        } catch (error) {
          logEnd();
          controller.error(error);
        }
      },
      async cancel(reason) {
        logEnd();
        try { await reader.cancel(reason); } catch { /* ignore */ }
      },
    });
  }

  async function handleRequest(req: ProxyRequest): Promise<ProxyResponse> {
    const method = req.method.toUpperCase();
    let pathname = '';
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch { pathname = ''; }
    const incomingRequestId = headerValue(req.headers, 'x-request-id')?.trim() || randomUUID();
    let retried = false;
    const finish = (response: ProxyResponse): ProxyResponse => {
      const requestId = response.headers['x-request-id']?.trim() || incomingRequestId;
      const meta = { method, path: pathname, status: response.status, requestId, retried };
      deps.log?.('info', 'platform_gateway_request', meta);
      if (typeof response.body !== 'string' && response.body) {
        return { ...response, body: wrapStreamForLog(response.body, meta) };
      }
      return response;
    };

    const isCompletions = pathname.endsWith('/chat/completions');
    const isModels = pathname === '/api/v1/llm/v1/models';
    if (!isCompletions && !isModels) {
      return finish(jsonError(404, 'not_found', 'not found', 'invalid_request_error'));
    }
    if (isCompletions && method !== 'POST') {
      return finish(jsonError(405, 'method_not_allowed', 'method not allowed', 'invalid_request_error'));
    }
    if (isModels && method !== 'GET') {
      return finish(jsonError(405, 'method_not_allowed', 'method not allowed', 'invalid_request_error'));
    }
    const auth = headerValue(req.headers, 'authorization') ?? '';
    const expectedToken = typeof deps.authToken === 'function' ? deps.authToken() : deps.authToken;
    if (!expectedToken || auth !== `Bearer ${expectedToken}`) {
      return finish(jsonError(401, 'invalid_api_key', 'invalid local proxy token', 'authentication_error'));
    }

    let payload: Record<string, unknown> | undefined;
    if (isCompletions) {
      const bodyText = typeof req.body === 'string' ? req.body : Buffer.from(req.body).toString('utf8');
      let parsed: unknown;
      try { parsed = JSON.parse(bodyText); } catch {
        return finish(jsonError(400, 'invalid_request', 'request body must be JSON'));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return finish(jsonError(400, 'invalid_request', 'request body must be an object'));
      }
      // 契约：A 态桌面请求省略 model，由平台按用途路由/用户绑定/租户默认解析。
      const { model: _omitModel, ...rest } = parsed as Record<string, unknown>;
      payload = rest;
    }

    const cred = await deps.credential();
    if (!cred) {
      return finish(jsonError(503, 'platform_unavailable', 'platform model route is unavailable', 'server_error'));
    }

    let upstream: Response;
    try {
      upstream = await sendUpstream(cred, pathname, payload, req.headers, req.signal);
    } catch {
      if (req.signal?.aborted) return finish(jsonError(499, 'request_aborted', 'request aborted', 'server_error'));
      return finish(jsonError(502, 'upstream_error', 'gateway transport failed', 'server_error'));
    }

    for (;;) {
      if (upstream.status >= 200 && upstream.status < 300) return finish(await finalize(upstream));
      const text = await upstream.text().catch(() => '');
      const body = text || JSON.stringify({ error: { message: 'gateway request failed', type: 'server_error' } });
      const { code } = parseGatewayError(body);

      if (code === 'invalid_api_key' && upstream.status === 401 && !retried) {
        retried = true;
        const nextCred = await deps.onInvalidApiKey();
        if (nextCred) {
          try {
            upstream = await sendUpstream(nextCred, pathname, payload, req.headers, req.signal);
            continue;
          } catch {
            return finish(jsonError(502, 'upstream_error', 'gateway transport failed', 'server_error'));
          }
        }
        return finish({ status: upstream.status, headers: copyResponseHeaders(upstream), body });
      }

      if (upstream.status === 401 && (code === 'session_revoked' || code === 'session_expired')) {
        await deps.onSessionInvalid(code);
        return finish({ status: upstream.status, headers: copyResponseHeaders(upstream), body });
      }

      if (upstream.status === 503 && code === 'model_not_configured') {
        deps.onModelNotConfigured();
        return finish({ status: upstream.status, headers: copyResponseHeaders(upstream), body });
      }

      // 其它网关错误（403 client_access_disabled / 503 license_inactive / 400 version / 429 / 402 / 502 等）
      // 一律如实返回，不判 D、不切本地。
      return finish({ status: upstream.status, headers: copyResponseHeaders(upstream), body });
    }
  }

  return handleRequest;
}

export class LocalPlatformGatewayProxy {
  private server: Server | null = null;
  private originValue: string | null = null;
  private retired = false;
  private readonly handler: (req: ProxyRequest) => Promise<ProxyResponse>;
  private readonly log?: GatewayProxyHandlerDeps['log'];

  constructor(private readonly deps: GatewayProxyHandlerDeps) {
    this.handler = createGatewayProxyHandler(deps);
    this.log = deps.log;
  }

  get origin(): string | null {
    return this.originValue;
  }

  async ensureStarted(): Promise<string> {
    if (this.retired) throw new Error('loopback proxy already retired');
    if (this.originValue) return this.originValue;
    if (this.server) {
      await new Promise<void>((resolve, reject) => {
        if (this.server!.listening) return resolve();
        this.server!.once('listening', () => resolve());
        this.server!.once('error', (error) => reject(error));
      });
      return this.originValue!;
    }
    const server = createServer((req, res) => { void this.onRequest(req, res); });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
      const onListening = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });
    // 进程退出不被测试/空闲代理拖住。
    (server as unknown as { unref?: () => void }).unref?.();
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    this.originValue = `http://127.0.0.1:${port}`;
    return this.originValue;
  }

  /**
   * 退场：停止接受新连接并等待进行中的响应写完（不 closeAllConnections，不截断长流）。
   * 调用方应同时让旧 token 立即失效；新登录会创建全新 listener/token。
   */
  retire(): Promise<void> {
    this.retired = true;
    this.originValue = null;
    const server = this.server;
    if (!server || !server.listening) return Promise.resolve();
    return new Promise<void>((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
  }

  async close(): Promise<void> {
    this.retired = true;
    const server = this.server;
    this.server = null;
    this.originValue = null;
    if (!server) return;
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', onClose);
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > 8 * 1024 * 1024) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'payload too large', type: 'invalid_request_error', code: 'payload_too_large' } }));
          return;
        }
        chunks.push(buf);
      }
      const headers: Record<string, string | string[] | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) headers[key] = value;
      const response = await this.handler({
        method: req.method ?? 'GET',
        url: req.url ?? '',
        headers,
        body: Buffer.concat(chunks),
        signal: controller.signal,
      });
      res.writeHead(response.status, response.headers);
      if (typeof response.body === 'string') {
        res.end(response.body);
        return;
      }
      const nodeStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      nodeStream.on('error', () => { try { res.end(); } catch { /* ignore */ } });
      nodeStream.pipe(res);
      res.on('close', () => {
        if (!nodeStream.destroyed) nodeStream.destroy();
      });
    } catch (error) {
      this.log?.('warn', 'platform_gateway_proxy_error', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'gateway transport failed', type: 'server_error', code: 'upstream_error' } }));
      } else {
        try { res.end(); } catch { /* ignore */ }
      }
    } finally {
      res.off('close', onClose);
    }
  }
}
