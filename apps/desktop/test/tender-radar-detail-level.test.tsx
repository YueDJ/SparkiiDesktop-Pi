/**
 * 招标雷达侧滑对话面板 · 详略档入口。
 *
 * 面板头部是雷达自己画的（RadarChatSurface 拿 hideSessionHeader），所以档位入口必须挂在那排
 * 会话级控件里；它写回的仍是平台那一份 chatDetailLevel（同一个 saveChatDetailLevel），
 * 切换后工具卡按档位显示/折叠。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TenderRadarMockTransport } from '@sparkii/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn(),
  readDocumentBytes: vi.fn(),
};

/** 一次答复：用户发话 → 智能体看了当前界面和某条商机详情（Pi 快照的行形状）。 */
function sessionEntries(): unknown[] {
  return [
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '这条商机值得跟吗' }] } },
    {
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '我看了当前列表和详情。' },
          { type: 'toolCall', id: 'call-1', name: 'radar.view.get', arguments: {} },
          { type: 'toolCall', id: 'call-2', name: 'radar.tender.get', arguments: {} },
        ],
      },
    },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'radar.view.get', content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'call-2', toolName: 'radar.tender.get', content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] } },
  ];
}

const providers = [{ id: 'local-vllm', name: '本地 vLLM', baseUrl: 'http://127.0.0.1:8000/v1', api: 'openai-completions' }];

function mockWindow(over: Record<string, unknown> = {}) {
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const sparkii = {
    createSession: vi.fn(async () => ({ ok: true, sessionId: 'session-1' })),
    promptSession: vi.fn(async () => ({ ok: true })),
    abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true })),
    connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorLocalAction: vi.fn(async () => ({ ok: true as const, data: { revision: 1 } })),
    openAgentWithContext: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    completeText: vi.fn(),
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }),
    // Platform chat surface dependencies.
    openChatSession: vi.fn(async () => ({ entries: sessionEntries() })),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard', providers })),
    saveSettings: vi.fn(async () => ({ ok: true })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })),
    setChatThinkingLevel: vi.fn(async () => ({ ok: true })),
    setChatTitle: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true, steering: [], followUp: [] })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async () => ({ ok: false as const, error: 'missing' })),
    agentDataWrite: vi.fn(async () => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []),
    decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
    ...over,
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return sparkii;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('radar chat panel · 详略档入口', () => {
  beforeEach(() => {
    mockWindow();
    // 面板开关记在 localStorage 上：每个用例从「第一次进这个页面」开始（显式内存实现，
    // 不依赖运行环境带不带全局 localStorage）。
    installMemoryStorage();
  });

  it('面板头部能切换详略档，切换写回同一份设置，工具卡随之折叠/展开', async () => {
    const sparkii = mockWindow();
    const api = (window as unknown as { sparkii: never }).sparkii;
    render(
      <ApprovalInboxProvider api={api}>
        <TenderRadarSurface
          agent={{ id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }}
          sessionId={null}
          mode="live"
          session={{ entries: [], streaming: false, meta: {} }}
          actions={noopActions}
          radarApi={new RadarApi({}, new TenderRadarMockTransport())}
          personalStore={new PersonalStore()}
        />
      </ApprovalInboxProvider>,
    );
    await screen.findByTestId('mock-badge');

    // 面板默认收起：先展开（会话快照里带这次答复的两张工具卡）。
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    const panel = screen.getByTestId('radar-chat');
    // 档位入口在面板头部那排会话级控件里，默认跟着设置走（标准）。
    const menu = await within(panel).findByTestId('chat-detail-level-menu');
    expect(menu.textContent).toContain('标准');
    await waitFor(() => expect(within(panel).getAllByTestId('tool-card')).toHaveLength(2));
    expect(within(panel).queryByTestId('tool-call-summary')).toBeNull();

    fireEvent.click(menu);
    fireEvent.click(await screen.findByRole('menuitem', { name: /简洁/ }));

    // 单一来源：写回设置里的 chatDetailLevel，自定义服务商原样带上。
    await waitFor(() => expect(sparkii.saveSettings).toHaveBeenCalledTimes(1));
    expect(sparkii.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ chatDetailLevel: 'minimal' }));
    expect(sparkii.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ providers }));

    // 立刻生效：极简档把两张卡收成一行摘要，展开后仍然看得到。
    await waitFor(() => expect(within(panel).queryAllByTestId('tool-card')).toHaveLength(0));
    const summary = await within(panel).findByTestId('tool-call-summary');
    expect(summary.textContent).toContain('调用了 2 个工具');
    expect(within(panel).getByTestId('chat-detail-level-menu').textContent).toContain('简洁');

    fireEvent.click(within(summary).getByTestId('tool-call-summary-toggle'));
    await waitFor(() => expect(within(panel).getAllByTestId('tool-card')).toHaveLength(2));
    // 展开后仍是产品语言，不漏内部工具 id。
    expect(within(panel).queryByText('radar.view.get')).toBeNull();
  });
});
