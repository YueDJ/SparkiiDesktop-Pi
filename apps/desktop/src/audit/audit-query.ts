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
}

/** 首屏条数：一屏表格几十行，100 条留出余量又不会一次挂满 DOM。 */
export const AUDIT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;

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
  if (filter.agent && row.agentId !== filter.agent) return false;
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
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, MAX_PAGE_SIZE)
    : AUDIT_PAGE_SIZE;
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

/** 分面按**完整数据集**统计，筛掉某一维时其余选项不会自己缩短。 */
export function auditFacets(rows: AuditQueryRow[]): AuditFacets {
  const agents = new Map<string, AuditFacetOption>();
  const eventTypes = new Map<string, number>();
  let notExecuted = 0;
  for (const row of rows) {
    if (row.agentId) {
      const seen = agents.get(row.agentId);
      if (seen) seen.count += 1;
      else agents.set(row.agentId, { value: row.agentId, label: row.agentName ?? row.agentId, count: 1 });
    }
    const type = auditEventType(row);
    if (type) eventTypes.set(type, (eventTypes.get(type) ?? 0) + 1);
    if (isAuditDenied(row)) notExecuted += 1;
  }
  return {
    agents: [...agents.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN')),
    eventTypes: [...eventTypes.entries()]
      .map(([value, count]) => ({ value, label: value, count }))
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN')),
    results: [
      { value: 'all', label: '全部结果', count: rows.length },
      { value: 'executed', label: '已执行', count: rows.length - notExecuted },
      { value: 'not-executed', label: '未执行', count: notExecuted },
    ],
  };
}

export function buildAuditPage(rows: AuditQueryRow[], filter: AuditQueryFilter = {}): AuditPage {
  const page = paginateAuditRows(filterAuditRows(rows, filter), filter);
  return { ...page, facets: auditFacets(rows) };
}

export function isAuditPage(value: unknown): value is AuditPage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AuditPage>;
  return Array.isArray(candidate.rows) && Array.isArray(candidate.facets?.results);
}

/**
 * 渲染层入口：主进程分页返回 `AuditPage`；旧版本（或测试桩）返回数组时退回
 * 本地过滤，这样「筛选 / 空态 / 导出」在不支持分页的实现上也不会失灵。
 */
export function normalizeAuditResponse(
  response: unknown,
  filter: AuditQueryFilter = {},
): AuditPage {
  if (isAuditPage(response)) {
    return {
      rows: response.rows,
      nextCursor: response.nextCursor ?? null,
      hasMore: Boolean(response.hasMore),
      total: typeof response.total === 'number' ? response.total : response.rows.length,
      facets: response.facets,
    };
  }
  const all = Array.isArray(response) ? (response as AuditQueryRow[]) : [];
  const filtered = filterAuditRows(all, filter);
  return {
    rows: filtered,
    nextCursor: null,
    hasMore: false,
    total: filtered.length,
    facets: auditFacets(all),
  };
}
