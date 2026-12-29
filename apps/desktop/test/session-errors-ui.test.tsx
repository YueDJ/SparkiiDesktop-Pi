import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { StandardChatSurface } from '../src/surface/standard-chat.js';
import { normalizeSessionEntries as normalizeDesktopSessionEntries } from '../src/surface/normalize.js';
import { clearSessionErrorDismissals } from '../src/surface/session-error-dismissals.js';
import BidChatSurface from '../agents/bid-writing/surface/bid-chat.js';
import { RadarChatSurface } from '../agents/tender-radar/surface/components/radar-chat-surface.js';
import { ErrorProvider, applyChatEvent, createMemoryErrorStore, Shell, normalizeSessionEntries, useErrors } from '@sparkii/ui';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  for (const sessionId of ['s1', 's2', 's-other', 's-unstable', 's-ts', 's-switch', 's-chunk']) {
    clearSessionErrorDismissals(sessionId);
  }
  try { localStorage.clear(); } catch { /* ignore */ }
});

function makeApi(over: Record<string, unknown> = {}) {
  const channels: Record<string, (p: any) => void> = {};
  const api = {
    on: vi.fn((channel: string, cb: any) => { channels[channel] = cb; return () => {}; }),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatSession: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's1' }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    setChatModel: vi.fn().mockResolvedValue({ ok: true }),
    setChatThinkingLevel: vi.fn().mockResolvedValue({ ok: true }),
    listThinkingLevels: vi.fn().mockResolvedValue(['off', 'medium', 'high']),
    chooseWorkspace: vi.fn().mockResolvedValue({}),
    openWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getPathForFile: vi.fn((file: File) => `C:/downloads/${file.name}`),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    ...over,
  };
  (window as any).sparkii = api;
  return { api, channels };
}

const actions = {
  newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}), readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
  openSettings: vi.fn(),
};

function props(session: any, over: Record<string, unknown> = {}) {
  return {
    agent: { id: 'general', name: '通用智能体', surfaceType: 'chat' },
    sessionId: 's1', mode: 'live' as const, session, actions, ...over,
  };
}

function dismissalStorageKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key?.startsWith('sparkii:chat-dismissed-errors:')) keys.push(key);
  }
  return keys;
}

async function sendText(text: string) {
  const input = await screen.findByTestId('composer-input') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: text } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
  return input;
}

