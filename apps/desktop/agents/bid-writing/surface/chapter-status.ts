/**
 * 章节状态机 + 大纲编辑的纯逻辑（不碰 IPC、不碰 React）。
 *
 * 状态：未开始 `todo` → 草稿 `draft` → 待复核 `review` → 定稿 `final`。
 * 回退不做特殊路径：任何状态都能被显式写成任意更早的状态（UI 用下拉，不是单向开关）。
 *
 * 老数据兼容：`project.json` 里没有 `status` 字段就是「未开始」，**读的时候不改盘、不迁移**；
 * 早期三值 `todo/editing/done` 读成 `todo/draft/final`，写回时才落新的四值。
 *
 * 大纲编辑只改 `project.json.chapters` 的**数组内容**：id 是章节与要求清单、
 * 文件头、块锚点之间的唯一键，所以重命名绝不动 id / file；移动只改顺序；
 * 删除只删大纲条目，正文文件留在 `output/manuscript/` 里（见 `deleteChapter` 注释）。
 */

/** 未开始 / 草稿 / 待复核 / 定稿 —— 顺序即"推进方向"，索引越大越接近交付。 */
export type ChapterStatus = 'todo' | 'draft' | 'review' | 'final';

export const CHAPTER_STATUSES: readonly ChapterStatus[] = ['todo', 'draft', 'review', 'final'];

export const CHAPTER_STATUS_LABEL: Record<ChapterStatus, string> = {
  todo: '未开始',
  draft: '草稿',
  review: '待复核',
  final: '定稿',
};

/** 早期三值 → 四态。`editing` 是"正在写"，落成草稿；`done` 落成定稿。 */
const LEGACY_STATUS: Record<string, ChapterStatus> = {
  todo: 'todo',
  editing: 'draft',
  done: 'final',
};

/**
 * 宽容归一化：缺失、空串、拼错、早期三值都落到四态之一，绝不返回 undefined，
 * 因为调用方要拿它直接渲染徽标与统计。
 */
export function normalizeChapterStatus(value: unknown): ChapterStatus {
  if (typeof value !== 'string') return 'todo';
  const v = value.trim().toLowerCase();
  if ((CHAPTER_STATUSES as string[]).includes(v)) return v as ChapterStatus;
  return LEGACY_STATUS[v] ?? 'todo';
}

/** 大纲里的一章：只要这几个字段，与 project-store 的 `Chapter` 结构兼容。 */
export interface OutlineChapter {
  id: string;
  title: string;
  file?: string;
  blockId?: string;
  status?: unknown;
}

export function chapterStatusOf(chapter: { status?: unknown }): ChapterStatus {
  return normalizeChapterStatus(chapter?.status);
}

export interface ChapterProgress {
  /** 已定稿章节数（只有 `final` 计入，草稿/待复核都不算"写完了"）。 */
  done: number;
  total: number;
}

/** 真实进度：定稿数 / 总章数。界面上的 0/0 就是没接这个函数的结果。 */
export function chapterProgress(chapters: ReadonlyArray<{ status?: unknown }>): ChapterProgress {
  let done = 0;
  for (const chapter of chapters) if (chapterStatusOf(chapter) === 'final') done += 1;
  return { done, total: chapters.length };
}

/** 顶栏/项目卡上的说法：`已定稿 2 / 5`。 */
export function formatChapterProgress(progress: ChapterProgress): string {
  return `已定稿 ${progress.done} / ${progress.total}`;
}

/** 四态各几章（大纲标题旁的分布，也给测试与报告用）。 */
export function chapterStatusCounts(
  chapters: ReadonlyArray<{ status?: unknown }>,
): Record<ChapterStatus, number> {
  const counts: Record<ChapterStatus, number> = { todo: 0, draft: 0, review: 0, final: 0 };
  for (const chapter of chapters) counts[chapterStatusOf(chapter)] += 1;
  return counts;
}

/** 把指定章节写成某个状态（不改其它章节，不丢未知字段）。 */
export function setChapterStatus<T extends OutlineChapter>(
  chapters: T[],
  ids: Iterable<string>,
  status: ChapterStatus,
): T[] {
  const wanted = new Set(ids);
  if (wanted.size === 0) return chapters;
  let changed = false;
  const next = chapters.map((chapter) => {
    if (!wanted.has(chapter.id) || chapterStatusOf(chapter) === status) return chapter;
    changed = true;
    return { ...chapter, status };
  });
  // 没变就返回原数组（调用方据此跳过写盘，不制造无意义的 project.json 变更）。
  return changed ? next : chapters;
}

