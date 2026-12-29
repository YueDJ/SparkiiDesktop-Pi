import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from '@playwright/test';
import { cssVariables, sparkiiLight } from '@sparkii/theme';
import {
  ARCHIVE_SLOT_HEIGHT, DETAIL_ALERT_SLOT_HEIGHT, RadarDetail, type DetailActions,
} from '../agents/tender-radar/surface/components/radar-detail.js';
import type { Opportunity } from '../agents/tender-radar/surface/model.js';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, '..');
const radarCss = readFileSync(join(desktopRoot, 'agents/tender-radar/surface/radar.css'), 'utf8');
const feedbackCss = readFileSync(join(desktopRoot, 'shared/feedback/feedback.css'), 'utf8');

const activeItem = {
  id: 'A1', title: '活跃公告', kind: 'announcement', buyer: '采购单位', region: '深圳', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-01T00:00:00+08:00',
  version: 2, contentVersion: 2, attachmentsVersion: 1, revision: 100, sources: [], summary: '',
  facts: {}, hasDetail: false, privacy: 'team', attachments: [], versions: [], archiveState: 'active',
} as unknown as Opportunity;

const archivedItem = {
  ...activeItem,
  id: 'A2', title: '归档公告', archiveState: 'archived', archiveReason: 'manual',
  archivedAt: '2026-12-25T00:43:22+08:00', revision: 511,
} as unknown as Opportunity;

function detailActions(): DetailActions {
  const noop = vi.fn();
  return {
    generate: noop, cancel: noop, export: noop, share: noop, claim: noop, status: noop, feedback: noop,
    saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'A1', pages: [] })),
    loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: '需求.pdf', bytes: new Uint8Array([1]) })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

type DetailFixture = { item: Opportunity; error?: string | null; offline?: boolean };

function fixtureHtml(fixture: DetailFixture): string {
  const markup = renderToStaticMarkup(
    <main className="tender-radar">
      <div className="radar-workspace">
        <div className="radar-content">
          <RadarDetail
            item={fixture.item}
            items={[fixture.item]}
            notes={[]}
            analysis={null}
            progress={null}
            busy={false}
            error={fixture.error ?? null}
            offline={fixture.offline}
            onError={vi.fn()}
            onSelect={vi.fn()}
            actions={detailActions()}
            localContactAvailable={false}
          />
        </div>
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
      return { top: rect.top, bottom: rect.bottom, height: rect.height, overflow: style.overflow, display: style.display };
    };
    return {
      header: box('.detail-header'),
      fact: box('[data-testid="fact-strip"]'),
      archiveSlot: box('[data-testid="archive-slot"]'),
      alertSlot: box('[data-testid="detail-alert-slot"]'),
      offlineSlot: box('[data-testid="detail-offline-slot"]'),
      archiveBanner: box('[data-testid="archive-banner"]'),
      errorCard: box('[data-testid="detail-error-card"]'),
    };
  });
}

describe('A-01 — detail timeline is compact when healthy and keeps fixed-height alert/archive slots when active', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  }, 60_000);

  async function withPage(fixture: DetailFixture, fn: (page: import('@playwright/test').Page) => Promise<void>) {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    try {
      await page.setContent(fixtureHtml(fixture), { waitUntil: 'load' });
      await fn(page);
    } finally {
      await context.close();
    }
  }

  it('healthy announcement: no empty slots and header→fact-strip gap is the compact ~16px flow', async () => {
    await withPage({ item: activeItem }, async (page) => {
      const m = await geometry(page);
      expect(m.header).not.toBeNull();
      expect(m.fact).not.toBeNull();
      expect(m.archiveSlot).toBeNull();
      expect(m.alertSlot).toBeNull();
      expect(m.offlineSlot).toBeNull();
      expect(m.fact!.top - m.header!.bottom).toBeGreaterThan(10);
      expect(m.fact!.top - m.header!.bottom).toBeLessThanOrEqual(40);
    });
  });

  it('archived + error: cards are visible inside fixed-height slots and still push the fact strip predictably', async () => {
    await withPage({ item: archivedItem, error: '读取失败原因' }, async (page) => {
      const m = await geometry(page);
      expect(m.archiveSlot?.height).toBeCloseTo(ARCHIVE_SLOT_HEIGHT, 1);
      expect(m.alertSlot?.height).toBeCloseTo(DETAIL_ALERT_SLOT_HEIGHT, 1);
      expect(m.archiveSlot?.overflow).toBe('auto');
      expect(m.alertSlot?.overflow).toBe('auto');
      expect(m.archiveBanner).not.toBeNull();
      expect(m.archiveBanner!.height).toBeGreaterThan(0);
      expect(m.errorCard).not.toBeNull();
      expect(m.errorCard!.height).toBeGreaterThan(0);
      expect(m.fact!.top).toBeGreaterThan(m.header!.bottom + ARCHIVE_SLOT_HEIGHT + DETAIL_ALERT_SLOT_HEIGHT);
      // Growing content stays inside the fixed slots instead of moving FactStrip.
      const before = m.fact!.top;
      await page.evaluate(() => {
        const card = document.querySelector('[data-testid="detail-error-card"]');
        const tall = document.createElement('div');
        tall.style.height = '420px';
        tall.textContent = '长文本压力块';
        card?.appendChild(tall);
      });
      const after = await geometry(page);
      expect(after.alertSlot?.height).toBeCloseTo(DETAIL_ALERT_SLOT_HEIGHT, 1);
      expect(after.fact!.top).toBeCloseTo(before, 1);
    });
  });

  it('offline: a single 18px status slot appears without archive/alert empty shells', async () => {
    await withPage({ item: activeItem, offline: true }, async (page) => {
      const m = await geometry(page);
      expect(m.offlineSlot?.height).toBeCloseTo(18, 1);
      expect(m.archiveSlot).toBeNull();
      expect(m.alertSlot).toBeNull();
      expect(m.fact!.top - m.offlineSlot!.bottom).toBeGreaterThan(10);
      expect(m.fact!.top - m.offlineSlot!.bottom).toBeLessThanOrEqual(40);
    });
  });
});
