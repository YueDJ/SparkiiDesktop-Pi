/**
 * 聊天区详略档（平台对话区 standard-chat.tsx）。
 *
 * 真机取证：owner 的设置为极简档，而极简档按设计隐藏已完成的工具卡；聊天区又没有任何入口，
 * 于是"智能体调了什么、读没读原文"完全无法自查。这里钉住两件事：
 * 1. 会话头部有详略档入口，选择写回同一份设置（chatDetailLevel），切换立刻生效；
 * 2. 极简档下一次答复里只要出现过工具调用，就给一行默认收起的摘要，展开按当前详略显示。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { StandardChatSurface } from '../src/surface/standard-chat.js';
import type { SessionEntry } from '../src/surface/contract.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

function makeApi(over: Record<string, unknown> = {}) {
  const channels: Record<string, (p: any) => void> = {};
  const api = {
    on: vi.fn((channel: string, cb: (p: any) => void) => { channels[channel] = cb; return () => {}; }),
    getChatSession: vi.fn().mockResolvedValue({ model: null }),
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
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'minimal' }),
    saveSettings: vi.fn().mockResolvedValue({ ok: true }),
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

/** 一次答复：用户发话 → 智能体读原文、跑命令。极简档下两张工具卡都会被隐藏。 */
function turnEntries(): SessionEntry[] {
  return [
    { kind: 'message', id: 'u1', role: 'user', text: '这份招标文件有什么坑' },
    { kind: 'message', id: 'a1', role: 'assistant', text: '我读了原文，也看了目录结构。', streaming: false },
    { kind: 'tool', id: 't1', toolName: 'document_read', input: { path: 'C:/招标文件.pdf' }, result: { ok: true, data: { engine: 'native' } } },
    { kind: 'tool', id: 't2', toolName: 'bash', input: { command: 'ls' }, result: { ok: true } },
  ] as unknown as SessionEntry[];
}

function renderChat(entries: SessionEntry[]) {
  return render(
    <StandardChatSurface
      agent={{ id: 'knowledge-qa', name: '法规问答', surfaceType: 'chat' }}
      sessionId="s1"
      mode="live"
      session={{ entries, streaming: false, meta: {} }}
      actions={actions as any}
    />,
  );
}

async function pickDetailLevel(label: string) {
  const trigger = await screen.findByTestId('chat-detail-level-menu');
  fireEvent.click(trigger);
  const item = await screen.findByRole('menuitem', { name: new RegExp(label) });
  fireEvent.click(item);
}

describe('聊天区 · 极简档下的工具调用摘要', () => {
  it('一次答复里有工具调用时给一行摘要，默认收起，展开后才显示工具卡', async () => {
    const { api } = makeApi();
    (window as any).sparkii = api;
    renderChat(turnEntries());

    // 极简档本来就不画这些已完成的工具卡。
    await waitFor(() => expect(screen.queryAllByTestId('tool-card')).toHaveLength(0));

    const summary = await screen.findByTestId('tool-call-summary');
    expect(summary.textContent).toContain('调用了 2 个工具');
    expect(summary.textContent).toContain('展开');
    // 默认收起：卡片还没出现。
    expect(screen.queryAllByTestId('tool-card')).toHaveLength(0);

    fireEvent.click(within(summary).getByTestId('tool-call-summary-toggle'));
    await waitFor(() => expect(screen.getAllByTestId('tool-card')).toHaveLength(2));
    expect(screen.getByTestId('tool-call-summary-toggle').textContent).toContain('收起');
  });

  it('标准档下工具卡照常可见，不多出一行摘要', async () => {
    const { api } = makeApi({ getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }) });
    (window as any).sparkii = api;
    renderChat(turnEntries());

    await waitFor(() => expect(screen.getAllByTestId('tool-card')).toHaveLength(2));
    expect(screen.queryByTestId('tool-call-summary')).toBeNull();
  });
});

describe('聊天区 · 会话头部的详略档入口', () => {
  it('切换档位会写回同一份设置，并且立刻生效', async () => {
    const providers = [{ id: 'local-vllm', name: '本地 vLLM', baseUrl: 'http://127.0.0.1:8000/v1', api: 'openai-completions' }];
    const { api } = makeApi({ getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard', providers }) });
    (window as any).sparkii = api;
    renderChat(turnEntries());

    await waitFor(() => expect(screen.getAllByTestId('tool-card')).toHaveLength(2));
    const trigger = await screen.findByTestId('chat-detail-level-menu');
    expect(trigger.textContent).toContain('标准');

    await pickDetailLevel('简洁');

    // 单一来源：写回设置里的 chatDetailLevel，会话不另存一份。
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ chatDetailLevel: 'minimal' }));
    // saveSettings 会顺带重写 Pi 的 models.json，providers 必须原样带上，否则自定义服务商被清空。
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ providers }));

    // 立刻生效：工具卡收起，摘要行出现。
    await waitFor(() => expect(screen.queryAllByTestId('tool-card')).toHaveLength(0));
    expect((await screen.findByTestId('tool-call-summary')).textContent).toContain('调用了 2 个工具');
    expect(screen.getByTestId('chat-detail-level-menu').textContent).toContain('简洁');
  });

  it('没有设置项时保持默认标准档，不擅自改成极简', async () => {
    const { api } = makeApi({ getSettings: vi.fn().mockResolvedValue({}) });
    (window as any).sparkii = api;
    renderChat(turnEntries());

    await waitFor(() => expect(screen.getAllByTestId('tool-card')).toHaveLength(2));
    expect(screen.getByTestId('chat-detail-level-menu').textContent).toContain('标准');
    expect(api.saveSettings).not.toHaveBeenCalled();
  });
});
