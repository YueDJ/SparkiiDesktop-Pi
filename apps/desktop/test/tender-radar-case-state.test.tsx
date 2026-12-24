/**
 * 同类中标（`GET /v1/tenders/{id}/similar?kind=award`）在**生产已有数据**下的真实态
 * （契约 `contract-v1.md` §13.1）。
 *
 * 生产回包形状（`docs/superpowers/reports/2026-12-13-wave3-live-evidence/similar-179cdc0a.body.json`，
 * 真实抓包 20 条 / `page.total=197` / `hasMore=true`）：
 * - `page.total` 是**按相似度排好序的全部历史条数**，不是一页的条数，也不是某个时间窗内的条数；
 *   客户端不许自己加时间窗，也不许把「只有一页」说成「一共就这些」。
 * - `items[0]` 是平台排在最前的那一家（相似度最高），拿它说「最近一家」就够了，不自己排序。
 * - `basis` 一定存在、可以是 `[]`；`fit` 只做诊断，措辞只按 `band` 选（见 similar-awards 那组用例）。
 *
 * 四种「少」必须分开：`items=[]` 但 `total>0` / `total=0` / 请求失败 / 接口未上线。
 *
 * 变异探针记录见 `docs/operations/mutation-audit.md`（2026-12-14 那几行）。
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SimilarCase, SimilarCasesResult, TenderDetail } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { formatWhen } from '../agents/tender-radar/surface/model.js';

const item = {
  id: 'T-cases-1', title: '同类中标商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', version: 1,
  sources: [], summary: '', hasDetail: true, privacy: 'team', attachments: [], versions: [],
} as unknown as TenderDetail;

/** 生产抓包的前两条（字段一字未改）＋ `page`。 */
const REAL_AWARD_ONE: SimilarCase = {
  id: 'da71bebcc3c84bdbb08b8416f0760abb', kind: 'award',
  title: '深圳市盐田区实验幼儿园直饮水机购置项目采购结果公示',
  similarity: 1,
  summary: '深圳市永泰节能设备有限公司中标，金额 8.47万 · 广东/深圳/盐田区',
  region: '广东/深圳/盐田区',
  winnerName: '深圳市永泰节能设备有限公司',
  winnerMoney: { amount: 84_740, currency: 'CNY' },
  awardedAt: '2026-12-10T00:00:00+08:00',
  basis: [
    { key: 'category', band: 'same_family', fit: 1 },
    { key: 'region', band: 'same_city', fit: 1 },
    { key: 'amount', band: 'close', fit: 1 },
  ],
  sourceUrl: 'https://www.zhiliaobiaoxun.com/content/524131039/b2/7FA7CF64589CA292F244774B2C0DDC0FFAFB3B37',
};

const REAL_AWARD_TWO: SimilarCase = {
  ...REAL_AWARD_ONE,
  id: 'b0aa862a6a1845f696d2f52887a3e83b',
  title: '深圳市龙岗区妇幼保健院直饮水设备滤芯采购项目中标（成交）结果公示',
  summary: '深圳市天慧星信息技术有限公司中标，金额 8.91万 · 广东/深圳/龙岗区',
  region: '广东/深圳/龙岗区',
  winnerName: '深圳市天慧星信息技术有限公司',
  winnerMoney: { amount: 89_100, currency: 'CNY' },
};

const REAL_PAGE: SimilarCasesResult = {
  items: [REAL_AWARD_ONE, REAL_AWARD_TWO],
  total: 197,
  hasMore: true,
};

function detailActions(loadCases: () => Promise<SimilarCasesResult>): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: item.id, pages: [] })), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(loadCases),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function openCases(loadCases: () => Promise<SimilarCasesResult>, options: { onReadForbidden?: (code?: 'FORBIDDEN' | 'ACCESS_DISABLED') => void } = {}) {
  const onError = vi.fn();
  render(<RadarDetail
    item={item as never} items={[item as never]} notes={[]} analysis={null} progress={null}
    busy={false} error={null} onError={onError} onSelect={vi.fn()} actions={detailActions(loadCases)} localContactAvailable={false}
    {...(options.onReadForbidden ? { onReadForbidden: options.onReadForbidden } : {})}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '相似案例' }));
  const panel = globalThis.document.getElementById('radar-panel-cases');
  if (!panel) throw new Error('cases panel did not render');
  return { panel, onError };
}

/** 时间窗措辞：一个都不许出现（「最近一家」是条目本身，不是窗口）。 */
const WINDOW_WORDS = ['近 3 个月', '近三个月', '近 6 个月', '近六个月', '近一年', '近 1 年', '最近 3 个月', '今年以来', '过去 12 个月', '时间范围', '本季度'];

afterEach(cleanup);

