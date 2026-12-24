/**
 * 标书项目列表的持久摘要缓存（真机 17 个项目 9.8s / 13.6s → 1–2s 级）。
 *
 * 问题不在算，在**读**：每次面板挂载都 `listChatSessions` + 逐工作区读
 * `project.json`，再逐项目读 `output/requirements-summary.json` —— 17 个工作区
 * 34 次 P1 工作区读，每次都要过 Workspace Admission（canonical + 逐级 reparse 探测）、
 * 打开文件、写审计。切到别的智能体再切回来等于把这一整套重付一遍。
 *
 * 这里的做法：把"上次读到的 project.json + 已保存的核对摘要"按工作区存进
 * localStorage，列表首屏**先用它画**（0 次文件读），再在后台按需补读。
 *
 * 失效规则（三条，缺一不可）：
 *  1. `project.json` 变了：`writeProject` 是唯一写路径，写成功就丢掉这条缓存
 *     （见 `forgetCachedProject`），下次刷新必然重读；
 *  2. 别人动了项目（智能体 write 工具 / 别的窗口）：会话目录的 `updatedAt` 是
 *     mtime 的代理（与 `App.tsx` 的项目名缓存同口径），`stamp` 落后就重读；
 *  3. 兜底 TTL：`project.json` 被外部改了、会话却没有任何新条目时（mtime 代理看不见），
 *     `PROJECT_LIST_CACHE_TTL_MS` 之后仍会重读一次。
 *
 * 纯逻辑 + 可注入 storage：不碰 IPC、不碰 React，测试不需要 jsdom 之外的脚手架。
 */
import type { RequirementSummary } from '../../agents/bid-writing/surface/requirement-coverage.js';
import type { UnreadableProjectRef } from '../../agents/bid-writing/surface/project-list.js';
import type { ProjectFile } from './project-store.js';
import { isOpaqueProjectScope, projectOwnership, type ProjectAccountView } from './project-ownership.js';

/** 旧全局 key（升级时丢弃，可重建）。 */
export const LEGACY_PROJECT_LIST_CACHE_KEY = 'bw:project-list:cache:v1';
/** @deprecated use `projectListCacheKey(accountKey)` — kept for legacy cleanup/tests. */
export const PROJECT_LIST_CACHE_KEY = LEGACY_PROJECT_LIST_CACHE_KEY;
export const PROJECT_LIST_CACHE_KEY_PREFIX = 'bw:project-list:cache:v2:';
export const DEFAULT_PROJECT_LIST_CACHE_ACCOUNT = 'local';

/** 账号作用域缓存 key：`bw:project-list:cache:v2:<scopeId>`（scopeId 为不透明值，不含 userId）。 */
export function projectListCacheKey(scopeId: string): string {
  const key = String(scopeId ?? '').trim() || DEFAULT_PROJECT_LIST_CACHE_ACCOUNT;
  return `${PROJECT_LIST_CACHE_KEY_PREFIX}${encodeURIComponent(key)}`;
}

/** 兜底寿命：mtime 代理看不见的改动（外部进程改 project.json）最多旧这么久。 */
export const PROJECT_LIST_CACHE_TTL_MS = 120_000;

/**
 * 会话戳前进时的重读节流（真机教训）。
 *
 * `listChatSessions` 的 `updatedAt` 是 jsonl mtime，**但壳层会用自己的覆盖值把它抬到
 * `Date.now()`**（`App.tsx` 的 `sessionOverridesRef`：新建会话 / 重命名 / 绑定都会写一次），
 * 所以“切走再切回”本身就可能让 17 个戳全前进。拿它当硬失效条件 = 每次重新挂载都全量重读。
 * 改成：戳前进只是“值得再看一眼”的提示，30s 内已经读过的就不再读。
 */
export const PROJECT_LIST_STAMP_RECHECK_MS = 30_000;

/** 缓存条目上限（工作区数）：超了按 savedAt 丢最老的，不让存储无界增长。 */
export const PROJECT_LIST_CACHE_MAX = 64;

