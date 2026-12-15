import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { DocumentParseClient, type ParseResult, type RenderParams, type RenderResult, type RenderPage } from './document-parse-rpc.js';
import { killProcessTree } from './document-parse-kill.js';
import { resolveDocumentParsePaths } from './document-parse-layout.js';

export const DOCUMENT_PARSE_STOPPED = '文档解析已停止。';
export const DOCUMENT_PARSE_SPAWN_FAILED = '内存不足或文档解析无法启动，请到设置 → 文档解析查看。';
export const DOCUMENT_PARSE_TIMEOUT = '文档解析超时，请重试。';
export const DOCUMENT_PARSE_RENDER_NOT_READY = '文档解析组件缺失，无法渲染页图，请重新安装或到设置 → 文档解析查看。';
export const DOCUMENT_PARSE_ABORTED_FALLBACK = '文档解析被中断，请重试。';

export type DocumentParseStatus = 'stopped' | 'starting' | 'parsing' | 'idle' | 'resident';

export interface DocumentParseWaiting {
  sessionId: string;
  agentDisplayName: string;
  fileName: string;
}

export interface DocumentParseSnapshot {
  status: DocumentParseStatus;
  fileName?: string;
  agentDisplayName?: string;
  page?: number;
  total?: number;
  idleRemainingSec?: number;
  waiting: DocumentParseWaiting[];
  circuitOpen?: boolean;
}

export interface DocumentParseJob {
  sessionId: string;
  agentDisplayName: string;
  fileName: string;
  path: string;
  modules: string[];
  total?: number;
  mode?: 'parse' | 'render';
  pageStart?: number;
  pageLimit?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  jpegQuality?: number;
  timeoutMs?: number;
}

export interface DocumentParseDiagnostic {
  phase: 'start' | 'progress' | 'done' | 'fail' | 'stopped' | 'timeout' | 'exit' | 'spawn_failed';
  sessionId?: string;
  fileName?: string;
  page?: number;
  total?: number;
  elapsedMs?: number;
  errorCode?: string;
}

type SpawnFn = (
  command: string,
  args: string[],
  options: { stdio: ['pipe', 'pipe', 'pipe']; windowsHide: true; env: NodeJS.ProcessEnv },
) => ChildProcess;

const PARSE_FAILED_GENERIC = '文档解析失败。';

function userFacingErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message;
  return PARSE_FAILED_GENERIC;
}

type KillTreeFn = (
  child: { pid?: number; kill?: (sig?: NodeJS.Signals) => boolean },
) => Promise<void>;

export type DocumentParseSupervisorDeps = {
  spawn?: SpawnFn;
  killTree?: KillTreeFn;
  appendLog?: (chunk: string) => void;
  env?: NodeJS.ProcessEnv;
  onError?: (message: string) => void;
  onDiagnostic?: (entry: DocumentParseDiagnostic) => void;
  jobTimeoutMs?: number;
};

export type DocumentParseErrorReporter = (message: string) => void;

type InternalJob = DocumentParseJob & {
  resolve: (result: ParseResult | RenderResult) => void;
  reject: (error: Error) => void;
  abort: () => void;
  abortPromise: Promise<void>;
  aborted: boolean;
  settled: boolean;
};

const CIRCUIT_THRESHOLD = 3;
const DEFAULT_IDLE_MINUTES = 5;
const MAX_IDLE_MINUTES = 60;

function chunkToString(chunk: Buffer | string): string {
  return typeof chunk === 'string' ? chunk : chunk.toString('utf8');
}

