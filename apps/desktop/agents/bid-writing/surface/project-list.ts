/**
 * 标书项目工作列表的纯逻辑（设计说明 §4）—— 不碰 IPC、不碰 React。
 *
 * 每个项目折成一个 `ProjectListItemVM`：列表行与卡片共用同一份字段，避免两套口径。
 * 唯一真相源是 `project.json` 的章节明细；`progress` 只用来做**诊断**，
 * 列表页绝不静默改写权威文件（写盘仍只走 `writeProject`）。
 */
import {
  chapterProgress,
  chapterStatusCounts,
  chapterStatusOf,
  type ChapterStatus,
} from './chapter-status.js';
import {
  coverageFromSummary,
  EMPTY_COVERAGE,
  type RequirementCoverage,
  type RequirementSummary,
} from './requirement-coverage.js';
import type { ProjectFile } from './project-store.js';

const DAY = 86_400_000;

// ── 四态派生 ─────────────────────────────────────────────────────────────────

/** 四态 + 一个诊断态：`unreadable` 表示 project.json 读不出来（S3 / P1-18）。 */
export type ProjectDisplayState = 'setup' | 'drafting' | 'review' | 'exported' | 'unreadable';

export const PROJECT_STATE_LABEL: Record<ProjectDisplayState, string> = {
  setup: '准备中',
  drafting: '编制中',
  review: '待复核',
  exported: '已导出',
  unreadable: '无法读取',
};

/**
 * 四态派生（owner 已定）：
 *   setup → 准备中；exported → 已导出（非终态）；
 *   drafting 且任一章节 `review` → 待复核；其余 drafting → 编制中。
 * 不发明第五种主状态：导出后再改仍显示「已导出」，行内动作变成「继续编辑 / 再次导出」。
 */
export function deriveProjectState(
  project: Pick<ProjectFile, 'status' | 'chapters'>,
): ProjectDisplayState {
  if (project.status === 'setup') return 'setup';
  if (project.status === 'exported') return 'exported';
  const chapters = project.chapters ?? [];
  return chapters.some((chapter) => chapterStatusOf(chapter) === 'review') ? 'review' : 'drafting';
}

// ── 章节进度（四段） ─────────────────────────────────────────────────────────

export interface ChapterSegment {
  status: ChapterStatus;
  label: string;
  count: number;
}

export interface ProjectListChapters {
  done: number;
  total: number;
  breakdown: Record<ChapterStatus, number>;
  /** 固定顺序：定稿 → 待复核 → 写作中 → 待写。 */
  segments: ChapterSegment[];
  /** done / total；total 为 0 时 null（0/0 不画 0%）。 */
  ratio: number | null;
  outlineEmpty: boolean;
}

/** 四段顺序与说法：界面用它排色段，测试用它钉口径。 */
export const CHAPTER_SEGMENT_ORDER: Array<{ status: ChapterStatus; label: string }> = [
  { status: 'final', label: '定稿' },
  { status: 'review', label: '待复核' },
  { status: 'draft', label: '写作中' },
  { status: 'todo', label: '待写' },
];

function buildChapters(chapters: ProjectFile['chapters']): ProjectListChapters {
  const breakdown = chapterStatusCounts(chapters ?? []);
  const progress = chapterProgress(chapters ?? []);
  return {
    done: progress.done,
    total: progress.total,
    breakdown,
    segments: CHAPTER_SEGMENT_ORDER.map(({ status, label }) => ({
      status,
      label,
      count: breakdown[status],
    })),
    ratio: progress.total > 0 ? progress.done / progress.total : null,
    outlineEmpty: progress.total === 0,
  };
}

/** `已定稿 2 / 5`；0/0 时给「大纲尚未生成」而不是 0%。 */
export function formatChapters(chapters: ProjectListChapters): string {
  if (chapters.total === 0) return '大纲尚未生成，先确认资料与补充需求';
  return `已定稿 ${chapters.done} / ${chapters.total}`;
}

// ── 截标日期 ─────────────────────────────────────────────────────────────────

export type DeadlineTone = 'none' | 'later' | 'soon' | 'overdue';

export interface ProjectDeadline {
  /** 原始字符串（未填时 null）。 */
  date: string | null;
  /** 剩余自然日：>0 未到期，0 今天，<0 已过期；无日期 null。 */
  daysLeft: number | null;
  tone: DeadlineTone;
  label: string;
}

