/**
 * 中标同行（`kind=award`）的渲染契约：
 *   1. **主标签只查平台给的 `basis.band`** —— 客户端不做阈值、不读 `fit`、不自己推品类族/金额档；
 *      未知 key 不发明维度名，已知 key + 未知 band 走中性词。
 *   2. **不显示 similarity 百分比，也不给「高度相关/相关/弱相关」这类评价档位。**
 *   3. **不重排**：服务端顺序就是 DOM 顺序。反例 fixture 让 similarity 与 awardedAt 顺序相反，
 *      任何排序实现都会改掉它。
 *   4. 三种「没有」分开：接口未上线 / 真的没有记录 / 请求失败（走既有错误文案）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SimilarCase, TenderDetail } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import type { Opportunity } from '../agents/tender-radar/surface/model.js';

const item = {
  id: 'T-similar-1', title: '中标同行商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', version: 1,
  sources: [], summary: '', hasDetail: true, privacy: 'team', attachments: [], versions: [],
} as unknown as TenderDetail;

function detailActions(loadCases: (item: Opportunity) => Promise<SimilarCase[]>): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: item.id, pages: [] })), loadTimeline: vi.fn(async () => []),
    // 组件现在吃「一页 + page.total」；本文件的用例只关心行，就不给 total（老服务端形状）。
    loadCases: vi.fn(async (target: Opportunity) => ({ items: await loadCases(target) })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

/** 点开「相似案例」并返回那个 panel —— 断言都收在 panel 里，避免命中页面别处的同名字样。 */
function openCases(loadCases: (item: Opportunity) => Promise<SimilarCase[]>) {
  const onError = vi.fn();
  render(<RadarDetail
    item={item as Opportunity} items={[item as Opportunity]} notes={[]} analysis={null} progress={null}
    busy={false} error={null} onError={onError} onSelect={vi.fn()} actions={detailActions(loadCases)} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '相似案例' }));
  const panel = globalThis.document.getElementById('radar-panel-cases');
  if (!panel) throw new Error('cases panel did not render');
  return { panel, onError };
}

function award(overrides: Partial<SimilarCase> = {}): SimilarCase {
  return { id: 'c1', kind: 'award', title: '同类中标', similarity: 0.75, summary: '记录摘要', ...overrides };
}

const NO_HIT_WORDS = ['同品类', '品类相近', '同城', '同省', '金额接近', '金额档接近', '金额差距较大'];

afterEach(cleanup);

describe('basis wording · the seven bands the platform reports', () => {
  it('maps each known band to its wording', async () => {
    const rows = [
      award({ id: 'cat-family', title: '品类同族', basis: [{ key: 'category', band: 'same_family', fit: 1 }] }),
      award({ id: 'cat-overlap', title: '品类重叠', basis: [{ key: 'category', band: 'overlap', fit: 0.75 }] }),
      award({ id: 'region-city', title: '同城记录', basis: [{ key: 'region', band: 'same_city', fit: 1 }] }),
      award({ id: 'region-province', title: '同省记录', basis: [{ key: 'region', band: 'same_province', fit: 0.6 }] }),
      award({ id: 'amount-close', title: '金额接近记录', basis: [{ key: 'amount', band: 'close', fit: 1 }] }),
      award({ id: 'amount-near', title: '金额档记录', basis: [{ key: 'amount', band: 'near', fit: 0.7 }] }),
      award({ id: 'amount-far', title: '金额差距记录', basis: [{ key: 'amount', band: 'far', fit: 0.3 }] }),
    ];
    const { panel } = openCases(async () => rows);
    await within(panel).findByTestId('case-grid');

    expect(within(panel).getAllByTestId('case-basis').map((node) => node.textContent)).toEqual([
      '同品类', '品类相近', '同城', '同省', '金额接近', '金额档接近', '金额差距较大',
    ]);
  });

  it('uses the neutral word for a band the client has not learned yet', async () => {
    const { panel } = openCases(async () => [
      award({ id: 'weird', basis: [{ key: 'category', band: 'weird' }] }),
    ]);
    await within(panel).findByTestId('case-grid');

    expect(within(panel).getByTestId('case-basis').textContent).toBe('该维度相近');
    // 中性词的意义就是「别猜」：不许回落成具体档位。
    for (const word of ['同品类', '品类相近']) expect(within(panel).queryByText(word)).toBeNull();
  });

  it('does not invent a dimension for an unknown key', async () => {
    const { panel } = openCases(async () => [
      award({ id: 'unknown-key', basis: [{ key: 'scale', band: 'huge' } as never] }),
      award({ id: 'known-key', title: '已知维度', basis: [{ key: 'category', band: 'same_family', fit: 1 }] }),
    ]);
    await within(panel).findByTestId('case-grid');

    // 未知 key 整行消失；只有已知维度那一行有命中标签。
    const labels = within(panel).getAllByTestId('case-basis').map((node) => node.textContent);
    expect(labels).toEqual(['同品类']);
    expect(within(panel).queryByText('该维度相近')).toBeNull();
  });

  it('renders the fixed category → region → amount order, not the array order', async () => {
    // 反例 fixture：数组顺序打乱成 amount, category, region。
    const { panel } = openCases(async () => [
      award({
        id: 'shuffled', basis: [
          { key: 'amount', band: 'close', fit: 1 },
          { key: 'category', band: 'same_family', fit: 1 },
          { key: 'region', band: 'same_city', fit: 1 },
        ],
      }),
      award({
        id: 'shuffled-2', title: '另一种打乱', basis: [
          { key: 'region', band: 'same_province', fit: 0.6 },
          { key: 'amount', band: 'far', fit: 0.3 },
        ],
      }),
    ]);
    await within(panel).findByTestId('case-grid');

    expect(within(panel).getAllByTestId('case-basis').map((node) => node.textContent)).toEqual([
      '同品类 · 同城 · 金额接近',
      '同省 · 金额差距较大',
    ]);
  });
});

