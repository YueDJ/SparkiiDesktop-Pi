/**
 * 会话 JSONL 的知识正文剥离（设计 v1.2 §4.2 / D10）。
 *
 * 第一道防线在写入前：Pi 运行时持久化 tool result 时，`agent-host` 的
 * `wrapSessionManagerPersistence` 已经把知识检索正文剥成元数据（正文不落盘优于事后擦除）。
 * 这里仍是必要兜底：
 *  1. 历史版本遗留 / 崩溃残留 / 其他写盘路径通过启动 sweep 与轮次结束清扫清掉；
 *  2. 清扫失败必须可见（返回失败清单；调用方写 error-store + 结构化日志）；
 *  3. Windows 上目标文件被占用时 rename 可能 EPERM：先有限重试，再退回就地重写+截断
 *     （不依赖替换目标文件），仍失败才报错。
 *
 * 不 import electron：只碰文件与 JSON，单测可跑。
 */
import { open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  scrubKnowledgeEntry,
  scrubKnowledgeSessionText,
} from '@sparkii/agent-host';
import type { SessionContentPolicyDiagnostic, SessionContentPolicyError } from '@sparkii/agent-host';

export { scrubKnowledgeEntry, scrubKnowledgeSessionText };

export interface ScrubFailure { path: string; error: string }
export interface ScrubResult { ok: boolean; changed: boolean; error?: string }
export interface SweepResult { scanned: number; scrubbed: number; failed: ScrubFailure[] }

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);
const DEFAULT_RETRY_DELAYS = [25, 50, 100, 200];

function yieldToMainLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface ScrubFileHandle {
  readFile(options: { encoding: 'utf8' }): Promise<string>;
  write(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>;
  truncate(length?: number): Promise<void>;
  sync?(): Promise<void>;
  stat?(): Promise<{ size: number }>;
  close(): Promise<void>;
}

export interface ScrubFileOptions {
  /** 测试注入点：默认 `fs.rename`。 */
  renameFile?: (from: string, to: string) => Promise<void>;
  /** 测试注入点：默认 `fs.open`（就地回退路径）。 */
  openFile?: (path: string, flags: string) => Promise<ScrubFileHandle>;
  /** 测试注入点：rename 失败后的等待（毫秒列表），默认 25/50/100/200ms。 */
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  now?: number;
  onPolicyError?: (error: SessionContentPolicyError) => void;
  onDiagnostic?: (diagnostic: SessionContentPolicyDiagnostic) => void;
}

/** 文件在我们读取后发生变化：外层重读并基于最新内容重做，绝不覆盖新追加的行。 */
class ScrubRetryError extends Error {
  constructor(message = 'session file changed during scrub') {
    super(message);
    this.name = 'ScrubRetryError';
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function assertUnchanged(path: string, expectedRaw: string): Promise<void> {
  const current = await readFile(path, 'utf8').catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') throw new ScrubRetryError('session file removed during scrub');
    throw error;
  });
  if (current !== expectedRaw) throw new ScrubRetryError();
}

/**
 * 就地重写：不替换 inode，不要求目标文件可被 rename 覆盖。
 * 先校验文件未被并发追加，再截断到 0 后循环写满并 sync/校验长度；任何一步失败都抛错
 * fail-closed（绝不谎报成功、绝不在旧正文尾部上留下未剥内容）。
 */
async function writeInPlace(path: string, expectedRaw: string, content: string, options: ScrubFileOptions): Promise<void> {
  const openFile = options.openFile ?? ((p: string, flags: string) => open(p, flags) as unknown as Promise<ScrubFileHandle>);
  const handle = await openFile(path, 'r+');
  try {
    const current = await handle.readFile({ encoding: 'utf8' });
    if (current !== expectedRaw) throw new ScrubRetryError();
    const data = Buffer.from(content, 'utf8');
    // 先截断：旧正文尾部在写入前就消失，崩溃也不会留下可解析的旧正文尾巴。
    await handle.truncate(0);
    let offset = 0;
    while (offset < data.length) {
      const { bytesWritten } = await handle.write(data, offset, data.length - offset, offset);
      if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
        throw new Error(`short write at ${offset}/${data.length}`);
      }
      offset += bytesWritten;
    }
    if (handle.sync) await handle.sync();
    if (handle.stat) {
      const info = await handle.stat();
      if (info.size !== data.length) {
        throw new Error(`in-place rewrite size mismatch: ${info.size} !== ${data.length}`);
      }
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function writeAtomic(
  path: string,
  expectedRaw: string,
  content: string,
  options: ScrubFileOptions,
): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.scrub.tmp`;
  const renameFile = options.renameFile ?? rename;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      await assertUnchanged(path, expectedRaw);
      try {
        await renameFile(temp, path);
        return;
      } catch (error) {
        lastError = error;
        if (!TRANSIENT_RENAME_CODES.has(errorCode(error))) break;
        if (attempt < delays.length) await sleep(delays[attempt]);
      }
    }
    // rename 仍失败（Windows 文件被占用）：校验未被并发追加后退回就地重写。
    try {
      await writeInPlace(path, expectedRaw, content, options);
      return;
    } catch (fallbackError) {
      if (fallbackError instanceof ScrubRetryError) throw fallbackError;
      throw new Error(`${errorMessage(lastError)}; in-place rewrite failed: ${errorMessage(fallbackError)}`);
    }
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

const pathLocks = new Map<string, Promise<unknown>>();

async function withPathLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const previous = pathLocks.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  pathLocks.set(path, next);
  try {
    return await next;
  } finally {
    if (pathLocks.get(path) === next) pathLocks.delete(path);
  }
}

/** 剥一个会话文件。文件不存在视为无需处理（ok:true）。 */
const MAX_REWRITE_ATTEMPTS = 5;

export function scrubKnowledgeSessionFile(path: string, options: ScrubFileOptions = {}): Promise<ScrubResult> {
  return withPathLock(path, async () => {
    try {
      for (let attempt = 0; attempt < MAX_REWRITE_ATTEMPTS; attempt += 1) {
        const info = await stat(path);
        if (!info.isFile()) return { ok: false, changed: false, error: 'not a regular file' };
        const raw = await readFile(path, 'utf8');
        const { text, changed } = scrubKnowledgeSessionText(
          raw,
          options.now ?? Date.now(),
          options.onPolicyError,
          options.onDiagnostic,
        );
        if (!changed) return { ok: true, changed: false };
        try {
          await writeAtomic(path, raw, text, options);
          return { ok: true, changed: true };
        } catch (error) {
          if (!(error instanceof ScrubRetryError)) throw error;
          if (attempt === MAX_REWRITE_ATTEMPTS - 1) {
            return { ok: false, changed: false, error: 'session file changed during scrub' };
          }
        }
      }
      return { ok: false, changed: false, error: 'session file changed during scrub' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, changed: false };
      return { ok: false, changed: false, error: errorMessage(error) };
    }
  });
}

function summarizePolicyErrors(errors: SessionContentPolicyError[]): string {
  const counts = new Map<string, number>();
  for (const error of errors) counts.set(error.message, (counts.get(error.message) ?? 0) + 1);
  return [...counts.entries()].map(([message, count]) => `${message}×${count}`).join('; ');
}

export async function scrubSessionFileBestEffort(
  path: string,
  options: {
    now?: number;
    scrubFile?: (path: string) => Promise<ScrubResult>;
    log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
    registerError?: (rec: { message: string; source: string; component?: string; errorCode?: string }) => void;
  } = {},
): Promise<void> {
  const policyErrors: SessionContentPolicyError[] = [];
  const policyDiagnostics: SessionContentPolicyDiagnostic[] = [];
  const reportPolicyError = (error: SessionContentPolicyError): void => { policyErrors.push(error); };
  const reportDiagnostic = (diagnostic: SessionContentPolicyDiagnostic): void => { policyDiagnostics.push(diagnostic); };
  const reportPolicySummary = (): void => {
    if (policyDiagnostics.length > 0) {
      const codes: Record<string, number> = {};
      for (const diagnostic of policyDiagnostics) codes[diagnostic.code] = (codes[diagnostic.code] ?? 0) + 1;
      options.log?.('info', 'session content redaction applied', {
        path: '<PATH>',
        files: 1,
        entries: policyDiagnostics.length,
        codes,
      });
    }
    if (policyErrors.length === 0) return;
    options.log?.('warn', 'session content serialization failed', {
      path: '<PATH>',
      files: 1,
      entries: policyErrors.length,
      code: 'serialize-error',
      detail: summarizePolicyErrors(policyErrors),
    });
  };
  try {
    const result = await (options.scrubFile
      ?? ((target: string) => scrubKnowledgeSessionFile(target, {
        ...(options.now !== undefined ? { now: options.now } : {}),
        onPolicyError: reportPolicyError,
        onDiagnostic: reportDiagnostic,
      })))(path);
    reportPolicySummary();
    if (result.ok) {
      if (policyErrors.length > 0) {
        options.registerError?.({
          message: `会话内容序列化失败：${policyErrors.length} 条 entry（1 个文件）`,
          source: 'session-content-policy',
        });
      }
      return;
    }
    const error = result.error ?? 'unknown';
    options.log?.('warn', 'session content scrub failed before read', { path: '<PATH>', error });
    options.registerError?.({
      message: policyErrors.length > 0
        ? `会话内容清扫失败：${error}（另有 ${policyErrors.length} 条 entry 序列化失败）`
        : `会话内容清扫失败：${error}`,
      source: 'knowledge-scrub.open',
    });
  } catch (error) {
    reportPolicySummary();
    const message = error instanceof Error ? error.message : String(error);
    options.log?.('warn', 'session content scrub failed before read', { path: '<PATH>', error: message });
    options.registerError?.({
      message: policyErrors.length > 0
        ? `会话内容清扫失败：${message}（另有 ${policyErrors.length} 条 entry 序列化失败）`
        : `会话内容清扫失败：${message}`,
      source: 'knowledge-scrub.open',
    });
  }
}

async function listJsonl(dir: string, depth = 0): Promise<string[]> {
  if (depth > 4) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listJsonl(path, depth + 1));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(path);
  }
  return out;
}

export interface KnowledgeScrubberOptions {
  /** 会话目录（生产是 `<dataDir>/pi-agent/sessions`）。 */
  dirs: string[];
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  /** 清扫失败必须可见：写 error-store（30 天保留）+ 设置 → 诊断。 */
  registerError?: (rec: { message: string; source: string; component?: string; errorCode?: string }) => void;
  /** 测试注入点；生产用模块内的原子重写。 */
  scrubFile?: (path: string) => Promise<ScrubResult>;
  now?: () => number;
}

/**
 * 启动清扫 + 诊断。可重复执行（幂等）：崩溃残留、上一轮遗留都在同一条路径上被清掉。
 */
export class KnowledgeScrubber {
  private last: { at: number; result: SweepResult } | undefined;

  constructor(private readonly options: KnowledgeScrubberOptions) {}

  async sweep(): Promise<SweepResult> {
    const files = [...new Set((await Promise.all(this.options.dirs.map((dir) => listJsonl(dir)))).flat())];
    const result: SweepResult = { scanned: files.length, scrubbed: 0, failed: [] };
    const policyErrors: SessionContentPolicyError[] = [];
    const policyErrorFiles = new Set<string>();
    const policyDiagnostics: SessionContentPolicyDiagnostic[] = [];
    const policyDiagnosticFiles = new Set<string>();
    const scrubFile = this.options.scrubFile
      ?? ((path: string) => scrubKnowledgeSessionFile(path, {
        ...(this.options.now ? { now: this.options.now() } : {}),
        onPolicyError: (error) => {
          policyErrors.push(error);
          policyErrorFiles.add(path);
        },
        onDiagnostic: (diagnostic) => {
          policyDiagnostics.push(diagnostic);
          policyDiagnosticFiles.add(path);
        },
      }));
    for (const file of files) {
      const one = await scrubFile(file);
      if (!one.ok) {
        result.failed.push({ path: file, error: one.error ?? 'unknown' });
        this.options.log?.('warn', 'knowledge session scrub failed', { path: '<PATH>', error: one.error });
      } else if (one.changed) {
        result.scrubbed += 1;
      }
      // P1-4: yield between files so a large session tree never blocks the main loop.
      await yieldToMainLoop();
    }
    if (policyDiagnostics.length > 0) {
      const codes: Record<string, number> = {};
      for (const diagnostic of policyDiagnostics) codes[diagnostic.code] = (codes[diagnostic.code] ?? 0) + 1;
      this.options.log?.('info', 'session content redaction applied', {
        files: policyDiagnosticFiles.size,
        entries: policyDiagnostics.length,
        codes,
      });
    }
    const entries = policyErrors.length;
    const filesWithPolicyErrors = policyErrorFiles.size;
    if (entries > 0) {
      this.options.log?.('warn', 'session content serialization failed', {
        files: filesWithPolicyErrors,
        entries,
        failed: result.failed.length,
        detail: summarizePolicyErrors(policyErrors),
      });
    }
    if (entries > 0 || result.failed.length > 0) {
      const parts: string[] = [];
      if (entries > 0) {
        parts.push(`会话内容序列化失败：${entries} 条 entry（${filesWithPolicyErrors} 个文件）`);
      }
      if (result.failed.length > 0) {
        const first = result.failed[0]!;
        parts.push(`会话知识正文清扫失败：${result.failed.length} 个文件（首个 <PATH>: ${first.error}）`);
      }
      this.options.registerError?.({
        message: parts.join('；'),
        source: result.failed.length > 0 ? 'knowledge-scrub.sweep' : 'session-content-policy',
      });
    }
    this.last = { at: Date.now(), result };
    return result;
  }

  diagnostics(): { at?: number; scanned?: number; scrubbed?: number; failed: number } {
    return this.last
      ? { at: this.last.at, scanned: this.last.result.scanned, scrubbed: this.last.result.scrubbed, failed: this.last.result.failed.length }
      : { failed: 0 };
  }
}
