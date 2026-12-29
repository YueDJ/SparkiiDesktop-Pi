/**
 * 导入即解析（B1：让招标文件真正进得了模型）。
 *
 * 用户拖入/选择 PDF / DOCX / XLSX 时，除了把原字节写进 `input/`，还用主进程
 * 现成的解析通道（`sparkii:parseDocumentPreview`，与 agent 侧 `document.read`
 * 同一条管线：pdfjs / mammoth / xlsx，扫描件走 structure+OCR）抽出正文，
 * 落成 `input/<原名>.md` 并重建项目私有索引 —— 这样 `knowledge.search` 与
 * 资料检索才能命中招标文件里的条款，模型也不必只靠用户口述。
 *
 * 渲染层不放 pdfjs/mammoth：解析一律过 IPC。解析失败（扫描件无文字层、加密、
 * 解析服务未就绪）不静默：原件保留，并在导入结果里给一句人话提示。
 */
import type { SparkiiApi } from '../../src/types/sparkii-api.js';
import { sanitizeFileName } from '../safe-filename.js';
import { buildIndex, loadMaterialDocs } from './project-index.js';

/** 超过这个大小的二进制资料只落原件、不解析：解析会占住主线程/RPC，界面像卡死。 */
export const MAX_PARSE_BYTES = 20 * 1024 * 1024;
const MAX_PARSE_MB = Math.round(MAX_PARSE_BYTES / (1024 * 1024));

/** 页数超过这个值时在提示里点一句（正文仍全部入库，只是提醒检索可能偏慢）。 */
export const MAX_INDEXED_PAGES = 200;

export const PARSEABLE_EXTENSIONS = ['pdf', 'docx', 'xlsx'] as const;

const TEXT_EXTENSIONS = /\.(txt|md|csv|json)$/i;

export type MaterialImportApi = Pick<
  SparkiiApi,
  'workspaceList' | 'workspaceWrite' | 'workspaceWriteBytes' | 'parseDocumentPreview'
> & Partial<Pick<SparkiiApi, 'workspaceRead'>>;

export interface MaterialImportFile {
  name: string;
  bytes: ArrayBuffer;
}

export interface MaterialImportOptions {
  sessionId: string;
  files: MaterialImportFile[];
  /** 工作区绝对路径：解析 IPC 需要绝对路径（它会做 workspace 归属校验）。 */
  workspacePath?: string | null;
}

export interface MaterialImportOutcome {
  /** 已落盘的文件名（同名自动加 _2 后缀）。 */
  saved: string[];
  /** 原始文件名 → 实际保存名（含 _2 重命名）。 */
  savedFiles: Array<{ name: string; saved: string }>;
  /** 索引可见的资料清单（原件名，不含派生的 .md）。 */
  materials: Array<{ name: string; text: string }>;
  /** 需要给用户看的人话提示（解析失败、扫描件、过大……），失败不静默。 */
  notices: string[];
  lastRel: string;
}

export function isParseableDocument(name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return (PARSEABLE_EXTENSIONS as readonly string[]).includes(ext);
}

export function isTextFileName(name: string): boolean {
  return TEXT_EXTENSIONS.test(name);
}

/** `input/招标文件.pdf` → `input/招标文件.pdf.md`（与原文件同名并列，不吞扩展名）。 */
export function derivedTextRel(rel: string): string {
  return `${rel}.md`;
}

/** 派生文本文件在清单里不重复展示（原件已经列过了）。 */
function isDerivedTextName(name: string): boolean {
  return /\.(pdf|docx|xlsx)\.md$/i.test(name);
}

/** ArrayBuffer → base64（分块，避免把大数组展开成一次调用）。 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function safeFileName(name: string): string {
  return sanitizeFileName(name) || 'imported';
}

async function uniqueName(api: MaterialImportApi, sessionId: string, dir: string, safe: string): Promise<string> {
  const before = await api.workspaceList?.({ sessionId, path: dir });
  const existing = new Set(before?.ok && Array.isArray(before.entries) ? before.entries : []);
  if (!existing.has(safe)) return safe;
  const dot = safe.lastIndexOf('.');
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  let name = safe;
  for (let n = 2; existing.has(name); n += 1) name = `${stem}_${n}${ext}`;
  return name;
}

function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.ceil(bytes / 1024)} KB`;
}

/**
 * 解析一个已落进 `input/` 的文件，成功时把正文写成 `input/<原名>.md`。
 * 返回要进索引的正文（失败为 undefined）和给用户的一句话提示。
 */