describe('session/error visible & recoverable', () => {
  it('history failed assistant (empty content + errorMessage) renders persistent dismissible error banner and retry', async () => {
    const { api } = makeApi();
    const entries = normalizeSessionEntries([
      { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '帮我写技术方案' }] } },
      { type: 'message', id: 'm2', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
    ]);
    render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    const banner = screen.getByTestId('chat-error-banner');
    expect(banner.textContent).toContain('Request timed out.');
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    fireEvent.click(screen.getByTestId('composer-input'));
  });

  it('empty assistant message shows explicit empty-response hint instead of blank timeline', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', id: 'm1', message: { role: 'assistant', content: [], stopReason: 'stop' } },
    ]);
    const failed = entries.find((e) => e.kind === 'message' && e.role === 'assistant') as any;
    expect(failed?.errorMessage).toContain('空响应');
  });

  it('live model timeout/400 runtime_error shows persistent banner with problemCode, clears busy, and retry resends', async () => {
    const { api, channels } = makeApi();
    render(<StandardChatSurface {...props({ entries: [], streaming: false, meta: {} }, { api })} />);
    await sendText('写第一章');
    expect(api.promptSession).toHaveBeenCalledTimes(1);
    act(() => {
      channels['chat-event']({
        sessionId: 's1', type: 'runtime_error', message: 'Request timed out.',
        errorId: 'err-1', problemCode: 'E-1234567890AB', traceId: 'trace-1',
      });
    });
    const banner = screen.getByTestId('chat-error-banner');
    expect(banner.textContent).toContain('Request timed out.');
    expect(banner.textContent).toContain('E-1234567890AB');
    expect(screen.getByTestId('composer-send').getAttribute('aria-label')).not.toBe('停止');
    fireEvent.click(screen.getByTestId('chat-error-retry'));
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledTimes(2));
    // 不自动消失
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByTestId('chat-error-banner')).toBeNull(); // retry 清掉陈旧错误条
  });

  it('session_unbound clears busy/stopping and shows interruption error with retry', async () => {
    const { api, channels } = makeApi();
    render(<StandardChatSurface {...props({ entries: [], streaming: false, meta: {} }, { api })} />);
    await sendText('继续写');
    expect(screen.getByTestId('composer-send').getAttribute('aria-label')).toBe('停止');
    act(() => { channels['chat-event']({ sessionId: 's1', type: 'session_unbound' }); });
    expect(screen.getByTestId('composer-send').getAttribute('aria-label')).not.toBe('停止');
    const banner = screen.getByTestId('chat-error-banner');
    expect(banner.textContent).toContain('会话进程已中断');
    fireEvent.click(screen.getByTestId('chat-error-retry'));
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledTimes(2));
  });

  it('followUp failure keeps the draft/input and shows a reason', async () => {
    const { api } = makeApi({
      promptSession: vi.fn().mockRejectedValue(new Error('session s1 has no current prompt turn')),
    });
    render(<StandardChatSurface {...props({ entries: [], streaming: true, meta: {} }, { api })} />);
    const input = await sendText('追加这段');
    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('has no current prompt turn');
    expect(screen.getByTestId('send-unsent-marker')).toBeTruthy();
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('追加这段');
    expect(input.value).toBe('追加这段');
  });

  it('reopened retry-success history (context_edit recovery) shows success text without permanent error banner', async () => {
    const { api } = makeApi();
    const entries = normalizeSessionEntries([
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
      { type: 'context_edit', id: 'ce1', targetId: 'f1', replacement: null },
      { type: 'message', id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: '重试成功正文' }], stopReason: 'stop' } },
    ]);
    render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    expect(screen.getByText('重试成功正文')).toBeTruthy();
  });

  it('all three chat surfaces suppress banners for a failed attempt recovered by later success in the same turn', async () => {
    const { api } = makeApi();
    const recoveredEntries = [
      { kind: 'message', id: 'u1', role: 'user', text: '写方案', streaming: false },
      { kind: 'message', id: 'f1', role: 'assistant', text: '', streaming: false, errorMessage: 'Request timed out.', stopReason: 'error' },
      { kind: 'message', id: 's1', role: 'assistant', text: '重试成功正文', streaming: false, stopReason: 'stop' },
    ];
    const session = { entries: recoveredEntries, streaming: false, meta: {} };
    const { unmount } = render(<StandardChatSurface {...props(session, { api })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    expect(screen.getByText('重试成功正文')).toBeTruthy();
    unmount();
    const bid = render(
      <BidChatSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' }}
        sessionId="s1"
        mode="live"
        session={session as any}
        actions={actions as any}
        title="标书"
      />,
    );
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    expect(screen.getByText('重试成功正文')).toBeTruthy();
    bid.unmount();
    render(
      <RadarChatSurface
        agent={{ id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }}
        sessionId="s1"
        mode="live"
        session={session as any}
        actions={actions as any}
        title="雷达"
      />,
    );
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    expect(screen.getByText('重试成功正文')).toBeTruthy();
  });

  it('BUG-2 manual retry success across a new user message clears old failure bars on all three surfaces', async () => {
    const { api } = makeApi();
    const raw = [
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '【STUB:FAIL_ONCE】' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 Bad Request' } },
      { type: 'message', id: 'u2', message: { role: 'user', content: [{ type: 'text', text: '【STUB:FAIL_ONCE】' }] } },
      { type: 'message', id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: 'FAIL_ONCE_RECOVERED_OK' }], stopReason: 'stop' } },
    ];
    const entries = normalizeSessionEntries(raw);
    const session = { entries, streaming: false, meta: {} };
    const { unmount } = render(<StandardChatSurface {...props(session, { api })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    expect(screen.getByText('FAIL_ONCE_RECOVERED_OK')).toBeTruthy();
    unmount();
    const bid = render(
      <BidChatSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' }}
        sessionId="s1"
        mode="live"
        session={session as any}
        actions={actions as any}
        title="标书"
      />,
    );
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    expect(screen.getByText('FAIL_ONCE_RECOVERED_OK')).toBeTruthy();
    bid.unmount();
    render(
      <RadarChatSurface
        agent={{ id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }}
        sessionId="s1"
        mode="live"
        session={session as any}
        actions={actions as any}
        title="雷达"
      />,
    );
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    expect(screen.getByText('FAIL_ONCE_RECOVERED_OK')).toBeTruthy();
  });

  it('BUG-3 dismissing live error also closes historical fallback and stays dismissed across reopen/switch', async () => {
    const { api, channels } = makeApi();
    const raw = [
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '【STUB:EMPTY】' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'stop' } },
    ];
    const entries = normalizeSessionEntries(raw);
    const reason = '模型返回了空响应（没有正文、思考或工具调用）';
    const { unmount } = render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    act(() => {
      channels['chat-event']({
        sessionId: 's1', type: 'runtime_error', message: reason,
        errorId: 'err-empty', problemCode: 'E-1234567890AB', traceId: 'trace-empty',
      });
    });
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('chat-error-banner')).toBeNull());
    unmount();

    // 重开同一会话：历史失败 assistant 仍在 JSONL，但关闭状态持久化，不再复活回退条。
    const reopened = render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(raw), streaming: false, meta: {} }, { api })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    reopened.unmount();

    // 切换到另一个会话：同一文案的新会话不受旧会话关闭状态影响，仍可见。
    const other = render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(raw), streaming: false, meta: {} }, { api, sessionId: 's2' })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    other.unmount();

    // 切回原会话：仍保持关闭。
    render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(raw), streaming: false, meta: {} }, { api })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
  });

  it('BUG-3 dismissing a historical banner persists across reopen/switch and renders again in another session', async () => {
    const { api } = makeApi();
    const raw = [
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
    ];
    const first = render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(raw), streaming: false, meta: {} }, { api })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    first.unmount();

    const reopened = render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(raw), streaming: false, meta: {} }, { api })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    reopened.unmount();

    render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(raw), streaming: false, meta: {} }, { api, sessionId: 's-switch' })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
  });

  it('BUG-3 dismissal storage stores only opaque ids (no body/error/path) and session deletion purges it', async () => {
    const { api, channels } = makeApi();
    const secretBody = 'SECRET_ASSISTANT_BODY_123';
    const secretError = '400: SECRET_PROVIDER_ERR_C:/secret/path';
    const raw = [
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f-secret', message: {
        role: 'assistant',
        content: [{ type: 'text', text: secretBody }],
        stopReason: 'error',
        errorMessage: secretError,
      } },
    ];
    // 旧版 v1 明文存储遗留：读取/关闭时应被清理，不再作为有效数据使用。
    localStorage.setItem('sparkii:chat-dismissed-errors:v1:s1', JSON.stringify({
      keys: [secretBody], reasons: [{ reason: secretError, at: 1 }],
    }));
    const entries = normalizeSessionEntries(raw);
    const first = render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    const stored = dismissalStorageKeys().map((key) => localStorage.getItem(key) ?? '').join('\n');
    expect(stored).toContain('"version":2');
    for (const secret of [secretBody, secretError, 'SECRET_PROVIDER_ERR', 'SECRET_ASSISTANT_BODY', 'C:/secret']) {
      expect(stored).not.toContain(secret);
    }
    expect(dismissalStorageKeys().some((key) => key.endsWith(':s1'))).toBe(true);

    // 主进程删除/隐私擦除会话发出 session-deleted：renderer 清对应 localStorage 键并取消抑制。
    const onDeleted = channels['session-deleted'];
    expect(typeof onDeleted).toBe('function');
    act(() => { onDeleted?.({ sessionId: 's1' }); });
    expect(dismissalStorageKeys().filter((key) => key.endsWith(':s1'))).toEqual([]);
    // 未带标识的旧 key 也不复存在。
    expect(localStorage.getItem('sparkii:chat-dismissed-errors:v1:s1')).toBeNull();
    first.unmount();
  });

  it('BUG-3 localStorage write failure keeps in-memory dismissals across remount without leaking to other sessions', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    });
    try {
      const { api } = makeApi();
      const raw = [
        { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
        { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
        { type: 'message', id: 'u2', message: { role: 'user', content: [{ type: 'text', text: '再试' }] } },
        { type: 'message', id: 'f2', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
      ];
      const entries = normalizeSessionEntries(raw);
      const first = render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
      expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(2);
      fireEvent.click(screen.getAllByTestId('chat-error-dismiss')[0]!);
      expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
      fireEvent.click(screen.getByTestId('chat-error-dismiss'));
      expect(screen.queryByTestId('chat-error-banner')).toBeNull();
      first.unmount();

      // 写 localStorage 抛错后，内存回退权威：重新挂载同会话仍全部关闭。
      const reopened = render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
      expect(screen.queryByTestId('chat-error-banner')).toBeNull();
      reopened.unmount();

      // 另一个会话不受内存回退污染。
      render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api, sessionId: 's-other' })} />);
      expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(2);
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('BUG-3 corrupted dismissal JSON degrades to in-memory fallback without reviving the closed error', async () => {
    const { api } = makeApi();
    const raw = [
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
    ];
    const entries = normalizeSessionEntries(raw);
    const first = render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    first.unmount();
    const key = dismissalStorageKeys().find((item) => item.endsWith(':s1'))!;
    localStorage.setItem(key, '{broken-json');

    render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
  });

  it('BUG-3 expired dismissal records are pruned on read and the failure can surface again', async () => {
    const { api } = makeApi();
    const raw = [
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
    ];
    const entries = normalizeSessionEntries(raw);
    const first = render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    first.unmount();
    const key = dismissalStorageKeys().find((item) => item.endsWith(':s1'))!;
    const parsed = JSON.parse(localStorage.getItem(key) ?? '{}');
    localStorage.setItem(key, JSON.stringify({ ...parsed, savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 }));

    render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('BUG-3 desktop normalize keeps globally unique fallback ids across custom chunks', async () => {
    const { api } = makeApi();
    const reason = 'SAME_REASON_NO_ID_NO_TIMESTAMP';
    const raw = [
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '旧请求' }] } },
      { type: 'message', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: reason } },
      { type: 'custom', id: 'c1', customType: 'workflow_step_start', data: { stepId: 'review' } },
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '新请求' }] } },
      { type: 'message', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: reason } },
    ];
    const entries = normalizeDesktopSessionEntries(raw);
    const failures = entries.filter((entry) => entry.kind === 'message' && entry.role === 'assistant' && entry.errorMessage);
    expect(failures).toHaveLength(2);
    const ids = failures.map((entry) => (entry as { sourceEntryId?: string }).sourceEntryId);
    expect(ids).toEqual(['seq:1', 'seq:4']);
    expect(new Set(ids).size).toBe(2);

    const first = render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api, sessionId: 's-chunk' })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(2);
    fireEvent.click(screen.getAllByTestId('chat-error-dismiss')[0]!);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    expect(screen.getByTestId('chat-error-retry')).toBeTruthy();
    first.unmount();

    // 同会话重开：只隐藏旧失败，新失败仍显示且可重试。
    const reopened = render(<StandardChatSurface {...props({ entries: normalizeDesktopSessionEntries(raw), streaming: false, meta: {} }, { api, sessionId: 's-chunk' })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    expect(screen.getByTestId('chat-error-retry')).toBeTruthy();
    // 关闭新失败后再次重开，两条都已精确关闭。
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    reopened.unmount();
    render(<StandardChatSurface {...props({ entries: normalizeDesktopSessionEntries(raw), streaming: false, meta: {} }, { api, sessionId: 's-chunk' })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
  });

  it('BUG-3 closing an old failure without timestamp does not suppress a later same-reason failure', async () => {
    const { api } = makeApi();
    const reason = 'Request timed out.';
    const oldRaw = [
      { type: 'message', id: 'u-old', message: { role: 'user', content: [{ type: 'text', text: '旧请求' }] } },
      { type: 'message', id: 'f-old', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: reason } },
    ];
    const first = render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(oldRaw), streaming: false, meta: {} }, { api })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    first.unmount();

    // 无时间戳：旧条目按 Pi 条目 id 哈希关闭，新事件 id 不同，同文案新失败仍显示且可重试。
    const twoRaw = [
      ...oldRaw,
      { type: 'message', id: 'u-new', message: { role: 'user', content: [{ type: 'text', text: '新请求' }] } },
      { type: 'message', id: 'f-new', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: reason } },
    ];
    const reopened = render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(twoRaw), streaming: false, meta: {} }, { api })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    expect(screen.getByTestId('chat-error-retry')).toBeTruthy();
    reopened.unmount();
  });

  it('BUG-3 no-stable-identity entries suppress only the exact current event, never a later same-text event', async () => {
    const { api } = makeApi();
    const reason = 'Request timed out.';
    const oldEntry = { kind: 'message' as const, id: 'old', role: 'assistant' as const, text: '', streaming: false, errorMessage: reason, stopReason: 'error' };
    const newEntry = { ...oldEntry, id: 'new' };
    const view = render(<StandardChatSurface {...props({ entries: [oldEntry], streaming: false, meta: {} }, { api, sessionId: 's-unstable' })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    view.rerender(<StandardChatSurface {...props({ entries: [oldEntry, newEntry], streaming: false, meta: {} }, { api, sessionId: 's-unstable' })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
  });

  it('BUG-3 timestamp reason fallback closes only older failures and keeps newer same-reason failures visible', async () => {
    const { api, channels } = makeApi();
    const reason = '模型返回了空响应（没有正文、思考或工具调用）';
    const before = render(<StandardChatSurface {...props({ entries: [], streaming: false, meta: {} }, { api, sessionId: 's-ts' })} />);
    act(() => {
      channels['chat-event']({ sessionId: 's-ts', type: 'runtime_error', message: reason, errorId: 'err-ts', problemCode: 'E-1234567890AB' });
    });
    fireEvent.click(screen.getByTestId('chat-error-dismiss'));
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    before.unmount();

    const now = Date.now();
    const tsRaw = [
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '旧' }] } },
      { type: 'message', id: 'f-old-ts', message: { role: 'assistant', content: [], stopReason: 'stop', timestamp: now - 10_000 } },
      { type: 'message', id: 'u2', message: { role: 'user', content: [{ type: 'text', text: '新' }] } },
      { type: 'message', id: 'f-new-ts', message: { role: 'assistant', content: [], stopReason: 'stop', timestamp: now + 60_000 } },
    ];
    render(<StandardChatSurface {...props({ entries: normalizeSessionEntries(tsRaw), streaming: false, meta: {} }, { api, sessionId: 's-ts' })} />);
    expect(screen.getAllByTestId('chat-error-banner')).toHaveLength(1);
  });

  it('BUG-2 live event stream clears recovered failure entries from data plane after manual retry success', async () => {
    const { api } = makeApi();
    let entries = applyChatEvent([], { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '【STUB:FAIL_ONCE】' }] } });
    entries = applyChatEvent(entries, { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 Bad Request' } });
    entries = applyChatEvent(entries, { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '【STUB:FAIL_ONCE】' }] } });
    entries = applyChatEvent(entries, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'FAIL_ONCE_RECOVERED_OK' }], stopReason: 'stop' } });
    expect(entries.some((entry) => entry.kind === 'message' && entry.role === 'assistant' && Boolean(entry.errorMessage))).toBe(false);
    expect(entries.some((entry) => entry.kind === 'message' && entry.role === 'assistant' && entry.text === 'FAIL_ONCE_RECOVERED_OK')).toBe(true);
    render(<StandardChatSurface {...props({ entries, streaming: false, meta: {} }, { api })} />);
    expect(screen.queryByTestId('chat-error-banner')).toBeNull();
    expect(screen.getByText('FAIL_ONCE_RECOVERED_OK')).toBeTruthy();
  });

  it('bid fork shows the same persistent error banner and retry for model failure', async () => {
    const { api, channels } = makeApi();
    render(
      <BidChatSurface
        agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' }}
        sessionId="s1"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions as any}
        title="标书"
      />,
    );
    await sendText('写技术方案');
    act(() => {
      channels['chat-event']({ sessionId: 's1', type: 'runtime_error', message: '400 Bad Request', errorId: 'e2', problemCode: 'E-ABCDEF123456' });
    });
    const banner = screen.getByTestId('chat-error-banner');
    expect(banner.textContent).toContain('400 Bad Request');
    expect(banner.textContent).toContain('E-ABCDEF123456');
    fireEvent.click(screen.getByTestId('chat-error-retry'));
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledTimes(2));
  });
});