/**
 * 后台补读的并发上限。P1 每次读都要过准入 + 审计（主进程侧排队），
 * 无限并发只是把队列堆得更长；4 路足够让 17 个项目在后台陆续补完。
 */
export const PROJECT_LIST_READ_CONCURRENCY = 4;

/** 一条工作区的列表快照：上次读到的 project.json + 已保存的核对摘要。 */
export interface ProjectListCacheEntry {
  workspacePath: string;
  /** 这条工作区当前用的会话 id（导出 / 摘要读取都按它走）。 */
  sessionId: string;
  /** 会话标题；没有就工作区目录名。首屏只能靠它给行起名（不能等目录 IPC）。 */
  name: string;
  /** 读这份数据时，会话目录里的 `updatedAt` —— mtime 代理，用于判断「有没有人动过」。 */
  stamp: number;
  /** 缓存被更新的时间（含工作台行补丁）；TTL 与排序用它。 */
  savedAt: number;
  /** **真的去读盘**的时间：戳抖动时靠它节流（见 PROJECT_LIST_STAMP_RECHECK_MS）。 */
  checkedAt: number;
  /** 行的「最近活动」时间（会话 updatedAt；读到项目后用项目自己的 updatedAt）。 */
  updatedAt: number;
  /** 读到的整份 `project.json`（含章节状态，列表的四段条靠它）；读不出来时 null。 */
  project: ProjectFile | null;
  /** 读不出来时的说法（S3：这一行不许因为缓存而消失）。正常行是 null。 */
  unreadableReason: string | null;
  /**
   * 摘要对应的**产物版本**（`output/requirements-summary.json` 的 sha256 前 16 位）。
   *
   * 以前这里是 `summaryFor = project.updatedAt`：摘要重写了但 `project.json` 没动时，
   * 列表永远显示旧分数（键选错了）。现在键就是内容哈希，对不上才重读。
   * `null` = 还没读过 / 当前主进程不提供版本；`''` = 读过了，文件确实不存在。
   */
  summaryVersion: string | null;
  /** 已保存的核对摘要（`output/requirements-summary.json`）；没读过 / 没有都是 null。 */
  summary: RequirementSummary | null;
}

export type ProjectListCache = Record<string, ProjectListCacheEntry>;

/** 只用到这两个方法，便于测试注入（node 环境没有 localStorage）。 */
export interface ProjectListCacheStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function defaultStorage(): ProjectListCacheStorage | null {
  try {
    const store = (globalThis as { localStorage?: ProjectListCacheStorage }).localStorage;
    return store ?? null;
  } catch {
    // 隐私模式 / 存储被禁用：缓存退化成"本次会话没有"，列表照旧可用。
    return null;
  }
}

type StorageOrAccount = ProjectListCacheStorage | string | null | undefined;

/** 兼容旧调用 `(storage)`、新调用 `(storage, accountKey)` / `(accountKey, storage)`。 */
function parseCacheScope(first?: StorageOrAccount, second?: StorageOrAccount): {
  storage: ProjectListCacheStorage | null;
  accountKey: string;
} {
  let storage: ProjectListCacheStorage | null | undefined;
  let accountKey: string | undefined;
  for (const arg of [first, second]) {
    if (typeof arg === 'string') accountKey = arg;
    else if (arg !== undefined) storage = arg;
  }
  return {
    storage: storage === undefined ? defaultStorage() : storage,
    accountKey: accountKey?.trim() || DEFAULT_PROJECT_LIST_CACHE_ACCOUNT,
  };
}

function removeStorageKey(storage: ProjectListCacheStorage, key: string): void {
  try {
    if (typeof storage.removeItem === 'function') storage.removeItem(key);
    else storage.setItem(key, '');
  } catch {
    // Best-effort cleanup: a blocked storage must not break logout/switch.
  }
}

