/**
 * 版本回看（UI）— 组件级回归。
 *
 * 版本快照本来就存在（`version-store.ts`），但用户看不到、也回不去，
 * 于是「旧稿读丢了就重写一遍」（审计 §4 差距 8）。这里钉住四件事：
 *  1. 历史版本列表：时间 + 章节数 + 大小 + 备注，最新在前；
 *  2. 预览某一版的正文（读的是该版本的快照，不是当前稿）；
 *  3. 「恢复这一版」必须经确认才回调，取消则不动任何文件；
 *  4. 预览读取失败 / 取消竞态下面板必须诚实：spinner 停、错误说出来、
 *     不往进程里漏 unhandled rejection（见「预览读取失败 / 取消竞态」）。
 *
 * 另外钉住两条**失败时的形状**（同族缺陷：`await` 之后才清状态、且没有 catch）：
 *  5. 版本索引读失败 → 「正在读取版本…」必须结束，给可见错误 + 真的能重试的入口；
 *  6. 恢复失败 → 按钮必须从「正在恢复…」恢复，错误可见且可再试一次；
 * 两条都要求：卸载后迟到的失败不写状态、也不留 unhandled rejection。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useState } from 'react';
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
  it('uses the in-app ConfirmModal (no window.confirm) and restores exactly that version', async () => {
    makeStore(history());
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    const { onRestore } = renderPanel();

    fireEvent.click(await screen.findByTestId('version-row-1'));
    await screen.findByTestId('version-preview');
    fireEvent.click(screen.getByTestId('version-restore'));

    const modal = await screen.findByTestId('version-restore-confirm');
    expect(modal.getAttribute('role')).toBe('dialog');
    expect(modal.textContent).toContain('把当前稿恢复到 v1？');
    expect(modal.textContent).toContain('当前内容会先存成一条新版本（历史不会被覆盖），恢复后的正文再存一条新版本。');
    expect(onRestore).not.toHaveBeenCalled();
    const confirmButton = screen.getByTestId('version-restore-confirm-confirm');
    expect(confirmButton.textContent).toContain('确认恢复');
    fireEvent.click(confirmButton);

    await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('version-restore-confirm')).toBeNull());
    expect(onRestore.mock.calls[0][0]).toMatchObject({ version: 1 });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('does nothing when the confirmation is dismissed (button, Esc or backdrop) and keeps the panel open', async () => {
    makeStore(history());
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const { onRestore } = renderPanel();

    fireEvent.click(await screen.findByTestId('version-row-2'));
    await screen.findByTestId('version-preview');
    fireEvent.click(screen.getByTestId('version-restore'));
    await screen.findByTestId('version-restore-confirm');
    fireEvent.click(screen.getByTestId('version-restore-confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('version-restore-confirm')).toBeNull());
    expect(screen.getByRole('dialog', { name: '版本历史' })).toBeTruthy();

    fireEvent.click(screen.getByTestId('version-restore'));
    await screen.findByTestId('version-restore-confirm');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('version-restore-confirm')).toBeNull());
    // Esc 只关确认框，不关版本历史面板。
    expect(screen.getByRole('dialog', { name: '版本历史' })).toBeTruthy();

    fireEvent.click(screen.getByTestId('version-restore'));
    await screen.findByTestId('version-restore-confirm');
    fireEvent.mouseDown(screen.getByTestId('version-restore-confirm-backdrop'));
    await waitFor(() => expect(screen.queryByTestId('version-restore-confirm')).toBeNull());
    expect(screen.getByRole('dialog', { name: '版本历史' })).toBeTruthy();
    expect(onRestore).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
});

/**
 * 可控的读取替身：`index.json` 立刻返回，其余每次快照读取都挂起，由用例自己决定
 * 什么时候成功 / 失败。
 *
 * 「读完之前面板已经卸载」「慢读回来时用户已经切了章」这类竞态只有这样才排得稳：
 * 用 `vi.fn(async () => { throw … })` 只能测「一上来就失败」，测不到「取消之后才失败」。
 */
function controllableStore(files: Record<string, string>) {
  const pending = new Map<string, { resolve(value: unknown): void; reject(reason: unknown): void }>();
  const readResult = (path: string) => ({ ok: true as const, op: 'read', path, content: files[path] });
  const workspaceRead = vi.fn(({ path }: { path: string }) => (path === 'output/versions/index.json'
    ? Promise.resolve(readResult(path))
    : new Promise<unknown>((resolve, reject) => { pending.set(path, { resolve, reject }); })));
  (window as any).sparkii = {
    workspaceRead,
    workspaceWrite: vi.fn(async ({ path }: { path: string }) => ({ ok: true, op: 'write', path })),
  };
  return {
    workspaceRead,
    /** 等到组件真的发出了这条读取，后面的「成功后 / 失败后」才不是和空气赛跑。 */
    async waitForRead(path: string) {
      await waitFor(() => {
        if (!pending.has(path)) throw new Error(`组件还没发起这条读取：${path}`);
      });
    },
    resolveRead(path: string) { pending.get(path)?.resolve(readResult(path)); },
    rejectRead(path: string, reason: unknown) { pending.get(path)?.reject(reason); },
  };
}

