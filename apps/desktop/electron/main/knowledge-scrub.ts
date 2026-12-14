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

export { scrubKnowledgeEntry, scrubKnowledgeSessionText };

export interface ScrubFailure { path: string; error: string }
export interface ScrubResult { ok: boolean; changed: boolean; error?: string }
export interface SweepResult { scanned: number; scrubbed: number; failed: ScrubFailure[] }

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);
const DEFAULT_RETRY_DELAYS = [25, 50, 100, 200];

export interface ScrubFileOptions {
  /** 测试注入点：默认 `fs.rename`。 */
  renameFile?: (from: string, to: string) => Promise<void>;
  /** 测试注入点：rename 失败后的等待（毫秒列表），默认 25/50/100/200ms。 */
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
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

/**
 * 就地重写：不替换 inode，不要求目标文件可被 rename 覆盖；先写内容再截断，
 * 任何一步失败都返回错误，绝不假装成功把正文留在盘上。
 */
async function writeInPlace(path: string, content: string): Promise<void> {
  const handle = await open(path, 'r+');
  try {
    await handle.write(content, 0, 'utf8');
    await handle.truncate(Buffer.byteLength(content, 'utf8'));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function writeAtomic(path: string, content: string, options: ScrubFileOptions): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.scrub.tmp`;
  const renameFile = options.renameFile ?? rename;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        await renameFile(temp, path);
        return;
      } catch (error) {
        lastError = error;
        if (!TRANSIENT_RENAME_CODES.has(errorCode(error))) break;
        if (attempt < delays.length) await sleep(delays[attempt]);
      }
    }
    // rename 仍失败（Windows 文件被占用）：退回就地重写，避免正文留盘。
    try {
      await writeInPlace(path, content);
      return;
    } catch (fallbackError) {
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
export function scrubKnowledgeSessionFile(path: string, options: ScrubFileOptions = {}): Promise<ScrubResult> {
  return withPathLock(path, async () => {
    try {
      const info = await stat(path);
      if (!info.isFile()) return { ok: false, changed: false, error: 'not a regular file' };
      const raw = await readFile(path, 'utf8');
      const { text, changed } = scrubKnowledgeSessionText(raw);
      if (!changed) return { ok: true, changed: false };
      await writeAtomic(path, text, options);
      return { ok: true, changed: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, changed: false };
      return { ok: false, changed: false, error: errorMessage(error) };
    }
  });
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
  registerError?: (rec: { message: string; source: string }) => void;
  /** 测试注入点；生产用模块内的原子重写。 */
  scrubFile?: (path: string) => Promise<ScrubResult>;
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
    for (const file of files) {
      const one = await (this.options.scrubFile ?? scrubKnowledgeSessionFile)(file);
      if (!one.ok) {
        result.failed.push({ path: file, error: one.error ?? 'unknown' });
        this.options.log?.('warn', 'knowledge session scrub failed', { path: file, error: one.error });
        this.options.registerError?.({
          message: `会话知识正文清扫失败：${one.error ?? 'unknown'}`,
          source: 'knowledge-scrub.sweep',
        });
      } else if (one.changed) {
        result.scrubbed += 1;
      }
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