/** Account switch / logout cleanup: drop the legacy v1 key and every account-scoped v2 key. */
export function clearProjectListCache(first?: StorageOrAccount, second?: StorageOrAccount): void {
  const { storage, accountKey } = parseCacheScope(first, second);
  if (!storage) return;
  removeStorageKey(storage, LEGACY_PROJECT_LIST_CACHE_KEY);
  if (typeof first === 'string' || typeof second === 'string') {
    removeStorageKey(storage, projectListCacheKey(accountKey));
  }
  const scannable = storage as ProjectListCacheStorage & { length?: number; key?: (index: number) => string | null };
  if (typeof scannable.key === 'function' && typeof scannable.length === 'number') {
    try {
      const keys: string[] = [];
      for (let index = 0; index < scannable.length; index += 1) {
        const key = scannable.key(index);
        if (typeof key === 'string' && key.startsWith(PROJECT_LIST_CACHE_KEY_PREFIX)) keys.push(key);
      }
      for (const key of keys) removeStorageKey(storage, key);
    } catch {
      // Best-effort: scanning storage must not break logout/switch cleanup.
    }
  }
}

/** 升级丢弃：移除旧全局 v1 key，以及旧版把 userId 原文写进 key 的非不透明 v2 key。 */
export function dropLegacyProjectListCache(storage: ProjectListCacheStorage | null = defaultStorage()): void {
  if (!storage) return;
  removeStorageKey(storage, LEGACY_PROJECT_LIST_CACHE_KEY);
  const scannable = storage as ProjectListCacheStorage & { length?: number; key?: (index: number) => string | null };
  if (typeof scannable.key === 'function' && typeof scannable.length === 'number') {
    try {
      const keys: string[] = [];
      for (let index = 0; index < scannable.length; index += 1) {
        const rawKey = scannable.key(index);
        if (typeof rawKey !== 'string' || !rawKey.startsWith(PROJECT_LIST_CACHE_KEY_PREFIX)) continue;
        let suffix = rawKey.slice(PROJECT_LIST_CACHE_KEY_PREFIX.length);
        try { suffix = decodeURIComponent(suffix); } catch { /* keep raw */ }
        if (!isOpaqueProjectScope(suffix)) keys.push(rawKey);
      }
      for (const key of keys) removeStorageKey(storage, key);
    } catch { /* best-effort cleanup */ }
  }
}

/** 账号切换/认领后清掉某一个账号的列表缓存。 */
export function clearProjectListCacheForAccount(
  accountKey: string,
  storage: ProjectListCacheStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  removeStorageKey(storage, projectListCacheKey(accountKey));
}

function isEntry(value: unknown): value is ProjectListCacheEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<ProjectListCacheEntry>;
  return typeof entry.workspacePath === 'string'
    && entry.workspacePath.length > 0
    && typeof entry.stamp === 'number'
    && Number.isFinite(entry.stamp)
    && typeof entry.savedAt === 'number'
    && Number.isFinite(entry.savedAt);
}

/** 宽容读取：坏 JSON / 坏条目一律丢掉，绝不让缓存把列表弄成空白。 */
export function readProjectListCache(
  first?: StorageOrAccount,
  second?: StorageOrAccount,
): ProjectListCache {
  const { storage, accountKey } = parseCacheScope(first, second);
  if (!storage) return {};
  const storageKey = projectListCacheKey(accountKey);
  let raw: string | null = null;
  try {
    raw = storage.getItem(storageKey);
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') return {};
  const out: ProjectListCache = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isEntry(value)) continue;
    out[key] = {
      ...value,
      name: typeof value.name === 'string' && value.name.trim()
        ? value.name
        : folderNameOf(value.workspacePath),
      checkedAt: Number.isFinite(value.checkedAt) ? value.checkedAt : value.savedAt,
      updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : value.savedAt,
      project: value.project ?? null,
      unreadableReason: typeof value.unreadableReason === 'string' ? value.unreadableReason : null,
      // 旧缓存里的 `summaryFor`（按 updatedAt 记的）不再可信：当作没读过，重读一次。
      summaryVersion: typeof value.summaryVersion === 'string' ? value.summaryVersion : null,
      summary: value.summary ?? null,
    };
  }
  return out;
}

/** 工作区目录名（没有会话标题时的行名）。 */
export function folderNameOf(workspacePath: string): string {
  return workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? workspacePath;
}