/**
 * 进程级 unhandled rejection 探针。
 *
 * `void (async () => …)()` 里没人接的失败不会冒回当前用例的调用栈，而是脱出测试、
 * 变成进程级 unhandled rejection —— 这就是把 CI 弄红两次的那个形状，普通断言看不见它。
 * 要断言「它没有发生」，只能挂进程监听器，并在事件循环把 rejection 派发完之后再看。
 */
function watchUnhandledRejections() {
  const seen: unknown[] = [];
  const proc = (globalThis as unknown as {
    process: { on(e: string, f: (r: unknown) => void): void; off(e: string, f: (r: unknown) => void): void };
  }).process;
  const onRejection = (reason: unknown) => { seen.push(reason); };
  proc.on('unhandledRejection', onRejection);
  return {
    seen,
    /** Node 在微任务清空之后才派发 `unhandledRejection`；多等几轮宏任务足够。 */
    async settle() {
      for (let i = 0; i < 3; i += 1) await new Promise((resolve) => { setTimeout(resolve, 0); });
    },
    stop() { proc.off('unhandledRejection', onRejection); },
  };
}

describe('预览读取失败 / 取消竞态', () => {
  it('stops the spinner and shows the read error instead of spinning forever', async () => {
    const store = controllableStore(history());
    const rejections = watchUnhandledRejections();
    try {
      renderPanel();
      const snapshot = 'output/versions/v2/01-投标函.md';
      await store.waitForRead(snapshot);
      // 先确认它确实进过加载态：否则「spinner 停了」这句话可能是空的（从来没转过）。
      expect(screen.getByTestId('version-preview').textContent).toContain('正在读取…');

      store.rejectRead(snapshot, new Error('读取版本快照失败：EACCES'));

      // 用户能看见错误，而不是面板安静地停在「正在读取…」。
      await waitFor(() => expect(screen.getByTestId('version-panel-error').getAttribute('data-empty'))
        .toBe('false'));
      expect(screen.getByTestId('version-panel-error').textContent).toContain('读取版本快照失败');
      // 加载态必须结束（spinner 不再显示）。
      expect(screen.getByTestId('version-preview').textContent).not.toContain('正在读取…');

      // 失败不许脱出面板变成进程级 unhandled rejection。
      await rejections.settle();
      expect(rejections.seen.map(String)).toEqual([]);
    } finally {
      rejections.stop();
    }
  });

  it('does not leak a rejection when the read fails after the panel is unmounted', async () => {
    const store = controllableStore(history());
    const rejections = watchUnhandledRejections();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderPanel();
      const snapshot = 'output/versions/v2/01-投标函.md';
      await store.waitForRead(snapshot);

      // 用户关掉面板 —— effect 清理把 cancelled 置真，读取还在飞。
      cleanup();
      store.rejectRead(snapshot, new Error('workspaceRead is not a function'));
      await rejections.settle();

      // 取消之后才失败的读取既不该漏成 unhandled rejection（CI 就是被这一条弄红的），
      // 也不该再往面板的 state 上写。注意：React 19 已经不再为「卸载后 setState」
      // 发那句告警了（它只是静默 no-op），所以「有没有告警」不能当主要判据 ——
      // 这里的 console.error 全量留底只是保证取消路径不带任何告警噪音，
      // 真正的红/绿由上面那条 unhandled rejection 决定；
      // 「取消后的失败不得改写面板」由下一例（已挂载但已切章）直接断言 DOM。
      expect(rejections.seen.map(String)).toEqual([]);
      expect(consoleError.mock.calls.map((args) => args.map(String).join(' '))).toEqual([]);
    } finally {
      consoleError.mockRestore();
      rejections.stop();
    }
  });

  it('ignores a stale read that fails after the panel switched chapters', async () => {
    const store = controllableStore(history());
    const rejections = watchUnhandledRejections();
    try {
      renderPanel();
      const stale = 'output/versions/v2/01-投标函.md';
      await store.waitForRead(stale);

      // 慢读还在飞的时候用户切了章：这一章的读取先回来并渲染成功。
      fireEvent.click(screen.getByTestId('version-preview-chapter-3'));
      const fresh = 'output/versions/v2/03-技术方案.md';
      await store.waitForRead(fresh);
      store.resolveRead(fresh);
      await waitFor(() => expect(screen.getByTestId('version-preview').textContent)
        .toContain('第二版技术方案正文。'));

      // 旧读取现在才失败：它已经是被取消的那一次，不许改写面板。
      store.rejectRead(stale, new Error('慢读失败'));
      await rejections.settle();

      expect(rejections.seen.map(String)).toEqual([]);
      expect(screen.getByTestId('version-preview').textContent).toContain('第二版技术方案正文。');
      expect(screen.getByTestId('version-panel-error').getAttribute('data-empty')).toBe('true');
    } finally {
      rejections.stop();
    }
  });

  it('still shows the preview text and no error when the read succeeds', async () => {
    makeStore(history());
    renderPanel();
    const preview = screen.getByTestId('version-preview');

    await waitFor(() => expect(preview.textContent).toContain('第一版投标函正文。'));
    expect(preview.textContent).not.toContain('正在读取…');
    expect(screen.getByTestId('version-panel-error').getAttribute('data-empty')).toBe('true');
    expect(screen.getByTestId('version-panel-error').textContent).toBe('');
  });
});

