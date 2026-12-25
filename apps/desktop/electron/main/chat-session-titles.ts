/**
 * `project.json` 的展示标题 **与** 来源字段（main process only）。
 *
 * Why this module exists: a session whose Pi jsonl has no `name` yet (a project
 * created but never chatted with, or right after a restart) has no title of its
 * own, so the list falls back to the workspace's `project.json.name`. That read
 * must go through the fenced workspace-file service — but the fence is not
 * cheap: `admitWorkspace` walks ~100 canonical path probes per call (see
 * runtime.ts: the reparse-point attribute reader is a resident native probe
 * precisely because of that). Doing it once per session, serially, is what made
 * the list take seconds on real machines.
 *
 * So this module keeps the fence and removes the amplification:
 *  - **per workspace, not per session** — sessions that share a workspace share
 *    one project file and therefore one read (a real machine has many sessions
 *    per project);
 *  - **bounded concurrency** — cold scans overlap independent admissions
 *    instead of paying them one after another;
 *  - **mtime revalidation** — a warm call only `stat`s `project.json` and reuses
 *    the cached value while the file is untouched, so a steady-state list does
 *    no admission at all. A rename/edit/new project bumps mtime and the next
 *    call reads again, which is the invalidation rule.
 *
 * PR-4a reuses exactly this machinery for one more reader: 「这条商机是不是已经
 * 导入过一份标书项目」(`findLatestBySource`)。它要读的是同一批 `project.json`，
 * 而「按工作区去重 + 4 路并发 + mtime 缓存」三件事完全一样，所以**不另写遍历器**：
 * 缓存里存的是解析后的摘要（标题 / 状态 / 来源），两个读者各取所需。
 *
 * Security note: the cache is keyed by `workspacePath`, but the file is never
 * read by that path. Content still comes from the fenced service, keyed by a
 * real session record id — the same session whose row is waiting for the title
 * (or whose project is being matched), so the admitted workspace is the one the
 * row actually belongs to. Only the *mtime* of the candidate path is taken
 * directly (no content, no bytes leave the main process), and only to decide
 * whether the cached value is stale.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeSourceSnapshot, type ProjectSourceSnapshot } from '../../shared/bid-project/project-store.js';

/** The subset of a list row this resolver reads and writes. */
export interface ChatSessionTitleRow {
  id: string;
  title?: string;
  workspacePath?: string;
}

/** Result shape of the fenced workspace-file `read` op (`WorkspaceFileResult`). */
export type FencedReadResult =
  | { ok: true; content?: unknown }
  | { ok: false };

/** `project.json.source` 里判重相关的部分（只在雷达导入的项目上有）。 */
export interface ProjectSourceTag {
  kind?: string;
  targetTenderId?: string;
  importedAt?: number;
  accountId?: string;
  opportunityId?: string;
  snapshot?: ProjectSourceSnapshot;
}

/** 缓存里存的解析结果：标题、状态、来源、项目 id 一次解析，多个读者共用。 */
export interface ProjectFileSummary {
  /** `project.json.id`（导入命令返回给渲染层的那份 id）。 */
  id?: string;
  name?: string;
  status?: string;
  source?: ProjectSourceTag;
}

/** 判重命中：一份 `project.json.source` 匹配的已导入项目。 */
export interface ProjectSourceHit {
  /** 该工作区的会话 id（渲染层用它 `openAgentSession`，**不**新建任何东西）。 */
  sessionId: string;
  workspacePath: string;
  /** `project.json.id`。 */
  projectId?: string;
  /** `project.json.name`。 */
  name?: string;
  /** `project.json.status`（`setup` / `drafting` / `exported`）。 */
  status?: string;
  /** `source.importedAt`（缺失按 0 算，只用于多份并存时选最新）。 */
  importedAt: number;
  /** 原始 source（含 accountId/snapshot，用于降级展示与归属判定）。 */
  source?: ProjectSourceTag;
}

export interface ProjectTitleResolverDeps {
  /**
   * Fenced `project.json` read for one session. Must stay keyed by a session id
   * (never by a bare workspace path) — that is the security contract.
   */
  readProjectFile: (sessionId: string) => Promise<FencedReadResult>;
  /** mtime of `<workspacePath>/project.json` in ms, or null when absent. */
  projectMtime?: (workspacePath: string) => Promise<number | null>;
  /** Max concurrent fenced reads during one scan. */
  concurrency?: number;
  /** Max cached workspaces (oldest insertion evicted first). */
  cacheLimit?: number;
}