/** 写回（按 savedAt 截断到上限）。存储满 / 被禁用时静默降级。 */
export function writeProjectListCache(
  cache: ProjectListCache,
  first?: StorageOrAccount,
  second?: StorageOrAccount,
): void {
  const { storage, accountKey } = parseCacheScope(first, second);
  if (!storage) return;
  const entries = Object.values(cache)
    .filter((entry) => entry && typeof entry.workspacePath === 'string')
    .sort((a, b) => b.savedAt - a.savedAt)
    .slice(0, PROJECT_LIST_CACHE_MAX);
  const next: ProjectListCache = {};
  for (const entry of entries) {
    // 防御性脱敏：缓存值里绝不保留平台 userId 原文（除非是 'local' 或等于不透明 scopeId）。
    if (entry.project?.source) {
      const source = entry.project.source;
      const rawId = typeof source.accountId === 'string' ? source.accountId.trim() : '';
      const keep = rawId === 'local' || (rawId === accountKey && isOpaqueProjectScope(accountKey));
      if (rawId && !keep) {
        const nextSource = { ...source };
        delete nextSource.accountId;
        next[entry.workspacePath] = { ...entry, project: { ...entry.project, source: nextSource } };
        continue;
      }
    }
    next[entry.workspacePath] = entry;
  }
  try {
    storage.setItem(projectListCacheKey(accountKey), JSON.stringify(next));
  } catch {
    /* 配额满 / 存储禁用：这次不落盘，列表仍然正确（只是下次要重读）。 */
  }
}

/**
 * 这条缓存需要重读盘吗？
 *
 *  - 没过 TTL、戳也没动 → 不需要（重新挂载时这就是 0 次读）；
 *  - 戳前进了 → 可能有人写过项目，但戳本身会因为壳层覆盖而拖尾，
 *    所以季制到「距上次真读达 stampRecheckMs」才重读；
 *  - 过了 TTL → 无条件重读。
 */
export function cacheEntryNeedsRead(
  entry: ProjectListCacheEntry | undefined,
  sessionStamp: number,
  now: number = Date.now(),
  ttlMs: number = PROJECT_LIST_CACHE_TTL_MS,
  stampRecheckMs: number = PROJECT_LIST_STAMP_RECHECK_MS,
): boolean {
  if (!entry) return true;
  if (!Number.isFinite(entry.savedAt)) return true;
  const sinceRead = now - (Number.isFinite(entry.checkedAt) ? entry.checkedAt : entry.savedAt);
  if (sinceRead >= ttlMs) return true;
  if (Number(sessionStamp) > entry.stamp) return sinceRead >= stampRecheckMs;
  return false;
}

/** 反向说法（测试与阅读方便）：不需要重读就是“够新”。 */
export function cacheEntryIsFresh(
  entry: ProjectListCacheEntry | undefined,
  sessionStamp: number,
  now: number = Date.now(),
  ttlMs: number = PROJECT_LIST_CACHE_TTL_MS,
  stampRecheckMs: number = PROJECT_LIST_STAMP_RECHECK_MS,
): boolean {
  return !cacheEntryNeedsRead(entry, sessionStamp, now, ttlMs, stampRecheckMs);
}

/** 一条工作区的画行输入（来自会话目录，不读盘）。 */
export interface ProjectListPaintTarget {
  workspacePath: string;
  sessionId: string;
  /** 会话目录里的 updatedAt（mtime 代理）。 */
  stamp: number;
  /** 「无法读取」行用的名字：会话标题，没有就工作区目录名。 */
  fallbackName: string;
}

export interface ProjectListPaint {
  /** 首屏就能画的项目（含过期条目 —— 过期也先画，后台再换）。 */
  rows: ProjectFile[];
  /** 首屏就能画的「无法读取」行（S3：不许因为重扫而先消失）。 */
  unreadable: UnreadableProjectRef[];
  /** 需要读盘（没缓存 / 过期 / 被强制失效）的工作区。 */
  needsRead: ProjectListPaintTarget[];
  /** 工作区 → 会话 id（首屏就能拿去读摘要 / 导出，不必等目录 IPC）。 */
  sessions: Record<string, string>;
}