/**
 * 同族缺陷之一：版本索引的读取在 `await` 之后才写状态、且没有 catch。
 * 失败时用户看到的是**永久**「正在读取版本…」，而我们连一条指向它的错误都没有。
 * （预览那一支已由「预览读取失败 / 取消竞态」钉住，这一组补的是索引本身。）
 */
describe('版本索引读取失败', () => {
  it('结束加载态、显示可重试的失败态，且不漏 unhandled rejection', async () => {
    const rejections = watchUnhandledRejections();
    try {
      const { api } = makeStore(history());
      const readOk = api.workspaceRead.getMockImplementation();
      api.workspaceRead.mockRejectedValue(new Error('EACCES: 工作区不可读'));
      renderPanel();

      // 红：读失败后这一行永远在——用户没有别的路可走。
      await waitFor(() => expect(screen.queryByText('正在读取版本…')).toBeNull());

      const error = screen.getByTestId('version-index-error');
      expect(error.getAttribute('role')).toBe('alert');
      // 文案只说能验证的观察 + 下一步做什么。
      expect(error.textContent).toContain('版本列表读取失败');
      expect(error.textContent).toContain('EACCES');
      expect(error.textContent).not.toContain('未知错误');
      // 失败不是「还没有历史版本」——那是另一个结论（缺失 ≠ 空）。
      expect(screen.queryByText(/还没有历史版本/)).toBeNull();

      // 重试入口是真的再读一遍，不是只把文案换掉。
      api.workspaceRead.mockImplementation(readOk!);
      fireEvent.click(screen.getByTestId('version-index-retry'));
      expect(await screen.findByTestId('version-row-2')).toBeTruthy();
      expect(screen.queryByTestId('version-index-error')).toBeNull();

      await rejections.settle();
      expect(rejections.seen.map(String)).toEqual([]);
    } finally {
      rejections.stop();
    }
  });

  it('卸载之后才失败：不写状态、不漏 unhandled rejection', async () => {
    const rejections = watchUnhandledRejections();
    try {
      const { api } = makeStore(history());
      let fail!: (reason: unknown) => void;
      api.workspaceRead.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
      const { unmount } = render(
        <VersionPanel sessionId="s1" chapters={CHAPTERS} currentVersion={2} onRestore={vi.fn()} onClose={vi.fn()} />,
      );
      unmount();
      fail(new Error('面板已关闭'));
      await rejections.settle();
      expect(rejections.seen.map(String)).toEqual([]);
    } finally {
      rejections.stop();
    }
  });
});

/**
 * 同族缺陷之二：`restore()` 在 `await onRestore()` 之后才 `setRestoring(false)`，且没有 catch。
 * 拒绝时按钮永远停在「正在恢复…」，正文有没有被改用户也不知道。
 */