describe('basis partial hits · a row says which dimensions, not how much overall', () => {
  it('says 同省 · 金额差距较大 when the province matches but the amount is far off', async () => {
    // 平台真实组合：同省 + 金额差 3 倍。依据行说的是「哪几维」，不是一个总分。
    const { panel } = openCases(async () => [award({
      id: 'province-far', title: '同省但金额差得远',
      basis: [{ key: 'region', band: 'same_province', fit: 0.6 }, { key: 'amount', band: 'far', fit: 0.3 }],
    })]);
    await within(panel).findByTestId('case-grid');

    expect(within(panel).getByTestId('case-basis').textContent).toBe('同省 · 金额差距较大');
    const text = panel.textContent ?? '';
    expect(text).not.toContain('%');
    expect(text).not.toMatch(/相关|相关度|评分|得分/);
  });

  it('says 品类相近 · 金额档接近 when the category only overlaps', async () => {
    const { panel } = openCases(async () => [award({
      id: 'overlap-near', title: '品类相近、金额同档',
      basis: [{ key: 'category', band: 'overlap', fit: 0.75 }, { key: 'amount', band: 'near', fit: 0.7 }],
    })]);
    await within(panel).findByTestId('case-grid');

    expect(within(panel).getByTestId('case-basis').textContent).toBe('品类相近 · 金额档接近');
    expect(panel.textContent ?? '').not.toContain('%');
  });
});

describe('basis missing or empty · no hit row, no guessed dimension', () => {
  it('says the platform gave no basis when the field is missing', async () => {
    const { panel } = openCases(async () => [award({ id: 'no-basis', title: '没有依据的中标' })]);
    const card = await within(panel).findByTestId('case-card');

    expect(within(card).queryByTestId('case-basis')).toBeNull();
    expect(card.getAttribute('title')).toBe('平台未提供匹配依据');
    const text = panel.textContent ?? '';
    for (const word of NO_HIT_WORDS) expect(text).not.toContain(word);
  });

  it('treats an empty basis as "the platform matched no dimension"', async () => {
    const { panel } = openCases(async () => [award({ id: 'empty-basis', title: '零命中中标', basis: [] })]);
    const card = await within(panel).findByTestId('case-card');

    expect(within(card).queryByTestId('case-basis')).toBeNull();
    expect(card.getAttribute('title')).toBe('平台未提供匹配依据');
    // `[]` 是平台的结论，不是我方推断：照样不许出现任何维度措辞。
    for (const word of NO_HIT_WORDS) expect(panel.textContent ?? '').not.toContain(word);
  });
});

