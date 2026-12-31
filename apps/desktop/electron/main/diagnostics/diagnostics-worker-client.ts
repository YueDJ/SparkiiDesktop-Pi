// W5 persistent worker_threads client with jobId cancellation + timeout/crash rebuild.
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DiagnosticsSourceError } from './source-errors.js';

export interface DiagnosticsWorkerClientOptions {
  workerUrl?: URL | string;
  exportTimeoutMs?: number;
  previewTimeoutMs?: number;
}

interface PendingJob {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  jobId: string;
}

export class DiagnosticsWorkerClient {
  private worker: Worker | null = null;
  private readonly workerUrl: URL | string;
  private readonly exportTimeoutMs: number;
  private readonly previewTimeoutMs: number;
  private readonly pending = new Map<string, PendingJob>();
  private started = 0;
  private restarts = 0;
  private disposed = false;

  constructor(opts: DiagnosticsWorkerClientOptions = {}) {
    this.workerUrl = opts.workerUrl ?? new URL('./diagnostics-worker.js', import.meta.url);
    this.exportTimeoutMs = opts.exportTimeoutMs ?? 120_000;
    this.previewTimeoutMs = opts.previewTimeoutMs ?? 5_000;
  }

  private ensureWorker(): Worker {
    if (this.disposed) throw new DiagnosticsSourceError('DIAG_WORKER_FAILED');
    if (this.worker) return this.worker;
    this.started += 1;
    if (this.started > 1) this.restarts += 1;
    const url = typeof this.workerUrl === 'string'
      ? (this.workerUrl.startsWith('file:') ? new URL(this.workerUrl) : new URL(`file://${this.workerUrl.replace(/\\/g, '/')}`))
      : this.workerUrl;
    const worker = new Worker(url);
    worker.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const rec = message as { jobId?: unknown; ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
      if (typeof rec.jobId !== 'string') return;
      const job = this.pending.get(rec.jobId);
      if (!job) return;
      this.pending.delete(rec.jobId);
      clearTimeout(job.timer);
      if (rec.ok === true && rec.result && typeof rec.result === 'object') {
        job.resolve(rec.result as Record<string, unknown>);
      } else {
        const code = typeof rec.error?.code === 'string' ? rec.error.code : 'DIAG_WORKER_FAILED';
        const message = typeof rec.error?.message === 'string' ? rec.error.message : '诊断包生成失败';
        job.reject(new DiagnosticsSourceError(code as never, message));
      }
    });
    const failAll = (): void => {
      if (this.worker === worker) this.worker = null;
      for (const job of this.pending.values()) {
        clearTimeout(job.timer);
        job.reject(new DiagnosticsSourceError('DIAG_WORKER_FAILED'));
      }
      this.pending.clear();
    };
    worker.on('error', failAll);
    worker.on('exit', failAll);
    this.worker = worker;
    return worker;
  }

  request(kind: 'gate' | 'export' | 'preview', payload: unknown = undefined, opts: { timeoutMs?: number; jobId?: string } = {}): Promise<Record<string, unknown>> {
    if (this.disposed) return Promise.reject(new DiagnosticsSourceError('DIAG_WORKER_FAILED'));
    let worker: Worker;
    try { worker = this.ensureWorker(); } catch (error) { return Promise.reject(error); }
    const jobId = opts.jobId ?? randomUUID();
    const timeoutMs = opts.timeoutMs ?? (kind === 'export' ? this.exportTimeoutMs : this.previewTimeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const job = this.pending.get(jobId);
        if (!job) return;
        this.pending.delete(jobId);
        try { worker.postMessage({ type: 'cancel', jobId }); } catch { /* ignore */ }
        // Timeout: terminate and let next request rebuild.
        try { void worker.terminate(); } catch { /* ignore */ }
        if (this.worker === worker) this.worker = null;
        reject(new DiagnosticsSourceError('DIAG_WORKER_FAILED'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(jobId, { resolve, reject, timer, jobId });
      try {
        worker.postMessage({ jobId, kind, payload });
      } catch {
        clearTimeout(timer);
        this.pending.delete(jobId);
        reject(new DiagnosticsSourceError('DIAG_WORKER_FAILED'));
      }
    });
  }

  runGate(): Promise<Record<string, unknown>> {
    return this.request('gate', undefined, { timeoutMs: 30_000 });
  }

  runExport(payload: unknown): Promise<Record<string, unknown>> {
    return this.request('export', payload, { timeoutMs: this.exportTimeoutMs });
  }

  cancel(jobId: string): void {
    try { this.worker?.postMessage({ type: 'cancel', jobId }); } catch { /* ignore */ }
  }

  stats(): { started: number; restarts: number; active: number; hasWorker: boolean } {
    return { started: this.started, restarts: this.restarts, active: this.pending.size, hasWorker: this.worker !== null };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const worker = this.worker;
    this.worker = null;
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      job.reject(new DiagnosticsSourceError('DIAG_CANCELED'));
    }
    this.pending.clear();
    if (worker) {
      try { await worker.terminate(); } catch { /* ignore */ }
    }
  }
}

export function defaultWorkerPathForTest(file: string): URL {
  return new URL(`file://${fileURLToPath(file)}`);
}