describe('恢复失败', () => {
  it('按钮从「正在恢复…」恢复可用、错误可见、可直接重试', async () => {
    const rejections = watchUnhandledRejections();
    try {
      makeStore(history());
      const onRestore = vi.fn(async () => { throw new Error('EBUSY: 目标文件被占用'); });
      renderPanel(onRestore);

      fireEvent.click(await screen.findByTestId('version-row-1'));
      await screen.findByTestId('version-preview');
      fireEvent.click(screen.getByTestId('version-restore'));
      fireEvent.click(await screen.findByTestId('version-restore-confirm-confirm'));

      // 失败后按钮仍是 disabled 的「正在恢复…」。
      await waitFor(() => expect(screen.getByTestId('version-restore').textContent).toContain('恢复这一版'));
      expect(screen.getByTestId('version-restore').hasAttribute('disabled')).toBe(false);

      const error = screen.getByTestId('version-panel-error');
      expect(error.textContent).toContain('恢复该版本失败');
      expect(error.textContent).toContain('当前章节内容未改动');
      expect(error.textContent).toContain('EBUSY');

      // 同一个按钮就是重试入口：下一次成功，错误必须消失。
      onRestore.mockResolvedValueOnce(true);
      fireEvent.click(screen.getByTestId('version-restore'));
      fireEvent.click(await screen.findByTestId('version-restore-confirm-confirm'));
      await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId('version-panel-error').getAttribute('data-empty')).toBe('true'));

      await rejections.settle();
      expect(rejections.seen.map(String)).toEqual([]);
    } finally {
      rejections.stop();
    }
  });

  it('卸载之后才失败：不写状态、不漏 unhandled rejection', async () => {
    const rejections = watchUnhandledRejections();
    try {
      makeStore(history());
      let fail!: (reason: unknown) => void;
      const onRestore = vi.fn(() => new Promise<boolean>((_resolve, reject) => { fail = reject; }));
      const { unmount } = render(
        <VersionPanel sessionId="s1" chapters={CHAPTERS} currentVersion={2} onRestore={onRestore} onClose={vi.fn()} />,
      );
      fireEvent.click(await screen.findByTestId('version-row-1'));
      await screen.findByTestId('version-preview');
      fireEvent.click(screen.getByTestId('version-restore'));
      fireEvent.click(await screen.findByTestId('version-restore-confirm-confirm'));
      await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(1));
      unmount();
      fail(new Error('面板已关闭'));
      await rejections.settle();
      expect(rejections.seen.map(String)).toEqual([]);
    } finally {
      rejections.stop();
    }
  });
});

function PanelHarness({ onRestore = vi.fn(async () => true), onClose }: { onRestore?: (v: any) => Promise<boolean>; onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>版本 v2</button>
      {open && (
        <VersionPanel
          sessionId="s1"
          chapters={CHAPTERS}
          currentVersion={2}
          onRestore={onRestore}
          onClose={() => { setOpen(false); onClose?.(); }}
        />
      )}
    </div>
  );
}

describe('B-12 版本历史弹窗可访问性与恢复守卫', () => {
  it('Esc 关闭、遮罩关闭，关闭后焦点还给触发按钮', async () => {
    makeStore(history());
    render(<PanelHarness />);
    const trigger = screen.getByRole('button', { name: '版本 v2' });
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByRole('dialog', { name: '版本历史' });
    await screen.findAllByTestId(/^version-row-/);
    const close = screen.getByRole('button', { name: '关闭' });
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '版本历史' })).toBeNull());
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    await screen.findByRole('dialog', { name: '版本历史' });
    fireEvent.click(screen.getByTestId('version-backdrop'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '版本历史' })).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it('Tab 焦点在面板内循环（首尾互跳）', async () => {
    makeStore(history());
    renderPanel();
    await screen.findAllByTestId(/^version-row-/);
    const close = screen.getByRole('button', { name: '关闭' });
    const last = screen.getByTestId('version-restore');
    close.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
  });

  it('确认框打开时 Tab 焦点圈在确认框内（首尾互跳）', async () => {
    makeStore(history());
    renderPanel();
    fireEvent.click(await screen.findByTestId('version-row-1'));
    await screen.findByTestId('version-preview');
    fireEvent.click(screen.getByTestId('version-restore'));
    const modal = await screen.findByTestId('version-restore-confirm');
    expect(modal.contains(document.activeElement)).toBe(true);
    const firstBtn = screen.getByTestId('version-restore-confirm-close');
    const lastBtn = screen.getByTestId('version-restore-confirm-confirm');
    lastBtn.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(firstBtn);
    firstBtn.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastBtn);
  });

  it('恢复中禁止 Esc/遮罩/关闭按钮，并显示「正在恢复…」；失败错误留在面板内', async () => {
    makeStore(history());
    let finish!: (value: boolean) => void;
    const onRestore = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const { onClose } = renderPanel(onRestore);
    fireEvent.click(await screen.findByTestId('version-row-1'));
    await screen.findByTestId('version-preview');
    fireEvent.click(screen.getByTestId('version-restore'));
    fireEvent.click(await screen.findByTestId('version-restore-confirm-confirm'));
    await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(1));

    expect(screen.getByTestId('version-restoring').textContent).toContain('正在恢复…');
    const dialog = screen.getByRole('dialog', { name: '版本历史' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    // 即使焦点掉到 body，Tab 也会被拉回面板内（不跑到背景）。
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect((screen.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('version-restore') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('version-backdrop'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '版本历史' })).toBeTruthy();

    finish(false);
    await waitFor(() => expect(screen.getByTestId('version-panel-error').textContent).toContain('恢复该版本失败'));
    expect(screen.getByTestId('version-panel-error').getAttribute('data-empty')).toBe('false');
    expect(screen.getByRole('dialog', { name: '版本历史' })).toBeTruthy();
    expect((screen.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
