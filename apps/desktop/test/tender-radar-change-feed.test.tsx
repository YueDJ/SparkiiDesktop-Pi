/**
 * ① 「变更与行动」的三种输入是三种事实，不能共用一个兜底分支：
 * - `changes` 有中文句子 → 逐条原样直出（单位、数值、箭头都不重排）；
 * - `changes: []` → 平台确认这个版本没有字段差异，只保留「公告版本 vN」；
 * - `changes` 缺失（老服务端）+ `changedFields` 非空 → 只说「字段有更新」，不带数值；
 * - `changes` 缺失 + `changedFields` 也空 → 只有「发布 vN」。
 * 没有任何 versions 的商机不渲染空的折叠区块。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenderDetail, TenderTimelineItem } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import type { Opportunity } from '../agents/tender-radar/surface/model.js';

const base = {
  id: 'T-feed', title: '变更流商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', version: 1,
  sources: [], summary: '', hasDetail: false, privacy: 'team', attachments: [],
} as unknown as TenderDetail;

function actions(timeline: TenderTimelineItem[] = []): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: base.id, pages: [] })), loadTimeline: vi.fn(async () => timeline),
    loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

async function renderFeed(versions: TenderDetail['versions'], timeline: TenderTimelineItem[] = []) {
  const item = { ...base, versions } as Opportunity;
  const actionsForItem = actions(timeline);
  render(<RadarDetail
    item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={actionsForItem} localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
  await waitFor(() => expect(actionsForItem.loadTimeline).toHaveBeenCalled());
  return actionsForItem;
}

/** 版本条目：标题是「公告版本 vN」的那一条。 */
async function versionEntry(title: string) {
  const entries = await screen.findAllByTestId('change-entry');
  const entry = entries.find((row) => row.querySelector('.tl-title')?.textContent === title);
  if (!entry) throw new Error(`没有找到版本条目 ${title}`);
  return entry;
}

afterEach(cleanup);

describe('change feed · platform sentences', () => {
  it('prints every Chinese sentence verbatim, one per line, without reformatting money', async () => {
    await renderFeed([
      { version: 2, publishedAt: '2026-11-03T00:00:00Z', changedFields: [], changes: ['预算 300万→260万', '截止时间 2026-12-01→2026-12-05'] },
    ]);
    const entry = await versionEntry('公告版本 v2');
    const lines = within(entry).getAllByTestId('change-detail').map((line) => line.textContent);
    expect(lines).toEqual(['预算 300万→260万', '截止时间 2026-12-01→2026-12-05']);
    const text = entry.textContent ?? '';
    // 原文里有“万”，也没有被转成 ¥3,000,000 这种客户端自造的格式。
    expect(text).toContain('万');
    expect(text).not.toContain('¥');
    expect(text).not.toContain('3,000,000');
    expect(text).not.toContain('字段有更新');
  });
});

describe('change feed · empty array is not the legacy fallback', () => {
  it('treats changes: [] as “this version had no field diff”, even beside changedFields', async () => {
    await renderFeed([
      { version: 1, publishedAt: '2026-11-01T00:00:00Z', changedFields: ['budget'], changes: [] },
    ]);
    const entry = await versionEntry('公告版本 v1');
    // 否定式断言：空数组时编一句变更同样是编。
    expect(entry.textContent).not.toContain('字段有更新');
    expect(within(entry).queryByTestId('change-detail')).toBeNull();
  });
});

describe('change feed · old server fallback', () => {
  it('says only “字段有更新” and never shows a number when changes is missing', async () => {
    await renderFeed([
      { version: 1, publishedAt: '2026-11-01T00:00:00Z', changedFields: ['budget', 'deadline'] },
    ]);
    const entry = await versionEntry('公告版本 v1');
    const detail = within(entry).getByTestId('change-detail').textContent ?? '';
    expect(detail).toContain('字段有更新');
    expect(detail).toContain('预算');
    // 没有 before，任何数字 / 金额 / “万”都是编的。
    expect(detail).not.toMatch(/\d/);
    expect(detail).not.toContain('万');
    expect(detail).not.toContain('¥');
  });

  it('renders only “公告版本 vN” when both changes and changedFields are empty', async () => {
    await renderFeed([
      { version: 1, publishedAt: '2026-11-01T00:00:00Z', changedFields: [] },
    ]);
    const entry = await versionEntry('公告版本 v1');
    expect(entry.textContent).not.toContain('字段有更新');
    expect(within(entry).queryByTestId('change-detail')).toBeNull();
  });
});

describe('change feed · no versions', () => {
  it('does not render an empty shell block for an opportunity without versions', async () => {
    await renderFeed([]);
    await waitFor(() => expect(screen.queryByText(/正在读取平台的变更记录/)).toBeNull());
    expect(screen.queryByTestId('team-timeline-fold')).toBeNull();
    expect(screen.queryByTestId('change-feed')).toBeNull();
    expect(screen.queryByText(/平台还没有这条商机的变更记录/)).toBeNull();
  });
});

describe('change feed · existing timeline events keep their sentences', () => {
  it('keeps published/correction/claimed/status rows readable next to version rows', async () => {
    await renderFeed(
      [{ version: 1, publishedAt: '2026-11-01T00:00:00Z', changedFields: [] }],
      [
        { id: 'e1', kind: 'published', occurredAt: '2026-11-01T01:00:00Z', title: '发布' },
        { id: 'e2', kind: 'correction', occurredAt: '2026-11-02T01:00:00Z', title: '修正', detail: '调整预算' },
        { id: 'e3', kind: 'claimed', occurredAt: '2026-11-03T01:00:00Z', title: '认领', actor: '李工' },
        { id: 'e4', kind: 'status', occurredAt: '2026-11-04T01:00:00Z', title: '状态', detail: 'following' },
      ],
    );
    const text = (await screen.findByTestId('change-feed')).textContent ?? '';
    expect(text).toContain('公告发布');
    expect(text).toContain('调整预算');
    expect(text).toContain('李工认领');
    expect(text).toContain('状态改为 跟进中');
  });
});