describe('notification badge accurate beyond page limit and separated from approvals', () => {
  function Harness() {
    const { reportError, unreadCount } = useErrors();
    return (
      <div>
        <span data-testid="unread">{unreadCount}</span>
        <button onClick={() => { reportError('boom', { source: '系统设置' }); }}>报错</button>
      </div>
    );
  }

  it('shows 99+ badge with true unread group count aria-label and approval badge stays independent', async () => {
    const base = createMemoryErrorStore();
    const letters = (n: number) => String.fromCharCode(65 + Math.floor(n / 26) % 26) + String.fromCharCode(65 + n % 26);
    for (let i = 0; i < 150; i += 1) {
      await base.append({ id: `e-${i}`, message: '独立问题组', source: `ui-${letters(i)}`, createdAt: Date.now() + i });
    }
    render(
      <ErrorProvider store={base}>
        <Harness />
        <Shell
          active="general"
          agents={[{ id: 'general', name: '通用智能体', status: 'idle' }]}
          sessions={{}}
          pendingApprovals={2}
          statusText=""
          onNavigate={vi.fn()}
          onNewSession={vi.fn()}
        ><div /></Shell>
      </ErrorProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('unread').textContent).toBe('150'));
    const bell = screen.getByRole('button', { name: /通知/ });
    expect(bell.getAttribute('aria-label')).toContain('未读问题组 150（共 150 组）');
    expect(bell.querySelector('.ui-error-trigger-badge')?.textContent).toBe('99+');
    const approval = screen.getByRole('button', { name: /审批/ });
    expect(approval.querySelector('.ui-badge')?.textContent).toBe('2');
    expect(approval.textContent).not.toContain('150');
  });

  it('approval badge hides at zero and shows 99+ beyond 99', () => {
    const base = createMemoryErrorStore();
    const { rerender } = render(
      <ErrorProvider store={base}>
        <Shell active="general" agents={[{ id: 'general', name: '通用智能体', status: 'idle' }]} sessions={{}} pendingApprovals={0} statusText="" onNavigate={vi.fn()} onNewSession={vi.fn()}><div /></Shell>
      </ErrorProvider>,
    );
    expect(screen.getByRole('button', { name: /审批/ }).querySelector('.ui-badge')).toBeNull();
    rerender(
      <ErrorProvider store={base}>
        <Shell active="general" agents={[{ id: 'general', name: '通用智能体', status: 'idle' }]} sessions={{}} pendingApprovals={150} statusText="" onNavigate={vi.fn()} onNewSession={vi.fn()}><div /></Shell>
      </ErrorProvider>,
    );
    expect(screen.getByRole('button', { name: /审批/ }).querySelector('.ui-badge')?.textContent).toBe('99+');
  });
});