/** 解析 `YYYY-MM-DD` / `YYYY/MM/DD` / ISO；容忍空值。返回**当地那天 00:00**的时间戳。 */
export function parseDeadline(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (!m) {
    const ts = Date.parse(value);
    if (Number.isNaN(ts)) return null;
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ts = new Date(year, month - 1, day).getTime();
  return Number.isNaN(ts) ? null : ts;
}

export function buildDeadline(
  value: string | null | undefined,
  now: number = Date.now(),
): ProjectDeadline {
  const ts = parseDeadline(value);
  if (ts === null) {
    return { date: value ?? null, daysLeft: null, tone: 'none', label: '未填截标日期' };
  }
  // 按**自然日**算剩余天数（今天下午 vs 后天截止 ≠ 剩 2.4 天）：用户读的是日历。
  const today = new Date(now);
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const daysLeft = Math.round((ts - todayStart) / DAY);
  const tone: DeadlineTone = daysLeft < 0 ? 'overdue' : daysLeft <= 7 ? 'soon' : 'later';
  const label = daysLeft < 0
    ? `已过期 ${-daysLeft} 天`
    : daysLeft === 0
      ? '今天截标'
      : `剩 ${daysLeft} 天`;
  return { date: value ?? null, daysLeft, tone, label };
}

// ── 行视图模型 ───────────────────────────────────────────────────────────────

export interface ProjectListItemVM {
  id: string;
  name: string;
  client: string | null;
  projectCode: string | null;
  workspacePath: string;
  state: ProjectDisplayState;
  stateLabel: string;
  updatedAt: number;
  updatedLabel: string;
  deadline: ProjectDeadline;
  chapters: ProjectListChapters;
  coverage: RequirementCoverage;
  /** `未核对` / `已覆盖 4 / 10 · 待补 6`。 */
  coverageLabel: string;
  /** 章节明细与 `progress` 不一致时的诊断（只展示，不改文件）。 */
  progressMismatch: { stored: { done: number; total: number }; derived: { done: number; total: number } } | null;
  exported: boolean;
  /** 准备中或没有章节时不能导出（没有正文可编）。 */
  canExport: boolean;
  /** 「继续写作 / 进度」落点：待复核 → 草稿 → 未开始，全定稿则 null。 */
  nextChapterId: string | null;
  /** 搜索只匹配这三项（项目名 / 甲方 / 编号）。 */
  searchText: string;
  /**
   * project.json 读不出来（目录里有这个工作区、会话也在，但文件损坏/不可读）。
   * 这种行只展示「无法读取」+ 原因，不给打开 / 导出 / 进度动作，
   * 也**不**参与四态筛选与「仅看待补需求」。
   */
  unreadable: boolean;
  /** 读不出来的具体说法（正常行是 null）。 */
  unreadableReason: string | null;
}

/** 目录里存在、但 project.json 读不出来的项目（由 index.tsx 的 refreshProjects 收集）。 */
export interface UnreadableProjectRef {
  workspacePath: string;
  /** 会话标题；没有标题时用工作区目录名。 */
  name: string;
  updatedAt: number;
  /** 行内展示的原因（不猜数据类型，只陈述事实）。 */
  reason: string;
}

export function formatCoverageLabel(coverage: RequirementCoverage): string {
  if (coverage.state === 'none') return '未核对';
  const parts = [`已覆盖 ${coverage.covered} / ${coverage.total}`, `待补 ${coverage.pending}`];
  return parts.join(' · ');
}

/** 「继续写作 / 进度」的落点：待复核优先，其次草稿，其次未开始；定稿章不再打扰。 */
export function pickNextChapterId(project: Pick<ProjectFile, 'chapters'>): string | null {
  const chapters = project.chapters ?? [];
  const order: ChapterStatus[] = ['review', 'draft', 'todo'];
  for (const status of order) {
    const hit = chapters.find((chapter) => chapter.file && chapterStatusOf(chapter) === status);
    if (hit) return hit.id;
  }
  return null;
}

export function buildProjectListItem(
  project: ProjectFile,
  summary?: RequirementSummary | null,
  now: number = Date.now(),
): ProjectListItemVM {
  const state = deriveProjectState(project);
  const chapters = buildChapters(project.chapters);
  const derived = chapterProgress(project.chapters ?? []);
  const stored = project.progress ?? { done: 0, total: 0 };
  const mismatch = stored.done !== derived.done || stored.total !== derived.total
    ? { stored: { done: stored.done, total: stored.total }, derived }
    : null;
  const coverage = coverageFromSummary(summary, project.updatedAt);
  const client = typeof project.client === 'string' && project.client.trim() ? project.client.trim() : null;
  const projectCode = typeof project.projectCode === 'string' && project.projectCode.trim()
    ? project.projectCode.trim()
    : null;
  return {
    id: project.id,
    name: project.name,
    client,
    projectCode,
    workspacePath: project.workspacePath,
    state,
    stateLabel: PROJECT_STATE_LABEL[state],
    updatedAt: project.updatedAt,
    updatedLabel: formatRelativeTime(project.updatedAt, now),
    deadline: buildDeadline(project.deadline, now),
    chapters,
    coverage,
    coverageLabel: formatCoverageLabel(coverage),
    progressMismatch: mismatch,
    exported: state === 'exported',
    canExport: state !== 'setup' && chapters.total > 0,
    nextChapterId: pickNextChapterId(project),
    searchText: [project.name, client ?? '', projectCode ?? ''].join(' ').toLowerCase(),
    unreadable: false,
    unreadableReason: null,
  };
}

/**
 * 「无法读取」行：心里有数、但不装懂。
 *
 * 单个 project.json 读不出来时，这一行必须留在列表里（用户要能看见它、定位工作区），
 * 而不是像以前那样被静默过滤掉——项目“凭空消失”比报错更伤信任。
 * 章节 / 覆盖 / 截标一律不编：文件读不出来，这些数字都是未知。
 */
export function buildUnreadableProjectItem(
  ref: UnreadableProjectRef,
  now: number = Date.now(),
): ProjectListItemVM {
  return {
    id: ref.workspacePath,
    name: ref.name,
    client: null,
    projectCode: null,
    workspacePath: ref.workspacePath,
    state: 'unreadable',
    stateLabel: PROJECT_STATE_LABEL.unreadable,
    updatedAt: ref.updatedAt,
    updatedLabel: formatRelativeTime(ref.updatedAt, now),
    deadline: { date: null, daysLeft: null, tone: 'none', label: '无法读取' },
    chapters: buildChapters([]),
    coverage: EMPTY_COVERAGE,
    coverageLabel: '无法读取',
    progressMismatch: null,
    exported: false,
    canExport: false,
    nextChapterId: null,
    searchText: [ref.name, ref.workspacePath].join(' ').toLowerCase(),
    unreadable: true,
    unreadableReason: ref.reason,
  };
}

/** 相对时间：7 天内用「N 分钟/小时/天前」，更老用日期。 */
export function formatRelativeTime(ts: number, now: number = Date.now()): string {
  const diff = now - ts;
  if (!Number.isFinite(diff) || diff < 0) return '刚刚';
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} 天前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

// ── 页头统计 ─────────────────────────────────────────────────────────────────

export interface ProjectListStats {
  total: number;
  /** 编制中 = drafting + review（已经开始写作、尚未交付）。 */
  drafting: number;
  /** 7 天内截标（0..7 天）；已过期单独在行内标红，不混进这个数。 */
  dueSoon: number;
}

export function projectListStats(items: ReadonlyArray<ProjectListItemVM>): ProjectListStats {
  let drafting = 0;
  let dueSoon = 0;
  for (const item of items) {
    if (item.state === 'drafting' || item.state === 'review') drafting += 1;
    if (item.deadline.daysLeft !== null && item.deadline.daysLeft >= 0 && item.deadline.daysLeft <= 7) {
      dueSoon += 1;
    }
  }
  return { total: items.length, drafting, dueSoon };
}

// ── 筛选 / 排序 ──────────────────────────────────────────────────────────────

export type ProjectStateFilter = 'all' | ProjectDisplayState;

export const PROJECT_STATE_FILTERS: Array<{ value: ProjectStateFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'setup', label: '准备中' },
  { value: 'drafting', label: '编制中' },
  { value: 'review', label: '待复核' },
  { value: 'exported', label: '已导出' },
];

