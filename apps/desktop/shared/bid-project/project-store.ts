/**
 * project.json data model + CRUD over the generic P1 workspace file IPC.
 * Agent-local logic — no platform changes, no business branch in platform core.
 * All reads/writes are fenced by the P1 service (Workspace Admission + audit).
 */
import type { SparkiiApi, WorkspaceFileResult } from '../../src/types/sparkii-api.js';
import { chapterProgress, chapterStatusOf, type ChapterStatus } from './chapter-status.js';
import { forgetCachedProject } from './project-list-cache.js';

/**
 * 写盘用的最小端口：渲染层是 `window.sparkii`，主进程是 fenced
 * `workspace-file-service` 的适配器（见 `electron/main/bid-import-host.ts`）。
 * **同一个** `writeProject` 给两边用 —— 主进程另写一条 `project.json` 路径会漏掉
 * `forgetCachedProject` 与 `progress` 归一（plan §6-C2）。
 */
export type ProjectStoreApi = Pick<
  SparkiiApi,
  'workspaceRead' | 'workspaceWrite' | 'workspaceMkdir'
>;

export interface Chapter {
  id: string;
  title: string;
  file?: string;
  blockId?: string;
  /**
   * 四态：未开始 `todo` / 草稿 `draft` / 待复核 `review` / 定稿 `final`。
   * 老项目没有这个字段 → 按 `todo` 读（`normalizeChapterStatus`），不迁移、不改盘；
   * 早期三值 `todo/editing/done` 分别读成 `todo/draft/final`。
   */
  status?: ChapterStatus;
}

export interface KnowledgeBase {
  datasetId: string;
  name: string;
}

/**
 * 机器可读的来源留痕：**只有**「招标雷达 → 标书写作」导进来的项目才有。
 *
 * 为什么要有它：`input/来源-招标雷达.md` 里虽然写了商机 id，但那是给人看的；
 * 跨导航判重（切到标书写作再切回雷达）需要一个能直接读的字段，否则同一商机
 * 会被重复导入成第二份项目。判重的主进程侧只认 `targetTenderId`，不看别的。
 *
 * 手动新建的项目**不写**这个字段；历史项目反序列化后是 `undefined`，不做迁移。
 */
export interface ProjectSourceSnapshot {
  /** 平台原始标题（不截断；展示截断由 UI 处理）。 */
  title: string;
  /** 平台原始 purchaser。 */
  buyer?: string;
  /** 平台 RFC3339 原值（含本地偏移也可；无则省略）。 */
  deadline?: string;
  /** 平台公告内容版本（`contentVersion`，兼容旧响应用 `version`）。 */
  contentVersion?: number;
  /** epoch ms，导入核实时刻。 */
  fetchedAt: number;
}

export interface ProjectSource {
  kind: 'tender-radar';
  /** 商机 id（雷达侧的 `targetTenderId`）：判重的键。 */
  targetTenderId: string;
  /** P2 additive: 来源机会 id；判重仍只看 targetTenderId。 */
  opportunityId?: string;
  /** 导入时刻（毫秒）：同一商机有多份时取最新的一份。 */
  importedAt: number;
  /** 平台 userId；缺省/空视为 `'local'`（待认领）。 */
  accountId?: string;
  /** 导入时主进程核实过的商机快照（桌面本地结构，平台不解析/回传）。 */
  snapshot?: ProjectSourceSnapshot;
}

export interface ProjectFile {
  id: string;
  name: string;
  client?: string | null;
  deadline?: string | null;
  projectCode?: string | null;
  template?: string | null;
  /**
   * setup    = project skeleton created, user has NOT confirmed writing yet;
   *            no LLM turn has been dispatched. Reference info can be added.
   * drafting = user confirmed; the collaborative writing session has started.
   * exported = final DOCX was compiled.
   */
  status: 'setup' | 'drafting' | 'exported';
  workspacePath: string;
  knowledgeBases: KnowledgeBase[];
  /** 来源（只在雷达导入时存在；手动新建 / 历史项目没有）。 */
  source?: ProjectSource;
  /**
   * 旧 `handoff.json`（`sparkiiHandoff: 1`）的消费标记（PR-2 兼容用，一个发布周期后删）。
   * 交接单只读一次、建一次；写进 project.json 后，同一份不会再被读第二遍。
   * 新流程（项目由主进程建好）也会写它：交接单已被消费。
   */
  handoffConsumedAt?: number;
  chapters: Chapter[];
  progress: { done: number; total: number };
  version: number;
  createdAt: number;
  updatedAt: number;
}

export const PROJECT_FILE = 'project.json';

/**
 * 大纲不是预置的：新建项目时章节列表为空，由智能体根据招标文件/补充需求
 * 生成（outline 技能），并通过 write 工具更新 project.json 的 chapters 字段。
 */
export const EMPTY_CHAPTERS: Chapter[] = [];

