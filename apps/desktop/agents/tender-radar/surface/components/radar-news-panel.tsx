import { useEffect, useMemo, useRef } from 'react';
import type { NewsDetailItem, NewsItem } from '@sparkii/connectors';
import { DecisionCard, StatusSlot } from '../../../../shared/feedback/index.js';
import { newsDetailCopy, newsEmptyStateCopy, newsKindLabel, newsPublishedAt } from '../model.js';
import { Icon } from './icons.js';

export type NewsFilter = 'all' | 'policy' | 'news';
export interface NewsPanelError {
  kind: 'load' | 'validation' | 'rate' | 'auth' | 'readSave';
  message: string;
  code?: string;
}
export interface NewsDetailView {
  item: NewsDetailItem;
  loading: boolean;
  error: { code?: string; message: string } | null;
  detail?: NewsDetailItem;
}

function errorTitle(error: NewsPanelError): string {
  if (error.kind === 'validation') return `动态查询参数无效：${error.message}`;
  if (error.kind === 'rate') return '操作太频繁了，请稍后重试';
  if (error.kind === 'auth') return '平台登录已失效，请重新登录';
  if (error.kind === 'readSave') return '已读状态未保存到本机';
  return `动态暂不可用：${error.message}`;
}

function errorRetryable(error: NewsPanelError): boolean {
  return error.kind === 'load';
}

