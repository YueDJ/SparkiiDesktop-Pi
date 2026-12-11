/**
 * 会话 JSONL 的知识正文剥离（设计 v1.2 §4.2 / D10）。
 *
 * 判据是「稳态 0 正文 + 崩溃可兜」，允许第 2 档：写盘后立即重写剥掉正文、
 * 启动时清扫上一轮遗留。两条附加条件在这里落地：
 *  1. 崩溃残留可被同一段代码重复清扫（`sweep()` 可反复跑）；
 *  2. 清扫失败必须可见（返回失败清单；调用方写 error-store + 结构化日志）。
 *
 * 两条落盘路径都要处理：
 *  · 我们自己追加的 `knowledge_turn` custom entry 里的 `citations[].snippet`；
 *  · Pi 运行时把 `knowledge.search` 的 tool result 写进 jsonl 的正文。
 *
 * 不 import electron：只碰文件与 JSON，单测可跑。
 */

import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const KNOWLEDGE_TURN = 'knowledge_turn';
const KNOWLEDGE_TOOL = 'knowledge.search';
/**
 * 磁盘上的工具名不止一种写法：连接器注册的是 `knowledge.search`，而 Pi 运行时把
 * 工具名当 function name 下发（点号非法），回写会话时记的是 `knowledge_search`。
 * 真机 2026-12-11 的实测就是这么漏的：只认点号形式时，检索正文整段落进了会话 jsonl。
 */
const KNOWLEDGE_TOOL_NAMES = new Set([KNOWLEDGE_TOOL, KNOWLEDGE_TOOL.replace('.', '_')]);

function isKnowledgeSearchTool(name: unknown): boolean {
  return typeof name === 'string' && KNOWLEDGE_TOOL_NAMES.has(name.trim());
}

export interface ScrubFailure { path: string; error: string }
export interface ScrubResult { ok: boolean; changed: boolean; error?: string }
export interface SweepResult { scanned: number; scrubbed: number; failed: ScrubFailure[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 从工具结果的 JSON 里取命中数；取不到就视为不是知识检索结果。 */
function hitsOf(value: unknown, depth = 0): { hits: number; documents: unknown[] } | null {
  if (depth > 6 || !isRecord(value)) return null;
  const chunks = value.chunks;
  if (Array.isArray(chunks)) {
    return {
      hits: chunks.length,
      documents: Array.isArray(value.documents) ? value.documents : [],
    };
  }
  for (const key of ['data', 'result', 'content']) {
    const nested = hitsOf(value[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function metadataDocuments(documents: unknown[]): Array<Record<string, unknown>> {
  return documents.flatMap((item) => {
    if (!isRecord(item)) return [];
    const documentId = typeof item.documentId === 'string' ? item.documentId : '';
    const documentName = typeof item.documentName === 'string' ? item.documentName : '';
    const datasetId = typeof item.datasetId === 'string' ? item.datasetId : '';
    if (!documentId && !documentName) return [];
    return [{
      documentId,
      documentName,
      datasetId,
      ...(item.backend === 'sparkiirag' || item.backend === 'sparkiionto' ? { backend: item.backend } : {}),
    }];
  });
}

function stripCitation(citation: unknown): { value: unknown; changed: boolean } {
  if (!isRecord(citation) || !Object.prototype.hasOwnProperty.call(citation, 'snippet')) {
    return { value: citation, changed: false };
  }
  const { snippet: _snippet, ...rest } = citation;
  return { value: rest, changed: true };
}

function scrubToolResult(message: Record<string, unknown>): boolean {
  if (!isKnowledgeSearchTool(message.toolName)) return false;
  if (!Array.isArray(message.content)) return false;
  let changed = false;
  const content = message.content.map((part) => {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
    let parsed: unknown;
    try { parsed = JSON.parse(part.text); } catch { return part; }
    const found = hitsOf(parsed);
    if (!found) return part;
    changed = true;
    return {
      type: 'text',
      // 落盘只留命中数 + 文档元数据；正文需在线重取。
      text: JSON.stringify({
        redacted: true,
        hits: found.hits,
        documents: metadataDocuments(found.documents),
        note: '正文需在线重取',
      }),
    };
  });
  if (!changed) return false;
  message.content = content;
  return true;
}

/** 就地剥一条 entry；返回是否有改动。 */
export function scrubKnowledgeEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (entry.type === 'custom' && entry.customType === KNOWLEDGE_TURN && isRecord(entry.data)) {
    const citations = entry.data.citations;
    if (!Array.isArray(citations)) return false;
    let changed = false;
    const next = citations.map((citation) => {
      const result = stripCitation(citation);
      if (result.changed) changed = true;
      return result.value;
    });
    if (!changed) return false;
    entry.data.citations = next;
    return true;
  }
  if (entry.type === 'message' && isRecord(entry.message)) {
    return scrubToolResult(entry.message);
  }
  return false;
}

/** 逐行处理一个 JSONL 文本；不可解析的行原样保留（崩溃残留不能把整份会话弄丢）。 */
export function scrubKnowledgeSessionText(raw: string): { text: string; changed: boolean } {
  let changed = false;
  const lines = raw.split('\n');
  const next = lines.map((line) => {
    if (!line.trim()) return line;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { return line; }
    if (!scrubKnowledgeEntry(entry)) return line;
    changed = true;
    return JSON.stringify(entry);
  });
  return { text: next.join('\n'), changed };
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.scrub.tmp`;
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** 剥一个会话文件。文件不存在视为无需处理（ok:true）。 */
export async function scrubKnowledgeSessionFile(path: string): Promise<ScrubResult> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { ok: false, changed: false, error: 'not a regular file' };
    const raw = await readFile(path, 'utf8');
    const { text, changed } = scrubKnowledgeSessionText(raw);
    if (!changed) return { ok: true, changed: false };
    await writeAtomic(path, text);
    return { ok: true, changed: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, changed: false };
    return { ok: false, changed: false, error: error instanceof Error ? error.message : String(error) };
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