describe('同类中标 · 条数与「最近一家」都读平台字段', () => {
  it('shows the platform total as the count of the whole history', async () => {
    const { panel } = openCases(async () => REAL_PAGE);
    const caption = await within(panel).findByTestId('cases-caption');

    expect(caption.textContent).toContain('按相似度排序的全部历史');
    expect(caption.textContent).toContain('共 197 条');
  });

  it('summarises the first (highest similarity) row as 最近一家 with winner and award date', async () => {
    const { panel } = openCases(async () => REAL_PAGE);
    const latest = await within(panel).findByTestId('cases-latest');

    // 中标人 + 中标日。日期用渲染层同一个 `formatWhen`（按本机时区读），否则 UTC 机器上会差 8 小时。
    expect(latest.textContent).toBe(`最近一家：深圳市永泰节能设备有限公司 · ${formatWhen(REAL_AWARD_ONE.awardedAt)}`);
    expect(latest.textContent).toContain('深圳市永泰节能设备有限公司');
  });

  it('never implies a time window', async () => {
    const { panel } = openCases(async () => REAL_PAGE);
    await within(panel).findByTestId('cases-caption');

    const text = panel.textContent ?? '';
    for (const word of WINDOW_WORDS) expect(text).not.toContain(word);
  });

  it('keeps the server order on the grid', async () => {
    const { panel } = openCases(async () => REAL_PAGE);
    await within(panel).findByTestId('case-grid');

    expect(within(panel).getAllByTestId('case-card').map((card) => card.querySelector('.case-title')?.textContent))
      .toEqual([REAL_AWARD_ONE.title, REAL_AWARD_TWO.title]);
  });
});

describe('同类中标 · 四种「少」互不冒充', () => {
  it('renders a page that came back empty while the platform still counts rows', async () => {
    const { panel } = openCases(async () => ({ items: [], total: 197 }));
    const empty = await within(panel).findByTestId('cases-empty-page');

    expect(empty.textContent).toContain('共 197 条');
    // 反向断言：有 197 条历史时不许说「没有找到同类中标记录」。
    expect(within(panel).queryByTestId('cases-empty')).toBeNull();
    expect(panel.textContent).not.toContain('没有找到同类中标记录');
  });

  it('says there is no history at all when the platform total is zero', async () => {
    const { panel } = openCases(async () => ({ items: [], total: 0 }));
    const empty = await within(panel).findByTestId('cases-empty');

    expect(empty.textContent).toContain('没有找到同类中标记录');
    expect(within(panel).getByTestId('cases-caption').textContent).toContain('共 0 条');
    expect(within(panel).queryByTestId('cases-empty-page')).toBeNull();
  });

  it('renders rows whose basis is an empty array', async () => {
    const { panel } = openCases(async () => ({ items: [{ ...REAL_AWARD_ONE, basis: [] }], total: 1 }));
    await within(panel).findByTestId('case-grid');

    expect(within(panel).getByTestId('cases-caption').textContent).toContain('共 1 条');
    // `[]` 是平台「没有维度命中」的结论：不出命中行，也不许自己补一维。
    expect(within(panel).queryByTestId('case-basis')).toBeNull();
  });

  it('production wiring: cases load 403 calls onReadForbidden (whole-account revoke) instead of rendering a local cases error card', async () => {
    const onReadForbidden = vi.fn();
    const { panel, onError } = openCases(async () => {
      throw Object.assign(new Error('没有雷达读权限'), { code: 'FORBIDDEN', status: 403 });
    }, { onReadForbidden });
    await vi.waitFor(() => expect(onReadForbidden).toHaveBeenCalledWith('FORBIDDEN'));
    expect(onError).not.toHaveBeenCalled();
    expect(within(panel).queryByTestId('cases-error-card')).toBeNull();
    expect(within(panel).queryByTestId('cases-empty')).toBeNull();
  });

  it('fallback without onReadForbidden: 403 renders the independent cases-error-card (never onError/empty states)', async () => {
    const { panel, onError } = openCases(async () => {
      throw Object.assign(new Error('没有雷达读权限'), { code: 'FORBIDDEN', status: 403 });
    });
    const card = await within(panel).findByTestId('cases-error-card');
    expect(card.textContent).toContain('没有雷达读权限');
    expect(onError).not.toHaveBeenCalled();
    expect(within(panel).queryByTestId('cases-empty')).toBeNull();
    expect(within(panel).queryByTestId('cases-empty-page')).toBeNull();
    expect(within(panel).queryByTestId('cases-unavailable')).toBeNull();
    expect(panel.textContent ?? '').not.toContain('没有找到同类中标记录');
  });

  it('keeps a network failure out of both empty states', async () => {
    const { panel, onError } = openCases(async () => {
      throw new Error('无法连接招标雷达服务');
    });

    const card = await within(panel).findByTestId('cases-error-card');
    expect(card.textContent).toContain('无法连接招标雷达服务');
    expect(within(panel).getByTestId('cases-retry')).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
    expect(within(panel).queryByTestId('cases-empty')).toBeNull();
    expect(within(panel).queryByTestId('cases-empty-page')).toBeNull();
    expect(panel.textContent ?? '').not.toContain('没有找到同类中标记录');
  });
});