// ── 大纲结构编辑（纯函数） ───────────────────────────────────────────────────

interface ForestNode<T extends OutlineChapter> {
  chapter: T;
  parent: ForestNode<T> | null;
  children: Array<ForestNode<T>>;
}

/**
 * 建树：按 `id` 的点分段找父亲（"3.2" 的父亲是 "3"），数组顺序即同级顺序。
 * 与 `index.tsx` 里的 `buildChapterTree` 同一套规则，这里额外记 parent，供移动/删除用。
 */
function buildForest<T extends OutlineChapter>(chapters: T[]): Array<ForestNode<T>> {
  const roots: Array<ForestNode<T>> = [];
  const byId = new Map<string, ForestNode<T>>();
  for (const chapter of chapters) {
    const node: ForestNode<T> = { chapter, parent: null, children: [] };
    byId.set(chapter.id, node);
    const parts = chapter.id.split('.');
    const parent = parts.length > 1 ? byId.get(parts.slice(0, -1).join('.')) : undefined;
    if (parent) {
      node.parent = parent;
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

/** 深度优先摊平：父在子前，同级按树内顺序。 */
function flatten<T extends OutlineChapter>(roots: Array<ForestNode<T>>): T[] {
  const out: T[] = [];
  const walk = (nodes: Array<ForestNode<T>>): void => {
    for (const node of nodes) {
      out.push(node.chapter);
      walk(node.children);
    }
  };
  walk(roots);
  return out;
}

function findNode<T extends OutlineChapter>(
  roots: Array<ForestNode<T>>,
  id: string,
): ForestNode<T> | undefined {
  for (const node of roots) {
    if (node.chapter.id === id) return node;
    const hit = findNode(node.children, id);
    if (hit) return hit;
  }
  return undefined;
}

/** 同级章节 id 列表（按当前顺序）。 */
export function siblingIds(chapters: OutlineChapter[], id: string): string[] {
  const roots = buildForest(chapters as OutlineChapter[]);
  const node = findNode(roots, id);
  if (!node) return [];
  const list = node.parent ? node.parent.children : roots;
  return list.map((n) => n.chapter.id);
}

function usedOrdinals(chapters: OutlineChapter[], parentId: string | null): Set<number> {
  const prefix = parentId ? `${parentId}.` : '';
  const depth = parentId ? parentId.split('.').length + 1 : 1;
  const used = new Set<number>();
  for (const chapter of chapters) {
    if (chapter.id.split('.').length !== depth) continue;
    if (!chapter.id.startsWith(prefix)) continue;
    const rest = chapter.id.slice(prefix.length);
    if (!/^\d+$/.test(rest)) continue;
    used.add(Number(rest));
  }
  return used;
}

/**
 * 新章节 id：在同级里取"未占用的最小正序号"。
 * 不用 `max+1` 是为了删除后不留空洞（"1,2,4" + 新增 → "3"），也让测试可预期。
 */
export function allocateChapterId(chapters: OutlineChapter[], parentId?: string | null): string {
  const used = usedOrdinals(chapters, parentId ?? null);
  let ordinal = 1;
  while (used.has(ordinal)) ordinal += 1;
  return parentId ? `${parentId}.${ordinal}` : String(ordinal);
}

/** 标题 → 文件名片段：去掉路径分隔符与 Windows 非法字符，压掉空白。 */
function fileSlug(title: string): string {
  return title
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[\s\u3000]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 24);
}

/**
 * 新章节的正文文件（相对 `output/manuscript/`）。
 * 沿用现有命名：`01-投标函.md`、`03-01-总体架构.md` —— 每一级两位数字 + 标题。
 */
export function chapterFileName(id: string, title: string): string {
  const parts = id.split('.').filter(Boolean)
    .map((part) => (/^\d+$/.test(part) ? part.padStart(2, '0') : part));
  return `${parts.join('-')}-${fileSlug(title) || 'chapter'}.md`;
}

export const DEFAULT_CHAPTER_TITLE = '新章节';

export interface AddChapterResult<T extends OutlineChapter> {
  chapters: T[];
  chapter: T;
}

/**
 * 新增章节：默认追加到末尾（root 末尾 / 指定父章节的子树末尾），
 * 自带一个独立正文文件，避免"两章抢同一个文件"这种结构歧义。
 */
export function addChapter<T extends OutlineChapter>(
  chapters: T[],
  input: { title?: string; parentId?: string | null } = {},
): AddChapterResult<T> {
  const parentId = input.parentId ?? null;
  if (parentId && !chapters.some((c) => c.id === parentId)) {
    throw new Error(`父章节不存在：${parentId}`);
  }
  const title = (input.title ?? '').trim() || DEFAULT_CHAPTER_TITLE;
  const id = allocateChapterId(chapters, parentId);
  const chapter = { id, title, file: chapterFileName(id, title), status: 'todo' } as unknown as T;
  if (!parentId) return { chapters: [...chapters, chapter], chapter };
  // 有父亲：插到父亲子树的最后（树的摊平顺序与数组顺序一致）。
  const roots = buildForest(chapters);
  const parent = findNode(roots, parentId)!;
  const order = flatten(roots).map((c) => c.id);
  // 子树摊平后的最后一个 id（没有子章节时就是父章节自己）。
  const lastDescendant = flatten([parent]).map((c) => c.id).pop()!;
  const at = order.indexOf(lastDescendant);
  const next = [...chapters];
  next.splice(at + 1, 0, chapter);
  return { chapters: next, chapter };
}

/** 重命名：**只改标题**；id 与 file 原样保留（改路径会孤立正文）。 */
export function renameChapter<T extends OutlineChapter>(chapters: T[], id: string, title: string): T[] {
  const next = title.trim();
  if (!next) return chapters;
  return chapters.map((chapter) => (chapter.id === id ? { ...chapter, title: next } : chapter));
}

/**
 * 上下移动：在同级里与相邻兄弟换位，连同各自的子树整体移动。
 * 返回的数组会被规整成"父在子前、同级连续"的顺序（智能体写的 project.json 可能本来就没排序）。
 */
export function moveChapter<T extends OutlineChapter>(
  chapters: T[],
  id: string,
  direction: 'up' | 'down',
): T[] {
  const roots = buildForest(chapters);
  const node = findNode(roots, id);
  if (!node) return chapters;
  const siblings = node.parent ? node.parent.children : roots;
  const index = siblings.indexOf(node);
  const target = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= siblings.length) return chapters;
  const swapped = [...siblings];
  swapped[index] = siblings[target];
  swapped[target] = node;
  // 用换位后的顺序重建父节点的 children（root 时直接换根数组）。
  if (node.parent) node.parent.children.splice(0, node.parent.children.length, ...swapped);
  else roots.splice(0, roots.length, ...swapped);
  return flatten(roots);
}

export interface DeleteChapterResult<T extends OutlineChapter> {
  chapters: T[];
  /** 被删除的章节（含整棵子树），供界面告知"哪些正文文件留在盘上"。 */
  removed: T[];
}

/**
 * 删除章节及其整棵子树。
 *
 * 文件策略：**只从大纲里删条目，正文 markdown 不删**（不调任何删除 IPC）。
 * 理由：正文是用户/智能体的产出，误删不可恢复；留着只会多出一个没有章节头的文件，
 * 而 `output/versions/` 里的快照也依赖这些文件名。界面上会明确写这句话。
 */
export function deleteChapter<T extends OutlineChapter>(chapters: T[], id: string): DeleteChapterResult<T> {
  const roots = buildForest(chapters);
  const node = findNode(roots, id);
  if (!node) return { chapters, removed: [] };
  const removedIds = new Set(flatten([node]).map((c) => c.id));
  return {
    chapters: chapters.filter((c) => !removedIds.has(c.id)),
    removed: chapters.filter((c) => removedIds.has(c.id)),
  };
}

/** 要求清单里挂在被删章节（或其后代）上的条目数 —— 删除确认要把它念出来。 */
export function danglingRequirementCount(
  chapters: OutlineChapter[],
  requirementChapterIds: Iterable<string>,
  deletedIds: Iterable<string>,
): number {
  const gone = new Set(deletedIds);
  const alive = new Set(chapters.map((c) => c.id));
  let count = 0;
  for (const chapterId of requirementChapterIds) {
    if (!chapterId) continue;
    // 已经悬空的旧数据不算"这次删除造成的"。
    if (!alive.has(chapterId)) continue;
    if (gone.has(chapterId)) count += 1;
  }
  return count;
}
