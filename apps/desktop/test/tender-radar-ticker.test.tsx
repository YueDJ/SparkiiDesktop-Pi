/**
 * 产业动态 ticker（股票行情式横向跑马灯）的组件测试。
 *
 * 这里只钉住「视觉层」的契约：滚动属性、暂停、占位、复制跑段的可访问性、点击
 * 归属。真正的匀速/接缝在浏览器里用真机探针取证（docs/memory-evidence 下的
 * radar-ticker 证据目录），jsdom 没有布局与动画时钟，量不出像素。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ticker } from '../agents/tender-radar/surface/components/radar-ticker.js';
import type { NewsItem } from '@sparkii/connectors';

const news: NewsItem[] = [
  { id: 'n1', category: '政策', title: '某省发布净水设备集中采购新规，明确校园直饮水优先', summary: '', url: 'https://example.invalid/1', publishedAt: '2026-12-01T00:00:00Z', source: '演示来源' },
  { id: 'n2', category: '行业', title: '商用净水滤芯价格连续三周回落', summary: '', url: 'https://example.invalid/2', publishedAt: '2026-12-02T00:00:00Z', source: '演示来源' },
  { id: 'n3', category: '招标', title: '某集团办公饮水维保服务公开招标', summary: '', url: 'https://example.invalid/3', publishedAt: '2026-12-03T00:00:00Z', source: '演示来源' },
];

const originalMatchMedia = window.matchMedia;
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');

/** 系统「减弱动态」开关；没有 matchMedia 的老环境由组件自己按 false 兜底。 */
function setReducedMotion(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? matches : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

/** jsdom 没有布局：给跑段一个宽度，才走得到「开始跑」那条分支。 */
function stubRunWidth(width: number) {
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() { return (this as HTMLElement).classList.contains('ticker-run') ? width : 0; },
  });
}

beforeEach(() => {
  setReducedMotion(false);
  stubRunWidth(1200);
});

afterEach(() => {
  cleanup();
  if (originalMatchMedia) window.matchMedia = originalMatchMedia;
  else delete (window as { matchMedia?: unknown }).matchMedia;
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
  else delete (HTMLElement.prototype as { offsetWidth?: unknown }).offsetWidth;
  if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
  else delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
});

