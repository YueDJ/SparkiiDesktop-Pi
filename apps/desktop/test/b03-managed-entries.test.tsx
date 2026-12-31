import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor, within } from '@testing-library/react';
import { Shell } from '@sparkii/ui';
import { StandardChatSurface } from '../src/surface/standard-chat.js';
import { noticeForPromptError, noticeForPromptResult } from '../src/surface/send-feedback.js';

afterEach(cleanup);

const MANAGED_LIVE = {
  state: 'live',
  managed: true,
  baseUrl: 'https://platform.company.example',
  displayName: '陈晨',
  email: 'chen@company.example',
  source: 'platform',
} as const;

const MANAGED_EXPIRED = {
  state: 'expired',
  managed: true,
  baseUrl: 'https://platform.company.example',
  displayName: '陈晨',
  email: 'chen@company.example',
  source: 'platform',
} as const;

const UNMANAGED = {
  state: 'loggedOut',
  managed: false,
  baseUrl: 'https://platform.company.example',
  source: 'local',
} as const;

function shellProps(over: Record<string, unknown> = {}) {
  return {
    active: 'contract',
    agents: [{ id: 'contract', name: '合同审核', status: 'running' as const }],
    sessions: { contract: [] },
    pendingApprovals: 0,
    statusText: '',
    userName: '陈晨',
    userRole: '审核员',
    onNavigate: vi.fn(),
    onNewSession: vi.fn(),
    ...over,
  } as any;
}

function openAccountDrawer() {
  fireEvent.click(screen.getByRole('button', { name: '账号' }));
  return screen.getByRole('dialog', { name: '账号' });
}

describe('B-03 账号抽屉在托管 / 非托管 / 登录失效三态下的知识与数据入口', () => {
  it.each([
    ['managed live', MANAGED_LIVE],
    ['managed expired', MANAGED_EXPIRED],
  ])('hides the dead knowledge entry and drops the old managed note (%s)', (_label, platform) => {
    render(<Shell {...shellProps({ platform, onPlatformLogin: vi.fn() })} />);
    const dialog = openAccountDrawer();
    expect(within(dialog).queryByRole('button', { name: '管理知识与数据' })).toBeNull();
    expect(within(dialog).queryByTestId('platform-managed-note')).toBeNull();
    expect(within(dialog).queryByText(/平台管理员/)).toBeNull();
  });

  it('masks the platform email in the account drawer and keeps the full account in title', () => {
    render(<Shell {...shellProps({ platform: MANAGED_LIVE, onPlatformLogin: vi.fn() })} />);
    const dialog = openAccountDrawer();
    expect(dialog.textContent ?? '').not.toContain('chen@company.example');
    const masked = within(dialog).getByTestId('platform-identity-email');
    expect(masked.textContent).toBe('ch***@company.example');
    expect(masked.getAttribute('title')).toBe('chen@company.example');
  });

  it('keeps the non-managed account drawer login entry and settings shortcut', () => {
    const onOpenSettings = vi.fn();
    render(<Shell {...shellProps({ platform: UNMANAGED, onPlatformLogin: vi.fn(), onOpenSettings })} />);
    const dialog = openAccountDrawer();
    expect(within(dialog).getByRole('button', { name: '登录' })).toBeTruthy();
    expect(within(dialog).queryByTestId('platform-managed-note')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '管理知识与数据' })).toBeNull();
    fireEvent.click(within(dialog).getByTestId('account-settings-row'));
    expect(onOpenSettings).toHaveBeenCalledWith();
  });
});

