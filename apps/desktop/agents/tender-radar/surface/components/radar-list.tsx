import { useCallback, useEffect, useRef, useState } from 'react';
import type { Tender } from '@sparkii/connectors';
import { isComposing } from '@sparkii/ui';
import { Icon } from './icons.js';
import { useDialog } from './radar-forms.js';
import { DecisionCard, StatusSlot } from '../../../../shared/feedback/index.js';
import {
  archiveListMeta, bandLabel, daysLeft, deadlineShort, formatWhen, isArchivedTeam, isPrivate,
  LOCAL_ONLY_STATUSES, moneyText, SCORE_BANDS, STATUS_FILTER_LABELS, statusAppliesTo, statusFiltersFor,
  stageFromStatusMirror, stageLabel,
  type ArchiveSegment, type Filters, type FilterStatus, type Opportunity, type Scope,
} from '../model.js';

const statusNames: Record<string, string> = STATUS_FILTER_LABELS;
/** Fixed heights (px) for NON-EMPTY list alert/removed slots. Empty slots are not rendered,
 *  so the default healthy list keeps only the heading's 16px spacing; while a card is shown,
 *  its slot height stays fixed and taller content scrolls inside instead of pushing the KPI/table down. */
export const RADAR_ALERT_SLOT_HEIGHT = 76;
export const RADAR_REMOVED_SLOT_HEIGHT = 60;
export interface RadarFacets { categories: string[]; regions: string[] }
export interface RadarCounts { total: number; strong: number; dueWithin7d: number; following: number }
/** A tombstone shown in the removed bar/view (design §4.4). */
export interface RemovedRow {
  id: string;
  reason: string;
  revision?: number;
  lastTitle?: string | null;
  removedAt?: number;
  acknowledged?: boolean;
}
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

export function removedReasonLabel(reason: string): string {
  if (reason === 'deleted') return '已删除';
  if (reason === 'excluded' || reason === 'unknown') return '平台不可见';
  if (reason === 'band_reject') return '已移出默认列表（匹配度）';
  if (reason === 'archived') return '已移入已归档';
  if (reason === 'unarchived') return '已恢复活跃';
  return '平台不可见';
}
function removedRowNote(reason: string): string {
  if (reason === 'deleted') return '已删除 · 不可再操作';
  if (reason === 'band_reject') return '已移出默认列表（匹配度） · 不可再操作';
  if (reason === 'archived') return '已移入已归档 · 不可再操作';
  if (reason === 'unarchived') return '已恢复活跃';
  return '平台不可见 · 不可再操作';
}
function removedStatusText(reason: string): string {
  if (reason === 'deleted') return '已删除';
  if (reason === 'archived') return '已归档';
  if (reason === 'unarchived') return '活跃';
  if (reason === 'band_reject') return '已移出列表';
  return '不可见';
}
function removedTitle(row: RemovedRow): string {
  const title = row.lastTitle?.trim();
  return title || `未知公告（${row.id.slice(0, 8)}）`;
}
/** Removed-bar copy groups by reason so band_reject/archived are not mislabeled as deleted. */
export function removedBarTitle(rows: RemovedRow[]): string {
  const count = rows.length;
  const reasons = new Set(rows.map((row) => row.reason));
  const only = (...allowed: string[]) => reasons.size > 0 && [...reasons].every((reason) => allowed.includes(reason));
  if (only('band_reject')) return `有 ${count} 条公告因匹配度已移出默认列表`;
  if (only('archived')) return `有 ${count} 条公告已移入已归档`;
  if (only('unarchived')) return `有 ${count} 条公告已恢复活跃`;
  if (only('band_reject', 'archived', 'unarchived')) return `有 ${count} 条公告已移出当前视图`;
  return `有 ${count} 条公告已删除或不可见`;
}