export interface ProjectListFilter {
  query: string;
  state: ProjectStateFilter;
  /** 仅看待补需求：有核对结果且 pending > 0。 */
  onlyPending: boolean;
}

export function filterProjectListItems(
  items: ReadonlyArray<ProjectListItemVM>,
  filter: ProjectListFilter,
): ProjectListItemVM[] {
  const query = filter.query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter.state !== 'all' && item.state !== filter.state) return false;
    if (query && !item.searchText.includes(query)) return false;
    // 没有核对结果的项目不能被"仅看待补需求"假装成有缺口。
    if (filter.onlyPending && (item.coverage.state === 'none' || item.coverage.pending <= 0)) return false;
    return true;
  });
}

export type ProjectSortKey = 'updated' | 'deadline' | 'progress' | 'pending';

export const PROJECT_SORTS: Array<{ value: ProjectSortKey; label: string }> = [
  { value: 'updated', label: '最近更新' },
  { value: 'deadline', label: '截标日期' },
  { value: 'progress', label: '章节进度' },
  { value: 'pending', label: '待补需求' },
];

function byUpdatedDesc(a: ProjectListItemVM, b: ProjectListItemVM): number {
  return b.updatedAt - a.updatedAt || a.name.localeCompare(b.name, 'zh-Hans-CN');
}

