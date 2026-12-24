import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenderDetail } from '@sparkii/connectors';
import { PlatformSection } from '../src/shell/PlatformSection.js';
import { RadarDetail, type AttachmentCopy, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';

const here = dirname(fileURLToPath(import.meta.url));
const FEEDBACK_CSS = readFileSync(resolve(here, '..', 'shared/feedback/feedback.css'), 'utf8');
afterEach(cleanup);

const BASE: TenderDetail = {
  id: 'T-1', title: '附件缓存测试商机', kind: 'announcement', buyer: '采购单位', region: '深圳', category: '直饮水',
  deadline: '2099-01-01', publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 3,
  attachmentsVersion: 2, archiveState: 'active', sources: [], summary: '', hasDetail: true, privacy: 'team',
  attachments: [{ id: 'a1', name: '标书.pdf', contentType: 'application/pdf', size: 2048, parseStatus: 'parsed' }],
  versions: [],
};

function detailActions(overrides: Partial<DetailActions> = {}): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: BASE.id, pages: [] })), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: '标书.pdf', bytes: new Uint8Array([1, 2]), contentType: 'application/pdf' })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderDetail(item: Partial<TenderDetail>, actions: DetailActions) {
  const merged = { ...BASE, ...item } as TenderDetail;
  render(<RadarDetail
    item={merged} items={[merged]} notes={[]} analysis={null} progress={null} busy={false} error={null}
    onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
  />);
  return merged;
}

describe('P1-5 acceptance ⑧ UI copy fixes', () => {
  it('PlatformSection explains versioned local team attachment cache and account isolation/expiry', async () => {
    const api = {
      platformStatus: vi.fn().mockResolvedValue({
        state: 'live', baseUrl: 'https://rag.corp.com', displayName: '张三', source: 'platform',
        features: { tenderRadar: true }, datasets: [], firstRun: false, remembered: true,
      }),
      platformRefreshKnowledge: vi.fn().mockResolvedValue({ ok: true }),
      platformLogout: vi.fn().mockResolvedValue({ ok: true }),
      getSettings: vi.fn().mockResolvedValue({ rag: { bindings: [] } }),
      listAgents: vi.fn().mockResolvedValue([]),
      saveRagSettings: vi.fn().mockResolvedValue({ ok: true }),
      on: () => () => {},
    } as never;
    render(<PlatformSection api={api} />);
    expect(await screen.findByText('团队附件按版本缓存在本机')).toBeTruthy();
    expect(screen.getByText('商机列表与公告原文在打开时从平台实时取用；团队附件为加速预览会按内容版本缓存在本机（按账号隔离，可在失效或退出时清除）；我的批注与手动商机只保存在本机。')).toBeTruthy();
    expect(screen.queryByText('实时取，不下载到本机')).toBeNull();
    expect(screen.queryByText(/本机只留「默认选哪个数据集」这一个选择/)).toBeNull();
  });

  it('attachment tab uses the versioned cache copy and archived read-only status line', () => {
    const actions = detailActions();
    renderDetail({ attachments: [{ id: 'a1', name: '标书.pdf', contentType: 'application/pdf', size: 2048, parseStatus: 'parsed' }] }, actions);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(screen.getByText('团队附件按当前内容版本缓存在本机（小于 2 MB）；平台更新或归档后会重新读取。')).toBeTruthy();
    expect(screen.queryByText('团队附件首次打开会读取一次，小于 2 MB 的文件随后缓存在本机。')).toBeNull();
    expect(screen.queryByTestId('attachment-archived-status')).toBeNull();
    cleanup();

    renderDetail({ archiveState: 'archived', attachmentsVersion: 3, attachments: [] }, detailActions({ listAttachmentCopies: vi.fn(async () => []) }));
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(screen.getByTestId('attachment-archived-status').textContent)
      .toBe('已归档 · 附件只读；平台清空或替换后，本机已下载副本仍可查看。');
  });
});

