/**
 * 能力警告必须说人话：缺哪一项、还是压根没登记。
 *
 * 真机 bug：标书写作智能体（requires: chat / reasoning / toolCall）用 deepseek-flash
 * 时底部常驻「当前模型不满足该智能体的能力要求，部分功能可能不可用」，可实际上这个模型
 * 在 Pi 的模型目录里是 reasoning: true，功能跑得通 —— 假警报 + 没说缺什么。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { StandardChatSurface } from '../src/surface/standard-chat.js';

afterEach(cleanup);

function makeApi(over: Record<string, unknown> = {}) {
  const api = {
    on: vi.fn(() => () => {}),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatSession: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws/W' }),
    getChatMessages: vi.fn().mockResolvedValue([]),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    setChatModel: vi.fn().mockResolvedValue({ ok: true }),
    setChatThinkingLevel: vi.fn().mockResolvedValue({ ok: true }),
    listThinkingLevels: vi.fn().mockResolvedValue(['off', 'high']),
    setChatWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    chooseWorkspace: vi.fn().mockResolvedValue({ path: 'C:/ws/W' }),
    openWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws/auto' }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getPathForFile: vi.fn((file: File) => `C:/downloads/${file.name}`),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    ...over,
  };
  return api as any;
}

const baseProps = (over: Record<string, unknown> = {}) => ({
  agent: { id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' as const },
  sessionId: 's1',
  mode: 'live' as const,
  session: { entries: [], streaming: false, meta: {} },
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
});

/** 送一条消息 —— 警告是在发送那一刻判定的。 */
async function sendOne(api: any) {
  render(<StandardChatSurface {...baseProps({ api })} />);
  await waitFor(() => expect((api.getModelOptions as any).mock.calls.length).toBeGreaterThan(0));
  const input = screen.getByTestId('composer-input');
  fireEvent.change(input, { target: { value: '你好' } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

describe('模型能力警告', () => {
  beforeEach(() => {
    (globalThis as any).window.sparkii = makeApi();
  });

  it('已知不支持时点名缺哪一项能力', async () => {
    const api = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({
        provider: 'deepseek',
        defaultModel: 'deepseek-vision',
        models: ['deepseek-vision'],
        compatibleModels: [],
        incompatibleModels: ['deepseek-vision'],
        modelCompatibility: [
          { modelId: 'deepseek-vision', compatible: false, missing: ['reasoning', 'toolCall'], registered: true },
        ],
      }),
    });
    await sendOne(api);
    const warning = await screen.findByTestId('model-warning');
    expect(warning.textContent).toContain('推理（reasoning）');
    expect(warning.textContent).toContain('工具调用（toolCall）');
    // 旧的笼统文案不许回来。
    expect(warning.textContent).not.toContain('当前模型不满足该智能体的能力要求');
    expect(warning.textContent).not.toContain('未登记');
  });

  it('能力未登记时只说未登记、可能受限，不冒充已知不支持', async () => {
    const api = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({
        provider: 'deepseek',
        defaultModel: 'brand-new-model',
        models: ['brand-new-model'],
        compatibleModels: [],
        incompatibleModels: ['brand-new-model'],
        modelCompatibility: [
          { modelId: 'brand-new-model', compatible: false, missing: ['reasoning'], registered: false },
        ],
      }),
    });
    await sendOne(api);
    const warning = await screen.findByTestId('model-warning');
    expect(warning.textContent).toContain('未登记');
    expect(warning.textContent).toContain('可能受限');
    expect(warning.textContent).toContain('推理（reasoning）');
    // 未登记不等于「缺少」。
    expect(warning.textContent).not.toContain('缺少');
  });

  it('全部能力都支持时不显示警告', async () => {
    const api = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({
        provider: 'deepseek',
        defaultModel: 'deepseek-flash',
        models: ['deepseek-flash'],
        compatibleModels: ['deepseek-flash'],
        incompatibleModels: [],
        modelCompatibility: [
          { modelId: 'deepseek-flash', compatible: true, missing: [], missingPreferred: [], registered: true },
        ],
      }),
    });
    await sendOne(api);
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    expect(screen.queryByTestId('model-warning')).toBeNull();
    // 硬要求与软偏好都满足：一行轻提示也不该出现。
    expect(screen.queryByTestId('model-hint')).toBeNull();
  });

  it('只缺软偏好时只出一行轻提示，说清能用但换一个更好', async () => {
    const api = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({
        provider: 'deepseek',
        defaultModel: 'deepseek-flash',
        models: ['deepseek-flash'],
        compatibleModels: ['deepseek-flash'],
        incompatibleModels: [],
        modelCompatibility: [
          { modelId: 'deepseek-flash', compatible: true, missing: [], missingPreferred: ['reasoning'], registered: true },
        ],
      }),
    });
    await sendOne(api);
    const hint = await screen.findByTestId('model-hint');
    expect(hint.textContent).toContain('推理（reasoning）');
    expect(hint.textContent).toContain('可以正常使用');
    expect(hint.textContent).toContain('效果更好');
    // 软偏好不是门槛：不能当 banner，也不能拦住发送。
    expect(screen.queryByTestId('model-warning')).toBeNull();
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
  });

  it('软偏好提示可以关掉，本次会话内不再弹', async () => {
    const api = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({
        provider: 'deepseek',
        defaultModel: 'deepseek-flash',
        models: ['deepseek-flash'],
        compatibleModels: ['deepseek-flash'],
        incompatibleModels: [],
        modelCompatibility: [
          { modelId: 'deepseek-flash', compatible: true, missing: [], missingPreferred: ['reasoning'], registered: true },
        ],
      }),
    });
    await sendOne(api);
    await screen.findByTestId('model-hint');
    fireEvent.click(screen.getByTestId('model-hint-close'));
    await waitFor(() => expect(screen.queryByTestId('model-hint')).toBeNull());
    // 再发一条同一个模型，别又弹一次。
    const input = screen.getByTestId('composer-input');
    fireEvent.change(input, { target: { value: '再写一段' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('model-hint')).toBeNull();
    expect(screen.queryByTestId('model-warning')).toBeNull();
  });

  it('没有判定结果的模型（未登记进能力表）不出提示', async () => {
    const api = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({
        provider: 'deepseek',
        defaultModel: 'mystery-model',
        models: ['mystery-model'],
        compatibleModels: ['mystery-model'],
        incompatibleModels: [],
        // 主进程没给出判定：宁可不提示，也不要拿猜测骗用户。
        modelCompatibility: [],
      }),
    });
    await sendOne(api);
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    expect(screen.queryByTestId('model-warning')).toBeNull();
    expect(screen.queryByTestId('model-hint')).toBeNull();
  });

  it('平台托管模型缺 toolCall 时提示联系管理员/平台配置，不误导去设置换模型', async () => {
    const api = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({
        provider: 'sparkii-gateway',
        defaultModel: 'd892cb07cebe4f248afcadfe58f394b7',
        models: ['d892cb07cebe4f248afcadfe58f394b7'],
        compatibleModels: [],
        incompatibleModels: ['d892cb07cebe4f248afcadfe58f394b7'],
        modelCompatibility: [
          { modelId: 'd892cb07cebe4f248afcadfe58f394b7', compatible: false, missing: ['toolCall'], registered: true },
        ],
      }),
    });
    await sendOne(api);
    const warning = await screen.findByTestId('model-warning');
    expect(warning.textContent).toContain('工具调用（toolCall）');
    expect(warning.textContent).toMatch(/联系管理员|平台配置/);
    expect(warning.textContent).not.toContain('去「设置 → 大模型连接」换一个');
  });

  it('切到不支持所选项的模型时，警告同样点名缺哪一项', async () => {
    const api = makeApi({
      getModelOptions: vi.fn().mockResolvedValue({
        provider: 'deepseek',
        defaultModel: 'deepseek-flash',
        models: ['deepseek-flash', 'deepseek-vision'],
        compatibleModels: ['deepseek-flash'],
        incompatibleModels: ['deepseek-vision'],
        modelCompatibility: [
          { modelId: 'deepseek-flash', compatible: true, missing: [], registered: true },
          { modelId: 'deepseek-vision', compatible: false, missing: ['reasoning'], registered: true },
        ],
      }),
    });
    render(<StandardChatSurface {...baseProps({ api })} />);
    await screen.findByText('deepseek-flash');
    expect(screen.queryByTestId('model-warning')).toBeNull();
    fireEvent.click(screen.getByTestId('model-effort-trigger'));
    fireEvent.click(screen.getByText('模型'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'deepseek-vision' }));
    const warning = await screen.findByTestId('model-warning');
    expect(warning.textContent).toContain('推理（reasoning）');
  });
});
