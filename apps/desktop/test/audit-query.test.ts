import { describe, it, expect } from 'vitest';
import {
  AUDIT_PAGE_SIZE,
  FACET_MENU_LIMIT,
  UNATTRIBUTED_AGENT,
  auditEventType,
  auditFacets,
  auditStoreFilter,
  buildAuditPage,
  decodeAuditCursor,
  encodeAuditCursor,
  filterAuditRows,
  normalizeAuditResponse,
  paginateAuditRows,
  takeFacetOptions,
  type AuditQueryRow,
} from '../src/audit/audit-query.js';

function rows(count: number): AuditQueryRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `evt-${String(i).padStart(4, '0')}`,
    ts: 100_000 - i,
    action: 'tool.read',
    actor: 'local-user',
  }));
}

describe('audit query — 主进程下推与三维筛选', () => {
  it('只把 AuditStore 认识的字段下推，分页/三维参数留在主进程', () => {
    const pushed = auditStoreFilter({
      resource: 'auto-update',
      sessionId: 's1',
      agent: 'bid-writing',
      eventType: 'tool',
      result: 'not-executed',
      limit: 100,
      cursor: '1:x',
    });
    expect(pushed).toEqual({ resource: 'auto-update', sessionId: 's1' });
    expect(auditStoreFilter({})).toEqual({});
  });

  it('事件类型取 action 的第一段，没有点号时用整个 action', () => {
    expect(auditEventType({ action: 'tool.read' })).toBe('tool');
    expect(auditEventType({ action: 'session.isolated' })).toBe('session');
    expect(auditEventType({ action: 'export' })).toBe('export');
    expect(auditEventType({})).toBeUndefined();
  });

  it('智能体 / 事件类型 / 结果三维可叠加，未执行只含 denied 与 expired', () => {
    const all: AuditQueryRow[] = [
      { id: '1', ts: 5, agentId: 'a', action: 'tool.read', decision: undefined },
      { id: '2', ts: 4, agentId: 'a', action: 'report.export', decision: 'denied' },
      { id: '3', ts: 3, agentId: 'b', action: 'tool.read', decision: 'approved' },
      { id: '4', ts: 2, agentId: 'b', action: 'report.export', decision: 'expired' },
      { id: '5', ts: 1, action: 'tool.write', decision: 'allowed' },
    ];
    const ids = (filter: Parameters<typeof filterAuditRows>[1]) =>
      filterAuditRows(all, filter).map((row) => row.id);

    expect(ids({})).toEqual(['1', '2', '3', '4', '5']);
    expect(ids({ agent: 'a' })).toEqual(['1', '2']);
    expect(ids({ eventType: 'report' })).toEqual(['2', '4']);
    expect(ids({ result: 'not-executed' })).toEqual(['2', '4']);
    expect(ids({ result: 'executed' })).toEqual(['1', '3', '5']);
    expect(ids({ agent: 'b', eventType: 'report', result: 'not-executed' })).toEqual(['4']);
  });
});

describe('audit query — 游标分页', () => {
  it('首页只取 limit 条，游标同时编码 ts 与 id', () => {
    const page = paginateAuditRows(rows(1000), { limit: 100 });
    expect(page.rows.length).toBe(100);
    expect(page.total).toBe(1000);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe('99901:evt-0099');
    expect(decodeAuditCursor(page.nextCursor!)).toEqual({ ts: 99901, id: 'evt-0099' });
  });

  it('按游标翻页不重复、不丢条，直到最后一页', () => {
    const all = rows(1000);
    const seen: string[] = [];
    let cursor: string | undefined;
    let guard = 0;
    for (;;) {
      const page = paginateAuditRows(all, { limit: 100, cursor });
      seen.push(...page.rows.map((row) => row.id!));
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
      guard += 1;
      if (guard > 20) throw new Error('分页没有收敛');
    }
    expect(seen.length).toBe(1000);
    expect(new Set(seen).size).toBe(1000);
    expect(seen[0]).toBe('evt-0000');
    expect(seen.at(-1)).toBe('evt-0999');
  });

  it('翻页期间头部插入新记录时，已有页面不重复也不漏', () => {
    const all = rows(300);
    const first = paginateAuditRows(all, { limit: 100 });
    const grown = [{ id: 'evt-new', ts: 999_999, action: 'tool.read' }, ...all];
    const second = paginateAuditRows(grown, { limit: 100, cursor: first.nextCursor! });
    expect(second.rows.map((row) => row.id)).toEqual(
      all.slice(100, 200).map((row) => row.id),
    );
  });

  it('无法解析的游标从头开始，不返回空列表', () => {
    const page = paginateAuditRows(rows(5), { limit: 2, cursor: 'garbage' });
    expect(page.rows.map((row) => row.id)).toEqual(['evt-0000', 'evt-0001']);
  });

  it('limit 夹在 1..500，缺省为 AUDIT_PAGE_SIZE', () => {
    expect(paginateAuditRows(rows(1000), { limit: 0 }).rows.length).toBe(AUDIT_PAGE_SIZE);
    expect(paginateAuditRows(rows(1000), { limit: 10_000 }).rows.length).toBe(500);
    expect(paginateAuditRows(rows(1000)).rows.length).toBe(AUDIT_PAGE_SIZE);
    expect(encodeAuditCursor({ ts: 1 })).toBeNull();
  });

  it('分页返回 total 为筛选后的条数，分面仍按完整数据集统计', () => {
    const all: AuditQueryRow[] = [
      { id: '1', ts: 3, agentId: 'a', agentName: '标书写作', action: 'tool.read', decision: 'approved' },
      { id: '2', ts: 2, agentId: 'b', agentName: '合同审核', action: 'report.export', decision: 'denied' },
      { id: '3', ts: 1, agentId: 'b', agentName: '合同审核', action: 'tool.read', decision: 'denied' },
    ];
    const page = buildAuditPage(all, { agent: 'b', limit: 1 });
    expect(page.total).toBe(2);
    expect(page.rows.map((row) => row.id)).toEqual(['2']);
    expect(page.hasMore).toBe(true);
    // 按出现次数降序：「未归属会话」桶垫底。
    expect(page.facets.agents.map((option) => `${option.value}:${option.count}`)).toEqual(['b:2', 'a:1']);
    expect(auditFacets(all).results).toEqual([
      { value: 'all', label: '全部结果', count: 3 },
      { value: 'executed', label: '已执行', count: 1 },
      { value: 'not-executed', label: '未执行', count: 2 },
    ]);
  });
});