export function RadarNewsPanel({
  open, pagingEnabled, capabilityUnknown, legacyNotice, loadedOk, items, filter, onFilter, loading, loadingMore, hasMore, canLoadMore,
  error, offline, readReady, newsRead, onRefresh, onClose, onOpenDetail, onLoadMore,
  loadMoreError, onRetryLoadMore, onDismissLoadMoreError, onDismissError, onDismissReadSaveError,
}: {
  open: boolean;
  pagingEnabled: boolean;
  capabilityUnknown: boolean;
  legacyNotice: boolean;
  loadedOk: boolean;
  items: NewsDetailItem[];
  filter: NewsFilter;
  onFilter(filter: NewsFilter): void;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  canLoadMore: boolean;
  error: NewsPanelError | null;
  offline: boolean;
  readReady: boolean;
  newsRead: Record<string, string>;
  onRefresh(): void;
  onClose(): void;
  onOpenDetail(item: NewsItem): void;
  onLoadMore(): void;
  loadMoreError: string | null;
  onRetryLoadMore(): void;
  onDismissLoadMoreError(): void;
  onDismissError(): void;
  onDismissReadSaveError(): void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      // Detail modal owns Escape while open; do not close both layers.
      if (document.querySelector('[data-testid="news-detail"]')) return;
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    closeRef.current?.focus();
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);
  const unread = useMemo(() => items.filter((item) => !newsRead[item.id]).length, [items, newsRead]);
  if (!open) return null;
  const emptyCopy = newsEmptyStateCopy({ pagingEnabled, filter, offline, hasData: items.length > 0 });
  const showEmpty = loadedOk && !loading && items.length === 0 && !error && !offline && !capabilityUnknown;
  const showOfflineEmpty = !loading && items.length === 0 && offline;
  const showCapabilityUnknown = capabilityUnknown && !loading && items.length === 0 && !error && !offline;
  return (
    <div className="news-panel-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <aside className="news-panel" role="dialog" aria-modal="true" aria-label="产业动态" data-testid="news-panel">
        <header className="news-panel-head">
          <h2>产业动态</h2>
          {pagingEnabled ? (
            <div className="news-filter" role="group" aria-label="动态类型筛选">
              {(['all', 'policy', 'news'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`btn small ${filter === value ? 'primary' : 'ghost'}`}
                  aria-pressed={filter === value}
                  data-testid={`news-filter-${value}`}
                  onClick={() => onFilter(value)}
                >{value === 'all' ? '全部' : newsKindLabel(value)}</button>
              ))}
            </div>
          ) : null}
          <div className="news-panel-actions">
            <button type="button" className="btn small" data-testid="news-refresh" disabled={loading} onClick={onRefresh}>{loading ? '刷新中…' : '刷新'}</button>
            <button ref={closeRef} type="button" className="icon-btn" aria-label="关闭" data-testid="news-panel-close" onClick={onClose}><Icon name="close" /></button>
          </div>
        </header>
        <div className="news-panel-body">
          {!pagingEnabled && legacyNotice && !capabilityUnknown ? <p className="news-legacy-note" data-testid="news-legacy-note">当前平台只支持最近 7 天的动态列表</p> : null}
          {showCapabilityUnknown ? <StatusSlot text="正在确认平台能力…" testId="news-capability-unknown" /> : null}
          {error ? (
            <DecisionCard
              title={errorTitle(error)}
              tone="error"
              testId="news-error-card"
              actions={<>
                {errorRetryable(error) ? <button type="button" className="btn small" data-testid="news-error-retry" onClick={onRefresh}>重试</button> : null}
                <button type="button" className="btn small ghost" data-testid="news-error-close" onClick={() => { if (error.kind === 'readSave') onDismissReadSaveError(); else onCloseError(); }}>关闭</button>
              </>}
            />
          ) : null}
          {loading && items.length === 0 ? <StatusSlot text="正在加载动态…" testId="news-loading" /> : null}
          {showOfflineEmpty ? (
            <div className="news-empty" data-testid="news-empty-offline">
              <p>{emptyCopy}</p>
              <button type="button" className="btn small" data-testid="news-offline-retry" onClick={onRefresh}>重试</button>
            </div>
          ) : null}
          {offline && items.length > 0 && !error ? <StatusSlot text="离线 · 显示本次会话已加载的动态" testId="news-offline-session" /> : null}
          {showEmpty ? (
            <div className="news-empty" data-testid="news-empty">
              <p>{emptyCopy}</p>
              {pagingEnabled && filter !== 'all'
                ? <button type="button" className="btn small" data-testid="news-clear-filter" onClick={() => onFilter('all')}>查看全部</button>
                : <button type="button" className="btn small" data-testid="news-empty-refresh" onClick={onRefresh}>刷新</button>}
            </div>
          ) : null}
          {items.length > 0 ? (
            <div className="news-list" data-testid="news-list">
              {items.map((item) => {
                const isUnread = readReady && !newsRead[item.id];
                const published = newsPublishedAt(item.publishedAt);
                const meta = [item.source, item.issuer].filter((value): value is string => typeof value === 'string' && Boolean(value.trim()));
                return (
                  <button type="button" key={item.id} className="news-row" data-testid={`news-row-${item.id}`} onClick={() => onOpenDetail(item)}>
                    {isUnread ? <span className="news-unread-dot" data-testid={`news-unread-${item.id}`} aria-label="未读" /> : null}
                    <span className="news-row-title">
                      <span className="news-kind-badge">{item.kind ? newsKindLabel(item.kind) : item.category}</span>
                      {item.title}
                    </span>
                    <span className="news-row-meta">
                      {meta.length ? meta.join(' / ') : ''}
                      {meta.length && published ? ' · ' : ''}
                      {published ?? ''}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
          {loadMoreError ? (
            <DecisionCard
              title={`加载更多失败：${loadMoreError}`}
              tone="error"
              testId="news-load-more-error"
              actions={<>
                <button type="button" className="btn small" data-testid="news-load-more-retry" onClick={onRetryLoadMore}>重试</button>
                <button type="button" className="btn small ghost" data-testid="news-load-more-close" onClick={onDismissLoadMoreError}>关闭</button>
              </>}
            />
          ) : null}
          {pagingEnabled && hasMore && canLoadMore ? (
            <div className="news-panel-foot">
              <button type="button" className="btn small" data-testid="news-load-more" disabled={loadingMore || loading} onClick={onLoadMore}>{loadingMore ? '加载中…' : '加载更多'}</button>
              {items.length ? <span className="news-count" data-testid="news-loaded-count">已加载 {items.length} 条</span> : null}
            </div>
          ) : null}
          {pagingEnabled && items.length > 0 && (!hasMore || !canLoadMore) ? (
            <p className="news-all-loaded" data-testid="news-all-loaded">已显示全部（{items.length} 条）</p>
          ) : null}
          {pagingEnabled && readReady && items.length > 0 && unread > 0 ? <p className="ui-sr-only" data-testid="news-unread-count">未读 {unread}</p> : null}
        </div>
      </aside>
    </div>
  );

  function onCloseError(): void {
    if (error?.kind === 'readSave') onDismissReadSaveError();
    else onDismissError();
  }
}

export function NewsDetailModal({
  view, readReady, isRead, readBusy, readSaveError, onClose, onRetry, onOpenOriginal, onUnmark, onDismissReadSave,
}: {
  view: NewsDetailView;
  readReady: boolean;
  isRead: boolean;
  readBusy?: boolean;
  readSaveError: string | null;
  onClose(): void;
  onRetry(): void;
  onOpenOriginal(item: NewsItem): void;
  onUnmark(id: string): void;
  onDismissReadSave(): void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const item = view.detail ? { ...view.item, ...view.detail } : view.item;
  const itemId = view.item.id;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    closeRef.current?.focus();
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [itemId]);
  const copy = newsDetailCopy(item);
  const hasUrl = typeof item.url === 'string' && Boolean(item.url.trim());
  const detailError = view.error;
  return (
    <div className="news-detail-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="modal news-detail" role="dialog" aria-modal="true" aria-label={item.title} data-testid="news-detail">
        <header className="modal-head">
          <h3>{item.title}</h3>
          <button ref={closeRef} type="button" className="icon-btn" aria-label="关闭" data-testid="news-detail-x" onClick={onClose}><Icon name="close" /></button>
        </header>
        <div className="modal-body news-detail-body">
          <p className="news-detail-badges">
            <span className="news-kind-badge">{copy.kindLine ?? item.category}</span>
          </p>
          <p data-testid="news-detail-summary">{copy.summary}</p>
          {copy.sourceLine ? <p className="news-detail-line" data-testid="news-detail-source">{copy.sourceLine}</p> : null}
          {copy.timeLine ? <p className="news-detail-line" data-testid="news-detail-time">{copy.timeLine}</p> : null}
          {copy.effectiveLine ? <p className="news-detail-line" data-testid="news-detail-effective">{copy.effectiveLine}</p> : null}
          {view.loading ? <StatusSlot text="正在读取动态详情…" testId="news-detail-loading" /> : null}
          {detailError ? (
            detailError.code === 'NOT_FOUND' ? (
              <DecisionCard
                title="这条动态已下线或不再可见"
                tone="error"
                testId="news-detail-not-found"
                actions={<button type="button" className="btn small ghost" data-testid="news-detail-error-close" onClick={onClose}>关闭</button>}
              />
            ) : detailError.code === 'AUTHENTICATION_REQUIRED' ? (
              <DecisionCard
                title="平台登录已失效，请重新登录"
                tone="error"
                testId="news-detail-auth"
                actions={<button type="button" className="btn small ghost" data-testid="news-detail-error-close" onClick={onClose}>关闭</button>}
              />
            ) : (
              <DecisionCard
                title={`详情读取失败：${detailError.message}`}
                tone="error"
                testId="news-detail-error"
                actions={<>
                  {detailError.code !== 'VALIDATION_ERROR' ? <button type="button" className="btn small" data-testid="news-detail-retry" onClick={onRetry}>重试</button> : null}
                  <button type="button" className="btn small ghost" data-testid="news-detail-error-close" onClick={onClose}>关闭</button>
                </>}
              />
            )
          ) : null}
          {readSaveError ? (
            <DecisionCard
              title="已读状态未保存到本机"
              tone="error"
              testId="news-read-save-error"
              actions={<button type="button" className="btn small ghost" data-testid="news-read-save-error-close" onClick={onDismissReadSave}>关闭</button>}
            />
          ) : null}
          <div className="news-detail-actions">
            <button
              type="button"
              className="btn small primary"
              data-testid="news-open-original"
              disabled={!hasUrl}
              title={hasUrl ? '打开原文' : '平台未提供原文链接'}
              onClick={() => onOpenOriginal(item)}
            >打开原文</button>
            {readReady && isRead ? <button type="button" className="btn small" data-testid="news-mark-unread" disabled={readBusy === true} onClick={() => onUnmark(item.id)}>标为未读</button> : null}
            <button type="button" className="btn small ghost" data-testid="news-detail-close" onClick={onClose}>关闭</button>
          </div>
        </div>
      </section>
    </div>
  );
}
