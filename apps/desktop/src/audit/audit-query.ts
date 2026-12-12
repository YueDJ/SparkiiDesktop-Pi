/**
 * 审计查询的纯逻辑，主进程（`electron/main/ipc.ts` 的 `sparkii:queryAudit`）与
 * 渲染层（`AuditView`）共用同一份实现：过滤、分面、游标分页只写一次，两端语义不会分叉。
 *
 * 兼容契约：`limit` 与 `cursor` 都不传时，`queryAudit` 仍返回**完整数组**——导出与旧调用方
 * 依赖这一点；只有带分页参数时才返回 `AuditPage`。
 */

export interface AuditQueryRow {
  id?: string;
  ts?: number;
  actor?: string;
  action?: string;
  resource?: string;
  payloadSummary?: string;
  decision?: 'approved' | 'denied' | 'expired' | string;
  modelRoute?: string;
  sessionId?: string;
  /** 主进程按 sessionId → 会话 profileId 临时补上，不写进审计表，也不进导出。 */
  agentId?: string;
  agentName?: string;
  /**
   * 聚合行：这一行代表 `eventCount` 次同质事件（降噪后的高频读事件）。
   * 缺省等价于 1；`firstTs` 是其中最早一次。
   */
  eventCount?: number;
  firstTs?: number;
}

export type AuditResultFilter = 'all' | 'executed' | 'not-executed';

export interface AuditQueryFilter {
  /** 以下字段是 AuditStore.query 已有的下推条件。 */
  actor?: string;
  action?: string;
  resource?: string;
  sessionId?: string;
  taskId?: string;
  actionId?: string;
  capability?: string;
  /** 三维筛选：智能体 / 事件类型 / 结果。 */
  agent?: string;
  eventType?: string;
  result?: AuditResultFilter;
  /** 可选分页：不传就是旧行为。 */
  limit?: number;
  cursor?: string;
}

export interface AuditFacetOption {
  value: string;
  label: string;
  count: number;
}

export interface AuditFacets {
  agents: AuditFacetOption[];
  eventTypes: AuditFacetOption[];
  results: Array<{ value: AuditResultFilter; label: string; count: number }>;
}