export function unreadableReasonOf(): string {
  return 'project.json 读不出来（文件损坏、被占用或没有读取权限）';
}

/**
 * 首屏计划：一次同步计算，决定「画哪些行 / 还要读哪些工作区」。
 *
 * `force` 用于错误态的重试：用户点重试就是要求真的再读一遍盘，
 * 不能因为缓存"还新"就原地返回（否则修好的文件永远显示不出来）。
 */
export function planProjectListPaint(
  targets: ReadonlyArray<ProjectListPaintTarget>,
  cache: ProjectListCache,
  options: { now?: number; force?: boolean; ttlMs?: number; stampRecheckMs?: number; account?: ProjectAccountView } = {},
): ProjectListPaint {
  const now = options.now ?? Date.now();
  const rows: ProjectFile[] = [];
  const unreadable: UnreadableProjectRef[] = [];
  const needsRead: ProjectListPaintTarget[] = [];
  const sessions: Record<string, string> = {};
  for (const target of targets) {
    const entry = cache[target.workspacePath];
    if (options.force === true || cacheEntryNeedsRead(entry, target.stamp, now, options.ttlMs, options.stampRecheckMs)) {
      needsRead.push(target);
    }
    // 过期 / 被强制重读的条目**仍然先画出来**：用户看的是“上次的数据 + 后台刷新”，
    // 而不是重扫期间整份列表先消失再逐行长回来。
    if (!entry) continue;
    sessions[target.workspacePath] = target.sessionId;
    if (entry.project) {
      // 缓存条目按账号归属过滤：上一账号/未确认身份的行既不上屏，也不算命中。
      if (options.account && projectOwnership(entry.project, options.account) === 'foreign') continue;
      // workspacePath 以会话目录为准（列表行的真相源是工作区，不是 project.json）。
      rows.push({ ...entry.project, workspacePath: target.workspacePath });
    } else if (entry.unreadableReason) {
      unreadable.push({
        workspacePath: target.workspacePath,
        name: target.fallbackName || entry.name || target.workspacePath,
        updatedAt: entry.updatedAt,
        reason: entry.unreadableReason,
      });
    }
  }
  return { rows, unreadable, needsRead, sessions };
}

/**
 * **首屏同步种子**：不读目录、不读盘、不 await，只把上次的快照铺开。
 *
 * 真机 7.3s 才出行的原因就是之前把首屏挂在 `await listChatSessions` 后面：
 * 那个 IPC 本身会为每个还没标题的会话去读 `project.json`（`ipc.ts` 的标题回退），
 * 17 个工作区就串行付一遍。这里把“画行”与“校对目录”彻底拆开：
 * 先画（本函数），目录回来后再对账（`planProjectListPaint`）。
 */
export function seedProjectListPaint(
  cache: ProjectListCache = readProjectListCache(),
  options: { account?: ProjectAccountView } = {},
): ProjectListPaint {
  const rows: ProjectFile[] = [];
  const unreadable: UnreadableProjectRef[] = [];
  const sessions: Record<string, string> = {};
  for (const entry of Object.values(cache)) {
    if (!entry?.workspacePath) continue;
    if (entry.project && options.account && projectOwnership(entry.project, options.account) === 'foreign') continue;
    sessions[entry.workspacePath] = entry.sessionId;
    if (entry.project) {
      rows.push({ ...entry.project, workspacePath: entry.workspacePath });
    } else if (entry.unreadableReason) {
      unreadable.push({
        workspacePath: entry.workspacePath,
        name: entry.name || folderNameOf(entry.workspacePath),
        updatedAt: entry.updatedAt,
        reason: entry.unreadableReason,
      });
    }
  }
  rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return { rows, unreadable, needsRead: [], sessions };
}

