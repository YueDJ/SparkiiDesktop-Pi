/**
 * 平台对话区（general / 法规问答共用 src/surface/standard-chat.tsx）：
 * 发送失败时必须给明确反馈，不能静默。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import { StandardChatSurface } from '../src/surface/standard-chat.js';

afterEach(cleanup);

function makeApi(over: Record<string, unknown> = {}) {
  const channels: Record<string, (p: any) => void> = {};
  const api = {
    on: vi.fn((channel: string, cb: (p: any) => void) => { channels[channel] = cb; return () => {}; }),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatSession: vi.fn().mockResolvedValue({ model: null }),
    getChatMessages: vi.fn().mockResolvedValue([]),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    getPermissionModeState: vi.fn().mockResolvedValue({ mode: 'ask', allowedModes: ['ask'], taskActive: false, hostShellAvailable: true, reviewerAvailable: true, limitations: [] }),
    setChatPermissionMode: vi.fn(async (_id: string, mode: string) => ({ ok: true, mode })),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    setChatModel: vi.fn().mockResolvedValue({ ok: true }),
    setChatThinkingLevel: vi.fn().mockResolvedValue({ ok: true }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    setChatWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    chooseWorkspace: vi.fn().mockResolvedValue({ path: 'C:/user-ws' }),
    openWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws/auto' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getPathForFile: vi.fn((file: File) => `C:/downloads/${file.name}`),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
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

function renderChat(over: { agentId?: string; sessionId?: string | null; active?: boolean } = {}) {
  return render(
    <StandardChatSurface
      agent={{ id: over.agentId ?? 'knowledge-qa', name: '法规问答', surfaceType: 'chat' }}
      sessionId={over.sessionId === undefined ? 's1' : over.sessionId}
      mode="live"
      active={over.active ?? true}
      session={{ entries: [], streaming: false, meta: {} }}
      actions={actions as any}
    />,
  );
}

async function sendText(text: string) {
  const input = await screen.findByTestId('composer-input');
  fireEvent.change(input, { target: { value: text } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
}

describe('平台对话区 · 没有可用模型时发送', () => {
  it('把用户输入留在输入框里，并给出去「设置 → 大模型连接」的动作', async () => {
    const { api } = makeApi({ getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [], provider: 'deepseek' }) });
    (globalThis as any).window.sparkii = api;
    renderChat();

    await sendText('汕昆高速的概括');

    // 单一来源：正文只在 composer 里，对话区只留一条不带正文的「未发送」标记。
    const marker = await screen.findByTestId('send-unsent-marker');
    expect(marker.textContent).toContain('未发送');
    expect(marker.textContent).toContain('已保留在输入框');
    expect(marker.textContent).not.toContain('汕昆高速');
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('汕昆高速的概括');
    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('没有配置可用的模型');
    expect(notice.textContent).toContain('设置 → 大模型连接');
    expect(api.promptSession).not.toHaveBeenCalled();
    fireEvent.click(within(notice).getByRole('button', { name: /打开设置/ }));
    expect(actions.openSettings).toHaveBeenCalledWith('llm');
  });

  it('去设置补好模型再回来时，不再继续说"没有配置"', async () => {
    const { api } = makeApi({ getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [], provider: 'deepseek' }) });
    (globalThis as any).window.sparkii = api;
    const view = renderChat();

    await sendText('汕昆高速的概括');
    expect((await screen.findByTestId('send-blocked')).textContent).toContain('没有配置可用的模型');

    // 用户去设置里补好模型后回到对话（active 开关会重取模型选项）。
    api.getModelOptions = vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' });
    view.rerender(
      <StandardChatSurface
        agent={{ id: 'knowledge-qa', name: '法规问答', surfaceType: 'chat' }}
        sessionId="s1"
        mode="live"
        active={false}
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions as any}
      />,
    );
    view.rerender(
      <StandardChatSurface
        agent={{ id: 'knowledge-qa', name: '法规问答', surfaceType: 'chat' }}
        sessionId="s1"
        mode="live"
        active
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions as any}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('send-blocked').textContent).toContain('已经配置好了'));
    expect(screen.getByTestId('send-blocked').textContent).not.toContain('还没有配置可用的模型');
    // 用户的原话还在 composer 里，可直接重发（对话区不再重复一遍正文）。
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('汕昆高速的概括');
    expect(screen.getByTestId('send-unsent-marker').textContent).not.toContain('汕昆高速');
  });
});

describe('平台对话区 · 知识库未配置时发送', () => {  it('说清缺 SparkiiRAG 地址与凭据，并直接跳到「设置 → 知识与数据」', async () => {
    const { api } = makeApi({
      promptSession: vi.fn().mockResolvedValue({ ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' }),
    });
    (globalThis as any).window.sparkii = api;
    renderChat();

    await sendText('这份文件的合规风险是什么');

    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('SparkiiRAG');
    expect(notice.textContent).toContain('地址与凭据');
    expect(notice.textContent).toContain('设置 → 知识与数据');
    // 不能把对象直接塞进界面（历史 bug：String(error) → "[object Object]"）。
    expect(notice.textContent).not.toContain('[object Object]');
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    fireEvent.click(within(notice).getByRole('button', { name: /打开设置/ }));
    expect(actions.openSettings).toHaveBeenCalledWith('knowledge');
  });

  it('知识库连不上时保留原因，仍然是人话', async () => {
    const { api } = makeApi({
      promptSession: vi.fn().mockResolvedValue({ ok: false, code: 'CONNECTOR_IO', error: 'ECONNREFUSED 10.0.0.4:8080' }),
    });
    (globalThis as any).window.sparkii = api;
    renderChat();

    await sendText('这份文件的合规风险是什么');

    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('知识库');
    expect(notice.textContent).toContain('设置 → 知识与数据');
    expect(notice.textContent).not.toContain('[object Object]');
  });
});

describe('平台对话区 · 发送失败不清空输入框（P1-2）', () => {
  it('promptSession 返回 { ok: false } 时正文与附件都还在 composer 里', async () => {
    const { api } = makeApi({
      promptSession: vi.fn().mockResolvedValue({ ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' }),
    });
    (globalThis as any).window.sparkii = api;
    const view = renderChat();

    const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], '合同.pdf', { type: 'application/pdf' });
    await act(async () => { fireEvent.change(fileInput, { target: { files: [file] } }); });
    fireEvent.change(input, { target: { value: '这份文件的合规风险是什么' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });

    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    expect(await screen.findByTestId('send-blocked')).toBeTruthy();

    // 输入框不再被清空：用户可以立即原地重发。
    expect(input.value).toBe('这份文件的合规风险是什么');
    expect(screen.getByTitle('C:/downloads/合同.pdf')).toBeTruthy();
    // 对话区只留一条不带正文的「未发送」标记：附件名也不再被拼进气泡。
    const marker = screen.getByTestId('send-unsent-marker');
    expect(marker.textContent).toContain('未发送');
    expect(marker.textContent).not.toContain('合同.pdf');
  });

  it('没有可用模型时输入框同样留着原话', async () => {
    const { api } = makeApi({ getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [], provider: 'deepseek' }) });
    (globalThis as any).window.sparkii = api;
    renderChat();

    const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '汕昆高速的概括' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    await screen.findByTestId('send-blocked');

    expect(input.value).toBe('汕昆高速的概括');
  });
});