describe('audit query — 响应归一化', () => {
  it('旧版数组响应退回本地过滤，保持旧调用方可用', () => {
    const legacy: unknown[] = [
      { id: '1', ts: 2, action: 'tool.read', decision: 'approved' },
      { id: '2', ts: 1, action: 'report.export', decision: 'denied' },
    ];
    const view = normalizeAuditResponse(legacy, { result: 'not-executed' });
    expect(view.rows.map((row) => row.id)).toEqual(['2']);
    expect(view.hasMore).toBe(false);
    expect(view.nextCursor).toBeNull();
    expect(view.total).toBe(1);
    // 旧数组响应没有归属信息：只剩「未归属会话」桶，渲染层据此提示「无法按智能体筛选」。
    expect(view.facets.agents.map((option) => option.value)).toEqual(['__unattributed__']);
    expect(view.attributionAvailable).toBe(false);
  });

  it('分页响应原样透出，非对象 / 空值一律当空集合', () => {
    const page = buildAuditPage([{ id: '1', ts: 1, action: 'tool.read' }], { limit: 100 });
    expect(normalizeAuditResponse(page).rows.length).toBe(1);
    expect(normalizeAuditResponse(null).rows).toEqual([]);
    expect(normalizeAuditResponse(undefined).total).toBe(0);
  });
});

describe('audit query — 真机回归（全量数组 / 分面规模 / 未归属会话）', () => {
  function realRows(count: number): AuditQueryRow[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `evt-${String(i).padStart(6, '0')}`,
      ts: 1_700_000_000_000 - i,
      actor: 'local-user',
      action: i % 2 === 0 ? 'workspace-file.read' : `type-${i % 40}.event`,
      decision: i % 3 === 0 ? 'denied' : undefined,
      agentId: i % 10 === 0 ? 'bid-writing' : undefined,
      agentName: i % 10 === 0 ? '标书写作' : undefined,
    }));
  }

  it('分页请求拿到完整数组时只保留首页并打上 pagingUnsupported', () => {
    const all = realRows(59_166);
    const view = normalizeAuditResponse(all, { limit: 100 }, { paged: true });
    expect(view.rows).toHaveLength(100);
    expect(view.total).toBe(59_166);
    expect(view.hasMore).toBe(false);
    expect(view.nextCursor).toBeNull();
    expect(view.pagingUnsupported).toBe(true);
  });

  it('分页响应里即使塞了整表，渲染层也只取 limit 行', () => {
    const all = realRows(1000);
    const page = buildAuditPage(all, { limit: 100 });
    const view = normalizeAuditResponse({ ...page, rows: all }, { limit: 100 }, { paged: true });
    expect(view.rows).toHaveLength(100);
    expect(view.pagingUnsupported).toBeUndefined();
  });

  it('事件类型分面按次数降序，下拉只取前 N 个且保留当前选中项', () => {
    const rows = realRows(200);
    const facets = auditFacets(rows);
    expect(facets.eventTypes[0]).toEqual({ value: 'workspace-file', label: 'workspace-file', count: 100 });
    expect(facets.eventTypes.length).toBeGreaterThan(FACET_MENU_LIMIT);
    const top = takeFacetOptions(facets.eventTypes);
    expect(top.options).toHaveLength(FACET_MENU_LIMIT);
    expect(top.hidden).toBe(facets.eventTypes.length - FACET_MENU_LIMIT);

    const last = facets.eventTypes[facets.eventTypes.length - 1];
    const kept = takeFacetOptions(facets.eventTypes, FACET_MENU_LIMIT, last.value);
    expect(kept.options.at(-1)!.value).toBe(last.value);
    expect(kept.options).toHaveLength(FACET_MENU_LIMIT + 1);
  });

  it('未归属会话桶可筛选，且归属可用性单独标记', () => {
    const rows = realRows(20);
    const facets = auditFacets(rows);
    expect(facets.agents.map((option) => option.value)).toEqual(['bid-writing', '__unattributed__']);
    expect(filterAuditRows(rows, { agent: UNATTRIBUTED_AGENT })).toHaveLength(18);
    expect(filterAuditRows(rows, { agent: 'bid-writing' })).toHaveLength(2);
    expect(buildAuditPage(rows, { limit: 10 }).attributionAvailable).toBe(true);
    expect(buildAuditPage(rows, { limit: 10 }, { attributionAvailable: false }).attributionAvailable).toBe(false);
  });
});