/** 读盘结果 → 一条缓存记录。摘要只在 `project.updatedAt` 没变时沿用，变了就当没读过。 */
export function buildProjectListCacheEntry(input: {
  target: ProjectListPaintTarget;
  project: ProjectFile | null;
  previous?: ProjectListCacheEntry;
  now?: number;
}): ProjectListCacheEntry {
  const now = input.now ?? Date.now();
  const project = input.project;
  const updatedAt = project ? (Number(project.updatedAt) || input.target.stamp) : input.target.stamp;
  const previous = input.previous;
  // 摘要是按**产物版本**记的，不按 project.updatedAt：读 project.json 这件事本身
  // 不会让摘要过期，摘要文件自己变了才会（见 `rememberProjectListSummary`）。
  return {
    workspacePath: input.target.workspacePath,
    sessionId: input.target.sessionId,
    name: input.target.fallbackName || previous?.name || folderNameOf(input.target.workspacePath),
    stamp: input.target.stamp,
    savedAt: now,
    checkedAt: now,
    updatedAt,
    project,
    unreadableReason: project ? null : unreadableReasonOf(),
    summaryVersion: previous?.summaryVersion ?? null,
    summary: previous?.summary ?? null,
  };
}

/**
 * 单条写回（读 → 改 → 写）。逐条合并而不是整份覆盖：
 * 摘要 effect 可能刚把另一条工作区的摘要写进去，整份覆盖会把它抹掉（等于白读一次盘）。
 */
export function putProjectListEntry(
  entry: ProjectListCacheEntry,
  first?: StorageOrAccount,
  second?: StorageOrAccount,
): void {
  const { storage, accountKey } = parseCacheScope(first, second);
  const cache = readProjectListCache(storage, accountKey);
  cache[entry.workspacePath] = entry;
  writeProjectListCache(cache, storage, accountKey);
}

/**
 * `writeProject` 成功后的失效：唯一写路径，写盘即作废（导出/保存/切项目都走它）。
 * 同时按工作区路径和项目 id 匹配：`project.json` 里的 workspacePath 可能与
 * 会话所在的工作区目录不一致（行的真相源是会话目录），两个键都试一遍才不会漏。
 */
export function forgetCachedProject(
  project: Pick<ProjectFile, 'workspacePath' | 'id'> | string | null | undefined,
  first?: StorageOrAccount,
  second?: StorageOrAccount,
): void {
  const wantedPath = typeof project === 'string'
    ? String(project).trim()
    : String(project?.workspacePath ?? '').trim();
  const wantedId = typeof project === 'string' ? '' : String(project?.id ?? '').trim();
  if (!wantedPath && !wantedId) return;
  const explicitAccount = typeof first === 'string' || typeof second === 'string';
  const { storage, accountKey } = parseCacheScope(first, second);
  if (!storage) return;
  const accounts = new Set<string>();
  if (explicitAccount) {
    accounts.add(accountKey);
  } else {
    // writeProject 不知道账号：把该工作区/项目从所有账号作用域 v2 缓存里都清掉。
    const scannable = storage as ProjectListCacheStorage & { length?: number; key?: (index: number) => string | null };
    if (typeof scannable.key === 'function' && typeof scannable.length === 'number') {
      try {
        for (let index = 0; index < scannable.length; index += 1) {
          const rawKey = scannable.key(index);
          if (typeof rawKey !== 'string' || !rawKey.startsWith(PROJECT_LIST_CACHE_KEY_PREFIX)) continue;
          try {
            accounts.add(decodeURIComponent(rawKey.slice(PROJECT_LIST_CACHE_KEY_PREFIX.length)));
          } catch {
            accounts.add(rawKey.slice(PROJECT_LIST_CACHE_KEY_PREFIX.length));
          }
        }
      } catch { /* scan best-effort */ }
    }
    accounts.add(accountKey);
  }
  for (const targetAccount of accounts) {
    const cache = readProjectListCache(storage, targetAccount);
    let dropped = false;
    for (const [key, entry] of Object.entries(cache)) {
      const hitsPath = Boolean(wantedPath) && (key === wantedPath || entry.workspacePath === wantedPath);
      const hitsId = Boolean(wantedId) && entry.project?.id === wantedId;
      if (!hitsPath && !hitsId) continue;
      delete cache[key];
      dropped = true;
    }
    if (dropped) writeProjectListCache(cache, storage, targetAccount);
  }
}

