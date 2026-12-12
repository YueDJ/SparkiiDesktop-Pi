import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { StandardChatSurface } from '../src/surface/standard-chat.js';
import { ErrorProvider, createMemoryErrorStore } from '@sparkii/ui';

afterEach(cleanup);

function makeApi(over: Record<string, unknown> = {}) {
  const api = {
    on: vi.fn(() => () => {}),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatSession: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    getPermissionModeState: vi.fn().mockResolvedValue({ mode: 'ask', allowedModes: ['ask', 'auto_review'], taskActive: false, hostShellAvailable: true, reviewerAvailable: true, limitations: [] }),
    setChatPermissionMode: vi.fn(async (_id: string, mode: string) => ({ ok: true, mode })),
    promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's1' }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    setChatModel: vi.fn().mockResolvedValue({ ok: true }),
    setChatThinkingLevel: vi.fn().mockResolvedValue({ ok: true }),
    listThinkingLevels: vi.fn().mockResolvedValue(['off', 'medium', 'high']),
    setChatWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    chooseWorkspace: vi.fn().mockResolvedValue({ path: 'C:/user-ws' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getPathForFile: vi.fn((file: File) => `C:/downloads/${file.name}`),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    ...over,
  };
  return api as any;
}

function chatProps(over: Record<string, unknown> = {}) {
  return {
    agent: { id: 'general', name: '通用智能体', surfaceType: 'chat' },
    sessionId: 's1',
    mode: 'live' as const,
    session: { entries: [], streaming: false, meta: {} },
    draft: true,
    actions: {
      newSession: vi.fn(),
      openSession: vi.fn(),
      startWorkflow: vi.fn(),
      review: vi.fn(),
      requestExport: vi.fn(),
      chooseDocument: vi.fn().mockResolvedValue({}),
      readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    },
    ...over,
  };
}

describe('StandardChat knowledge slots', () => {
  beforeEach(() => {
    (globalThis as any).window.sparkii = makeApi();
  });

  it('does not show dataset select when StandardChat has no toolbarExtra', () => {
    render(<StandardChatSurface {...chatProps({})} />);
    expect(screen.queryByTestId('knowledge-dataset-select')).toBeNull();
  });

  it('general chat without toolbarExtra has no dataset select', () => {
    render(<StandardChatSurface {...chatProps({
      session: { entries: [{ kind: 'message', id: 'a1', role: 'assistant', text: 'hello', streaming: false }], streaming: false, meta: {} },
    })} />);
    expect(screen.getByText('hello')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-dataset-select')).toBeNull();
  });

  it('orders the toolbar slots: context ring → upload → knowledge picker → permission mode', async () => {
    render(<StandardChatSurface {...chatProps({
      hideWorkspace: true,
      toolbarExtra: <button type="button" data-testid="knowledge-dataset-select">知识库</button>,
    })} />);

    expect(await screen.findByTestId('permission-mode-trigger')).toBeTruthy();
    const toolbar = document.querySelector('.ui-composer-toolbar-left');
    // 左侧顺序是契约（packages/ui 的 ChatComposer）：先上下文圆环、再上传、
    // 再 hideWorkspace 跳过工作区、最后是插槽里的知识库选择器与审批方式。
    // 断言整串而不是某个下标：以后新增控件会在序列里显式落一笔，而不是悄悄变红。
    const selfOrChild = (node: Element, selector: string) =>
      node.matches(selector) || Boolean(node.querySelector(selector));
    const slots = [...(toolbar?.children ?? [])].map((child) => {
      if (child.classList.contains('ui-composer-context')) return 'context';
      if (selfOrChild(child, '[aria-label="上传文件"]')) return 'upload';
      if (selfOrChild(child, '[data-testid="composer-workspace"]')) return 'workspace';
      if (selfOrChild(child, '[data-testid="knowledge-dataset-select"]')) return 'knowledge';
      if (selfOrChild(child, '[data-testid="permission-mode-trigger"]')) return 'permission';
      return `unknown:${child.className || child.tagName}`;
    });
    expect(slots).toEqual(['context', 'upload', 'knowledge', 'permission']);
  });

  it('calls onBeforeSend before promptSession', async () => {
    const order: string[] = [];
    const api = makeApi({
      setSessionKnowledge: async () => { order.push('knowledge'); return { ok: true }; },
      promptSession: async () => { order.push('prompt'); return { ok: true, sessionId: 's1' }; },
    });
    render(<StandardChatSurface {...chatProps({
      api,
      onBeforeSend: async () => { await api.setSessionKnowledge('draft:knowledge-qa', { mode: 'all' }); },
    })} />);
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '高温津贴怎么发' } });
    fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'Enter' });
    await waitFor(() => expect(order).toEqual(['knowledge', 'prompt']));
  });

  it('awaits onBeforeSend before a busy follow-up prompt', async () => {
    const order: string[] = [];
    const api = makeApi({
      setSessionKnowledge: vi.fn(async () => { order.push('knowledge'); return { ok: true }; }),
      promptSession: vi.fn(async () => { order.push('prompt'); return { ok: true, sessionId: 's1' }; }),
    });
    render(<StandardChatSurface {...chatProps({
      api,
      session: { entries: [{ kind: 'message', id: 'a1', role: 'assistant', text: '…', streaming: true }], streaming: true, meta: {} },
      onBeforeSend: async () => { await api.setSessionKnowledge('s1', { mode: 'all' }); },
    })} />);
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '换库再问' } });
    fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'Enter' });
    await waitFor(() => expect(order).toEqual(['knowledge', 'prompt']));
    expect(api.promptSession).toHaveBeenCalledWith('s1', '换库再问', { behavior: 'followUp' }, undefined);
  });

  it('awaits onBeforeSend before restoring a stopped follow-up draft', async () => {
    const order: string[] = [];
    const api = makeApi({
      abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: ['换库再问'] } }),
      setSessionKnowledge: vi.fn(async () => { order.push('knowledge'); return { ok: true }; }),
      promptSession: vi.fn(async () => { order.push('prompt'); return { ok: true, sessionId: 's1' }; }),
    });
    render(<StandardChatSurface {...chatProps({
      api,
      session: { entries: [{ kind: 'message', id: 'a1', role: 'assistant', text: '…', streaming: true }], streaming: true, meta: {} },
      onBeforeSend: async () => { await api.setSessionKnowledge('s1', { mode: 'all' }); },
    })} />);
    fireEvent.click(screen.getByTestId('composer-send'));
    await waitFor(() => expect(screen.getByText('重新追加')).toBeTruthy());
    fireEvent.click(screen.getByText('重新追加'));
    await waitFor(() => expect(order).toEqual(['knowledge', 'prompt']));
    expect(api.promptSession).toHaveBeenCalledWith('s1', '换库再问', { behavior: 'followUp' });
  });

  it('promptSession failure clears busy', async () => {
    const api = makeApi({
      promptSession: vi.fn().mockResolvedValue({ ok: false, error: '请先在设置 → 知识与数据配置 SparkiiRAG' }),
    });
    render(
      <ErrorProvider store={createMemoryErrorStore()}>
        <StandardChatSurface {...chatProps({ api })} />
      </ErrorProvider>,
    );
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '问一句' } });
    fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'Enter' });
    // 拒绝现在同时落在发送位置的内联提示上（不再只有错误中心那一条 toast）。
    await waitFor(() => expect(screen.getByTestId('send-blocked').textContent).toContain('设置 → 知识与数据'));
    expect(screen.getByTestId('send-blocked').textContent).toContain('SparkiiRAG');
    expect(screen.getAllByRole('alert').map((el) => el.textContent).join(' ')).toContain('请先在设置');
    expect(screen.getByTestId('composer-send').getAttribute('aria-label')).toBe('发送');
  });
});
