/**
 * 原文渲染只有一条分支：
 * - 老形状（无 source）→ 按 page 渲染，正文照常，不显示「暂不完整」；
 * - 新形状 → 公告合并、附件按 attachmentId + page、文字层单列；
 * - 混合 → 无 source 的条目单独成组排在最后。
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenderDetail, TenderDocument } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';

const item: TenderDetail = {
  id: 'D1', title: '原文商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 1, sources: [],
  summary: '', hasDetail: false, privacy: 'team', attachments: [], versions: [],
};

function actions(document: TenderDocument): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), createBid: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => document), loadTimeline: vi.fn(async () => []), loadCases: vi.fn(async () => []),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined), openBidAvailable: false,
  };
}

async function openOriginal(document: TenderDocument) {
  render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={actions(document)} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '招标原文' }));
  return screen.findByTestId('document-body');
}

afterEach(cleanup);

describe('original document rendering', () => {
  it('renders a legacy (no source) document page by page and never claims it is incomplete', async () => {
    const body = await openOriginal({ tenderId: 'D1', pages: [{ page: 0, text: '公告正文甲' }, { page: 1, text: '附件正文乙' }] } as TenderDocument);
    expect(body.getAttribute('data-shape')).toBe('legacy');
    expect(within(body).getByText('第 0 页')).toBeTruthy();
    expect(within(body).getByText('第 1 页')).toBeTruthy();
    expect(within(body).getByText('公告正文甲')).toBeTruthy();
    expect(within(body).getByText('附件正文乙')).toBeTruthy();
    expect(screen.queryByText(/暂不完整/)).toBeNull();
    expect(within(body).getByText(/可能只包含部分内容/)).toBeTruthy();
  });

  it('merges announcement chunks and groups attachments by attachmentId + page', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      pages: [
        { page: 0, text: '公告第一段', source: 'announcement', paragraph: 1 },
        { page: 0, text: '公告第二段', source: 'announcement', paragraph: 2 },
        { page: 1, text: '需求第一页', source: 'attachment', attachmentId: 'a1', pageCount: 2, displayName: '需求.pdf' },
        { page: 2, text: '需求第二页', source: 'attachment', attachmentId: 'a1', pageCount: 2, displayName: '需求.pdf' },
        { page: 0, text: '文字层内容', source: 'attachment_text', attachmentId: 'a1', displayName: '需求.pdf' },
      ],
    } as TenderDocument);
    expect(body.getAttribute('data-shape')).toBe('structured');
    const announcement = within(body).getByText('公告正文').closest('section')!;
    expect(announcement.textContent).toContain('公告第一段');
    expect(announcement.textContent).toContain('公告第二段');
    expect(within(body).getByText('需求.pdf · 第 1 页')).toBeTruthy();
    expect(within(body).getByText('需求.pdf · 第 2 页')).toBeTruthy();
    expect(within(body).getByText('需求.pdf · 文字层')).toBeTruthy();
    expect(within(body).queryByText(/第 0 页/)).toBeNull();
  });

  it('does not fold unlabeled rows into the announcement group', async () => {
    const body = await openOriginal({
      tenderId: 'D1',
      pages: [
        { page: 0, text: '有来源的公告', source: 'announcement', paragraph: 1 },
        { page: 2, text: '没有来源的一段', source: undefined } as never,
      ],
    } as TenderDocument);
    const announcement = within(body).getByText('公告正文').closest('section')!;
    expect(announcement.textContent).not.toContain('没有来源的一段');
    const unlabeled = within(body).getByText('未标注来源的内容').closest('section')!;
    expect(unlabeled.textContent).toContain('没有来源的一段');
    // 未标注组在最后。
    const groups = [...body.querySelectorAll('section')].map((section) => section.getAttribute('data-doc-group'));
    expect(groups[groups.length - 1]).toBe('unlabeled');
  });
});
