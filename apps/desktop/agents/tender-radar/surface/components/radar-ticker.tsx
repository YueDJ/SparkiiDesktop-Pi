import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { NewsItem } from '@sparkii/connectors';
import { Icon } from './icons.js';

/**
 * 产业动态 · 股票行情式横向跑马灯。
 *
 * 数据源、条数与点击行为与旧版一致（前 12 条，点开还是 onOpen）。变的是呈现：
 * 旧版是一条 `overflow-x:auto` 的静态横条，要用户自己横向拖；现在内容从右往左
 * 匀速流过，循环接缝由「两份等宽跑段 + 每段尾部留同一段间距」保证。
 *
 * 驱动只用 CSS animation（合成层跑，不每帧 setState）：`--ticker-distance`
 * 是单份跑段的实测宽度，`--ticker-duration = distance / 50px·s⁻¹`，所以长文本
 * 自动变慢；数据刷新时读回当前 transform 的位移，换算成负 `animation-delay`
 * 重新起跑，视觉上不回到起点。悬停 / 键盘 focus / 触摸按下 / 标签页隐藏都只是
 * 切换 `animation-play-state`，不动 React 树。
 */

/** 40–60 px/s 是任务口径；取中值，读得清又看得出在动。 */
const TICKER_SPEED_PX_PER_SECOND = 50;
/** 与旧版一致：只滚动前 12 条，避免 DOM 无限长。 */
const TICKER_MAX_ITEMS = 12;
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try { return window.matchMedia(REDUCED_MOTION_QUERY).matches; } catch { return false; }
}

/** 运行时跟随系统设置；没有 matchMedia（jsdom 默认）时按「不减弱」处理。 */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    let query: MediaQueryList;
    try { query = window.matchMedia(REDUCED_MOTION_QUERY); } catch { return; }
    const onChange = () => setReduced(query.matches);
    onChange();
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    }
    // 老 WebKit 只有 addListener。
    query.addListener?.(onChange);
    return () => query.removeListener?.(onChange);
  }, []);
  return reduced;
}

/** 从计算样式里读回当前位移（px，负数），拿不到就返回 0。 */
function currentShift(track: HTMLElement): number {
  const transform = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
    ? window.getComputedStyle(track).transform
    : '';
  const match = /matrix(?:3d)?\(([^)]+)\)/.exec(transform);
  if (!match) return 0;
  const parts = match[1]!.split(',').map((value) => Number(value.trim()));
  const shifted = transform.startsWith('matrix3d') ? parts[12] : parts[4];
  return Number.isFinite(shifted) ? shifted! : 0;
}

/** 同步健康：正常时只是个弱色小点，只有 同步中 / 离线 才变琥珀。 */
export type TickerStatus = { text: string; tone: 'ok' | 'warn' | 'busy' };