describe('no scores, no percentages, no relevance grades', () => {
  it('never prints similarity, a percentage or a graded verdict', async () => {
    const { panel } = openCases(async () => [
      award({ id: 'high', title: '高分记录', similarity: 0.98, basis: [{ key: 'category', band: 'same_family', fit: 1 }] }),
      award({ id: 'low', title: '低分记录', similarity: 0.31, awardedAt: '2024-03-05T09:30:00' }),
    ]);
    await within(panel).findByTestId('case-grid');

    const text = panel.textContent ?? '';
    expect(text).not.toContain('%');
    expect(text).not.toMatch(/高度相关|相关|弱相关/);
    // `fit` 只做诊断：数字一个都不许露出来。
    expect(text).not.toMatch(/0\.98|0\.31|\bfit\b/);
  });

  it('keeps the server order even when similarity and date disagree', async () => {
    // 反例 fixture：similarity 升序、awardedAt 降序。
    // 按 similarity 排（升/降）或按日期排（升/降）都会改变这个顺序；只有"不重排"能通过。
    const { panel } = openCases(async () => [
      award({ id: 'a', title: '记录 A', similarity: 0.4, awardedAt: '2026-01-01T00:00:00Z' }),
      award({ id: 'b', title: '记录 B', similarity: 0.6, awardedAt: '2025-06-01T00:00:00Z' }),
      award({ id: 'c', title: '记录 C', similarity: 0.9, awardedAt: '2024-01-01T00:00:00Z' }),
    ]);
    await within(panel).findByTestId('case-grid');

    expect(within(panel).getAllByTestId('case-card').map((card) => card.querySelector('.case-title')?.textContent))
      .toEqual(['记录 A', '记录 B', '记录 C']);
  });
});

describe('award card facts', () => {
  it('shows winner, money, date, summary and the source link', async () => {
    const { panel } = openCases(async () => [award({
      id: 'facts', title: '酒店直饮水改造中标', summary: '中标金额含安装与三年维保',
      winnerName: '演示饮水设备有限公司', winnerMoney: { amount: 318_000, currency: 'CNY' },
      awardedAt: '2024-03-05T09:30:00', region: '广州', sourceUrl: 'https://example.com/award/1',
      basis: [{ key: 'category', band: 'same_family', fit: 1 }],
    })]);
    const card = await within(panel).findByTestId('case-card');

    expect(within(card).getByTestId('case-winner').textContent).toBe(
      '中标：演示饮水设备有限公司 · ¥31.8 万 · 2024-03-05 09:30',
    );
    expect(card.textContent).toContain('中标金额含安装与三年维保');
    expect(card.textContent).toContain('地区：广州');
    expect(within(card).getByRole('link', { name: /打开出处/ }).getAttribute('href')).toBe('https://example.com/award/1');
  });
});

function paginatedCases(loadCases: DetailActions['loadCases']) {
  const onError = vi.fn();
  const actions: DetailActions = { ...detailActions(async () => []), loadCases };
  render(<RadarDetail
    item={item as Opportunity} items={[item as Opportunity]} notes={[]} analysis={null} progress={null}
    busy={false} error={null} onError={onError} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '相似案例' }));
  const panel = globalThis.document.getElementById('radar-panel-cases');
  if (!panel) throw new Error('cases panel did not render');
  return { panel, onError, actions };
}

