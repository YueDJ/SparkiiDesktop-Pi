/**
 * 「依据」区的优先级阶梯（主行一条 + tooltip 全列）：
 *   1 skipped_budget → 2 平台没有原文(missing) → 3 只有旧版本(outdated)
 *   → 4 原文有缺口(contentGaps.length) → 5 未发现缺失。
 * 第 5 级只从「已加载的文档属于这条商机」推导；没加载 / 拉取失败 / 换商机
 * 都不许留下「未发现缺失」。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Analysis, TenderDetail, TenderDocument } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import type { Opportunity } from '../agents/tender-radar/surface/model.js';

const itemA = {
  id: 'T-basis-a', title: '依据商机甲', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', version: 1,
  sources: [], summary: '', hasDetail: true, privacy: 'team', attachments: [], versions: [],
  analysisSummary: { analysisId: 'AN-A', type: 'team', version: 1, status: 'succeeded', createdAt: '2026-11-01T00:00:00Z' },
} as unknown as TenderDetail;

const itemB = {
  ...itemA, id: 'T-basis-b', title: '依据商机乙',
  analysisSummary: { analysisId: 'AN-B', type: 'team', version: 1, status: 'succeeded', createdAt: '2026-11-01T00:00:00Z' },
} as unknown as TenderDetail;

function analysisOf(codes: string[] = []): Analysis {
  return {
    analysisId: 'AN-A', tenderId: itemA.id, tenderVersion: 1, type: 'team', status: 'succeeded', version: 1,
    visibility: 'team', summary: '', sections: [{ number: 1, title: '结论', markdown: '可以投。', citations: [] }],
    citations: [], rubricVersion: 'v1', modelVersion: 'm1', triggeredBy: 'u1', createdAt: '2026-11-01T00:00:00Z',
    partial: codes.length > 0,
    ...(codes.length ? { warnings: codes.map((code) => ({ code })) } : {}),
  } as unknown as Analysis;
}

function documentOf(overrides: Partial<TenderDocument> = {}): TenderDocument {
  return {
    tenderId: itemA.id,
    pages: [{ page: 0, text: '公告正文', source: 'announcement', paragraph: 1 }],
    status: 'ok',
    contentGaps: [],
    ...overrides,
  } as TenderDocument;
}

function detailActions(loadOriginal: () => Promise<TenderDocument>): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(loadOriginal), loadTimeline: vi.fn(async () => []), loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function viewOf(item: TenderDetail, analysis: Analysis, actions: DetailActions) {
  return <RadarDetail
    item={item as Opportunity} items={[item as Opportunity]} notes={[]} analysis={analysis} progress={null}
    busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
  />;
}

function renderBasis(analysis: Analysis, document: TenderDocument | Error) {
  const loadOriginal = vi.fn(async () => {
    if (document instanceof Error) throw document;
    return document;
  });
  const actions = detailActions(loadOriginal);
  const view = render(viewOf(itemA, analysis, actions));
  return { actions, view };
}

async function openOriginal(): Promise<void> {
  fireEvent.click(screen.getByRole('tab', { name: /^招标原文/ }));
  await screen.findByTestId('document-body');
}

function basis() {
  return screen.getByTestId('evidence-basis');
}

afterEach(cleanup);

describe('evidence basis · priority ladder', () => {
  it('keeps only the most severe line when skipped_budget and missing are both true', async () => {
    renderBasis(analysisOf(['skipped_budget']), documentOf({ status: 'missing' }));
    await openOriginal();
    const line = basis();
    expect(line.textContent).toContain('本次未读取原文（今日正文抓取额度已用完）');
    // 主行只有一句话；“任何版本都没有正文”是另一件事，只能出现在 tooltip 里。
    expect(line.textContent).not.toContain('任何版本都没有正文');
    const tooltip = line.getAttribute('title') ?? '';
    expect(tooltip).toContain('本次未读取原文（今日正文抓取额度已用完）');
    expect(tooltip).toContain('任何版本都没有正文');
    expect(tooltip.indexOf('本次未读取原文')).toBeLessThan(tooltip.indexOf('任何版本都没有正文'));
  });

  it('says no version has a body instead of claiming nothing is missing', async () => {
    renderBasis(analysisOf(), documentOf({ status: 'missing' }));
    await openOriginal();
    expect(basis().textContent).toContain('任何版本都没有正文');
    expect(basis().textContent).not.toContain('未发现缺失');
  });

  it('separates an outdated document from a missing one', async () => {
    renderBasis(analysisOf(), documentOf({ status: 'outdated' }));
    await openOriginal();
    expect(basis().textContent).toContain('当前版本没有正文，旧版本有');
    // 契约 §1.4：旧版本的内容不下发，所以还要说清“我们看不到旧版内容”。
    expect(basis().textContent).toContain('我们这边看不到旧版内容');
    expect(basis().textContent).not.toContain('任何版本都没有正文');
  });

  it('uses the platform gap count, not a locally guessed number', async () => {
    renderBasis(analysisOf(['announcement_content_gaps']), documentOf({
      contentGaps: [{ source: 'announcement', ord: 1 }, { source: 'announcement', ord: 3 }],
    }));
    await openOriginal();
    expect(basis().textContent).toContain('原文有缺失（2 处）');
    expect(basis().textContent).not.toContain('未发现缺失');
  });

  it('only says “未发现缺失” after a loaded document proved it', async () => {
    renderBasis(analysisOf(), documentOf());
    await openOriginal();
    expect(basis().textContent).toContain('原文未发现缺失');
  });

  // 变异探针验证过（docs/operations/mutation-audit.md）——重写这个用例后需要重新探针。
  it('stays neutral before the document is loaded', () => {
    renderBasis(analysisOf(), documentOf());
    expect(basis().textContent).toContain('依据：平台原文');
    expect(basis().textContent).not.toContain('未发现缺失');
  });
});

describe('evidence basis · data-derived, not a sticky flag', () => {
  it('does not carry “未发现缺失” into another tender', async () => {
    const { actions, view } = renderBasis(analysisOf(), documentOf());
    await openOriginal();
    expect(basis().textContent).toContain('原文未发现缺失');

    view.rerender(viewOf(itemB, analysisOf(), actions));
    await waitFor(() => expect(basis().textContent).toContain('依据：平台原文'));
    expect(basis().textContent).not.toContain('未发现缺失');
  });

  it('returns to neutral when a reload fails, instead of keeping the old verdict', async () => {
    const loadOriginal = vi.fn()
      .mockResolvedValueOnce(documentOf())
      .mockRejectedValueOnce(new Error('原文读取失败'));
    const actions = detailActions(loadOriginal);
    render(viewOf(itemA, analysisOf(), actions));

    await openOriginal();
    expect(basis().textContent).toContain('原文未发现缺失');

    fireEvent.click(screen.getByRole('tab', { name: /^招标原文/ }));
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    await waitFor(() => expect(basis().textContent).toContain('依据：平台原文'));
    expect(basis().textContent).not.toContain('未发现缺失');
  });
});