/** 排序都是稳定的：同值时回落到最近更新，列表不会在名字之间乱跳。 */
export function sortProjectListItems(
  items: ReadonlyArray<ProjectListItemVM>,
  sort: ProjectSortKey,
): ProjectListItemVM[] {
  const list = [...items];
  list.sort((a, b) => {
    if (sort === 'deadline') {
      const ad = a.deadline.daysLeft;
      const bd = b.deadline.daysLeft;
      if (ad === null && bd === null) return byUpdatedDesc(a, b);
      if (ad === null) return 1;
      if (bd === null) return -1;
      return ad - bd || byUpdatedDesc(a, b);
    }
    if (sort === 'progress') {
      const ar = a.chapters.ratio;
      const br = b.chapters.ratio;
      if (ar === null && br === null) return byUpdatedDesc(a, b);
      if (ar === null) return 1;
      if (br === null) return -1;
      return br - ar || byUpdatedDesc(a, b);
    }
    if (sort === 'pending') {
      const an = a.coverage.state === 'none' ? null : a.coverage.pending;
      const bn = b.coverage.state === 'none' ? null : b.coverage.pending;
      if (an === null && bn === null) return byUpdatedDesc(a, b);
      if (an === null) return 1;
      if (bn === null) return -1;
      return bn - an || byUpdatedDesc(a, b);
    }
    return byUpdatedDesc(a, b);
  });
  return list;
}

// ── 视图偏好（localStorage） ─────────────────────────────────────────────────

export type ProjectListView = 'list' | 'cards';

export interface ProjectListPrefs {
  view: ProjectListView;
  state: ProjectStateFilter;
  sort: ProjectSortKey;
}

export const LIST_PREFS_KEY = 'bw:project-list:prefs';

export const DEFAULT_LIST_PREFS: ProjectListPrefs = {
  view: 'list',
  state: 'all',
  sort: 'updated',
};

/** 宽容解析：坏值/老版本一律回到默认，不让存储把列表弄成空白。 */
export function readListPrefs(raw: string | null): ProjectListPrefs {
  if (!raw) return { ...DEFAULT_LIST_PREFS };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_LIST_PREFS };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_LIST_PREFS };
  const r = parsed as Record<string, unknown>;
  const view = r.view === 'cards' ? 'cards' : r.view === 'list' ? 'list' : DEFAULT_LIST_PREFS.view;
  const state = PROJECT_STATE_FILTERS.some((f) => f.value === r.state)
    ? (r.state as ProjectStateFilter)
    : DEFAULT_LIST_PREFS.state;
  const sort = PROJECT_SORTS.some((s) => s.value === r.sort)
    ? (r.sort as ProjectSortKey)
    : DEFAULT_LIST_PREFS.sort;
  return { view, state, sort };
}

export function serializeListPrefs(prefs: ProjectListPrefs): string {
  return JSON.stringify({ view: prefs.view, state: prefs.state, sort: prefs.sort });
}

/** 四段条的 aria 文案：屏幕阅读器听到的是计数，不是颜色。 */
export function describeChapters(chapters: ProjectListChapters): string {
  if (chapters.outlineEmpty) return '大纲尚未生成';
  return CHAPTER_SEGMENT_ORDER
    .map(({ status, label }) => `${label} ${chapters.breakdown[status]}`)
    .join('，');
}
