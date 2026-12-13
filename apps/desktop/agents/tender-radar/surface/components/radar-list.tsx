import { useCallback, useEffect, useRef, useState } from 'react';
import { isComposing } from '@sparkii/ui';
import { Icon } from './icons.js';
import { bandLabel, daysLeft, isPrivate, LOCAL_ONLY_STATUSES, moneyText, SCORE_BANDS, STATUS_FILTER_LABELS, statusAppliesTo, statusFiltersFor, type Filters, type FilterStatus, type Opportunity, type Scope } from '../model.js';

const statusNames: Record<string, string> = STATUS_FILTER_LABELS;
export interface RadarFacets { categories: string[]; regions: string[] }
export interface RadarCounts { total: number; strong: number; dueWithin7d: number; following: number }
/**
 * 列表行的「已导入」标记（PR-4）：`bidImportLookupBatch` 一次查回来的命中项。
 * 列表**只读**：未导入的行不出现任何导入控件，已导入的行只有一个「打开」。
 */
export interface ImportedRow {
  sessionId: string;
  projectName?: string;
  status?: string;
}
/**
 * 列表预算列。金额格式只有一处真相：`model.ts` 的 `moneyText`；折万（元↔万档位）只在
 * `moneyText` 一处，列表不再自己折——不要在这里拷第二份 `/ 10_000` 回来。
 * 这里只补列表自己的兜底语义「待确认」——那是“未知”，不是一种金额格式。
 */