export interface ProjectTitleResolver {
  /** Fill `row.title` for every untitled row that has a readable project.json. */
  apply: (rows: ChatSessionTitleRow[]) => Promise<void>;
  /**
   * 按来源键找「已经导入过的那一份」：扫这些会话所在工作区的 `project.json`，
   * 取 `source` 命中且 `importedAt` 最新的一份（plan §6-C3 的 supersede 规则）。
   * **只读**：不建会话、不建工作区，读不到就是 `null`。
   */
  findLatestBySource: (
    rows: ChatSessionTitleRow[],
    match: (source: ProjectSourceTag) => boolean,
  ) => Promise<ProjectSourceHit | null>;
  /**
   * 同一扫描的批量读法（PR-4 列表行）：一次把整张表要的「哪条商机已导入」查完，
   * 返回 `targetTenderId → 最新一份`。**一次调用 = 一次扫描**，不许逐行调。
   * 命中口径与 `findLatestBySource` 完全一致（同 `importedAt` 取最新 = supersede）。
   */
  findLatestBySourceBatch: (
    rows: ChatSessionTitleRow[],
    targetTenderIds: Iterable<string>,
    options?: { accept?: (source: ProjectSourceTag) => boolean },
  ) => Promise<Map<string, ProjectSourceHit>>;
  /**
   * 按当前账号归属给每个会话所在工作区分类（只返回 kind 字符串，不把 userId 交给渲染层）。
   * 复用同一份摘要缓存。
   */
  classifyOwnership: (
    rows: ChatSessionTitleRow[],
    classify: (source: ProjectSourceTag | undefined) => string,
  ) => Promise<Record<string, string>>;
  /** Drop every cached summary (tests, or a caller that knows the files moved). */
  clearCache: () => void;
  /** Cached workspace count (diagnostics). */
  cacheSize: () => number;
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_CACHE_LIMIT = 512;

interface CacheEntry {
  mtime: number | null;
  summary: ProjectFileSummary | null;
}

function workspaceKey(workspacePath: string): string {
  // Case-insensitive, separator-insensitive key: two rows pointing at the same
  // directory through different spellings must share one read.
  return workspacePath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

async function defaultProjectMtime(workspacePath: string): Promise<number | null> {
  try {
    const info = await stat(join(workspacePath, 'project.json'));
    return info.mtimeMs;
  } catch {
    // Missing, unreadable or redacted-away workspace: nothing to read.
    return null;
  }
}

/**
 * Same acceptance rule the list has always used for `project.json.name`, plus the
 * status / `source` the import-dedupe reader needs. One parse, one cache entry.
 */
function summaryFromResult(result: FencedReadResult): ProjectFileSummary | null {
  if (!result.ok || typeof result.content !== 'string') return null;
  try {
    const parsed = JSON.parse(result.content) as { id?: unknown; name?: unknown; status?: unknown; source?: unknown };
    const summary: ProjectFileSummary = {};
    if (typeof parsed?.id === 'string' && parsed.id.trim()) summary.id = parsed.id.trim();
    if (typeof parsed?.name === 'string' && parsed.name.trim()) summary.name = parsed.name.trim();
    if (typeof parsed?.status === 'string') summary.status = parsed.status;
    const source = sourceTag(parsed?.source);
    if (source) summary.source = source;
    return summary;
  } catch {
    // Malformed project.json must not fail the list; keep the original fallback.
  }
  return null;
}

/** `source` 只在 shape 对时才算数：没有 `targetTenderId` 的对象判重时会误命中。 */
function sourceTag(value: unknown): ProjectSourceTag | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const targetTenderId = typeof record.targetTenderId === 'string' ? record.targetTenderId.trim() : '';
  if (!targetTenderId) return undefined;
  const accountId = typeof record.accountId === 'string' && record.accountId.trim()
    ? record.accountId.trim()
    : undefined;
  const opportunityId = typeof record.opportunityId === 'string' && record.opportunityId.trim()
    ? record.opportunityId.trim()
    : undefined;
  const snapshot = normalizeSourceSnapshot(record.snapshot);
  return {
    ...(typeof record.kind === 'string' ? { kind: record.kind } : {}),
    targetTenderId,
    ...(typeof record.importedAt === 'number' && Number.isFinite(record.importedAt) ? { importedAt: record.importedAt } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(opportunityId !== undefined ? { opportunityId } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
  };
}

export function createProjectTitleResolver(deps: ProjectTitleResolverDeps): ProjectTitleResolver {
  const readMtime = deps.projectMtime ?? defaultProjectMtime;
  const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_CONCURRENCY);
  const cacheLimit = Math.max(1, deps.cacheLimit ?? DEFAULT_CACHE_LIMIT);
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<ProjectFileSummary | null>>();

  const remember = (key: string, mtime: number | null, summary: ProjectFileSummary | null) => {
    cache.delete(key);
    cache.set(key, { mtime, summary });
    while (cache.size > cacheLimit) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  };

  const load = async (
    key: string,
    workspacePath: string,
    sessionId: string,
  ): Promise<ProjectFileSummary | null> => {
    const mtime = await readMtime(workspacePath);
    const cached = cache.get(key);
    if (cached && cached.mtime === mtime) return cached.summary;

    const running = inFlight.get(key);
    if (running) return running;

    const pending = (async () => {
      try {
        const summary = summaryFromResult(await deps.readProjectFile(sessionId));
        remember(key, mtime, summary);
        return summary;
      } catch {
        // A denied/failed read keeps whatever we had cached; the row just stays untitled.
        return cached?.summary ?? null;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, pending);
    return pending;
  };

  /** One worker per slot over a shared cursor: the same bounded-concurrency scan for both readers. */
  const scan = async <T>(items: T[], visit: (item: T) => Promise<void>): Promise<void> => {
    if (items.length === 0) return;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < items.length) await visit(items[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  };

  const apply = async (rows: ChatSessionTitleRow[]): Promise<void> => {
    const groups = new Map<string, { workspacePath: string; sessionId: string; rows: ChatSessionTitleRow[] }>();
    for (const row of rows) {
      if (row.title) continue;
      const workspacePath = String(row.workspacePath ?? '').trim();
      if (!workspacePath) continue;
      const key = workspaceKey(workspacePath);
      const group = groups.get(key);
      if (group) group.rows.push(row);
      else groups.set(key, { workspacePath, sessionId: row.id, rows: [row] });
    }
    await scan([...groups.entries()], async ([key, group]) => {
      const title = (await load(key, group.workspacePath, group.sessionId))?.name;
      if (!title) return;
      for (const row of group.rows) {
        if (!row.title) row.title = title;
      }
    });
  };

  /**
   * 一次扫描、多个键：`keyOf` 把一份 `source` 映射成“它属于哪个查询键”（不在本次查询里就 null）。
   * 同一键命中多份时取 `importedAt` 最新的一份（plan §6-C3 的 supersede），其余照常留在盘上。
   */
  const scanSources = async (
    rows: ChatSessionTitleRow[],
    keyOf: (source: ProjectSourceTag) => string | null,
    accept?: (source: ProjectSourceTag) => boolean,
  ): Promise<Map<string, ProjectSourceHit>> => {
    // 与 `apply` 的同一份去重口径：同一工作区只读一次；这里**不**按标题过滤，
    // 有标题的会话也可能是那个项目（标题是 Pi jsonl 的 name，不是判重依据）。
    const groups = new Map<string, { workspacePath: string; sessionId: string }>();
    for (const row of rows) {
      const workspacePath = String(row.workspacePath ?? '').trim();
      if (!workspacePath) continue;
      const key = workspaceKey(workspacePath);
      if (!groups.has(key)) groups.set(key, { workspacePath, sessionId: row.id });
    }
    const hits = new Map<string, ProjectSourceHit>();
    await scan([...groups.entries()], async ([key, group]) => {
      const summary = await load(key, group.workspacePath, group.sessionId);
      const source = summary?.source;
      if (!summary || !source) return;
      if (accept && !accept(source)) return;
      const target = keyOf(source);
      if (!target) return;
      const hit: ProjectSourceHit = {
        sessionId: group.sessionId,
        workspacePath: group.workspacePath,
        ...(summary.id ? { projectId: summary.id } : {}),
        ...(summary.name ? { name: summary.name } : {}),
        ...(summary.status ? { status: summary.status } : {}),
        importedAt: source.importedAt ?? 0,
        source,
      };
      const current = hits.get(target);
      // supersede（plan §6-C3）：同一商机多份时，`importedAt` 最新的那份是当前项目。
      if (!current || hit.importedAt > current.importedAt) hits.set(target, hit);
    });
    return hits;
  };

  const findLatestBySource = async (
    rows: ChatSessionTitleRow[],
    match: (source: ProjectSourceTag) => boolean,
  ): Promise<ProjectSourceHit | null> => {
    const hits = await scanSources(rows, (source) => (match(source) ? 'hit' : null));
    return hits.get('hit') ?? null;
  };

  const findLatestBySourceBatch = async (
    rows: ChatSessionTitleRow[],
    targetTenderIds: Iterable<string>,
    options?: { accept?: (source: ProjectSourceTag) => boolean },
  ): Promise<Map<string, ProjectSourceHit>> => {
    const targets = new Set<string>();
    for (const value of targetTenderIds) {
      const target = typeof value === 'string' ? value.trim() : '';
      if (target) targets.add(target);
    }
    if (targets.size === 0) return new Map();
    return scanSources(rows, (source) => {
      const target = source.targetTenderId;
      return target && targets.has(target) ? target : null;
    }, options?.accept);
  };

  const classifyOwnership = async (
    rows: ChatSessionTitleRow[],
    classify: (source: ProjectSourceTag | undefined) => string,
  ): Promise<Record<string, string>> => {
    const groups = new Map<string, { workspacePath: string; sessionId: string; ids: string[] }>();
    for (const row of rows) {
      const workspacePath = String(row.workspacePath ?? '').trim();
      if (!workspacePath) continue;
      const key = workspaceKey(workspacePath);
      const group = groups.get(key);
      if (group) group.ids.push(row.id);
      else groups.set(key, { workspacePath, sessionId: row.id, ids: [row.id] });
    }
    const out: Record<string, string> = {};
    await scan([...groups.entries()], async ([key, group]) => {
      const summary = await load(key, group.workspacePath, group.sessionId);
      const kind = classify(summary?.source);
      for (const id of group.ids) out[id] = kind;
    });
    return out;
  };

  return {
    apply,
    findLatestBySource,
    findLatestBySourceBatch,
    classifyOwnership,
    clearCache: () => {
      cache.clear();
      inFlight.clear();
    },
    cacheSize: () => cache.size,
  };
}
