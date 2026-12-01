/**
 * 从时间线尾部认出"这一拍智能体写了哪些文件"（F3 / P1-10）。
 *
 * 真机问题：流式每停顿一次就把**整本**章节读两遍（一次算状态、一次渲染全文），
 * 再刷一遍项目列表 —— 一本 20 章标书一次停顿 = 40+ 次工作区读。
 * `session.entries` 里已经有 `write`/`edit` 工具的 `input.path`，那就是权威信号：
 * 只重读被写的那一章即可。
 *
 * 纯逻辑、不碰 React 也不碰 IO：单元测试直接喂 entries 断言"认出哪些文件"。
 */

/** 时间线里我们关心的最小形状（与 `context-lines.ts` 的 TimelineLike 同源）。 */
export interface TimelineLike {
  id?: string;
  kind: string;
  toolName?: string;
  input?: unknown;
  result?: unknown;
  isError?: boolean;
  customType?: string;
  data?: Record<string, unknown>;
}

export interface EntryWrites {
  /** 这一拍被写的文件（工作区相对路径、已归一化成 `/` 分隔、无前导 `./`）。 */
  paths: Set<string>;
  /** 其中落在 `output/manuscript/` 下的章节文件名（与 `chapter.file` 同一写法）。 */
  chapterFiles: Set<string>;
  /** `project.json` 被写过：大纲/状态可能变了，值得重读一次项目文件。 */
  projectJson: boolean;
  /** 有写操作但认不出路径（工具参数形状未知）：调用方可以选择退回整本重读。 */
  unattributed: boolean;
}

const MANUSCRIPT_PREFIX = 'output/manuscript/';

/**
 * 写类工具的正向名单。宁可多认（多读一章 = 一次多余的 IPC），
 * 不可漏认（漏认 = 章节状态机停在"未开始"，用户看到假状态）。
 */
const WRITE_TOOL = /(write|edit|patch|replace|apply|create|save)/;

/** 工具参数里可能放路径的键（Pi 内置 write 用 `path`，其它实现用下划线/驼峰）。 */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename', 'target'];

export function emptyEntryWrites(): EntryWrites {
  return { paths: new Set(), chapterFiles: new Set(), projectJson: false, unattributed: false };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 归一化：统一分隔符、去掉 `./` 与工作区绝对前缀，只留工作区内的相对路径。 */
export function normalizeWorkspacePath(raw: string): string {
  let path = String(raw).trim().replace(/\\/g, '/');
  // 绝对路径（C:/a/b/output/manuscript/x.md / /home/a/...）：截到工作区相对部分。
  const at = path.indexOf(MANUSCRIPT_PREFIX);
  if (at > 0) return path.slice(at);
  if (at === 0) return path;
  path = path.replace(/^\.\//, '');
  const projectAt = path.indexOf('project.json');
  if (projectAt > 0) return path.slice(projectAt);
  return path;
}

function pathOf(input: unknown): string {
  const record = asRecord(input);
  if (!record) return '';
  for (const key of PATH_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return normalizeWorkspacePath(value);
  }
  // `apply_patch` 之类把参数塞在 `input.patch` 的文本里：只认 `*** Update File:` 行。
  const patch = record.patch ?? record.diff ?? record.content;
  if (typeof patch === 'string') {
    const hit = /^\s*\*\*\*\s*(?:Update|Add|Delete) File:\s*(.+)$/m.exec(patch);
    if (hit) return normalizeWorkspacePath(hit[1]);
  }
  return '';
}

function addPath(out: EntryWrites, path: string): void {
  if (!path) return;
  out.paths.add(path);
  if (path.startsWith(MANUSCRIPT_PREFIX)) {
    out.chapterFiles.add(path.slice(MANUSCRIPT_PREFIX.length));
  }
  if (path === 'project.json' || path.endsWith('/project.json')) out.projectJson = true;
}

/** 一条时间线条目落到"它写了什么"。非写操作返回 false。 */
function collectFromEntry(out: EntryWrites, entry: TimelineLike): boolean {
  if (entry.isError === true) return false; // 写失败 = 磁盘没变，不用重读。
  if (entry.kind === 'tool') {
    const tool = String(entry.toolName ?? '').toLowerCase();
    if (!tool || !WRITE_TOOL.test(tool)) return false;
    const path = pathOf(entry.input);
    if (!path) {
      out.unattributed = true;
      return true;
    }
    addPath(out, path);
    return true;
  }
  if (entry.kind === 'custom') {
    const type = String(entry.customType ?? '').toLowerCase();
    if (!type || !WRITE_TOOL.test(type)) return false;
    const data = entry.data ?? {};
    const path = pathOf(data);
    if (!path) {
      out.unattributed = true;
      return true;
    }
    addPath(out, path);
    return true;
  }
  return false;
}

/** 一整批条目里出现的写操作。 */
export function collectEntryWrites(entries: readonly TimelineLike[]): EntryWrites {
  const out = emptyEntryWrites();
  for (const entry of entries) collectFromEntry(out, entry);
  return out;
}

/** 扫描游标：`entries` 前 `length` 条已经处理过，最后一条的 id 用来校验"还是同一份数组"。 */
export interface ScanCursor {
  length: number;
  lastId: string | null;
}

export function scanCursorOf(entries: readonly TimelineLike[]): ScanCursor {
  return { length: entries.length, lastId: entries[entries.length - 1]?.id ?? null };
}

/**
 * 取出上一次扫描之后新增的条目。
 *
 * `session.entries` 在压缩/重开快照时会被整份替换（数组变短或末条 id 变了）：
 * 那种情况下退回"整份扫描"——多读一次的代价，好过永久漏掉一批写入。
 */
export function newEntriesSince(
  entries: readonly TimelineLike[],
  cursor: ScanCursor | null,
): { entries: readonly TimelineLike[]; reset: boolean } {
  if (!cursor) return { entries, reset: true };
  const sameArray = entries.length >= cursor.length
    && (cursor.length === 0 || (entries[cursor.length - 1]?.id ?? null) === cursor.lastId);
  if (!sameArray) return { entries, reset: true };
  return { entries: entries.slice(cursor.length), reset: false };
}
