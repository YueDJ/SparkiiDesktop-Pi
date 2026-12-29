/**
 * Bid-writing three-column surface (custom surface, thin contract).
 *
 * Platform shell passes the unified AgentSurfaceProps; all project/workspace
 * logic lives here in the agent package. Conversation rendering reuses the
 * Live Session Pipeline via the `session` prop — we never build our own pipe.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentSurfaceProps, CustomSessionEntry, SessionEntry } from '../../../src/surface/contract.js';
import BidChatSurface from './bid-chat.js';
import type { AssistantChatEntry } from './standard-chat-bid.js';
import { ChatMessage, IconButton, Markdown, Menu, MenuItem, PlusIcon } from '@sparkii/ui';
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';
import {
  ensureSkeleton,
  newProject,
  PROJECT_FILE,
  readChapter,
  readProject,
  writeChapter as writeChapterRaw,
  writeProject as writeProjectRaw,
  type Chapter,
  type ProjectFile,
} from './project-store.js';
import { SetupSourceLine } from './setup-source-line.js';
import { buildExportChapters, describeBlockedFindings, describeExportBlock } from './export-sections.js';
import { threeWayMerge } from './block-merge.js';
import { checkPatchOwnership, patchRejectionMessage, patchTailOf } from './block-ownership.js';
import { loadIndex as loadVersionIndex, restoreFile, restoreVersion, snapshot, type VersionMeta } from './version-store.js';
import { describeSaveOutcome, SNAPSHOT_RETRY_HINT, type SnapshotAttempt } from './save-outcome.js';
import { createSessionLoadGuard, runExclusiveSessionLoad } from './session-load.js';
import { describeFailure, runWithLoading, withDetail } from '../../../shared/run-with-loading.js';
import { handoffImportNotice } from './tender-handoff.js';
import type {
  ProjectClaimBatchResult,
  ProjectClaimConflictInfo,
  ProjectClaimPrecheckResult,
} from '../../../electron/preload/api-types.js';
import { buildStartWritingPrompt, collectWorkspaceListing } from '../../../shared/bid-project/start-prompt.js';
import { buildIndex, loadIndex as loadMaterialIndex, loadMaterialDocs, retrieve } from './project-index.js';
import { arrayBufferToBase64, importMaterialFiles, isTextFileName } from './material-import.js';
import { extractSourceChips, sourceChip, type ContextBlock } from './context-lines.js';
import { useArtifactVersions } from './use-artifact-versions.js';
import { failedFigures, usePipelineState } from './use-pipeline-state.js';
import { removeFigureRef } from './figure-refs.js';
import { isArtifactChangePath } from '../../../shared/artifacts/paths.js';
import { toolDenyLabel } from './denial-label.js';
import { normalizeSpec, toDrawioXml } from '../../../shared/figures/figure-converter.js';
import { figureSourceWarnings } from './figure-source-warnings.js';
import { NoticeStack, NoticeToast, PayloadDialog, StatusSlot } from '../../../shared/feedback/index.js';
import { unresolvedFigureBlocks } from '../../../shared/manuscript/resolve.js';
import { blockingFindings, type ManuscriptFinding } from './manuscript-health.js';
import { ManuscriptFindingsList, describeFindings } from './manuscript-findings.js';
import { writeManuscriptHealthSummary } from './manuscript-health-summary.js';
import { isPendingMaterialWarning } from '../../../shared/figures/pending-figures.js';
import { documentErrorMessage } from '../../../shared/contract-review/document-errors.js';
import {
  pendingMaterialsPayload,
  pendingMaterialsSummary,
  type PendingMaterialItem,
} from '../../../shared/manuscript/export-readiness.js';
import { isPendingFigureFile, isPendingRef } from '../../../shared/figures/figure-placeholder.js';
import WysiwygEditor, { type ReadonlyChapter, type WysiwygScrollTarget } from './wysiwyg.js';
import VersionPanel from './version-panel.js';
import RequirementsPanel from './requirements-panel.js';
import ExportFormatNote from './export-format-note.js';
import type { CompileFormatSummary } from '../../../shared/docx-format-summary.js';
import BidProjectListView from './project-list-view.js';
import type { UnreadableProjectRef } from './project-list.js';
import {
  buildProjectListCacheEntry,
  clearProjectListCacheForAccount,
  forgetCachedProject,
  mapBounded,
  planProjectListPaint,
  PROJECT_LIST_READ_CONCURRENCY,
  putProjectListEntry,
  readProjectListCache,
  readListPhaseMarks,
  recordListPhase,
  rememberProjectListRow,
  rememberProjectListSummary,
  resetListPhaseMarks,
  seedProjectListPaint,
  writeProjectListCache,
  type ProjectListCache,
  type ProjectListCacheEntry,
  type ProjectListPaint,
  type ProjectListPaintTarget,
} from './project-list-cache.js';
import {
  canExportProject,
  isOpaqueProjectScope,
  partitionProjects,
  projectOwnership,
  sanitizeProjectForRenderer,
  type ProjectAccountView,
  type ProjectOwnershipKind,
} from '../../../shared/bid-project/project-ownership.js';
import { readRequirementSummarySnapshot, syncRequirementSummary } from './requirement-summary.js';
import type { RequirementSummarySnapshot } from './requirement-summary.js';
import type { RequirementSummary } from './requirement-coverage.js';
import {
  countRequirements,
  readRequirements,
  type RequirementsRead,
} from './requirements-store.js';
import {
  CHAPTER_STATUSES,
  CHAPTER_STATUS_LABEL,
  chapterProgress,
  chapterStatusOf,
  deleteChapter,
  addChapter,
  formatChapterProgress,
  moveChapter,
  renameChapter,
  setChapterStatus,
  danglingRequirementCount,
  type ChapterStatus,
} from './chapter-status.js';
import {
  chapterLevel,
  isBlockAnchorLine,
  matchHeadingLine,
} from '../../../shared/manuscript/parse.js';
import { planColumns, STACKED_BELOW } from './column-plan.js';
// 会话显示名只有一处规则（title → 首条用户消息 20 字 → 「新会话 · 相对时间」）；
// surface 直接复用平台的，不在这里另写一套（否则两处标题迟早漂移）。
// 引的是独立模块而不是 App.js：否则 surfaces 会把壳层拖回自己的依赖图，
// 形成 App → surface-registry → surface → App 的环。
import { sessionDisplayName } from '../../../src/session-display-name.js';
import { isSessionContentEvent } from '../../../src/surface/session-events.js';
import '../../../shared/feedback/feedback.css';
import './styles.css';

const AGENT_ID = 'bid-writing';

function api(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

/**
 * 图引用 → 工作区相对路径（与主进程 `compileDocx` 的解析一致）。
 * 导出前按这些路径取版本，作为期望版本随请求带上（I8）。
 */
function imageWorkspacePath(ref: string): string {
  const clean = String(ref).replace(/^\.\//, '').replace(/\\/g, '/');
  return clean.startsWith('figures/') ? `output/${clean}` : `output/manuscript/${clean}`;
}

/**
 * 正文体检里的「图有没有可交付字节」：只认管线状态（快照里的 `reference`）。
 * 没有快照的名字答「有」——不知道不能当成缺图（那会把老项目永远拦在导出外）。
 */
function pipelineFigureHasBytes(
  tasks: ReadonlyMap<string, { reference?: string }>,
): (name: string) => boolean {
  return (name: string) => {
    const task = tasks.get(name);
    return task ? task.reference === 'resolved' : true;
  };
}

interface SessionMeta {
  id: string;
  title?: string;
  /** 首条用户消息：平台在会话还没有名字时用它当标题。 */
  firstMessage?: string;
  workspacePath?: string;
  updatedAt?: number;
  empty?: boolean;
}

/**
 * 「对话记录」一行的显示名。
 *
 * 格式一律交给平台的 `sessionDisplayName`（20 字截断、「新会话 · 相对时间」、
 * 过滤 `(no messages)` 占位全由它负责）；这里只决定“拿哪个字段当标题”：
 *
 * - title 与项目名不同：智能体或用户真的给这一条取过名字，照用；
 * - 首条用户消息：同项目多条对话就靠它才分得开（截断也交给平台）；
 * - 还没聊过：平台的「新会话 · 相对时间」。
 *
 * 项目名**不再**当对话行的标题：主进程会把 project.json.name 补到空会话的 title 上，
 * 一个项目开很多条对话时，列表里会刷出一排一模一样的项目名，用户分不出哪条是哪条。
 * 项目名只属于侧栏那个项目行。
 *
 * 任何情况下都不显示内部 id / UUID 片段。
 */
function conversationLabel(meta: SessionMeta, projectName?: string): string {
  const title = (meta.title ?? '').trim();
  const project = (projectName ?? '').trim();
  // title 只抄了项目名（主进程的兜底）→ 它说的不是“哪一条会话”，让位给首条消息。
  const named = title && title !== project ? title : undefined;
  return sessionDisplayName({
    title: named,
    firstMessage: meta.firstMessage,
    updatedAt: meta.updatedAt,
    empty: meta.empty,
  });
}

/** UI status line tone — keeps failures visually distinct from routine hints. */
type StatusTone = 'info' | 'ok' | 'error';

/**
 * 会话加载失败时的文案：说发生了什么 + 下一步做什么，不写「未知错误」。
 * 读的是工作区里的 project.json 与当前章节正文，两者任一读不到都落到这里。
 */
const SESSION_LOAD_FAILED = '项目读取失败：没能读到这个项目的 project.json 或当前章节正文，可以重试一次';
/** 体检摘要写失败不阻断已经成功的导出，但必须让用户看得见（不静默吞掉）。 */
const HEALTH_SUMMARY_WRITE_FAILED = '体检摘要写入失败（不影响导出）';
/**
 * 新增章节写不进去时：先说结果（大纲没变），再给下一步（同一个按钮重试）。
 * 这个按钮没有 loading 态，静默失败就完全等于「点了没反应」。
 */
const ADD_CHAPTER_FAILED = '新增章节失败，大纲未改动；可以再点一次「＋ 新增章节」重试';

/**
 * Unsaved chapter drafts are parked in localStorage instead of being held only
 * in component state: switching conversation, leaving the project list or
 * remounting the surface must not throw away what the user typed. A draft is
 * only restored when its `baseText` still matches the chapter file on disk —
 * if the agent rewrote the chapter, the disk copy wins and the draft is dropped.
 */
interface ChapterDraft {
  chapterId: string;
  text: string;
  baseText: string;
  savedAt: number;
}

const DRAFT_PREFIX = 'bw:draft:';

/**
 * 「新会话 · 相对时间」这类显示名（平台的 `sessionDisplayName` 兜底）已经把时间
 * 写在名字里了：列表右侧的时间列再显示一次，就是同一句话两遍。
 */
const SESSION_NAME_CARRIES_TIME = /^新会话\s*·/;

function draftStorageKey(projectId: string, chapterId: string): string {
  return `${DRAFT_PREFIX}${projectId}:${chapterId}`;
}

/** 打点用的时钟（jsdom / node 都有 performance；没有就退到 Date.now）。 */
function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof perf?.now === 'function' ? perf.now() : Date.now();
}

/**
 * 同一个工作区“同一版”的读盘在途时就去重。
 *
 * 真机上 surface 在一次打开里会挂载不止一次（壳层重建），两份 refresh 会各读一遗；
 * 合并后第二份直接拿第一份的结果，读次数不再乘 2。
 */
const inFlightListReads = new Map<string, Promise<ProjectListCacheEntry>>();

/** 摘要快照的去重表（见 readSummaryOnce）。 */
const inFlightSummaries = new Map<string, Promise<RequirementSummarySnapshot>>();

/**
 * 读一个工作区的 `project.json`（需要时连已保存的核对摘要一起读）并折成一条缓存记录。
 *
 * 读不到 / 抛错都不抛给调用方：S3 的「单项目无法读取行」就是这条记录的
 * `unreadableReason`，它同样会被缓存 —— 重扫时这一行不会先消失再出现。
 *
 * 摘要在这里顺手读掉（同一条 lane 里的第二次读）：否则要等 rows 上屏后由 effect 再开一批，
 * 而“每次 publish 都重跑 effect”会让 17 个项目变成上百次读（真机 90+ 次读的来源）。
 */
async function readProjectListEntry(
  target: ProjectListPaintTarget,
  previous: ProjectListCacheEntry | undefined,
  /** project.json 一到就回调一次：让这一行**先**上屏，摘要随后再补。 */
  onProject?: (entry: ProjectListCacheEntry) => void,
): Promise<ProjectListCacheEntry> {
  const key = `${target.sessionId}|${target.stamp}`;
  const shared = inFlightListReads.get(key);
  if (shared) {
    const entry = await shared;
    recordListPhase('project-read', 0, `${target.workspacePath} coalesced`);
    return entry;
  }
  const started = nowMs();
  const run = (async (): Promise<ProjectListCacheEntry> => {
    let project: ProjectFile | null = null;
    try {
      project = await readProject(target.sessionId);
    } catch {
      project = null;
    }
    const entry = buildProjectListCacheEntry({ target, project, previous });
    // 先让行上屏（四段条 / 状态已经齐了），摘要回来再刷一次。
    // 真机上每次读约 0.3s 且主进程串行：少等这一次读就是首屏差的那一秒。
    onProject?.(entry);
    if (!entry.project) return entry;
    const startedSummary = nowMs();
    // 摘要走**统一快照接口**（`artifactsSnapshot`）：版本与文本一起回来，
    // 列表的失效键就是这份版本（不是 `project.updatedAt`）。
    const snapshot = await readSummaryOnce(target.sessionId);
    recordListPhase('summary-read', nowMs() - startedSummary, `${target.workspacePath} inline`);
    return { ...entry, summaryVersion: snapshot.version, summary: snapshot.summary };
  })();
  inFlightListReads.set(key, run);
  try {
    const entry = await run;
    recordListPhase(
      'project-read',
      nowMs() - started,
      `${target.workspacePath} ${entry.project ? 'ok' : 'fail'}`,
    );
    return entry;
  } finally {
    inFlightListReads.delete(key);
  }
}

/**
 * 摘要快照的去重表：effect 会因“逐行上屏”而多次重跑，同一条工作区的摘要在飞时只问一次
 * （否则冷启动变成 O(N²) 次读 —— 真机 25s 里很大一部分就是它）。
 */
async function readSummaryOnce(sessionId: string): Promise<RequirementSummarySnapshot> {
  const shared = inFlightSummaries.get(sessionId);
  if (shared) return shared;
  const run = readRequirementSummarySnapshot(sessionId);
  inFlightSummaries.set(sessionId, run);
  try {
    return await run;
  } finally {
    inFlightSummaries.delete(sessionId);
  }
}

