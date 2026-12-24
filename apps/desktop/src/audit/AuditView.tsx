import { useEffect, useMemo, useRef, useState } from 'react';
import { AuditTimeline, Button, Card, SelectMenu } from '@sparkii/ui';
import {
  AUDIT_PAGE_SIZE,
  FACET_MENU_LIMIT,
  filterAuditRows,
  isAuditDenied,
  isAuditPage,
  normalizeAuditResponse,
  takeFacetOptions,
  type AuditFacets,
  type AuditPage,
  type AuditQueryFilter,
  type AuditQueryRow,
  type AuditResultFilter,
} from './audit-query.js';

export type AuditRowLike = AuditQueryRow;

export interface AuditViewApi {
  queryAudit(filter: AuditQueryFilter): Promise<unknown[] | AuditPage>;
}

export interface AuditViewProps {
  api: AuditViewApi;
  onExport?(jsonl: string): void;
  /**
   * 数据版本号：审批决定后由设置页自增，就地重拉当前筛选下的第一页。
   * 重拉而不是整页重挂：筛选项、时间线 / 表格选择都保留，用户不会被从正在看的列表里踢出来。
   */
  revision?: number;
}

function failureMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const text = typeof error === 'string' ? error.trim() : '';
  return text || '未知错误';
}

export function AuditView(props: AuditViewProps) {
  const [rows, setRows] = useState<AuditQueryRow[]>([]);
  const [view, setView] = useState<'timeline' | 'table'>('timeline');
  const [result, setResult] = useState<AuditResultFilter>('all');
  const [agent, setAgent] = useState('all');
  const [eventType, setEventType] = useState('all');
  // 三态：读取中 / 失败（可重试）/ 有结果（或真的没有记录）。
  // 失败绝不能落成「暂无审计记录」，那会把 IPC 故障说成「本机没有留痕」。
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  const [error, setError] = useState('');
  const [retryToken, setRetryToken] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [facets, setFacets] = useState<AuditFacets>({
    agents: [], eventTypes: [], results: [],
  });
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [moreError, setMoreError] = useState('');
  const [exportState, setExportState] = useState<'idle' | 'busy' | 'error'>('idle');
  const [exportError, setExportError] = useState('');
  // 主进程没返回分页（返回了完整数组）时置真：只显示首页并明确告知，不假装翻页成功。
  const [pagingUnsupported, setPagingUnsupported] = useState(false);
  // 智能体归属能不能算出来（会话库读不到时为假）。
  const [attributionAvailable, setAttributionAvailable] = useState(true);
  // 代际计数：筛选切换 / 重试后，旧请求的响应不许再写状态。
  const generation = useRef(0);
  const loadedOnce = useRef(false);

  // 依赖取方法本身而不是 `props.api` 对象：设置页每次渲染都会新建 `{ queryAudit }` 字面量。
  const queryAudit = props.api.queryAudit;
  const filter = useMemo<AuditQueryFilter>(() => ({
    ...(agent === 'all' ? {} : { agent }),
    ...(eventType === 'all' ? {} : { eventType }),
    ...(result === 'all' ? {} : { result }),
  }), [agent, eventType, result]);

  useEffect(() => {
    const gen = ++generation.current;
    let cancelled = false;
    // 已有行时刷新筛选不整页淡成 loading：先就地按本地过滤重算，再等新一页覆盖。
    setRefreshing(true);
    if (!loadedOnce.current) setStatus('loading');
    setError('');
    setMoreError('');
    queryAudit({ ...filter, limit: AUDIT_PAGE_SIZE })
      .then((response) => {
        if (cancelled || gen !== generation.current) return;
        const page = normalizeAuditResponse(response, filter, { paged: true });
        setRows(page.rows);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
        setTotal(page.total);
        setFacets(page.facets);
        setPagingUnsupported(Boolean(page.pagingUnsupported));
        setAttributionAvailable(page.attributionAvailable !== false);
        loadedOnce.current = true;
        setStatus('ready');
        setRefreshing(false);
      })
      .catch((cause: unknown) => {
        if (cancelled || gen !== generation.current) return;
        setRows([]);
        setHasMore(false);
        setNextCursor(null);
        setError(failureMessage(cause));
        loadedOnce.current = true;
        setStatus('error');
        setRefreshing(false);
      });
    return () => { cancelled = true; };
  }, [queryAudit, filter, retryToken, props.revision]);

  // 分面里已经没有当前选中的智能体 / 事件类型（例如会话库一时读不到）时回退到「全部」，
  // 否则用户会被困在一个永远没有结果、也没有取消入口的筛选里。
  useEffect(() => {
    if (agent !== 'all' && facets.agents.length === 0) setAgent('all');
    if (eventType !== 'all' && facets.eventTypes.length === 0) setEventType('all');
  }, [agent, eventType, facets.agents.length, facets.eventTypes.length]);

  const loadMore = () => {
    if (status !== 'ready' || refreshing || !hasMore || !nextCursor || loadingMore) return;
    const gen = generation.current;
    setLoadingMore(true);
    setMoreError('');
    queryAudit({ ...filter, limit: AUDIT_PAGE_SIZE, cursor: nextCursor })
      .then((response) => {
        if (gen !== generation.current) return;
        const page = normalizeAuditResponse(response, filter, { paged: true });
        setRows((previous) => [...previous, ...page.rows]);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
        setTotal(page.total);
        setFacets(page.facets);
        setPagingUnsupported(Boolean(page.pagingUnsupported));
        setAttributionAvailable(page.attributionAvailable !== false);
      })
      .catch((cause: unknown) => {
        if (gen !== generation.current) return;
        setMoreError(failureMessage(cause));
      })
      .finally(() => {
        if (gen === generation.current) setLoadingMore(false);
      });
  };

  const exportJsonl = () => {
    if (exportState === 'busy') return;
    setExportState('busy');
    setExportError('');
    // 导出必须是完整集合：不带 limit / cursor 查询，主进程照旧返回整份 JSONL 数据源。
    queryAudit(filter)
      .then((response) => {
        let full: AuditQueryRow[];
        if (isAuditPage(response)) {
          full = response.rows;
        } else {
          const raw = Array.isArray(response) ? response as AuditQueryRow[] : [];
          // Main 已在无分页分支完成服务端语义筛选；有 agentId（旧测试/自定义 api）时再校完整 filter，
          // 无 agentId 的 raw 行只校 eventType/result（agent 已由服务端 sessionIds 筛选）。
          const hasAgentAttribution = raw.some((row) => row.agentId !== undefined);
          full = filterAuditRows(raw, hasAgentAttribution ? filter : { ...filter, agent: undefined });
        }
        const jsonl = full.map((row) => {
          const { agentId: _agentId, agentName: _agentName, ...persisted } = row;
          return JSON.stringify(persisted);
        }).join('\n');
        props.onExport?.(jsonl);
        setExportState('idle');
      })
      .catch((cause: unknown) => {
        setExportError(failureMessage(cause));
        setExportState('error');
      });
  };

  const fmt = (ts?: number) => (ts ? new Date(ts).toLocaleString('zh-CN') : '-');
  // 分页响应已被主进程筛过一遍，这里再滤一次是幂等的；旧版数组响应则全靠这一步。
  const filtered = filterAuditRows(rows, filter);
  const hasFilters = agent !== 'all' || eventType !== 'all' || result !== 'all';
  const agentFacet = takeFacetOptions(facets.agents, FACET_MENU_LIMIT, agent === 'all' ? undefined : agent);
  const eventTypeFacet = takeFacetOptions(facets.eventTypes, FACET_MENU_LIMIT, eventType === 'all' ? undefined : eventType);
  const agentOptions = [
    { value: 'all', label: attributionAvailable && facets.agents.length > 0 ? '全部智能体' : '全部智能体（暂不可用）' },
    ...agentFacet.options.map((option) => ({ value: option.value, label: `${option.label}（${option.count}）` })),
  ];
  const eventTypeOptions = [
    { value: 'all', label: '全部事件类型' },
    ...eventTypeFacet.options.map((option) => ({ value: option.value, label: `${option.label}（${option.count}）` })),
  ];

  return (
    <div>
      <div className="audit-head">
        <b className="audit-title">审计留痕</b>
        <Button size="sm" variant={view === 'timeline' ? 'primary' : 'secondary'} className="audit-head-right" onClick={() => setView('timeline')}>时间线</Button>
        <Button size="sm" variant={view === 'table' ? 'primary' : 'secondary'} onClick={() => setView('table')}>表格</Button>
        <Button variant="primary" size="sm" disabled={exportState === 'busy'} onClick={exportJsonl}>
          {exportState === 'busy' ? '导出中…' : '导出'}
        </Button>
      </div>

      <div className="audit-head">
        {/* 智能体下拉永远在：分面解析不出来时也要能打开，并说明为什么只有「全部」。 */}
        <SelectMenu
          className="audit-filter"
          aria-label="智能体"
          value={agent}
          options={agentOptions}
          disabled={facets.agents.length === 0}
          onChange={setAgent}
        />
        {facets.eventTypes.length > 0 && (
          <SelectMenu
            className="audit-filter"
            aria-label="事件类型"
            value={eventType}
            options={eventTypeOptions}
            onChange={setEventType}
          />
        )}
        <SelectMenu
          className="audit-filter"
          aria-label="结果"
          value={result}
          options={[
            { value: 'all', label: '全部结果' },
            { value: 'executed', label: '已执行' },
            { value: 'not-executed', label: '未执行' },
          ]}
          onChange={(next) => setResult(next as AuditResultFilter)}
        />
      </div>

      {exportState === 'error' && (
        <div className="audit-head">
          <span className="audit-denied" role="alert">{`导出失败：${exportError}`}</span>
        </div>
      )}

      {status === 'ready' && pagingUnsupported && (
        <div className="ui-muted" role="status">
          {`主进程返回的是完整记录集（${total} 条）而不是一页，已只显示前 ${filtered.length} 条；请重启应用完成更新后再试。`}
        </div>
      )}

      {status === 'ready' && !attributionAvailable && facets.agents.length > 0 && (
        <div className="ui-muted" role="status">{
          '会话归属暂不可用：只能按「全部智能体」或「未归属会话」筛选，其它维度不受影响。'
        }</div>
      )}

      {status === 'ready' && facets.agents.length === 0 && (
        <div className="ui-muted" role="status">当前无法按智能体筛选：会话库读不到会话归属。</div>
      )}

      {status === 'ready' && agentFacet.hidden > 0 && (
        <div className="ui-muted" role="status">
          {`智能体下拉只列出现次数最多的 ${FACET_MENU_LIMIT} 个（共 ${facets.agents.length} 个）。`}
        </div>
      )}

      {status === 'ready' && eventTypeFacet.hidden > 0 && (
        <div className="ui-muted" role="status">
          {`事件类型下拉只列出现次数最多的 ${FACET_MENU_LIMIT} 个（共 ${facets.eventTypes.length} 个）。`}
        </div>
      )}

      {status === 'loading' && (
        <Card className="audit-card">
          <div className="ui-muted">正在读取审计记录…</div>
        </Card>
      )}

      {status === 'error' && (
        <Card className="audit-card">
          <div className="audit-head" style={{ marginBottom: 0 }}>
            <span className="audit-denied" role="alert">{`审计记录读取失败：${error}`}</span>
            <Button size="sm" variant="secondary" className="audit-head-right" onClick={() => setRetryToken((token) => token + 1)}>重试</Button>
          </div>
        </Card>
      )}

      {status === 'ready' && (
        view === 'timeline' ? (
          <Card className="audit-card">
            {filtered.length === 0 && (
              <div className="ui-muted">{hasFilters ? '没有匹配的审计记录' : '暂无审计记录'}</div>
            )}
            <AuditTimeline rows={filtered.map((r) => ({
              id: r.id,
              action: r.action,
              actor: r.actor,
              ts: r.ts,
              payloadSummary: r.payloadSummary,
              denied: isAuditDenied(r),
              executed: r.decision ? true : undefined,
              eventCount: r.eventCount,
              firstTs: r.firstTs,
            }))} />
          </Card>
        ) : (
          <Card className="audit-card audit-card-table">
            <table className="tbl">
              <thead>
                <tr><th>时间</th><th>智能体</th><th>动作</th><th>操作人</th><th>结果</th></tr>
              </thead>
              <tbody>
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={5} className="ui-muted">{hasFilters ? '没有匹配的审计记录' : '暂无审计记录'}</td>
                  </tr>
                )}
                {filtered.map((r, i) => (
                  <tr key={r.id ?? i}>
                    <td>
                      {fmt(r.ts)}
                      {r.eventCount && r.eventCount > 1 ? <span className="ui-muted">{` ·×${r.eventCount}`}</span> : null}
                    </td>
                    <td>{r.agentName ?? (r.sessionId ? `会话 ${r.sessionId.slice(0, 8)}` : '-')}</td>
                    <td>{r.action ?? '-'}</td>
                    <td>{r.actor ?? '-'}</td>
                    <td>{r.decision ? (isAuditDenied(r) ? <span className="audit-denied">未执行</span> : <span className="audit-executed">已执行</span>) : '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )
      )}

      {status === 'ready' && (hasMore || filtered.length > 0) && (
        <div className="audit-head" style={{ marginTop: 'var(--spacing-sm)' }}>
          <span className="ui-muted">{`已显示 ${filtered.length} / ${total} 条`}</span>
          {moreError && <span className="audit-denied" role="alert">{`加载更多失败：${moreError}`}</span>}
          {hasMore && (
            <Button size="sm" variant="secondary" className="audit-head-right" disabled={loadingMore || refreshing} onClick={loadMore}>
              {loadingMore ? '加载中…' : '加载更多'}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
