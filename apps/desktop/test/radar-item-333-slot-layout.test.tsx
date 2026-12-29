import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from '@playwright/test';
import { cssVariables, sparkiiLight } from '@sparkii/theme';
import { RadarList, RADAR_ALERT_SLOT_HEIGHT, RADAR_REMOVED_SLOT_HEIGHT, type RemovedRow } from '../agents/tender-radar/surface/components/radar-list.js';
import { DEFAULT_FILTERS, type Opportunity } from '../agents/tender-radar/surface/model.js';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, '..');
const radarCss = readFileSync(join(desktopRoot, 'agents/tender-radar/surface/radar.css'), 'utf8');
const feedbackCss = readFileSync(join(desktopRoot, 'shared/feedback/feedback.css'), 'utf8');

const activeItem = {
  id: 'A1', title: '活跃商机', kind: 'announcement', buyer: '采购单位', region: '深圳', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-01T00:00:00+08:00',
  version: 2, contentVersion: 2, attachmentsVersion: 1, revision: 100, sources: [], summary: '',
  facts: {}, hasDetail: false, privacy: 'team', attachments: [], versions: [], archiveState: 'active',
} as unknown as Opportunity;

const pendingRemoved: RemovedRow[] = [{ id: 'gone-1', reason: 'deleted', lastTitle: '已删商机', removedAt: 1700000000000, acknowledged: false }];
const acknowledgedRemoved: RemovedRow[] = [{ ...pendingRemoved[0]!, acknowledged: true }];

function baseProps() {
  return {
    items: [activeItem],
    filters: DEFAULT_FILTERS,
    setFilters: vi.fn(),
    loading: false,
    error: null as string | null,
    offline: false,
    onRefresh: vi.fn(),
    onOpen: vi.fn(),
    onManual: vi.fn(),
  };
}

function fixtureHtml(props: ReturnType<typeof baseProps> & Record<string, unknown>): string {
  const markup = renderToStaticMarkup(
    <main className="tender-radar">
      <div className="radar-workspace">
        <div className="radar-content"><RadarList {...(props as never)} /></div>
      </div>
    </main>,
  );
  const tokensCss = cssVariables(sparkiiLight);
  return `<!doctype html><html><head><meta charset="utf-8"><style>${tokensCss}</style><style>${feedbackCss}</style><style>${radarCss}</style><style>html,body{margin:0;height:100%}</style></head><body>${markup}</body></html>`;
}

function geometry(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        top: rect.top, bottom: rect.bottom, height: rect.height,
        display: style.display, overflow: style.overflow,
        scrollHeight: (el as HTMLElement).scrollHeight, clientHeight: (el as HTMLElement).clientHeight,
      };
    };
    return {
      heading: box('.radar-heading'),
      kpi: box('.kpi-grid'),
      alert: box('[data-testid="radar-alert-slot"]'),
      removed: box('[data-testid="radar-removed-slot"]'),
      offline: box('[data-testid="radar-offline-slot"]'),
      searchNote: box('[data-testid="search-mode-note"]'),
      errorCard: box('[data-testid="radar-error-card"]'),
      removedBar: box('[data-testid="removed-bar"]'),
    };
  });
}