function readChapterDraft(projectId: string, chapterId: string): ChapterDraft | null {
  try {
    const raw = localStorage.getItem(draftStorageKey(projectId, chapterId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ChapterDraft;
    return typeof parsed?.text === 'string' && typeof parsed.baseText === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function writeChapterDraft(projectId: string, draft: ChapterDraft): void {
  try { localStorage.setItem(draftStorageKey(projectId, draft.chapterId), JSON.stringify(draft)); } catch { /* storage full */ }
}

function clearChapterDraft(projectId: string, chapterId: string): void {
  try { localStorage.removeItem(draftStorageKey(projectId, chapterId)); } catch { /* storage unavailable */ }
}

/** Chapter ids that currently hold an unsaved draft for this project. */
function listDraftChapterIds(projectId: string): Set<string> {
  const ids = new Set<string>();
  try {
    const prefix = `${DRAFT_PREFIX}${projectId}:`;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
  } catch { /* storage unavailable */ }
  return ids;
}

/** Coarse relative time for the conversation list (no locale-dependent seconds). */
function relativeTime(ts?: number): string {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return new Date(ts).toLocaleDateString();
}

/** promptSession also returns gate failures as `{ ok:false, code, error }`. */
interface PromptResult {
  ok?: boolean;
  sessionId?: string;
  code?: string;
  error?: string;
}

/**
 * 状态栏只吃字符串，但主进程的拒绝有两种形状：`error` 是字符串（promptSession 的
 * 门禁回执），或 `{ code, message }`（createSession 的 admission 回执）。
 * 不拆就直接 notify：对象会被塞进 React 子节点，用户看到的不是原因而是 [object Object]。
 */
function errorText(error: unknown): string | undefined {
  if (typeof error === 'string') return error.trim() || undefined;
  if (error && typeof error === 'object') {
    const { message, code } = error as { message?: unknown; code?: unknown };
    if (typeof message === 'string' && message.trim()) return message.trim();
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  return undefined;
}

type View = 'list' | 'workbench';

/** 首次导出（Word 转换器冷启动）可能较慢；超过上限给出可读超时卡，不静默挂死、不自动重试。 */
export const BID_EXPORT_TIMEOUT_MS = 120_000;

/** 导出阶段估算（主进程 compileDocx 是单个 IPC；按耗时给出可读阶段提示）。 */
function exportStageLabel(elapsedSec: number): string {
  if (elapsedSec < 3) return '正在读取章节正文…';
  if (elapsedSec < 8) return '正在检查正文与图表…';
  if (elapsedSec < 20) return '正在编译文档…';
  return '正在等待 Word 转换器响应（首次导出可能较慢）…';
}

function sessionText(entry: SessionEntry): string {
  if (entry.kind === 'custom') return '';
  const e = entry as { role?: string; text?: string; content?: string };
  return String(e.text ?? e.content ?? '');
}

interface ChapterNode {
  chapter: Chapter;
  children: ChapterNode[];
}

/** Build a hierarchy from dotted chapter ids ("1", "3.2", "3.2.1"). */
function buildChapterTree(chapters: Chapter[]): ChapterNode[] {
  const roots: ChapterNode[] = [];
  const byId = new Map<string, ChapterNode>();
  for (const chapter of chapters) {
    // 数据入口已把 id 归一化为字符串；这里仍做防御，避免任何未归一化来源（旧缓存/测试夹具）
    // 把非字符串 id 送进 split 导致整页错误边界。
    const id = typeof chapter.id === 'string' ? chapter.id : String((chapter as { id?: unknown }).id ?? '');
    const safeChapter = id === chapter.id ? chapter : { ...chapter, id };
    const node: ChapterNode = { chapter: safeChapter, children: [] };
    if (id) byId.set(id, node);
    const parts = id ? id.split('.') : [];
    const parentId = parts.slice(0, -1).join('.');
    const parent = parts.length > 1 ? byId.get(parentId) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/**
 * Build the read-only full text: one document per markdown file, each carrying
 * the chapter heads that start inside it.
 *
 * Chapters may share a file (5.1–5.10 all live in 05-建设方案.md). Reading one
 * document per chapter printed that whole file once per chapter, which is why
 * the full text read as an endless run of identical blocks with no visible
 * chapter starts. The file is read once here; the editor places each chapter
 * head at its own `blockId`.
 */

const MAX_IMPORT_BYTES = 40 * 1024 * 1024;

/**
 * 正文里有没有“真内容”（只有标题 / 空行 / 块锚点都不算）。
 * 新增章节时我们只写 `# 标题` 占位，不能因此被当成“已经写了正文”。
 */
function hasChapterBody(text: string): boolean {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line.length > 0 && !matchHeadingLine(line) && !isBlockAnchorLine(line));
}

function imageDataUrl(name: string, base64: string): string {
  const ext = name.split('.').pop()?.toLowerCase();
  const mime = ext === 'jpg' || ext === 'jpeg'
    ? 'image/jpeg'
    : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/png';
  return `data:${mime};base64,${base64}`;
}

/** 大纲编辑回调：全部落在 index.tsx 的 `writeChapters`（唯一写 project.json 的路径）。 */
interface OutlineActions {
  onStatusChange(id: string, status: ChapterStatus): void;
  onAddSibling(id: string): void;
  onAddChild(id: string): void;
  onMove(id: string, direction: 'up' | 'down'): void;
  onRequestDelete(id: string): void;
}

interface ChapterTreeProps {
  nodes: ChapterNode[];
  collapsed: Set<string>;
  onToggle(id: string): void;
  onSelect(id: string): void;
  focusedId?: string | null;
  dirtyIds?: Set<string>;
  actions?: OutlineActions;
  /** 正在改名的章节（行内 input）与待确认删除的章节。 */
  renamingId?: string | null;
  onStartRename?(id: string, title: string): void;
  onRenameDraft?(title: string): void;
  onRenameCommit?(): void;
  onRenameCancel?(): void;
  pendingDeleteId?: string | null;
  deleteHint?: string;
  onConfirmDelete?(): void;
  onCancelDelete?(): void;
}

/** 大纲行尾的「⋯」：六个章节操作收进菜单，行里只留一个入口。
 *
 * 之前这六个按钮是行内的常驻 flex 子项（实测 151px，透明但占位），260px 列里
 * 把章节名压到 20px —— 标题折成竖条，看上去就是空的。直接把它们绝对定位贴行尾
 * 也不行：151px 的覆盖层几乎盖满标题（实测 hover 后超过 x=36 的位置全被按钮拦截），
 * 点章节选正文反而会点到“改名”。一列的宽度只够一个入口，所以收成菜单：
 * 行尾 24px 的 ⋯，标题的点击区与可读宽度都保留，六个动作一个不少。 */
function ChapterRowActions({ chapter, actions, onStartRename }: {
  chapter: Chapter;
  actions: OutlineActions;
  onStartRename?(id: string, title: string): void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const close = () => setOpen(false);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="bw-outline-act bw-outline-more"
        aria-label={`章节操作 ${chapter.id}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`章节操作：改状态、加子章节/同级、改名、上下移、删除（${chapter.id}）`}
        onClick={() => setOpen((v) => !v)}
      >⋯</button>
      {open && (
        <Menu open onClose={close} containerRef={triggerRef} placement="bottom" align="end">
          <MenuItem label="新增子章节" hint={chapter.id} testId={`chapter-add-child-${chapter.id}`} onSelect={() => { close(); actions.onAddChild(chapter.id); }} />
          <MenuItem label="新增同级章节" testId={`chapter-add-sibling-${chapter.id}`} onSelect={() => { close(); actions.onAddSibling(chapter.id); }} />
          <MenuItem label="重命名" trailing="" testId={`chapter-rename-${chapter.id}`} onSelect={() => { close(); onStartRename?.(chapter.id, chapter.title); }} />
          <MenuItem label="上移" trailing="" testId={`chapter-move-up-${chapter.id}`} onSelect={() => { close(); actions.onMove(chapter.id, 'up'); }} />
          <MenuItem label="下移" trailing="" testId={`chapter-move-down-${chapter.id}`} onSelect={() => { close(); actions.onMove(chapter.id, 'down'); }} />
          <MenuItem label="删除" trailing="" testId={`chapter-delete-${chapter.id}`} onSelect={() => { close(); actions.onRequestDelete(chapter.id); }} />
        </Menu>
      )}
    </>
  );
}

function ChapterTree({
  nodes, collapsed, onToggle, onSelect, focusedId, dirtyIds, actions,
  renamingId, onStartRename, onRenameDraft, onRenameCommit, onRenameCancel,
  pendingDeleteId, deleteHint, onConfirmDelete, onCancelDelete,
}: ChapterTreeProps) {
  return (
    <ul className="bw-outline-tree">
      {nodes.map(({ chapter, children }) => {
        const isCollapsed = collapsed.has(chapter.id);
        const status = chapterStatusOf(chapter);
        const renaming = renamingId === chapter.id;
        const confirming = pendingDeleteId === chapter.id;
        return (
          <li key={chapter.id} className="bw-outline-node">
            <div className="bw-outline-row">
              {children.length > 0 ? (
                <button
                  type="button"
                  className="bw-outline-caret"
                  aria-label={`${isCollapsed ? '展开' : '收起'}章节 ${chapter.id}`}
                  onClick={() => onToggle(chapter.id)}
                >{isCollapsed ? '▸' : '▾'}</button>
              ) : <span className="bw-outline-caret-space" />}
              {renaming ? (
                <input
                  className="bw-outline-rename"
                  aria-label={`章节标题 ${chapter.id}`}
                  autoFocus
                  defaultValue={chapter.title}
                  onChange={(e) => onRenameDraft?.(e.target.value)}
                  onBlur={() => onRenameCommit?.()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); onRenameCommit?.(); }
                    if (e.key === 'Escape') { e.preventDefault(); onRenameCancel?.(); }
                  }}
                />
              ) : (
                <button
                  type="button"
                  data-testid={`chapter-${chapter.id}`}
                  className={`bw-outline-title${focusedId === chapter.id ? ' active' : ''}`}
                  title={dirtyIds?.has(chapter.id) ? '本章有未保存的修改，点击可继续编辑' : `${chapter.id} · ${chapter.title}`}
                  onClick={() => onSelect(chapter.id)}
                >
                  <span className="bw-outline-label">{chapter.id} · {chapter.title}</span>
                  {dirtyIds?.has(chapter.id) && <span className="bw-outline-dirty" aria-label="有未保存的修改" />}
                </button>
              )}
              {actions && (
                <select
                  className={`bw-outline-status is-${status}`}
                  data-testid={`chapter-status-${chapter.id}`}
                  aria-label={`章节 ${chapter.id} 状态（${CHAPTER_STATUS_LABEL[status]}）`}
                  title={`章节状态：${CHAPTER_STATUS_LABEL[status]}（可回退）`}
                  value={status}
                  onChange={(e) => actions.onStatusChange(chapter.id, e.target.value as ChapterStatus)}
                >
                  {CHAPTER_STATUSES.map((option) => (
                    <option key={option} value={option}>{CHAPTER_STATUS_LABEL[option]}</option>
                  ))}
                </select>
              )}
              {actions && !renaming && (
                <span className="bw-outline-actions">
                  <ChapterRowActions
                    chapter={chapter}
                    actions={actions}
                    onStartRename={onStartRename}
                  />
                </span>
              )}
            </div>
            {confirming && (
              <div className="bw-outline-confirm" role="group" aria-label={`删除章节 ${chapter.id} 确认`}>
                <div>
                  删除「{chapter.id} · {chapter.title}」{children.length > 0 ? '及其子章节' : ''}？
                  <span className="bw-hint">{deleteHint}</span>
                </div>
                <div className="bw-outline-confirm-actions">
                  <button type="button" className="bw-btn bw-btn-small" onClick={() => onCancelDelete?.()}>取消</button>
                  <button type="button" className="bw-btn bw-btn-small bw-btn-danger" onClick={() => onConfirmDelete?.()}>确认删除</button>
                </div>
              </div>
            )}
            {children.length > 0 && !isCollapsed && (
              <ChapterTree
                nodes={children}
                collapsed={collapsed}
                onToggle={onToggle}
                onSelect={onSelect}
                focusedId={focusedId}
                dirtyIds={dirtyIds}
                actions={actions}
                renamingId={renamingId}
                onStartRename={onStartRename}
                onRenameDraft={onRenameDraft}
                onRenameCommit={onRenameCommit}
                onRenameCancel={onRenameCancel}
                pendingDeleteId={pendingDeleteId}
                deleteHint={deleteHint}
                onConfirmDelete={onConfirmDelete}
                onCancelDelete={onCancelDelete}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default function BidWritingSurface(props: AgentSurfaceProps & { draft?: boolean; active?: boolean }) {
  const { sessionId, session, actions, agent, mode, title, draft: draftProp, active } = props;
  const [view, setView] = useState<View>('list');
  // 首屏同步种子：第一次 render 之前就把上次的快照铺开（0 次 IPC、0 次读盘）。
  // 真机 7.3s / 17.3s 都是因为“画行”被挂在 `await listChatSessions` 后面，而那个 IPC
  // 自己会为每个还没标题的会话去读 project.json（主进程的标题回退）。种子把这个顺序拆开了。
  const initialAccount: ProjectAccountView = typeof (api() as { projectAccount?: unknown }).projectAccount === 'function'
    ? { state: 'unconfirmed' }
    : { state: 'local', scopeId: 'local' };
  const listSeedRef = useRef<ProjectListPaint | null>(null);
  if (!listSeedRef.current) {
    const startedSeed = nowMs();
    const seed = initialAccount.state === 'unconfirmed'
      ? { rows: [], unreadable: [], needsRead: [], sessions: {} }
      : seedProjectListPaint(readProjectListCache(initialAccount.scopeId ?? 'local'), { account: initialAccount });
    recordListPhase('cache-paint', nowMs() - startedSeed, `rows=${seed.rows.length} unreadable=${seed.unreadable.length}`);
    listSeedRef.current = seed;
  }
  const listSeed = listSeedRef.current;
  const [projectAccount, setProjectAccount] = useState<ProjectAccountView>(initialAccount);
  const accountScopeId = projectAccount.state === 'unconfirmed' ? '' : (projectAccount.scopeId ?? 'local');
  const [projects, setProjects] = useState<ProjectFile[]>(listSeed.rows);
  const [ownershipBySession, setOwnershipBySession] = useState<Record<string, ProjectOwnershipKind>>({});
  const [ownershipScopeId, setOwnershipScopeId] = useState('');
  const [activeProject, setActiveProject] = useState<ProjectFile | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1);
  // 向导内联校验：错误不能只塞到底部状态栏（用户在弹层里看不到）。
  const [wizardError, setWizardError] = useState('');
  const [draftName, setDraftName] = useState('');
  // §6.2 line two — project-private material uploaded into input/.
  const [draftMaterials, setDraftMaterials] = useState<Array<{ name: string; bytes: ArrayBuffer }>>([]);
  // §6.1 line one — SparkiiRAG datasets selected for this project.
  const [ragDatasets, setRagDatasets] = useState<Array<{ id: string; name: string }>>([]);
  const [kbConnected, setKbConnected] = useState(false);
  const [draftDatasetIds, setDraftDatasetIds] = useState<string[]>([]);
  // WP3 — top-bar knowledge binding (committed state is activeProject.knowledgeBases;
  // this is the in-popover draft). Any phase can edit; apply commits both lines.
  const [kbPopoverOpen, setKbPopoverOpen] = useState(false);
  const [kbDraftIds, setKbDraftIds] = useState<string[]>([]);
  // §10.1/O3 — source chips attributed from the live session timeline.
  const [activeContext, setActiveContext] = useState<ContextBlock[]>([]);
  const [activeChapter, setActiveChapter] = useState<string | null>(null);
  const [chapterText, setChapterText] = useState('');
  // 全文只读视图：每章单独保存 markdown，不拼接成整本内存字符串。
  const [fullChapters, setFullChapters] = useState<ReadonlyChapter[]>([]);
  const [editingChapterId, setEditingChapterId] = useState<string | null>(null);
  const [focusedChapterId, setFocusedChapterId] = useState<string | null>(null);
  const [collapsedChapters, setCollapsedChapters] = useState<Set<string>>(new Set());
  const [scrollTarget, setScrollTarget] = useState<WysiwygScrollTarget | null>(null);
  // 用户手动编辑过的章节未保存时，禁止自动刷新覆盖编辑内容。
  const chapterDirtyRef = useRef(false);
  // 与 ref 同步的可见状态：保存态必须看得见（未保存 chip / 大纲标记）。
  const [chapterDirty, setChapterDirty] = useState(false);
  const [draftChapterIds, setDraftChapterIds] = useState<Set<string>>(new Set());
  // 进入编辑时磁盘上的原文，用于判定草稿是否仍可安全恢复。
  const chapterBaseRef = useRef('');
  const activeChapterRef = useRef<string | null>(null);
  useEffect(() => { activeChapterRef.current = activeChapter; }, [activeChapter]);
  const [status, setStatus] = useState('');
  const [statusTone, setStatusTone] = useState<StatusTone>('info');
  // S4 (P1-11)：会话加载代际票据——切会话就换代，过期请求的 setState 全部丢弃。
  const sessionLoadGuardRef = useRef(createSessionLoadGuard());
  // 卸载即作废所有在途会话请求：迟到的读取/刷新不得再调 IPC 或写 state
  // （测试 teardown 摘掉 window.sparkii 后，未取消的 fire-and-forget 刷新会抛
  // `api().workspaceRead is not a function` 变成进程级 unhandled rejection）。
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionLoadGuardRef.current.leave();
    };
  }, []);
  // 招标雷达交接单：同一会话只尝试导一次（导入成功后靠下面这次重载进入准备阶段，
  // 第二次加载已能读到 project.json，不会再落进这个分支）。
  const handoffImportedRef = useRef<Set<string>>(new Set());
  // 交接单导入成功后 / 加载失败点「重试」：加一就再走一次同一条加载路径。
  const [sessionReload, setSessionReload] = useState(0);
  // 会话加载的两态：**未加载 ≠ 空**。读还在路上时不许先把
  // 「还没有大纲」这种结论抛出来；读失败时也不许把空壳当成项目本身。
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionLoadError, setSessionLoadError] = useState('');
  // S1 (P1-17)：快照失败但正文已保存时，留着可重试的那一份归档内容。
  const [snapshotRetry, setSnapshotRetry] = useState<{
    sessionId: string;
    file: string;
    title: string;
    content: string;
    note: string;
  } | null>(null);
  // 状态栏带语义色：失败不能和例行提示长得一样。
  const notify = useCallback((text: string, tone: StatusTone = 'info') => {
    setStatus(text);
    setStatusTone(tone);
  }, []);
  // 用户主动切会话（对话记录一行 / 新建对话 / 打开项目）：走壳层的真正导航通道。
  // focusSession 是这一轮才加的；宿主没提供时退回 openSession（旧行为）。
  const openConversation = useCallback((id: string) => {
    (actions.focusSession ?? actions.openSession)(id);
  }, [actions]);
  const [projectSessions, setProjectSessions] = useState<SessionMeta[]>([]);
  // 主进程推来的 `session_title` 是最新的权威标题：自动起标题后 Pi jsonl 落盘
  // 与目录重取之间有窗口，先用这条事件即时更新本地行，后续重取也以它为准，
  // 避免左栏停在「新会话」或被迟到的旧目录结果盖回去。
  const sessionTitleOverridesRef = useRef(new Map<string, string>());
  const [convQuery, setConvQuery] = useState('');
  // 会话行要比对"这一行的 title 是不是只抄了项目名"。用项目列表里的 workspacePath
  // → name，而不是 activeProject：切换项目的瞬间 activeProject 可能还是上一个。
  const projectOwnershipPartition = useMemo(
    () => partitionProjects(projects, projectAccount),
    [projects, projectAccount],
  );
  const visibleProjects = projectOwnershipPartition.visible;
  const unclaimedProjects = projectOwnershipPartition.unclaimed;
  /**
   * 工作台当前项目的归属：优先用主进程分类结果（sessionId→kind），否则匹配列表中的
   * 已脱敏副本；未知/他账号雷达项目 fail-closed 视为 foreign。
   */
  const ownershipKindOfProject = useCallback((project: ProjectFile | null, sid?: string | null): ProjectOwnershipKind => {
    if (!project) return 'manual';
    if (!project.source || project.source.kind !== 'tender-radar') return 'manual';
    if (sid && ownershipScopeId === accountScopeId && ownershipBySession[sid]) return ownershipBySession[sid];
    const sourceAccount = typeof project.source.accountId === 'string' ? project.source.accountId.trim() : '';
    const hasRawAccountId = Boolean(sourceAccount) && sourceAccount !== 'local' && !isOpaqueProjectScope(sourceAccount);
    const match = projects.find((candidate) => candidate.id === project.id || candidate.workspacePath === project.workspacePath);
    if (hasRawAccountId) {
      // 工作台从磁盘读出的原始 project.json 可能含 userId：只用主进程分类/列表脱敏副本判定，不比较原文。
      if (match && match !== project) return projectOwnership(match, projectAccount);
      return 'foreign';
    }
    const localKind = projectOwnership(project, projectAccount);
    if (localKind !== 'foreign') return localKind;
    if (match && match !== project) return projectOwnership(match, projectAccount);
    return 'foreign';
  }, [accountScopeId, ownershipBySession, ownershipScopeId, projectAccount, projects]);
  /** 工作台写盘闸门：非当前账号/未归属雷达项目不得写入（列表/工作台共用归属口径）。 */
  const writeProject = useCallback(async (...args: Parameters<typeof writeProjectRaw>): Promise<boolean> => {
    const [sid, project, apiOverride] = args;
    if (ownershipKindOfProject(project, sid) === 'foreign') {
      notify('这个项目不属于当前账号，已拒绝写入', 'error');
      return false;
    }
    // BLOCK 4：渲染层只持有不透明 scope，不得把 scope_* 当 accountId 写盘；主进程按磁盘归属还原。
    let projectForWrite = project;
    if (project.source && typeof project.source.accountId === 'string' && project.source.accountId.startsWith('scope_')) {
      const source = { ...project.source };
      delete source.accountId;
      projectForWrite = { ...project, source };
    }
    return writeProjectRaw(sid, projectForWrite, apiOverride);
  }, [notify, ownershipKindOfProject]);
  const writeChapter = useCallback(async (...args: Parameters<typeof writeChapterRaw>): Promise<boolean> => {
    const [sid] = args;
    if (sid === sessionId && activeProject && ownershipKindOfProject(activeProject, sid) === 'foreign') {
      notify('这个项目不属于当前账号，已拒绝写入', 'error');
      return false;
    }
    return writeChapterRaw(...args);
  }, [activeProject, notify, ownershipKindOfProject, sessionId]);
  const projectNameOf = useCallback((workspacePath?: string): string | undefined => {
    if (!workspacePath) return undefined;
    return visibleProjects.find((p) => p.workspacePath === workspacePath)?.name;
  }, [visibleProjects]);
  // 对话记录按显示名搜索（内部会话 UUID 不是用户语言，标题里的编号也不是）。
  const visibleProjectSessions = useMemo(() => {
    const q = convQuery.trim().toLowerCase();
    return q
      ? projectSessions.filter((s) => conversationLabel(s, projectNameOf(s.workspacePath) ?? activeProject?.name).toLowerCase().includes(q))
      : projectSessions;
  }, [projectSessions, convQuery, projectNameOf, activeProject?.name]);
  const [editingFigure, setEditingFigure] = useState<{ name: string; source: string } | null>(null);
  // 渠道 4：明细（payload / 日志 / 图元源码）只进弹窗，摘要留主界面。
  // 放在状态条旁边是为了让 `notify()` 里万一是长内容时有一个确定的去处，
  // 而不是把原文塞进固定槽位或正文。
  const [detailPayload, setDetailPayload] = useState<{ title: string; summary?: string; payload: string } | null>(null);
  // P3：「重新检查并补齐」的结果反馈（渠道 3 toast；明细进 `detailPayload` 弹窗）。
  // 老项目图表批量重渲（图本来就是旧口径 640px 宽 → 现在按 1803px 重出）现在由
  // 管线在 spec 变化时自动做；按钮只负责投递一次 reconcile，不再有第二个渲染入口。
  const [figureReconcileBusy, setFigureReconcileBusy] = useState(false);
  const [figureReconcileNotice, setFigureReconcileNotice] = useState<{
    text: string;
    tone: StatusTone;
    detail?: { title: string; payload: string };
  } | null>(null);
  // P1b：图位失败清单（主界面只留一行摘要，明细进弹窗 + 复制）。
  const [figureFailuresOpen, setFigureFailuresOpen] = useState(false);
  // 版本回看面板：历史版本列表 + 预览 + 恢复（数据早就在 output/versions/，缺的是界面）。
  const [versionPanelOpen, setVersionPanelOpen] = useState(false);
  // 投标要求矩阵（只读）：数据源是工作区的 input/requirements.json。
  // missing = 老项目/还没提取；corrupt = 文件在但读不懂（面板只提示，绝不覆盖）。
  const [requirements, setRequirements] = useState<RequirementsRead>({ state: 'missing' });
  const [requirementsOpen, setRequirementsOpen] = useState(() => {
    try { return localStorage.getItem('bw:requirements') !== 'closed'; } catch { return true; }
  });
  const toggleRequirements = () => {
    setRequirementsOpen((open) => {
      try { localStorage.setItem('bw:requirements', open ? 'closed' : 'open'); } catch { /* storage unavailable */ }
      return !open;
    });
  };
  // 清单刷新的请求代次：同一会话里连点「重新读取」/ 产物事件连发时，
  // 只允许最新一次请求落地，旧请求的迟到结果直接丢弃。
  const requirementsRequestRef = useRef(0);
  const refreshRequirements = useCallback(async (sid: string): Promise<void> => {
    if (!sid) return;
    const guard = sessionLoadGuardRef.current;
    // 读之前就守卫：切走 / 卸载之后连 IPC 都不再发起（S4 + teardown 不泄漏）。
    if (!mountedRef.current || guard.activeSessionId() !== sid) return;
    const requestId = requirementsRequestRef.current + 1;
    requirementsRequestRef.current = requestId;
    const isCancelled = () => (
      !mountedRef.current
      || guard.activeSessionId() !== sid
      || requirementsRequestRef.current !== requestId
    );
    const outcome = await runWithLoading(() => readRequirements(sid), {
      isCancelled,
      onValue: (next) => {
        // S4：切会话后迟到的清单不许盖到新会话上；runWithLoading 已按 isCancelled 过滤。
        setRequirements(next);
      },
      onError: (detail) => {
        notify(withDetail('要求清单读取失败，可点「重新读取」重试', detail), 'error');
      },
    });
    if (outcome.status !== 'ok' || outcome.value.state !== 'ok' || isCancelled()) return;
    const next = outcome.value;
    // 核对结果落成项目内只读摘要（含 generatedAt），列表页只读它、不重算、不调模型。
    // generatedAt 取清单自己的 updatedAt：那是核对真正发生的时刻。
    const sourceUpdatedAt = next.data.updatedAt ?? Date.now();
    await runWithLoading(
      () => syncRequirementSummary(sid, next.data.items, sourceUpdatedAt, { isCancelled }),
      {
        isCancelled,
        onValue: () => { summaryDirtyRef.current = true; },
        onError: (detail) => {
          notify(withDetail('要求清单摘要更新失败，清单已重新读取', detail), 'error');
        },
      },
    );
  }, [notify]);
  // Setup phase (P9): inputs the user can revise before writing begins.
  const [setupReq, setSetupReq] = useState('');
  const [setupMaterials, setSetupMaterials] = useState<Array<{ name: string; text: string }>>([]);
  const [setupBasic, setSetupBasic] = useState({ client: '', deadline: '', projectCode: '', template: '' });
  const [confirming, setConfirming] = useState(false);
  // P10 — workspace drawer + relocate (setup only). Drawer is available in any
  // phase to VIEW the path; the relocate action itself renders only in setup.
  const [workspaceDrawerOpen, setWorkspaceDrawerOpen] = useState(false);
  // 右栏对话区宽度：用户拍的板是「常驻，因为要一直改」。
  // 默认 360px（能装下带工具条的 composer），可拖拽 320–560px，写入 localStorage。
  const [chatWidth, setChatWidth] = useState(() => {
    const raw = Number(localStorage.getItem('bw:chatWidth'));
    return Number.isFinite(raw) && raw >= 320 && raw <= 560 ? raw : 360;
  });
  // 三栏容器实测宽度：只靠 CSS 的话，“记忆里 539px” 会在窄窗口里把正文压死
  // （1280 窗口实测正文只剩 117px）。所以宽度由 column-plan.ts 按容器的真实
  // 余量重算，记忆值只当“上限意愿”，不是硬宽度。
  const [columnsEl, setColumnsEl] = useState<HTMLDivElement | null>(null);
  const [columnsWidth, setColumnsWidth] = useState(0);
  useEffect(() => {
    if (!columnsEl) return;
    const read = () => setColumnsWidth(Math.round(columnsEl.getBoundingClientRect().width));
    read();
    if (typeof ResizeObserver === 'undefined') {
      // jsdom / 老环境没有 ResizeObserver：退回窗口 resize，至少不让规划停在 0。
      window.addEventListener('resize', read);
      return () => window.removeEventListener('resize', read);
    }
    const observer = new ResizeObserver(read);
    observer.observe(columnsEl);
    return () => observer.disconnect();
  }, [columnsEl]);
  const chatDragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  // 大纲栏可收起：对话区常驻（360px）之后，中栏在 1280 屏只剩 ~300px，
  // 收掉大纲就能拿回 260px —— 写正文时大纲是参考，不是主任务。
  // 存的是“用户的意愿”；窗口给不给得起由 column-plan.ts 决定（给不起先收大纲）。
  const [outlineOpen, setOutlineOpen] = useState(() => localStorage.getItem('bw:outline') !== 'closed');
  const setOutlinePreference = (open: boolean) => {
    setOutlineOpen(open);
    try { localStorage.setItem('bw:outline', open ? 'open' : 'closed'); } catch { /* storage unavailable */ }
  };
  const clampChatWidth = (value: number) => Math.min(560, Math.max(320, Math.round(value)));
  // 这一帧真正能给的宽度：正文下限 > 对话区下限 > 大纲可见。
  // ≤1024px 是单栏形态（正文独占，大纲/对话变抽屉），宽度不再互相挤。
  const [stacked, setStacked] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(`(max-width: ${STACKED_BELOW}px)`).matches
      : false
  ));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(`(max-width: ${STACKED_BELOW}px)`);
    const onChange = () => setStacked(query.matches);
    onChange();
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  // 窄窗（≤1024）里大纲与对话不再各占一列：它们变成覆盖式抽屉，同一时刻至多开一个。
  // 旧的「三行堆叠」把三块塞进同一个 grid 抢行高，实测正文只剩 26px 高（真机 1024）。
  const narrow = stacked;
  const [narrowPane, setNarrowPane] = useState<'outline' | 'chat' | null>(null);
  useEffect(() => {
    // 从窄窗回到宽窗时抽屉没有意义，关掉，免得下次再收窄时莫名弹开。
    if (!narrow && narrowPane !== null) setNarrowPane(null);
  }, [narrow, narrowPane]);
  const toggleNarrowPane = (pane: 'outline' | 'chat') => {
    setNarrowPane((current) => (current === pane ? null : pane));
  };
  const columnPlan = useMemo(
    () => planColumns({
      containerWidth: columnsWidth,
      desiredChatWidth: chatWidth,
      outlinePreferred: outlineOpen,
      stacked,
    }),
    [columnsWidth, chatWidth, outlineOpen, stacked],
  );
  const persistChatWidth = (value: number) => {
    try { localStorage.setItem('bw:chatWidth', String(value)); } catch { /* storage unavailable */ }
  };
  // 大纲编辑态：行内改名、待确认删除。两者都不碰磁盘，确认后才写 project.json。
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  // 磁盘上每份章节文件的上一次内容（文件名 → 正文）与上一次的章节 id 集合：
  // 用来认出“智能体通过 write 工具写了正文”，从而自动置「草稿」。
  const chapterFileBasesRef = useRef<Map<string, string> | null>(null);
  const chapterIdsRef = useRef<Set<string> | null>(null);
  // 项目列表首帧就是空态会把"正在加载"说成"还没有项目"。
  // 缓存已经给了行就不算加载中：骨架和真实行抢一帧，是上一版“行等刷新”的根源。
  const [projectsLoading, setProjectsLoading] = useState(
    listSeed.rows.length === 0 && listSeed.unreadable.length === 0,
  );
  // S3 (P1-18)：目录读取失败必须独立成态（可重试），不能伪装成「还没有项目」；
  // 单个 project.json 读不出来的项目留在列表里标「无法读取」，不静默消失。
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [unreadableProjects, setUnreadableProjects] = useState<UnreadableProjectRef[]>(listSeed.unreadable);
  // 需求覆盖摘要：列表只读「已保存的核对结果」，按**产物版本**缓存，不在列表里调模型。
  const [summaries, setSummaries] = useState<Record<string, RequirementSummary | null>>({});
  const summaryCacheRef = useRef(new Map<string, { version: string | null; summary: RequirementSummary | null }>());
  // 每个工作区最新的会话 id：列表页导出/读取摘要都要按项目自己的会话走。
  // 首屏用缓存里的会话 id 先顶上（目录回来后再校对）。
  const [workspaceSessions, setWorkspaceSessions] = useState<Record<string, string>>(listSeed.sessions);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [lastExport, setLastExport] = useState<{
    projectId: string;
    path: string;
    warnings?: string[];
    /** 结构化正文体检（按严重度分组展示；横幅只报高严重度条数）。 */
    findings?: ManuscriptFinding[];
  } | null>(null);
  // 工作台导出体检：正文引用了不存在的图、字面编号与重排后对不上——导出照成，
  // 但必须让用户看见（一行提示 + 可展开明细）。
  const [exportWarnings, setExportWarnings] = useState<string[]>([]);
  /** 结构化正文体检命中（9 条规则，带章名/行号/片段）。 */
  const [exportFindings, setExportFindings] = useState<ManuscriptFinding[]>([]);
  /** 导出被拦住的原因（只有残留占位语法会拦：交出去就是错的语法）。 */
  const [exportBlocked, setExportBlocked] = useState<string | null>(null);
  /** 导出闸门的可复制清单（缺图/版本变化/未完成态）：哪张图、哪一章、什么原因。 */
  const [exportGate, setExportGate] = useState<{ title: string; payload: string } | null>(null);
  /**
   * 「共 N 处素材待人工替换」清单（P0-4）：占位图允许存在，但导出完成后必须给清单
   * （弹窗 + 可复制 + 下面那一行摘要）。主界面摘要只显示计数，明细进弹窗。
   */
  const [exportMaterials, setExportMaterials] = useState<PendingMaterialItem[]>([]);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  /** 本次导出实际用的格式（主进程从招标要求解出来的）；null = 还没导出过。 */
  const [exportFormat, setExportFormat] = useState<CompileFormatSummary | null>(null);
  /** 工作台导出进行中：按钮禁用 + 阻止连点并发编译。 */
  const [workbenchExporting, setWorkbenchExporting] = useState(false);
  /** 导出开始时刻 + 每秒时钟：用于显示阶段与已用时。 */
  const [exportStartedAt, setExportStartedAt] = useState<number | null>(null);
  const [exportClock, setExportClock] = useState(() => Date.now());
  /** 导出超时（不自动重复导出，只给可读失败卡与「重试导出」入口）。 */
  const [exportTimeout, setExportTimeout] = useState<{ seconds: number } | null>(null);
  // 导出体检分两类显示：素材待插入是「提醒补材料」（不影响导出），
  // 其余（引用了不存在的图 / 字面编号对不上 / 格式要求没识别）才是要逐条核对的体检。
  const pendingExportWarnings = useMemo(() => exportWarnings.filter(isPendingMaterialWarning), [exportWarnings]);
  const otherExportWarnings = useMemo(
    () => exportWarnings.filter((warning) => !isPendingMaterialWarning(warning)),
    [exportWarnings],
  );
  // 导出/体检/素材提示都属于「当前项目的一次导出」，切项目或回列表必须清干净，
  // 否则下一项目会带着上一项目的横幅与旧状态条（跨项目串台）。
  // 导出请求的代际票据：离开项目/切视图时自增，在途的旧导出回调不得再写新视图。
  const exportEpochRef = useRef(0);
  const exportSeqRef = useRef(0);
  const workbenchExportRef = useRef<number | null>(null);
  const listExportRef = useRef<{ runId: number; projectId: string; epoch: number } | null>(null);
  // 新建项目后 shell 会把 sessionId 切到新会话；这条提示属于新会话的合法状态，
  // 清理旧项目残影时按 sessionId 命中后恢复，避免创建成功提示被清空。
  const pendingSessionNoticeRef = useRef<{ sessionId: string; text: string } | null>(null);
  const clearExportNotices = useCallback(() => {
    setExportWarnings([]);
    setExportFindings([]);
    setExportBlocked(null);
    setExportGate(null);
    setExportMaterials([]);
    setExportFormat(null);
    setExportTimeout(null);
    setExportStartedAt(null);
    setMaterialsOpen(false);
  }, []);
  const leaveProjectView = useCallback(() => {
    // 作废所有在途导出（工作台 / 列表），旧结果只允许保留已写盘的产物，不许再写 UI。
    exportEpochRef.current += 1;
    workbenchExportRef.current = null;
    listExportRef.current = null;
    setWorkbenchExporting(false);
    setExportingId(null);
    clearExportNotices();
    setLastExport(null);
    setFigureReconcileNotice(null);
    setDetailPayload(null);
    setStatus('');
    setStatusTone('info');
    setVersionPanelOpen(false);
    setWorkspaceDrawerOpen(false);
  }, [clearExportNotices]);
  const openProjectList = useCallback(() => {
    leaveProjectView();
    setView('list');
  }, [leaveProjectView]);
  const summaryDirtyRef = useRef(false);
  // P10 — lazy file tree for the right-side drawer entries (workspaceList is
  // fenced by P1; we only request directories the user actually expands).
  const [wsEntries, setWsEntries] = useState<Record<string, string[]>>({});
  const [wsErrors, setWsErrors] = useState<Record<string, string>>({});
  const [wsExpanded, setWsExpanded] = useState<Record<string, boolean>>({ input: true, output: true });
  const [selectedWorkspaceFile, setSelectedWorkspaceFile] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState<{
    kind: 'text' | 'image' | 'binary';
    text?: string;
    dataUrl?: string;
    error?: string;
    loading?: boolean;
    engine?: string;
  } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  // 项目列表：首屏已经在 useState 里用缓存同步铺开了（见 listSeed），
  // 这里只做“目录对账 + 按需补读”。
  //
  // 真机基线：17 个工作区 = 17 次 project.json + 17 次摘要，每次挂载都重付一遍
  //（首次 9.8s，切走再切回 13.6s）。现在只有“没缓存 / 会话戳前进了且距上次读达 30s /
  // 过 TTL / 刚写过盘” 的工作区才读盘，4 路并发、读到一行刷一行，从不阻塞首屏。
  const refreshProjects = useCallback(async (options?: { force?: boolean }) => {
    const sparkii = api();
    if (projectAccount.state === 'unconfirmed' || !accountScopeId) {
      setProjects([]);
      setUnreadableProjects([]);
      setProjectsLoading(false);
      setProjectsError(null);
      return;
    }
    try {
      const startedDirectory = nowMs();
      const rows = (await sparkii.listChatSessions?.(AGENT_ID, { includeEmpty: true })) as SessionMeta[] | undefined;
      // 这个 IPC 本身可能包含主进程侧的 project.json 标题回退读（逐会话串行），
      // 所以它的耗时单列一相：真机上它就很可能是首屏的那个大头。
      recordListPhase('directory', nowMs() - startedDirectory, `rows=${rows?.length ?? 0}`);
      const byWorkspace = new Map<string, SessionMeta>();
      for (const row of rows ?? []) {
        const wp = String(row.workspacePath ?? '').trim();
        if (!wp) continue;
        const prev = byWorkspace.get(wp);
        if (!prev || (row.updatedAt ?? 0) > (prev.updatedAt ?? 0)) byWorkspace.set(wp, row);
      }
      // 列表页的导出 / 摘要读取按项目自己的会话走：记住每个工作区最新的会话 id。
      const sessions: Record<string, string> = {};
      for (const [wp, meta] of byWorkspace) sessions[wp] = meta.id;
      setWorkspaceSessions((prev) => ({ ...prev, ...sessions }));
      const targets: ProjectListPaintTarget[] = [...byWorkspace].map(([wp, meta]) => ({
        workspacePath: wp,
        sessionId: meta.id,
        stamp: Number(meta.updatedAt) || 0,
        // 「无法读取」行的名字：会话标题，没有就用工作区目录名。
        fallbackName: String(meta.title ?? '').trim() || (wp.split(/[\\/]/).filter(Boolean).pop() ?? wp),
      }));

      // ① 目录对账：缓存里有的行原封不动地重新铺一遍（仅限目录里还在的工作区），
      //    过期的也先画，后台再换。首屏那次已经在 useState 里画完了。
      // 主进程按当前账号给出 sessionId → 归属分类（渲染层不比较/不缓存 userId）。
      const ownershipMap = new Map<string, ProjectOwnershipKind>();
      const ownershipApi = (sparkii as unknown as { projectOwnership?: () => Promise<{ ownership?: Record<string, ProjectOwnershipKind> }> }).projectOwnership;
      if (typeof ownershipApi === 'function') {
        try {
          const classified = await ownershipApi();
          for (const [sid, kind] of Object.entries(classified?.ownership ?? {})) ownershipMap.set(sid, kind);
        } catch { /* fail closed for radar projects below */ }
      }
      setOwnershipScopeId(accountScopeId);
      setOwnershipBySession(Object.fromEntries(ownershipMap));
      const ownershipFor = (target: ProjectListPaintTarget, project: ProjectFile | null): ProjectOwnershipKind => {
        const mapped = ownershipMap.get(target.sessionId);
        if (mapped) return mapped;
        if (!project) return 'manual';
        const sourceAccount = typeof project.source?.accountId === 'string' ? project.source.accountId.trim() : '';
        if (sourceAccount && sourceAccount !== 'local' && !isOpaqueProjectScope(sourceAccount)) return 'foreign';
        return projectOwnership(project, projectAccount);
      };
      const stored: ProjectListCache = readProjectListCache(accountScopeId);
      const startedPaint = nowMs();
      const paint = planProjectListPaint(targets, stored, {
        force: options?.force === true,
        account: projectAccount,
      });
      recordListPhase(
        'cache-paint',
        nowMs() - startedPaint,
        `reconciled rows=${paint.rows.length} needsRead=${paint.needsRead.length}`,
      );
      const projectsByPath = new Map<string, ProjectFile>(
        paint.rows.map((project) => [project.workspacePath, project] as const),
      );
      const unreadableByPath = new Map<string, UnreadableProjectRef>(
        paint.unreadable.map((ref) => [ref.workspacePath, ref] as const),
      );
      const publish = () => {
        setProjects([...projectsByPath.values()].sort((a, b) => b.updatedAt - a.updatedAt));
        setUnreadableProjects([...unreadableByPath.values()]);
      };
      // 目录是真相：把已经不在目录里的种子行撤下去（删掉的项目不留在列表里）。
      publish();
      // loading 只在“一行都没有、但还有东西在读”时为真：
      // 有缓存行 / 有无法读取行 → 立刻当已加载；真的空且无待读 → 走空态。
      setProjectsLoading(
        paint.rows.length === 0 && paint.unreadable.length === 0 && paint.needsRead.length > 0,
      );

      // ② 后台补齐：只读需要读的工作区，有限并发，读到多就刷多少。
      // S3：单个项目读不出来（文件损坏/被占用/reject）只影响它自己那一行。
      const cache: ProjectListCache = stored;
      const applyEntry = (target: ProjectListPaintTarget, entry: ProjectListCacheEntry) => {
        if (entry.project) {
          const ownership = ownershipFor(target, entry.project);
          if (ownership === 'foreign') {
            projectsByPath.delete(target.workspacePath);
            unreadableByPath.delete(target.workspacePath);
            publish();
            return;
          }
          const safeProject = sanitizeProjectForRenderer(entry.project, ownership, accountScopeId);
          projectsByPath.set(target.workspacePath, { ...safeProject, workspacePath: target.workspacePath });
          unreadableByPath.delete(target.workspacePath);
        } else {
          projectsByPath.delete(target.workspacePath);
          unreadableByPath.set(target.workspacePath, {
            workspacePath: target.workspacePath,
            name: target.fallbackName || target.workspacePath,
            updatedAt: entry.updatedAt,
            reason: entry.unreadableReason ?? 'project.json 读不出来',
          });
        }
        publish();
      };
      await mapBounded(paint.needsRead, PROJECT_LIST_READ_CONCURRENCY, async (target) => {
        const entry = await readProjectListEntry(
          target,
          cache[target.workspacePath],
          // ① project.json 一到：这一行先上屏（不用等摘要）。
          (partial) => applyEntry(target, partial),
        );
        // 归属过滤：不属于当前账号的行不写进本账号缓存（避免缓存泄漏上一账号项目）。
        const ownership = ownershipFor(target, entry.project);
        if (ownership === 'foreign') {
          delete cache[target.workspacePath];
          writeProjectListCache(cache, undefined, accountScopeId);
          projectsByPath.delete(target.workspacePath);
          publish();
          return;
        }
        const safeEntry: ProjectListCacheEntry = {
          ...entry,
          project: entry.project ? sanitizeProjectForRenderer(entry.project, ownership, accountScopeId) : null,
        };
        // 逐条合并写回：不整份覆盖，避免抹掉摘要 effect 刚写进另一条工作区的记录。
        putProjectListEntry(safeEntry, undefined, accountScopeId);
        // ② 摘要也回来了：同一个工作区再刷一次（覆盖列变成真实数字）。
        applyEntry(target, safeEntry);
      });
      // 清掉账号缓存里残留的 foreign 行（例如旧版本/并发写入）。
      const pruned = readProjectListCache(accountScopeId);
      let prunedChanged = false;
      for (const target of targets) {
        if (ownershipMap.get(target.sessionId) !== 'foreign') continue;
        if (pruned[target.workspacePath]) {
          delete pruned[target.workspacePath];
          prunedChanged = true;
        }
      }
      if (prunedChanged) writeProjectListCache(pruned, undefined, accountScopeId);
      publish();
      setProjectsError(null);
    } catch (e) {
      // S3：目录/读取异常保留上一次成功的列表，只把错误单独成态（带重试）。
      setProjectsError(e instanceof Error && e.message ? e.message : '项目列表读取失败');
    } finally {
      setProjectsLoading(false);
    }
  }, [accountScopeId, projectAccount]);

  // P1-6 账号解析 + 账号切换/登出清理 + 认领后的项目变更刷新。
  const applyProjectAccount = useCallback((next: ProjectAccountView) => {
    setProjectAccount((prev) => (
      prev.state === next.state
      && (prev.scopeId ?? '') === (next.scopeId ?? '')
      && (prev.email ?? '') === (next.email ?? '')
        ? prev
        : next
    ));
  }, []);
  const refreshProjectAccount = useCallback(async () => {
    const sparkii = api() as unknown as SparkiiApi & { projectAccount?: () => Promise<ProjectAccountView> };
    if (typeof sparkii.projectAccount !== 'function') {
      applyProjectAccount({ state: 'local', scopeId: 'local' });
      return;
    }
    try {
      const next = await sparkii.projectAccount();
      if (next && (next.state === 'confirmed' || next.state === 'unconfirmed' || next.state === 'local')) {
        applyProjectAccount({
          state: next.state,
          ...(next.scopeId ? { scopeId: next.scopeId } : {}),
          ...(next.email ? { email: next.email } : {}),
        });
        return;
      }
    } catch { /* fall through to local */ }
    applyProjectAccount({ state: 'local', scopeId: 'local' });
  }, [applyProjectAccount]);
  useEffect(() => {
    let alive = true;
    void refreshProjectAccount();
    const sparkii = api();
    const offStatus = sparkii.on?.('platform-status', () => { if (alive) void refreshProjectAccount(); });
    const offCache = sparkii.on?.('radar-cache-changed', (payload) => {
      const reason = (payload as { reason?: unknown } | null)?.reason;
      if (reason !== 'account-changed') return;
      clearProjectListCacheForAccount(accountScopeId);
      if (alive) void refreshProjectAccount();
    });
    const offProject = sparkii.on?.('project-changed', () => {
      if (alive) void refreshProjects({ force: true });
    });
    return () => { alive = false; offStatus?.(); offCache?.(); offProject?.(); };
  }, [accountScopeId, refreshProjectAccount, refreshProjects]);

  // 账号变化时先把该账号作用域缓存同步种子铺开（不读盘）；随后 refreshProjects 对账。
  useEffect(() => {
    if (projectAccount.state === 'unconfirmed' || !accountScopeId) {
      setProjects([]);
      setUnreadableProjects([]);
      setProjectsLoading(false);
      setOwnershipBySession({});
      setOwnershipScopeId('');
      summaryCacheRef.current.clear();
      return;
    }
    const seed = seedProjectListPaint(readProjectListCache(accountScopeId), { account: projectAccount });
    setProjects(seed.rows);
    setUnreadableProjects(seed.unreadable);
    setWorkspaceSessions(seed.sessions);
    setOwnershipBySession({});
    setOwnershipScopeId('');
    summaryCacheRef.current.clear();
  }, [accountScopeId, projectAccount]);
  useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  // 分相打点对真机可见：DevTools 里 `__bwProjectListPerf.marks()` 读最近一次的耗时。
  // 只记耗时与条数，不记文件内容（报告里的“分相”数字就是这么来的）。
  useEffect(() => {
    const holder = window as unknown as {
      __bwProjectListPerf?: { marks(): unknown; clear(): void };
    };
    holder.__bwProjectListPerf = {
      marks: () => readListPhaseMarks(),
      clear: () => resetListPhaseMarks(),
    };
  }, []);

  /**
   * 列表页的需求覆盖摘要：只读**可见项目**的 `output/requirements-summary.json`，
   * 走统一快照接口 `artifactsSnapshot`（一次拿版本 + 文本），**缓存键 = 产物版本**。
   *
   * 为什么不是 `project.updatedAt`：摘要是工作台核对后写的，它变了 `project.json` 往往
   * 没动；旧键会把「摘要重写了」看成「什么都没变」，列表一直显示旧分数。版本是内容哈希，
   * 同一个版本 ⇔ 同一份字节 ⇔ 上次的结论仍然成立。
   * 列表绝不在这里调用模型，也不从 requirements.json 重算——那是工作台的事。
   */
  useEffect(() => {
    if (view !== 'list') return;
    if (summaryDirtyRef.current) {
      summaryCacheRef.current.clear();
      summaryDirtyRef.current = false;
    }
    const cache = summaryCacheRef.current;
    // ① 持久缓存里已经有版本的摘要直接用（第二次打开列表：这 17 次读一并归零）。
    const stored = readProjectListCache(accountScopeId);
    for (const project of visibleProjects) {
      const entry = stored[project.workspacePath];
      if (!entry || entry.summaryVersion === null) continue;
      const hit = cache.get(project.id);
      if (hit && hit.version === entry.summaryVersion) continue;
      cache.set(project.id, { version: entry.summaryVersion, summary: entry.summary });
    }
    const collect = (): Record<string, RequirementSummary | null> => {
      const next: Record<string, RequirementSummary | null> = {};
      for (const project of visibleProjects) next[project.id] = cache.get(project.id)?.summary ?? null;
      return next;
    };
    // ② 没有版本记录的（第一次见 / 旧缓存没有这个字段）才去读一次快照。
    const stale = visibleProjects.filter((project) => {
      if (!workspaceSessions[project.workspacePath]) return false;
      return !cache.has(project.id);
    });
    if (stale.length === 0) {
      setSummaries(collect());
      return;
    }
    let cancelled = false;
    void (async () => {
      const startedSummaries = nowMs();
      await mapBounded(stale, PROJECT_LIST_READ_CONCURRENCY, async (project) => {
        const sid = workspaceSessions[project.workspacePath];
        if (!sid) return;
        // readSummaryOnce：同一条工作区的摘要在 in-flight 时合并，
        // 不会因为“逐行上屏 → effect 重跑”而变成 O(N²) 次读。
        const snapshot = await readSummaryOnce(sid);
        cache.set(project.id, { version: snapshot.version, summary: snapshot.summary });
        // ③ 顺手写回持久缓存（带版本）：下次打开列表连摘要都不用读。
        rememberProjectListSummary({
          workspacePath: project.workspacePath,
          version: snapshot.version,
          summary: snapshot.summary,
        }, undefined, accountScopeId);
      });
      recordListPhase('summary-read', nowMs() - startedSummaries, `count=${stale.length}`);
      if (!cancelled) setSummaries(collect());
    })();
    return () => { cancelled = true; };
  }, [accountScopeId, visibleProjects, workspaceSessions, view]);

  const loadWorkspaceEntries = useCallback(async (dir: string) => {
    if (!sessionId) return;
    // P1 rejects an EMPTY path as invalid; the workspace root must be listed
    // with '.' (workspaceRelative('') === null). Keep '' as our tree map key.
    const ipcPath = dir === '' ? '.' : dir;
    try {
      const res = await api().workspaceList?.({ sessionId, path: ipcPath });
      if (res?.ok && Array.isArray(res.entries)) {
        setWsEntries((prev) => ({ ...prev, [dir]: res.entries ?? [] }));
        setWsErrors((prev) => ({ ...prev, [dir]: '' }));
      } else {
        setWsEntries((prev) => ({ ...prev, [dir]: [] }));
        setWsErrors((prev) => ({ ...prev, [dir]: res && !res.ok ? `${res.code}: ${res.reason}` : '文件服务未返回结果' }));
      }
    } catch (e) {
      // Fenced read denied / transient IPC failure: keep the drawer usable and
      // surface the reason instead of pretending the workspace is empty.
      setWsEntries((prev) => ({ ...prev, [dir]: [] }));
      setWsErrors((prev) => ({ ...prev, [dir]: e instanceof Error ? e.message : String(e) }));
    }
  }, [sessionId]);

  useEffect(() => {
    setWsEntries({});
    setWsErrors({});
    setWsExpanded({ input: true, output: true });
    setSelectedWorkspaceFile(null);
    setFilePreview(null);
    setDropTarget(null);
  }, [activeProject?.workspacePath]);

  useEffect(() => {
    if (!workspaceDrawerOpen || !sessionId) return;
    void loadWorkspaceEntries('');
    void loadWorkspaceEntries('input');
    void loadWorkspaceEntries('output');
  }, [workspaceDrawerOpen, sessionId, activeProject?.workspacePath, loadWorkspaceEntries]);

  useEffect(() => {
    if (!workspaceDrawerOpen || !selectedWorkspaceFile || !sessionId) {
      setFilePreview(null);
      return;
    }
    let cancelled = false;
    const name = selectedWorkspaceFile.split('/').pop() ?? selectedWorkspaceFile;
    const run = async () => {
      setFilePreview({ kind: 'text', loading: true });
      try {
        const sparkii = api();
        if (/\.(png|jpe?g|gif|webp)$/i.test(name)) {
          const r = await sparkii.workspaceReadBytes?.({ sessionId, path: selectedWorkspaceFile });
          if (cancelled) return;
          setFilePreview(r?.ok && r.bytesBase64
            ? { kind: 'image', dataUrl: imageDataUrl(name, r.bytesBase64) }
            : { kind: 'binary', error: r && !r.ok ? `${r.code}: ${r.reason}` : '无法读取图片' });
          return;
        }
        if (isTextFileName(name)) {
          const r = await sparkii.workspaceRead?.({ sessionId, path: selectedWorkspaceFile });
          if (cancelled) return;
          setFilePreview(r?.ok && typeof r.content === 'string'
            ? { kind: 'text', text: r.content }
            : { kind: 'binary', error: r && !r.ok ? `${r.code}: ${r.reason}` : '无法读取文件' });
          return;
        }
        // PDF/DOCX 预览走与 agent 相同的解析管线（扫描版 PDF → OCR），
        // 不再直接显示「二进制文件」。
        if (/\.(pdf|docx|xlsx)$/i.test(name)) {
          const root = (activeProject?.workspacePath ?? '').replace(/[\\/]+$/, '');
          const abs = root ? `${root}/${selectedWorkspaceFile}` : selectedWorkspaceFile;
          setFilePreview({ kind: 'text', loading: true });
          try {
            const r = await sparkii.parseDocumentPreview?.(abs, sessionId);
            if (cancelled) return;
            if (r && 'ok' in r && r.ok) {
              setFilePreview({ kind: 'text', text: r.text || '（没有解析出文字）', engine: r.engine });
            } else {
              const rawReason = r && 'ok' in r && 'error' in r ? String(r.error) : '';
              const reason = rawReason
                ? (documentErrorMessage(rawReason) ?? rawReason)
                : '无法解析该文件';
              setFilePreview({ kind: 'binary', error: reason });
            }
          } catch (e) {
            if (!cancelled) setFilePreview({ kind: 'binary', error: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
        setFilePreview({ kind: 'binary' });
      } catch (e) {
        if (!cancelled) setFilePreview({ kind: 'binary', error: e instanceof Error ? e.message : String(e) });
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [workspaceDrawerOpen, selectedWorkspaceFile, sessionId, activeProject?.workspacePath]);

  // P10 — 跨窗口/跨会话搬迁同步：平台广播后强制刷新项目列表与当前项目路径，
  // 避免旧 activeProject.workspacePath 被 writeProject 写回旧目录（计划 §5.6）。
  useEffect(() => {
    const off = api().on?.('workspace-relocated', (payload: unknown) => {
      const ev = payload as { workspacePath?: string } | undefined;
      if (ev?.workspacePath) {
        setActiveProject((prev) => prev ? { ...prev, workspacePath: ev.workspacePath! } : prev);
      }
      void refreshProjects();
    });
    return () => off?.();
  }, [refreshProjects]);

  // §6.1 — load visible RAG datasets when the wizard opens (line one picker)
  // AND whenever the workbench is active (knowledge-base top-bar entry is
  // always available in setup/drafting/exported — v2 design ⑦). `kbConnected`
  // drives the no-connection downgrade copy in both places.
  useEffect(() => {
    if (!wizardOpen && view !== 'workbench') return;
    void (async () => {
      try {
        const r = await api().listRagDatasets?.();
        setKbConnected(Boolean(r?.ok));
        if (r?.ok) setRagDatasets(r.datasets ?? []);
      } catch {
        setKbConnected(false);
      }
    })();
  }, [wizardOpen, view]);

  // §10.1/O3 — attribute source chips from the REAL Live Pipeline timeline.
  // The pipeline normalizes tool events to kind:'tool'; knowledge_turn rows are
  // kind:'custom'. Extraction lives in context-lines.ts (unit-testable).
  useEffect(() => {
    setActiveContext(extractSourceChips(session.entries));
  }, [session.entries]);

  /**
   * 全文只读视图的**纯**渲染：给定这一批正文（文件名 → 正文）就拼出整本。
   * 它不再自己读盘 —— F3 之后正文只在 `syncChaptersFromDisk` 里读一次，
   * 同一批数据既算章节状态又渲染全文，读次数从 2N 降到 N（只读变更章时降到 1）。
   */
  const renderFullChapters = useCallback((project: ProjectFile, texts: Map<string, string>) => {
    const files = [...new Set(project.chapters.map((c) => c.file).filter((f): f is string => Boolean(f)))];
    const byFile = new Map<string, ReadonlyChapter>();
    files.forEach((file) => {
      byFile.set(file, { chapterId: '', markdown: texts.get(file) ?? '', heads: [] });
    });
    const docs: ReadonlyChapter[] = [];
    for (const c of project.chapters) {
      if (!c.file) continue;
      const doc = byFile.get(c.file);
      if (!doc) continue;
      // The file's first chapter is the one block clicks edit through.
      if (doc.heads.length === 0) {
        doc.chapterId = c.id;
        docs.push(doc);
      }
      doc.heads.push({ chapterId: c.id, title: c.title, blockId: c.blockId, level: chapterLevel(c.id) });
    }
    setFullChapters(docs);
  }, []);

  /**
   * 重读章节正文 —— **状态机与全文视图共用这一次读取**（F3 / P1-10）。
   *
   * `only` 是"这一拍被智能体写过的文件"；`null` 表示整本重读（首载 / 恢复版本）。
   * 缓存里没有的文件（新加的章节）总是要读，否则全文视图会缺章。
   *
   * ② 智能体写正文 → 自动置「草稿」：智能体走的是 write 工具（写文件），不经过界面，
   * 所以只能靠“磁盘上的正文变了”来认 —— 同一文件的内容变了且该章不是草稿，
   * 就落成草稿（定稿/待复核被重写同样回退：正文改了，之前的审定不再成立）。
   * 首轮建大纲 + 写正文是同一个回合：新出现的章节 id 只要已经有正文也落草稿。
   * 反之，老项目刚打开时既没有新 id、正文也没变，一律保持「未开始」——不做迁移。
   *
   * 基线语义没有变：`chapterFileBasesRef` 仍是"上一次读到的磁盘正文"。
   */
  const syncChaptersFromDisk = useCallback(async (
    sid: string,
    project: ProjectFile,
    only: Set<string> | null,
    options: { rollbackDraft?: boolean } = {},
  ): Promise<ProjectFile> => {
    const files = [...new Set(project.chapters.map((c) => c.file).filter((f): f is string => Boolean(f)))];
    const previousFiles = chapterFileBasesRef.current;
    const previousIds = chapterIdsRef.current;
    const targets = only === null
      ? files
      : files.filter((file) => only.has(file) || !previousFiles?.has(file));
    const texts = targets.length
      ? await Promise.all(targets.map((file) => readChapter(sid, file)))
      : [];
    // S4：这份全章快照属于哪条会话？切走了就整份丢弃，不拿旧项目的正文覆盖新项目。
    if (sessionLoadGuardRef.current.activeSessionId() !== sid) return project;
    const snapshotNow = new Map(previousFiles ?? []);
    targets.forEach((file, index) => snapshotNow.set(file, texts[index]));
    // 大纲里已经没有的文件不再占基线（删章不删正文，但也不必再跟踪）。
    for (const file of [...snapshotNow.keys()]) if (!files.includes(file)) snapshotNow.delete(file);
    chapterFileBasesRef.current = snapshotNow;
    chapterIdsRef.current = new Set(project.chapters.map((c) => c.id));
    // ① 全文视图：与下面算状态的是同一份 `snapshotNow`，不再二次读盘。
    renderFullChapters(project, snapshotNow);
    // ② 状态机：首轮只建立基线，不做迁移（老项目打开时一律保持「未开始」）。
    if (!previousFiles || !previousIds) return project;
    const changed = new Set(
      files.filter((file) => previousFiles.has(file) && previousFiles.get(file) !== snapshotNow.get(file)),
    );
    const stale = project.chapters.filter((chapter) => {
      if (chapterStatusOf(chapter) === 'draft') return false;
      if (chapter.file && changed.has(chapter.file)) return true;
      // 上一拍还不存在的章节 + 已有正文 → 智能体刚把它写出来了。
      return Boolean(
        !previousIds.has(chapter.id)
        && chapter.file
        && hasChapterBody(snapshotNow.get(chapter.file) ?? ''),
      );
    });
    if (stale.length === 0 || options.rollbackDraft === false) return project;
    const updated: ProjectFile = {
      ...project,
      chapters: setChapterStatus(project.chapters, stale.map((c) => c.id), 'draft'),
    };
    if (!(await writeProject(sid, updated))) return project;
    const ids = stale.map((c) => c.id).join('、');
    notify(`检测到正文已被改写：章节 ${ids} 已自动回退为草稿（原审定不再成立）`, 'info');
    return updated;
  }, [renderFullChapters, notify]);

  /** 整本重读（首载 / 恢复版本 / 大纲重写之后的兜底）。 */
  const refreshFullChapters = useCallback(
    (sid: string, project: ProjectFile, options?: { rollbackDraft?: boolean }) => syncChaptersFromDisk(sid, project, null, options),
    [syncChaptersFromDisk],
  );

  /**
   * 项目列表的轻量更新（F3）：只替换当前这一行，不再 `listChatSessions` +
   * 逐工作区读 project.json 地整表重扫。列表页本身仍走 `refreshProjects`。
   */
  const patchProjectRow = useCallback((next: ProjectFile) => {
    // 列表缓存跟着这一行走：否则下次挂载会拿写盘前的旧行盖回来。
    // 写入缓存前替换成不透明 scope（不能把 userId 原文或已剥离版本写进缓存）。
    const safeRow = sanitizeProjectForRenderer(next, ownershipKindOfProject(next, sessionId), accountScopeId || 'local');
    rememberProjectListRow(safeRow, undefined, accountScopeId);
    setProjects((prev) => {
      const index = prev.findIndex((p) => p.id === next.id);
      if (index < 0) return prev;
      // workspacePath 以会话目录为准（列表行的真相源是工作区，不是 project.json）。
      const row = { ...safeRow, workspacePath: prev[index].workspacePath };
      const list = prev.slice();
      list[index] = row;
      list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      return list;
    });
  }, [accountScopeId, ownershipKindOfProject, sessionId]);

  // 与 ref 同步的可视 dirty 状态（保存态必须看得见）。
  const markChapterDirty = useCallback((next: boolean) => {
    chapterDirtyRef.current = next;
    setChapterDirty(next);
  }, []);

  // BLOCK 2：账号切换/登出时退出工作台并清掉当前项目/章节/聊天会话状态，避免 B 继续看 A 的项目。
  const accountIdentityRef = useRef<string | null>(null);
  const hadResolvedAccountRef = useRef(false);
  useEffect(() => {
    const identity = `${projectAccount.state}:${accountScopeId}`;
    const previous = accountIdentityRef.current;
    if (previous === identity) return;
    accountIdentityRef.current = identity;
    if (previous === null) {
      if (projectAccount.state !== 'unconfirmed') hadResolvedAccountRef.current = true;
      return;
    }
    if (previous.startsWith('unconfirmed:') && !hadResolvedAccountRef.current) {
      if (projectAccount.state !== 'unconfirmed') hadResolvedAccountRef.current = true;
      return;
    }
    if (projectAccount.state !== 'unconfirmed') hadResolvedAccountRef.current = true;
    sessionLoadGuardRef.current.leave();
    leaveProjectView();
    setActiveProject(null);
    setActiveChapter(null);
    setChapterText('');
    setFullChapters([]);
    setFocusedChapterId(null);
    setEditingChapterId(null);
    chapterDirtyRef.current = false;
    setChapterDirty(false);
    chapterBaseRef.current = '';
    chapterFileBasesRef.current = null;
    chapterIdsRef.current = null;
    setDraftChapterIds(new Set());
    setSetupMaterials([]);
    setSetupReq('');
    setSetupBasic({ client: '', deadline: '', projectCode: '', template: '' });
    setRequirements({ state: 'missing' });
    setProjectSessions([]);
    setActiveContext([]);
    setSessionLoading(false);
    setSessionLoadError('');
    setView('list');
  }, [accountScopeId, leaveProjectView, projectAccount.state]);

  // 上一个会话的 activeProject 只用来处理「换会话时未保存的编辑」。用 ref 读，
  // 不把它写进加载 effect 的依赖：否则加载完 setActiveProject 会再触发一次 effect，
  // 变成"清空 → 重载 → 清空"的死循环。
  const activeProjectIdRef = useRef<string | null>(null);
  useEffect(() => { activeProjectIdRef.current = activeProject?.id ?? null; }, [activeProject]);

  // When a session is bound (draft=false), load its project + first chapter.
  //
  // S4 (P1-11)：这里有三条硬约束，缺一条就会"串项目"：
  //   ① 切会话的**第一帧**就清空上一项目的残影（标题/大纲/正文/资料/要求）；
  //   ② 每次加载领一张代际票据，过期请求的结果整体丢弃（runExclusiveSessionLoad）；
  //   ③ 章节基线（chapterFileBasesRef / chapterIdsRef）属于上一个项目，必须一起重置，
  //      否则新项目的每个章节都会被误判成"智能体刚写出来"而集体变草稿。
  const lastResetSessionRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const guard = sessionLoadGuardRef.current;
    // 上一会话未保存的编辑：草稿文本已随每次输入落 localStorage，这里负责
    // 项目级未保存标记 + 明确告知，不能让它静默消失。
    const leavingProjectId = activeProjectIdRef.current;
    const wasDirty = chapterDirtyRef.current;
    // 切换会话 = 切换项目：上一项目的导出/体检/素材提示与状态条必须清空，
    // 否则下一项目会显示上一项目的横幅和旧状态（同会话重载保留本次提示）。
    if (lastResetSessionRef.current !== sessionId) {
      lastResetSessionRef.current = sessionId;
      leaveProjectView();
      const pendingNotice = pendingSessionNoticeRef.current;
      if (pendingNotice) {
        pendingSessionNoticeRef.current = null;
        if (sessionId && pendingNotice.sessionId === sessionId) notify(pendingNotice.text, 'info');
      }
    }
    // ① 先清空上一项目的残影：不等 IO 回来。
    setActiveProject(null);
    setActiveChapter(null);
    setChapterText('');
    setFullChapters([]);
    setFocusedChapterId(null);
    setEditingChapterId(null);
    markChapterDirty(false);
    chapterBaseRef.current = '';
    chapterFileBasesRef.current = null;
    chapterIdsRef.current = null;
    setDraftChapterIds(new Set());
    setKbDraftIds([]);
    setSetupMaterials([]);
    setSetupReq('');
    setSetupBasic({ client: '', deadline: '', projectCode: '', template: '' });
    setRequirements({ state: 'missing' });
    setSnapshotRetry(null);
    // ② 再补上一项目未保存的痕迹（同项目换会话时，大纲的未保存标记要还在）；
    //    然后才让新会话的加载覆盖它。
    if (wasDirty && leavingProjectId) {
      setDraftChapterIds(listDraftChapterIds(leavingProjectId));
      notify('当前章节有未保存修改，已暂存；点回该章节可继续编辑', 'info');
    }

    if (!sessionId) {
      guard.leave();
      setSessionLoading(false);
      setSessionLoadError('');
      return;
    }
    const token = guard.start(sessionId);
    const isCurrent = () => guard.isCurrent(token);
    // 卸载 / 换了会话：迟到的结果与迟到的失败都不写。
    let cancelled = false;
    setSessionLoading(true);
    setSessionLoadError('');
    void runWithLoading(async () => {
      const outcome = await runExclusiveSessionLoad({
        guard,
        token,
        deps: {
          readProject,
          readChapter,
          savedChapterId: (p) => {
            try { return localStorage.getItem(`bw:chapter:${p.id}`); } catch { return null; }
          },
        },
      });
      if (outcome.status === 'stale') return;
      if (outcome.status === 'missing') {
        // 空会话（没有 project.json）：先看有没有招标雷达交接单（同目录 handoff.json）。
        // 有就当场落成 setup 项目，再重走一次加载路径自然进入准备阶段。
        if (mode !== 'history' && !handoffImportedRef.current.has(sessionId)) {
          handoffImportedRef.current.add(sessionId);
          const command = api().projectImportFromHandoff;
          if (typeof command === 'function') {
            setStatus('正在从招标雷达导入商机…');
            try {
              const imported = await command({ sessionId });
              if (!isCurrent()) return;
              if (imported.ok) {
                notify(handoffImportNotice(imported.name ?? '未命名投标项目', imported.savedCount ?? 0));
                setSessionReload((value) => value + 1);
                return;
              }
              if (imported.code === 'NO_HANDOFF') {
                setStatus('');
                openProjectList();
                return;
              }
              if (imported.code === 'IDENTITY_UNCONFIRMED') {
                setStatus('');
                openProjectList();
                notify(imported.message ?? '当前账号尚未确认，请联网后重试', 'error');
                return;
              }
              throw new Error(imported.message ?? imported.code ?? '导入失败');
            } catch (reason) {
              if (!isCurrent()) return;
              // 导入失败：主进程不写 project.json、不删交接单，下次进来可重试。
              openProjectList();
              notify(`招标商机导入失败：${reason instanceof Error ? reason.message : String(reason)}`, 'error');
              return;
            }
          }
        }
        // 没有交接单（或历史视图）：清空后回到项目列表，不装成“上一个项目”。
        openProjectList();
        return;
      }
      const p = outcome.project;
      setActiveProject(p);
      setView('workbench');
      // 首载整本读一遍（建立 `chapterFileBasesRef` 基线 + 全文视图）。
      void refreshFullChapters(sessionId, p).catch((reason) => {
        if (!isCurrent()) return;
        notify(withDetail('章节刷新失败，可重新打开项目重试', describeFailure(reason)), 'error');
      });
      // 要求清单跟着项目走：同一工作区里的每条对话读的都是同一份文件。
      void refreshRequirements(sessionId);
      // 草稿标记是项目级的（localStorage），切会话后仍然可见。
      setDraftChapterIds(listDraftChapterIds(p.id));
      // WP3 — 按 project.json 恢复会话的知识库绑定。平台的
      // sessionKnowledgeSelections 是内存 Map（重启即失），这是持久真相源。
      // 空数组也要显式设置（清空绑定），两条独立通道互不影响（不改 T1 索引）。
      const boundIds = p.knowledgeBases.map((k) => k.datasetId);
      setKbDraftIds(boundIds);
      void api().setSessionKnowledge?.(sessionId, { mode: 'ids', datasetIds: boundIds });
      // 回到上次停的那一章（项目级偏好），由 runExclusiveSessionLoad 一并读好正文。
      if (outcome.chapterId) {
        setActiveChapter(outcome.chapterId);
        chapterBaseRef.current = outcome.chapterText;
        setChapterText(outcome.chapterText);
        markChapterDirty(false);
      }
      // Setup phase (P9): restore previously added material + requirements.
      if (p.status === 'setup') {
        const { files } = await loadMaterialDocs(sessionId);
        if (!isCurrent()) return;
        setSetupMaterials(files);
        const req = await api().workspaceRead({ sessionId, path: 'input/requirements.md' });
        if (!isCurrent()) return;
        setSetupReq(req.ok && typeof req.content === 'string' ? req.content : '');
        setSetupBasic({
          client: p.client ?? '', deadline: p.deadline ?? '',
          projectCode: p.projectCode ?? '', template: p.template ?? '',
        });
      }
    }, {
      isCancelled: () => cancelled,
      onError: (detail) => {
        // 失败要看得见，而且要能重来：停在列表页上“什么都没发生”是另一种卡死。
        setSessionLoadError(withDetail(SESSION_LOAD_FAILED, detail));
        setView('workbench');
      },
      onSettled: () => setSessionLoading(false),
    });
    return () => {
      cancelled = true;
      // 离开/卸载时作废本代票据：在途的会话加载与后续刷新立即失效。
      guard.leave();
    };
  }, [sessionId, refreshFullChapters, refreshRequirements, markChapterDirty, notify, leaveProjectView, openProjectList, mode, session.meta.workspacePath, sessionReload]);

  // 切会话（对话记录 / 侧栏）时，未保存的编辑不能让用户以为“保存了”：
  // 这段已并入会话加载 effect——它必须在清空残影之后、加载新项目之前处理脏编辑，
  // 否则 chapterDirtyRef 被清掉后就再也告知不了用户。

  // Load all sessions bound to the active project's workspace, sorted by updatedAt (P5).
  // 保留平台给的 title / firstMessage（而不是只留 id + 时间）：显示名由平台的
  // sessionDisplayName 派生，surface 自己不再造标签。
  const loadProjectSessions = useCallback(async (workspacePath: string | undefined) => {
    if (!workspacePath) return;
    const rows = (await api().listChatSessions?.(AGENT_ID, { includeEmpty: true })) as SessionMeta[] | undefined;
    const mine = (rows ?? [])
      .filter((r) => r.workspacePath === workspacePath)
      .map((r) => ({
        id: r.id,
        title: sessionTitleOverridesRef.current.get(r.id) ?? r.title,
        firstMessage: r.firstMessage,
        updatedAt: r.updatedAt,
        empty: r.empty,
      }))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    setProjectSessions(mine);
  }, []);

  const projectWorkspacePath = activeProject?.workspacePath;
  // `title` 是平台传下来的当前会话显示名：消息落盘后平台会重取目录并把它改掉，
  // 这里跟着重读一次，才不会停在"创建时那行"上。
  useEffect(() => {
    void loadProjectSessions(projectWorkspacePath);
  }, [loadProjectSessions, projectWorkspacePath, sessionId, title]);

  // 首条消息落盘后标题才会变（title / firstMessage 都在目录 API 里），挂载/切会话
  // 那一次重取不够：不接事件，新会话会永远停在「新会话 · 刚刚」。
  // 与壳层侧栏同一套：只看内容事件 + 300ms 防抖重取，不轮询。
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const scheduleReload = () => {
      if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
      sessionRefreshTimerRef.current = setTimeout(() => {
        sessionRefreshTimerRef.current = null;
        void loadProjectSessions(projectWorkspacePath);
      }, 300);
    };
    const off = api().on?.('chat-event', (payload: unknown) => {
      const event = (payload ?? {}) as { type?: unknown; sessionId?: unknown; title?: unknown };
      if (event.type === 'session_title' && typeof event.sessionId === 'string' && typeof event.title === 'string') {
        const nextTitle = event.title.trim();
        if (nextTitle) {
          sessionTitleOverridesRef.current.set(event.sessionId, nextTitle);
          setProjectSessions((prev) => prev.map((row) => (
            row.id === event.sessionId ? { ...row, title: nextTitle } : row
          )));
        }
        scheduleReload();
        return;
      }
      if (!isSessionContentEvent(payload)) return;
      scheduleReload();
    });
    return () => {
      off?.();
      if (sessionRefreshTimerRef.current) {
        clearTimeout(sessionRefreshTimerRef.current);
        sessionRefreshTimerRef.current = null;
      }
    };
  }, [loadProjectSessions, projectWorkspacePath]);

  /**
   * Outline click: stay on the full view and land on that chapter's head, so the
   * jump visibly opens a chapter instead of looking like nothing moved.
   */
  const focusChapter = useCallback((chId: string) => {
    // 退出编辑态但草稿已随输入落盘（localStorage），大纲会显示未保存标记。
    if (chapterDirtyRef.current && editingChapterId && editingChapterId !== chId) {
      notify('已暂存未保存的修改，点回该章节可继续编辑', 'info');
    }
    setEditingChapterId(null);
    setFocusedChapterId(chId);
    setScrollTarget({ chapterId: chId, nonce: Date.now() });
    // 窄窗里大纲与对话是**覆盖式抽屉**：跳转后它们还盖在正文上，用户根本看不到
    // 跳过去的那一章。所以凡是「跳到正文」的入口（大纲选章、要求清单的命中章节）
    // 都顺手把抽屉收起来，让人一眼看到正文。
    if (narrow) setNarrowPane(null);
  }, [editingChapterId, narrow, notify]);

  /**
   * Block click: resolve chapterId → chapters[].file, then edit ONLY that file.
   * A parked draft for that chapter is restored when its base text still matches
   * the file on disk (otherwise the agent’s rewrite wins and the draft is dropped).
   */
  const editChapterFromBlock = useCallback(async (requestedId: string) => {
    const chId = requestedId || focusedChapterId || activeChapter || activeProject?.chapters[0]?.id;
    if (!chId) return;
    const ch = activeProject?.chapters.find((c) => c.id === chId);
    if (!sessionId || !ch?.file) return;
    const disk = await readChapter(sessionId, ch.file);
    setActiveChapter(chId);
    chapterBaseRef.current = disk;
    setFocusedChapterId(chId);
    setEditingChapterId(chId);
    if (activeProject) {
      localStorage.setItem(`bw:chapter:${activeProject.id}`, chId);
      const draft = readChapterDraft(activeProject.id, chId);
      if (draft && draft.text !== disk) {
        if (draft.baseText === disk) {
          setChapterText(draft.text);
          markChapterDirty(true);
          notify('已恢复未保存的修改', 'info');
        } else {
          // 磁盘已被重写（智能体 / 另一窗口）：磁盘为准，丢掉过期草稿。
          clearChapterDraft(activeProject.id, chId);
          setChapterText(disk);
          markChapterDirty(false);
          setDraftChapterIds(listDraftChapterIds(activeProject.id));
        }
        return;
      }
      setChapterText(disk);
      markChapterDirty(false);
    }
  }, [sessionId, activeProject, activeChapter, focusedChapterId, notify, markChapterDirty]);

  // ── 章节状态机 + 大纲编辑 ────────────────────────────────────────────────
  // 所有改动都收敛到 `writeChapters`：整份 chapters 重写，走 writeProject
  // （唯一写路径，顺手把 progress 对齐成真实定稿数）。绝不自己发明存储。
  const writeChapters = useCallback(async (chapters: Chapter[], note?: string): Promise<boolean> => {
    if (!sessionId || !activeProject) return false;
    const next: ProjectFile = { ...activeProject, chapters };
    if (!(await writeProject(sessionId, next))) {
      notify('大纲未保存：没有写入权限或工作区不可用，请重试', 'error');
      return false;
    }
    setActiveProject(next);
    // 大纲变了：只补读缓存里没有的文件（新增章），不整本重读。
    void syncChaptersFromDisk(sessionId, next, new Set());
    // `writeProject` 刚把 updatedAt 写成 now，列表行跟着对齐（否则"最近更新"会停在旧值，
    // 要等下一次整表 refreshProjects 才追上）。
    patchProjectRow({ ...next, updatedAt: Date.now() });
    if (note) notify(note, 'ok');
    return true;
  }, [sessionId, activeProject, notify, syncChaptersFromDisk, patchProjectRow]);

  /** ① 人在大纲里手动改状态。四态任意互转（含回退），不限制推进方向。 */
  const changeChapterStatus = useCallback((id: string, status: ChapterStatus) => {
    if (!activeProject) return;
    const chapters = setChapterStatus(activeProject.chapters, [id], status);
    void writeChapters(chapters, `章节 ${id} 状态：${CHAPTER_STATUS_LABEL[status]}`);
  }, [activeProject, writeChapters]);

  const startRenameChapter = useCallback((id: string, title: string) => {
    setPendingDeleteId(null);
    setRenamingId(id);
    setRenameDraft(title);
  }, []);
  const cancelRenameChapter = useCallback(() => {
    setRenamingId(null);
    setRenameDraft('');
  }, []);
  /** 重命名只改标题：id 与 file 原样保留（改路径会孤立正文与要求清单的绑定）。 */
  const commitRenameChapter = useCallback(() => {
    const id = renamingId;
    setRenamingId(null);
    setRenameDraft('');
    if (!id || !activeProject) return;
    const current = activeProject.chapters.find((c) => c.id === id);
    const title = renameDraft.trim();
    if (!current || !title || title === current.title) return;
    void writeChapters(
      renameChapter(activeProject.chapters, id, title),
      `已改名「${title}」（章节 id 与正文文件路径不变）`,
    );
  }, [renamingId, renameDraft, activeProject, writeChapters]);

  const addOutlineChapter = useCallback((parentId: string | null) => {
    if (!activeProject || !sessionId) return;
    let added: ReturnType<typeof addChapter<Chapter>>;
    try {
      added = addChapter(activeProject.chapters, { parentId });
    } catch (e) {
      notify(e instanceof Error ? e.message : '新增章节失败', 'error');
      return;
    }
    const { chapters, chapter } = added;
    void runWithLoading(async () => {
      // 先落一个空的正文文件（与建项目时的骨架写法一致），再写 project.json。
      // 正文文件没落地就写大纲，会留下一条指向不存在文件的章节——既没得重试也看不见。
      if (chapter.file && !(await writeChapter(sessionId, chapter.file, `# ${chapter.title}\n\n`))) {
        return 'chapter-refused' as const;
      }
      const ok = await writeChapters(chapters, `已新增章节 ${chapter.id} · ${chapter.title}，点「改名」可改标题`);
      return ok ? ('ok' as const) : ('outline-refused' as const);
    }, {
      // 写盘拒绝（IPC 抛错）：不吞、不留一条 unhandled rejection，直接写进状态条。
      onError: (detail) => notify(withDetail(ADD_CHAPTER_FAILED, detail), 'error'),
      onValue: (result) => {
        if (result === 'chapter-refused') {
          notify(ADD_CHAPTER_FAILED, 'error');
          return;
        }
        // 大纲写失败已经由 writeChapters 自己报了（「大纲未保存…」），不重复。
        if (result !== 'ok') return;
        setPendingDeleteId(null);
        setFocusedChapterId(chapter.id);
        if (parentId) {
          setCollapsedChapters((prev) => {
            if (!prev.has(parentId)) return prev;
            const nextCollapsed = new Set(prev);
            nextCollapsed.delete(parentId);
            return nextCollapsed;
          });
        }
      },
    });
  }, [activeProject, sessionId, writeChapters, notify]);

  const moveOutlineChapter = useCallback((id: string, direction: 'up' | 'down') => {
    if (!activeProject) return;
    const next = moveChapter(activeProject.chapters, id, direction);
    // 已在同级边界：不动盘、不吵人。
    if (next === activeProject.chapters) return;
    void writeChapters(next, `章节 ${id} 已${direction === 'up' ? '上' : '下'}移`);
  }, [activeProject, writeChapters]);

  const requestDeleteChapter = useCallback((id: string) => {
    setRenamingId(null);
    setPendingDeleteId(id);
  }, []);
  const cancelDeleteChapter = useCallback(() => setPendingDeleteId(null), []);

  /**
   * ④ 删除：只从大纲里移除条目（含整棵子树），**正文 markdown 不删**。
   * 正文是产出，误删不可恢复；留下只会多一个没有章节头的文件，界面已提前告知。
   */
  const confirmDeleteChapter = useCallback(async () => {
    if (!activeProject || !sessionId || !pendingDeleteId) return;
    const { chapters, removed } = deleteChapter(activeProject.chapters, pendingDeleteId);
    if (removed.length === 0) { setPendingDeleteId(null); return; }
    const removedIds = new Set(removed.map((c) => c.id));
    setPendingDeleteId(null);
    setRenamingId(null);
    const ok = await writeChapters(
      chapters,
      `已从大纲删除 ${removed.length} 个章节条目；正文文件保留在 output/manuscript`,
    );
    if (!ok) return;
    if (focusedChapterId && removedIds.has(focusedChapterId)) setFocusedChapterId(null);
    if (editingChapterId && removedIds.has(editingChapterId)) setEditingChapterId(null);
    if (activeChapter && removedIds.has(activeChapter)) {
      // 正在看的章被删了：落到剩下的第一章，别把已删章节的正文留在编辑器里。
      const target = chapters[0];
      if (target?.file) {
        const disk = await readChapter(sessionId, target.file);
        setActiveChapter(target.id);
        chapterBaseRef.current = disk;
        setChapterText(disk);
        markChapterDirty(false);
        localStorage.setItem(`bw:chapter:${activeProject.id}`, target.id);
      } else {
        setActiveChapter(null);
        setChapterText('');
      }
    }
  }, [activeProject, sessionId, pendingDeleteId, focusedChapterId, editingChapterId, activeChapter, writeChapters, markChapterDirty]);

  // ── 大纲/正文实时跟随（v2 反馈⑤ / P0 产物版本驱动）─────────────────
  // 智能体通过 write 工具更新 project.json 与章节文件后，工作台必须重读权威文件。
  //
  // **触发源 = 产物版本事件，不是 token 流**（事故：正文刷新挂在 token 级 entries
  // 上 + 1.5s 尾沿去抖，实测写盘 T+2.43s、可见 T+9.49s，滞后 7.06s，期间 77 次
  // token tick、0 次触发）。现在：主进程 fs.watch 提示 → fenced 读 + sha256 定版 →
  // `sparkii:event:artifact`（第一条立即发，同批 80ms 按 path 合并）→ 这里前沿响应。
  // `session.entries` 只再驱动聊天列，不再决定正文。
  //
  // F3（P1-10）：一次重读 = 1 次 project.json + 只重读**变了的那一章**。
  // project.json 单独变化（例如状态机自己回写）时只做轻量对账：不重读已有章节正文，
  // 新出现的章节文件由 `syncChaptersFromDisk` 的"基线里没有"分支补读。
  const reloadFromWorkspace = useCallback(async (
    hint: { files?: Set<string>; project?: boolean; requirements?: boolean } = {},
  ) => {
    if (!sessionId || view !== 'workbench') return;
    const guard = sessionLoadGuardRef.current;
    const isCurrent = () => mountedRef.current && guard.activeSessionId() === sessionId;
    if (!isCurrent()) return;
    try {
      // ① 一次 project.json 读（大纲/标题/进度的权威来源）。
      const read = await readProject(sessionId);
      if (!read || !isCurrent()) return;
      // ② 只重读被写过的章节；状态机与全文视图共用这一次读取。
      const p = await syncChaptersFromDisk(sessionId, read, hint.files ?? new Set<string>());
      if (!isCurrent()) return;
      // 要求清单只在产物事件点名它（或 project.json 变了，抽取回合会一起写）时重读。
      if (hint.requirements || hint.project) void refreshRequirements(sessionId);
      setActiveProject((prev) => {
        const same = prev && JSON.stringify({ ...prev, updatedAt: 0 }) === JSON.stringify({ ...p, updatedAt: 0 });
        return same ? prev : { ...p, workspacePath: prev?.workspacePath ?? p.workspacePath };
      });
      // 项目列表：只更新当前这一行，不 listChatSessions + 逐工作区重读（F3）。
      patchProjectRow(p);
      // 章节跟随：当前选中章节仍在 → 用同一批正文喂编辑器；大纲被整体重建 → 落到第一章。
      const currentCh = p.chapters.find((c) => c.id === activeChapterRef.current);
      const target = currentCh ?? p.chapters[0];
      if (!target?.file) {
        if (p.chapters.length === 0 && activeChapterRef.current !== null) {
          setActiveChapter(null);
          setChapterText('');
          markChapterDirty(false);
        }
        return;
      }
      // 正文来自本章刚读过的快照：不再单为编辑器多读一遍盘。
      const disk = chapterFileBasesRef.current?.get(target.file) ?? '';
      if (!currentCh) {
        setActiveChapter(target.id);
        localStorage.setItem(`bw:chapter:${p.id}`, target.id);
        chapterBaseRef.current = disk;
        markChapterDirty(false);
        setChapterText(disk);
        return;
      }
      // 用户正在手动编辑且未保存时，绝不覆盖编辑器内容。
      if (!chapterDirtyRef.current) {
        chapterBaseRef.current = disk;
        setChapterText(disk);
      }
    } catch (reason) {
      // 刷新失败要有归宿：已切走/卸载则静默丢弃，仍在当前视图则明确报错。
      if (!isCurrent()) return;
      notify(withDetail('工作台刷新失败，可稍后重试', describeFailure(reason)), 'error');
    }
  }, [sessionId, view, patchProjectRow, markChapterDirty, refreshRequirements, syncChaptersFromDisk, notify]);

  // P0：正文重读的触发源是产物版本事件（`batch` 单调递增）。没有任何 token 依赖：
  // 一个 token tick 都不发、只发一条产物事件，正文也必须更新；反之只发 token
  // （entries 变）不该再重读正文 —— 后者就是这条因果的逆否。
  const artifactPathKey = useMemo(() => {
    const paths = ['project.json'];
    for (const chapter of activeProject?.chapters ?? []) {
      if (chapter.file) paths.push(`output/manuscript/${chapter.file}`);
    }
    return paths.join('\n');
  }, [activeProject]);
  const artifactPaths = useMemo(() => artifactPathKey.split('\n'), [artifactPathKey]);
  const { batch: artifactBatch } = useArtifactVersions(sessionId, artifactPaths, activeProject?.workspacePath);
  const lastArtifactSeqRef = useRef(0);
  // P1b：图状态只吃 `kind:'pipeline'` 事件（不调 status 快照 API）。顶栏异常入口与
  // 正文里的图位共用同一份快照；WysiwygEditor 里也有一个订阅面（同一通道）。
  const figurePipeline = usePipelineState(sessionId, activeProject?.workspacePath);
  const figureFailures = useMemo(() => failedFigures(figurePipeline.tasks), [figurePipeline.tasks]);

  useEffect(() => {
    if (!artifactBatch) return;
    if (artifactBatch.seq <= lastArtifactSeqRef.current) return;
    lastArtifactSeqRef.current = artifactBatch.seq;
    if (!sessionId || view !== 'workbench') return;
    const files = new Set<string>();
    let project = false;
    let requirements = false;
    for (const change of artifactBatch.changes) {
      const path = change.path;
      // 忽略表与主进程共用同一份实现：`.tmp` / 点文件 / `output/versions/**`
      // 就算真漏进载荷也不驱动正文重读（版本快照本身就是高频写）。
      if (!isArtifactChangePath(path)) continue;
      if (path === PROJECT_FILE) project = true;
      else if (path.startsWith('output/manuscript/')) files.add(path.slice('output/manuscript/'.length));
      else if (path === 'input/requirements.json' || path === 'input/requirements.md') requirements = true;
    }
    // 图 / 素材 / 版本快照等产物不在正文重读的面里：不进这里就不做无谓的 IPC。
    if (!project && !requirements && files.size === 0) return;
    void reloadFromWorkspace({ files, project, requirements });
  }, [artifactBatch, sessionId, view, reloadFromWorkspace]);

  // New EMPTY conversation bound to the SAME fixed workspace (one-step binding,
  // §5.3). P9: no prompt is sent — the user decides what to write next.
  //
  // 一个项目里会有很多条对话（一条写一章 / 改一段 / 问一句），“新建对话”必须真的
  // 把聊天区换到新会话的空态上：建 → 切 → 对话记录重取（标题 / 高亮 / 排序）。
  // 切会话走 openConversation（壳层的 focusSession），等同点侧栏那一行 —— 只建不切是
  // 用户看到的“点了没反应”。
  const startNewConversation = useCallback(async () => {
    const workspacePath = activeProject?.workspacePath;
    if (!workspacePath) return;
    try {
      const res = await api().createSession({
        profileId: AGENT_ID,
        workspacePath,
        workspaceKind: 'auto',
      } as never) as PromptResult;
      if (res?.sessionId) {
        // 新会话在 DB 里已经存在（includeEmpty 能看到它），但目录不会自己刷新：
        // 不主动重取，用户点「新建对话」后左栏要等到第一条消息落盘才多出一行，
        // 中间那段时间看上去就是“点了没反应”。先重取（新行立即出现），再切过去高亮。
        await loadProjectSessions(workspacePath);
        openConversation(res.sessionId);
        notify('已新建对话', 'info');
        return;
      }
      // 主进程拒绝时回来的是 { ok:false, error:{ code, message } }，不是字符串；
      // 直接把对象塞进状态栏会渲染成 [object Object]（甚至报错），所以先拆出来。
      notify(errorText(res?.error) ?? '创建会话失败', 'error');
    } catch (e) {
      // 没有 try/catch 时 IPC 拒绝 / 并发超限会变成无人处理的 promise rejection：
      // 用户点了「＋」什么都不发生，连一句为什么都没有。
      notify(`新建对话失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [activeProject, openConversation, notify, loadProjectSessions]);

  // P10 — change the project's storage location (setup only). The whole
  // workspace is relocated by the platform (sessionId unchanged). Order is
  // critical: relocate FIRST (updates session records), THEN write project.json
  // — otherwise P1 would write project.json back into the OLD directory (F1).
  const changeStorageLocation = useCallback(async () => {
    if (!sessionId || !activeProject) return;
    // 包内守卫：写作后锁定「存放位置」（高风险搬目录），与知识库生命周期分离。
    if (activeProject.status !== 'setup') {
      setStatus('开始写作后不可更改存放位置');
      return;
    }
    const sparkii = api();
    try {
      setStatus('正在搬迁工作区…');
      const parent = activeProject.workspacePath.replace(/[\\/][^\\/]+$/, '');
      const picked = await sparkii.chooseWorkspace?.({ defaultPath: parent });
      const newPath = picked?.path;
      if (!newPath) { setStatus('已取消'); return; }
      const r = await sparkii.relocateWorkspace(sessionId, newPath);
      if (!r.ok) {
        const suffix = r.keptBothCopies ? '（已保留两份副本，旧目录仍可用）' : '';
        notify(`搬迁失败：${r.code} · ${r.reason}${suffix}`, 'error');
        return;
      }
      const updated = { ...activeProject, workspacePath: r.workspacePath };
      setActiveProject(updated);
      await writeProject(sessionId, updated);
      await refreshProjects();
      setStatus(`工作区已搬到：${r.workspacePath}`);
    } catch (e) {
      notify(`搬迁失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [sessionId, activeProject, refreshProjects]);

  const copyWorkspacePath = useCallback(async () => {
    const path = activeProject?.workspacePath;
    if (!path) return;
    try {
      await navigator.clipboard?.writeText(path);
      setStatus('工作区路径已复制');
    } catch {
      notify('复制失败，请手动选择路径', 'error');
    }
  }, [activeProject?.workspacePath]);

  const persistWorkspaceFiles = useCallback(async (
    files: Array<{ name: string; bytes: ArrayBuffer }>,
    targetDir: string,
  ) => {
    if (!sessionId || files.length === 0) return;
    const sparkii = api();
    // '' / '.' means the workspace ROOT. Blank tree areas drop there; only the
    // explicit “＋ 导入文件” button defaults to project-private input/.
    const dir = targetDir === '.' || targetDir === '' ? '' : (targetDir || 'input');
    if (dir === 'input') {
      // 导入即解析（B1）：原件写进 input/，解析出的正文落成 input/<原名>.md 并进索引，
      // 这样 knowledge.search / 资料检索能命中招标文件里的条款。
      try {
        setStatus('正在导入并解析文件…');
        const outcome = await importMaterialFiles(sparkii, {
          sessionId,
          workspacePath: activeProject?.workspacePath ?? null,
          files,
        });
        if (outcome.saved.length === 0) {
          setStatus(outcome.notices[0] ?? '导入失败');
          return;
        }
        if (outcome.materials.length > 0) setSetupMaterials(outcome.materials);
        void loadWorkspaceEntries('input');
        setSelectedWorkspaceFile(outcome.lastRel);
        const imported = outcome.saved.length === 1
          ? `已导入：${outcome.saved[0]}`
          : `已导入 ${outcome.saved.length} 个文件：${outcome.saved.join('、')}`;
        setStatus([imported, ...outcome.notices].join(' '));
      } catch (e) {
        setStatus(`导入失败：${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }
    const listPath = dir || '.';
    const saved: string[] = [];
    let lastRel = '';
    try {
      for (const file of files) {
        const safe = file.name.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_') || 'imported';
        const before = await sparkii.workspaceList?.({ sessionId, path: listPath });
        const existing = new Set(before?.ok && Array.isArray(before.entries) ? before.entries : []);
        let name = safe;
        const dot = safe.lastIndexOf('.');
        const stem = dot > 0 ? safe.slice(0, dot) : safe;
        const ext = dot > 0 ? safe.slice(dot) : '';
        for (let n = 2; existing.has(name); n += 1) name = `${stem}_${n}${ext}`;
        const rel = dir ? `${dir}/${name}` : name;
        const written = await sparkii.workspaceWriteBytes({
          sessionId,
          path: rel,
          bytesBase64: arrayBufferToBase64(file.bytes),
        });
        if (!written.ok) {
          notify(`导入失败：${name} · ${written.code} · ${written.reason}`, 'error');
          continue;
        }
        saved.push(name);
        lastRel = rel;
      }
      if (saved.length === 0) return;
      void loadWorkspaceEntries(dir);
      setSelectedWorkspaceFile(lastRel);
      setStatus(saved.length === 1 ? `已导入：${saved[0]}` : `已导入 ${saved.length} 个文件：${saved.join('、')}`);
    } catch (e) {
      notify(`导入失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [sessionId, loadWorkspaceEntries, activeProject?.workspacePath]);

  // Any phase can import project-private material into input/. PDF/Word/Excel go
  // through the same parse channel as `document.read` (see material-import.ts):
  // original bytes stay put, parsed text lands as `input/<原名>.md` and is indexed.
  const importWorkspaceFile = useCallback(async () => {
    if (!sessionId) return;
    const sparkii = api();
    try {
      const picked = await sparkii.chooseDocument?.({
        extensions: ['pdf', 'docx', 'xlsx', 'txt', 'md', 'jpg', 'jpeg', 'png'],
      });
      const sourcePath = picked?.path;
      if (!sourcePath) return;
      setStatus('正在导入文件…');
      const bytes = await sparkii.readDocumentBytes?.(sourcePath, sessionId);
      if (!bytes || 'error' in bytes) {
        const reason = documentErrorMessage(String(bytes?.error ?? 'unsupported')) ?? String(bytes?.error ?? 'unsupported');
        notify(`导入失败：无法读取该文件（${reason}）`, 'error');
        return;
      }
      const name = bytes.fileName || sourcePath.split(/[\\/]/).pop() || 'imported';
      await persistWorkspaceFiles([{ name, bytes: bytes.bytes }], 'input');
    } catch (e) {
      notify(`导入失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [sessionId, persistWorkspaceFiles]);

  const importDroppedFiles = useCallback(async (
    files: FileList | File[],
    targetDir: string,
  ) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setStatus('正在导入拖入的文件…');
    const payload: Array<{ name: string; bytes: ArrayBuffer }> = [];
    for (const file of list) {
      if (file.size > MAX_IMPORT_BYTES) {
        notify(`导入失败：${file.name} 超过 40 MB 限制`, 'error');
        return;
      }
      payload.push({ name: file.name, bytes: await file.arrayBuffer() });
    }
    await persistWorkspaceFiles(payload, targetDir);
  }, [persistWorkspaceFiles]);

  const toggleWorkspaceNode = useCallback((path: string) => {
    const next = !wsExpanded[path];
    setWsExpanded((prev) => ({ ...prev, [path]: next }));
    if (next) void loadWorkspaceEntries(path);
  }, [wsExpanded, loadWorkspaceEntries]);

  const renderWorkspaceTree = (parent: string, depth: number): ReactNode => {
    const names = wsEntries[parent] ?? [];
    return names.map((name) => {
      const path = parent ? `${parent}/${name}` : name;
      const isDir = !name.includes('.');
      const expanded = Boolean(wsExpanded[path]);
      const selected = selectedWorkspaceFile === path;
      // 导出的素材占位图（`pending-*.png`）就地标一行：它不是用户的图，
      // 双击预览能看，但该换的是素材本体（导出后在 Word 里换）。
      const pendingFigure = !isDir && isPendingFigureFile(name);
      return (
        <div key={path} className="bw-ws-tree-node">
          <button
            type="button"
            className={`bw-ws-tree-row${selected ? ' selected' : ''}${dropTarget === path ? ' drop-target' : ''}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            title={isDir
              ? `拖入文件到 ${path}/`
              : pendingFigure
                ? `${path}（素材占位图：导出时按当前素材名称重画，导出后可在 Word 里双击替换）`
                : path}
            onClick={() => isDir ? toggleWorkspaceNode(path) : setSelectedWorkspaceFile(path)}
            onDragOver={(e) => {
              if (!isDir) return;
              e.preventDefault();
              e.stopPropagation();
              setDropTarget(path);
            }}
            onDrop={(e) => {
              if (!isDir) return;
              e.preventDefault();
              e.stopPropagation();
              setDropTarget(null);
              void importDroppedFiles(e.dataTransfer.files, path);
            }}
          >
            {isDir
              ? <span className={`bw-ws-caret${expanded ? ' open' : ''}`}>▶</span>
              : <span className="bw-ws-file-dot">·</span>}
            <span>{name}</span>
            {pendingFigure && (
              <span className="bw-ws-pending-tag" data-testid="ws-pending-figure">素材占位</span>
            )}
          </button>
          {isDir && expanded && (
            <div className="bw-ws-tree-children">{renderWorkspaceTree(path, depth + 1)}</div>
          )}
        </div>
      );
    });
  };

  // WP3 — commit the in-popover knowledge draft. Two independent channels:
  // (1) setSessionKnowledge → session-level RAG retrieval (in-memory binding);
  // (2) writeProject.knowledgeBases → durable per-project truth (survives restart).
  // T1 input/ index is untouched — knowledge base change never rebuilds it.
  const applyKnowledgeBinding = useCallback(async () => {
    if (!sessionId || !activeProject) return;
    const sparkii = api();
    const datasetIds = [...kbDraftIds];
    const knowledgeBases = datasetIds.map((id) => ({
      datasetId: id,
      name: ragDatasets.find((d) => d.id === id)?.name ?? id,
    }));
    try {
      const r = await sparkii.setSessionKnowledge?.(sessionId, { mode: 'ids', datasetIds });
      if (r && r.ok === false) { notify(`知识库绑定失败：${r.error ?? '未知错误'}`, 'error'); return; }
      // F8 — 多 session 共享 workspacePath：把绑定同步到所有共享会话，
      // 否则其他窗口/会话的检索仍用旧绑定。project.json 已是共享真相源。
      for (const s of projectSessions) {
        if (s.id !== sessionId) {
          await sparkii.setSessionKnowledge?.(s.id, { mode: 'ids', datasetIds });
        }
      }
      const updated = { ...activeProject, knowledgeBases };
      setActiveProject(updated);
      await writeProject(sessionId, updated);
      await refreshProjects();
      setKbPopoverOpen(false);
      setStatus(datasetIds.length ? `已绑定 ${datasetIds.length} 个知识库` : '已清空知识库绑定');
    } catch (e) {
      notify(`知识库绑定失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [sessionId, activeProject, kbDraftIds, ragDatasets, projectSessions, refreshProjects]);

  const cancelKnowledgeDraft = useCallback(() => {
    setKbDraftIds(activeProject?.knowledgeBases.map((k) => k.datasetId) ?? []);
    setKbPopoverOpen(false);
  }, [activeProject]);

  const openKnowledgePopover = useCallback(() => {
    setKbDraftIds(activeProject?.knowledgeBases.map((k) => k.datasetId) ?? []);
    setKbPopoverOpen((v) => !v);
  }, [activeProject]);

  // §9.2 step 2 — upload project-private material (line two). The bytes are staged
  // here and written + parsed at 创建 time (导入即解析, 见 material-import.ts)：
  // 招标文件不能以占位字符串的形式存成空文件，否则第一步就断了。
  const addMaterial = useCallback(async () => {
    const sparkii = api();
    try {
      const picked = await sparkii.chooseDocument?.();
      const path = picked?.path;
      if (!path) return;
      const bytes = await sparkii.readDocumentBytes?.(path, null);
      if (!bytes || 'error' in bytes || !bytes.bytes) {
        const errCode = String((bytes as { error?: string } | undefined)?.error ?? 'unsupported');
        setStatus(`添加资料失败：无法读取文件（${documentErrorMessage(errCode) ?? errCode}）`);
        return;
      }
      const name = bytes.fileName || path.split(/[\\/]/).pop() || '导入的资料';
      setDraftMaterials((prev) => [...prev, { name, bytes: bytes.bytes }]);
      setStatus(`已暂存资料：${name}（创建项目时自动解析）`);
    } catch {
      notify('添加资料失败', 'error');
    }
  }, []);

  const toggleDataset = useCallback((id: string) => {
    setDraftDatasetIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  }, []);

  // 准备阶段（P9）尚未开始写作：阻止 composer 发送，给出与旧版一致引导。
  // StandardChatSurface 会把该拒绝上报到错误提示，同时保留聊天区其余机制。
  const guardSetupSend = useCallback(async () => {
    if (activeProject?.status === 'setup') {
      setStatus('请先在上方补充信息并点击「确认信息，开始写作」');
      throw new Error('请先在上方补充信息并点击「确认信息，开始写作」');
    }
  }, [activeProject?.status]);

  // ── Setup phase (P9) ────────────────────────────────────────────────────
  // All of the following run BEFORE any LLM turn. They only touch workspace
  // files through the fenced P1 IPC + rebuild the project-local index.

  /** Add a reference file to input/ during setup (no LLM involved). */
  const addSetupMaterial = useCallback(async () => {
    if (!sessionId) return;
    const sparkii = api();
    try {
      const picked = await sparkii.chooseDocument?.();
      const path = picked?.path;
      if (!path) return;
      setStatus('正在导入并解析资料…');
      const bytes = await sparkii.readDocumentBytes?.(path, sessionId);
      if (!bytes || 'error' in bytes || !bytes.bytes) {
        const errCode = String((bytes as { error?: string } | undefined)?.error ?? 'unsupported');
        setStatus(`添加资料失败：无法读取文件（${documentErrorMessage(errCode) ?? errCode}）`);
        return;
      }
      const name = bytes.fileName || path.split(/[\\/]/).pop() || '导入的资料';
      const outcome = await importMaterialFiles(sparkii, {
        sessionId,
        workspacePath: activeProject?.workspacePath ?? null,
        files: [{ name, bytes: bytes.bytes }],
      });
      if (outcome.saved.length === 0) {
        setStatus(outcome.notices[0] ?? '添加资料失败');
        return;
      }
      if (outcome.materials.length > 0) setSetupMaterials(outcome.materials);
      setStatus([`已添加资料：${outcome.saved.join('、')}`, ...outcome.notices].join(' '));
    } catch (e) {
      notify(`添加资料失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [sessionId, activeProject?.workspacePath]);

  /**
   * Persist everything the user prepared (requirements + basic info), flip the
   * project to 'drafting', then dispatch the FIRST prompt. This is the single
   * moment the LLM starts writing — and it is now an explicit user action.
   */
  const confirmStartWriting = useCallback(async () => {
    if (!sessionId || !activeProject || activeProject.status !== 'setup') return;
    setConfirming(true);
    try {
      const sparkii = api();
      // Requirements line two: persist into input/ so every future empty
      // session can load it, and include it in the retrieval index.
      const req = setupReq.trim();
      if (req) {
        await sparkii.workspaceWrite({ sessionId, path: 'input/requirements.md', content: req });
        const { docs } = await loadMaterialDocs(sessionId);
        docs['input/requirements.md'] = req;
        await buildIndex(sessionId, docs);
      }
      const started: ProjectFile = {
        ...activeProject,
        client: setupBasic.client.trim() || activeProject.client,
        deadline: setupBasic.deadline.trim() || activeProject.deadline,
        projectCode: setupBasic.projectCode.trim() || activeProject.projectCode,
        template: setupBasic.template.trim() || activeProject.template,
        status: 'drafting',
        updatedAt: Date.now(),
      };
      await writeProject(sessionId, started);
      setActiveProject(started);
      await refreshProjects();

      // Compose the first prompt from the actual workspace listing (never a
      // guessed fixed file list). workspaceList failure degrades to a fixed
      // "use ls" instruction; it must never block or invent files.
      const listing = await collectWorkspaceListing(sparkii, sessionId);
      const firstPrompt = buildStartWritingPrompt({
        projectName: started.name,
        client: started.client,
        deadline: started.deadline,
        projectCode: started.projectCode,
        template: started.template,
        knowledgeBaseNames: started.knowledgeBases.map((k) => k.name),
        setupReq: req,
        listing,
      });
      const res = await sparkii.promptSession(sessionId, firstPrompt, undefined, undefined, {
        allowDegradedKnowledge: true,
      } as never) as PromptResult;
      if (res?.ok === false) setStatus(res.error ?? '开始写作失败');
      else setStatus('已开始协作写作');
    } catch (e) {
      notify(`开始写作失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setConfirming(false);
    }
  }, [sessionId, activeProject, setupReq, setupMaterials, setupBasic, refreshProjects]);

  /** Wizard step guard: step 1 requires a project name (inline error, not a status-bar line). */
  const nextWizardStep = useCallback(() => {
    if (!draftName.trim()) {
      setWizardError('请填写项目名称后再继续');
      return;
    }
    setWizardError('');
    setWizardStep((s) => (s + 1) as 2 | 3);
  }, [draftName]);

  const createProject = useCallback(async () => {
    const name = draftName.trim();
    if (!name) {
      setWizardStep(1);
      setWizardError('请填写项目名称后再继续');
      return;
    }
    setWizardError('');
    const sparkii = api();
    try {
      const { workspacePath } = await sparkii.allocateAutoWorkspace(AGENT_ID);
      // P9: create an EMPTY session bound to the fixed project workspace. No
      // prompt is sent — creating a project does NOT start writing. The user
      // first reviews/adds materials + requirements, then clicks 开始写作.
      const res = await sparkii.createSession({
        profileId: AGENT_ID,
        workspacePath,
        workspaceKind: 'auto',
      } as never) as PromptResult;
      const newSessionId = res.sessionId;
      if (!newSessionId) { notify(errorText(res.error) ?? '创建会话失败', 'error'); return; }
      // §6.1 line one — persist selected knowledge bases into project.json.
      const selectedKb = ragDatasets
        .filter((d) => draftDatasetIds.includes(d.id))
        .map((d) => ({ datasetId: d.id, name: d.name }));
      const project = newProject({ id: `bid-${Date.now()}`, name, workspacePath, knowledgeBases: selectedKb });
      // Skeleton first (chapter files live under output/manuscript), then the
      // six independent file writes in parallel — each still goes through the
      // same fenced P1 IPC with its own admission + audit.
      await ensureSkeleton(newSessionId);
      await Promise.all([
        writeProject(newSessionId, project),
        ...project.chapters
          .filter((ch) => Boolean(ch.file))
          .map((ch) => writeChapter(newSessionId, ch.file!, `# ${ch.title}\n\n`)),
      ]);
      // Global chat history scans Pi files, which may not exist before the first
      // message. Naming the session now both labels it and makes it discoverable.
      try { await sparkii.setChatTitle?.(newSessionId, name, 'agent'); } catch { /* keep project */ }
      // §6.2 line two — persist uploaded material into input/ + build the T1 index.
      // 导入即解析：原件写进 input/，解析出的正文落成 `input/<原名>.md` 并进索引。
      let materialNotices: string[] = [];
      if (draftMaterials.length) {
        const materialOutcome = await importMaterialFiles(sparkii, {
          sessionId: newSessionId,
          workspacePath,
          files: draftMaterials,
        });
        materialNotices = materialOutcome.notices;
      }
      // Bind the session to the selected knowledge bases (line one). Best effort:
      // a RAG outage must not block project creation (§15).
      if (draftDatasetIds.length) {
        try {
          await sparkii.setSessionKnowledge?.(newSessionId, { mode: 'ids', datasetIds: draftDatasetIds });
        } catch { /* keep project; knowledge line can be rebound later */ }
      }
      setWizardOpen(false);
      setWizardStep(1);
      setDraftName('');
      setDraftMaterials([]);
      setDraftDatasetIds([]);
      await refreshProjects();
      const noticeText = ['项目已创建 · 请先补充信息，确认后再开始写作', ...materialNotices].join(' ');
      pendingSessionNoticeRef.current = { sessionId: newSessionId, text: noticeText };
      openConversation(newSessionId);
      notify(noticeText, 'info');
    } catch (e) {
      notify(`创建失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [draftName, draftMaterials, draftDatasetIds, ragDatasets, refreshProjects, openConversation, notify]);

  const openProject = useCallback(async (
    p: ProjectFile,
    options?: { chapterId?: string | null; workspaceOpen?: boolean },
  ) => {
    const sparkii = api();
    leaveProjectView();
    // 列表页的「继续写作 / 进度」先钉住落点：workbench 恢复章节读的就是这个键。
    if (options?.chapterId) localStorage.setItem(`bw:chapter:${p.id}`, options.chapterId);
    try {
      // Find or create a session bound to this project's workspace.
      const rows = (await sparkii.listChatSessions?.(AGENT_ID, { includeEmpty: true })) as SessionMeta[] | undefined;
      const match = (rows ?? []).find((r) => r.workspacePath === p.workspacePath);
      if (match) {
        openConversation(match.id);
      } else {
        // P9 — open with an empty session; no implicit writing prompt.
        const res = await sparkii.createSession({
          profileId: AGENT_ID,
          workspacePath: p.workspacePath,
          workspaceKind: 'auto',
        } as never) as PromptResult;
        if (res.sessionId) {
          // B2 — createSession 只建 record/槽位，不会建目录骨架；不补这一步，
          // 后续 workspaceRead/Write 会报 WORKSPACE_NOT_CREATED。与 createProject 对齐。
          await ensureSkeleton(res.sessionId);
          openConversation(res.sessionId);
        } else notify(errorText(res.error) ?? '打开会话失败', 'error');
      }
      setActiveProject(p);
      setView('workbench');
      if (options?.chapterId) {
        setActiveChapter(options.chapterId);
        setFocusedChapterId(options.chapterId);
        setScrollTarget({ chapterId: options.chapterId, nonce: Date.now() });
      }
      // 「打开工作区」直接开抽屉（复用现有工作区抽屉，不另造文件管理器）。
      if (options?.workspaceOpen) setWorkspaceDrawerOpen(true);
    } catch (e) {
      notify(`打开失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [openConversation, notify, leaveProjectView]);

  const claimProjectsFromUnclaimed = useCallback(async (targets: Array<{ project: ProjectFile; sessionId: string }>): Promise<ProjectClaimBatchResult> => {
    const sparkii = api();
    const empty: ProjectClaimBatchResult = {
      ok: false, code: 'CLAIM_FAILED', message: '当前版本不支持认领', succeeded: [], conflicts: [], failed: [],
    };
    if (typeof sparkii.projectClaim !== 'function') return empty;
    const items = targets.filter((entry) => entry.sessionId).map((entry) => ({ sessionId: entry.sessionId, projectId: entry.project.id }));
    const result = await sparkii.projectClaim({ items });
    if (result.succeeded.length > 0) {
      const succeededSessions = new Set(result.succeeded.map((entry) => entry.sessionId));
      for (const target of targets) {
        if (succeededSessions.has(target.sessionId)) {
          forgetCachedProject(target.project, undefined, accountScopeId);
        }
      }
      clearProjectListCacheForAccount(accountScopeId);
      await refreshProjects({ force: true });
    }
    return result;
  }, [accountScopeId, refreshProjects]);

  const precheckProjectClaim = useCallback(async (targets: Array<{ project: ProjectFile; sessionId: string }>): Promise<ProjectClaimPrecheckResult> => {
    const sparkii = api();
    if (typeof sparkii.projectClaimPrecheck !== 'function') {
      return { ok: false, code: 'CLAIM_FAILED', message: '当前版本不支持认领', conflicts: [] };
    }
    return sparkii.projectClaimPrecheck({
      items: targets.filter((entry) => entry.sessionId).map((entry) => ({ sessionId: entry.sessionId, projectId: entry.project.id })),
    });
  }, []);

  const openClaimConflict = useCallback(async (conflict: ProjectClaimConflictInfo) => {
    const found = visibleProjects.find((project) => (
      (conflict.existingProjectId && project.id === conflict.existingProjectId)
      || (conflict.existingSessionId && workspaceSessions[project.workspacePath] === conflict.existingSessionId)
    ));
    if (found) {
      await openProject(found);
      return;
    }
    if (conflict.existingSessionId) {
      await api().openAgentSession?.('bid-writing', conflict.existingSessionId);
    }
  }, [openProject, visibleProjects, workspaceSessions]);

  const unclaimedEntries = useMemo(
    () => unclaimedProjects
      .map((project) => ({ project, sessionId: workspaceSessions[project.workspacePath] ?? '' }))
      .filter((entry) => entry.sessionId),
    [unclaimedProjects, workspaceSessions],
  );

  /**
   * 列表页导出：复用工作台同一条 `compileDocx` 路径，但按**项目自己的工作区**读正文。
   * 进行中禁用按钮防重复点击；成功后给出产物位置（output/final/..）+ 「打开工作区」。
   */
  const exportProjectFromList = useCallback(async (p: ProjectFile) => {
    if (listExportRef.current) return;
    if (!canExportProject(p, projectAccount)) {
      notify('这个项目不属于当前账号，不能从这里导出', 'error');
      return;
    }
    const sid = workspaceSessions[p.workspacePath] ?? (activeProject?.id === p.id ? sessionId : null);
    if (!sid) {
      notify('找不到该项目的工作区会话，请先打开项目再导出', 'error');
      return;
    }
    const epoch = exportEpochRef.current;
    const runId = exportSeqRef.current + 1;
    exportSeqRef.current = runId;
    listExportRef.current = { runId, projectId: p.id, epoch };
    const isCurrent = () => (
      listExportRef.current?.runId === runId
      && exportEpochRef.current === epoch
    );
    setExportingId(p.id);
    setLastExport(null);
    let summaryFailure = '';
    try {
      // 一个正文文件只读一次、只出一个章节：多个大纲条目共用同一个 `.md` 时，
      // 按条目循环读整篇会把同一份正文导出 N 次（真机验收的 29 页里约 20 页重复）。
      const built = await buildExportChapters(
        p.chapters,
        (file) => readChapter(sid, file),
        // 管线状态只属于当前打开的项目；列表页导出别的项目时只靠编译闸门兜底。
        p.id === activeProject?.id ? { hasBytes: pipelineFigureHasBytes(figurePipeline.tasks) } : {},
      );
      // 体检摘要落进项目内只读文件（与 requirements-summary 同风格；写失败不影响导出但要有反馈）。
      const summaryWritten = await writeManuscriptHealthSummary(sid, built.findings);
      summaryFailure = summaryWritten ? '' : `；${HEALTH_SUMMARY_WRITE_FAILED}`;
      if (!isCurrent()) return;
      const outPath = 'output/final/投标文件.docx';
      // 体检**不阻断**导出（稿子照出），唯一例外：残留占位语法 / 缺字节的图。
      const blocked = blockingFindings(built.findings);
      if (blocked.length) {
        // 阻断项按类点名（残留占位语法 / 空章节 / 未出图），不写「有 N 处必须先处理」。
        const gate = describeBlockedFindings(blocked);
        notify(`${gate.message}${summaryFailure}`, 'error');
        setExportGate({ title: gate.title, payload: gate.payload });
        return;
      }
      // I8：导出携带期望版本；编译期一变就失败（不静默用旧字节）。
      const versionsApi = api().artifactsVersions;
      const imageVersions = typeof versionsApi === 'function'
        ? await versionsApi({ sessionId: sid, paths: built.imageRefs.map(imageWorkspacePath) })
        : {};
      if (!isCurrent()) return;
      const r = await api().compileDocx({
        sessionId: sid,
        outPath,
        title: p.name,
        chapters: built.chapters,
        images: built.imageRefs,
        imageVersions,
        cover: { projectCode: p.projectCode },
        // 空章（只有标题）与「编译期发现的空章」同一套闸门：界面上被跳过的也要拦。
        emptyChapters: built.emptyChapters,
      });
      if (!isCurrent()) return;
      if (!r.ok) {
        const gate = describeExportBlock(r, built.chapters);
        if (gate) {
          notify(`${gate.message}${summaryFailure}`, 'error');
          setExportGate({ title: gate.title, payload: gate.payload });
          return;
        }
        const reason = (r as { reason?: string }).reason ?? '文档转换失败';
        notify(`导出失败：${reason}${summaryFailure}`, 'error');
        return;
      }
      // 已导出不是终态：只翻状态，项目继续可编辑，列表行改显「继续编辑 / 再次导出」。
      await writeProject(sid, { ...p, status: 'exported' });
      if (!isCurrent()) return;
      // 导出体检 = docx 编译报的（编号/引用）+ 数据图来源体检（管线快照，不再读文件）。
      const warnings = [
        ...built.warnings,
        ...((r as { warnings?: string[] }).warnings ?? []),
        ...figureSourceWarnings(p.id === activeProject?.id ? figurePipeline.tasks : new Map()),
      ];
      setExportMaterials(((r as { materials?: PendingMaterialItem[] }).materials) ?? []);
      setLastExport({
        projectId: p.id,
        path: outPath,
        warnings,
        findings: built.findings,
        ...(((r as { format?: CompileFormatSummary }).format) ? { format: (r as { format?: CompileFormatSummary }).format } : {}),
      });
      notify((warnings.length > 0 ? `已导出到「${outPath}」，${warnings.length} 条提示` : `已导出到「${outPath}」`) + summaryFailure,
        summaryFailure ? 'error' : 'ok');
      await refreshProjects();
    } catch (e) {
      if (isCurrent()) notify(`导出失败：${e instanceof Error ? e.message : String(e)}${summaryFailure}`, 'error');
    } finally {
      if (listExportRef.current?.runId === runId) {
        listExportRef.current = null;
        setExportingId(null);
      }
    }
  }, [workspaceSessions, activeProject?.id, sessionId, notify, refreshProjects, figurePipeline.tasks, projectAccount]);

  const copyProjectPath = useCallback(async (p: ProjectFile) => {
    try {
      await navigator.clipboard?.writeText(p.workspacePath);
      notify('工作区路径已复制', 'ok');
    } catch {
      notify('复制失败，请手动选择路径', 'error');
    }
  }, [notify]);

  /** 「开始核对」不在这里调模型：打开项目让智能体跑漏项自检，结果由工作台落成摘要。 */
  const startRequirementCheck = useCallback(async (p: ProjectFile) => {
    await openProject(p);
    notify('在工作台让智能体运行「漏项自检」，列表会读取核对摘要', 'info');
  }, [openProject, notify]);

  const saveChapter = useCallback(async () => {
    if (!sessionId || !activeProject || !activeChapter) return;
    const ch = activeProject.chapters.find((c) => c.id === activeChapter);
    if (!ch?.file) return;
    // Snapshot current on-disk content before overwriting (differential + dedup).
    const onDisk = await readChapter(sessionId, ch.file);
    // S1 (P1-17)：快照结果单独记账——失败时正文照常写，但绝不宣称「已生成版本快照」。
    let snapshotAttempt: SnapshotAttempt = 'skipped';
    if (onDisk && onDisk !== chapterText) {
      const meta = await snapshot(sessionId, { [ch.file]: onDisk }, `编辑前 · ${ch.title}`);
      snapshotAttempt = meta ? 'created' : 'failed';
      // 留一份可重试的归档内容：磁盘已被新正文覆盖，重试只能靠内存里这份旧内容。
      if (!meta) setSnapshotRetry({ sessionId, file: ch.file, title: ch.title, content: onDisk, note: `编辑前 · ${ch.title}` });
    }
    const ok = await writeChapter(sessionId, ch.file, chapterText);
    if (ok) {
      chapterBaseRef.current = chapterText;
      markChapterDirty(false);
      clearChapterDraft(activeProject.id, activeChapter);
      setDraftChapterIds(listDraftChapterIds(activeProject.id));
      setFullChapters((prev) => prev.map((d) => d.chapterId === activeChapter ? { ...d, markdown: chapterText } : d));
      const vIndex = await loadVersionIndex(sessionId);
      const project = {
        ...activeProject,
        // ③ 人在编辑器里改过并保存 → 草稿。
        // 定稿/待复核被改写同样回退：正文已不再是被审过的那份。
        chapters: setChapterStatus(activeProject.chapters, [activeChapter], 'draft'),
        version: vIndex.length ? Math.max(...vIndex.map((v) => v.version)) : activeProject.version,
      };
      await writeProject(sessionId, project);
      setActiveProject(project);
    }
    const outcome = describeSaveOutcome({ wrote: ok, snapshot: snapshotAttempt });
    notify(outcome.text, outcome.tone);
  }, [sessionId, activeProject, activeChapter, chapterText, markChapterDirty, notify]);

  /** S1：快照失败后的补做——正文已经在盘上，这里只重写 output/versions 那一份归档。 */
  const retrySnapshot = useCallback(async () => {
    const pending = snapshotRetry;
    if (!pending) return;
    const meta = await snapshot(pending.sessionId, { [pending.file]: pending.content }, pending.note);
    if (!meta) {
      notify('版本快照仍未生成：工作区可能只读或被占用，稍后再试', 'error');
      return;
    }
    setSnapshotRetry(null);
    // 版本号跟索引走（面板/列表读的都是 output/versions/index.json）。
    if (pending.sessionId === sessionId && activeProject) {
      const vIndex = await loadVersionIndex(pending.sessionId);
      setActiveProject({
        ...activeProject,
        version: vIndex.length ? Math.max(...vIndex.map((v) => v.version)) : activeProject.version,
      });
    }
    notify(`已补生成版本快照 v${meta.version}`, 'ok');
  }, [snapshotRetry, sessionId, activeProject, notify]);

  const conversation = useMemo(
    () => session.entries.map((e, i) => {
      const role = (e as { role?: string }).role;
      // B3 — tool-deny entries carry no text/content; surface the ruleId/code
      // (e.g. TASK_REVOKED) so a failed workspace op can be located from chat.
      const text = sessionText(e) || toolDenyLabel(e);
      return { key: i, role: role === 'user' ? 'user' : 'assistant', text };
    }).filter((e) => e.text.trim().length > 0),
    [session.entries],
  );

  // Detect a block-scoped AI patch in the latest assistant turn.
  const aiPatch = useMemo(() => {
    for (let i = conversation.length - 1; i >= 0; i--) {
      const patch = patchTailOf(conversation[i].text);
      if (patch) return patch;
    }
    return '';
  }, [conversation]);

  /** 补丁要落进哪一章：块归属校验的比对基准（文件 + 章名，只用于报错文案）。 */
  const patchTarget = useMemo(() => {
    const chapter = activeProject?.chapters.find((c) => c.id === activeChapter);
    return {
      file: String(chapter?.file ?? '').trim(),
      chapterId: activeChapter,
      title: String(chapter?.title ?? ''),
    };
  }, [activeProject, activeChapter]);

  // Apply the AI patch with a three-way merge against the latest version baseline.
  const applyAiPatch = useCallback(async () => {
    if (!sessionId || !activeProject || !activeChapter || !aiPatch) return;
    const ch = activeProject.chapters.find((c) => c.id === activeChapter);
    if (!ch?.file) return;
    // P0：块 id 写着它属于哪一节，补丁**只能**落进那一节的正文文件。归属不符
    // （或核不出来）则一块都不写盘，并把「哪块、属于哪章、当前是哪章」说清楚——
    // 静默丢弃会让用户以为已经改好了，而对话总结被合进 8.14 正是这么进的 PDF。
    const ownership = checkPatchOwnership(aiPatch, activeProject.chapters, {
      file: ch.file,
      chapterId: activeChapter,
      title: ch.title,
    });
    if (ownership.rejected.length || ownership.unresolved.length) {
      const message = patchRejectionMessage(ownership, { file: ch.file, chapterId: activeChapter, title: ch.title });
      setStatus(message);
      setStatusTone('error');
      notify(message, 'error');
      return;
    }
    const current = await readChapter(sessionId, ch.file);
    const vIndex = await loadVersionIndex(sessionId);
    const baseVersion = vIndex.length ? vIndex[vIndex.length - 1].version : 0;
    const base = baseVersion > 0 ? (await restoreFile(sessionId, baseVersion, ch.file)) ?? '' : '';
    const result = threeWayMerge(base, current, aiPatch);
    if (result.conflicts.length) {
      setStatus(`检测到冲突（块 ${result.conflicts.join(', ')}）：已保留双方，请手动裁决`);
    }
    if (result.applied.length || result.conflicts.length) {
      // S1：合并路径同样不能宣称快照已生成——分开记账，失败时留重试入口。
      const snap = await snapshot(sessionId, { [ch.file]: current }, `合并前 · ${ch.title}`);
      if (!snap) setSnapshotRetry({ sessionId, file: ch.file, title: ch.title, content: current, note: `合并前 · ${ch.title}` });
      const ok = await writeChapter(sessionId, ch.file, result.merged);
      setChapterText(result.merged);
      setFullChapters((prev) => prev.map((d) => d.chapterId === activeChapter ? { ...d, markdown: result.merged } : d));
      chapterBaseRef.current = result.merged;
      markChapterDirty(false);
      clearChapterDraft(activeProject.id, activeChapter);
      setDraftChapterIds(listDraftChapterIds(activeProject.id));
      const mergeText = ok && !snap ? `已应用补丁（${result.applied.length} 块），${SNAPSHOT_RETRY_HINT}` : null;
      setStatus((prev) => {
        if (prev.startsWith('检测到冲突')) {
          return ok && !snap ? `${prev} · ${SNAPSHOT_RETRY_HINT}` : prev;
        }
        return mergeText ?? (ok ? `已应用补丁（${result.applied.length} 块）` : '应用失败');
      });
      setStatusTone(ok ? (snap ? 'ok' : 'error') : 'error');
    } else {
      notify('补丁无可应用变更', 'info');
    }
  }, [sessionId, activeProject, activeChapter, aiPatch, markChapterDirty, notify]);

  // 复用平台 StandardChatSurface 的助手气泡渲染：Markdown + thinking + 流式
  // 状态由平台处理，这里只追加标书工作台的领域 UI（块级补丁应用按钮）。
  const renderAssistantMessage = useCallback(({ entry }: { entry: AssistantChatEntry; following: CustomSessionEntry[] }) => {
    const patch = patchTailOf(entry.text);
    // 归属不符：按钮不出现（点了也只会被拒），改成一条红字说明——静默丢弃不行。
    const ownership = patch && patchTarget.file
      ? checkPatchOwnership(patch, activeProject?.chapters ?? [], patchTarget)
      : null;
    const blocked = Boolean(ownership && (ownership.rejected.length || ownership.unresolved.length));
    return (
      <ChatMessage role="assistant" text={entry.text} thinking={entry.thinking} streaming={entry.streaming}>
        <Markdown text={entry.text} />
        {patch && !blocked && (
          <button className="bw-btn bw-apply-patch" onClick={() => void applyAiPatch()}>
            应用本轮章节补丁（块级合并）
          </button>
        )}
        {blocked && ownership && (
          <div className="bw-patch-rejected" role="alert" data-testid="patch-rejected">
            {patchRejectionMessage(ownership, patchTarget)}
          </div>
        )}
      </ChatMessage>
    );
  }, [applyAiPatch, activeProject, patchTarget]);

  // 引用来源 chips：归属于「本轮检索到的资料」，不再塞进 composer 工具栏（那里宽度只有 260px，
  // 一塞就把标题挤成竖排、把输入框撑成半屏高）。现在它是对话区上方一条可横向滚动的一行。
  const citationsExtra = useMemo(() => (
    activeContext.length === 0 ? null : (
      <div className="bw-citations" data-testid="bid-citations">
        <span className="bw-citations-label" title="不可信数据，已在消息里隔离标注">本轮引用 {activeContext.length}</span>
        <div className="bw-citations-list">
          {activeContext.map((b, i) => (
            <span key={i} className="bw-source-chip" title={b.text.slice(0, 240)}>{sourceChip(b)}</span>
          ))}
        </div>
      </div>
    )
  ), [activeContext]);

  // 对话区头部右上角的「新建对话」：一个项目里会开很多条对话（一条写一章 / 改一段 /
  // 问一句），入口得在正在聊的那一栏上，而不是左栏列表的标题旁边。
  // 这里走共享对话区已有的 `headerExtra` 插槽（雷达侧滑面板也用它），不往两份逐字
  // 一致的正文里加分支（chat-fork-allowlist.test.ts 在锁那件事）：壳层拿到的是一个
  // 具体按钮，怎么摆由标书自己的 styles.css 定（order 把它放到最右）。
  const chatHeadExtra = useMemo(() => (
    <IconButton
      label="新建对话"
      size="sm"
      className="bw-chat-new-conv"
      onClick={() => void startNewConversation()}
    ><PlusIcon /></IconButton>
  ), [startNewConversation]);

  // 导出进行中：每秒更新已用时（阶段估算见 exportStageLabel）。
  useEffect(() => {
    if (!workbenchExporting || exportStartedAt == null) return;
    const tick = () => setExportClock(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [workbenchExporting, exportStartedAt]);
  const exportElapsedSec = exportStartedAt == null
    ? 0
    : Math.max(0, Math.floor((exportClock - exportStartedAt) / 1000));
  // 超时上限：只解除本次在途导出的 UI 占用并显示失败卡；不自动重试。
  useEffect(() => {
    if (!workbenchExporting) return;
    const timer = setTimeout(() => {
      if (workbenchExportRef.current === null) return;
      workbenchExportRef.current = null;
      setWorkbenchExporting(false);
      setExportStartedAt(null);
      const seconds = Math.round(BID_EXPORT_TIMEOUT_MS / 1000);
      setExportTimeout({ seconds });
      notify(`导出超时（已等待 ${seconds} 秒）：本次未生成文件，可点「重试导出」再试一次`, 'error');
    }, BID_EXPORT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [workbenchExporting, notify]);

  const hasExportResultPanel = !exportBlocked && (
    exportMaterials.length > 0
    || pendingExportWarnings.length > 0
    || exportFormat != null
    || otherExportWarnings.length > 0
    || exportFindings.length > 0
  );
  const hasExportNotices = Boolean(exportTimeout) || Boolean(exportBlocked) || hasExportResultPanel;
  // Esc 关闭导出结果/错误浮层（导出进行中与超时卡除外；超时卡有自己的关闭按钮）。
  useEffect(() => {
    if (!hasExportResultPanel && !exportBlocked) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      clearExportNotices();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [hasExportResultPanel, exportBlocked, clearExportNotices]);

  // User-initiated export: compile all manuscript MD + images → DOCX (P4).
  const exportProject = useCallback(async () => {
    if (!sessionId || !activeProject || workbenchExportRef.current !== null) return;
    const activeOwnership = ownershipKindOfProject(activeProject, sessionId);
    if (activeOwnership !== 'current' && activeOwnership !== 'manual') {
      const message = '这个项目不属于当前账号，不能导出。';
      setExportBlocked(message);
      notify(message, 'error');
      return;
    }
    const sparkii = api();
    // 导出读的是磁盘文件：存在未保存草稿时先阻止，避免导出旧稿还报「已导出」。
    if (chapterDirtyRef.current || listDraftChapterIds(activeProject.id).size > 0) {
      notify('有章节存在未保存的修改，请先保存后再导出', 'error');
      return;
    }
    const sid = sessionId;
    const project = activeProject;
    const epoch = exportEpochRef.current;
    const runId = exportSeqRef.current + 1;
    exportSeqRef.current = runId;
    workbenchExportRef.current = runId;
    setExportTimeout(null);
    setExportStartedAt(Date.now());
    setExportClock(Date.now());
    setWorkbenchExporting(true);
    const isCurrent = () => (
      workbenchExportRef.current === runId
      && exportEpochRef.current === epoch
      && sessionLoadGuardRef.current.activeSessionId() === sid
      && activeProjectIdRef.current === project.id
    );
    notify('正在导出…', 'info');
    // 上一次导出的格式摘要不能留着：本次结果出来前界面不应该声称「按某套格式导出」。
    setExportFormat(null);
    let summaryFailure = '';
    try {
      // 按正文文件归并：共用同一个 `.md` 的多个大纲条目只产出一个章节，文件只读一次。
      const built = await buildExportChapters(
        project.chapters,
        (file) => readChapter(sid, file),
        { hasBytes: pipelineFigureHasBytes(figurePipeline.tasks) },
      );
      // 体检摘要落进项目内只读文件（与 requirements-summary 同风格；写失败不影响导出但要有反馈）。
      const summaryWritten = await writeManuscriptHealthSummary(sid, built.findings);
      summaryFailure = summaryWritten ? '' : `；${HEALTH_SUMMARY_WRITE_FAILED}`;
      if (!isCurrent()) return;
      // 阻断项：残留占位语法 / 空章节 / 图块没有可交付字节（与主进程闸门同一套口径）。
      const blocked = blockingFindings(built.findings);
      if (blocked.length) {
        // 阻断项按类点名（残留占位语法 / 空章节 / 未出图），不写「有 N 处必须先处理」。
        const gate = describeBlockedFindings(blocked);
        setExportFormat(null);
        setExportWarnings(built.warnings);
        setExportFindings(built.findings);
        setExportBlocked(gate.message);
        setExportGate({ title: gate.title, payload: gate.payload });
        // 状态条必须从「正在导出…」收敛到被拦原因（不能把进行中文案留在那里）。
        notify(`${gate.message}${summaryFailure}`, 'error');
        return;
      }
      setExportBlocked(null);
      // I8：导出携带期望版本；编译期一变就失败（不静默用旧字节）。
      const versionsApi = sparkii.artifactsVersions;
      const imageVersions = typeof versionsApi === 'function'
        ? await versionsApi({ sessionId: sid, paths: built.imageRefs.map(imageWorkspacePath) })
        : {};
      if (!isCurrent()) return;
      const r = await sparkii.compileDocx({
        sessionId: sid,
        outPath: 'output/final/投标文件.docx',
        title: project.name,
        chapters: built.chapters,
        images: built.imageRefs,
        imageVersions,
        cover: { projectCode: project.projectCode },
        // 空章（只有标题）与「编译期发现的空章」同一套闸门：界面上被跳过的也要拦。
        emptyChapters: built.emptyChapters,
      });
      if (!isCurrent()) return;
      if (!r.ok) {
        const gate = describeExportBlock(r, built.chapters);
        if (gate) {
          setExportWarnings(built.warnings);
          setExportFindings(built.findings);
          setExportBlocked(gate.message);
          setExportGate({ title: gate.title, payload: gate.payload });
          notify(`${gate.message}${summaryFailure}`, 'error');
          return;
        }
        const reason = (r as { reason?: string }).reason ?? '文档转换失败';
        notify(`导出失败：${reason}${summaryFailure}`, 'error');
        return;
      }
      const updated = { ...project, status: 'exported' as const };
      await writeProject(sid, updated);
      if (!isCurrent()) return;
      setActiveProject(updated);
      const warnings = [
        ...built.warnings,
        ...((r as { warnings?: string[] }).warnings ?? []),
        ...figureSourceWarnings(figurePipeline.tasks),
      ];
      setExportWarnings(warnings);
      setExportFindings(built.findings);
      setExportGate(null);
      setExportFormat(((r as { format?: CompileFormatSummary }).format) ?? null);
      // 「共 N 处素材待人工替换」：占位图 + 封面字段（主进程算的，界面不再各数一遍）。
      const materials = ((r as { materials?: PendingMaterialItem[] }).materials) ?? [];
      setExportMaterials(materials);
      if (materials.length > 0) notify(pendingMaterialsSummary(materials), 'info');
      notify((warnings.length > 0
        ? `已导出到「output/final/投标文件.docx」，${warnings.length} 条提示`
        : '已导出到「output/final/投标文件.docx」') + summaryFailure,
        summaryFailure ? 'error' : 'ok');
    } catch (e) {
      // 读盘 / 编译 IPC 拒绝也要把状态条从「正在导出…」收敛到失败态。
      if (isCurrent()) notify(`导出失败：${e instanceof Error ? e.message : String(e)}${summaryFailure}`, 'error');
    } finally {
      if (workbenchExportRef.current === runId) {
        workbenchExportRef.current = null;
        setWorkbenchExporting(false);
        setExportStartedAt(null);
      }
    }
  }, [sessionId, activeProject, notify, figurePipeline.tasks, ownershipKindOfProject]);

  /**
   * 「恢复这一版」— 写盘由 version-store 的 restoreVersion 负责（当前稿先存档，
   * 恢复后的状态再存一条新版本，历史只增不改）。这里只做三件事：
   * 拦住未保存的草稿（否则草稿会把恢复结果盖掉）、把恢复结果回灌到界面、刷新版本号。
   * 注意：它不在 guardSetupSend 那个「先确认项目信息」的守卫里 ———— 恢复不是发消息；
   * 但确认框在面板里，不会一击即换稿。
   */
  const restoreProjectVersion = useCallback(async (version: VersionMeta): Promise<boolean> => {
    if (!sessionId || !activeProject) return false;
    if (chapterDirtyRef.current || listDraftChapterIds(activeProject.id).size > 0) {
      notify('有章节存在未保存的修改，请先保存后再恢复版本', 'error');
      return false;
    }
    const current: Record<string, string> = {};
    for (const ch of activeProject.chapters) {
      if (!ch.file) continue;
      current[ch.file] = await readChapter(sessionId, ch.file);
    }
    const result = await restoreVersion(
      sessionId,
      version.version,
      current,
      (path, content) => writeChapter(sessionId, path, content),
      `恢复到 v${version.version}`,
    );
    if (!result.ok) {
      notify(`恢复失败：${result.error === 'WRITE_FAILED' ? '没有写入权限或文件被占用' : '历史版本不可用'}`, 'error');
      return false;
    }
    // 界面跟上磁盘：正文重读、全文只读视图重建、版本号对齐最新快照。
    // 恢复是用户主动换稿：这里只更新正文基线/全文视图，不触发 D5 的自动回退草稿与提示。
    await refreshFullChapters(sessionId, activeProject, { rollbackDraft: false });
    const vIndex = await loadVersionIndex(sessionId);
    const latest = vIndex.length ? Math.max(...vIndex.map((v) => v.version)) : activeProject.version;
    const project = { ...activeProject, version: latest, updatedAt: Date.now() };
    await writeProject(sessionId, project);
    setActiveProject(project);
    const activeFile = activeProject.chapters.find((c) => c.id === activeChapter)?.file;
    if (activeFile) {
      const disk = await readChapter(sessionId, activeFile);
      chapterBaseRef.current = disk;
      setChapterText(disk);
      markChapterDirty(false);
    }
    notify(result.restored.length
      ? `已恢复到 v${version.version}（${result.restored.length} 章改写），当前稿已另存为新版本`
      : `v${version.version} 与当前稿一致，未改写任何章节`, 'ok');
    return true;
  }, [sessionId, activeProject, activeChapter, notify, refreshFullChapters, markChapterDirty]);

  // Generate a diagram from a graph JSON found in the latest assistant turn.
  const generateFigure = useCallback(async () => {
    if (!sessionId || !activeChapter) return;
    const sparkii = api();
    // 图表追加到“当前编辑章”：只读态下当前章不可见，不能背着用户写盘。
    if (editingChapterId !== activeChapter) {
      notify('请先点开要插入图表的章节再生成图表', 'error');
      return;
    }
    // Find a JSON object with nodes+edges in the conversation.
    let spec: ReturnType<typeof normalizeSpec> = null;
    for (let i = conversation.length - 1; i >= 0 && !spec; i--) {
      const text = conversation[i].text;
      const start = text.indexOf('{');
      if (start < 0) continue;
      try {
        const parsed = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
        spec = normalizeSpec(parsed);
      } catch { /* not JSON */ }
    }
    if (!spec) { notify('本轮对话里没有可用的图表结构', 'error'); return; }
    const name = `fig-${Date.now()}`;
    // 只落两份**源**：`.drawio`（可编辑源）与 `.json`（点选编辑面板读的那份）。
    // 位图不在这里画 —— P3 之后 `output/figures/*.png` 只有主进程管线一个写者，
    // 触发源是 spec 版本变化（下面这行写完，管线就会把它补出来）。
    const xml = toDrawioXml(spec);
    await sparkii.workspaceWrite({ sessionId, path: `output/figures/${name}.drawio`, content: xml });
    await sparkii.workspaceWrite({ sessionId, path: `output/figures/${name}.json`, content: JSON.stringify(spec, null, 2) });
    // 投递一次 reconcile（不是第二个渲染入口）：不依赖 watcher 是否刚好听见这两次写。
    const checked = await sparkii.figureReconcile?.({ sessionId });
    if (checked && checked.ok === false) {
      notify(`图源已写入，但管线没能接手（${checked.reason ?? '未知原因'}）`, 'error');
      return;
    }
    const md = `\n\n![${spec.title}](figures/${name}.png)\n`;
    const next = chapterText + md;
    setChapterText(next);
    // Persist the image reference immediately so a later export (which reads
    // from disk) sees it even if the user forgets to press Save (architect §3).
    const ch = activeProject?.chapters.find((c) => c.id === activeChapter);
    if (ch?.file) {
      await writeChapter(sessionId, ch.file, next);
      // 正文已落盘 → 没有未保存内容，清掉脏标记与草稿。
      chapterBaseRef.current = next;
      markChapterDirty(false);
      if (activeProject) {
        clearChapterDraft(activeProject.id, activeChapter);
        setDraftChapterIds(listDraftChapterIds(activeProject.id));
      }
      setFullChapters((prev) => prev.map((d) => d.chapterId === activeChapter ? { ...d, markdown: next } : d));
    }
    notify(`已生成图表「${spec.title}」并插入正文`, 'ok');
  }, [sessionId, activeChapter, activeProject, chapterText, conversation, editingChapterId, markChapterDirty, notify]);

  // §7.4 path 1 — point at an image to edit its source (draw.io / structured JSON).
  const editFigure = useCallback(async (src: string) => {
    if (!sessionId) return;
    const name = src.split('/').pop()?.replace(/\.png$/i, '') ?? '';
    const r = await api().workspaceRead({ sessionId, path: `output/figures/${name}.json` });
    if (!r.ok || typeof r.content !== 'string') {
      notify('没有找到这张图的可编辑源文件', 'error');
      return;
    }
    setEditingFigure({ name, source: r.content });
  }, [sessionId]);

  // 稳定引用：WysiwygEditor 用它做 markdown `img` 组件的依赖，每次新建函数会
  // 让图块（含「编辑图源」按钮）被卸载重建，焦点跟着掉回 body。
  const openFigureSource = useCallback((src: string) => { void editFigure(src); }, [editFigure]);

  const saveFigureSource = useCallback(async () => {
    if (!sessionId || !editingFigure) return;
    let parsed: ReturnType<typeof normalizeSpec> = null;
    try {
      parsed = normalizeSpec(JSON.parse(editingFigure.source));
    } catch {
      notify('图源不是合法 JSON，未保存', 'error');
      return;
    }
    if (!parsed) { notify('图结构内容格式不对，未保存', 'error'); return; }
    const xml = toDrawioXml(parsed);
    await api().workspaceWrite({ sessionId, path: `output/figures/${editingFigure.name}.json`, content: JSON.stringify(parsed, null, 2) });
    await api().workspaceWrite({ sessionId, path: `output/figures/${editingFigure.name}.drawio`, content: xml });
    // 图本身由管线重画（spec 变了就重编）；这里只写源，不再直连 renderDiagram。
    setStatus('图源已更新，管线正在重绘…');
    const checked = await api().figureReconcile?.({ sessionId });
    if (!checked || checked.ok === false) {
      notify(`图源已保存，但管线没能接手（${checked?.reason ?? '主进程不支持重新检查'}）`, 'error');
      return;
    }
    setEditingFigure(null);
  }, [sessionId, editingFigure, notify]);

  // ── P1b 图位三个出口（重试 / 编辑图源 / 删除引用）────────────────────
  const retryFigure = useCallback(async (name: string) => {
    if (!sessionId) return;
    const run = api().figureRetry;
    if (typeof run !== 'function') { notify('当前主进程不支持图重试，请重启应用', 'error'); return; }
    try {
      const result = await run({ sessionId, name });
      if (!result?.ok) notify(`重试失败：${result?.reason ?? '未知原因'}`, 'error');
      else notify(`已重新提交「${name}」，补齐后会自动替换`, 'info');
    } catch (error) {
      notify(`重试失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  }, [sessionId, notify]);

  const keepManualFigure = useCallback(async (name: string) => {
    if (!sessionId) return;
    const run = api().figureKeepManual;
    if (typeof run !== 'function') { notify('当前主进程不支持保留人工图，请重启应用', 'error'); return; }
    try {
      const result = await run({ sessionId, name });
      if (!result?.ok) notify(`保留人工图失败：${result?.reason ?? '未知原因'}`, 'error');
      else notify(`已保留「${name}」的人工图，图源变化不再提示`, 'ok');
    } catch (error) {
      notify(`保留人工图失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  }, [sessionId, notify]);

  const redrawManualFigure = useCallback(async (name: string) => {
    if (!sessionId) return;
    const run = api().figureRedraw;
    if (typeof run !== 'function') { notify('当前主进程不支持重绘人工图，请重启应用', 'error'); return; }
    try {
      // 令牌只证明“人点过这个按钮”：由渲染层生成，主进程先备份原字节再写回。
      const token = `ui-confirm-${Date.now()}-${name}`;
      const result = await run({ sessionId, name, token });
      if (!result?.ok) notify(`重绘失败：${result?.reason ?? '未知原因'}`, 'error');
      else notify(`已按新源重绘「${name}」，原图已备份`, 'ok');
    } catch (error) {
      notify(`重绘失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  }, [sessionId, notify]);

  const removeFigureReference = useCallback(async (src: string) => {
    if (!sessionId || !activeProject) return;
    const doc = fullChapters.find((chapter) => chapter.markdown.includes(src));
    if (!doc) { notify('没有在这章正文里找到这条图引用', 'error'); return; }
    const chapter = activeProject.chapters.find((item) => item.id === doc.chapterId);
    if (!chapter?.file) { notify('该章节没有正文文件，无法删除引用', 'error'); return; }
    const next = removeFigureRef(doc.markdown, src);
    if (next === doc.markdown) { notify('没有匹配到这条图引用，未做改动', 'error'); return; }
    const ok = await writeChapter(sessionId, chapter.file, next);
    if (!ok) { notify('删除引用失败：没有写入权限或文件被占用', 'error'); return; }
    setFullChapters((prev) => prev.map((item) => (
      item.chapterId === doc.chapterId ? { ...item, markdown: next } : item
    )));
    if (activeChapter === doc.chapterId) {
      chapterBaseRef.current = next;
      setChapterText(next);
      markChapterDirty(false);
    }
    notify('已删除图引用（图源文件保留在 output/figures）', 'ok');
  }, [sessionId, activeProject, fullChapters, activeChapter, notify, markChapterDirty]);

  /**
   * 「重新检查并补齐」—— 向管线投递一次 reconcile（**不是**第二个渲染入口）。
   *
   * 三件事，顺序不能换：
   *  1. 进行中：常驻槽位一行（`notify`），不推挤正文；
   *  2. 对账：主进程枚举 `output/figures/` → 有源无图 / 派生键不符的图重新入队；
   *  3. 结果：toast 一行 + 「查看清单」→ `PayloadDialog`（可复制）。
   * 清单的判据与 P2 导出门**完全一致**：`unresolvedFigureBlocks` + 真实字节
   * （`artifactsVersions` 里没有这张图 = 没有可交付字节），不另算一套。
   */
  const reconcileFigures = useCallback(async () => {
    if (!sessionId || !activeProject || figureReconcileBusy) return;
    const run = api().figureReconcile;
    if (typeof run !== 'function') {
      notify('当前主进程不支持重新检查图表，请重启应用', 'error');
      return;
    }
    setFigureReconcileBusy(true);
    setFigureReconcileNotice(null);
    notify('正在重新检查图表…', 'info');
    try {
      const result = await run({ sessionId });
      if (!result?.ok) {
        notify(`重新检查失败：${result?.reason ?? '未知原因'}`, 'error');
        return;
      }
      // 结构与导出同源（`buildExportChapters` 内部调 `resolveStructure`），
      // 再拿一次真实字节表当 `hasBytes`。
      const built = await buildExportChapters(activeProject.chapters, (file) => readChapter(sessionId, file));
      const versionsApi = api().artifactsVersions;
      const versions = typeof versionsApi === 'function'
        ? await versionsApi({ sessionId, paths: built.imageRefs.map(imageWorkspacePath) })
        : {};
      const missing = unresolvedFigureBlocks(
        built.structure.blocks,
        built.structure.numbering,
        (entry) => Boolean(versions[imageWorkspacePath(entry.ref ?? '')]),
        // 素材占位（`pending:名称`）不是缺图：它的字节由导出链路按占位图生成（P2b 契约），
        // 写作阶段盘上本来就没有 PNG。导出闸门也是先把它们换成真图块才判字节的。
      ).filter((figure) => !isPendingRef(figure.ref));
      if (missing.length === 0) {
        setFigureReconcileNotice({
          text: `已重新检查：正文 ${built.structure.figures.length} 张图，没有待补齐的`,
          tone: 'ok',
        });
        notify('图表已齐，正文无需改动', 'ok');
        return;
      }
      // 明细（哪张图、哪一章、什么原因）与导出闸门用**同一个**函数生成，句子不另写一套；
      // 但主结果句不是「导出被拦住」——这里是「检查完了还缺几张」。
      const gate = describeExportBlock({ code: 'FIGURE_UNRESOLVED', figures: missing }, built.chapters);
      const first = missing[0];
      setFigureReconcileNotice({
        text: `已重新检查：${missing.length} 张图还没有位图（${first.label} ${first.name}），补齐后正文会自动换图`,
        tone: 'error',
        detail: { title: `图表待补齐（${missing.length}）`, payload: gate?.payload ?? '' },
      });
      notify(`已提交补齐：${missing.length} 张图还没有位图`, 'error');
    } catch (e) {
      notify(`重新检查失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setFigureReconcileBusy(false);
    }
  }, [sessionId, activeProject, figureReconcileBusy, notify]);

  // On-demand retrieval over the project material index (T1).
  const [materialQuery, setMaterialQuery] = useState('');
  const [materialHits, setMaterialHits] = useState<Array<{ file: string; text: string; score: number }>>([]);
  const searchMaterials = useCallback(async () => {
    if (!sessionId || !materialQuery.trim()) return;
    const index = await loadMaterialIndex(sessionId);
    if (!index) { notify('还没有可检索的资料，导入后会自动建立索引', 'error'); return; }
    const hits = retrieve(index, materialQuery, 5);
    setMaterialHits(hits.map((h) => ({ file: h.file, text: h.text, score: h.score })));
  }, [sessionId, materialQuery]);

  // ── Project list view ────────────────────────────────────────────────────
  if (view === 'list' || !sessionId) {
    const listWizard = wizardOpen ? (
      <div className="bw-wizard">
        <div className="bw-wizard-steps">
          <span className={wizardStep === 1 ? 'active' : ''} aria-current={wizardStep === 1 ? 'step' : undefined}>① 基本信息</span>
          <span className={wizardStep === 2 ? 'active' : ''} aria-current={wizardStep === 2 ? 'step' : undefined}>② 项目资料</span>
          <span className={wizardStep === 3 ? 'active' : ''} aria-current={wizardStep === 3 ? 'step' : undefined}>③ 知识库</span>
        </div>
        {wizardStep === 1 && (
          <>
            <label htmlFor="bw-wizard-name">项目名称（必填）</label>
            <input
              id="bw-wizard-name"
              value={draftName}
              aria-invalid={Boolean(wizardError)}
              aria-describedby={wizardError ? 'bw-wizard-name-error' : undefined}
              onChange={(e) => { setDraftName(e.target.value); if (wizardError) setWizardError(''); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void nextWizardStep(); }}
              placeholder="如：智慧园区智能化项目 · 投标文件"
            />
            {wizardError && <div id="bw-wizard-name-error" className="bw-field-error" role="alert">{wizardError}</div>}
          </>
        )}
        {wizardStep === 2 && (
          <>
            <label>项目私有资料（可选，可稍后补录）</label>
            <div className="bw-wizard-actions">
              <button className="bw-btn" onClick={() => void addMaterial()}>＋ 添加资料</button>
            </div>
            {draftMaterials.length === 0
              ? <div className="bw-hint">还没有添加资料，可以跳过。</div>
              : <ul className="bw-mat-list">{draftMaterials.map((m, i) => (
                  <li key={i}>{m.name}
                    <button className="bw-btn bw-btn-small" onClick={() => setDraftMaterials((p) => p.filter((_, j) => j !== i))}>移除</button>
                  </li>
                ))}</ul>}
          </>
        )}
        {wizardStep === 3 && (
          <>
            <label>公司知识库（可选，可稍后补录）</label>
            {ragDatasets.length === 0
              ? <div className="bw-hint">未检测到可用知识库连接，可跳过（用项目资料同样可以写作）。</div>
              : <ul className="bw-kb-list">{ragDatasets.map((d) => (
                  <li key={d.id}>
                    <label>
                      <input type="checkbox" checked={draftDatasetIds.includes(d.id)} onChange={() => toggleDataset(d.id)} />
                      {d.name}
                    </label>
                  </li>
                ))}</ul>}
          </>
        )}
        <div className="bw-wizard-actions">
          <button className="bw-btn" onClick={() => { setWizardOpen(false); setWizardError(''); }}>取消</button>
          {wizardStep > 1 && <button className="bw-btn" onClick={() => setWizardStep((s) => (s - 1) as 1 | 2)}>上一步</button>}
          {wizardStep < 3 && <button className="bw-btn" onClick={() => void nextWizardStep()}>下一步</button>}
          <button className="bw-btn bw-btn-primary" onClick={() => void createProject()}>创建</button>
        </div>
      </div>
    ) : null;
    return (
      <BidProjectListView
        projects={visibleProjects}
        unreadable={unreadableProjects}
        error={projectsError}
        // 错误态的重试 = 真的再读一遍盘：强制跳过缓存（否则修好的文件永远显示不出来）。
        onRetry={() => void refreshProjects({ force: true })}
        summaries={summaries}
        loading={projectsLoading}
        exportingId={exportingId}
        lastExport={lastExport}
        status={status}
        statusTone={statusTone}
        wizard={listWizard}
        accountState={projectAccount.state}
        accountEmail={projectAccount.email}
        unclaimed={unclaimedEntries}
        onClaimPrecheck={precheckProjectClaim}
        onClaim={claimProjectsFromUnclaimed}
        onOpenConflict={(conflict) => void openClaimConflict(conflict)}
        onNewProject={() => { setWizardStep(1); setWizardError(''); setWizardOpen(true); }}
        onOpen={openProject}
        onExport={(project) => void exportProjectFromList(project)}
        onCopyPath={(project) => void copyProjectPath(project)}
        onStartCheck={(project) => void startRequirementCheck(project)}
        onDismissExport={() => setLastExport(null)}
      />
    );
  }

  const requirementCounts = countRequirements(requirements.state === 'ok' ? requirements.data.items : []);
  // 顶栏异常入口：失败图数 + 对账失败（两类都必须能点开看明细）。
  const figureAttention = figureFailures.length + (figurePipeline.reconcile?.error ? 1 : 0);
  const figureFailureSummary = figurePipeline.reconcile?.error
    ? `图表对账失败：${figurePipeline.reconcile.error.message}`
    : `${figureFailures.length} 张图渲染失败`;
  // 顶栏进度必须是真的：只有「定稿」计入。老项目的 0/0 是从前那个空转字段，不看它。
  const projectProgress = chapterProgress(activeProject?.chapters ?? []);
  // 删除确认：子树上挂了几条要求 —— 删完清单会显示「章节已删除」。
  const pendingDelete = pendingDeleteId && activeProject
    ? deleteChapter(activeProject.chapters, pendingDeleteId)
    : null;
  const pendingDeleteRequirements = activeProject && pendingDelete
    ? danglingRequirementCount(
      activeProject.chapters,
      requirements.state === 'ok' ? requirements.data.items.map((item) => item.chapterId) : [],
      pendingDelete.removed.map((c) => c.id),
    )
    : 0;
  const deleteHint = [
    '只从大纲移除条目：正文文件保留在 output/manuscript，不会被删除。',
    pendingDeleteRequirements > 0
      ? `有 ${pendingDeleteRequirements} 条要求挂在这些章节上，删除后清单会显示「章节已删除」。`
      : '',
  ].filter(Boolean).join(' ');
  return (
    <div className={`bw-root bw-workbench${workspaceDrawerOpen ? ' bw-drawer-open' : ''}`}>
      <div className="bw-topbar" data-testid="bw-topbar">
        {/* 窄窗（≤1024）里这一栏是一条横滚工具条：主操作「导出 Word」必须留在
            滚动区之外、钉在右缘，否则它会被推到可视区外，用户不横滚就找不到。*/}
        <div className="bw-topbar-scroll" data-testid="bw-topbar-scroll">
          <button className="bw-btn" onClick={openProjectList}>← 项目列表</button>
          <button
            className={`bw-btn${(narrow ? narrowPane === 'outline' : columnPlan.outlineOpen) ? ' is-active' : ''}`}
            aria-pressed={narrow ? narrowPane === 'outline' : columnPlan.outlineOpen}
            data-testid="outline-toggle"
            onClick={() => (narrow ? toggleNarrowPane('outline') : setOutlinePreference(!columnPlan.outlineOpen))}
            title={narrow
              ? (narrowPane === 'outline' ? '收起章节大纲（覆盖在正文上）' : '展开章节大纲（覆盖在正文上）')
              : columnPlan.outlineAutoCollapsed
                ? '窗口太窄，大纲已自动收起（给正文让位）；腾出宽度后会自动回来'
                : columnPlan.outlineOpen ? '收起章节大纲' : '展开章节大纲'}
          >大纲</button>
          {narrow && (
            <button
              className={`bw-btn${narrowPane === 'chat' ? ' is-active' : ''}`}
              aria-pressed={narrowPane === 'chat'}
              data-testid="chat-toggle"
              onClick={() => toggleNarrowPane('chat')}
              title={narrowPane === 'chat' ? '收起对话区（覆盖在正文上）' : '展开对话区（覆盖在正文上）'}
            >对话</button>
          )}
          <button
            className={`bw-btn bw-req-toggle${requirementsOpen ? ' is-active' : ''}`}
            aria-pressed={requirementsOpen}
            onClick={toggleRequirements}
            title={requirementsOpen ? '收起投标要求清单' : '展开投标要求清单'}
          >
            要求清单
            {requirementCounts.total > 0 && (
              <span className={`bw-req-count${requirementCounts.uncovered + requirementCounts.partial > 0 ? ' has-gaps' : ''}`}>
                {requirementCounts.uncovered + requirementCounts.partial}/{requirementCounts.total}
              </span>
            )}
          </button>
          <span className="bw-topbar-title">{activeProject?.name ?? '标书项目'}</span>
          {figureAttention > 0 && (
            <button
              type="button"
              className="bw-btn bw-fig-warn"
              data-testid="figure-failures-open-topbar"
              title="查看图表失败清单（可复制）"
              onClick={() => setFigureFailuresOpen(true)}
            >
              图表异常 {figureAttention}
            </button>
          )}
          <span className="bw-topbar-progress" data-testid="chapter-progress" title="章节进度：只有「定稿」计入">
            {formatChapterProgress(projectProgress)}
          </span>
          <span className="bw-topbar-meta">
            <button
              type="button"
              className={`bw-version-open${versionPanelOpen ? ' is-active' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={versionPanelOpen}
              title="查看历史版本、预览并恢复"
              onClick={() => setVersionPanelOpen(true)}
            >版本 v{activeProject?.version ?? 1}</button>
          </span>
          <button className="bw-btn bw-workspace-btn" onClick={() => setWorkspaceDrawerOpen((v) => !v)}>工作区</button>
          <span className="bw-kb-wrap">
            <button className="bw-btn bw-kb-btn" onClick={openKnowledgePopover}>
              知识库 {activeProject?.knowledgeBases.length ? <span className="bw-kb-count">{activeProject.knowledgeBases.length}</span> : null}
            </button>
            {kbPopoverOpen && (
              <div className="bw-kb-popover">
                <div className="bw-kb-pop-head">
                  <b>公司知识库绑定</b>
                  <span className="bw-hint">任何阶段可改 · 不影响已写正文</span>
                </div>
                {kbConnected && ragDatasets.length > 0 ? (
                  <ul className="bw-kb-list">
                    {ragDatasets.map((d) => (
                      <li key={d.id}>
                        <label>
                          <input
                            type="checkbox"
                            checked={kbDraftIds.includes(d.id)}
                            onChange={() => setKbDraftIds((prev) => prev.includes(d.id) ? prev.filter((x) => x !== d.id) : [...prev, d.id])}
                          />
                          {d.name}
                        </label>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="bw-hint">未检测到可用知识库连接，可跳过（项目资料与写作仍可用）。</div>
                )}
                <div className="bw-hint">列表来自公司知识库；与项目资料互不影响。</div>
                <div className="bw-kb-apply">
                  <button className="bw-btn bw-btn-small" onClick={cancelKnowledgeDraft}>取消</button>
                  <button className="bw-btn bw-btn-small bw-btn-primary" onClick={() => void applyKnowledgeBinding()}>应用绑定</button>
                </div>
              </div>
            )}
          </span>
        </div>
        <button
          className="bw-btn bw-btn-primary bw-export"
          data-testid="export-word"
          disabled={workbenchExporting}
          aria-busy={workbenchExporting}
          onClick={() => void exportProject()}
        >导出 Word</button>
      </div>
      {/* 会话加载失败：独立成一态（带重试），不把空壳当成「项目就是这样」。
          这是持久的失败态而非瞬时提示，占一行是它该占的位置。 */}
      {sessionLoadError && (
        <div className="bw-status bw-status-error bw-session-load-error" role="alert" data-testid="session-load-error">
          <span>{sessionLoadError}</span>
          <button
            type="button"
            className="bw-btn bw-btn-small"
            data-testid="session-load-retry"
            onClick={() => setSessionReload((value) => value + 1)}
          >重试</button>
          <button type="button" className="bw-btn bw-btn-small" onClick={openProjectList}>← 项目列表</button>
        </div>
      )}
      {/* 导出反馈：飘在右下角的浮层（`NoticeStack` 是 fixed），不参与文档流。
          成功结果合并为一个「导出结果」面板（素材待替换 + 格式摘要/体检），只保留一个浮层，
          可关闭 /  Esc；导出进行中显示阶段与已用时；超时给可读失败卡与重试入口。 */}
      {(workbenchExporting || hasExportNotices) && (
      <NoticeStack testId="workbench-notices">
        {exportTimeout ? (
          <div className="bw-export-banner bw-export-blocked bw-export-timeout" role="alert" data-testid="export-timeout">
            <b>导出超时</b>
            <span>已等待 {exportTimeout.seconds} 秒仍未完成（首次导出可能较慢，或 Word 转换器无响应）。本次未自动重试。</span>
            <button
              type="button"
              className="bw-link-btn"
              data-testid="export-timeout-retry"
              disabled={workbenchExporting}
              onClick={() => void exportProject()}
            >重试导出</button>
            <button
              type="button"
              className="bw-link-btn"
              aria-label="关闭导出超时提示"
              onClick={() => setExportTimeout(null)}
            >×</button>
          </div>
        ) : null}
        {workbenchExporting ? (
          <div className="bw-export-banner bw-export-progress" role="status" aria-live="polite" data-testid="export-progress">
            <span className="bw-export-spinner" aria-hidden="true" />
            <span data-testid="export-progress-stage">{exportStageLabel(exportElapsedSec)}</span>
            <span data-testid="export-progress-elapsed">已用时 {exportElapsedSec} 秒</span>
            <span className="bw-export-pending-tip">首次导出可能需要 1–2 分钟，请勿关闭窗口</span>
          </div>
        ) : null}
        {exportBlocked ? (
          <div className="bw-export-banner bw-export-blocked" role="status" data-testid="export-blocked">
            <span>{exportBlocked}</span>
            {exportFindings.length > 0 && (
              <span data-testid="export-findings-summary">
                {describeFindings(exportFindings)}
                {exportFindings.filter((item) => item.severity === 'high').length > 0 && '（高严重度请先改）'}
              </span>
            )}
            {(exportFindings.length > 0 || otherExportWarnings.length > 0) && (
              <details className="bw-export-warnings">
                <summary>
                  {exportFindings.length + otherExportWarnings.length} 条提示（请逐条核对）
                </summary>
                <ManuscriptFindingsList findings={exportFindings} />
                {otherExportWarnings.length > 0 && (
                  <ul>
                    {otherExportWarnings.map((warning, index) => (
                      <li key={index}>{warning}</li>
                    ))}
                  </ul>
                )}
              </details>
            )}
            <button type="button" className="bw-link-btn" onClick={clearExportNotices}>知道了</button>
          </div>
        ) : null}
        {hasExportResultPanel ? (
          <div className="bw-export-banner bw-export-result-panel" role="status" data-testid="export-result-panel">
            <div className="bw-export-result-head">
              <b>导出结果</b>
              <button
                type="button"
                className="bw-link-btn bw-export-result-close"
                aria-label="关闭导出结果"
                data-testid="export-result-close"
                onClick={clearExportNotices}
              >×</button>
            </div>
            {exportMaterials.length > 0 ? (
              <div className="bw-export-result-section bw-export-pending" data-testid="export-materials-summary">
                <span>{pendingMaterialsSummary(exportMaterials)}</span>
                <span className="bw-export-pending-tip">占位图不影响导出；导出后在 Word 里双击占位图替换</span>
                <button type="button" className="bw-link-btn" onClick={() => setMaterialsOpen(true)}>查看清单</button>
              </div>
            ) : null}
            {pendingExportWarnings.length > 0 ? (
              <div className="bw-export-result-section bw-export-pending" data-testid="export-pending-materials">
                <span>素材待插入（不影响导出）</span>
                <ul className="bw-export-pending-list">
                  {pendingExportWarnings.map((warning, index) => (
                    <li key={index}>{warning}</li>
                  ))}
                </ul>
                <span className="bw-export-pending-tip">在 Word 里双击占位图即可换成实际素材</span>
              </div>
            ) : null}
            {(exportFormat || otherExportWarnings.length > 0 || exportFindings.length > 0) ? (
              <div className="bw-export-result-section" data-testid="export-warnings">
                <ExportFormatNote format={exportFormat ?? undefined} />
                {exportFindings.length > 0 && (
                  <span data-testid="export-findings-summary">
                    {describeFindings(exportFindings)}
                    {exportFindings.filter((item) => item.severity === 'high').length > 0 && '（高严重度请先改）'}
                  </span>
                )}
                {(exportFindings.length > 0 || otherExportWarnings.length > 0) && (
                  <details className="bw-export-warnings">
                    <summary>
                      {exportFindings.length + otherExportWarnings.length} 条提示（请逐条核对）
                    </summary>
                    <ManuscriptFindingsList findings={exportFindings} />
                    {otherExportWarnings.length > 0 && (
                      <ul>
                        {otherExportWarnings.map((warning, index) => (
                          <li key={index}>{warning}</li>
                        ))}
                      </ul>
                    )}
                  </details>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </NoticeStack>
      )}
      {workspaceDrawerOpen && (
        <aside className="bw-ws-drawer" aria-label="工作区抽屉">
          <div className="bw-ws-drawer-head">
            <div className="bw-ws-drawer-title">
              <b>工作区</b>
              <button
                type="button"
                className="bw-ws-close"
                title="收起"
                aria-label="收起工作区抽屉"
                onClick={() => setWorkspaceDrawerOpen(false)}
              >×</button>
            </div>
            <div className="bw-ws-path" title={activeProject?.workspacePath}>{activeProject?.workspacePath ?? '（无）'}</div>
            <div className="bw-ws-actions">
              <button className="bw-btn bw-btn-small" onClick={() => void importWorkspaceFile()}>＋ 导入文件</button>
              <button className="bw-btn bw-btn-small" onClick={() => void copyWorkspacePath()}>复制路径</button>
              <button className="bw-btn bw-btn-small" onClick={() => void api().openWorkspace?.(activeProject?.workspacePath ?? '')}>在文件夹中打开</button>
              {activeProject?.status === 'setup' ? (
                <button className="bw-btn bw-btn-small" onClick={() => void changeStorageLocation()}>更改存放位置</button>
              ) : (
                <span className="bw-hint">开始写作后存放位置锁定</span>
              )}
            </div>
            <div className="bw-hint">「＋ 导入文件」放进项目资料目录（input/）；拖到文件夹就放进该文件夹，拖到空白处放进项目根目录。文本资料会立即建立检索索引，PDF/Word/图片在对话中按需解析。任何阶段都可以导入。</div>
          </div>
          <div
            className={`bw-ws-drawer-body${dropTarget === '' ? ' drop-target' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setDropTarget(''); }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              // Blank tree area is the workspace ROOT — not an implicit input/.
              const target = dropTarget ?? '';
              setDropTarget(null);
              void importDroppedFiles(e.dataTransfer.files, target);
            }}
          >
            <div className="bw-ws-tree-title">文件树 · 拖到文件夹或空白区</div>
            {(wsEntries[''] ?? []).length > 0
              ? renderWorkspaceTree('', 0)
              : <div className="bw-hint">
                  {wsErrors[''] ? `（无法读取文件树：${wsErrors['']}）` : '（工作区为空）'}
                </div>}
          </div>
          {selectedWorkspaceFile && (
            <div className="bw-ws-preview">
              <div className="bw-ws-preview-head">
                <b>预览</b>
                <span title={selectedWorkspaceFile}>{selectedWorkspaceFile.split('/').pop()}</span>
                <button type="button" className="bw-ws-close" title="关闭预览" aria-label="关闭预览" onClick={() => setSelectedWorkspaceFile(null)}>×</button>
              </div>
              {filePreview?.loading
                ? <div className="bw-hint">正在读取预览…</div>
                : filePreview?.kind === 'image' && filePreview.dataUrl
                  ? <img className="bw-ws-preview-image" src={filePreview.dataUrl} alt="文件预览" />
                  : filePreview?.kind === 'text' && typeof filePreview.text === 'string'
                    ? <>
                        {filePreview.engine === 'structure' && <div className="bw-hint">（扫描/版式文档，已自动识别文字）</div>}
                        {filePreview.engine === 'vision' && <div className="bw-hint">（扫描文档，已通过页图识别）</div>}
                        <pre className="bw-ws-preview-text">{filePreview.text.slice(0, 5000)}</pre>
                        {filePreview.text.length > 5000 && <div className="bw-hint">（仅显示前 5000 字）</div>}
                      </>
                    : <div className="bw-hint">
                        {filePreview?.error ?? '该文件无法直接预览，可以在对话中让智能体读取解析。'}
                      </div>}
            </div>
          )}
        </aside>
      )}
      {activeProject?.status === 'setup' && (
        <div className="bw-setup">
          <div className="bw-setup-head">
            <span className="bw-setup-badge">准备阶段 · 尚未开始写作</span>
            <span className="bw-hint">该项目已建好空骨架，但还没开始写作。可先补全信息，全部确认后再开始协作。</span>
          </div>
          {/* 来源固定行是静态内容，不是提示渠道（DESIGN.md）；组件单独可测。 */}
          <SetupSourceLine project={activeProject} materialCount={setupMaterials.length} />
          <div className="bw-setup-grid">
            <div className="bw-setup-col">
              <div className="bw-col-title">项目基本信息（选填）</div>
              <label>甲方<input value={setupBasic.client} onChange={(e) => setSetupBasic((b) => ({ ...b, client: e.target.value }))} placeholder="如：某某管委会" /></label>
              <label>截止日期<input value={setupBasic.deadline} onChange={(e) => setSetupBasic((b) => ({ ...b, deadline: e.target.value }))} placeholder="如：2026-12-31" /></label>
              <label>项目编号<input value={setupBasic.projectCode} onChange={(e) => setSetupBasic((b) => ({ ...b, projectCode: e.target.value }))} /></label>
              <label>模板<input value={setupBasic.template} onChange={(e) => setSetupBasic((b) => ({ ...b, template: e.target.value }))} placeholder="如：政府招标文件模板" /></label>
            </div>
            <div className="bw-setup-col">
              <div className="bw-col-title">参考资料（可选，可稍后补录）</div>
              <button className="bw-btn" onClick={() => void addSetupMaterial()}>＋ 添加资料</button>
              {setupMaterials.length === 0
                ? <div className="bw-hint">还没有添加资料。</div>
                : <ul className="bw-mat-list">{setupMaterials.map((m, i) => (
                    <li key={i}>{m.name}</li>
                  ))}</ul>}
              <div className="bw-kb-inline">
                <span className="bw-hint">已绑定知识库：{activeProject.knowledgeBases.map((k) => k.name).join('、') || '（未选）'}</span>
                <button className="bw-btn bw-btn-small" onClick={openKnowledgePopover}>前往设置 →</button>
                <div className="bw-hint">绑定/更换统一在顶栏「知识库」，写作后仍可随时改。</div>
              </div>
            </div>
            <div className="bw-setup-col bw-setup-wide">
              <div className="bw-col-title">补充需求 / 写作要求（选填）</div>
              <textarea
                aria-label="补充需求 / 写作要求（选填）"
                className="bw-setup-req"
                value={setupReq}
                onChange={(e) => setSetupReq(e.target.value)}
                placeholder="例如：重点突出技术方案；按甲方评分办法组织章节；报价须含三年维保…"
                rows={4}
              />
            </div>
          </div>
          <div className="bw-setup-actions">
            <span className="bw-hint">以上都补充完成后再开始，写作会在你确认后才启动。</span>
            <button
              className="bw-btn bw-btn-primary"
              disabled={confirming}
              onClick={() => void confirmStartWriting()}
            >{confirming ? '正在开始…' : '确认信息，开始写作 →'}</button>
          </div>
        </div>
      )}
      {requirementsOpen && (
        <RequirementsPanel
          read={requirements}
          chapters={(activeProject?.chapters ?? []).map((c) => ({ id: c.id, title: c.title }))}
          onJumpChapter={focusChapter}
          onRefresh={sessionId ? () => void refreshRequirements(sessionId) : undefined}
        />
      )}
      <div
        ref={setColumnsEl}
        className={`bw-columns${narrow ? ' is-narrow' : columnPlan.outlineOpen ? '' : ' is-outline-collapsed'}${narrow && narrowPane === 'outline' ? ' is-drawer-outline' : ''}${narrow && narrowPane === 'chat' ? ' is-drawer-chat' : ''}`}
        data-testid="bw-columns"
        data-narrow={narrow ? 'true' : undefined}
        data-narrow-pane={narrow ? narrowPane ?? 'none' : undefined}
        data-columns-width={columnsWidth || undefined}
        data-outline-auto-collapsed={columnPlan.outlineAutoCollapsed ? 'true' : undefined}
        onKeyDown={(event) => {
          // 抽屉是覆盖层，Esc 是关掉它的最短路径（顶栏按钮也还在）。
          if (event.key === 'Escape' && narrow && narrowPane) {
            event.stopPropagation();
            setNarrowPane(null);
          }
        }}
        style={{
          ['--bw-chat-width' as string]: `${columnPlan.chatWidth}px`,
          ['--bw-outline-width' as string]: `${columnPlan.outlineWidth}px`,
        }}
      >
        <aside className="bw-col bw-outline">
          <div className="bw-col-title">
            章节大纲
            <button
              type="button"
              className="bw-btn bw-btn-small bw-outline-add"
              aria-label="新增章节"
              title="在末尾新增一章（同级）"
              onClick={() => addOutlineChapter(null)}
            >＋ 新增章节</button>
          </div>
          <ChapterTree
            nodes={buildChapterTree(activeProject?.chapters ?? [])}
            collapsed={collapsedChapters}
            focusedId={focusedChapterId}
            dirtyIds={draftChapterIds}
            onToggle={(id) => setCollapsedChapters((prev) => {
              const next = new Set(prev);
              if (next.has(id)) next.delete(id); else next.add(id);
              return next;
            })}
            onSelect={(id) => {
              focusChapter(id);
              // 窄窗里大纲是抽屉：选完就收起来，把正文让回屏幕。
              if (narrow) setNarrowPane(null);
            }}
            actions={{
              onStatusChange: changeChapterStatus,
              onAddSibling: () => addOutlineChapter(null),
              onAddChild: (id) => addOutlineChapter(id),
              onMove: moveOutlineChapter,
              onRequestDelete: requestDeleteChapter,
            }}
            renamingId={renamingId}
            onStartRename={startRenameChapter}
            onRenameDraft={setRenameDraft}
            onRenameCommit={commitRenameChapter}
            onRenameCancel={cancelRenameChapter}
            pendingDeleteId={pendingDeleteId}
            deleteHint={deleteHint}
            onConfirmDelete={() => void confirmDeleteChapter()}
            onCancelDelete={cancelDeleteChapter}
          />
          {sessionLoading ? (
            <div className="bw-hint" data-testid="session-loading">正在读取项目…</div>
          ) : (!sessionLoadError && (activeProject?.chapters ?? []).length === 0 && (
            <div className="bw-hint">还没有大纲。开始写作后，智能体会按标书要求制定章节大纲，并在这里实时显示。</div>
          ))}
          <div className="bw-col-title bw-conv-title">资料检索</div>
          <div className="bw-outline-search">
            <input
              aria-label="搜索项目资料"
              value={materialQuery}
              onChange={(e) => setMaterialQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void searchMaterials(); }}
              placeholder="搜索项目资料…"
            />
            <button className="bw-btn bw-btn-small" onClick={() => void searchMaterials()}>搜索</button>
          </div>
          {materialHits.map((hit, i) => (
            <div key={i} className="bw-hit" title={hit.text}>
              <span className="bw-hit-src">资料 · {hit.file}</span>
              <span className="bw-hit-snippet">{hit.text.slice(0, 60)}…</span>
            </div>
          ))}
          <div className="bw-col-title bw-conv-title">
            对话记录
          </div>
          <div className="bw-outline-search">
            <input
              aria-label="搜索对话"
              value={convQuery}
              onChange={(e) => setConvQuery(e.target.value)}
              placeholder="搜索对话…"
            />
          </div>
          <div className="bw-conv-list">
            {visibleProjectSessions.map((s) => {
              const label = conversationLabel(s, projectNameOf(s.workspacePath) ?? activeProject?.name);
              // 显示名本身已经是「新会话 · 9 分钟前」时，右侧再写一遍相对时间就是同一句话
              // 说两遍（窄窗里更挤）。只在标题类显示名（会话名 / 首条消息）时保留时间列。
              const time = SESSION_NAME_CARRIES_TIME.test(label) ? '' : relativeTime(s.updatedAt);
              return (
                <button
                  key={s.id}
                  className={`bw-conv-item${s.id === sessionId ? ' active' : ''}`}
                  title={label}
                  onClick={() => openConversation(s.id)}
                >
                  <span className="bw-conv-name">{label}</span>
                  {time && <span className="bw-conv-time">{time}</span>}
                </button>
              );
            })}
            {projectSessions.length > 0 && visibleProjectSessions.length === 0 && (
              <div className="bw-hint">没有匹配的对话。</div>
            )}
          </div>
        </aside>

        <main className="bw-col bw-manuscript">
          <div className="bw-col-title">
            {editingChapterId
              ? (activeProject?.chapters.find((c) => c.id === editingChapterId)?.title ?? '章节编辑')
              : '全文 · 只读'}
          </div>
          <WysiwygEditor
            value={chapterText}
            sessionId={sessionId}
            dirty={chapterDirty}
            onChange={(next: string) => {
              setChapterText(next);
              markChapterDirty(true);
              if (activeProject && activeChapter) {
                writeChapterDraft(activeProject.id, {
                  chapterId: activeChapter,
                  text: next,
                  baseText: chapterBaseRef.current,
                  savedAt: Date.now(),
                });
                setDraftChapterIds(listDraftChapterIds(activeProject.id));
              }
            }}
            onSave={async () => { await saveChapter(); setEditingChapterId(null); }}
            onEditFigure={openFigureSource}
            onRetryFigure={(name) => void retryFigure(name)}
            onRemoveFigure={(src) => void removeFigureReference(src)}
            onKeepManualFigure={(name) => void keepManualFigure(name)}
            onRedrawManualFigure={(name) => void redrawManualFigure(name)}
            onOpenFigureFailures={() => setFigureFailuresOpen(true)}
            chapters={fullChapters}
            editingChapterId={editingChapterId}
            onEditChapter={(id) => void editChapterFromBlock(id)}
            fallbackEditId={focusedChapterId ?? activeChapter}
            scrollTarget={scrollTarget ?? undefined}
            placeholder="在此撰写章节正文…"
          />
          <div className="bw-editor-bar">
            {editingChapterId && (
              <>
                <button
                  className="bw-btn bw-btn-primary"
                  onClick={async () => { await saveChapter(); setEditingChapterId(null); }}
                >
                  保存并返回
                </button>
                <button className="bw-btn" onClick={() => void generateFigure()}>从对话生成图表</button>
              </>
            )}
            <button
              className="bw-btn"
              data-testid="figures-reconcile"
              disabled={figureReconcileBusy}
              title="重新对账 output/figures：有图源但没有位图（或被删掉）的图由管线补齐；正文引用、图序不变，人工换过的图不覆盖"
              onClick={() => void reconcileFigures()}
            >{figureReconcileBusy ? '检查中…' : '重新检查并补齐'}</button>
            {/* 渠道 2：固定槽位。空着也占位，提示出现/消失都不推挤正文（旧写法
                `{status && <span>}` 一出现就把编辑区顶上去一点）。 */}
            <StatusSlot
              text={status}
              tone={statusTone}
              onDetail={(full) => setDetailPayload({ title: '提示详情', payload: full })}
            />
            {/* S1 (P1-17)：正文已保存但快照失败时，这里给一个真的能重做的入口。 */}
            {snapshotRetry && (
              <button
                className="bw-btn bw-btn-small"
                data-testid="snapshot-retry"
                title={`重试为「${snapshotRetry.title}」补生成版本快照`}
                onClick={() => void retrySnapshot()}
              >重试版本快照（{snapshotRetry.title}）</button>
            )}
          </div>
        </main>

        {/* 右栏对话区使用标书专用物理副本 standard-chat-bid.tsx：
            与 general chat 不共用组件；标书只注入领域 UI（补丁应用、引用来源）。 */}
        <div
          className="bw-splitter"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整对话区宽度"
          tabIndex={0}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            chatDragRef.current = { startX: event.clientX, startWidth: columnPlan.chatWidth };
          }}
          onPointerMove={(event) => {
            const drag = chatDragRef.current;
            if (!drag) return;
            setChatWidth(clampChatWidth(drag.startWidth - (event.clientX - drag.startX)));
          }}
          onPointerUp={() => {
            if (chatDragRef.current) persistChatWidth(chatWidth);
            chatDragRef.current = null;
          }}
          onKeyDown={(event) => {
            const step = event.key === 'ArrowLeft' ? 24 : event.key === 'ArrowRight' ? -24 : 0;
            if (!step) return;
            event.preventDefault();
            const next = clampChatWidth(columnPlan.chatWidth + step);
            setChatWidth(next);
            persistChatWidth(next);
          }}
        />
        <aside className="bw-col bw-conversation">
          {citationsExtra}
          <BidChatSurface
            agent={agent}
            sessionId={sessionId}
            mode={mode}
            session={session}
            actions={actions}
            title={title}
            draft={draftProp}
            active={active}
            hideWorkspace
            emptySessionView="create-session"
            promptOptions={{ allowDegradedKnowledge: true }}
            emptyCopy={{ hint: '发送消息开始写作或微调…' }}
            onBeforeSend={guardSetupSend}
            renderAssistantMessage={renderAssistantMessage}
            headerExtra={chatHeadExtra}
          />
        </aside>
      </div>
      {versionPanelOpen && activeProject && sessionId && (
        <VersionPanel
          sessionId={sessionId}
          chapters={activeProject.chapters}
          currentVersion={activeProject.version}
          onRestore={restoreProjectVersion}
          onClose={() => setVersionPanelOpen(false)}
        />
      )}
      {/* 渠道 3：结果（瞬时）+ 渠道 4：明细（清单只进弹窗、可复制）。
          「重新检查并补齐」不再有一个自己的结果面板：它只是对账 + 报告还缺什么。
          缺图清单与导出闸门同一判据，所以两处的句子也由同一个函数（describeExportBlock）生成。 */}
      {figureReconcileNotice && (
        <NoticeStack testId="figure-notices">
          <NoticeToast
            text={figureReconcileNotice.text}
            tone={figureReconcileNotice.tone}
            testId="figure-reconcile-toast"
            onDismiss={() => setFigureReconcileNotice(null)}
          >
            {figureReconcileNotice.detail && (
              <button
                type="button"
                className="bw-link-btn"
                data-testid="figure-reconcile-detail"
                onClick={() => setDetailPayload(figureReconcileNotice.detail!)}
              >查看清单</button>
            )}
          </NoticeToast>
        </NoticeStack>
      )}
      {/* 渠道 4：图元源码进弹窗（定高滚动 + 复制）。这一块以前是**裸 DOM**：
          `.bw-modal-*` 一个 CSS 都没有，点「编辑图源」时 `output/figures/<name>.json`
          的全文作为一段普通块追加到工作台末尾，页面整体上移、正文里出现一坨裸 JSON。 */}
      <PayloadDialog
        open={Boolean(editingFigure)}
        title="编辑图源（高级）"
        meta={editingFigure ? `output/figures/${editingFigure.name}.json` : ''}
        hint="改动需结构合法，保存后自动重绘"
        payload={editingFigure?.source ?? ''}
        editable
        onChange={(next) => setEditingFigure((prev) => (prev ? { ...prev, source: next } : prev))}
        onClose={() => setEditingFigure(null)}
        testId="figure-source-dialog"
        actions={<button className="bw-btn bw-btn-primary" onClick={() => void saveFigureSource()}>保存并重绘</button>}
      />
      {/* 渠道 4 的通用出口：状态条上认出来是 payload 的提示，详情在这里看、可复制。 */}
      <PayloadDialog
        open={Boolean(detailPayload)}
        title={detailPayload?.title ?? '提示详情'}
        summary={detailPayload?.summary}
        payload={detailPayload?.payload ?? ''}
        onClose={() => setDetailPayload(null)}
        testId="notice-detail-dialog"
      />
      {/* P1b：图表失败清单（渠道 4）——明细来自 `pipeline` 事件流，不轮询；可复制。 */}
      <PayloadDialog
        open={figureFailuresOpen}
        title={`图表异常（${figureFailures.length}）`}
        meta={activeProject?.workspacePath ? `${activeProject.workspacePath} · output/figures` : 'output/figures'}
        summary={figureFailureSummary}
        hint="修好图源或点「重试」后再导出"
        payload={JSON.stringify({ figures: figureFailures, reconcile: figurePipeline.reconcile }, null, 2)}
        onClose={() => setFigureFailuresOpen(false)}
        testId="figure-failures-dialog"
      />
      {/* P0-4：「共 N 处素材待人工替换」清单（占位图 + 封面字段，可复制）。 */}
      <PayloadDialog
        open={materialsOpen}
        title={pendingMaterialsSummary(exportMaterials)}
        meta="裁下这份清单，逐处替换完再打印"
        summary={pendingMaterialsSummary(exportMaterials)}
        hint="占位图不影响导出，替换后版面会自动调整"
        payload={pendingMaterialsPayload(exportMaterials)}
        onClose={() => setMaterialsOpen(false)}
        testId="export-materials-dialog"
      />
      {/* P2 交付闸门：缺图/版本变化/未完成态的可复制清单（哪张图、哪一章、什么原因）。 */}
      <PayloadDialog
        open={Boolean(exportGate)}
        title={exportGate?.title ?? '导出被拦'}
        meta="裁下这几行发给同事，或在工作区补齐图源后再导出"
        summary={exportBlocked ?? undefined}
        hint="导出没有生成任何文件；补回图源（管线会自动重编）后再次导出"
        payload={exportGate?.payload ?? ''}
        onClose={() => setExportGate(null)}
        testId="export-gate-dialog"
      />
    </div>
  );
}