describe('similar cases pagination', () => {
  it('shows a load-more button, appends the next cursor page with dedupe and hides it at the end', async () => {
    const page1 = { items: [award({ id: 'a', title: '记录 A' }), award({ id: 'b', title: '记录 B' })], total: 5, hasMore: true, cursor: 'c1' };
    const page2 = { items: [award({ id: 'b', title: '记录 B' }), award({ id: 'c', title: '记录 C' })], total: 5, hasMore: false };
    const loadCases = vi.fn(async (_target: Opportunity, cursor?: string) => cursor ? page2 : page1);
    const { panel } = paginatedCases(loadCases);
    await within(panel).findByTestId('case-grid');
    expect(within(panel).getAllByTestId('case-card')).toHaveLength(2);
    expect(within(panel).getByTestId('cases-caption').textContent).toContain('共 5 条');
    const button = within(panel).getByTestId('cases-load-more') as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(within(panel).getAllByTestId('case-card')).toHaveLength(3));
    expect(loadCases).toHaveBeenCalledTimes(2);
    expect(loadCases.mock.calls[1][1]).toBe('c1');
    expect(within(panel).getAllByTestId('case-card').map((card) => card.querySelector('.case-title')?.textContent)).toEqual(['记录 A', '记录 B', '记录 C']);
    expect(within(panel).getByTestId('cases-caption').textContent).toContain('共 5 条');
    await waitFor(() => expect(within(panel).queryByTestId('cases-load-more')).toBeNull());
  });

  it('hides the load-more button when the first page has no more items', async () => {
    const loadCases = vi.fn(async () => ({ items: [award({ id: 'a' })], total: 1, hasMore: false }));
    const { panel } = paginatedCases(loadCases);
    await within(panel).findByTestId('case-grid');
    expect(within(panel).queryByTestId('cases-load-more')).toBeNull();
  });

  it('disables the button while loading and keeps existing cards when the next page fails', async () => {
    let rejectMore: (reason: unknown) => void = () => {};
    const loadCases = vi.fn(async (_target: Opportunity, cursor?: string) => {
      if (!cursor) return { items: [award({ id: 'a' }), award({ id: 'b' })], total: 5, hasMore: true, cursor: 'c1' };
      return new Promise<never>((_resolve, reject) => { rejectMore = reject; });
    });
    const { panel } = paginatedCases(loadCases as DetailActions['loadCases']);
    await within(panel).findByTestId('case-grid');
    const button = within(panel).getByTestId('cases-load-more') as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(button.textContent).toContain('正在加载');
    await act(async () => { rejectMore(new Error('网络中断')); });
    const error = await within(panel).findByTestId('cases-more-error');
    expect(error.textContent).toContain('加载更多失败');
    expect(error.textContent).toContain('网络中断');
    expect(within(panel).getAllByTestId('case-card')).toHaveLength(2);
    expect((within(panel).getByTestId('cases-load-more') as HTMLButtonElement).disabled).toBe(false);
  });

  it('stops pagination on an empty next page without losing the cards already shown', async () => {
    const loadCases = vi.fn(async (_target: Opportunity, cursor?: string) => cursor
      ? { items: [], total: 5, hasMore: true, cursor: 'c2' }
      : { items: [award({ id: 'a' })], total: 5, hasMore: true, cursor: 'c1' });
    const { panel } = paginatedCases(loadCases);
    await within(panel).findByTestId('case-grid');
    fireEvent.click(within(panel).getByTestId('cases-load-more'));
    await within(panel).findByTestId('cases-more-note');
    expect(within(panel).getAllByTestId('case-card')).toHaveLength(1);
    expect(within(panel).queryByTestId('cases-load-more')).toBeNull();
  });
});

describe('three kinds of "nothing" stay apart', () => {
  it('says the platform has not opened the endpoint when it answers 404', async () => {
    const { panel } = openCases(async () => {
      throw Object.assign(new Error('not found'), { code: 'NOT_FOUND', status: 404 });
    });

    const state = await within(panel).findByTestId('cases-unavailable');
    expect(state.textContent).toContain('平台还未开放同类中标数据');
    expect(within(panel).queryByTestId('cases-empty')).toBeNull();
    expect(within(panel).queryByText('没有找到同类中标记录')).toBeNull();
  });

  it('says there are no comparable awards when the platform returns an empty page', async () => {
    const { panel, onError } = openCases(async () => []);

    const state = await within(panel).findByTestId('cases-empty');
    expect(state.textContent).toContain('没有找到同类中标记录');
    expect(within(panel).queryByTestId('cases-unavailable')).toBeNull();
    // 空页面是平台的结论，不是我方的失败：只清过错语，从不报错。
    expect(onError.mock.calls.every(([message]) => message === null)).toBe(true);
  });

  it('keeps a real request failure out of both empty states', async () => {
    const { panel, onError } = openCases(async () => {
      throw new Error('无法连接招标雷达服务');
    });

    // 走独立的子资源失败行（带重试），这里既不是「未上线」也不是「没有记录」。
    const card = await within(panel).findByTestId('cases-error-card');
    expect(card.textContent).toContain('无法连接招标雷达服务');
    expect(onError).not.toHaveBeenCalled();
    expect(within(panel).queryByTestId('cases-unavailable')).toBeNull();
    expect(within(panel).queryByTestId('cases-empty')).toBeNull();
    expect(panel.textContent ?? '').not.toContain('平台还未开放同类中标数据');
    expect(panel.textContent ?? '').not.toContain('没有找到同类中标记录');
  });
});