describe('item 333 — radar list four slots render only when their state is active', () => {
  afterEach(() => { cleanup(); });

  it('normal healthy state omits all four slots so the heading is immediately followed by the KPI grid', () => {
    const { container } = render(<RadarList {...baseProps()} />);
    expect(screen.queryByTestId('radar-offline-slot')).toBeNull();
    expect(screen.queryByTestId('radar-alert-slot')).toBeNull();
    expect(screen.queryByTestId('radar-removed-slot')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    expect(container.querySelector('.radar-heading')?.nextElementSibling).toBe(container.querySelector('.kpi-grid'));
  });

  it('loading with an empty list keeps the normal 16px-only flow (no slots) and shows the loading state', () => {
    const { container } = render(<RadarList {...baseProps()} items={[]} loading />);
    expect(screen.getByText('正在加载公告…')).toBeTruthy();
    expect(screen.queryByTestId('radar-offline-slot')).toBeNull();
    expect(screen.queryByTestId('radar-alert-slot')).toBeNull();
    expect(screen.queryByTestId('radar-removed-slot')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    expect(container.querySelector('.radar-heading')?.nextElementSibling).toBe(container.querySelector('.kpi-grid'));
  });

  it('empty list keeps the normal flow and renders the empty state (no slot shells)', () => {
    const { container } = render(<RadarList {...baseProps()} items={[]} />);
    expect(screen.getByText('还没有招标公告')).toBeTruthy();
    expect(screen.queryByTestId('radar-alert-slot')).toBeNull();
    expect(screen.queryByTestId('radar-removed-slot')).toBeNull();
    expect(screen.queryByTestId('radar-offline-slot')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    expect(container.querySelector('.radar-heading')?.nextElementSibling).toBe(container.querySelector('.kpi-grid'));
  });

  it('search mode renders only the search-mode note and the search KPI card', () => {
    const { container } = render(<RadarList
      {...baseProps()}
      items={[]}
      searchMode
      filters={{ ...DEFAULT_FILTERS, q: '测试' }}
    />);
    expect(screen.getByTestId('search-mode-note').textContent).toContain('搜索显示平台公告；本机手动记录请清除搜索后查看');
    expect(screen.getByTestId('search-kpi')).toBeTruthy();
    expect(screen.queryByTestId('radar-offline-slot')).toBeNull();
    expect(screen.queryByTestId('radar-alert-slot')).toBeNull();
    expect(screen.queryByTestId('radar-removed-slot')).toBeNull();
    expect(container.querySelector('.radar-heading')?.nextElementSibling).toBe(screen.getByTestId('search-mode-note'));
  });

  it('unacknowledged removed rows render the fixed 60px removed slot; acknowledging removes the slot', () => {
    const { rerender } = render(<RadarList {...baseProps()} removed={pendingRemoved} />);
    const removedSlot = screen.getByTestId('radar-removed-slot');
    expect(removedSlot.style.height).toBe(`${RADAR_REMOVED_SLOT_HEIGHT}px`);
    expect(getComputedStyle(removedSlot).height).toBe(`${RADAR_REMOVED_SLOT_HEIGHT}px`);
    expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条公告已删除或不可见');
    expect(screen.queryByTestId('radar-alert-slot')).toBeNull();
    expect(screen.queryByTestId('radar-offline-slot')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    rerender(<RadarList {...baseProps()} removed={acknowledgedRemoved} />);
    expect(screen.queryByTestId('radar-removed-slot')).toBeNull();
    expect(screen.queryByTestId('removed-bar')).toBeNull();
  });

  it('error and forbidden cards render the fixed 76px alert slot (forbidden wins over error)', () => {
    const { rerender } = render(<RadarList {...baseProps()} error="同步失败：平台服务出错" />);
    const alertSlot = screen.getByTestId('radar-alert-slot');
    expect(alertSlot.style.height).toBe(`${RADAR_ALERT_SLOT_HEIGHT}px`);
    expect(getComputedStyle(alertSlot).height).toBe(`${RADAR_ALERT_SLOT_HEIGHT}px`);
    expect(screen.getByTestId('radar-error-card').textContent).toContain('同步失败：平台服务出错');
    expect(screen.queryByTestId('radar-removed-slot')).toBeNull();
    rerender(<RadarList {...baseProps()} error="同步失败：平台服务出错" forbidden />);
    expect(screen.getByTestId('radar-forbidden-card')).toBeTruthy();
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
    expect(document.querySelectorAll('.radar-alert-slot')).toHaveLength(1);
    expect(screen.getByTestId('radar-alert-slot').style.height).toBe(`${RADAR_ALERT_SLOT_HEIGHT}px`);
    rerender(<RadarList {...baseProps()} />);
    expect(screen.queryByTestId('radar-alert-slot')).toBeNull();
  });

  it('offline renders only the offline status slot and clears it when back online', () => {
    const { rerender } = render(<RadarList {...baseProps()} offline />);
    const offlineSlot = screen.getByTestId('radar-offline-slot');
    expect(offlineSlot.textContent).toContain('当前离线，显示最近可用的团队数据');
    expect(offlineSlot.className).toContain('bw-status-slot');
    expect(screen.queryByTestId('radar-alert-slot')).toBeNull();
    expect(screen.queryByTestId('radar-removed-slot')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    rerender(<RadarList {...baseProps()} offline={false} />);
    expect(screen.queryByTestId('radar-offline-slot')).toBeNull();
  });

  it('all four active states coexist in order with their fixed heights and no cross-talk', () => {
    const { container } = render(<RadarList
      {...baseProps()}
      offline
      error="同步失败：平台服务出错"
      removed={pendingRemoved}
      searchMode
      filters={{ ...DEFAULT_FILTERS, q: '测试' }}
    />);
    const heading = container.querySelector('.radar-heading');
    const offlineSlot = screen.getByTestId('radar-offline-slot');
    const alertSlot = screen.getByTestId('radar-alert-slot');
    const removedSlot = screen.getByTestId('radar-removed-slot');
    const searchNote = screen.getByTestId('search-mode-note');
    const searchKpi = screen.getByTestId('search-kpi');
    expect(heading?.nextElementSibling).toBe(offlineSlot);
    expect(offlineSlot.nextElementSibling).toBe(alertSlot);
    expect(alertSlot.nextElementSibling).toBe(removedSlot);
    expect(removedSlot.nextElementSibling).toBe(searchNote);
    expect(searchNote.nextElementSibling).toBe(searchKpi);
    expect(alertSlot.style.height).toBe(`${RADAR_ALERT_SLOT_HEIGHT}px`);
    expect(removedSlot.style.height).toBe(`${RADAR_REMOVED_SLOT_HEIGHT}px`);
    expect(screen.getByTestId('radar-error-card')).toBeTruthy();
    expect(screen.getByTestId('removed-bar')).toBeTruthy();
  });
});

describe('item 333 — real Chromium geometry: normal gap 16px, alert/removed fixed heights, KPI stays put', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  }, 60_000);

  async function withPage(width: number, props: ReturnType<typeof baseProps> & Record<string, unknown>, fn: (page: import('@playwright/test').Page) => Promise<void>) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    try {
      await page.setContent(fixtureHtml(props), { waitUntil: 'load' });
      await fn(page);
    } finally {
      await context.close();
    }
  }

  it.each([1366, 1920, 800])('normal healthy state @%ipx has a 16px heading→KPI gap and zero-height slots', async (width) => {
    await withPage(width, baseProps(), async (page) => {
      const m = await geometry(page);
      expect(m.heading).not.toBeNull();
      expect(m.kpi).not.toBeNull();
      expect(m.alert).toBeNull();
      expect(m.removed).toBeNull();
      expect(m.offline).toBeNull();
      expect(m.searchNote).toBeNull();
      expect(m.kpi!.top - m.heading!.bottom).toBeCloseTo(16, 1);
    });
  });

  it('alert slot stays 76px and removed slot stays 60px; growing card content does not move the KPI grid', async () => {
    await withPage(1366, { ...baseProps(), error: '同步失败：平台服务出错', removed: pendingRemoved }, async (page) => {
      const before = await geometry(page);
      expect(before.alert?.height).toBeCloseTo(RADAR_ALERT_SLOT_HEIGHT, 1);
      expect(before.removed?.height).toBeCloseTo(RADAR_REMOVED_SLOT_HEIGHT, 1);
      expect(before.alert?.overflow).toBe('auto');
      expect(before.removed?.overflow).toBe('auto');
      expect(before.kpi!.top - before.heading!.bottom).toBeCloseTo(16 + RADAR_ALERT_SLOT_HEIGHT + RADAR_REMOVED_SLOT_HEIGHT, 1);
      // Simulate a much taller DecisionCard body: the fixed slot clips/scrolls internally,
      // so the KPI grid below it must remain at the exact same Y coordinate.
      await page.evaluate(() => {
        const card = document.querySelector('[data-testid="radar-error-card"]');
        const tall = document.createElement('div');
        tall.style.height = '420px';
        tall.textContent = '长文本压力块';
        card?.appendChild(tall);
      });
      const after = await geometry(page);
      expect(after.alert?.height).toBeCloseTo(RADAR_ALERT_SLOT_HEIGHT, 1);
      expect(after.removed?.height).toBeCloseTo(RADAR_REMOVED_SLOT_HEIGHT, 1);
      expect(after.kpi!.top).toBeCloseTo(before.kpi!.top, 1);
      expect(after.alert!.scrollHeight).toBeGreaterThan(after.alert!.clientHeight);
    });
  });

  it('alert-only and removed-only states keep their own fixed heights without reserving the other slot', async () => {
    await withPage(1366, { ...baseProps(), error: '同步失败：平台服务出错' }, async (page) => {
      const m = await geometry(page);
      expect(m.alert?.height).toBeCloseTo(RADAR_ALERT_SLOT_HEIGHT, 1);
      expect(m.removed).toBeNull();
      expect(m.kpi!.top - m.heading!.bottom).toBeCloseTo(16 + RADAR_ALERT_SLOT_HEIGHT, 1);
    });
    await withPage(1366, { ...baseProps(), removed: pendingRemoved }, async (page) => {
      const m = await geometry(page);
      expect(m.alert).toBeNull();
      expect(m.removed?.height).toBeCloseTo(RADAR_REMOVED_SLOT_HEIGHT, 1);
      expect(m.kpi!.top - m.heading!.bottom).toBeCloseTo(16 + RADAR_REMOVED_SLOT_HEIGHT, 1);
    });
  });

  it('offline and search notes use the shared fixed 18px StatusSlot and only occupy space when active', async () => {
    await withPage(1366, { ...baseProps(), offline: true }, async (page) => {
      const m = await geometry(page);
      expect(m.offline?.height).toBeCloseTo(18, 1);
      expect(m.alert).toBeNull();
      expect(m.removed).toBeNull();
      expect(m.searchNote).toBeNull();
      // StatusSlot is inline-flex with margin-top:8 + height:18; its anonymous line box can add
      // a sub-pixel baseline descent, but it must stay far below the old 204px reserved band.
      expect(m.kpi!.top).toBeGreaterThan(m.offline!.bottom);
      expect(m.kpi!.top - m.heading!.bottom).toBeGreaterThan(16 + 8 + 18 - 0.1);
      expect(m.kpi!.top - m.heading!.bottom).toBeLessThan(60);
    });
    await withPage(1366, { ...baseProps(), searchMode: true, items: [], filters: { ...DEFAULT_FILTERS, q: '测试' } }, async (page) => {
      const m = await geometry(page);
      expect(m.searchNote?.height).toBeCloseTo(18, 1);
      expect(m.offline).toBeNull();
      expect(m.alert).toBeNull();
      expect(m.removed).toBeNull();
      expect(m.kpi!.top).toBeGreaterThan(m.searchNote!.bottom);
      expect(m.kpi!.top - m.heading!.bottom).toBeGreaterThan(16 + 8 + 18 - 0.1);
      expect(m.kpi!.top - m.heading!.bottom).toBeLessThan(60);
    });
  });

  it('static CSS contract: heading still carries the 16px bottom margin (single source of the normal gap)', () => {
    expect(radarCss).toMatch(/\.radar-heading\s*\{[^}]*margin-bottom:16px/);
    expect(radarCss).not.toMatch(/\.kpi-grid\s*\{[^}]*margin-top/);
  });
});
