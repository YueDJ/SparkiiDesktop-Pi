/**
 * 招标雷达对话区（radar-chat-surface.tsx 是 standard-chat.tsx 的物理 fork）。
 *
 * 真机回归（2026-12-01）：平台对话区与投标撰写都已把"发不出去"说清楚，但雷达面板仍只认
 * runtime_error，`prompt_error` 一来消息就静默消失。这里钉住与平台对齐后的行为：
 * 接住 prompt_error、把失败翻成一句中文、模型未配置时留住用户输入并给「打开设置」。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import { RadarChatSurface } from '../agents/tender-radar/surface/components/radar-chat-surface.js';
import type { AgentSurfaceProps, SessionEntry } from '../src/surface/contract.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

function chatApi(over: Record<string, unknown> = {}) {
  const channels: Record<string, (payload: any) => void> = {};
  const api = {
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: null, workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    saveSettings: vi.fn(async () => ({ ok: true })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })),
    setChatThinkingLevel: vi.fn(async () => ({ ok: true })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    promptSession: vi.fn(async () => ({ ok: true })),
    abortChat: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: null })),
    on: vi.fn((channel: string, listener: (payload: any) => void) => {
      channels[channel] = listener;
      return () => { delete channels[channel]; };
    }),
    ...over,
  };
  return { api, channels };
}

const actions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
  openSettings: vi.fn(),
};

function renderChat(api: any, entries: SessionEntry[] = []) {
  (window as unknown as { sparkii: unknown }).sparkii = api;
  return render(
    <RadarChatSurface
      agent={{ id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }}
      sessionId="session-1"
      mode="live"
      session={{ entries, streaming: false, meta: {} }}
      actions={actions}
      api={api}
    />,
  );
}

async function sendText(text: string) {
  const input = await screen.findByTestId('composer-input');
  fireEvent.change(input, { target: { value: text } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
}

describe('radar chat · 发不出去时必须说话', () => {
  it('把 prompt_error 画进对话区，而不是静默', async () => {
    const { api, channels } = chatApi();
    renderChat(api);

    await sendText('这条商机的判断依据是什么');

    act(() => {
      channels['chat-event']({
        sessionId: 'session-1',
        type: 'prompt_error',
        command: 'prompt',
        terminal: true,
        message: 'No model selected.\n\nConfigure a provider, then use /model to select a model.',
      });
    });

    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('没有配置可用的模型');
    expect(notice.textContent).toContain('设置 → 大模型连接');
    expect(notice.textContent).not.toContain('No model selected');
    // 失败之后输入区必须回到可发送状态，不能让用户干等。
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(false);
  });

  it('未知的运行时拒绝也翻成一句人话，并保留原因', async () => {
    const { api, channels } = chatApi();
    renderChat(api);

    await sendText('帮我起草跟进话术');

    act(() => {
      channels['chat-event']({
        sessionId: 'session-1',
        type: 'prompt_error',
        command: 'prompt',
        terminal: true,
        message: 'stream interrupted by upstream proxy',
      });
    });

    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('这条消息没有发出');
    expect(notice.textContent).toContain('stream interrupted by upstream proxy');
  });

  it('模型未配置时留住用户输入，并给「打开设置」的动作', async () => {
    const { api } = chatApi({ getModelOptions: vi.fn(async () => ({ defaultModel: null, models: [], provider: 'deepseek' })) });
    renderChat(api);

    await sendText('对比列表前两个商机');

    // 单一来源：正文只在 composer 里，对话区只留一条不带正文的「未发送」标记。
    const marker = await screen.findByTestId('send-unsent-marker');
    expect(marker.textContent).toContain('未发送');
    expect(marker.textContent).toContain('已保留在输入框');
    expect(marker.textContent).not.toContain('对比列表前两个商机');
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('对比列表前两个商机');
    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('没有配置可用的模型');
    expect(notice.textContent).toContain('设置 → 大模型连接');
    expect(api.promptSession).not.toHaveBeenCalled();

    fireEvent.click(within(notice).getByRole('button', { name: /打开设置/ }));
    expect(actions.openSettings).toHaveBeenCalledWith('llm');
  });

  it('预检拒绝（知识库没配）也绑在发送位置说清，并跳到「设置 → 知识与数据」', async () => {
    const { api } = chatApi({
      promptSession: vi.fn(async () => ({ ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' })),
    });
    renderChat(api);

    await sendText('这条商机对应的原文说了什么');

    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('SparkiiRAG');
    expect(notice.textContent).toContain('设置 → 知识与数据');
    expect(notice.textContent).not.toContain('[object Object]');
    expect((await screen.findByTestId('send-unsent-marker')).textContent).not.toContain('这条商机对应的原文说了什么');
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('这条商机对应的原文说了什么');

    fireEvent.click(within(notice).getByRole('button', { name: /打开设置/ }));
    expect(actions.openSettings).toHaveBeenCalledWith('knowledge');
  });
});

describe('radar chat · 极简档下的工具调用摘要', () => {
  it('一次答复里有工具调用时给一行摘要，展开后按当前详略显示工具卡', async () => {
    const { api } = chatApi({ getSettings: vi.fn(async () => ({ chatDetailLevel: 'minimal' })) });
    renderChat(api, [
      { kind: 'message', id: 'u1', role: 'user', text: '这条商机值得跟吗' },
      { kind: 'message', id: 'a1', role: 'assistant', text: '我看了当前列表和详情。', streaming: false },
      { kind: 'tool', id: 't1', toolName: 'radar.view.get', input: {}, result: { ok: true } },
      { kind: 'tool', id: 't2', toolName: 'radar.tender.get', input: {}, result: { ok: true } },
    ] as unknown as SessionEntry[]);

    await waitFor(() => expect(screen.queryAllByTestId('tool-card')).toHaveLength(0));
    const summary = await screen.findByTestId('tool-call-summary');
    expect(summary.textContent).toContain('调用了 2 个工具');
    expect(summary.textContent).toContain('展开');

    fireEvent.click(within(summary).getByTestId('tool-call-summary-toggle'));
    const cards = await screen.findAllByTestId('tool-card');
    expect(cards).toHaveLength(2);
    // 展开后仍是产品语言，不漏内部工具 id。
    expect(summary.textContent).toContain('收起');
    expect(screen.queryByText('radar.view.get')).toBeNull();
  });
});

describe('radar chat · 发送失败不清空输入框（P1-2）', () => {
  it('promptSession 返回 { ok: false } 时原话还在，可立即重发', async () => {
    const { api } = chatApi({ promptSession: vi.fn(async () => ({ ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' })) });
    renderChat(api);

    const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '这条商机对应的原文说了什么' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });

    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    expect(await screen.findByTestId('send-blocked')).toBeTruthy();

    expect(input.value).toBe('这条商机对应的原文说了什么');
    expect(input.disabled).toBe(false);
    // 对话区只留一条不带正文的「未发送」标记（正文在 composer 里）。
    expect(screen.getByTestId('send-unsent-marker').textContent).not.toContain('这条商机对应的原文说了什么');
  });

  it('隐私守卫拒发时同样不吞掉用户的原话', async () => {
    const { api } = chatApi();
    (window as unknown as { sparkii: unknown }).sparkii = api;
    const onBeforeSend = vi.fn(async () => { throw new Error('隐私设置正在切换，请稍候再发送'); });
    render(
      <RadarChatSurface
        agent={{ id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }}
        sessionId="session-1"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api}
        onBeforeSend={onBeforeSend}
      />,
    );

    const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '这条商机值得跟吗' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });

    await waitFor(() => expect(onBeforeSend).toHaveBeenCalled());
    expect(api.promptSession).not.toHaveBeenCalled();
    expect(input.value).toBe('这条商机值得跟吗');
  });
});