describe('Ticker · 行情式滚动', () => {
  it('按一份跑段宽度起跑，速度写进 duration', () => {
    render(<Ticker news={news} onOpen={vi.fn()} />);
    const track = document.querySelector<HTMLElement>('.ticker-track')!;
    expect(track.getAttribute('data-animating')).toBe('true');
    expect(track.style.getPropertyValue('--ticker-distance')).toBe('1200px');
    // 50 px/s ⇒ 1200px 跑 24s。
    expect(track.style.getPropertyValue('--ticker-duration')).toBe('24.000s');
  });

  it('reduced-motion 下不跑：没有动画属性、没有复制跑段，改出左右翻页', () => {
    setReducedMotion(true);
    render(<Ticker news={news} onOpen={vi.fn()} />);
    const ticker = screen.getByTestId('radar-ticker');
    const track = document.querySelector<HTMLElement>('.ticker-track')!;
    expect(ticker.getAttribute('data-reduced')).toBe('true');
    expect(track.getAttribute('data-animating')).toBeNull();
    expect(track.style.getPropertyValue('--ticker-duration')).toBe('');
    // 单份内容，不复制，所以不存在第二份 aria-hidden 跑段。
    expect(document.querySelectorAll('.ticker-run')).toHaveLength(1);
    expect(document.querySelectorAll('.ticker-item')).toHaveLength(news.length);
    expect(screen.getByRole('button', { name: '上一条动态' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '下一条动态' })).toBeTruthy();
  });

  it('hover / 键盘 focus / 触摸按下都暂停，移开后恢复', () => {
    render(<Ticker news={news} onOpen={vi.fn()} />);
    const ticker = screen.getByTestId('radar-ticker');
    expect(ticker.getAttribute('data-paused')).toBe('false');

    fireEvent.mouseEnter(ticker);
    expect(ticker.getAttribute('data-paused')).toBe('true');
    fireEvent.mouseLeave(ticker);
    expect(ticker.getAttribute('data-paused')).toBe('false');

    fireEvent.focus(screen.getAllByRole('button')[0]!);
    expect(ticker.getAttribute('data-paused')).toBe('true');
    fireEvent.blur(screen.getAllByRole('button')[0]!);
    expect(ticker.getAttribute('data-paused')).toBe('false');

    fireEvent.touchStart(ticker);
    expect(ticker.getAttribute('data-paused')).toBe('true');
    fireEvent.touchEnd(ticker);
    expect(ticker.getAttribute('data-paused')).toBe('false');
  });

  it('空数据保留同样的高度与占位文案', () => {
    render(<Ticker news={[]} onOpen={vi.fn()} />);
    const ticker = screen.getByTestId('radar-ticker');
    expect(ticker.getAttribute('data-empty')).toBe('true');
    expect(ticker.textContent).toContain('产业动态');
    expect(ticker.textContent).toContain('暂无动态');
    // 没有跑段 ⇒ 不会出现动画，也不会塌成 0 高（高度在 CSS 上恒定 44px）。
    expect(document.querySelector('.ticker-track')).toBeNull();
  });

  it('复制跑段 aria-hidden 且不可聚焦，可聚焦元素只有一份', () => {
    render(<Ticker news={news} onOpen={vi.fn()} />);
    const runs = Array.from(document.querySelectorAll<HTMLElement>('.ticker-run'));
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(runs[0]!.hasAttribute('aria-hidden')).toBe(false);
    for (const clone of runs.slice(1)) {
      expect(clone.getAttribute('aria-hidden')).toBe('true');
      const cloneItems = Array.from(clone.querySelectorAll<HTMLElement>('.ticker-item'));
      expect(cloneItems).toHaveLength(news.length);
      for (const item of cloneItems) {
        expect(item.getAttribute('aria-hidden')).toBe('true');
        expect(item.getAttribute('tabindex')).toBe('-1');
        expect(item.tagName).toBe('SPAN');
      }
    }
    // 可点击 + 可 Tab 的元素只有第一份。
    const buttons = screen.getAllByRole('button').filter((element) => element.classList.contains('ticker-item'));
    expect(buttons).toHaveLength(news.length);
  });

  it('视口比内容宽时多复制几份跑段，条不会有大段空白', () => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() { return (this as HTMLElement).classList.contains('ticker-viewport') ? 3000 : 0; },
    });
    render(<Ticker news={news} onOpen={vi.fn()} />);
    // 3000 视口 + 1200 跑段 ⇒ 至少 4 份（首份可交互，其余 aria-hidden）。
    expect(document.querySelectorAll('.ticker-run').length).toBeGreaterThanOrEqual(4);
    expect(document.querySelectorAll('.ticker-run:not([aria-hidden])')).toHaveLength(1);
  });

  it('同步健康只剩标签里的状态点：aria-label + title 兜住可观测性，badge 跟着标签走', () => {
    render(<Ticker news={news} onOpen={vi.fn()} status={{ text: '离线', tone: 'warn' }} badge={<span data-testid="probe-badge">演示数据</span>} />);
    const dot = document.querySelector('.ticker-status')!;
    expect(dot.getAttribute('data-tone')).toBe('warn');
    expect(dot.getAttribute('aria-label')).toBe('离线');
    expect(dot.getAttribute('title')).toBe('离线');
    expect(dot.getAttribute('role')).toBe('status');
    expect(screen.getByTestId('probe-badge').closest('.ticker-label')).toBeTruthy();
    // 状态点不占行：ticker 里没有第二条横向状态条。
    expect(document.querySelector('.sync-status')).toBeNull();
  });
  it('点击仍落在原来的按钮上，参数是那一条资讯', () => {
    const onOpen = vi.fn();
    render(<Ticker news={news} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: /商用净水滤芯价格/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0]![0]).toMatchObject({ id: 'n2' });
  });

  it('同批数据重渲染不重建动画（不回到起点）', () => {
    const onOpen = vi.fn();
    const { rerender } = render(<Ticker news={news} onOpen={onOpen} />);
    const track = document.querySelector<HTMLElement>('.ticker-track')!;
    const delayBefore = track.style.getPropertyValue('--ticker-delay');
    rerender(<Ticker news={news.map((item) => ({ ...item }))} onOpen={onOpen} />);
    expect(document.querySelector<HTMLElement>('.ticker-track')!.style.getPropertyValue('--ticker-delay')).toBe(delayBefore);
  });
});