function api(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

export function newProject(input: {
  id: string;
  name: string;
  workspacePath: string;
  client?: string;
  deadline?: string;
  projectCode?: string;
  template?: string;
  knowledgeBases?: KnowledgeBase[];
  source?: ProjectSource;
  /** 旧 `handoff.json` 已消费的标记（一个发布周期的兼容字段，见 `ProjectFile`）。 */
  handoffConsumedAt?: number;
}): ProjectFile {
  const now = Date.now();
  return {
    id: input.id,
    name: input.name,
    client: input.client ?? null,
    deadline: input.deadline ?? null,
    projectCode: input.projectCode ?? null,
    template: input.template ?? null,
    status: 'setup',
    workspacePath: input.workspacePath,
    knowledgeBases: input.knowledgeBases ?? [],
    ...(input.source ? { source: { ...input.source } } : {}),
    ...(input.handoffConsumedAt ? { handoffConsumedAt: input.handoffConsumedAt } : {}),
    chapters: EMPTY_CHAPTERS.map((c) => ({ ...c })),
    progress: { done: 0, total: EMPTY_CHAPTERS.length },
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

export async function readProject(sessionId: string): Promise<ProjectFile | null> {
  const r: WorkspaceFileResult = await api().workspaceRead({ sessionId, path: PROJECT_FILE });
  if (!r.ok || typeof r.content !== 'string') return null;
  try {
    return normalizeProject(JSON.parse(r.content) as ProjectFile);
  } catch {
    return null;
  }
}

/**
 * 读后归一化（只在内存里）：缺 `status` / 写着早期三值的章节统一成四态，
 * 下游（徽标、进度、导出前校验）不必各自猜一遍。**不写盘**——老文件保持不变，
 * 只有用户真的动了大纲或状态才落新值。
 */
/**
 * 章节 id 容错归一化：真实模型通过 write 工具改 project.json 时可能把 chapters[].id
 * 写成 number（1/2）——下游按点分层的 `id.split('.')` 会直接 TypeError 崩整页。
 * 这里在读写入口统一收口：字符串去空白；有限数字转 `String(n)`；空/非法按位置生成
 * 占位 id；重复 id 追加 `-2`/`-3`（绝不丢章节，保留原顺序与未知字段）。
 */
export function normalizeChapterId(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'bigint') return String(raw);
  return '';
}

export function normalizeChapters(rawChapters: unknown): Chapter[] {
  if (!Array.isArray(rawChapters)) return [];
  const used = new Set<string>();
  const out: Chapter[] = [];
  rawChapters.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const record = raw as Record<string, unknown>;
    const base = normalizeChapterId(record.id) || String(index + 1);
    let id = base;
    let suffix = 2;
    while (used.has(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(id);
    out.push({
      ...(record as unknown as Chapter),
      id,
      title: typeof record.title === 'string'
        ? record.title
        : (record.title == null ? '' : String(record.title)),
    });
  });
  return out;
}

export function normalizeProject(project: ProjectFile): ProjectFile {
  const chapters = normalizeChapters(project.chapters);
  return {
    ...project,
    // 来源只认形状对的那一种：手写/半截的 `source` 一律当成没有（否则判重会误命中）。
    source: normalizeSource(project.source),
    chapters: chapters.map((chapter) => ({ ...chapter, status: chapterStatusOf(chapter) })),
  };
}

/**
 * 立项卡顶部那行固定说明里的时间：`12-06 14:32`（本地时区，当年不写年份）。
 * 为什么不用相对时间（「3 分钟前」）：这一行是**恒定的来源说明**，不是刚发生的事——
 * 「刚导入」与「上周导入」的差别由绝对时间说清，不需要一个会自己变旧的词。
 * 时间戳不可用（0 / NaN）时返回空串，调用点据此不写「· 导入」。
 */
export function formatImportedAt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * `snapshot` 白名单/类型校验：缺字段或非法按缺失，不编造。
 * `title`（必填字符串）或 `fetchedAt`（必填有限数字）不合法时整个 snapshot 视为缺失。
 */
export function normalizeSourceSnapshot(value: unknown): ProjectSourceSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.title !== 'string') return undefined;
  if (typeof record.fetchedAt !== 'number' || !Number.isFinite(record.fetchedAt)) return undefined;
  const buyer = typeof record.buyer === 'string' && record.buyer.trim() ? record.buyer : undefined;
  const deadline = typeof record.deadline === 'string' && record.deadline.trim() ? record.deadline : undefined;
  const contentVersion = typeof record.contentVersion === 'number' && Number.isFinite(record.contentVersion)
    ? record.contentVersion
    : undefined;
  return {
    title: record.title,
    ...(buyer !== undefined ? { buyer } : {}),
    ...(deadline !== undefined ? { deadline } : {}),
    ...(contentVersion !== undefined ? { contentVersion } : {}),
    fetchedAt: record.fetchedAt,
  };
}

