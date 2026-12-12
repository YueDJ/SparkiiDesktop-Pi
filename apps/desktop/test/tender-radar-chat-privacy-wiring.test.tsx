/**
 * 雷达聊天面板的隐私接线：宿主必须把 `sanitizeOutgoing={redactContactData}` 接上。
 *
 * 为什么单独一个文件：`redactContactData` 之前只有 model 层单测，没有任何测试断言它被
 * **接进聊天面板**。把 `agents/tender-radar/surface/index.tsx` 里那一行删掉，全仓库测试
 * 仍然全绿 —— 这是一条真实的隐私回归通道（面板会把商机联系人原样发给模型）。
 *
 * 这里从**宿主**渲染（不是直接渲染 RadarChatSurface），因为要钉住的正是宿主那一根线：
 *   - 断言 ①：真正送出去的 prompt（promptSession 的 payload）里号码已脱敏；
 *   - 断言 ②：脱敏这条路确实被调用过 —— payload 里带脱敏占位符，且原文不出现。
 *
 * 不覆盖 bid 侧：标书宿主**故意**不接这根线（A4），标书正文本来就要写招标方联系人，
 * 给它加一条“必须脱敏”的对称断言会把错误的期望固化成契约。要在 bid 侧钉的是“不传
 * sanitizeOutgoing”这件事，那由 chat-fork-allowlist.test.ts 的 props 契约负责。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TenderRadarMockTransport } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

const PHONE = '13800138000';
const PLACEHOLDER = '[已移除联系资料]';

const noopActions: AgentSurfaceProps['actions'] = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn(),
  readDocumentBytes: vi.fn(),
};
const props: AgentSurfaceProps = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null,
  mode: 'live',
  session: { entries: [], streaming: false, meta: {} },
  actions: noopActions,
};

/** 主进程替身：只铺聊天面板会用到的那几根线，promptSession 是被断言的那根。 */
function mockWindow() {
  const sparkii = {
    createSession: vi.fn(async () => ({ ok: true, sessionId: 'session-1' })),
    promptSession: vi.fn(async () => ({ ok: true })),
    abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true as const })),
    connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorLocalAction: vi.fn(async () => ({ ok: true as const, data: { revision: 1 } })),
    openAgentWithContext: vi.fn(async () => ({ ok: true, sessionId: 'bid-session' })),
    completeText: vi.fn(),
    on: vi.fn(() => () => {}),
    openChatSession: vi.fn(async () => ({ entries: [] as unknown[] })),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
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
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return sparkii;
}

/** 面板默认收起（inert）：先点开，和真实用户一样。 */
function renderHost(sparkii: ReturnType<typeof mockWindow>) {
  const view = render(
    <ApprovalInboxProvider api={sparkii}>
      <TenderRadarSurface {...props} radarApi={new RadarApi({}, new TenderRadarMockTransport())} personalStore={new PersonalStore()} />
    </ApprovalInboxProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
  return view;
}

let sparkii: ReturnType<typeof mockWindow>;
beforeEach(() => {
  // 面板开关落在 localStorage 上：每个用例从「第一次进这个页面」开始。
  installMemoryStorage();
  sparkii = mockWindow();
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { sparkii?: unknown }).sparkii;
});

async function sendFromPanel(text: string) {
  await screen.findByTestId('mock-badge');
  await waitFor(() => expect(sparkii.createSession).toHaveBeenCalled());
  const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
  return sparkii.promptSession.mock.calls[0] as unknown[];
}

describe('雷达面板 · 外发脱敏接线', () => {
  it('送出去的 prompt 里手机号已被脱敏，且真的走了 redactContactData', async () => {
    renderHost(sparkii);

    const call = await sendFromPanel(`帮我打 ${PHONE} 问一下`);

    // ① 落库/外发的 payload 是 promptSession 的第 2 参。
    expect(String(call[1])).not.toContain(PHONE);
    // ② 不只是「号码没了」：脱敏器确实跑过（占位符在），文字其余部分保持原样。
    expect(String(call[1])).toBe(`帮我打 ${PLACEHOLDER} 问一下`);
  });

  it('未登录/未配置时面板不发，也不会有任何未脱敏内容离开本机', async () => {
    // 负向对照：发送被前置闸门挡住时，promptSession 一次都不能被调用。
    sparkii.connectorGetConfig.mockResolvedValue({ ok: true as const, configured: false, mode: 'live' as const });
    renderHost(sparkii);
    await screen.findByTestId('mock-badge');
    const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: `帮我打 ${PHONE} 问一下` } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(sparkii.promptSession).not.toHaveBeenCalled();
  });
});