async function parseOne(
  api: MaterialImportApi,
  opts: {
    sessionId: string;
    rel: string;
    name: string;
    size: number;
    workspacePath?: string | null;
  },
): Promise<{ text?: string; notice?: string }> {
  const { sessionId, rel, name, size } = opts;
  if (!isParseableDocument(name)) return {};
  if (size > MAX_PARSE_BYTES) {
    return {
      notice: `${name} 有 ${humanSize(size)}，超过 ${MAX_PARSE_MB} MB 上限，已保留原件但未解析正文；请拆分或另存更小的文件后再导入。`,
    };
  }
  const root = (opts.workspacePath ?? '').replace(/[\\/]+$/, '');
  if (!root) {
    return { notice: `${name} 已保留原件，但找不到工作区路径，正文未解析。` };
  }
  const abs = `${root}/${rel}`;
  let result: Awaited<ReturnType<NonNullable<SparkiiApi['parseDocumentPreview']>>> | undefined;
  try {
    result = await api.parseDocumentPreview?.(abs, sessionId);
  } catch (e) {
    return {
      notice: `${name} 解析出错（${e instanceof Error ? e.message : String(e)}），已保留原件。`,
    };
  }
  if (!result) {
    return { notice: `${name} 已保留原件，但当前版本没有文档解析通道，正文未解析。` };
  }
  if ('ok' in result && result.ok) {
    const text = (result.text ?? '').trim();
    if (!text) {
      return {
        notice: `${name} 是扫描件，没有文字层，已保留原件；可在对话中用 document.read 读取原件（支持本地文字识别或页图识别），或先转成可复制文本再导入。`,
      };
    }
    const meta = result.meta as { pageCount?: unknown; warnings?: unknown } | undefined;
    const pageCount = typeof meta?.pageCount === 'number' ? meta.pageCount : 0;
    const metaWarnings = Array.isArray(meta?.warnings)
      ? meta.warnings
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
      : [];
    const headerLines = [`> 由本地解析生成（原件保留在同目录）。`];
    if (pageCount > 0) headerLines.push(`> 共 ${pageCount} 页。`);
    const written = await api.workspaceWrite({
      sessionId,
      path: derivedTextRel(rel),
      content: `${headerLines.join('\n')}\n\n${text}\n`,
    });
    if (!written.ok) {
      return {
        text,
        notice: `${name} 正文已解析，但写入 ${derivedTextRel(rel)} 失败（${written.code}），已保留原件。`,
      };
    }
    const notices = [...metaWarnings];
    if (pageCount > MAX_INDEXED_PAGES) {
      notices.push(`${name} 共 ${pageCount} 页，已全文解析入库；检索命中会偏多，问具体条款时最好带上页码或章节名。`);
    }
    return {
      text,
      ...(notices.length > 0 ? { notice: `${name}：${notices.join(' ')}` } : {}),
    };
  }
  const reason = 'error' in result ? String(result.error) : '未知原因';
  return {
    notice: `${name} 解析失败（${reason}），已保留原件；可在对话中用 document.read 重试或换用支持图片识别的模型，详见设置 → 诊断。`,
  };
}

/**
 * 把一批文件导入项目私有资料目录 `input/`：写原字节 → 解析 → 落 `.md` →
 * 重写 manifest → 重建索引。返回清单与提示，UI 只负责展示。
 */
export async function importMaterialFiles(
  api: MaterialImportApi,
  opts: MaterialImportOptions,
): Promise<MaterialImportOutcome> {
  const { sessionId, files } = opts;
  const saved: string[] = [];
  const savedFiles: Array<{ name: string; saved: string }> = [];
  const notices: string[] = [];
  const decoded: Record<string, string> = {};
  let lastRel = '';

  for (const file of files) {
    const safe = safeFileName(file.name);
    const name = await uniqueName(api, sessionId, 'input', safe);
    const rel = `input/${name}`;
    const written = await api.workspaceWriteBytes({
      sessionId,
      path: rel,
      bytesBase64: arrayBufferToBase64(file.bytes),
    });
    if (!written.ok) {
      notices.push(`导入失败：${name}（${written.code}）。`);
      continue;
    }
    saved.push(name);
    savedFiles.push({ name: file.name, saved: name });
    lastRel = rel;
    if (isTextFileName(name)) decoded[rel] = new TextDecoder('utf-8').decode(file.bytes);
    const parsed = await parseOne(api, {
      sessionId,
      rel,
      name,
      size: file.bytes.byteLength,
      workspacePath: opts.workspacePath ?? null,
    });
    if (parsed.notice) notices.push(parsed.notice);
  }

  if (saved.length === 0) return { saved, savedFiles, materials: [], notices, lastRel: '' };

  const after = await api.workspaceList?.({ sessionId, path: 'input' });
  const names = (after?.ok && Array.isArray(after.entries) ? after.entries : saved)
    .filter((n) => n !== 'manifest.md' && !n.startsWith('.'));
  await api.workspaceWrite({
    sessionId,
    path: 'input/manifest.md',
    content: ['# 项目私有资料清单', '', ...names.map((n) => `- ${n}`)].join('\n'),
  });

  const { files: entries } = await loadMaterialDocs(sessionId, api as SparkiiApi);
  // 重建要进索引的文档表：只有“文本类 + 解析出的 .md”才进正文；二进制原件
  // 不进（workspaceRead 按 utf8 读二进制只会是乱码），改留一句给 document.read 指路。
  const docs: Record<string, string> = {};
  const parsedTextRels = new Set<string>();
  for (const entry of entries) {
    if (isDerivedTextName(entry.name)) parsedTextRels.add(`input/${entry.name.slice(0, -3)}`);
  }
  for (const entry of entries) {
    const rel = `input/${entry.name}`;
    if (isTextFileName(entry.name)) {
      docs[rel] = decoded[rel] ?? entry.text;
      continue;
    }
    if (isDerivedTextName(entry.name)) {
      docs[rel] = entry.text;
      continue;
    }
    if (parsedTextRels.has(rel)) continue;
    docs[rel] = `[二进制资料 ${entry.name}，正文需要时可用 document.read 读取]`;
  }
  await buildIndex(sessionId, docs, api as SparkiiApi);

  const materials = entries
    .filter((entry) => !isDerivedTextName(entry.name))
    .map((entry) => ({ name: entry.name, text: decoded[`input/${entry.name}`] ?? entry.text }));
  return { saved, savedFiles, materials, notices, lastRel };
}