function waitForSpawn(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      reject(new Error(`document-parse exited before spawn (${code ?? signal ?? 'unknown'})`));
    };
    const cleanup = (): void => {
      child.off('spawn', onSpawn);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

export class DocumentParseSupervisor {
  private readonly spawnFn: SpawnFn;
  private readonly killTreeFn: KillTreeFn;
  private readonly appendLog: (chunk: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  private errorReporter: DocumentParseErrorReporter | null;
  private diagnosticLogger: ((entry: DocumentParseDiagnostic) => void) | null;
  private jobTimeoutMs: number;

  private status: DocumentParseStatus = 'stopped';
  private child: ChildProcess | null = null;
  private client: DocumentParseClient | null = null;
  private current: InternalJob | null = null;
  private queue: InternalJob[] = [];
  private keepResident = false;
  private idleMinutes = DEFAULT_IDLE_MINUTES;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleDeadline: number | null = null;
  private idleGen = 0;
  private spawnFailCount = 0;
  private circuitOpenFlag = false;
  private quitting = false;
  private pumping = false;
  private page: number | undefined;
  private total: number | undefined;
  private readonly listeners = new Set<(snap: DocumentParseSnapshot) => void>();

  constructor(deps: DocumentParseSupervisorDeps = {}) {
    this.spawnFn = deps.spawn ?? (nodeSpawn as SpawnFn);
    this.killTreeFn = deps.killTree ?? ((child) => killProcessTree(child));
    this.appendLog = deps.appendLog ?? (() => {});
    this.env = deps.env ?? process.env;
    this.errorReporter = deps.onError ?? null;
    this.diagnosticLogger = deps.onDiagnostic ?? null;
    this.jobTimeoutMs = typeof deps.jobTimeoutMs === 'number' && deps.jobTimeoutMs > 0 ? deps.jobTimeoutMs : 120_000;
  }

  setErrorReporter(fn: DocumentParseErrorReporter): void {
    this.errorReporter = fn;
  }

  setDiagnosticLogger(fn: (entry: DocumentParseDiagnostic) => void): void {
    this.diagnosticLogger = fn;
  }

  setJobTimeoutMs(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.jobTimeoutMs = ms;
  }

  hasActiveJobForSession(sessionId: string): boolean {
    return this.current?.sessionId === sessionId || this.queue.some((job) => job.sessionId === sessionId);
  }

  enqueueParse(job: DocumentParseJob): Promise<ParseResult> {
    if (this.quitting) {
      return Promise.reject(new Error(DOCUMENT_PARSE_STOPPED));
    }
    if (this.circuitOpenFlag) {
      return Promise.reject(new Error(DOCUMENT_PARSE_SPAWN_FAILED));
    }

    const internal = this.createJob({ ...job, mode: 'parse' });
    this.clearIdleTimer();
    this.queue.push(internal);
    this.notify();
    void this.pump();
    return internal.promise as Promise<ParseResult>;
  }

  enqueueRender(job: Omit<DocumentParseJob, 'mode' | 'modules'> & { modules?: string[] }): Promise<RenderResult> {
    if (this.quitting) {
      return Promise.reject(new Error(DOCUMENT_PARSE_STOPPED));
    }
    if (this.circuitOpenFlag) {
      return Promise.reject(new Error(DOCUMENT_PARSE_SPAWN_FAILED));
    }
    const internal = this.createJob({ ...job, modules: job.modules ?? ['baseline'], mode: 'render' });
    this.clearIdleTimer();
    this.queue.push(internal);
    this.notify();
    void this.pump();
    return internal.promise as Promise<RenderResult>;
  }

  async stopCurrent(): Promise<void> {
    if (!this.current) return;
    this.diagnostic('stopped', this.current, undefined, 'DOCUMENT_PARSE_STOPPED');
    this.failJob(this.current, DOCUMENT_PARSE_STOPPED, 'DOCUMENT_PARSE_STOPPED');
    this.current = null;
    await this.destroyChild();
    this.notify();
    void this.pump();
  }

  async release(): Promise<void> {
    if (this.current) {
      this.diagnostic('stopped', this.current, undefined, 'DOCUMENT_PARSE_STOPPED');
      this.failJob(this.current, DOCUMENT_PARSE_STOPPED, 'DOCUMENT_PARSE_STOPPED');
      this.current = null;
    }
    this.clearIdleTimer();
    await this.destroyChild();
    if (this.queue.length === 0) {
      this.status = 'stopped';
      this.notify();
      return;
    }
    this.notify();
    void this.pump();
  }

  async failAll(): Promise<void> {
    const jobs = [...(this.current ? [this.current] : []), ...this.queue];
    this.queue = [];
    this.current = null;
    for (const job of jobs) this.failJob(job, DOCUMENT_PARSE_STOPPED, 'DOCUMENT_PARSE_STOPPED');
    this.clearIdleTimer();
    await this.destroyChild();
    this.status = 'stopped';
    this.page = undefined;
    this.total = undefined;
    this.notify();
  }

  async failSession(sessionId: string): Promise<void> {
    const kept: InternalJob[] = [];
    for (const job of this.queue) {
      if (job.sessionId === sessionId) this.failJob(job, DOCUMENT_PARSE_STOPPED);
      else kept.push(job);
    }
    this.queue = kept;
    this.notify();
    if (this.current?.sessionId === sessionId) {
      this.diagnostic('stopped', this.current, undefined, 'DOCUMENT_PARSE_STOPPED');
      await this.stopCurrent();
    }
  }

  async beginQuit(): Promise<void> {
    if (this.quitting) return;
    this.quitting = true;
    await this.failAll();
  }

  snapshot(): DocumentParseSnapshot {
    const waiting = this.queue.map((job) => ({
      sessionId: job.sessionId,
      agentDisplayName: job.agentDisplayName,
      fileName: job.fileName,
    }));
    const snap: DocumentParseSnapshot = {
      status: this.status,
      waiting,
    };
    if (this.current && (this.status === 'parsing' || this.status === 'starting')) {
      snap.fileName = this.current.fileName;
      snap.agentDisplayName = this.current.agentDisplayName;
    }
    if (this.status === 'parsing') {
      if (this.page != null) snap.page = this.page;
      if (this.total != null) snap.total = this.total;
    }
    if (this.status === 'idle' && this.idleDeadline != null) {
      snap.idleRemainingSec = Math.max(0, Math.ceil((this.idleDeadline - Date.now()) / 1000));
    }
    if (this.circuitOpenFlag) snap.circuitOpen = true;
    return snap;
  }

  subscribe(cb: (snap: DocumentParseSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  setKeepResident(v: boolean): void {
    this.keepResident = v;
    if (this.status === 'idle' && v) {
      this.clearIdleTimer();
      this.status = 'resident';
      this.notify();
      return;
    }
    if (this.status === 'resident' && !v) {
      this.status = 'idle';
      this.armIdleTimer();
      this.notify();
    }
  }

  setIdleMinutes(n: number): void {
    this.idleMinutes = n <= 0 ? 0 : Math.min(MAX_IDLE_MINUTES, Math.max(1, n));
    if (this.status === 'idle') this.armIdleTimer();
  }

  clearCircuit(): void {
    this.spawnFailCount = 0;
    this.circuitOpenFlag = false;
    this.notify();
  }

  private createJob(job: DocumentParseJob): InternalJob & { promise: Promise<ParseResult | RenderResult> } {
    let abort!: () => void;
    const abortPromise = new Promise<void>((resolve) => {
      abort = resolve;
    });
    let resolve!: (result: ParseResult | RenderResult) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<ParseResult | RenderResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Avoid unhandled rejection if the caller has not attached yet.
    promise.catch(() => {});
    return {
      ...job,
      resolve,
      reject,
      abort,
      abortPromise,
      aborted: false,
      settled: false,
      promise,
    };
  }

  private failJob(job: InternalJob, message: string, code?: string): void {
    job.aborted = true;
    job.abort();
    if (!job.settled) {
      job.settled = true;
      const error = new Error(message) as Error & { code?: string };
      if (code) error.code = code;
      job.reject(error);
    }
  }

  private diagnostic(
    phase: DocumentParseDiagnostic['phase'],
    job: Pick<DocumentParseJob, 'sessionId' | 'fileName'> | null | undefined,
    elapsedMs?: number,
    errorCode?: string,
    page?: number,
    total?: number,
  ): void {
    if (!this.diagnosticLogger) return;
    try {
      const entry: DocumentParseDiagnostic = {
        phase,
        ...(job?.sessionId ? { sessionId: job.sessionId } : {}),
        ...(job?.fileName ? { fileName: job.fileName } : {}),
        ...(typeof elapsedMs === 'number' ? { elapsedMs } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(typeof page === 'number' ? { page } : {}),
        ...(typeof total === 'number' ? { total } : {}),
      };
      this.diagnosticLogger(entry);
    } catch {
      // Diagnostics must never break parsing.
    }
  }

  private notify(): void {
    const snap = this.snapshot();
    for (const cb of this.listeners) cb(snap);
  }

  private resolveBin(): string {
    return this.env.SPARKII_DOCUMENT_PARSE_BIN || resolveDocumentParsePaths(this.env).exe;
  }

  private spawnEnv(): NodeJS.ProcessEnv {
    const env = { ...this.env };
    delete env.SPARKII_DOCUMENT_PARSE_FAKE;
    if (!env.SPARKII_DOCUMENT_PARSE_MODELS) {
      env.SPARKII_DOCUMENT_PARSE_MODELS = resolveDocumentParsePaths(this.env).models;
    }
    return env;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.quitting && !this.current) {
        const job = this.queue.shift();
        if (!job) break;
        this.current = job;
        this.notify();
        try {
          await this.runJob(job);
        } finally {
          if (this.current === job) this.current = null;
        }
      }
      if (!this.quitting && !this.current) {
        this.enterIdleOrStopped();
      }
    } finally {
      this.pumping = false;
    }
    if (!this.quitting && !this.current && this.queue.length > 0) {
      void this.pump();
    }
  }

  private async runJob(job: InternalJob): Promise<void> {
    this.clearIdleTimer();
    this.page = undefined;
    this.total = undefined;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.circuitOpenFlag) {
        this.failJob(job, DOCUMENT_PARSE_SPAWN_FAILED, 'CIRCUIT_OPEN');
        return;
      }
      await this.ensureProcess(job);
      if (job.aborted || this.quitting) return;
      this.status = 'parsing';
      this.diagnostic('start', job, Date.now() - startedAt);
      this.notify();
      const client = this.client;
      if (!client) {
        this.failJob(job, DOCUMENT_PARSE_SPAWN_FAILED, 'SPAWN_FAILED');
        return;
      }
      const timeoutMs = typeof job.timeoutMs === 'number' && job.timeoutMs > 0 ? job.timeoutMs : this.jobTimeoutMs;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(DOCUMENT_PARSE_TIMEOUT));
        }, timeoutMs);
      });
      const updateProgress = (page: number, total: number): void => {
        if (this.current !== job) return;
        this.page = page;
        this.total = total;
        this.diagnostic('progress', job, Date.now() - startedAt, undefined, page, total);
        this.notify();
      };
      const requestPromise: Promise<ParseResult | RenderResult> = job.mode === 'render'
        ? client.render(
          {
            path: job.path,
            ...(job.pageStart !== undefined ? { pageStart: job.pageStart } : {}),
            ...(job.pageLimit !== undefined ? { pageLimit: job.pageLimit } : {}),
            ...(job.maxWidth !== undefined ? { maxWidth: job.maxWidth } : {}),
            ...(job.maxHeight !== undefined ? { maxHeight: job.maxHeight } : {}),
            ...(job.maxBytes !== undefined ? { maxBytes: job.maxBytes } : {}),
            ...(job.jpegQuality !== undefined ? { jpegQuality: job.jpegQuality } : {}),
          } satisfies RenderParams,
          (page: RenderPage) => updateProgress(page.page, page.total),
        )
        : client.parse(
          {
            path: job.path,
            modules: job.modules,
            ...(typeof job.total === 'number' && job.total > 0 ? { total: job.total } : {}),
          },
          (progress) => updateProgress(progress.page, progress.total),
        );
      const result = await Promise.race([
        requestPromise,
        job.abortPromise.then(() => {
          throw new Error('aborted');
        }),
        timeoutPromise,
      ]);
      if (timer) clearTimeout(timer);
      if (job.aborted) return;
      job.settled = true;
      job.resolve(result);
      this.diagnostic('done', job, Date.now() - startedAt);
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (job.aborted) return;
      if (err instanceof Error && err.message === DOCUMENT_PARSE_TIMEOUT) {
        this.diagnostic('timeout', job, Date.now() - startedAt, 'TIMEOUT');
        this.failJob(job, DOCUMENT_PARSE_TIMEOUT, 'TIMEOUT');
        this.current = null;
        await this.destroyChild();
        return;
      }
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
      this.diagnostic('fail', job, Date.now() - startedAt, code || 'PARSE_FAILED');
      this.failJob(job, userFacingErrorMessage(err), code || undefined);
    }
  }

  private async ensureProcess(job: InternalJob): Promise<void> {
    if (this.child && this.client) return;
    this.status = 'starting';
    this.notify();
    const bin = this.resolveBin();
    let child: ChildProcess;
    try {
      child = this.spawnFn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.spawnEnv() });
    } catch {
      this.noteSpawnFailure();
      this.failJob(job, DOCUMENT_PARSE_SPAWN_FAILED);
      throw new Error(DOCUMENT_PARSE_SPAWN_FAILED);
    }
    this.child = child;

    try {
      await Promise.race([
        waitForSpawn(child),
        job.abortPromise.then(() => {
          throw new Error('aborted');
        }),
      ]);
    } catch {
      if (job.aborted) return;
      this.noteSpawnFailure();
      this.failJob(job, DOCUMENT_PARSE_SPAWN_FAILED);
      await this.destroyCreatedChild(child);
      throw new Error(DOCUMENT_PARSE_SPAWN_FAILED);
    }

    if (job.aborted) return;
    if (!child.stdin || !child.stdout) {
      this.noteSpawnFailure();
      this.failJob(job, DOCUMENT_PARSE_SPAWN_FAILED);
      await this.destroyCreatedChild(child);
      throw new Error(DOCUMENT_PARSE_SPAWN_FAILED);
    }

    this.spawnFailCount = 0;
    this.client = new DocumentParseClient({ stdin: child.stdin, stdout: child.stdout });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.appendLog(chunkToString(chunk));
    });
    child.on('exit', () => this.onChildGone(child));
    child.on('error', () => this.onChildGone(child));
  }

  private onChildGone(child: ChildProcess): void {
    if (this.child !== child) return;
    this.child = null;
    this.client = null;
    if (this.current && !this.current.aborted && this.status === 'parsing') {
      this.diagnostic('exit', this.current, undefined, 'CHILD_EXIT');
      this.failJob(this.current, DOCUMENT_PARSE_SPAWN_FAILED, 'CHILD_EXIT');
      this.current = null;
      this.reportUserError(DOCUMENT_PARSE_SPAWN_FAILED);
    }
    if (this.status !== 'starting') {
      this.status = 'stopped';
      this.notify();
    }
  }

  private noteSpawnFailure(): void {
    this.diagnostic('spawn_failed', this.current, undefined, 'SPAWN_FAILED');
    this.spawnFailCount += 1;
    if (this.spawnFailCount >= CIRCUIT_THRESHOLD) {
      this.circuitOpenFlag = true;
    }
    this.status = 'stopped';
    this.notify();
    this.reportUserError(DOCUMENT_PARSE_SPAWN_FAILED);
  }

  private reportUserError(message: string): void {
    try {
      this.errorReporter?.(message);
    } catch {
      // Error-center wiring must not break parse supervision.
    }
  }

  private async destroyCreatedChild(child: ChildProcess): Promise<void> {
    if (this.child === child) {
      this.child = null;
      this.client = null;
    }
    await this.killTreeFn(child);
  }

  private async destroyChild(): Promise<void> {
    const child = this.child;
    this.client = null;
    this.child = null;
    if (!child) return;
    await this.killTreeFn(child);
  }

  private enterIdleOrStopped(): void {
    this.page = undefined;
    this.total = undefined;
    if (!this.child) {
      this.status = 'stopped';
      this.notify();
      return;
    }
    if (this.keepResident) {
      this.status = 'resident';
      this.notify();
      return;
    }
    this.status = 'idle';
    this.armIdleTimer();
    this.notify();
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleMinutes <= 0 || this.keepResident || !this.child) return;
    const ms = this.idleMinutes * 60 * 1000;
    this.idleDeadline = Date.now() + ms;
    const gen = this.idleGen;
    this.idleTimer = setTimeout(() => {
      if (this.idleGen !== gen) return;
      void this.onIdleTimeout();
    }, ms);
  }

  private clearIdleTimer(): void {
    this.idleGen += 1;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.idleDeadline = null;
  }

  private async onIdleTimeout(): Promise<void> {
    const gen = this.idleGen;
    if (this.current || this.queue.length > 0) return;
    if (this.keepResident) return;
    if (this.status !== 'idle') return;
    await this.destroyChild();
    if (this.idleGen !== gen) return;
    if (this.current || this.queue.length > 0) return;
    if (this.keepResident) return;
    const statusAfterDestroy: DocumentParseStatus = this.status as DocumentParseStatus;
    if (statusAfterDestroy === 'starting' || statusAfterDestroy === 'parsing' || statusAfterDestroy === 'resident') return;
    this.status = 'stopped';
    this.notify();
  }
}

let singleton: DocumentParseSupervisor | null = null;

export function createDocumentParseSupervisor(deps: DocumentParseSupervisorDeps = {}): DocumentParseSupervisor {
  return new DocumentParseSupervisor(deps);
}

export function getDocumentParseSupervisor(): DocumentParseSupervisor {
  singleton ??= createDocumentParseSupervisor();
  return singleton;
}

export function resetDocumentParseSupervisorForTests(): void {
  singleton = null;
}
