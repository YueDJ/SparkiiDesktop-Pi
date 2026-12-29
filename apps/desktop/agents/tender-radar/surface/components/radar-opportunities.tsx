import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountListItem, OpportunityListItem, OpportunityListQuery, Stage, TenderRadarClient } from '@sparkii/connectors';
import { DecisionCard, StatusSlot } from '../../../../shared/feedback/index.js';
import { TenderRadarError } from '../api-client.js';
import { describeError } from '../api-client.js';
import {
  opportunityClientCol, opportunityOwnerLabel, opportunityTitle, opportunityUpdatedAt,
  STAGE_FILTER_OPTIONS, stageLabel, stageFromStatusMirror,
} from '../model.js';
import { Icon } from './icons.js';

export interface OpportunityFilters {
  scope: 'active' | 'archived';
  stage: Stage | '';
  accountId: string;
  q: string;
  mine: boolean;
}

export const DEFAULT_OPPORTUNITY_FILTERS: OpportunityFilters = {
  scope: 'active', stage: '', accountId: '', q: '', mine: false,
};

interface OpportunityError { code?: string; message: string }

function forbiddenCodeOf(reason: unknown): string | undefined {
  if (reason instanceof TenderRadarError && (reason.code === 'FORBIDDEN' || reason.code === 'ACCESS_DISABLED')) return reason.code;
  if (reason && typeof reason === 'object' && (reason as { status?: unknown }).status === 403) return 'FORBIDDEN';
  return undefined;
}

function networkCode(code?: string): boolean {
  return code === 'TRANSPORT_ERROR' || code === 'TIMEOUT';
}

function withPrefix(prefix: string, message: string): string {
  return message.startsWith(prefix) ? message : `${prefix}${message}`;
}

const SEARCH_DEBOUNCE_MS = 300;

export interface RadarOpportunitiesProps {
  client: TenderRadarClient;
  forbidden?: boolean;
  offline?: boolean;
  onOpenOpportunity(opportunityId: string): void;
  onViewAnnouncements(): void;
  onForbidden(code?: string): void;
  onNotice?(text: string): void;
}