function TenderRow({ item, onOpen, measure, selected, imported, onOpenImported, removed, lifecycleEnabled = true, crmEnabled = false, onOpenOpportunity }: {
  item: Opportunity; onOpen(item: Opportunity): void; measure?: (node: HTMLTableRowElement | null) => void; selected?: boolean;
  imported?: ImportedRow | null; onOpenImported?(item: Opportunity, mark: ImportedRow): void; removed?: string;
  lifecycleEnabled?: boolean; crmEnabled?: boolean; onOpenOpportunity?(opportunityId: string): void;
}) {
  const left = daysLeft(item.deadline);
  const crmItem = !isPrivate(item) ? item as Tender : undefined;
  const crmOpportunityId = crmEnabled && crmItem && typeof crmItem.opportunityId === 'string' && crmItem.opportunityId ? crmItem.opportunityId : null;
  const crmStage = crmEnabled && crmItem && crmOpportunityId ? (crmItem.stage ?? stageFromStatusMirror(crmItem.followUp?.status)?.stage) : undefined;
  const crmPaused = crmEnabled && crmItem && crmOpportunityId ? (crmItem.stage ? crmItem.paused === true : stageFromStatusMirror(crmItem.followUp?.status)?.paused === true) : false;
  const archived = lifecycleEnabled && isArchivedTeam(item);
  const archiveMeta = archiveListMeta(item);
  const disabled = Boolean(removed);
  // Returning from the detail view should say which row was just read.
  return <tr
    ref={measure}
    className={`${isPrivate(item) ? 'private-row' : ''}${archived ? ' archived-row' : ''}${disabled ? ' removed-row' : ''}`.trim()}
    aria-selected={selected ? 'true' : 'false'}
    aria-disabled={disabled ? 'true' : undefined}
    data-testid={`tender-row-${item.id}`}
    data-archived={archived ? 'true' : undefined}
    data-removed={disabled ? 'true' : undefined}
    onClick={() => { if (!disabled) onOpen(item); }}
    tabIndex={disabled ? -1 : 0}
    onKeyDown={(event) => {
      if (disabled || isComposing(event.nativeEvent)) return;
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(item); }
    }}
  >
    <td className="score-col">{score(item)}</td>
    <td>
      <div className="opportunity-title" title={item.title}>
        {item.title}
        {archived ? <span className="badge outline archived-badge" data-testid={`archived-badge-${item.id}`}>已归档</span> : null}
      </div>
      <div className="opportunity-meta">
        {item.buyer || '待补充'}<span className="sep">·</span>{item.region}<PrivacyBadge item={item} />
        {archived && archiveMeta ? <><span className="sep">·</span><span data-testid={`archived-meta-${item.id}`}>{archiveMeta}</span></> : null}
        {disabled ? <><span className="sep">·</span><span data-testid={`row-removed-${item.id}`}>{removedRowNote(removed ?? 'deleted')}</span></> : null}
      </div>
    </td>
    <td className="category-col">{item.category}</td>
    <td className="budget-col">{money(isPrivate(item) ? item.budget : item.budget?.amount)}</td>
    <td className="deadline-col"><span className={left !== null && left <= 7 && left >= 0 ? 'urgent-text' : ''}>{deadlineShort(item.deadline)}</span>{left !== null ? <small className="deadline-days">{left < 0 ? '已截止' : `${left} 天`}</small> : null}</td>
    <td className="follow-col">{disabled ? <span className="status-pill" data-testid={`row-removed-status-${item.id}`}>{removedStatusText(removed ?? 'deleted')}</span> : crmOpportunityId && crmStage ? <button
      type="button"
      className="badge outline opportunity-stage-badge"
      data-testid={`opportunity-badge-${item.id}`}
      title="查看我的跟进详情"
      onClick={(event) => { event.stopPropagation(); onOpenOpportunity?.(crmOpportunityId); }}
    ><span>{stageLabel(crmStage)}</span>{crmStage === 'following' && crmPaused ? <><span> · </span><span data-testid={`opportunity-paused-badge-${item.id}`}>已暂停</span></> : null}</button> : isPrivate(item) ? <><span className={`status-pill ${item.status === 'following' ? 'ok' : ''}`}>{statusNames[item.status ?? 'new']}</span><span className="badge purple" title="本地状态"><Icon name="lock" size={10} /></span></> : <span className={`status-pill ${item.followUp?.status === 'following' ? 'ok' : ''}`}>{statusNames[item.followUp?.status ?? 'new']}</span>}</td>
    <td className="row-actions">{!disabled && imported ? <button type="button" className="row-imported" data-testid={`row-imported-${item.id}`} title={imported.projectName ? `打开已导入的标书项目：${imported.projectName}` : '打开已导入的标书项目'} onClick={(event) => { event.stopPropagation(); onOpenImported?.(item, imported); }}>已导入标书 · 打开</button> : null}{disabled ? null : <button className="icon-btn" aria-label={`查看 ${item.title}`} onClick={(event) => { event.stopPropagation(); onOpen(item); }}><Icon name="arrow" /></button>}</td>
  </tr>;
}
function TenderRows({ items, onOpen, scrollTop, height, rowHeight, measure, selectedId, imported, onOpenImported, removedRowIds, lifecycleEnabled = true, crmEnabled = false, onOpenOpportunity }: {
  items: Opportunity[]; onOpen(item: Opportunity): void; scrollTop: number; height: number; rowHeight: number; measure?(node: HTMLTableRowElement | null): void; selectedId?: string | null;
  imported?: Record<string, ImportedRow>; onOpenImported?(item: Opportunity, mark: ImportedRow): void;
  removedRowIds?: Readonly<Record<string, string>>; lifecycleEnabled?: boolean; crmEnabled?: boolean; onOpenOpportunity?(opportunityId: string): void;
}) {
  const markOf = (item: Opportunity) => imported?.[item.id] ?? null;
  if (items.length <= 200) return <>{items.map((item, index) => <TenderRow key={item.id} item={item} onOpen={onOpen} measure={index === 0 ? measure : undefined} selected={item.id === selectedId} imported={markOf(item)} onOpenImported={onOpenImported} removed={removedRowIds?.[item.id]} lifecycleEnabled={lifecycleEnabled} crmEnabled={crmEnabled} onOpenOpportunity={onOpenOpportunity} />)}</>;
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - 5);
  const end = Math.min(items.length, Math.ceil((scrollTop + height) / rowHeight) + 5);
  return <><tr aria-hidden="true"><td colSpan={7} style={{ height: start * rowHeight, padding: 0, border: 0 }} /></tr>{items.slice(start, end).map((item, index) => <TenderRow key={item.id} item={item} onOpen={onOpen} measure={index === 0 ? measure : undefined} selected={item.id === selectedId} imported={markOf(item)} onOpenImported={onOpenImported} removed={removedRowIds?.[item.id]} lifecycleEnabled={lifecycleEnabled} crmEnabled={crmEnabled} onOpenOpportunity={onOpenOpportunity} />)}<tr aria-hidden="true"><td colSpan={7} style={{ height: (items.length - end) * rowHeight, padding: 0, border: 0 }} /></tr></>;
}
export function RadarList({
  items, facets, counts, filters, setFilters, loading, loadingMore, hasMore, serverTotal, error, offline,
  onRefresh, onOpen, onManual, onLoadMore, onNotice, selectedId, imported, onOpenImported,
  onDismissError, removed, removedRowIds, onAcknowledgeRemoved, searchMode = false, onClearSearch, legacy = false,
  lifecycleEnabled = true, advancedSearchEnabled = true, capabilityUnknown = false, forbidden = false, onRecheck,
  crmEnabled = false, onOpenOpportunity,
}: {
  items: Opportunity[]; facets?: RadarFacets; counts?: RadarCounts; filters: Filters; setFilters(filters: Filters): void; loading: boolean;
  loadingMore?: boolean; hasMore?: boolean; serverTotal?: number; error: string | null; offline: boolean;
  onRefresh(): void; onOpen(item: Opportunity): void; onManual(): void; onLoadMore?(): void; onNotice?(text: string): void; selectedId?: string | null;
  /** 已导入的行（`bidImportLookupBatch` 一次查回来的，见 surface/index.tsx 的列表 effect）。 */
  imported?: Record<string, ImportedRow>;
  /** 点「已导入标书 · 打开」：**只打开**那份（不新建、不导入）。 */
  onOpenImported?(item: Opportunity, mark: ImportedRow): void;
  onDismissError?(): void;
  /** Removed tombstones (design §4.4): count bar + removed view, never silent disappearance. */
  removed?: RemovedRow[];
  removedRowIds?: Readonly<Record<string, string>>;
  onAcknowledgeRemoved?(id?: string): void;
  /** Server-side search mode (design §9.3 A): platform rows only, no invented totals. */
  searchMode?: boolean;
  onClearSearch?(): void;
  /** Legacy server (no /v1/me capabilities): hide P1-only filters and give neutral copy. */
  legacy?: boolean;
  /** Per-bit lifecycle capability: ready+lifecycle=false hides only archive segments. */
  lifecycleEnabled?: boolean;
  /** Ready capability allows buyer/date filters; legacy or capability_unknown do not. */
  advancedSearchEnabled?: boolean;
  /** /v1/me not yet definitive: show 正在确认平台能力… instead of guessing legacy. */
  capabilityUnknown?: boolean;
  /** Read-403 whole-account revoke: persistent list forbidden state with manual rows still usable. */
  forbidden?: boolean;
  onRecheck?(): void;
  crmEnabled?: boolean;
  onOpenOpportunity?(opportunityId: string): void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // 筛选项全部收进抽屉（用户拍的板）：列表上方只留搜索 + 范围 + 排序 + 一个「筛选 N」。
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterButtonRef = useRef<HTMLButtonElement | null>(null);
  const filterWasOpenRef = useRef(false);
  const closeFilters = () => setFiltersOpen(false);
  const filterDrawerRef = useDialog(filtersOpen, closeFilters);
  useEffect(() => {
    if (filtersOpen) {
      filterWasOpenRef.current = true;
      return;
    }
    if (!filterWasOpenRef.current) return;
    filterWasOpenRef.current = false;
    filterButtonRef.current?.focus();
  }, [filtersOpen]);
  const [removedOpen, setRemovedOpen] = useState(false);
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
  const lifecycle: ArchiveSegment = filters.archiveState ?? 'active';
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
  if (filters.buyer?.trim()) activeFilters.push({ key: 'buyer', label: `采购人：${filters.buyer.trim()}`, clear: () => patch({ buyer: '' }) });
  if (filters.deadlineFrom?.trim()) activeFilters.push({ key: 'deadlineFrom', label: `截止≥${filters.deadlineFrom.trim()}`, clear: () => patch({ deadlineFrom: '' }) });
  if (filters.deadlineTo?.trim()) activeFilters.push({ key: 'deadlineTo', label: `截止<${filters.deadlineTo.trim()}`, clear: () => patch({ deadlineTo: '' }) });
  if (filters.category !== 'all') activeFilters.push({ key: 'category', label: `品类：${filters.category}`, clear: () => patch({ category: 'all' }) });
  if (filters.region !== 'all') activeFilters.push({ key: 'region', label: `地区：${filters.region}`, clear: () => patch({ region: 'all' }) });
  if (!searchMode && filters.band !== 'all') activeFilters.push({ key: 'band', label: bandLabel(filters.band) ?? '未知档位', clear: () => patch({ band: 'all' }) });
  if (filters.status !== 'all' && !(searchMode && LOCAL_ONLY_STATUSES.includes(filters.status as FilterStatus))) activeFilters.push({ key: 'status', label: statusNames[filters.status] ?? filters.status, clear: () => patch({ status: 'all' }) });
  if (!searchMode && filters.urgent) activeFilters.push({ key: 'urgent', label: '仅紧急', clear: () => patch({ urgent: false }) });
  if (filters.hasDetail) activeFilters.push({ key: 'hasDetail', label: '已有详评', clear: () => patch({ hasDetail: false }) });
  const reset = () => setFilters({
    ...DEFAULT_FILTERS_RESET, scope: filters.scope, sort: filters.sort, archiveState: filters.archiveState ?? 'active',
  });
  const clearSearch = () => {
    const next = { ...DEFAULT_FILTERS_RESET, scope: filters.scope, sort: filters.sort, archiveState: filters.archiveState ?? 'active' };
    if (onClearSearch) onClearSearch();
    else setFilters(next);
  };
  const pendingRemoved = (removed ?? []).filter((row) => !row.acknowledged);
  const archivedEmpty = !searchMode && lifecycle === 'archived' && items.length === 0;
  const searchQ = filters.q.trim();
  // Empty slots are not rendered at all (not just hidden): in the normal healthy state they
  // must contribute 0px so the heading→KPI gap is only .radar-heading's 16px margin-bottom.
  const showAlertSlot = forbidden || Boolean(error);
  const showRemovedSlot = pendingRemoved.length > 0;

  return <div className="radar-list-view">
    <div className="radar-heading"><div><h1>招标公告</h1></div><div className="heading-actions"><button className="btn" aria-label="刷新" onClick={onRefresh} disabled={loading}><Icon name="refresh" />{loading ? '同步中…' : '刷新'}</button><button className="btn primary" onClick={onManual}><Icon name="plus" />手动添加商机</button></div></div>
    {offline ? <StatusSlot
      testId="radar-offline-slot"
      tone="error"
      text={items.some((item) => !isPrivate(item)) ? '当前离线，显示最近可用的团队数据' : '当前离线，仅显示本机记录'}
      action={<button type="button" className="btn small" onClick={onRefresh}>重试</button>}
    /> : null}
    {showAlertSlot ? <div className="radar-alert-slot" data-testid="radar-alert-slot" data-empty="false" style={{ height: RADAR_ALERT_SLOT_HEIGHT }}>
      {forbidden ? <div role="alert" className="radar-forbidden-slot" data-testid="radar-forbidden-card"><DecisionCard
        tone="error"
        testId="radar-forbidden-decision"
        title="当前账号无权查看团队商机"
        detail="你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。"
        actions={<button type="button" className="btn small primary" data-testid="radar-forbidden-recheck" onClick={onRecheck ?? onRefresh}>重新检查</button>}
      /></div> : <div role="alert"><DecisionCard
        tone="error"
        testId="radar-error-card"
        title="读取失败"
        detail={error ?? ''}
        actions={<>
          <button type="button" className="btn small" onClick={onRefresh}>重试</button>
          <button type="button" className="btn small ghost" onClick={() => onDismissError?.()}>关闭</button>
        </>}
      /></div>}
    </div> : null}
    {showRemovedSlot ? <div className="radar-removed-slot" data-testid="radar-removed-slot" data-empty="false" style={{ height: RADAR_REMOVED_SLOT_HEIGHT }}>
      <DecisionCard
        tone="info"
        testId="removed-bar"
        title={removedBarTitle(pendingRemoved)}
        actions={<>
          <button type="button" className="btn small" data-testid="removed-view-open" onClick={() => setRemovedOpen(true)}>查看</button>
          <button type="button" className="btn small ghost" data-testid="removed-ack" onClick={() => onAcknowledgeRemoved?.()}>关闭</button>
        </>}
      />
    </div> : null}
    {searchMode ? <StatusSlot testId="search-mode-note" tone="info" text="搜索显示平台公告；本机手动记录请清除搜索后查看" /> : null}
    {!searchMode ? <section className="kpi-grid" aria-label="招标公告概览">
      <button className="kpi-card card" onClick={reset}><span className="kpi-label">{hasMore ? '已加载公告' : '全部公告'}</span><strong>{kpis.total}</strong><small>{hasMore ? '继续滚动加载更多' : '当前可见范围'}</small></button>
      <button className="kpi-card card" onClick={() => setFilters({ ...filters, q: '', category: 'all', region: 'all', band: 'strong', status: 'all', urgent: false, hasDetail: false, sort: 'recommended' })}><span className="kpi-label"><i className="dot green" />强匹配</span><strong>{kpis.strong}</strong><small>匹配度 ≥ 80</small></button>
      <button className="kpi-card card" onClick={() => setFilters({ ...filters, q: '', category: 'all', region: 'all', band: 'all', status: 'all', urgent: true, hasDetail: false, sort: 'recommended' })}><span className="kpi-label"><i className="dot amber" />7 天内截止</span><strong>{kpis.dueWithin7d}</strong><small>需要优先处理</small></button>
      <button className="kpi-card card" onClick={() => setFilters({ ...filters, q: '', category: 'all', region: 'all', band: 'all', status: 'following', urgent: false, hasDetail: false, sort: 'recommended' })}><span className="kpi-label"><i className="dot blue" />跟进中</span><strong>{kpis.following}</strong><small>本地与团队状态</small></button>
    </section> : <section className="kpi-grid" aria-label="搜索已加载数量" data-testid="search-kpi">
      <div className="kpi-card card"><span className="kpi-label">已加载 {items.length} 条</span><small>平台搜索结果</small></div>
    </section>}
    <section className="list-card card">
      <div className="list-toolbar">
        <div className="segmented" aria-label="范围">{([['all', '全部'], ['team', '团队'], ['private', '我的']] as Array<[Scope, string]>).map(([key, label]) => <button key={key} className={`seg ${filters.scope === key ? 'active' : ''}`} onClick={() => changeScope(key)}>{key === 'private' ? <Icon name="lock" size={11} /> : null}{label}</button>)}</div>
        <span className="scope-hint muted">{filters.scope === 'private' ? (searchMode ? '平台已认领公告' : '仅本机手动记录') : '团队同步公告'}</span>
        {legacy ? <span className="muted" data-testid="legacy-lifecycle-note">当前平台不支持归档筛选</span>
          : capabilityUnknown ? <span className="muted" data-testid="capability-unknown-note">正在确认平台能力…</span>
            : lifecycleEnabled ? <div className="segmented" aria-label="生命周期">
              {([['active', '活跃', ''], ['archived', '已归档', '归档商机仍可查看详情、原文、附件与时间线。'], ['all', '全部（含归档）', '全部（含归档）= 活跃 + 已归档；平台排除或已删除的商机不会出现在这里。']] as Array<[ArchiveSegment, string, string]>).map(([key, label, title]) => <button key={key} title={title || undefined} className={`seg ${lifecycle === key ? 'active' : ''}`} onClick={() => { setRemovedOpen(false); patch({ archiveState: key }); }}>{label}</button>)}
              </div>
              : <span className="muted" data-testid="lifecycle-disabled-note">当前平台不支持归档筛选</span>}
        <select className="sort-select" aria-label="招标公告排序" disabled={searchMode} title={searchMode ? '搜索态按平台顺序展示，暂不支持本地排序' : undefined} value={filters.sort} onChange={(event) => patch({ sort: event.target.value as Filters['sort'] })}><option value="recommended">推荐排序</option><option value="latest">最新发布</option><option value="deadline">截止最近</option><option value="score">分数最高</option><option value="budget">预算最高</option></select>
        <button
          ref={filterButtonRef}
          type="button"
          className={`btn small filter-toggle${activeFilters.length ? ' is-active' : ''}`}
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <Icon name="filter" size={13} />筛选{activeFilters.length ? ` ${activeFilters.length}` : ''}
        </button>
        <label className="search"><Icon name="search" size={14} /><input aria-label="搜索招标公告" value={filters.q} onChange={(event) => patch({ q: event.target.value })} placeholder="搜索招标公告标题" />{filters.q ? <button aria-label="清除搜索" onClick={() => patch({ q: '' })}><Icon name="close" size={12} /></button> : null}</label>
      </div>
      {lifecycle === 'archived' && !searchMode ? <p className="muted lifecycle-note" data-testid="lifecycle-note">归档公告仍可查看详情、原文、附件与时间线。</p> : null}
      {lifecycle === 'all' && !searchMode ? <p className="muted lifecycle-note" data-testid="lifecycle-note">包含活跃与已归档；不含平台排除或已删除。</p> : null}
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
          <div className="filter-drawer-backdrop" onClick={closeFilters} />
          <div ref={filterDrawerRef} className="filter-drawer" role="dialog" aria-modal="true" aria-label="筛选招标公告" data-testid="radar-filter-drawer">
            <div className="filter-drawer-head">
              <b>筛选</b>
              <button type="button" className="icon-btn" aria-label="关闭筛选" onClick={closeFilters}><Icon name="close" size={12} /></button>
            </div>
            <div className="filter-drawer-body">
            {!advancedSearchEnabled ? null : <>
              <label className="filter-field">采购人
                <input data-autofocus aria-label="采购人" value={filters.buyer ?? ''} onChange={(event) => patch({ buyer: event.target.value })} placeholder="采购人名称" />
              </label>
              <label className="filter-field">截止日期从
                <input type="date" aria-label="截止日期从" value={filters.deadlineFrom ?? ''} onChange={(event) => patch({ deadlineFrom: event.target.value })} />
              </label>
              <label className="filter-field">截止日期到
                <input type="date" aria-label="截止日期到" value={filters.deadlineTo ?? ''} onChange={(event) => patch({ deadlineTo: event.target.value })} />
              </label>
            </>}
            <label className="filter-field">品类
              <select data-autofocus={advancedSearchEnabled ? undefined : true} aria-label="品类筛选" value={filters.category} onChange={(event) => patch({ category: event.target.value })}><option value="all">全部品类</option>{categories.map((value) => <option key={value}>{value}</option>)}</select>
            </label>
            <label className="filter-field">地区
              <select aria-label="地区筛选" value={filters.region} onChange={(event) => patch({ region: event.target.value })}><option value="all">全部地区</option>{regions.map((value) => <option key={value}>{value}</option>)}</select>
            </label>
            <label className="filter-field">匹配度
              <select aria-label="匹配度筛选" disabled={searchMode} value={filters.band} onChange={(event) => patch({ band: event.target.value })}><option value="all">全部匹配度</option>{SCORE_BANDS.map((key) => <option key={key} value={key}>{bandLabel(key)}</option>)}</select>
            </label>
            <label className="filter-field">状态
              <select aria-label="状态筛选" value={statusAppliesTo(filters.scope, filters.status) ? filters.status : 'all'} onChange={(event) => patch({ status: event.target.value })}><option value="all">全部状态</option>{statusOptions.map((key) => <option key={key} value={key}>{statusNames[key]}</option>)}</select>
            </label>
            <label className="check-label"><input type="checkbox" disabled={searchMode} checked={filters.urgent} onChange={(event) => patch({ urgent: event.target.checked })} />仅紧急</label>
            {searchMode ? <p className="muted" data-testid="search-band-disabled-note">匹配度/仅紧急请在清除搜索后使用</p> : null}
            <label className="check-label"><input type="checkbox" checked={filters.hasDetail} onChange={(event) => patch({ hasDetail: event.target.checked })} />已有详评</label>
            </div>
            <div className="filter-drawer-actions">
              <button type="button" className="btn small" onClick={reset}>重置</button>
              <button type="button" className="btn primary small" onClick={closeFilters}>完成</button>
            </div>
          </div>
        </>
      ) : null}
      {removedOpen ? <section className="removed-view" data-testid="removed-view">
        <div className="section-head"><h3>已移除的公告</h3><button type="button" className="btn small" onClick={() => setRemovedOpen(false)}>返回列表</button></div>
        <p className="muted">已移除公告不再出现在默认列表；已导入的标书项目不受影响，可在标书写作打开。</p>
        {(removed ?? []).length ? <div className="removed-rows">{(removed ?? []).map((row) => <div className="removed-row-item" key={row.id} data-testid={`removed-row-${row.id}`}>
          <b>{removedTitle(row)}</b>
          <span className="badge outline">{removedReasonLabel(row.reason)}</span>
          <span className="muted">{row.removedAt ? formatWhen(new Date(row.removedAt).toISOString()) : '时间未知'}</span>
        </div>)}</div> : <div className="empty-state"><h3>没有已移除的公告</h3></div>}
      </section> : loading ? <div className="empty-state" role="status"><span className="spinner" />{searchMode ? '正在搜索…' : '正在加载公告…'}</div> : forbidden && items.length === 0 ? null : archivedEmpty ? <div className="empty-state" data-testid="archived-empty">
        <span className="empty-icon"><Icon name="radar" size={24} /></span>
        <h3>还没有归档公告</h3>
        <p className="empty-hint">公告截止 7 天后会自动归到这里，仍可查看详情和附件。</p>
        <div className="empty-actions"><button className="btn primary" onClick={() => patch({ archiveState: 'active' })}>查看活跃公告</button></div>
      </div> : searchMode && items.length === 0 ? <div className="empty-state" data-testid="search-empty">
        <span className="empty-icon"><Icon name="radar" size={24} /></span>
        <h3>{searchQ ? `没有匹配“${searchQ}”的招标公告` : '没有匹配的招标公告'}</h3>
        <p className="empty-hint">可清除搜索或调整采购人/截止日期。</p>
        <button className="btn" onClick={clearSearch}>清除搜索</button>
      </div> : items.length === 0 ? (kpis.total === 0 ? <div className="empty-state">
        <span className="empty-icon"><Icon name="radar" size={24} /></span>
        <h3>{filters.scope === 'private' ? '还没有本机手动记录' : '还没有招标公告'}</h3>
        <p className="empty-hint">{filters.scope === 'private' ? '手动录入的公告只保存在本机，需要时可再共享给团队。' : '团队公告会随同步自动出现在这里；也可以先手动录入一条本机记录。'}</p>
        <div className="empty-actions"><button className="btn primary" onClick={onManual}><Icon name="plus" />手动添加商机</button><button className="btn" onClick={onRefresh} disabled={loading}><Icon name="refresh" />刷新</button></div>
      </div> : <div className="empty-state">
        <span className="empty-icon"><Icon name="radar" size={24} /></span>
        <h3>暂无符合条件的招标公告</h3>
        <p className="empty-hint">当前筛选没有匹配结果，可清除筛选查看全部 {kpis.total} 条公告。</p>
        <button className="btn" onClick={reset}>清除筛选</button>
      </div>) : <div className="table-scroll" ref={scrollRef} onScroll={(event) => {
        const el = event.currentTarget;
        setScrollTop(el.scrollTop);
        if (hasMore && onLoadMore && !loadingMore && el.scrollHeight - el.scrollTop - el.clientHeight < 240) onLoadMore();
      }}><table className="tender-table announcement-table"><colgroup><col className="col-score" /><col className="col-title" /><col className="col-category" /><col className="col-budget" /><col className="col-deadline" /><col className="col-follow" /><col className="col-actions" /></colgroup><thead><tr><th>匹配度</th><th>公告</th><th>品类</th><th className="budget-col">预算</th><th>截止</th><th>跟进</th><th aria-label="操作" /></tr></thead><tbody><TenderRows items={items} onOpen={onOpen} scrollTop={scrollTop} height={tableHeight} rowHeight={rowHeight} measure={measureRow} selectedId={selectedId} imported={imported} onOpenImported={onOpenImported} removedRowIds={removedRowIds} lifecycleEnabled={lifecycleEnabled} crmEnabled={crmEnabled} onOpenOpportunity={onOpenOpportunity} /></tbody></table></div>}
      {!removedOpen && !loading && items.length > 0 ? <div className="list-foot">
        <span className="muted">{searchMode ? `已加载 ${items.length} 条` : hasMore ? `已加载 ${items.length}${typeof serverTotal === 'number' ? ` / ${serverTotal}` : ''} 条 · 继续滚动加载` : `共 ${items.length} 条`}</span>
        {hasMore && onLoadMore ? <button className="btn small" disabled={loadingMore} onClick={onLoadMore}>{loadingMore ? '加载中…' : '加载更多'}</button> : null}
      </div> : null}
    </section>
  </div>;
}

const DEFAULT_FILTERS_RESET: Filters = {
  q: '', category: 'all', region: 'all', band: 'all', status: 'all', urgent: false, hasDetail: false,
  scope: 'all', sort: 'recommended', buyer: '', deadlineFrom: '', deadlineTo: '', archiveState: 'active',
};
