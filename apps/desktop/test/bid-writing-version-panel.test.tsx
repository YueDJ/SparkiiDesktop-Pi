/**
 * 版本回看（UI）— 组件级回归。
 *
 * 版本快照本来就存在（`version-store.ts`），但用户看不到、也回不去，
 * 于是「旧稿读丢了就重写一遍」（审计 §4 差距 8）。这里钉住三件事：
 *  1. 历史版本列表：时间 + 章节数 + 大小 + 备注，最新在前；
 *  2. 预览某一版的正文（读的是该版本的快照，不是当前稿）；
 *  3. 「恢复这一版」必须经确认才回调，取消则不动任何文件。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import VersionPanel from '../agents/bid-writing/surface/version-panel.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  vi.unstubAllGlobals();
});

const V1_AT = Date.parse('2026-12-01T09:30:00Z');
const V2_AT = Date.parse('2026-12-02T11:05:00Z');

function makeStore(files: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(files));
  const api = {
    workspaceRead: vi.fn(async ({ path }: { path: string }) => (store.has(path)
      ? { ok: true, op: 'read', path, content: store.get(path) }
      : { ok: false, code: 'INVALID', reason: 'missing' })),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
      return { ok: true, op: 'write', path };
    }),
  };
  (window as any).sparkii = api;
  return { store, api };
}

function history(): Record<string, string> {
  return {
    'output/versions/index.json': JSON.stringify([
      {
        version: 1,
        createdAt: V1_AT,
        note: '初稿',
        bytes: 2048,
        files: { '01-投标函.md': 'h1', '03-技术方案.md': 'h2' },
      },
      {
        version: 2,
        createdAt: V2_AT,
        note: '编辑前 · 技术方案',
        bytes: 1536,
        files: { '01-投标函.md': 'h1', '03-技术方案.md': 'h2b' },
      },
    ]),
    // 版本 1 的快照物理文件（差异存储：v2 只多存了变化的那个）
    'output/versions/v1/01-投标函.md': '第一版投标函正文。',
    'output/versions/v1/03-技术方案.md': '第一版技术方案正文。',
    'output/versions/v2/03-技术方案.md': '第二版技术方案正文。',
  };
}

const CHAPTERS = [
  { id: '1', title: '投标函', file: '01-投标函.md' },
  { id: '3', title: '技术方案', file: '03-技术方案.md' },
];

function renderPanel(onRestore = vi.fn(async () => true), onClose = vi.fn()) {
  render(
    <VersionPanel
      sessionId="s1"
      chapters={CHAPTERS}
      currentVersion={2}
      onRestore={onRestore}
      onClose={onClose}
    />,
  );
  return { onRestore, onClose };
}

describe('版本历史列表', () => {
  it('lists versions newest first with time, chapter count and size', async () => {
    makeStore(history());
    renderPanel();
    const rows = await screen.findAllByTestId(/^version-row-/);
    expect(rows.map((r) => r.getAttribute('data-version'))).toEqual(['2', '1']);

    const v1 = screen.getByTestId('version-row-1');
    expect(v1.textContent).toContain('v1');
    expect(v1.textContent).toContain('初稿');
    expect(v1.textContent).toContain('2 章');
    expect(v1.textContent).toContain('2.0 KB');
    // 时间用 <time datetime> 承载，显示文案随本地化，测试不锁文案。
    expect(v1.querySelector('time')?.getAttribute('datetime')).toBe(new Date(V1_AT).toISOString());
    // 当前版本有标记，用户知道自己在哪一版。
    expect(screen.getByTestId('version-row-2').getAttribute('data-current')).toBe('true');
  });

  it('previews the text of the selected version, not the current manuscript', async () => {
    const { api } = makeStore(history());
    renderPanel();
    fireEvent.click(await screen.findByTestId('version-row-1'));

    const preview = await screen.findByTestId('version-preview');
    await waitFor(() => expect(preview.textContent).toContain('第一版投标函正文。'));
    expect(api.workspaceRead).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1', path: 'output/versions/v1/01-投标函.md',
    }));

    // 切到另一章：预览换成那一章在该版本的正文。
    fireEvent.click(screen.getByTestId('version-preview-chapter-3'));
    await waitFor(() => expect(screen.getByTestId('version-preview').textContent)
      .toContain('第一版技术方案正文。'));

    // 切到 v2：差异存储里 v2 只有变化过的文件，未变化的仍要读得到（回退到 v1）。
    fireEvent.click(screen.getByTestId('version-row-2'));
    await waitFor(() => expect(screen.getByTestId('version-preview').textContent)
      .toContain('第二版技术方案正文。'));
  });
});

describe('恢复这一版', () => {
  it('asks for confirmation and then restores exactly that version', async () => {
    makeStore(history());
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    const { onRestore } = renderPanel();

    fireEvent.click(await screen.findByTestId('version-row-1'));
    await screen.findByTestId('version-preview');
    fireEvent.click(screen.getByTestId('version-restore'));

    await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain('v1');
    expect(onRestore.mock.calls[0][0]).toMatchObject({ version: 1 });
  });

  it('does nothing when the confirmation is dismissed', async () => {
    makeStore(history());
    vi.stubGlobal('confirm', vi.fn(() => false));
    const { onRestore } = renderPanel();

    fireEvent.click(await screen.findByTestId('version-row-2'));
    await screen.findByTestId('version-preview');
    fireEvent.click(screen.getByTestId('version-restore'));

    await waitFor(() => expect(screen.getByTestId('version-restore')).toBeTruthy());
    expect(onRestore).not.toHaveBeenCalled();
  });
});