export function Ticker({ news, onOpen, status, badge, busy, offline, offlineEmpty, loaded, capabilityUnknown, unreadCount: unread, labelAction, onOpenAll, error, onRetry }: {
  news: NewsItem[];
  onOpen(item: NewsItem): void;
  status?: TickerStatus;
  badge?: ReactNode;
  busy?: boolean;
  offline?: boolean;
  offlineEmpty?: boolean;
  loaded?: boolean;
  capabilityUnknown?: boolean;
  unreadCount?: number;
  labelAction?: () => void;
  onOpenAll?: () => void;
  error?: { text: string; onRetry?: () => void; onClose: () => void };
  onRetry?: () => void;
}) {
  const items = useMemo(() => news.slice(0, TICKER_MAX_ITEMS), [news]);
  const reduced = usePrefersReducedMotion();
  const [paused, setPaused] = useState(false);
  const [pageHidden, setPageHidden] = useState(() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  // 跑段份数：视口比内容宽时多复制几份把条填满（行情带的常态），至少两份才能接缝。
  const [copies, setCopies] = useState(2);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const runRef = useRef<HTMLDivElement | null>(null);
  // 只在跑段身份真的变了时才重建动画：同一批 id 的重新渲染（父级 state 抖动）
  // 不应该把已经跑了一段的内容拽回起点。
  const signature = items.map((item) => item.id).join('|');

  const measure = useCallback(() => {
    const track = trackRef.current;
    const run = runRef.current;
    if (!track || !run) return;
    const distance = run.offsetWidth;
    if (!distance) {
      // jsdom / 尚未布局：保持静态，避免 duration=0 的闪烁。
      track.removeAttribute('data-animating');
      return;
    }
    // 接缝不跳帧的前提是位移正好等于一份跑段（含尾部间距）的宽度。
    const shift = currentShift(track);
    const offset = ((-shift % distance) + distance) % distance;
    const viewport = viewportRef.current;
    const needed = viewport ? Math.min(24, Math.max(2, Math.ceil((viewport.clientWidth + distance) / distance))) : 2;
    setCopies((current) => (current === needed ? current : needed));
    track.style.setProperty('--ticker-distance', `${distance}px`);
    track.style.setProperty('--ticker-duration', `${(distance / TICKER_SPEED_PX_PER_SECOND).toFixed(3)}s`);
    // 负 delay 让新动画从当前位移处接着跑，而不是回到 0。
    track.style.setProperty('--ticker-delay', `${(-offset / TICKER_SPEED_PX_PER_SECOND).toFixed(3)}s`);
    track.setAttribute('data-animating', 'true');
  }, []);

  useLayoutEffect(() => {
    if (reduced || !items.length) {
      const track = trackRef.current;
      if (track) {
        track.removeAttribute('data-animating');
        track.style.removeProperty('--ticker-distance');
        track.style.removeProperty('--ticker-duration');
        track.style.removeProperty('--ticker-delay');
      }
      return;
    }
    measure();
    // 字体晚到 / 容器宽度变化都要重测，否则接缝会错开半个词。
    const onResize = () => measure();
    if (typeof ResizeObserver !== 'undefined' && runRef.current) {
      const observer = new ResizeObserver(onResize);
      observer.observe(runRef.current);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [signature, reduced, items.length, copies, measure]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => setPageHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const page = useCallback((direction: -1 | 1) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const step = Math.max(viewport.clientWidth * 0.8, 120) * direction;
    if (typeof viewport.scrollBy === 'function') viewport.scrollBy({ left: step, behavior: 'auto' });
    else viewport.scrollLeft += step;
  }, []);

  const hold = () => setPaused(true);
  const release = () => setPaused(false);
  const isPaused = paused || pageHidden;

  const openAll = onOpenAll ?? labelAction;
  const labelContent = (
    <>
      {status ? <span className="ticker-status" data-tone={status.tone} role="status" aria-label={status.text} title={status.text} /> : null}
      产业动态
      {offline ? <span className="ticker-offline" data-testid="ticker-offline">离线</span> : null}
      {typeof unread === 'number' && unread > 0 ? <span className="ticker-unread" data-testid="ticker-unread">未读 {unread}</span> : null}
      {badge}
    </>
  );
  const label = openAll
    ? <button type="button" className="ticker-label ticker-label-action" aria-label="查看产业动态" onClick={openAll}>{labelContent}</button>
    : <span className="ticker-label">{labelContent}</span>;
  const errorBar = error ? (
    <div className="ticker-error" role="alert" data-testid="ticker-error">
      <span>{error.text}</span>
      {error.onRetry ? <button type="button" className="btn small" data-testid="ticker-error-retry" onClick={error.onRetry}>重试</button> : null}
      <button type="button" className="btn small ghost" data-testid="ticker-error-close" onClick={error.onClose}>关闭</button>
    </div>
  ) : null;

  if (!items.length) {
    const emptyCopy = busy
      ? '正在加载动态…'
      : offline || offlineEmpty
        ? '离线，动态需联网查看'
        : error
          ? ''
          : capabilityUnknown
            ? '正在确认平台能力…'
            : loaded === false ? '' : '暂无动态';
    return (
      <div className="ticker" data-testid="radar-ticker" data-paused="false" data-empty="true" data-busy={busy ? 'true' : undefined}>
        {label}
        <div className="ticker-viewport" ref={viewportRef}>
          <span className="ticker-empty">{emptyCopy}</span>
          {!error && (offline || offlineEmpty) && onRetry ? <button type="button" className="btn small" data-testid="ticker-offline-retry" onClick={onRetry}>重试</button> : null}
        </div>
        {openAll ? <button type="button" className="btn small ghost ticker-all" data-testid="ticker-view-all" onClick={openAll}>查看全部</button> : null}
        {errorBar}
      </div>
    );
  }

  const itemText = (item: NewsItem) => (
    <>
      <span className="ticker-cat">{item.category}</span>
      <span className="ticker-title">{item.title}</span>
    </>
  );

  return (
    <div
      className="ticker"
      data-testid="radar-ticker"
      data-paused={isPaused ? 'true' : 'false'}
      data-reduced={reduced ? 'true' : 'false'}
      // 悬停 / 键盘 focus 进条内 / 触摸按下都只暂停视觉层，不拦截点击。
      onMouseEnter={hold}
      onMouseLeave={release}
      onFocus={hold}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) release(); }}
      onTouchStart={hold}
      onTouchEnd={release}
      onTouchCancel={release}
    >
      {label}
      <div className="ticker-viewport" ref={viewportRef}>
        <div className="ticker-track" ref={trackRef}>
          <div className="ticker-run" ref={runRef}>
            {items.map((item) => (
              <button type="button" key={item.id} className="ticker-item" title={item.title} onClick={() => onOpen(item)}>
                {itemText(item)}
              </button>
            ))}
          </div>
          {/* 复制跑段只为把接缝补满：aria-hidden + 不可聚焦，读屏与 Tab 只有一份。
              位移始终等于一份跑段宽度，所以复制多少份都能无缝循环。 */}
          {reduced ? null : Array.from({ length: copies - 1 }, (_, index) => (
            <div className="ticker-run" key={`clone-${index}`} aria-hidden="true">
              {items.map((item) => (
                <span key={item.id} className="ticker-item" aria-hidden="true" tabIndex={-1}>
                  {itemText(item)}
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>
      {reduced ? (
        <div className="ticker-pager">
          <button type="button" className="icon-btn" aria-label="上一条动态" onClick={() => page(-1)}><Icon name="arrow" size={12} style={{ transform: 'rotate(180deg)' }} /></button>
          <button type="button" className="icon-btn" aria-label="下一条动态" onClick={() => page(1)}><Icon name="arrow" size={12} /></button>
        </div>
      ) : null}
      {openAll ? <button type="button" className="btn small ghost ticker-all" data-testid="ticker-view-all" onClick={openAll}>查看全部</button> : null}
      {errorBar}
    </div>
  );
}
