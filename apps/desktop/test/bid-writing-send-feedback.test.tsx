/**
 * 标书写作对话区：没有可用模型时，发送必须给明确反馈。
 *
 * 真机回归（2026-12-01）：设置里 API Key 为空、默认模型未设置时，用户点发送
 * 之后消息不落界面、不报错、不进排队。根因是聊天区把 `prompt_error` 事件丢掉，
 * 而 Pi 的 prompt 是"先回成功再说"的：模型校验失败只会在事后以 prompt_error 回来。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import BidChatSurface from '../agents/bid-writing/surface/bid-chat.js';
import type { AgentSession } from '../src/surface/contract.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

function makeApi(over: Record<string, unknown> = {}) {
  const channels: Record<string, (p: any) => void> = {};
  const api = {
    on: vi.fn((channel: string, cb: (p: any) => void) => { channels[channel] = cb; return () => {}; }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    getChatSession: vi.fn().mockResolvedValue({ model: null }),
    getChatState: vi.fn().mockResolvedValue({ steering: [], followUp: [], streaming: false }),
    getSettings: vi.fn().mockResolvedValue({}),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's1' }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    setChatModel: vi.fn().mockResolvedValue({ ok: true }),
    setChatThinkingLevel: vi.fn().mockResolvedValue({ ok: true }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    getPathForFile: vi.fn((file: File) => (file as unknown as { path?: string }).path ?? ''),
    ...over,
  };
  return { api, channels };
}

const actions = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
  openSettings: vi.fn(),
};

function emptySession(): AgentSession {
  return { entries: [], streaming: false, meta: {} };
}

function renderChat(session: AgentSession = emptySession()) {
  return render(
    <BidChatSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' }}
      sessionId="s1"
      mode="live"
      session={session}
      actions={actions as any}
      title="智慧园区投标文件"
    />,
  );
}

async function sendText(text: string) {
  const input = await screen.findByTestId('composer-input');
  fireEvent.change(input, { target: { value: text } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
}

describe('bid-writing chat · 没有可用模型时发送', () => {
  it('把用户输入留在对话里，并说明下一步去「设置 → 大模型连接」', async () => {
    const { api } = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [], provider: 'deepseek' }),
    });
    (window as any).sparkii = api;
    renderChat();

    await sendText('帮我写投标函');

    // 用户的输入不能被吞掉：它在 composer 里；对话区只留一条不带正文的「未发送」标记。
    const marker = await screen.findByTestId('send-unsent-marker');
    expect(marker.textContent).toContain('未发送');
    expect(marker.textContent).toContain('已保留在输入框');
    expect(marker.textContent).not.toContain('帮我写投标函');
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('帮我写投标函');

    // 必须有一句人话：为什么没发出 + 下一步做什么。
    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('没有配置可用的模型');
    expect(notice.textContent).toContain('设置 → 大模型连接');
    // 不暴露错误码 / unhandled / UUID。
    expect(notice.textContent).not.toMatch(/unhandled|CONNECTOR_|[0-9a-f]{8}-[0-9a-f]{4}-/i);

    // 已知没戏就不要把 prompt 送进运行时。
    expect(api.promptSession).not.toHaveBeenCalled();

    // 提示里带一个能直接打开设置的动作。
    const button = within(notice).getByRole('button', { name: /打开设置/ });
    fireEvent.click(button);
    expect(actions.openSettings).toHaveBeenCalledWith('llm');
  });

  it('模型已配置时照常发送，不出现提示', async () => {
    const { api } = makeApi();
    (window as any).sparkii = api;
    renderChat();

    await sendText('帮我写技术方案');

    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    expect(screen.queryByTestId('send-blocked')).toBeNull();
    expect(screen.queryByTestId('send-unsent-marker')).toBeNull();
  });
});

describe('bid-writing chat · 运行时拒绝 prompt 时', () => {
  it('把 prompt_error 画进对话区，而不是静默', async () => {
    const { api, channels } = makeApi();
    (window as any).sparkii = api;
    renderChat();

    await sendText('帮我写投标函');

    act(() => {
      channels['chat-event']({
        sessionId: 's1',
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
  });

  it('未知的运行时拒绝也翻译成一句人话，并保留原因', async () => {
    const { api, channels } = makeApi();
    (window as any).sparkii = api;
    renderChat();

    await sendText('帮我写投标函');

    act(() => {
      channels['chat-event']({
        sessionId: 's1',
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
});

describe('bid-writing chat · 发送失败不清空输入框（P1-2）', () => {
  it('promptSession 返回 { ok: false } 时原话还在，可立即重发', async () => {
    const { api } = makeApi({
      promptSession: vi.fn().mockResolvedValue({ ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识库配置 SparkiiRAG' }),
    });
    (window as any).sparkii = api;
    renderChat();

    const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '帮我写投标函' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });

    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    expect(await screen.findByTestId('send-blocked')).toBeTruthy();

    expect(input.value).toBe('帮我写投标函');
    expect(input.disabled).toBe(false);
    // 对话区只留一条不带正文的「未发送」标记（正文在 composer 里）。
    expect(screen.getByTestId('send-unsent-marker').textContent).not.toContain('帮我写投标函');
  });

  it('没有可用模型时输入框同样留着原话', async () => {
    const { api } = makeApi({ getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [], provider: 'deepseek' }) });
    (window as any).sparkii = api;
    renderChat();

    const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '帮我写技术方案' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    await screen.findByTestId('send-blocked');

    expect(input.value).toBe('帮我写技术方案');
  });
});