export interface AuditPage {
  rows: AuditQueryRow[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
  facets: AuditFacets;
  /**
   * 智能体归属是否可用。false = 会话库读不到 `session_id → profileId`（真机上出现过的
   * 情况），渲染层必须说明「当前无法按智能体筛选」，而不是默默只剩「全部」。
   */
  attributionAvailable?: boolean;
}

/** 渲染层视图：`pagingUnsupported` 表示「主进程返回了完整数组而不是一页」，必须提示用户。 */
export interface AuditPageView extends AuditPage {
  pagingUnsupported?: boolean;
}

/** 首屏条数：一屏表格几十行，100 条留出余量又不会一次挂满 DOM。 */
export const AUDIT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
/** 无法归属到会话（sessionId 缺失或已删除）的审计行的桶，避免智能体下拉永远只有「全部」。 */
export const UNATTRIBUTED_AGENT = '__unattributed__';
/** 下拉里最多列多少个事件类型；真机数据量下 distinct 值可能上百。 */
export const FACET_MENU_LIMIT = 12;

export function clampAuditLimit(limit?: number): number {
  const requested = Math.trunc(Number(limit ?? AUDIT_PAGE_SIZE));
  return Number.isFinite(requested) && requested > 0
    ? Math.min(requested, MAX_PAGE_SIZE)
    : AUDIT_PAGE_SIZE;
}

const STORE_FILTER_KEYS = [
  'actor', 'action', 'resource', 'sessionId', 'taskId', 'actionId', 'capability',
] as const;

/** 只把 AuditStore 认识的字段下推过去，其余维度在 Store 之上过滤。 */
export function auditStoreFilter(filter: AuditQueryFilter = {}): Record<string, string> {
  const pushed: Record<string, string> = {};
  for (const key of STORE_FILTER_KEYS) {
    const value = filter[key];
    if (typeof value === 'string' && value.length > 0) pushed[key] = value;
  }
  return pushed;
}

export function isAuditDenied(row: AuditQueryRow): boolean {
  return row.decision === 'denied' || row.decision === 'expired';
}

/** 事件类型 = action 的第一段（`tool.read` → `tool`）；没有点号时就是 action 本身。 */
export function auditEventType(row: AuditQueryRow): string | undefined {
  const action = row.action;
  if (!action) return undefined;
  const dot = action.indexOf('.');
  return dot > 0 ? action.slice(0, dot) : action;
}

export function matchesAuditResult(row: AuditQueryRow, result: AuditResultFilter | undefined): boolean {
  if (!result || result === 'all') return true;
  // 与审计页原来的「已执行 / 未执行」判定保持一致：只有 denied / expired 算未执行。
  return result === 'not-executed' ? isAuditDenied(row) : !isAuditDenied(row);
}

export function auditRowMatches(row: AuditQueryRow, filter: AuditQueryFilter = {}): boolean {
  if (filter.agent) {
    if (filter.agent === UNATTRIBUTED_AGENT) {
      if (row.agentId) return false;
    } else if (row.agentId !== filter.agent) return false;
  }
  if (filter.eventType && auditEventType(row) !== filter.eventType) return false;
  return matchesAuditResult(row, filter.result);
}

export function filterAuditRows<T extends AuditQueryRow>(rows: T[], filter: AuditQueryFilter = {}): T[] {
  return rows.filter((row) => auditRowMatches(row, filter));
}

function compareDesc(a: AuditQueryRow, b: AuditQueryRow): number {
  const at = typeof a.ts === 'number' ? a.ts : 0;
  const bt = typeof b.ts === 'number' ? b.ts : 0;
  if (at !== bt) return bt - at;
  const aid = a.id ?? '';
  const bid = b.id ?? '';
  return aid === bid ? 0 : aid < bid ? 1 : -1;
}

/** 游标是不透明字符串 `<ts>:<id>`，按 (ts, id) 双键定位，翻页时插入新记录不会重复或跳条。 */
export function encodeAuditCursor(row: AuditQueryRow): string | null {
  if (typeof row.ts !== 'number' || !Number.isFinite(row.ts) || !row.id) return null;
  return `${row.ts}:${row.id}`;
}

export function decodeAuditCursor(cursor?: string): { ts: number; id: string } | null {
  if (!cursor) return null;
  const separator = cursor.indexOf(':');
  if (separator <= 0) return null;
  const ts = Number(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (!Number.isFinite(ts) || !id) return null;
  return { ts, id };
}

export function paginateAuditRows<T extends AuditQueryRow>(
  rows: T[],
  options: { limit?: number; cursor?: string } = {},
): { rows: T[]; nextCursor: string | null; hasMore: boolean; total: number } {
  const requested = Math.trunc(options.limit ?? AUDIT_PAGE_SIZE);
  const limit = clampAuditLimit(requested);
  const sorted = rows.slice().sort(compareDesc);
  const cursor = decodeAuditCursor(options.cursor);
  // 无法解析的游标按「从头开始」处理，宁可重叠一条也不要卡死在空列表。
  const afterCursor = cursor
    ? sorted.findIndex((row) => compareDesc(row, { ts: cursor.ts, id: cursor.id }) > 0)
    : 0;
  const start = afterCursor < 0 ? sorted.length : afterCursor;
  const page = sorted.slice(start, start + limit);
  const hasMore = start + page.length < sorted.length;
  return {
    rows: page,
    nextCursor: hasMore ? encodeAuditCursor(page[page.length - 1]) : null,
    hasMore,
    total: sorted.length,
  };
}

/**
 * 分面按**完整数据集**统计，筛掉某一维时其余选项不会自己缩短。
 * 选项按出现次数降序，渲染层只取前 N 个（`FACET_MENU_LIMIT`），不会把上百个
 * distinct 事件类型全塞进下拉。
 */
export function auditFacets(rows: AuditQueryRow[]): AuditFacets {
  const agents = new Map<string, AuditFacetOption>();
  const eventTypes = new Map<string, number>();
  let notExecuted = 0;
  let unattributed = 0;
  for (const row of rows) {
    if (row.agentId) {
      const seen = agents.get(row.agentId);
      if (seen) seen.count += 1;
      else agents.set(row.agentId, { value: row.agentId, label: row.agentName ?? row.agentId, count: 1 });
    } else {
      unattributed += 1;
    }
    const type = auditEventType(row);
    if (type) eventTypes.set(type, (eventTypes.get(type) ?? 0) + 1);
    if (isAuditDenied(row)) notExecuted += 1;
  }
  const byCount = (a: AuditFacetOption, b: AuditFacetOption): number =>
    b.count - a.count || a.label.localeCompare(b.label, 'zh-CN');
  const agentOptions = [...agents.values()].sort(byCount);
  if (unattributed > 0) {
    agentOptions.push({ value: UNATTRIBUTED_AGENT, label: '未归属会话', count: unattributed });
  }
  return {
    agents: agentOptions,
    eventTypes: [...eventTypes.entries()]
      .map(([value, count]) => ({ value, label: value, count }))
      .sort(byCount),
    results: [
      { value: 'all', label: '全部结果', count: rows.length },
      { value: 'executed', label: '已执行', count: rows.length - notExecuted },
      { value: 'not-executed', label: '未执行', count: notExecuted },
    ],
  };
}

/** 下拉取前 N 个选项；当前选中的那一项即使掉出前 N 也保留，否则用户取消不了筛选。 */
export function takeFacetOptions(
  options: AuditFacetOption[],
  limit = FACET_MENU_LIMIT,
  keep?: string,
): { options: AuditFacetOption[]; hidden: number } {
  const kept = options.slice(0, Math.max(limit, 0));
  const selected = keep ? options.find((option) => option.value === keep) : undefined;
  if (selected && !kept.includes(selected)) kept.push(selected);
  return { options: kept, hidden: Math.max(options.length - kept.length, 0) };
}

export function buildAuditPage(
  rows: AuditQueryRow[],
  filter: AuditQueryFilter = {},
  options: { attributionAvailable?: boolean } = {},
): AuditPage {
  const page = paginateAuditRows(filterAuditRows(rows, filter), filter);
  const facets = auditFacets(rows);
  return {
    ...page,
    facets,
    ...(options.attributionAvailable === undefined
      ? { attributionAvailable: facets.agents.some((option) => option.value !== UNATTRIBUTED_AGENT) }
      : { attributionAvailable: options.attributionAvailable }),
  };
}

/** 会话归属：一个会话属于哪个智能体（profileId），显示名取 profile 的 manifest 名。 */
export interface AuditAgentBinding {
  id: string;
  profileId: string;
}

/**
 * 「智能体」这个筛选维度在审计表里没有对应列（也不该为它改表），所以先把它解析成
 * **会话集合**再下推给 SQL。这样主进程不需要把会话表 join 进查询热路径，
 * 也不会为了筛一个智能体而把整表拉进 JS。
 */
export function resolveAgentScope(
  agent: string | undefined,
  bindings: readonly AuditAgentBinding[],
): { sessionIds?: string[]; excludeSessionIds?: string[] } {
  if (!agent || agent === 'all') return {};
  if (agent === UNATTRIBUTED_AGENT) return { excludeSessionIds: bindings.map((binding) => binding.id) };
  return { sessionIds: bindings.filter((binding) => binding.profileId === agent).map((binding) => binding.id) };
}

/** 主进程 `facetCounts()` 的返回形状（与 packages/approval 的 AuditFacetCounts 对齐）。 */
export interface AuditFacetCountsLike {
  total: number;
  notExecuted: number;
  actions: Array<{ action: string | null; count: number }>;
  sessions: Array<{ sessionId: string | null; count: number }>;
}

/**
 * 分面从**SQL 聚合结果**算，不再把整表拉进 JS 再 reduce。
 * 语义与 `auditFacets(rows)`（整表在内存里统计）完全一致：都按完整数据集统计，
 * 筛掉某一维时其余选项不会自己缩短。
 */
export function auditFacetsFromCounts(
  counts: AuditFacetCountsLike,
  owners: ReadonlyMap<string, { id: string; name: string }>,
): AuditFacets {
  const agents = new Map<string, AuditFacetOption>();
  let unattributed = 0;
  for (const entry of counts.sessions) {
    const owner = entry.sessionId === null ? undefined : owners.get(entry.sessionId);
    if (!owner) {
      unattributed += entry.count;
      continue;
    }
    const seen = agents.get(owner.id);
    if (seen) seen.count += entry.count;
    else agents.set(owner.id, { value: owner.id, label: owner.name || owner.id, count: entry.count });
  }
  const eventTypes = new Map<string, number>();
  for (const entry of counts.actions) {
    const type = entry.action === null ? undefined : auditEventType({ action: entry.action });
    if (type) eventTypes.set(type, (eventTypes.get(type) ?? 0) + entry.count);
  }
  const byCount = (a: AuditFacetOption, b: AuditFacetOption): number =>
    b.count - a.count || a.label.localeCompare(b.label, 'zh-CN');
  const agentOptions = [...agents.values()].sort(byCount);
  if (unattributed > 0) {
    agentOptions.push({ value: UNATTRIBUTED_AGENT, label: '未归属会话', count: unattributed });
  }
  return {
    agents: agentOptions,
    eventTypes: [...eventTypes.entries()]
      .map(([value, count]) => ({ value, label: value, count }))
      .sort(byCount),
    results: [
      { value: 'all', label: '全部结果', count: counts.total },
      { value: 'executed', label: '已执行', count: counts.total - counts.notExecuted },
      { value: 'not-executed', label: '未执行', count: counts.notExecuted },
    ],
  };
}

export function isAuditPage(value: unknown): value is AuditPage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AuditPage>;
  return Array.isArray(candidate.rows) && Array.isArray(candidate.facets?.results);
}

/**
 * 渲染层入口。主进程分页返回 `AuditPage`；拿到**数组**时说明主进程没有分页（旧构建、
 * 或分页参数没生效）：这类响应绝不能悄悄当成「一页」渲染——59k 行会一次挂满 DOM。
 * 所以 `paged` 请求拿到数组时只保留前 `limit` 行，并打上 `pagingUnsupported` 让页面
 * 明确告诉用户「主进程没返回分页结果」，而不是假装翻页成功。
 */
export function normalizeAuditResponse(
  response: unknown,
  filter: AuditQueryFilter = {},
  options: { paged?: boolean } = {},
): AuditPageView {
  const limit = clampAuditLimit(filter.limit);
  if (isAuditPage(response)) {
    return {
      // 即使主进程分了页，也再夹一次：单页永远不超过 limit 行。
      rows: response.rows.slice(0, limit),
      nextCursor: response.nextCursor ?? null,
      hasMore: Boolean(response.hasMore),
      total: typeof response.total === 'number' ? response.total : response.rows.length,
      facets: response.facets,
      attributionAvailable: response.attributionAvailable
        ?? response.facets.agents.some((option) => option.value !== UNATTRIBUTED_AGENT),
    };
  }
  const all = Array.isArray(response) ? (response as AuditQueryRow[]) : [];
  const filtered = filterAuditRows(all, filter);
  const facets = auditFacets(all);
  const attributionAvailable = facets.agents.some((option) => option.value !== UNATTRIBUTED_AGENT);
  if (!options.paged) {
    return { rows: filtered, nextCursor: null, hasMore: false, total: filtered.length, facets, attributionAvailable };
  }
  return {
    rows: filtered.slice(0, limit),
    nextCursor: null,
    hasMore: false,
    total: filtered.length,
    facets,
    attributionAvailable,
    pagingUnsupported: true,
  };
}