describe('P1-5 acceptance ③ archived local copies and platform-unavailable state', () => {
  it('shows archived superseded local copies and opens them without calling network readAttachment', async () => {
    const copy: AttachmentCopy = {
      attachmentId: 'a1', attachmentsVersion: 1, name: '旧标书.pdf', contentType: 'application/pdf',
      sizeBytes: 2048, downloadedAt: 1, lastAccessAt: 2, superseded: 1, archivedOwner: 1,
    };
    const readAttachment = vi.fn(async () => { throw new Error('should not call network/current read'); });
    const readAttachmentCopy = vi.fn(async () => ({ name: copy.name, bytes: new Uint8Array([5, 6]), contentType: copy.contentType }));
    const openAttachmentCopy = vi.fn(async () => undefined);
    const saveAttachmentCopy = vi.fn(async () => undefined);
    const actions = detailActions({
      readAttachment, readAttachmentCopy, openAttachmentCopy, saveAttachmentCopy,
      listAttachmentCopies: vi.fn(async () => [copy]),
    });
    renderDetail({ archiveState: 'archived', attachmentsVersion: 2, attachments: [] }, actions);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    const copies = await screen.findByTestId('attachment-local-copies');
    expect(copies.textContent).toContain('本机已下载副本');
    expect(copies.textContent).toContain('平台已替换/清空 · 本机副本');
    expect(copies.textContent).toContain('平台已清空该附件；本机保留了此前下载的副本');
    const row = within(copies).getByTestId('attachment-row');
    fireEvent.click(within(row).getByRole('button', { name: '在本机打开' }));
    await waitFor(() => expect(openAttachmentCopy).toHaveBeenCalledTimes(1));
    expect(readAttachment).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByRole('button', { name: '预览' }));
    await waitFor(() => expect(readAttachmentCopy).toHaveBeenCalledTimes(1));
    // Save path also uses the local copy reader, never the network/current attachment path.
    fireEvent.click(within(row).getByRole('button', { name: '下载' }));
    await waitFor(() => expect(saveAttachmentCopy).toHaveBeenCalledTimes(1));
    expect(readAttachment).not.toHaveBeenCalled();
  });

  it('archived with no attachments and no local copy says platform did not provide it (not a network error)', async () => {
    const actions = detailActions({ listAttachmentCopies: vi.fn(async () => []) });
    renderDetail({ archiveState: 'archived', attachmentsVersion: 4, attachments: [] }, actions);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(await screen.findByText('平台未提供该附件（已清空或已替换）')).toBeTruthy();
    expect(screen.getByText(/不是网络错误/)).toBeTruthy();
  });

  it('does not show the platform-unavailable terminal state before local copies finish loading', async () => {
    let finish: ((copies: AttachmentCopy[]) => void) | undefined;
    const pending = new Promise<AttachmentCopy[]>((resolvePromise) => { finish = resolvePromise; });
    const actions = detailActions({ listAttachmentCopies: vi.fn(() => pending) });
    renderDetail({ archiveState: 'archived', attachmentsVersion: 4, attachments: [] }, actions);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(screen.queryByText('平台未提供该附件（已清空或已替换）')).toBeNull();
    expect(screen.getByText('正在读取本机附件副本…')).toBeTruthy();
    await act(async () => { finish?.([]); await pending; });
    expect(await screen.findByText('平台未提供该附件（已清空或已替换）')).toBeTruthy();
  });

  it('shows an attachment cleanup warning persistently with a manual close button', async () => {
    const actions = detailActions({
      readAttachment: vi.fn(async () => ({
        name: '备注.txt', bytes: new Uint8Array([104, 105]), contentType: 'text/plain',
        warning: '附件已读取，但本机旧缓存清理失败；可稍后再次读取以重试清理。',
      })),
    });
    renderDetail({
      attachments: [{ id: 'a1', name: '备注.txt', contentType: 'text/plain', size: 2, parseStatus: 'parsed' }],
    }, actions);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    const warning = await screen.findByTestId('attachment-warning');
    expect(warning.textContent).toContain('本机旧缓存清理失败');
    // Shared feedback channel + --fb-* token layer (not a private state-banner).
    expect(warning.className).toContain('ui-fb');
    expect(warning.className).toContain('bw-decision-card');
    expect(warning.className).toContain('bw-decision-card-error');
    expect(warning.className).not.toContain('state-banner');
    expect(FEEDBACK_CSS).toContain('--fb-risk');
    expect(FEEDBACK_CSS).toContain('.ui-fb');
    // Persistent until the user explicitly closes it.
    expect(screen.getByTestId('attachment-warning')).toBeTruthy();
    fireEvent.click(within(warning).getByRole('button', { name: '关闭' }));
    expect(screen.queryByTestId('attachment-warning')).toBeNull();
  });

  it('uses the shared DecisionCard for persistent attachment read errors with manual close', async () => {
    const actions = detailActions({
      readAttachment: vi.fn(async () => { throw new Error('平台未提供该附件（已清空或已替换）'); }),
    });
    renderDetail({
      attachments: [{ id: 'a1', name: '备注.txt', contentType: 'text/plain', size: 2, parseStatus: 'parsed' }],
    }, actions);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    const errorCard = await screen.findByTestId('attachment-error');
    expect(errorCard.className).toContain('ui-fb');
    expect(errorCard.className).toContain('bw-decision-card-error');
    expect(errorCard.className).not.toContain('state-banner');
    expect(errorCard.textContent).toContain('平台未提供该附件（已清空或已替换）');
    fireEvent.click(within(errorCard).getByRole('button', { name: '关闭' }));
    expect(screen.queryByTestId('attachment-error')).toBeNull();
  });
});
