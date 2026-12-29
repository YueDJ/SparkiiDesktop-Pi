/**
 * B3：合同审核时间显示口径。
 *  - 带 Z / offset 的 ISO 用 Date 按本地时区格式化（UTC+8 机器上 04:24Z → 12:24）；
 *  - +08:00 不得二次 +8；无时区裸时间保持墙上时间；
 *  - 空值/非法值有确定返回；导出「审查日期」按本地日期（跨日不落到前一天）。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import { formatDateTime } from '../agents/contract-review/surface/state/contract-view-state.js';
import { formatLocalDate } from '../shared/contract-review/datetime.js';
import {
  DOCUMENT_NAME,
  DOCUMENT_PATH,
  REVIEW_ID,
  clearSparkii,
  enterpriseConfig,
  installSparkii,
  makeActions,
  makeReviewRecord,
  makeSession,
} from './contract-review-ui-helpers.js';

const AGENT = { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' as const };

afterEach(() => {
  cleanup();
  clearSparkii();
  vi.restoreAllMocks();
});

const pad = (n: number) => String(n).padStart(2, '0');
function localDateTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const IN_UTC8 = new Date('2026-12-29T04:24:46.532Z').getTimezoneOffset() === -480;

describe('B3 formatDateTime 时区口径', () => {
  it('UTC Z：按本地时区换算（UTC+8 机器：04:24Z → 12:24，不得显示 04:24）', () => {
    const iso = '2026-12-29T04:24:46.532Z';
    expect(formatDateTime(iso)).toBe(localDateTime(iso));
    if (IN_UTC8) {
      expect(formatDateTime(iso)).toBe('2026-12-29 12:24');
      expect(formatDateTime(iso)).not.toBe('2026-12-29 04:24');
    }
  });

  it('带 +08:00：不得二次加 8 小时（UTC+8 机器：00:15 → 00:15，不是 08:15）', () => {
    const iso = '2026-12-25T00:15:06+08:00';
    expect(formatDateTime(iso)).toBe(localDateTime(iso));
    if (IN_UTC8) {
      expect(formatDateTime(iso)).toBe('2026-12-25 00:15');
      expect(formatDateTime(iso)).not.toBe('2026-12-25 08:15');
    }
    const noon = '2026-12-29T12:24:46+08:00';
    expect(formatDateTime(noon)).toBe(localDateTime(noon));
    if (IN_UTC8) expect(formatDateTime(noon)).toBe('2026-12-29 12:24');
  });

  it('无时区裸时间保持墙上时间，不做二次偏移', () => {
    expect(formatDateTime('2026-12-29 04:24')).toBe('2026-12-29 04:24');
    expect(formatDateTime('2026-12-29T04:24:46')).toBe('2026-12-29 04:24');
  });

  it('空值 → —；非法值返回原值', () => {
    expect(formatDateTime('')).toBe('—');
    expect(formatDateTime(undefined)).toBe('—');
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime('not-a-date')).toBe('not-a-date');
  });

  it('跨日：16:30Z 在 UTC+8 是次日 00:30', () => {
    const iso = '2026-12-29T16:30:00Z';
    expect(formatDateTime(iso)).toBe(localDateTime(iso));
    if (IN_UTC8) expect(formatDateTime(iso)).toBe('2026-12-30 00:30');
  });

  it('导出审查日期按本地日期：UTC+8 下 2026-12-31T16:30:00Z → 2027-01-01', () => {
    const iso = '2026-12-31T16:30:00Z';
    const d = new Date(iso);
    const expected = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    expect(formatLocalDate(iso)).toBe(expected);
    if (IN_UTC8) expect(formatLocalDate(iso)).toBe('2027-01-01');
    expect(formatLocalDate('')).toBe('');
  });
});

function renderSurface(apiOver: Record<string, unknown>) {
  const mock = installSparkii(apiOver);
  const actions = makeActions();
  render(
    <ContractAgentSurface
      agent={AGENT}
      sessionId="s-1"
      mode="live"
      session={makeSession()}
      actions={actions}
    />,
  );
  return mock;
}

describe('B3 UI 集成：不再显示 UTC 小时', () => {
  it('ResultView：generatedAt/updatedAt 04:24Z 显示本地 12:24（UTC+8），不含 04:24', async () => {
    const iso = '2026-12-29T04:24:46.525Z';
    const record = makeReviewRecord({
      result: { ...makeReviewRecord().result!, generatedAt: iso },
      meta: { updatedAt: iso },
    });
    renderSurface({
      contractListReviews: vi.fn().mockResolvedValue({
        reviews: [{
          reviewId: REVIEW_ID,
          fileName: DOCUMENT_NAME,
          status: 'completed',
          configVersion: 3,
          configSource: 'enterprise',
          checklistLabel: '辰普森标准清单 v3',
          updatedAt: iso,
          documentPath: DOCUMENT_PATH,
          summary: { total: 5, mustFix: 2, negotiate: 1, lowConfirm: 2, needsLegal: 1 },
        }],
      }),
      contractGetReview: vi.fn().mockResolvedValue(record),
    });
    await screen.findByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('result-summary');
    const right = screen.getByTestId('result-status-right');
    expect(right.textContent).toContain(localDateTime(iso));
    expect(screen.getByTestId('contract-result').textContent).toContain(localDateTime(iso));
    if (IN_UTC8) {
      expect(right.textContent).toContain('2026-12-29 12:24');
      expect(screen.getByTestId('contract-result').textContent).not.toContain('04:24');
    }
  });

  it('ReadonlySettings：+08:00 不二次偏移，Z 时间按本地显示', async () => {
    const publishedAt = '2026-12-25T00:15:06+08:00';
    const fetchedAt = '2026-12-29T04:23:22.557Z';
    const lastCheckedAt = '2026-12-29T04:28:00.000Z';
    const base = enterpriseConfig();
    renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        active: { ...base.active!, publishedAt, fetchedAt, lastCheckedAt },
        lastCheckedAt,
      })),
      contractListReviews: vi.fn().mockResolvedValue({ ok: true, reviews: [] }),
    });
    await screen.findByTestId('dropzone');
    fireEvent.click(screen.getByTestId('open-settings'));
    const page = await screen.findByTestId('contract-settings');
    expect(page.textContent).toContain(localDateTime(publishedAt));
    expect(page.textContent).toContain(localDateTime(fetchedAt));
    expect(page.textContent).toContain(localDateTime(lastCheckedAt));
    if (IN_UTC8) {
      expect(page.textContent).toContain('2026-12-25 00:15');
      expect(page.textContent).toContain('2026-12-29 12:23');
      expect(page.textContent).toContain('2026-12-29 12:28');
      expect(page.textContent).not.toContain('2026-12-25 08:15');
      expect(page.textContent).not.toContain('2026-12-29 04:23');
      expect(page.textContent).not.toContain('2026-12-29 04:28');
    }
  });

  it('WorkbenchHome 页脚「上次检查」显示本地时间（UTC+8 12:23）', async () => {
    const lastCheckedAt = '2026-12-29T04:23:22.557Z';
    renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({ lastCheckedAt })),
      contractListReviews: vi.fn().mockResolvedValue({ ok: true, reviews: [] }),
    });
    const workbench = await screen.findByTestId('contract-workbench');
    expect(workbench.textContent).toContain(localDateTime(lastCheckedAt));
    if (IN_UTC8) {
      expect(workbench.textContent).toContain('2026-12-29 12:23');
      expect(workbench.textContent).not.toContain('2026-12-29 04:23');
    }
  });
});