export function RadarOpportunities({
  client, forbidden = false, offline = false, onOpenOpportunity, onViewAnnouncements, onForbidden,
}: RadarOpportunitiesProps) {
  const [filters, setFilters] = useState<OpportunityFilters>(DEFAULT_OPPORTUNITY_FILTERS);
  const [items, setItems] = useState<OpportunityListItem[]>([]);
  const [page, setPage] = useState<{ hasMore: boolean; cursor?: string }>({ hasMore: false });
  const [loading, setLoading] = useState(true);
  const [loadedOk, setLoadedOk] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<OpportunityError | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [debouncedQ, setDebouncedQ] = useState('');
  const [accounts, setAccounts] = useState<AccountListItem[]>([]);
  const [accountsRequested, setAccountsRequested] = useState(false);
  const [accountQuery, setAccountQuery] = useState('');
  const [debouncedAccountQuery, setDebouncedAccountQuery] = useState('');
  const [accountsReloadNonce, setAccountsReloadNonce] = useState(0);
  const [accountsPage, setAccountsPage] = useState<{ hasMore: boolean; cursor?: string }>({ hasMore: false });
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [accountsLoadingMore, setAccountsLoadingMore] = useState(false);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const epochRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const loadedOkRef = useRef(false);
  const lastQueryKeyRef = useRef<string | null>(null);
  const lastNonQKeyRef = useRef<string | null>(null);
  const accountsEpochRef = useRef(0);
  const accountsLoadingMoreRef = useRef(false);
  const lastAccountsQueryKeyRef = useRef<string | null>(null);
  const onForbiddenRef = useRef(onForbidden);
  onForbiddenRef.current = onForbidden;

  const patch = (value: Partial<OpportunityFilters>) => setFilters((current) => ({ ...current, ...value }));

  // Debounce only the q input: typing keeps the current rows visible and sends one trailing request.
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(filters.q), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filters.q]);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedAccountQuery(accountQuery), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [accountQuery]);

  const appliedQ = debouncedQ.trim();
  const appliedAccountQ = debouncedAccountQuery.trim();

  const buildAccountsQuery = useCallback((cursor?: string) => ({
    limit: 20,
    ...(appliedAccountQ ? { q: appliedAccountQ } : {}),
    ...(cursor ? { cursor } : {}),
  }), [appliedAccountQ]);

  const accountsQueryKey = JSON.stringify({ q: appliedAccountQ, nonce: accountsReloadNonce });

  useEffect(() => {
    if (!accountsRequested) return;
    const epoch = ++accountsEpochRef.current;
    const queryChanged = lastAccountsQueryKeyRef.current !== accountsQueryKey;
    lastAccountsQueryKeyRef.current = accountsQueryKey;
    accountsLoadingMoreRef.current = false;
    setAccountsLoadingMore(false);
    if (queryChanged) setAccountsPage({ hasMore: false });
    setAccountsLoading(true);
    setAccountsError(null);
    void (async () => {
      try {
        const result = await client.listAccounts(buildAccountsQuery());
        if (epoch !== accountsEpochRef.current) return;
        setAccounts(result.items);
        setAccountsPage(result.page.hasMore === true && result.page.cursor ? { hasMore: true, cursor: result.page.cursor } : { hasMore: false });
      } catch (reason) {
        if (epoch !== accountsEpochRef.current) return;
        const code = forbiddenCodeOf(reason);
        if (code) { onForbiddenRef.current(code); return; }
        setAccountsError(describeError(reason));
      } finally {
        if (epoch === accountsEpochRef.current) setAccountsLoading(false);
      }
    })();
  }, [accountsRequested, accountsQueryKey, buildAccountsQuery, client]);

  const loadMoreAccounts = useCallback(async () => {
    if (accountsLoadingMoreRef.current || accountsLoading || !accountsPage.hasMore || !accountsPage.cursor) return;
    const cursor = accountsPage.cursor;
    const epoch = accountsEpochRef.current;
    accountsLoadingMoreRef.current = true;
    setAccountsLoadingMore(true);
    try {
      const result = await client.listAccounts(buildAccountsQuery(cursor));
      if (epoch !== accountsEpochRef.current) return;
      setAccounts((current) => {
        const seen = new Set(current.map((account) => account.id));
        const appended = result.items.filter((account) => { if (seen.has(account.id)) return false; seen.add(account.id); return true; });
        return appended.length ? [...current, ...appended] : current;
      });
      const nextCursor = result.page.hasMore === true && result.page.cursor && result.page.cursor !== cursor
        ? result.page.cursor : undefined;
      setAccountsPage(nextCursor && result.items.length > 0 ? { hasMore: true, cursor: nextCursor } : { hasMore: false });
    } catch (reason) {
      if (epoch !== accountsEpochRef.current) return;
      const code = forbiddenCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      setAccountsError(describeError(reason));
    } finally {
      accountsLoadingMoreRef.current = false;
      if (epoch === accountsEpochRef.current) setAccountsLoadingMore(false);
    }
  }, [accountsLoading, accountsPage.cursor, accountsPage.hasMore, buildAccountsQuery, client]);

  const buildQuery = useCallback((cursor?: string): OpportunityListQuery => {
    const query: OpportunityListQuery = {
      scope: filters.scope,
      limit: 20,
      ...(filters.stage ? { stage: filters.stage } : {}),
      ...(filters.accountId ? { accountId: filters.accountId } : {}),
      ...(appliedQ ? { q: appliedQ } : {}),
      ...(filters.mine ? { mine: 1 as const } : {}),
      ...(cursor ? { cursor } : {}),
    };
    return query;
  }, [filters.scope, filters.stage, filters.accountId, filters.mine, appliedQ]);

  const queryKey = JSON.stringify({ scope: filters.scope, stage: filters.stage, accountId: filters.accountId, mine: filters.mine, q: appliedQ });
  const nonQKey = JSON.stringify({ scope: filters.scope, stage: filters.stage, accountId: filters.accountId, mine: filters.mine });

  useEffect(() => {
    const epoch = ++epochRef.current;
    const queryChanged = lastQueryKeyRef.current !== queryKey;
    const nonQChanged = lastNonQKeyRef.current !== nonQKey;
    lastQueryKeyRef.current = queryKey;
    lastNonQKeyRef.current = nonQKey;
    const hadData = loadedOkRef.current && !nonQChanged;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    if (nonQChanged) {
      // Switching non-q filters takes effect immediately and resets visible rows + cursor.
      setItems([]);
      setPage({ hasMore: false });
      setLoadedOk(false);
      loadedOkRef.current = false;
    } else if (queryChanged) {
      // A debounced q change starts a new query: reset cursor but keep old rows until the result arrives.
      setPage({ hasMore: false });
    }
    setLoading(true);
    setError(null);
    const run = async (): Promise<void> => {
      try {
        const result = await client.listOpportunities(buildQuery());
        if (epoch !== epochRef.current) return;
        setItems(result.items);
        setLoadedOk(true);
        loadedOkRef.current = true;
        setPage(result.page.hasMore === true && result.page.cursor ? { hasMore: true, cursor: result.page.cursor } : { hasMore: false });
      } catch (reason) {
        if (epoch !== epochRef.current) return;
        const code = forbiddenCodeOf(reason);
        if (code) { onForbiddenRef.current(code); setItems([]); setLoadedOk(false); loadedOkRef.current = false; setLoading(false); return; }
        if (!hadData) {
          setItems([]);
          setLoadedOk(false);
          loadedOkRef.current = false;
        }
        setError({
          ...(reason instanceof TenderRadarError ? { code: reason.code } : {}),
          message: describeError(reason),
        });
      } finally {
        if (epoch === epochRef.current) setLoading(false);
      }
    };
    void run();
    return () => { /* epoch fences stale responses */ };
  }, [queryKey, nonQKey, refreshNonce, client]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || loading || !page.hasMore || !page.cursor) return;
    const cursor = page.cursor;
    const epoch = epochRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const result = await client.listOpportunities(buildQuery(cursor));
      if (epoch !== epochRef.current) return;
      setItems((current) => {
        const seen = new Set(current.map((item) => item.opportunityId));
        const appended: OpportunityListItem[] = [];
        for (const item of result.items) {
          if (seen.has(item.opportunityId)) continue;
          seen.add(item.opportunityId);
          appended.push(item);
        }
        return appended.length ? [...current, ...appended] : current;
      });
      const nextCursor = result.page.hasMore === true && result.page.cursor && result.page.cursor !== cursor
        ? result.page.cursor : undefined;
      const hadNew = result.items.some((item) => !items.some((existing) => existing.opportunityId === item.opportunityId));
      setPage(nextCursor && hadNew ? { hasMore: true, cursor: nextCursor } : { hasMore: false });
    } catch (reason) {
      if (epoch !== epochRef.current) return;
      const code = forbiddenCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      setError({
        ...(reason instanceof TenderRadarError ? { code: reason.code } : {}),
        message: describeError(reason),
      });
    } finally {
      loadingMoreRef.current = false;
      if (epoch === epochRef.current) setLoadingMore(false);
    }
  }, [client, items, loading, page.cursor, page.hasMore, queryKey]);

  const clearFilters = () => setFilters({ ...DEFAULT_OPPORTUNITY_FILTERS, scope: filters.scope });
  const filtered = filters.stage !== '' || filters.accountId !== '' || filters.q.trim() !== '' || filters.mine;
  const showOfflineEmpty = Boolean(items.length === 0 && ((error && networkCode(error.code)) || (!error && loadedOk === false && loading === false && offline)));
  const showForbidden = forbidden;

  return <div className="crm-opportunities" data-testid="crm-opportunities">
    <div className="radar-heading"><div><h1>机会</h1></div><div className="heading-actions">
      <button type="button" className="btn" aria-label="刷新" onClick={() => setRefreshNonce((value) => value + 1)} disabled={loading}><Icon name="refresh" />{loading ? '加载中…' : '刷新'}</button>
    </div></div>
    {showForbidden ? <DecisionCard tone="error" testId="crm-forbidden-card" title="当前账号无权查看团队商机" detail="你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。" actions={<button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重新检查</button>} /> : null}
    <section className="list-card card">
      <div className="list-toolbar crm-opportunity-toolbar">
        <div className="segmented" aria-label="归档分段">
          {([['active', '活跃'], ['archived', '已归档']] as Array<['active' | 'archived', string]>).map(([value, label]) => (
            <button key={value} type="button" className={`seg ${filters.scope === value ? 'active' : ''}`} onClick={() => patch({ scope: value })}>{label}</button>
          ))}
        </div>
        <select aria-label="阶段" value={filters.stage} onChange={(event) => patch({ stage: event.target.value as Stage | '' })}>
          {STAGE_FILTER_OPTIONS.map((option) => <option key={option.value || 'all'} value={option.value}>{option.label}</option>)}
        </select>
        <select
          aria-label="客户"
          value={filters.accountId}
          onFocus={() => setAccountsRequested(true)}
          onMouseDown={() => setAccountsRequested(true)}
          onChange={(event) => patch({ accountId: event.target.value })}
        >
          <option value="">全部客户</option>
          {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
        </select>
        {accountsPage.hasMore && accountsPage.cursor ? <button type="button" className="btn small" disabled={accountsLoadingMore} onClick={() => void loadMoreAccounts()}>{accountsLoadingMore ? '加载中…' : '加载更多客户'}</button> : null}
        <label className="search crm-account-search"><Icon name="search" size={14} /><input aria-label="搜索客户" placeholder="搜索客户名称" value={accountQuery} onFocus={() => setAccountsRequested(true)} onChange={(event) => { setAccountsRequested(true); setAccountQuery(event.target.value); }} />{accountQuery ? <button type="button" aria-label="清除客户搜索" onClick={() => { setAccountsRequested(true); setAccountQuery(''); }}><Icon name="close" size={12} /></button> : null}</label>
        <label className="search"><Icon name="search" size={14} /><input aria-label="搜索机会" placeholder="搜索机会标题" value={filters.q} onChange={(event) => patch({ q: event.target.value })} />{filters.q ? <button type="button" aria-label="清除搜索" onClick={() => patch({ q: '' })}><Icon name="close" size={12} /></button> : null}</label>
        <label className="check-label"><input type="checkbox" checked={filters.mine} onChange={(event) => patch({ mine: event.target.checked })} />仅我负责</label>
      </div>
      {accountsError ? <DecisionCard tone="error" testId="crm-accounts-filter-error" title="客户读取失败" detail={withPrefix('客户读取失败：', accountsError)} actions={<>
        <button type="button" className="btn small" onClick={() => { setAccountsError(null); setAccountsRequested(true); setAccountsReloadNonce((value) => value + 1); }}>重试</button>
        <button type="button" className="btn small ghost" onClick={() => { setAccountsError(null); setAccountsRequested(false); }}>关闭</button>
      </>} /> : null}
      {error && !showForbidden ? <div role="alert">
        {showOfflineEmpty ? <DecisionCard
          tone="error"
          testId="crm-opportunities-offline"
          title="当前离线，暂时无法读取平台数据"
          actions={<>
            <button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重试</button>
            <button type="button" className="btn small ghost" data-testid="crm-opportunities-offline-close" onClick={() => setError(null)}>关闭</button>
          </>}
        /> : <DecisionCard
          tone="error"
          testId="crm-opportunities-error"
          title={error.code === 'VALIDATION_ERROR' ? '机会查询参数无效' : '机会读取失败'}
          detail={error.code === 'VALIDATION_ERROR' ? error.message : withPrefix('机会读取失败：', error.message)}
          actions={<>
            {error.code !== 'VALIDATION_ERROR' ? <button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重试</button> : null}
            <button type="button" className="btn small ghost" data-testid="crm-opportunities-error-close" onClick={() => setError(null)}>关闭</button>
          </>}
        />}
      </div> : null}
      {loading ? <StatusSlot testId="crm-opportunities-loading" text="正在加载机会…" tone="info" /> : null}
      {loadedOk && !loading && !showForbidden && !error && items.length === 0 ? <div className="empty-state" data-testid="crm-opportunities-empty">
        <span className="empty-icon"><Icon name="radar" size={24} /></span>
        {filtered ? <>
          <h3>没有符合条件的机会</h3>
          <button type="button" className="btn" onClick={clearFilters}>清除筛选</button>
        </> : <>
          <h3>还没有机会</h3>
          <p className="empty-hint">机会来自平台同步；可在「公告」查看公告，或手动录入本机商机。</p>
          <div className="empty-actions">
            <button type="button" className="btn primary" onClick={onViewAnnouncements}>查看公告</button>
            <button type="button" className="btn" onClick={() => setRefreshNonce((value) => value + 1)}>刷新</button>
          </div>
        </>}
      </div> : null}
      {items.length > 0 && !showForbidden ? <div className="table-scroll">
        <table className="tender-table crm-table">
          <thead><tr><th>阶段</th><th>标题</th><th>客户</th><th>关联公告数</th><th>负责人</th><th>更新时间</th></tr></thead>
          <tbody>
            {items.map((item) => {
              const mirror = item.stage ? undefined : stageFromStatusMirror(item.status);
              const stage = item.stage ?? mirror?.stage ?? 'lead';
              const paused = item.stage ? item.paused === true : mirror?.paused === true;
              const owner = opportunityOwnerLabel(item.ownerName, item.ownerId);
              return <tr
                key={item.opportunityId}
                data-testid={`opportunity-row-${item.opportunityId}`}
                onClick={() => onOpenOpportunity(item.opportunityId)}
                tabIndex={0}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpenOpportunity(item.opportunityId); } }}
              >
                <td>
                  <span className="status-pill" data-testid={`opportunity-stage-${item.opportunityId}`}>{stageLabel(stage)}</span>
                  {stage === 'following' && paused ? <span className="badge outline" data-testid={`opportunity-paused-${item.opportunityId}`}>已暂停</span> : null}
                  {item.archiveState === 'archived' ? <span className="badge outline">已归档</span> : null}
                </td>
                <td><div className="opportunity-title" title={item.title}>{opportunityTitle(item.title)}</div></td>
                <td>{opportunityClientCol(item.accountId, item.accountName)}</td>
                <td>{typeof item.tenderCount === 'number' ? item.tenderCount : ''}</td>
                <td>{owner.value}</td>
                <td>{opportunityUpdatedAt(item.updatedAt)}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div> : null}
      {!showForbidden && items.length > 0 ? <div className="list-foot">
        <span className="muted">已加载 {items.length} 条</span>
        {page.hasMore && page.cursor ? <button type="button" className="btn small" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? '加载中…' : '加载更多'}</button> : null}
      </div> : null}
    </section>
  </div>;
}