/** 把「读了哪一版摘要」记到缓存上（下次打开只要版本没变就一次都不读）。 */
export function rememberProjectListSummary(
  input: { workspacePath: string; version: string | null; summary: RequirementSummary | null },
  first?: StorageOrAccount,
  second?: StorageOrAccount,
): void {
  const { storage, accountKey } = parseCacheScope(first, second);
  const cache = readProjectListCache(storage, accountKey);
  const entry = cache[input.workspacePath];
  if (!entry) return;
  cache[input.workspacePath] = { ...entry, summaryVersion: input.version, summary: input.summary };
  writeProjectListCache(cache, storage, accountKey);
}

/**
 * 工作台里刚换掉的那一行（`patchProjectRow`）：让列表快照跟上，
 * 但不新造条目 —— 没有会话戳就无从判断新鲜度，那种情况交给下一次读盘。
 */
export function rememberProjectListRow(
  project: ProjectFile,
  first?: StorageOrAccount,
  second?: StorageOrAccount,
): void {
  const { storage, accountKey } = parseCacheScope(first, second);
  const cache = readProjectListCache(storage, accountKey);
  const entry = cache[project.workspacePath];
  if (!entry) return;
  const updatedAt = Number(project.updatedAt) || entry.updatedAt;
  cache[project.workspacePath] = {
    ...entry,
    project,
    name: project.name || entry.name,
    updatedAt,
    savedAt: Date.now(),
    // 工作台刚写过的这一行是“我们自己的数据”，不用再读一次盘来校对。
    checkedAt: Date.now(),
    unreadableReason: null,
    // 摘要的键是它自己的产物版本，与 project.json 改没改无关：原样留着。
    summaryVersion: entry.summaryVersion,
    summary: entry.summary,
  };
  writeProjectListCache(cache, storage, accountKey);
}

/**
 * 有限并发 map：按顺序取任务，最多 `limit` 个在途。
 * 单个任务抛错不影响其它任务（调用方各自兜住自己的失败）。
 */
export async function mapBounded<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const lanes = Math.max(1, Math.min(Math.floor(limit) || 1, items.length || 1));
  let cursor = 0;
  const run = async (): Promise<void> => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: lanes }, () => run()));
  return results;
}

// ── 分相打点（真机与测试共用） ────────────────────────────────────────────────

/**
 * 列表打开的分相：缓存命中渲染 / 会话目录 / project.json 读 / 需求摘要读。
 *
 * 真机 7.3s 那次没法只靠猜定位，所以留一条极轻的打点：
 * 只记耗时与条数，不记文件内容。DevTools 里 `__bwProjectListPerf.marks()` 就能读；
 * 测试里也直接调 `readListPhaseMarks()`。
 */
export type ProjectListPhase = 'cache-paint' | 'directory' | 'project-read' | 'summary-read';

export interface ProjectListPhaseMark {
  phase: ProjectListPhase;
  /** 这一相花了多少毫秒（跨多次读的阶段是累计值）。 */
  ms: number;
  at: number;
  /** 条数 / 说明（例如读了几次、命中几行）。 */
  detail?: string;
}

const PHASE_MARKS: ProjectListPhaseMark[] = [];
const PHASE_MARK_LIMIT = 400;

export function recordListPhase(
  phase: ProjectListPhase,
  ms: number,
  detail?: string,
  now: number = Date.now(),
): ProjectListPhaseMark {
  const mark: ProjectListPhaseMark = {
    phase,
    ms: Math.max(0, Math.round(ms * 10) / 10),
    at: now,
    ...(detail ? { detail } : {}),
  };
  PHASE_MARKS.push(mark);
  if (PHASE_MARKS.length > PHASE_MARK_LIMIT) PHASE_MARKS.splice(0, PHASE_MARKS.length - PHASE_MARK_LIMIT);
  return mark;
}

export function readListPhaseMarks(): ProjectListPhaseMark[] {
  return [...PHASE_MARKS];
}

export function resetListPhaseMarks(): void {
  PHASE_MARKS.length = 0;
}