/**
 * 从主进程核实过的 `GET /v1/tenders/:id` 响应构造 snapshot。
 * 只取白名单字段；title 非字符串或关键字段缺失时不编造（返回 undefined）。
 */
export function snapshotFromTender(tender: Record<string, unknown>, fetchedAt: number = Date.now()): ProjectSourceSnapshot | undefined {
  if (typeof tender.title !== 'string') return undefined;
  const rawBuyer = typeof tender.purchaser === 'string' && tender.purchaser.trim()
    ? tender.purchaser
    : (typeof tender.buyer === 'string' && tender.buyer.trim() ? tender.buyer : undefined);
  const rawDeadline = typeof tender.deadline === 'string' && tender.deadline.trim() ? tender.deadline : undefined;
  const rawVersion = typeof tender.contentVersion === 'number' && Number.isFinite(tender.contentVersion)
    ? tender.contentVersion
    : (typeof tender.version === 'number' && Number.isFinite(tender.version) ? tender.version : undefined);
  return {
    title: tender.title,
    ...(rawBuyer !== undefined ? { buyer: rawBuyer } : {}),
    ...(rawDeadline !== undefined ? { deadline: rawDeadline } : {}),
    ...(rawVersion !== undefined ? { contentVersion: rawVersion } : {}),
    fetchedAt,
  };
}

/** 有效归属：缺省/空 accountId 即 `'local'`（待认领）。 */
export function effectiveAccountId(source?: Pick<ProjectSource, 'accountId'> | null): string {
  const value = typeof source?.accountId === 'string' ? source.accountId.trim() : '';
  return value || 'local';
}

/** `source` 的形状校验：kind 必须是 `tender-radar`，targetTenderId 非空；否则 undefined。 */
export function normalizeSource(value: unknown): ProjectSource | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind !== 'tender-radar') return undefined;
  const targetTenderId = typeof record.targetTenderId === 'string' ? record.targetTenderId.trim() : '';
  if (!targetTenderId) return undefined;
  const importedAt = typeof record.importedAt === 'number' && Number.isFinite(record.importedAt) ? record.importedAt : 0;
  const accountId = typeof record.accountId === 'string' && record.accountId.trim()
    ? record.accountId.trim()
    : undefined;
  const opportunityId = typeof record.opportunityId === 'string' && record.opportunityId.trim()
    ? record.opportunityId.trim()
    : undefined;
  const snapshot = normalizeSourceSnapshot(record.snapshot);
  return {
    kind: 'tender-radar',
    targetTenderId,
    importedAt,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(opportunityId !== undefined ? { opportunityId } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
  };
}

export async function writeProject(
  sessionId: string,
  project: ProjectFile,
  apiOverride?: ProjectStoreApi,
): Promise<boolean> {
  // 唯一写路径：顺手归一化 chapters（数字 id 等）并把 `progress` 对齐成真实定稿数，
  // 别让文件里留着 0/0 的装饰数字或被模型写坏的章节 id。
  const normalized = normalizeProject(project);
  const next = { ...normalized, progress: chapterProgress(normalized.chapters), updatedAt: Date.now() };
  const store = apiOverride ?? api();
  const r: WorkspaceFileResult = await store.workspaceWrite({
    sessionId,
    path: PROJECT_FILE,
    content: JSON.stringify(next, null, 2),
  });
  // 唯一写路径 = 唯一失效点：project.json 一变，列表的持久缓存立刻作废，
  // 下一次打开列表必然重读这一行（导出 / 保存 / 改章节状态 / 换项目都走这里）。
  if (r.ok) forgetCachedProject(next);
  return r.ok;
}

/** Ensure the workspace skeleton (input/output/manuscript/figures/versions/final) exists. */
export async function ensureSkeleton(sessionId: string, apiOverride?: ProjectStoreApi): Promise<void> {
  const dirs = [
    'input',
    'output',
    'output/manuscript',
    'output/figures',
    'output/versions',
    'output/final',
  ];
  // Independent paths — mkdir is recursive in the fenced IPC, so order does not
  // matter. Parallel cuts six serial admission+audit round trips on project
  // creation (perf; no change to path validation or audit semantics).
  const store = apiOverride ?? api();
  await Promise.all(dirs.map((path) => store.workspaceMkdir({ sessionId, path })));
}

export async function readChapter(sessionId: string, file: string): Promise<string> {
  const r: WorkspaceFileResult = await api().workspaceRead({
    sessionId,
    path: `output/manuscript/${file}`,
  });
  return r.ok && typeof r.content === 'string' ? r.content : '';
}

export async function writeChapter(sessionId: string, file: string, content: string): Promise<boolean> {
  const r: WorkspaceFileResult = await api().workspaceWrite({
    sessionId,
    path: `output/manuscript/${file}`,
    content,
  });
  return r.ok;
}
