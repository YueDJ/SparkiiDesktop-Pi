import { randomUUID } from 'node:crypto';
import { ConnectorError } from '../types.js';
import { mapDatasets, mapRetrieval } from './map.js';
import type { SparkiiRagDataset, SparkiiRagRetrieveInput, RetrievalResult } from './types.js';

export type { SparkiiRagRetrieveInput, RetrievalChunk, RetrievalResult, SparkiiRagDataset } from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;
/** 原文下载通常是大 PDF（几十 MB、经平台代理），不能沿用轻量查询的 30s 超时。 */
export const SPARKIIRAG_DOCUMENT_TIMEOUT_MS = 180_000;
const DATASET_PAGE_SIZE = 100;
const MAX_DATASET_PAGES = 100;

function durationLabel(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError'
    || error.name === 'AbortError'
    || /aborted due to timeout|timed? ?out/i.test(error.message);
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export class SparkiiRagClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly documentTimeoutMs: number;
  private readonly clientVersion: string | undefined;

  constructor(opts: {
    baseUrl: string;
    apiKey: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
    /** 原文下载专用超时；缺省 180s，可由调用方按环境/配置覆盖。 */
    documentTimeoutMs?: number;
    clientVersion?: string;
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = positiveTimeout(opts.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.documentTimeoutMs = positiveTimeout(opts.documentTimeoutMs, SPARKIIRAG_DOCUMENT_TIMEOUT_MS);
    this.clientVersion = opts.clientVersion;
  }

  async health(): Promise<{ ok: boolean }> {
    const res = await this.send(`${this.baseUrl}/api/v1/system/healthz`, { method: 'GET' });
    const type = res.headers.get('content-type') ?? '';
    if (!type.includes('application/json')) return { ok: res.ok };
    const payload = await this.parseJson(res);
    const record = payload !== null && typeof payload === 'object'
      ? payload as { status?: unknown; code?: unknown }
      : {};
    if (typeof record.status === 'string') return { ok: res.ok && record.status === 'ok' };
    if (record.code != null) return { ok: res.ok && Number(record.code) === 0 };
    return { ok: res.ok };
  }

  async listDatasets(): Promise<SparkiiRagDataset[]> {
    const out: SparkiiRagDataset[] = [];
    for (let page = 1; page <= MAX_DATASET_PAGES; page++) {
      const payload = await this.requestJson(
        `${this.baseUrl}/api/v1/datasets?page=${page}&page_size=${DATASET_PAGE_SIZE}`,
        { method: 'GET', headers: this.authHeaders() },
      );
      const rows = mapDatasets((payload as { data?: unknown }).data);
      out.push(...rows);
      if (rows.length < DATASET_PAGE_SIZE) break;
    }
    return out;
  }

  async retrieve(input: SparkiiRagRetrieveInput): Promise<RetrievalResult> {
    const similarityThreshold = input.similarityThreshold ?? 0.2;
    const payload = await this.requestJson(`${this.baseUrl}/api/v1/retrieval`, {
      method: 'POST',
      headers: { ...this.authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: input.question,
        dataset_ids: input.datasetIds,
        similarity_threshold: similarityThreshold,
        vector_similarity_weight: input.vectorSimilarityWeight ?? 0.3,
        page_size: Math.min(Math.max(input.topK ?? 6, 1), 20),
      }),
    });
    return mapRetrieval((payload as { data?: unknown }).data, similarityThreshold);
  }

  async fetchDocument(datasetId: string, documentId: string): Promise<Uint8Array> {
    const res = await this.send(
      `${this.baseUrl}/api/v1/datasets/${encodeURIComponent(datasetId)}/documents/${encodeURIComponent(documentId)}`,
      { method: 'GET', headers: this.authHeaders() },
      { timeoutMs: this.documentTimeoutMs, timeoutLabel: '原文下载' },
    );
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('application/json')) {
      const payload = await this.parseJson(res);
      this.assertOk(payload, res.status);
      throw new ConnectorError('CONNECTOR_IO', '原文下载返回了 JSON 而不是文件字节', { status: res.status });
    }
    if (!res.ok) {
      throw new ConnectorError('CONNECTOR_IO', `原文下载失败（HTTP ${res.status}）`, { status: res.status });
    }
    try {
      return new Uint8Array(await res.arrayBuffer());
    } catch (error) {
      throw this.ioError(error, this.documentTimeoutMs, '原文下载');
    }
  }

  private authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}` };
  }

  private async requestJson(url: string, init: RequestInit): Promise<unknown> {
    const res = await this.send(url, init);
    const payload = await this.parseJson(res);
    this.assertOk(payload, res.status);
    if (!res.ok) {
      throw new ConnectorError('CONNECTOR_IO', `HTTP ${res.status}`, { status: res.status });
    }
    return payload;
  }

  private async send(
    url: string,
    init: RequestInit,
    opts: { timeoutMs?: number; timeoutLabel?: string } = {},
  ): Promise<Response> {
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    try {
      const headers = {
        ...(init.headers as Record<string, string> | undefined ?? {}),
        ...(this.clientVersion ? { 'x-client-version': this.clientVersion } : {}),
        'x-request-id': randomUUID(),
      };
      return await this.fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw this.ioError(error, timeoutMs, opts.timeoutLabel);
    }
  }

  private ioError(error: unknown, timeoutMs: number, label?: string): ConnectorError {
    const message = error instanceof Error ? error.message : String(error);
    if (isTimeoutError(error)) {
      return new ConnectorError('CONNECTOR_IO', `${label ?? '请求'}超时（${durationLabel(timeoutMs)}）`);
    }
    return new ConnectorError('CONNECTOR_IO', label ? `${label}失败：${message}` : message);
  }

  private async parseJson(res: Response): Promise<unknown> {
    try {
      return await res.json();
    } catch (error) {
      throw new ConnectorError('CONNECTOR_IO', error instanceof Error ? error.message : String(error));
    }
  }

  private assertOk(payload: unknown, status?: number): void {
    const record = payload !== null && typeof payload === 'object' ? payload as { code?: unknown; message?: unknown; data?: unknown } : {};
    if (record.code != null && Number(record.code) !== 0) {
      // 平台信封的枚举位是 data.reason；雷达信封的 error.code 与本解析器无关。
      const data = record.data !== null && typeof record.data === 'object' ? record.data as { reason?: unknown } : null;
      const remoteReason = typeof data?.reason === 'string' ? data.reason : undefined;
      throw new ConnectorError('CONNECTOR_DENIED', String(record.message ?? 'SparkiiRAG request failed'), {
        ...(status !== undefined ? { status } : {}),
        remoteCode: Number(record.code),
        ...(remoteReason ? { remoteReason } : {}),
      });
    }
  }
}