describe('B-03 send-feedback managed copy', () => {
  it('keeps the 知识与数据 settings path for local installs', () => {
    const denied = noticeForPromptResult({ ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' });
    expect(denied?.reason).toContain('设置 → 知识与数据');
    expect(denied?.pane).toBe('knowledge');
    const noDataset = noticeForPromptResult({ ok: false, code: 'CONNECTOR_DENIED', error: '还没有建库' });
    expect(noDataset?.reason).toContain('设置 → 知识与数据');
    const io = noticeForPromptResult({ ok: false, code: 'CONNECTOR_IO', error: 'ECONNREFUSED 10.0.0.1:9380' });
    expect(io?.reason).toContain('设置 → 知识与数据');
  });

  it('points managed installs at the platform administrator instead of the hidden knowledge page', () => {
    const denied = noticeForPromptResult(
      { ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' },
      { platformManaged: true },
    );
    expect(denied?.reason).toContain('平台管理员');
    expect(denied?.reason).not.toContain('知识与数据');
    expect(denied?.pane).toBe('knowledge');

    const noDataset = noticeForPromptResult({ ok: false, code: 'CONNECTOR_DENIED', error: '还没有建库' }, { platformManaged: true });
    expect(noDataset?.reason).toContain('平台管理员');
    expect(noDataset?.reason).not.toContain('知识与数据');

    const io = noticeForPromptResult({ ok: false, code: 'CONNECTOR_IO', error: 'ECONNREFUSED 10.0.0.1:9380' }, { platformManaged: true });
    expect(io?.reason).toContain('平台管理员');
    expect(io?.reason).not.toContain('设置 → 知识与数据');

    const promptErr = noticeForPromptError('请先在 设置 → 知识与数据 配置 SparkiiRAG', { platformManaged: true });
    expect(promptErr.reason).toContain('平台管理员');
    expect(promptErr.reason).not.toContain('设置 → 知识与数据');

    // 通用分支（code 非 CONNECTOR_*）只要文本提到「知识与数据」也不得透出隐藏路径。
    const generic = noticeForPromptResult(
      { ok: false, error: '请先在设置 → 知识与数据为该智能体绑定默认域' },
      { platformManaged: true },
    );
    expect(generic?.reason).toContain('平台管理员');
    expect(generic?.reason).not.toContain('设置 → 知识与数据');
    const localGeneric = noticeForPromptResult({ ok: false, error: '请先在设置 → 知识与数据为该智能体绑定默认域' });
    expect(localGeneric?.reason).toContain('设置 → 知识与数据');
  });
});

function chatApi(over: Record<string, unknown> = {}) {
  const channels: Record<string, (p: any) => void> = {};
  const api = {
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatSession: vi.fn().mockResolvedValue({ model: null }),
    getChatMessages: vi.fn().mockResolvedValue([]),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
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
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'qwen3:4b', models: ['qwen3:4b'], provider: 'sparkii-gateway' }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getPathForFile: vi.fn((file: File) => `C:/downloads/${file.name}`),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    on: vi.fn((channel: string, cb: (p: any) => void) => {
      channels[channel] = cb;
      return () => {};
    }),
    ...over,
  };
  return { api, channels };
}

function renderChat(api: any) {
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
  render(
    <StandardChatSurface
      agent={{ id: 'knowledge-qa', name: '法规问答', surfaceType: 'chat' }}
      sessionId="s1"
      mode="live"
      active
      session={{ entries: [], streaming: false, meta: {} }}
      actions={actions as any}
      api={api}
    />,
  );
  return { actions };
}

async function sendText(text: string) {
  const input = await screen.findByTestId('composer-input');
  fireEvent.change(input, { target: { value: text } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
}

describe('B-03 managed chat send failure', () => {
  it('uses platform-admin copy for a managed conversation and still routes the action to settings', async () => {
    const { api } = chatApi({
      promptSession: vi.fn().mockResolvedValue({ ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' }),
    });
    const { actions } = renderChat(api);

    await sendText('这份文件的合规风险是什么');

    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('平台管理员');
    expect(notice.textContent).not.toContain('设置 → 知识与数据');
    fireEvent.click(within(notice).getByRole('button', { name: /打开设置/ }));
    expect(actions.openSettings).toHaveBeenCalledWith('knowledge');
  });

  it('keeps the local settings copy for a non-managed conversation', async () => {
    const { api } = chatApi({
      getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
      promptSession: vi.fn().mockResolvedValue({ ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' }),
    });
    renderChat(api);

    await sendText('这份文件的合规风险是什么');

    const notice = await screen.findByTestId('send-blocked');
    expect(notice.textContent).toContain('设置 → 知识与数据');
    expect(notice.textContent).not.toContain('平台管理员');
  });
});
