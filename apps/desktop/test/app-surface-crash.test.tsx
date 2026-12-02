/**
 * 切换智能体时 surface 抛错，壳层不能跟着消失。
 *
 * 现场症状是整屏只剩主题底色、必须 reload。React 19 里渲染/副作用抛出的异常
 * 如果没有 error boundary，会卸载整棵树：body 只剩 `--color-bg`，侧栏、顶栏全没，
 * 与报告一致。这条用例把一个故意抛错的 surface 放进真 App，钉住「出错时显示
 * 降级提示 + 重试，而不是白屏」。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { App } from '../src/App.js';

const boom = vi.hoisted(() => ({ armed: true, renders: 0 }));

vi.mock('../src/platform/surface-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/surface-registry.js')>();
  const ThrowingSurface = () => {
    boom.renders += 1;
    if (boom.armed) throw new Error('surface exploded on switch');
    return <div data-testid="recovered-surface">surface is back</div>;
  };
  return {
    ...actual,
    useAgentSurface: (agentId: string) =>
      agentId === 'contract-review' ? { Surface: ThrowingSurface } : actual.useAgentSurface(agentId),
  };
});

afterEach(() => {
  cleanup();
  boom.armed = true;
  boom.renders = 0;
  delete (window as any).sparkii;
});

function makeApi() {
  const listeners: Record<string, Set<(p: any) => void>> = {};
  return {
    on: vi.fn((channel: string, cb: any) => {
      (listeners[channel] ??= new Set()).add(cb);
      return () => { listeners[channel]?.delete(cb); };
    }),
    getLocalSubject: vi.fn().mockResolvedValue({ userId: 'admin', roles: ['admin'] }),
    getProfile: vi.fn().mockResolvedValue({ pages: {} }),
    listPendingApprovals: vi.fn().mockResolvedValue([]),
    listErrors: vi.fn().mockResolvedValue([]),
    appendError: vi.fn().mockResolvedValue({ id: 'e', message: '', source: '', createdAt: 0, read: false }),
    clearError: vi.fn().mockResolvedValue({ ok: true }),
    clearErrors: vi.fn().mockResolvedValue({ ok: true }),
    markAllErrorsRead: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([
      { id: 'general', name: '通用智能体', surfaceType: 'chat' },
      { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' },
    ]),
    chooseDocument: vi.fn().mockResolvedValue({}),
    readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    listChatSessions: vi.fn().mockResolvedValue([]),
    getChatSession: vi.fn().mockResolvedValue(null),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    getPermissionModeState: vi.fn().mockResolvedValue({ mode: 'ask', allowedModes: ['ask', 'auto_review'], taskActive: false, hostShellAvailable: true, reviewerAvailable: true, limitations: [] }),
    setChatPermissionMode: vi.fn(async (_id: string, mode: string) => ({ ok: true, mode })),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    chooseWorkspace: vi.fn().mockResolvedValue({}),
    promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'g1' }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true, steering: [], followUp: [] }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    completeText: vi.fn().mockResolvedValue({ ok: false }),
    deleteChatSession: vi.fn().mockResolvedValue({ ok: true }),
    decideApproval: vi.fn(),
    queryAudit: vi.fn().mockResolvedValue([]),
  };
}

describe('agent switch resilience', () => {
  it('shows a token-bound fallback with retry instead of a blank screen when a surface throws', async () => {
    (window as any).sparkii = makeApi();
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('agent-nav-contract-review')).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-nav-contract-review'));
    });

    // 壳层还在：白屏时这一条会首先失败。
    expect(document.querySelector('.ui-shell')).toBeTruthy();
    expect(screen.getByText('Sparkii')).toBeTruthy();
    const fallback = await screen.findByTestId('surface-error');
    expect(fallback.textContent).toContain('这个页面加载失败');
    expect(fallback.getAttribute('role')).toBe('alert');

    // 降级提示必须走 token，两套主题都能看：不允许写死的色值。
    const html = fallback.outerHTML;
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(html).not.toMatch(/rgba?\(/);

    // 点重试：remount surface，这次不再抛错。
    boom.armed = false;
    const before = boom.renders;
    await act(async () => {
      fireEvent.click(screen.getByTestId('surface-error-retry'));
    });
    await waitFor(() => expect(screen.getByTestId('recovered-surface')).toBeTruthy());
    expect(boom.renders).toBeGreaterThan(before);
    expect(screen.queryByTestId('surface-error')).toBeNull();
  });

  it('keeps the rest of the shell usable after one agent surface fails', async () => {
    (window as any).sparkii = makeApi();
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('agent-nav-contract-review')).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-nav-contract-review'));
    });
    await screen.findByTestId('surface-error');

    // 切回通用智能体：另一个 frame 不受这个 boundary 影响，照常工作。
    boom.armed = false;
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-nav-general'));
    });
    expect(document.querySelector('.ui-shell')).toBeTruthy();
    expect(screen.getByTestId('agent-nav-general').className).toContain('on');
    expect(screen.queryByTestId('surface-error')).toBeNull();
  });
});