export function money(value?: number): string {
  return moneyText(value) ?? '待确认';
}
export function score(item: Opportunity) { const label = bandLabel(item.score?.band); return item.score ? <span className={`score-band ${item.score.band}`}><b>{item.score.total}</b>{label ? <small>{label}</small> : null}</span> : <span className="muted" data-testid="list-unscored">未评分</span>; }
export function PrivacyBadge({ item }: { item: Opportunity }) { return isPrivate(item) ? <span className="badge purple"><Icon name="lock" size={10} />我的</span> : <span className="badge outline">团队</span>; }
function TenderRow({ item, onOpen, measure, selected, imported, onOpenImported }: {
  item: Opportunity; onOpen(item: Opportunity): void; measure?: (node: HTMLTableRowElement | null) => void; selected?: boolean;
  imported?: ImportedRow | null; onOpenImported?(item: Opportunity, mark: ImportedRow): void;
}) {
  const left = daysLeft(item.deadline);
  // Returning from the detail view should say which row was just read.
  return <tr ref={measure} className={isPrivate(item) ? 'private-row' : ''} aria-selected={selected ? 'true' : 'false'} onClick={() => onOpen(item)} tabIndex={0} onKeyDown={(event) => { if (isComposing(event.nativeEvent)) return; if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(item); } }}>
    <td>{score(item)}</td><td><div className="opportunity-title" title={item.title}>{item.title}</div><div className="opportunity-meta">{item.buyer || '待补充'}<span className="sep">·</span>{item.region}<PrivacyBadge item={item} /></div></td><td>{item.category}</td><td className="budget-col">{money(isPrivate(item) ? item.budget : item.budget?.amount)}</td><td><span className={left !== null && left <= 7 && left >= 0 ? 'urgent-text' : ''}>{item.deadline?.slice(5) ?? '待确认'}</span>{left !== null ? <small className="deadline-days">{left < 0 ? '已截止' : `${left} 天`}</small> : null}</td><td>{isPrivate(item) ? <><span className={`status-pill ${item.status === 'following' ? 'ok' : ''}`}>{statusNames[item.status ?? 'new']}</span><span className="badge purple" title="本地状态"><Icon name="lock" size={10} /></span></> : <span className={`status-pill ${item.followUp?.status === 'following' ? 'ok' : ''}`}>{statusNames[item.followUp?.status ?? 'new']}</span>}</td><td className="row-actions">{imported ? <button type="button" className="row-imported" data-testid={`row-imported-${item.id}`} title={imported.projectName ? `打开已导入的标书项目：${imported.projectName}` : '打开已导入的标书项目'} onClick={(event) => { event.stopPropagation(); onOpenImported?.(item, imported); }}>已导入标书 · 打开</button> : null}<button className="icon-btn" aria-label={`查看 ${item.title}`} onClick={(event) => { event.stopPropagation(); onOpen(item); }}><Icon name="arrow" /></button></td>
  </tr>;
}
function TenderRows({ items, onOpen, scrollTop, height, rowHeight, measure, selectedId, imported, onOpenImported }: {
  items: Opportunity[]; onOpen(item: Opportunity): void; scrollTop: number; height: number; rowHeight: number; measure?(node: HTMLTableRowElement | null): void; selectedId?: string | null;
  imported?: Record<string, ImportedRow>; onOpenImported?(item: Opportunity, mark: ImportedRow): void;
}) {
  const markOf = (item: Opportunity) => imported?.[item.id] ?? null;
  if (items.length <= 200) return <>{items.map((item, index) => <TenderRow key={item.id} item={item} onOpen={onOpen} measure={index === 0 ? measure : undefined} selected={item.id === selectedId} imported={markOf(item)} onOpenImported={onOpenImported} />)}</>;
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - 5);
  const end = Math.min(items.length, Math.ceil((scrollTop + height) / rowHeight) + 5);
  return <><tr aria-hidden="true"><td colSpan={7} style={{ height: start * rowHeight, padding: 0, border: 0 }} /></tr>{items.slice(start, end).map((item, index) => <TenderRow key={item.id} item={item} onOpen={onOpen} measure={index === 0 ? measure : undefined} selected={item.id === selectedId} imported={markOf(item)} onOpenImported={onOpenImported} />)}<tr aria-hidden="true"><td colSpan={7} style={{ height: (items.length - end) * rowHeight, padding: 0, border: 0 }} /></tr></>;
}
export function RadarList({ items, facets, counts, filters, setFilters, loading, loadingMore, hasMore, serverTotal, error, offline, onRefresh, onOpen, onManual, onLoadMore, onNotice, selectedId, imported, onOpenImported }: {
  items: Opportunity[]; facets?: RadarFacets; counts?: RadarCounts; filters: Filters; setFilters(filters: Filters): void; loading: boolean;
  loadingMore?: boolean; hasMore?: boolean; serverTotal?: number; error: string | null; offline: boolean;
  onRefresh(): void; onOpen(item: Opportunity): void; onManual(): void; onLoadMore?(): void; onNotice?(text: string): void; selectedId?: string | null;
  /** 已导入的行（`bidImportLookupBatch` 一次查回来的，见 surface/index.tsx 的列表 effect）。 */
  imported?: Record<string, ImportedRow>;
  /** 点「已导入标书 · 打开」：**只打开**那份（不新建、不导入）。 */
  onOpenImported?(item: Opportunity, mark: ImportedRow): void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // 筛选项全部收进抽屉（用户拍的板）：列表上方只留搜索 + 范围 + 排序 + 一个「筛选 N」。
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [tableHeight, setTableHeight] = useState(600);
  const [rowHeight, setRowHeight] = useState(64);
  useEffect(() => {
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [items]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setTableHeight(entry.contentRect.height));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const measureRow = useCallback((node: HTMLTableRowElement | null) => {
    if (!node) return;
    const height = Math.round(node.getBoundingClientRect().height);
    if (height > 0) setRowHeight((current) => current === height ? current : height);
  }, []);
  const fallbackStrong = items.filter((item) => item.score?.band === 'strong').length;
  const fallbackUrgent = items.filter((item) => { const left = daysLeft(item.deadline); return left !== null && left >= 0 && left <= 7; }).length;
  const fallbackFollowing = items.filter((item) => isPrivate(item) ? item.status === 'following' : item.followUp?.status === 'following').length;
  const kpis = counts ?? { total: items.length, strong: fallbackStrong, dueWithin7d: fallbackUrgent, following: fallbackFollowing };
  const categories = facets?.categories ?? [...new Set(items.map((item) => item.category))];
  const regions = facets?.regions ?? [...new Set(items.map((item) => item.region))];
  const patch = (value: Partial<Filters>) => setFilters({ ...filters, ...value });
  const statusOptions = statusFiltersFor(filters.scope);
  // Narrowing the range can strand a status the new range never produces. Clear it and say so
  // instead of handing back a silently empty list.
  const changeScope = (scope: Scope) => {
    if (scope === filters.scope) return;
    if (statusAppliesTo(scope, filters.status)) { patch({ scope }); return; }
    const label = statusNames[filters.status] ?? filters.status;
    const home = LOCAL_ONLY_STATUSES.includes(filters.status as FilterStatus) ? '“我的”范围' : '团队范围';
    setFilters({ ...filters, scope, status: 'all' });
    onNotice?.(`「${label}」只在${home}可用，已切换为全部状态`);
  };
  const activeFilters: Array<{ key: string; label: string; clear(): void }> = [];
  if (filters.category !== 'all') activeFilters.push({ key: 'category', label: `品类：${filters.category}`, clear: () => patch({ category: 'all' }) });
  if (filters.region !== 'all') activeFilters.push({ key: 'region', label: `地区：${filters.region}`, clear: () => patch({ region: 'all' }) });
  if (filters.band !== 'all') activeFilters.push({ key: 'band', label: bandLabel(filters.band) ?? '未知档位', clear: () => patch({ band: 'all' }) });
  if (filters.status !== 'all') activeFilters.push({ key: 'status', label: statusNames[filters.status] ?? filters.status, clear: () => patch({ status: 'all' }) });
  if (filters.urgent) activeFilters.push({ key: 'urgent', label: '仅紧急', clear: () => patch({ urgent: false }) });
  if (filters.hasDetail) activeFilters.push({ key: 'hasDetail', label: '已有详评', clear: () => patch({ hasDetail: false }) });
  const reset = () => setFilters({ q: '', category: 'all', region: 'all', band: 'all', status: 'all', urgent: false, hasDetail: false, scope: filters.scope, sort: 'recommended' });
  return <div className="radar-list-view">
    <div className="radar-heading"><div><h1>招标雷达</h1></div><div className="heading-actions"><button className="btn" onClick={onRefresh} disabled={loading}><Icon name="refresh" />刷新</button><button className="btn primary" onClick={onManual}><Icon name="plus" />手动添加商机</button></div></div>
    {offline ? <div className="state-banner offline" role="status"><Icon name="alert" />{items.some((item) => !isPrivate(item)) ? '当前离线，显示最近可用的团队数据' : '当前离线，仅显示本机商机'}</div> : null}
    {error ? <div className="state-banner error" role="alert">{error}<button className="btn small" onClick={onRefresh}>重试</button></div> : null}
    <section className="kpi-grid" aria-label="商机概览">
      <button className="kpi-card card" onClick={reset}><span className="kpi-label">{hasMore ? '已加载商机' : '全部商机'}</span><strong>{kpis.total}</strong><small>{hasMore ? '继续滚动加载更多' : '当前可见范围'}</small></button>
      <button className="kpi-card card" onClick={() => setFilters({ q: '', category: 'all', region: 'all', band: 'strong', status: 'all', urgent: false, hasDetail: false, scope: filters.scope, sort: 'recommended' })}><span className="kpi-label"><i className="dot green" />强匹配</span><strong>{kpis.strong}</strong><small>匹配度 ≥ 80</small></button>
      <button className="kpi-card card" onClick={() => setFilters({ q: '', category: 'all', region: 'all', band: 'all', status: 'all', urgent: true, hasDetail: false, scope: filters.scope, sort: 'recommended' })}><span className="kpi-label"><i className="dot amber" />7 天内截止</span><strong>{kpis.dueWithin7d}</strong><small>需要优先处理</small></button>
      <button className="kpi-card card" onClick={() => setFilters({ q: '', category: 'all', region: 'all', band: 'all', status: 'following', urgent: false, hasDetail: false, scope: filters.scope, sort: 'recommended' })}><span className="kpi-label"><i className="dot blue" />跟进中</span><strong>{kpis.following}</strong><small>本地与团队状态</small></button>
    </section>
    <section className="list-card card">
      <div className="list-toolbar">
        <div className="segmented" aria-label="范围">{([['all', '全部'], ['team', '团队'], ['private', '我的']] as Array<[Scope, string]>).map(([key, label]) => <button key={key} className={`seg ${filters.scope === key ? 'active' : ''}`} onClick={() => changeScope(key)}>{key === 'private' ? <Icon name="lock" size={11} /> : null}{label}</button>)}</div>
        <span className="scope-hint muted">{filters.scope === 'private' ? '仅本机手动商机' : '团队同步商机'}</span>
        <select className="sort-select" aria-label="商机排序" value={filters.sort} onChange={(event) => patch({ sort: event.target.value as Filters['sort'] })}><option value="recommended">推荐排序</option><option value="latest">最新发布</option><option value="deadline">截止最近</option><option value="score">分数最高</option><option value="budget">预算最高</option></select>
        <button
          type="button"
          className={`btn small filter-toggle${activeFilters.length ? ' is-active' : ''}`}
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <Icon name="filter" size={13} />筛选{activeFilters.length ? ` ${activeFilters.length}` : ''}
        </button>
        <label className="search"><Icon name="search" size={14} /><input aria-label="搜索商机" value={filters.q} onChange={(event) => patch({ q: event.target.value })} placeholder="搜索商机、采购人…" />{filters.q ? <button aria-label="清除搜索" onClick={() => patch({ q: '' })}><Icon name="close" size={12} /></button> : null}</label>
      </div>
      {activeFilters.length > 0 ? (
        <div className="filter-chips" data-testid="radar-filter-chips">
          {activeFilters.map((entry) => (
            <button key={entry.key} type="button" className="filter-chip" onClick={entry.clear} title="清除这个筛选">
              {entry.label}<Icon name="close" size={10} />
            </button>
          ))}
          <button type="button" className="text-btn" onClick={reset}>全部清除</button>
        </div>
      ) : null}
      {filtersOpen ? (
        <>
          <div className="filter-drawer-backdrop" onClick={() => setFiltersOpen(false)} />
          <div className="filter-drawer" role="dialog" aria-label="筛选商机" data-testid="radar-filter-drawer">
            <div className="filter-drawer-head">
              <b>筛选</b>
              <button type="button" className="icon-btn" aria-label="关闭筛选" onClick={() => setFiltersOpen(false)}><Icon name="close" size={12} /></button>
            </div>
            <label className="filter-field">品类
              <select aria-label="品类筛选" value={filters.category} onChange={(event) => patch({ category: event.target.value })}><option value="all">全部品类</option>{categories.map((value) => <option key={value}>{value}</option>)}</select>
            </label>
            <label className="filter-field">地区
              <select aria-label="地区筛选" value={filters.region} onChange={(event) => patch({ region: event.target.value })}><option value="all">全部地区</option>{regions.map((value) => <option key={value}>{value}</option>)}</select>
            </label>
            <label className="filter-field">匹配度
              <select aria-label="匹配度筛选" value={filters.band} onChange={(event) => patch({ band: event.target.value })}><option value="all">全部匹配度</option>{SCORE_BANDS.map((key) => <option key={key} value={key}>{bandLabel(key)}</option>)}</select>
            </label>
            <label className="filter-field">状态
              <select aria-label="状态筛选" value={statusAppliesTo(filters.scope, filters.status) ? filters.status : 'all'} onChange={(event) => patch({ status: event.target.value })}><option value="all">全部状态</option>{statusOptions.map((key) => <option key={key} value={key}>{statusNames[key]}</option>)}</select>
            </label>
            <label className="check-label"><input type="checkbox" checked={filters.urgent} onChange={(event) => patch({ urgent: event.target.checked })} />仅紧急</label>
            <label className="check-label"><input type="checkbox" checked={filters.hasDetail} onChange={(event) => patch({ hasDetail: event.target.checked })} />已有详评</label>
            <div className="filter-drawer-actions">
              <button type="button" className="btn small" onClick={reset}>重置</button>
              <button type="button" className="btn primary small" onClick={() => setFiltersOpen(false)}>完成</button>
            </div>
          </div>
        </>
      ) : null}
      {loading ? <div className="empty-state" role="status"><span className="spinner" />正在加载商机…</div> : items.length === 0 ? (kpis.total === 0 ? <div className="empty-state">
        <span className="empty-icon"><Icon name="radar" size={24} /></span>
        <h3>{filters.scope === 'private' ? '还没有我的商机' : '还没有商机'}</h3>
        <p className="empty-hint">{filters.scope === 'private' ? '手动录入的商机只保存在本机，需要时可再共享给团队。' : '团队商机会随同步自动出现在这里；也可以先手动录入一条本机商机。'}</p>
        <div className="empty-actions"><button className="btn primary" onClick={onManual}><Icon name="plus" />手动添加商机</button><button className="btn" onClick={onRefresh} disabled={loading}><Icon name="refresh" />刷新</button></div>
      </div> : <div className="empty-state">
        <span className="empty-icon"><Icon name="radar" size={24} /></span>
        <h3>暂无符合条件的商机</h3>
        <p className="empty-hint">当前筛选没有匹配结果，可清除筛选查看全部 {kpis.total} 条。</p>
        <button className="btn" onClick={reset}>清除筛选</button>
      </div>) : <div className="table-scroll" ref={scrollRef} onScroll={(event) => {
        const el = event.currentTarget;
        setScrollTop(el.scrollTop);
        if (hasMore && onLoadMore && !loadingMore && el.scrollHeight - el.scrollTop - el.clientHeight < 240) onLoadMore();
      }}><table className="tender-table"><thead><tr><th>匹配度</th><th>商机</th><th>品类</th><th className="budget-col">预算</th><th>截止</th><th>状态</th><th aria-label="操作" /></tr></thead><tbody><TenderRows items={items} onOpen={onOpen} scrollTop={scrollTop} height={tableHeight} rowHeight={rowHeight} measure={measureRow} selectedId={selectedId} imported={imported} onOpenImported={onOpenImported} /></tbody></table></div>}
      {!loading && items.length > 0 ? <div className="list-foot">
        <span className="muted">{hasMore ? `已加载 ${items.length}${typeof serverTotal === 'number' ? ` / ${serverTotal}` : ''} 条 · 继续滚动加载` : `共 ${items.length} 条`}</span>
        {hasMore && onLoadMore ? <button className="btn small" disabled={loadingMore} onClick={onLoadMore}>{loadingMore ? '加载中…' : '加载更多'}</button> : null}
      </div> : null}
    </section>
  </div>;
}
