import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useMemo, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TenderRadarMockTransport, containsContactData, type TenderRadarTransport } from '../../../packages/connectors/src/tender-radar/index.js';
import { sparkiiDark, sparkiiLight } from '@sparkii/theme';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';
import { DEFAULT_FILTERS, attachmentName, openableInPlace, type Opportunity, type PrivateOpportunity } from '../agents/tender-radar/surface/model.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

const privateItem: PrivateOpportunity = { kind: 'private', id: 'M1', title: '我的私有商机', region: '深圳', category: '商用净水', status: 'new', createdAt: '', updatedAt: '', attachments: [], timeline: [] };
const noopActions: AgentSurfaceProps['actions'] = { newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() };
function memoryStore() {
  const files = new Map<string, string>();
  const sealed: string[] = [];
  const sealedValues = new Map<string, string>();
  const deleteSealed = vi.fn(async (_agent: string, ref: string) => { sealedValues.delete(ref); return { ok: true }; });
  let queue: Promise<unknown> = Promise.resolve();
  const agentData = {
    read: async (_agent: string, path: string) => files.has(path) ? { ok: true as const, content: files.get(path)! } : { ok: false as const, error: { code: 'NOT_FOUND', message: 'missing' } },
    mutate: async (_agent: string, path: string, _principal: unknown, mutate: (current: string | undefined) => string) => {
      const work = queue.then(() => {
        const content = mutate(files.get(path));
        files.set(path, content);
        return { ok: true as const, content };
      });
      queue = work.catch(() => undefined);
      return work;
    },
    seal: async (_agent: string, value: string) => { sealed.push(value); const ref = `ref-${sealed.length}`; sealedValues.set(ref, value); return { ok: true as const, ref }; },
    deleteSealed,
  };
  const sessions = { currentDesktop: (principalId: string) => ({ principalId }), principalForSession: () => undefined };
  const localAction = createTenderRadarLocalActions({ agentData, agentDataSessions: sessions, subject: { userId: 'local-user' } } as never, new TenderRadarViewSnapshots());
  return { files, sealed, deleteSealed, store: new PersonalStore({
    agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path)! } : { ok: false, status: 404, error: 'missing' },
    agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
    agentDataSeal: async (_agent, value) => { sealed.push(value); const ref = `ref-${sealed.length}`; sealedValues.set(ref, value); return { ok: true, ref }; },
    agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref)! } : { ok: false, error: 'missing' },
    agentDataDeleteSealed: deleteSealed,
    connectorLocalAction: async (_service, action, args) => localAction('desktop:local-user', action, args ?? {}),
  }) };
}
function mockWindow() {
  const promptSession = vi.fn(async () => ({ ok: true }));
  const abortChat = vi.fn(async () => ({ ok: true }));
  const createSession = vi.fn(async () => ({ ok: true, sessionId: `session-${createSession.mock.calls.length}` }));
  const connectorValidateTarget = vi.fn(async () => ({ ok: true }));
  const connectorGetConfig = vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const }));
  const connectorSaveConfig = vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const }));
  const openAgentWithContext = vi.fn(async () => ({ ok: true, sessionId: 'bid-session' }));
  // PR-2：渲染层只调这一个命令（预检已删）；主进程负责复核/建会话/写 project.json。
  const bidImportTender = vi.fn(async (_request: { agentId: string; targetTenderId: string; source?: string }) => ({
    ok: true, sessionId: 'bid-session', projectId: 'bid-1', workspacePath: 'C:/ws/bid', importedMaterials: 0, reused: false,
  }));
  const openAgentSession = vi.fn(async () => ({ ok: true as const }));
  // 盘上判重（PR-4a）：默认“没导入过”；要测“已导入”的用例自己在拿到 sparkii 后改实现。
  const bidImportLookup = vi.fn(async (_agentId: string, _targetTenderId: string) => null as { sessionId: string; projectName?: string; status?: string; importedAt?: number } | null);
  /** PR-4 列表行的批量判重：默认整张表都没导入过；单个用例自己改实现。 */
  const bidImportLookupBatch = vi.fn(async (_agentId: string, _targetTenderIds: string[]) => ({} as Record<string, { sessionId: string; projectName?: string; status?: string; importedAt?: number }>));
  const connectorLocalAction = vi.fn(async () => ({ ok: true as const, data: { revision: 1 } }));
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const sparkii = {
    createSession, promptSession, abortChat, isolateSession: vi.fn(async () => ({ ok: true as const })), connectorValidateTarget,
    connectorGetConfig, connectorSaveConfig, openAgentWithContext, openAgentSession, bidImportTender, bidImportLookup, bidImportLookupBatch, connectorLocalAction,
    openChatSession: vi.fn(async (_sessionId: string) => ({ entries: [] as unknown[] })), on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }), completeText: vi.fn(),
    // Platform chat surface dependencies (forked into the radar panel).
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })),
    setChatThinkingLevel: vi.fn(async () => ({ ok: true })),
    setChatTitle: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true, steering: [], followUp: [] })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async (_agent: string, _path: string) => ({ ok: false as const, error: 'missing' }) as { ok: boolean; content?: string; error?: string }),
    agentDataWrite: vi.fn(async (_agent: string, _path: string, _content: string) => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []),
    decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
    platformStatus: vi.fn(async () => null as null | { state?: string; managed?: boolean; source?: string }),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return sparkii;
}
/** The radar panel reads the approval inbox, which the shell provides in production. */
function renderSurface(ui: Parameters<typeof render>[0], options: { closed?: boolean } = {}) {
  const api = (window as unknown as { sparkii: never }).sparkii;
  const view = render(<ApprovalInboxProvider api={api}>{ui}</ApprovalInboxProvider>);
  // 面板现在默认收起（inert + 不可见）：真正要测对话的用例先把它展开，别在收起态里点点。
  // 只有断言「收起态」本身的用例传 { closed: true }（面板行为见 tender-radar-chat-panel.test.tsx）。
  if (!options.closed) fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
  return view;
}
/** 会话隐私账本走主进程的 session.flags 本地 action（不再由 renderer 直接写保留路径）。 */
function sessionLedger(sparkii: ReturnType<typeof mockWindow>, files = new Map<string, string>()) {
  const agentData = {
    read: async (_agent: string, path: string) => files.has(path)
      ? { ok: true as const, content: files.get(path)! }
      : { ok: false as const, error: { code: 'NOT_FOUND', message: 'missing' } },
    write: async (_agent: string, path: string, content: string) => { files.set(path, content); return { ok: true as const }; },
  };
  const sessions = { currentDesktop: (principalId: string) => ({ principalId }), principalForSession: () => undefined };
  const localAction = createTenderRadarLocalActions({ agentData, agentDataSessions: sessions, subject: { userId: 'local-user' } } as never, new TenderRadarViewSnapshots());
  sparkii.connectorLocalAction.mockImplementation(async (_service: string, action: string, args?: Record<string, unknown>) => {
    if (action === 'session.flags.read' || action === 'session.flags.write') return localAction('desktop:local-user', action, args ?? {});
    return { ok: true as const, data: { revision: 1 } };
  });
  return files;
}
/**
 * 宿主壳层的最小替身：surface 调 openSession / focusSession 就换 `sessionId`
 * （与 App.tsx 的 bindCurrentSession / onOpenSession 一致），侧栏与面板因此同一条。
 */
function renderWithHost(options: {
  initial: string | null;
  sparkii: ReturnType<typeof mockWindow>;
  store: PersonalStore;
  transport?: TenderRadarTransport;
  control?: { switchTo(sessionId: string | null): void; sessionId?: string | null };
}) {
  const { initial, sparkii, store, transport, control } = options;
  const radarApi = new RadarApi(sparkii, transport ?? new TenderRadarMockTransport());
  const actions = { open: vi.fn(), focus: vi.fn() };
  function Host() {
    const [sessionId, setSessionId] = useState<string | null>(initial);
    if (control) control.switchTo = (next) => setSessionId(next);
    useEffect(() => { if (control) control.sessionId = sessionId; }, [sessionId]);
    const hostActions = useMemo<AgentSurfaceProps['actions']>(() => ({
      ...noopActions,
      openSession: (id: string) => { actions.open(id); setSessionId(id); },
      focusSession: (id: string) => { actions.focus(id); setSessionId(id); },
    }), []);
    return <TenderRadarSurface {...props} sessionId={sessionId} actions={hostActions} radarApi={radarApi} personalStore={store} />;
  }
  return { ...renderSurface(<Host />), actions };
}
async function waitForPrivacyIdle() {
  await waitFor(() => {
    expect((screen.getByRole('button', { name: '我的商机' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: '我的补充' }) as HTMLButtonElement).disabled).toBe(false);
  });
}
const props: AgentSurfaceProps = { agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }, sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions };
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('Tender Radar surface', () => {
  beforeEach(() => {
    mockWindow();
    // 面板开关会落到 localStorage：每个用例当成「第一次进这个页面」。
    // 显式装内存实现，不依赖运行环境带不带全局 localStorage（Node 26 上就没有）。
    installMemoryStorage();
  });
  it('filters scopes and only shows private manual opportunities in 我的', () => {
    const items: Opportunity[] = [{ id: 'T1', title: '团队商机', kind: 'manual', buyer: '', region: '广州', category: '直饮水', publishedAt: '', updatedAt: '', version: 1, sources: [], summary: '', hasDetail: false, privacy: 'team' }, privateItem];
    render(<RadarList items={items} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} />);
    expect(screen.getByText('团队商机')).toBeTruthy();
    expect(screen.getByText('我的私有商机')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /我的/ })[0]).toBeTruthy();
  });
  it('顶部标题行已删：同步健康只剩 ticker 里的状态点，演示数据 badge 仍在', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    // 旧的那一行（已同步 + 招标雷达）整行不见，主题面直接以 ticker 开头。
    expect(document.querySelector('.radar-topbar')).toBeNull();
    expect(document.querySelector('.topbar-center')).toBeNull();
    const dot = document.querySelector('.ticker-status');
    expect(dot).toBeTruthy();
    expect(dot!.getAttribute('data-tone')).toBe('ok');
    expect(dot!.getAttribute('title')).toBe('已同步');
    // 演示数据 badge 没跟着那一行一起消失，仍在 ticker 标签里。
    expect(document.querySelector('.ticker-label [data-testid="mock-badge"]')).toBeTruthy();
  }, 15_000);
  it('shares manual business fields while keeping contacts only in the local sidecar', async () => {
    const transport = new TenderRadarMockTransport();
    const { store, sealed } = memoryStore();
    mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    fireEvent.click(screen.getByRole('button', { name: '手动添加商机' }));
    fireEvent.change(screen.getByLabelText('商机名称'), { target: { value: '团队手动商机' } });
    fireEvent.change(screen.getByLabelText('可见范围'), { target: { value: 'team' } });
    fireEvent.change(screen.getByLabelText('联系人'), { target: { value: '王主任' } });
    fireEvent.change(screen.getByLabelText('电话'), { target: { value: '13800138000' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并共享' }));
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/opportunities')).toBe(true));
    const request = transport.requests.find((entry) => entry.path === '/v1/opportunities')!;
    expect(JSON.stringify(request.json)).not.toContain('13800138000');
    expect(JSON.stringify(request.json)).not.toContain('王主任');
    expect(store.snapshot().manual).toEqual([]);
    expect(store.snapshot().shared).toHaveLength(1);
    expect(sealed).toEqual(['王主任', '13800138000']);
    const toast = await screen.findByText(/已共享给团队/);
    // The tender id is an internal handle; the notice must not leak it to the user.
    expect(toast.textContent).toBe('已共享给团队，可在团队列表查看');
    // toast 与 FAB 同一个定位基准（工作区）：它只需要在启动按钮之上，不是视口元素。
    expect(toast.closest('.radar-workspace')).not.toBeNull();
  }, 15_000);
  it('falls back to polling after an SSE subscription failure', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const radar = new RadarApi({}, transport);
    renderSurface(<TenderRadarSurface {...props} radarApi={radar} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    vi.spyOn(radar.client, 'subscribeAnalysisEvents').mockImplementation(() => ({ async *[Symbol.asyncIterator]() { throw new Error('stream unavailable'); } }));
    const initialAnalysis = vi.spyOn(radar.client, 'getAnalysis');
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    await waitFor(() => expect(initialAnalysis).toHaveBeenCalled());
    await screen.findByRole('button', { name: /生成.*详评/ });
    const progress = { analysisId: 'A-fallback', tenderId: 'demo-tender-001', status: 'cancelled', stage: 'queued', progress: 100, updatedAt: '2026-11-27T01:00:00Z' };
    const create = vi.spyOn(radar.client, 'createAnalysis').mockResolvedValue({ analysisId: 'A-fallback', tenderId: 'demo-tender-001', tenderVersion: 1, status: 'queued' });
    const status = vi.spyOn(radar.client, 'getAnalysisStatus').mockResolvedValue(progress);
    fireEvent.click(screen.getByRole('button', { name: /生成.*详评/ }));
    fireEvent.click(await screen.findByRole('button', { name: '确认并生成' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    await waitFor(() => expect(status).toHaveBeenCalled());
    await screen.findByText('团队详评已取消');
    expect(screen.queryByRole('alert')).toBeNull();
  }, 15_000);

  it('keeps the server-confirmed cancelled state when a stale SSE event arrives', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const radar = new RadarApi({}, transport);
    renderSurface(<TenderRadarSurface {...props} radarApi={radar} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    const initialAnalysis = vi.spyOn(radar.client, 'getAnalysis');
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    await waitFor(() => expect(initialAnalysis).toHaveBeenCalled());
    await screen.findByRole('button', { name: /生成.*详评/ });
    const running = { analysisId: 'A-cancel', tenderId: 'demo-tender-001', status: 'running', stage: 'reading', progress: 30, updatedAt: '2026-11-27T01:00:00Z' };
    const cancelled = { ...running, status: 'cancelled', progress: 100 };
    const create = vi.spyOn(radar.client, 'createAnalysis').mockResolvedValue({ analysisId: 'A-cancel', tenderId: 'demo-tender-001', tenderVersion: 1, status: 'queued' });
    vi.spyOn(radar.client, 'subscribeAnalysisEvents').mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { id: 'evt-running', data: running };
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        yield { id: 'evt-stale', data: running };
      },
    }));
    vi.spyOn(radar.client, 'cancelAnalysis').mockResolvedValue(cancelled);
    const status = vi.spyOn(radar.client, 'getAnalysisStatus').mockResolvedValue(running);
    fireEvent.click(screen.getByRole('button', { name: /生成.*详评/ }));
    fireEvent.click(await screen.findByRole('button', { name: '确认并生成' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    fireEvent.click(await screen.findByRole('button', { name: '取消' }, { timeout: 3000 }));
    // 取消是写操作：先在 APP 内确认框里点「确认取消」，然后才是平台请求。
    fireEvent.click(within(screen.getByRole('dialog', { name: '取消团队详评' })).getByRole('button', { name: '确认取消' }));
    await screen.findByText('团队详评已取消', undefined, { timeout: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByText('团队详评已取消')).toBeTruthy();
    expect(screen.queryByText('正在生成团队详评')).toBeNull();
    expect(status).not.toHaveBeenCalled();
  }, 15_000);

  it('rejects contact details before personal notes reach local plaintext', async () => {
    const { store, files } = memoryStore();
    await store.addManual(privateItem);
    const before = files.get('personal/store.json');
    await expect(store.setNotes('M1', [{ id: 'N1', tenderId: 'M1', text: '联系 王主任 13800138000', createdAt: '', basedOn: 0 }]))
      .rejects.toThrow('个人补充不能包含联系人或电话');
    expect(files.get('personal/store.json')).toBe(before);
    expect(store.snapshot().overlays.M1).toBeUndefined();
  }, 15_000);
  it('makes zero server requests in private detail and omits forbidden tabs/actions', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual(privateItem);
    const radar = new RadarApi({}, transport);
    const view = renderSurface(<TenderRadarSurface {...props} radarApi={radar} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await screen.findByTestId('mock-badge');
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/usage')).toBe(true));
    const initialRequests = transport.requests.length;
    fireEvent.click(screen.getByText('我的私有商机'));
    await screen.findByRole('heading', { name: '我的私有商机' });
    expect(screen.queryByRole('tab', { name: /招标原文/ })).toBeNull();
    expect(screen.queryByRole('tab', { name: /相似案例/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /生成团队详评/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /导出简报/ })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    fireEvent.click(screen.getByRole('tab', { name: '本地附件' }));
    fireEvent.click(screen.getByRole('tab', { name: '本地时间线' }));
    expect(transport.requests).toHaveLength(initialRequests);
    view.unmount();
  }, 15_000);
  it('persists private follow-up changes locally with zero server requests', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual(privateItem);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/usage')).toBe(true));
    const initialRequests = transport.requests.length;
    fireEvent.click(screen.getByText('我的私有商机'));
    await screen.findByRole('heading', { name: '我的私有商机' });
    fireEvent.change(screen.getByRole('combobox', { name: '本地商机状态' }), { target: { value: 'viewed' } });
    await waitFor(() => expect(store.snapshot().manual[0].status).toBe('viewed'));
    await screen.findByText('本地状态已更新');
    fireEvent.click(screen.getByRole('button', { name: '加入跟进' }));
    await waitFor(() => expect(store.snapshot().manual[0].status).toBe('following'));
    expect(store.snapshot().manual[0].timeline.slice(-2).map((entry) => entry.title)).toEqual(['本地状态更新', '本地状态更新']);
    expect(transport.requests).toHaveLength(initialRequests);
  }, 15_000);
  it('exports private opportunities locally without radar service requests', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual(privateItem);
    await store.setNotes(privateItem.id, [{ id: 'note-export', tenderId: privateItem.id, text: '本地批注要随导出带出', anchor: 'announcement:p1', createdAt: '2026-12-16T08:00:00.000Z', basedOn: 0 }]);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/usage')).toBe(true));
    const initialRequests = transport.requests.length;
    fireEvent.click(screen.getByText('我的私有商机'));
    await screen.findByRole('heading', { name: '我的私有商机' });
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:local-export');
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      fireEvent.click(screen.getByRole('button', { name: '本地导出' }));
      await screen.findByText('已导出到本机');
      expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
      const exported = await createObjectURL.mock.calls[0][0].text();
      expect(exported).toContain('我的私有商机');
      expect(exported).toContain('本地批注要随导出带出');
      expect(exported).toContain('announcement:p1');
      expect(exported).toContain('2026-12-16T08:00:00.000Z');
      expect(click).toHaveBeenCalledOnce();
      expect(revokeObjectURL).not.toHaveBeenCalled();
      // The URL must outlive the click task, then be released by the deferred timer.
      const deferred = timers.mock.calls.find((call) => call[1] === 10_000)?.[0] as (() => void) | undefined;
      expect(deferred).toBeTypeOf('function');
      deferred?.();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-export');
      expect(transport.requests).toHaveLength(initialRequests);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      click.mockRestore();
      timers.mockRestore();
    }
  }, 15_000);
  it('starts a new isolated session after either privacy switch is disabled', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    const view = renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    // 计数口径（新行为）：宿主没传历史会话才会在挂载时新建一条（本用例 sessionId=null）；
    // 点侧栏历史走「采用」，不新建（见下方 session history 用例）。
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    expect(sparkii.createSession).toHaveBeenCalledWith({ profileId: 'tender-radar', allowDegradedKnowledge: true });
    sparkii.abortChat.mockRejectedValueOnce(new Error('abort failed'));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(2));
    await waitForPrivacyIdle();
    expect(sparkii.abortChat).toHaveBeenCalledWith('session-1');
    expect(sparkii.isolateSession).toHaveBeenCalledWith('session-1');
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(3));
    expect(sparkii.abortChat).toHaveBeenCalledWith('session-2');
    expect(sparkii.isolateSession).toHaveBeenCalledWith('session-2');
    view.unmount();
  }, 15_000);
  it('keeps model access blocked when a persisted privacy revocation cannot be committed', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    vi.spyOn(store, 'commitPrivacy').mockRejectedValueOnce(new Error('disk unavailable'));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await screen.findByText('disk unavailable');
    expect(sparkii.isolateSession).toHaveBeenCalledWith('session-1');
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '继续发送' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(sparkii.promptSession).not.toHaveBeenCalled();
  }, 15_000);
  it('keeps cached team rows visible on 5xx sync failure instead of falling back to manual-only', async () => {
    const fixture = new TenderRadarMockTransport();
    let fail = false;
    const transport: TenderRadarTransport = {
      request: async (req) => fail && req.path === '/v1/tenders'
        ? { status: 503, headers: {}, data: { error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } } }
        : fixture.request(req),
      subscribe: fixture.subscribe.bind(fixture),
    };
    const { store } = memoryStore();
    const sparkii = mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
    await screen.findByText('[演示] 某园区直饮水设备采购');
    fail = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText('[演示] 某园区直饮水设备采购')).toBeTruthy();
  }, 15_000);
  it('recovers a persisted revocation tombstone and allows a fresh session', async () => {
    const fixture = new TenderRadarMockTransport();
    const transport: TenderRadarTransport = { request: fixture.request.bind(fixture), subscribe: fixture.subscribe.bind(fixture) };
    const { store } = memoryStore();
    const enabled = { privateModelAllowed: true, personalContextAllowed: false };
    const prepared = await store.preparePrivacy(enabled);
    await store.commitPrivacy(enabled, prepared.revision);
    await store.preparePrivacy({ privateModelAllowed: false, personalContextAllowed: false });
    const sparkii = mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
    await screen.findByText('[演示] 某园区直饮水设备采购');
    // The recovery tombstone closes session-1 and opens a fresh session before any send.
    await waitFor(() => expect(sparkii.createSession.mock.calls.length).toBeGreaterThanOrEqual(1));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(sparkii.isolateSession).toHaveBeenCalledWith('session-1'));
    await waitFor(() => expect((screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement).disabled).toBe(false));
    await waitFor(() => expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(false), { timeout: 3000 });
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '使用新对话' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
    expect(sparkii.promptSession.mock.calls[0][0]).toBe('session-2');
  }, 15_000);
  it('persists a revocation tombstone before isolation and never commits it after isolation fails', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    const preparePrivacy = vi.spyOn(store, 'preparePrivacy');
    const commitPrivacy = vi.spyOn(store, 'commitPrivacy');
    sparkii.isolateSession.mockRejectedValueOnce(new Error('isolation unavailable'));
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    preparePrivacy.mockClear();
    commitPrivacy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await screen.findByText('isolation unavailable');
    expect(preparePrivacy).toHaveBeenCalledTimes(1);
    expect(commitPrivacy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '继续发送' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(sparkii.promptSession).not.toHaveBeenCalled();
  }, 15_000);
  it('does not apply a pre-switch privacy snapshot after an overlapping load', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    let finishLoad!: (value: Awaited<ReturnType<PersonalStore['load']>>) => void;
    vi.spyOn(store, 'load').mockImplementationOnce(() => new Promise((resolve) => { finishLoad = resolve; }));
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(sparkii.isolateSession).toHaveBeenCalledTimes(1));
    finishLoad({ ...store.snapshot(), privacy: { privateModelAllowed: true, personalContextAllowed: true } });
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/tenders')).toBe(true));
    expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('false');
  }, 15_000);
  it('blocks overlapping privacy changes and prompts until isolation finishes', async () => {
    const fixture = new TenderRadarMockTransport();
    const transport: TenderRadarTransport = { request: fixture.request.bind(fixture), subscribe: fixture.subscribe.bind(fixture) };
    const { store } = memoryStore();
    await store.addManual(privateItem);
    const sparkii = mockWindow();
    let finishIsolation!: (value: { ok: true }) => void;
    sparkii.isolateSession.mockImplementationOnce(() => new Promise((resolve) => { finishIsolation = resolve; }));
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    const backToList = screen.queryByRole('button', { name: '返回列表' });
    if (backToList) fireEvent.click(backToList);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    await screen.findByRole('heading', { name: '[演示] 某园区直饮水设备采购' });
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '分析团队商机' } });
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(sparkii.isolateSession).toHaveBeenCalledTimes(1));
    expect((screen.getByRole('button', { name: '我的补充' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(sparkii.promptSession).not.toHaveBeenCalled();
    expect(sparkii.isolateSession).toHaveBeenCalledTimes(1);
    finishIsolation({ ok: true });
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    await waitForPrivacyIdle();
    expect(store.snapshot().privacy).toEqual({ privateModelAllowed: false, personalContextAllowed: true });
    await waitFor(() => expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(false), { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
    expect(sparkii.promptSession.mock.calls[0][0]).toBe('session-2');
  }, 20_000);
  it('sends the next prompt in a fresh session without closed private context', async () => {
    const fixture = new TenderRadarMockTransport();
    const transport: TenderRadarTransport = { request: fixture.request.bind(fixture), subscribe: fixture.subscribe.bind(fixture) };
    const { store } = memoryStore();
    const sparkii = mockWindow();
    await store.addManual({ ...privateItem, description: '私有描述标记' });
    await store.setNotes('M1', [{ id: 'private-note', tenderId: 'M1', text: '私有补充标记', createdAt: '', basedOn: 0 }]);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByText('我的私有商机'));
    await screen.findByRole('heading', { name: '我的私有商机' });
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '分析私有商机' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
    expect(sparkii.promptSession.mock.calls[0][0]).toBe('session-1');
    expect(sparkii.promptSession.mock.calls[0][1]).not.toContain('私有补充标记');
    expect(sparkii.promptSession.mock.calls[0][1]).toBe('分析私有商机');
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(2));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(3));
    await waitForPrivacyIdle();
    const backToList = screen.queryByRole('button', { name: '返回列表' });
    if (backToList) fireEvent.click(backToList);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    await screen.findByRole('heading', { name: '[演示] 某园区直饮水设备采购' });
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '分析团队商机' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(2));
    expect(sparkii.promptSession.mock.calls[1][0]).toBe('session-3');
    expect(sparkii.promptSession.mock.calls[1][1]).not.toContain('我的私有商机');
    expect(sparkii.promptSession.mock.calls[1][1]).not.toContain('私有补充标记');
    expect(sparkii.promptSession.mock.calls[1][1]).not.toContain('私有描述标记');
  }, 15_000);
  it('requires cost confirmation before detailed analysis and disables export without analysis id', async () => {
    const transport = new (class extends TenderRadarMockTransport {
      override async request<T>(request: Parameters<TenderRadarTransport['request']>[0]) {
        const result = await super.request<T>(request);
        if (request.path !== '/v1/tenders/demo-tender-001') return result;
        const { analysisSummary: _analysisSummary, ...tender } = result.data as unknown as Record<string, unknown>;
        return { ...result, data: tender as T };
      }
    })();
    const requests = transport.requests;
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    await waitFor(() => expect(requests.some((request) => request.path === '/v1/tenders/demo-tender-001')).toBe(true));
    // This fixture deliberately has hasDetail but no analysisSummary: export must remain unavailable.
    expect((screen.getByRole('button', { name: '导出简报' }) as HTMLButtonElement).disabled).toBe(true);
    expect(requests.some((request) => request.path.endsWith('/export'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '重新生成详评' }));
    expect(screen.getByRole('dialog', { name: '重新生成团队详评' })).toBeTruthy();
    expect(screen.getByText(/预计成本 ¥2/)).toBeTruthy();
    const count = requests.filter((request) => request.path.endsWith('/analyses')).length;
    expect(count).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: '确认并生成' }));
    await waitFor(() => expect(requests.some((request) => request.method === 'POST' && request.path.endsWith('/analyses'))).toBe(true));
  }, 15_000);
  it('marks personal notes based on an older team analysis without merging them', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.setNotes('demo-tender-001', [{ id: 'old-note', tenderId: 'demo-tender-001', text: '旧版判断', createdAt: '', basedOn: 0 }]);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    expect(await screen.findByText('部分批注基于旧版详评，未自动合并。')).toBeTruthy();
    expect(screen.getByText('旧版判断')).toBeTruthy();
  }, 15_000);
  it('loads team attachments and enables export only after a confirmed analysis has an id', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(await screen.findByText('附件 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /团队详评/ }));
    fireEvent.click(screen.getByRole('button', { name: '重新生成详评' }));
    fireEvent.click(screen.getByRole('button', { name: '确认并生成' }));
    await screen.findByRole('heading', { name: '演示第 1 节' });
    const exportButton = screen.getByRole('button', { name: '导出简报' }) as HTMLButtonElement;
    await waitFor(() => expect(exportButton.disabled).toBe(false));
    fireEvent.click(exportButton);
    // 导出是平台写操作（新建导出文件）：确认在 APP 内，确认后才有 POST。
    fireEvent.click(within(screen.getByRole('dialog', { name: '导出团队简报' })).getByRole('button', { name: '确认导出' }));
    await screen.findByRole('dialog', { name: '导出简报' });
    expect(transport.requests.some((request) => request.method === 'POST' && request.path === '/v1/analyses/demo-analysis-001/export')).toBe(true);
  }, 15_000);
  it('rejects a detailed report that is not bound to the selected tender version', async () => {
    const transport = new (class extends TenderRadarMockTransport {
      override async request<T>(request: Parameters<TenderRadarTransport['request']>[0]) {
        const result = await super.request<T>(request);
        if (request.path !== '/v1/analyses/demo-analysis-001') return result;
        return { ...result, data: { ...(result.data as unknown as Record<string, unknown>), version: 999 } as T };
      }
    })();
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(await screen.findByRole('tab', { name: '团队详评' }));
    expect(await screen.findByText('团队详评与当前商机版本不一致，请刷新后重试')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '值得' })).toBeNull();
    expect(screen.queryByRole('button', { name: '不值得' })).toBeNull();
    expect(transport.requests.some((request) => request.path.endsWith('/export'))).toBe(false);
  }, 15_000);
  it('shares only redacted business fields and removes the local private original', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual({ ...privateItem, description: '直饮水需求' }, { name: '王主任', phone: '13800138000' });
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('我的私有商机'));
    fireEvent.click(screen.getAllByRole('button', { name: '共享给团队' })[0]);
    fireEvent.click(screen.getByRole('button', { name: '确认共享' }));
    await waitFor(() => expect(store.snapshot().manual).toEqual([]));
    expect(store.snapshot().shared[0]).toMatchObject({ privateId: 'M1', tenderId: 'demo-tender-002' });
    expect(await store.readContact('demo-tender-002')).toEqual({ name: '王主任', phone: '13800138000' });
    await store.deleteContact('demo-tender-002');
    expect(await store.readContact('demo-tender-002')).toEqual({});
    const request = transport.requests.find((entry) => entry.path === '/v1/opportunities');
    expect(request?.method).toBe('POST');
    const body = JSON.stringify(request?.json);
    expect(body).not.toContain('13800138000');
    expect(body).not.toContain('王主任');
    expect(body).not.toContain('contact');
    expect(body).not.toContain('phone');
  }, 15_000);
  it('keeps contacts out of local plaintext and out of model recognition', async () => {
    const transport = new TenderRadarMockTransport();
    const { store, sealed, files, deleteSealed } = memoryStore();
    const sparkii = mockWindow();
    sparkii.completeText.mockResolvedValue({ ok: true, text: JSON.stringify({ title: '识别商机', description: '正文', contact: '王主任', phone: '13800138000' }) });
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    fireEvent.click(screen.getByRole('button', { name: '手动添加商机' }));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.change(screen.getByLabelText('商机名称'), { target: { value: '我的项目' } });
    fireEvent.change(screen.getByLabelText('联系人'), { target: { value: '王主任' } });
    fireEvent.change(screen.getByLabelText('电话'), { target: { value: '13800138000' } });
    fireEvent.change(screen.getByLabelText('粘贴公告'), { target: { value: '采购直饮水，联系王主任 13800138000' } });
    fireEvent.click(screen.getByRole('button', { name: '模型识别' }));
    await waitFor(() => expect(sparkii.completeText).toHaveBeenCalled());
    expect(sparkii.completeText.mock.calls[0][1]).not.toContain('13800138000');
    await waitFor(() => expect((screen.getByLabelText('商机名称') as HTMLInputElement).value).toBe('识别商机'));
    expect((screen.getByRole('button', { name: '保存并本地评分' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '保存并本地评分' }));
    await waitFor(() => expect(sealed).toEqual(['王主任', '13800138000']));
    const plaintext = [...files.values()].join('');
    expect(plaintext).not.toContain('13800138000');
    expect(plaintext).not.toContain('王主任');
    const saved = store.snapshot().manual[0];
    expect(await store.readContact(saved.id)).toEqual({ name: '王主任', phone: '13800138000' });
    await screen.findByText(/王主任/);
    fireEvent.click(screen.getByRole('button', { name: '删除本地联系人' }));
    fireEvent.click(await screen.findByRole('button', { name: '删除' }));
    await waitFor(() => expect(store.snapshot().manual[0].contact).toBeUndefined());
    expect(deleteSealed).toHaveBeenCalledTimes(2);
    expect(await store.readContact(saved.id)).toEqual({});
  }, 15_000);
  it('imports through the single main-process command, with no renderer preflight', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(await screen.findByTestId('bid-import-start'));
    // 一个命令：复核/附件/建会话/写 project.json/导航全在主进程。
    await waitFor(() => expect(sparkii.bidImportTender).toHaveBeenCalledWith({
      agentId: 'bid-writing', targetTenderId: 'demo-tender-001', source: 'renderer',
    }));
    await waitFor(() => expect(sparkii.bidImportTender).toHaveBeenCalledTimes(1));
    // 渲染层**不再**预检，也不再用旧的 openAgentWithContext 建会话（plan §6-C1-4）。
    expect(sparkii.connectorValidateTarget).not.toHaveBeenCalled();
    expect(sparkii.openAgentWithContext).not.toHaveBeenCalled();
    // 成功 = 项目建好之后才切：按钮格变成「已导入 · 打开标书项目」。
    // **不弹 toast**（导航只由宿主的 `agent-context-opened` 发一次；雷达不再自己来一下）。
    await screen.findByRole('button', { name: /已导入 · 打开标书项目/ });
    expect(screen.queryByTestId('bid-import-toast')).toBeNull();
  }, 15_000);
  it('keeps the english internal message of a rejected target out of the UI', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    // 真机 2026-12-12 的那一句：命令拒绝时带的是英文内部句。
    sparkii.bidImportTender.mockResolvedValueOnce({
      ok: false, code: 'TARGET_UNKNOWN', message: 'target is not in the known team catalogue', retryable: false,
    });
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(screen.getByRole('button', { name: '导入到标书写作' }));
    // 失败只给中文（渠道 1 行内决策卡）：不把主进程的英文内部句搬上屏。
    const card = await screen.findByTestId('bid-import-card');
    expect(card.textContent).toContain('平台拒绝了这个商机的导入：它不在本机的团队商机列表里。');
    expect(card.textContent).toContain('导入被拒绝，项目没有建成。');
    expect(document.body.textContent).not.toContain('known team catalogue');
    // 失败态硬规则：不出现「已导入」；F5 不给 [重新连接]。
    expect(screen.queryByText(/已导入 · 打开标书项目/)).toBeNull();
    expect(screen.queryByTestId('bid-import-reconnect')).toBeNull();
  }, 15_000);
  it('does not report a project when the command denies the target', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    sparkii.bidImportTender.mockResolvedValueOnce({
      ok: false, code: 'TARGET_DENIED', message: '目标不是团队商机', retryable: false,
    });
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(screen.getByRole('button', { name: '导入到标书写作' }));
    const card = await screen.findByTestId('bid-import-card');
    expect(card.textContent).toContain('平台拒绝了这个商机的导入：不在你的团队可见范围内。');
    expect(screen.queryByText(/已导入 · 打开标书项目/)).toBeNull();
  }, 15_000);
  it('sanitized attachment fallback name cannot itself look like a phone number', () => {
    // A random UUID can contain an 11-digit run shaped like a mobile number (e.g. ...18815326857);
    // putting the raw id in the fallback name made uploadAttachment reject its own sanitized name.
    const fallback = attachmentName('13800138000-王主任-需求.txt', 'file-00000000-0000-4000-8000-18815326857');
    expect(fallback).not.toContain('13800138000');
    expect(fallback).not.toContain('王主任');
    expect(fallback.endsWith('.txt')).toBe(true);
    expect(/\d/.test(fallback)).toBe(false);
    expect(openableInPlace(fallback)).toBe(true);
    expect(containsContactData(fallback)).toBe(false);
  });
  it('persists private attachment bytes locally and uploads them only after sharing', async () => {
    const transport = new TenderRadarMockTransport();
    const { store, files } = memoryStore();
    // 固定一个末段是「0 开头 12 位数字」的 UUID：旧回退名「附件-<attachmentId>」会被座机脱敏正则误判。
    const randomUUID = vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-056749417436' as `${string}-${string}-${string}-${string}-${string}`);
    try {
      renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
      await screen.findByTestId('mock-badge');
      fireEvent.click(screen.getByRole('button', { name: '手动添加商机' }));
      fireEvent.change(screen.getByLabelText('商机名称'), { target: { value: '带附件商机' } });
      const attachment = new File([new Uint8Array([1, 2, 3])], '13800138000-王主任-需求.txt', { type: 'text/plain' });
      fireEvent.change(screen.getByLabelText('本地附件'), { target: { files: [attachment] } });
      fireEvent.click(screen.getByRole('button', { name: '保存并本地评分' }));
      await screen.findByRole('heading', { name: '带附件商机' }, { timeout: 10_000 });
      const saved = store.snapshot().manual[0];
      expect(saved.attachments[0].name).not.toContain('13800138000');
      expect(saved.attachments[0].name).not.toContain('王主任');
      expect(saved.attachments[0].name).toMatch(/^附件-.*\.txt$/);
      expect(/\d/.test(saved.attachments[0].name)).toBe(false);
      expect(saved.attachments[0].storagePath).toContain('personal/attachments/');
      expect([...files.values()].join('')).toContain(btoa('\u0001\u0002\u0003'));
      expect(transport.requests.some((request) => request.path === '/v1/uploads')).toBe(false);
      fireEvent.click(screen.getByRole('tab', { name: '本地附件' }));
      expect(await screen.findByRole('button', { name: /下载/ }, { timeout: 10_000 })).toBeTruthy();
      fireEvent.click(screen.getAllByRole('button', { name: '共享给团队' })[0]);
      fireEvent.click(await screen.findByRole('button', { name: '确认共享' }, { timeout: 10_000 }));
      await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/uploads')).toBe(true), { timeout: 10_000 });
      const upload = transport.requests.find((request) => request.path === '/v1/uploads');
      expect(new Uint8Array(upload?.bytes ?? [])).toEqual(new Uint8Array([1, 2, 3]));
      expect(upload?.headers?.['Content-Type']).toBe('text/plain');
      const opportunity = transport.requests.find((request) => request.path === '/v1/opportunities');
      expect(JSON.parse(JSON.stringify(opportunity?.json)).uploadIds).toEqual(['demo-upload-001']);
    } finally {
      randomUUID.mockRestore();
    }
  }, 30_000);
  it('pages through team tenders and stops when the server says there is no more', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByText('[演示] 某园区直饮水设备采购');
    expect(screen.getByText(/已加载 15 条/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/tenders' && request.query?.cursor === 'end')).toBe(true), { timeout: 5000 });
    await waitFor(() => expect(screen.getByText(/共 15 条/)).toBeTruthy(), { timeout: 5000 });
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
  }, 15_000);
  it('opens and previews a team attachment while keeping its original file name for the OS', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(await screen.findByRole('tab', { name: '附件' }, { timeout: 5000 }));
    expect(await screen.findByText('附件 1', undefined, { timeout: 5000 })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '在本机打开' }));
    await waitFor(() => expect(sparkii.openAttachmentFile).toHaveBeenCalledWith(expect.objectContaining({ name: '演示需求.pdf', bytes: expect.any(Uint8Array) })), { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    expect(await screen.findByTestId('radar-document-preview', undefined, { timeout: 5000 })).toBeTruthy();
  }, 15_000);
  it('does not offer a file uploader in the radar composer', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    await waitFor(() => expect(screen.getByTestId('composer-input')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '上传文件' })).toBeNull();
  }, 15_000);
  it('virtualizes lists over 200 rows and reveals later rows on scroll', () => {
    const items: Opportunity[] = Array.from({ length: 250 }, (_, index) => ({ id: `T-${index}`, title: `商机 ${index}`, kind: 'manual', buyer: '', region: '广州', category: '直饮水', publishedAt: '', updatedAt: '', version: 1, sources: [], summary: '', hasDetail: false, privacy: 'team' }));
    const { container } = render(<RadarList items={items} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} />);
    expect(container.querySelectorAll('.tender-table tbody tr').length).toBeLessThan(30);
    expect(screen.queryByText('商机 249')).toBeNull();
    fireEvent.scroll(container.querySelector('.table-scroll')!, { target: { scrollTop: 16_200 } });
    expect(screen.getByText('商机 249')).toBeTruthy();
    expect(container.querySelectorAll('.tender-table tbody tr').length).toBeLessThan(30);
  });

  it('has no local theme toggle or settings drawer; service config lives in system settings', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    expect(screen.queryByRole('button', { name: '切换主题' })).toBeNull();
    expect(screen.queryByRole('button', { name: '设置' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull();
    expect(sparkii.connectorSaveConfig).not.toHaveBeenCalled();
  }, 15_000);

  it('follows the global html.dark theme instead of a local theme class', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    document.documentElement.classList.add('dark');
    try {
      renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
      await screen.findByTestId('mock-badge');
      const main = screen.getByTestId('tender-radar');
      expect(main.classList.contains('theme-dark')).toBe(false);
      expect(document.documentElement.classList.contains('dark')).toBe(true);
    } finally {
      document.documentElement.classList.remove('dark');
    }
  }, 15_000);

  it('pushes a bounded view snapshot and keeps private rows out until the switch is on', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual(privateItem);
    const sparkii = mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByText('[演示] 某园区直饮水设备采购');
    const snapshots = () => sparkii.connectorLocalAction.mock.calls.filter((call) => call[1] === 'view.snapshot');
    await waitFor(() => expect(snapshots().length).toBeGreaterThan(0));
    expect(snapshots().every((call) => call[0] === 'tender-radar')).toBe(true);
    const last = snapshots().at(-1)!;
    expect(typeof last[3]).toBe('string');
    const snapshot = (last[2] as { snapshot: Record<string, unknown> }).snapshot;
    expect(JSON.stringify(snapshot)).not.toContain('我的私有商机');
    expect((snapshot.visible as unknown[]).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(JSON.stringify((snapshots().at(-1)![2] as { snapshot: unknown }).snapshot)).toContain('我的私有商机'));
  }, 15_000);
  it('sends only the user text: no context pack is injected into the prompt', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    await screen.findByRole('heading', { name: '[演示] 某园区直饮水设备采购' });
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '这个商机的截止时间是什么时候' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
    expect(sparkii.promptSession.mock.calls[0][1]).toBe('这个商机的截止时间是什么时候');
    expect(sparkii.promptSession.mock.calls[0][1]).not.toContain('Context pack');
  }, 15_000);
  it('closes the slide-over chat panel with Escape and returns focus to the launcher', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />, { closed: true });
    await screen.findByTestId('mock-badge');
    const fab = screen.getByRole('button', { name: '打开聊天' });
    const panel = screen.getByTestId('radar-chat');
    expect(fab.getAttribute('aria-expanded')).toBe('false');
    expect(panel.className).not.toContain('chat-open');
    fireEvent.click(fab);
    expect(panel.className).toContain('chat-open');
    expect(fab.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panel.className).not.toContain('chat-open');
    expect(fab.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(fab);
  }, 15_000);

  it('leaves Escape to an open dialog instead of collapsing the chat panel under it', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />, { closed: true });
    await screen.findByTestId('mock-badge');
    fireEvent.click(screen.getByRole('button', { name: '打开聊天' }));
    fireEvent.click(screen.getByRole('button', { name: '手动添加商机' }));
    expect(screen.getByRole('dialog', { name: '手动添加商机' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('radar-chat').className).toContain('chat-open');
  }, 15_000);

  it('shows what each privacy switch exposes instead of an icon-only toggle', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    await waitForPrivacyIdle();
    const mine = screen.getByRole('button', { name: '我的商机' });
    // 可见短标签 + 明确的开/关文字，关闭态不能只靠颜色深浅
    expect(mine.textContent).toContain('商机');
    expect(mine.textContent).toContain('关');
    expect(screen.getByRole('button', { name: '我的补充' }).textContent).toContain('补充');
    fireEvent.click(mine);
    await waitFor(() => expect(mine.getAttribute('aria-pressed')).toBe('true'));
    expect(mine.textContent).toContain('开');
    expect(screen.getByTestId('privacy-hint').textContent).toContain('开启后模型可读到我的商机');
    await waitForPrivacyIdle();
  }, 15_000);

  it('explains the first opt-in once and lets the user close the note', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByTestId('privacy-hint').textContent).toContain('开启后模型可读到我的补充');
    fireEvent.click(screen.getByRole('button', { name: '关闭说明' }));
    expect(screen.queryByTestId('privacy-hint')).toBeNull();
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('false'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('true'));
    expect(screen.queryByTestId('privacy-hint')).toBeNull();
    await waitForPrivacyIdle();
  }, 15_000);

  it('binds the empty-state suggestions to the agent skills', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    sparkii.listAgentSkills = vi.fn(async () => ({ skills: [
      { name: 'explain_score', description: '解释评分' },
      { name: 'compare_tenders', description: '对比商机' },
      { name: 'followup_draft', description: '起草跟进' },
    ] }));
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    const list = await screen.findByTestId('chat-suggestions');
    const buttons = within(list).getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual([
      '解释当前匹配度explain_score',
      '对比列表前两个商机compare_tenders',
      '起草团队跟进话术followup_draft',
    ]);
    fireEvent.click(buttons[0]!);
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalled());
    // 点击即带技能前缀发送，时间线才能画出「正在用哪个技能」的 chip。
    expect(sparkii.promptSession.mock.calls[0][1]).toBe('/explain_score 解释当前匹配度');
  }, 15_000);

  it('aliases the theme source and keeps only genuinely local dark overrides', () => {
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'agents/tender-radar/surface/radar.css'), 'utf8');
    // Every surface token aliases the platform source, so .dark reaches it without a copy.
    expect(css).toContain('--bg:var(--color-bg)');
    expect(css).toContain('--text-3:var(--color-textMuted)');
    expect(css).toContain('--border:var(--color-border)');
    expect(css).not.toContain('.theme-dark');
    // The only hand-written dark block left is the private-marker exception, which
    // has no platform token and must not re-declare surfaces, text or borders.
    expect(css).toMatch(/html\.dark \.tender-radar\s*\{/);
    expect(css).not.toMatch(/html\.dark \.tender-radar \{[^}]*--(?:bg|surface|border|text|primary|green|amber|red|gray):/);
  });
  it('declares the three prototype container breakpoints and no viewport width dependency', () => {
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'agents/tender-radar/surface/radar.css'), 'utf8');
    expect(css).toContain('container-type:inline-size');
    expect(css).toContain('@container (max-width:1439px)');
    expect(css).toContain('@container (max-width:1180px)');
    expect(css).toContain('@container (max-width:900px)');
    expect(css).not.toContain('window.innerWidth');
    expect(css).toMatch(/\.mini-list\s*\{\s*display:none/);
    // 面板不再是「宽屏常开、窄屏 display:none」：任何宽度都是同一张浮动卡片，
    // 收起态靠 visibility + 位移退场（布局与测量继续活着）。
    expect(css).toMatch(/\.chat-panel\s*\{[^}]*visibility:hidden/);
    expect(css).not.toMatch(/\.chat-panel\s*\{[^}]*display:none/);
  });
  it('keeps the contract type scale: 14px body and no off-scale font sizes', () => {
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'agents/tender-radar/surface/radar.css'), 'utf8');
    // DESIGN.md pins the scale in the theme source; the surface only aliases it.
    expect(css).toContain('--fs-base:var(--font-size-lg)');
    expect(sparkiiLight.font['size-lg']).toBe('14px');
    expect(css).toContain('font:var(--fs-base)/1.55 var(--font)');
    expect(css).not.toMatch(/font-size:\s*[0-9.]+px/);
    expect(css).toContain('--text-3:var(--color-textMuted)');
  });
  it('keeps tertiary text at AA contrast on every surface token it is used on', () => {
    const luminance = (hex: string): number => {
      const value = parseInt(hex.replace('#', ''), 16);
      const channels = [value >> 16 & 255, value >> 8 & 255, value & 255].map((channel) => {
        const scaled = channel / 255;
        return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const contrast = (a: string, b: string): number => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (light + 0.05) / (dark + 0.05);
    };
    // The contrast promise is a property of the theme source, not of this file's
    // local palette, so it is asserted against the tokens the surface aliases.
    const light = sparkiiLight.color;
    for (const background of [light.surface, light.surfaceSubtle, light.surfaceMuted]) {
      expect(contrast(light.textMuted, background)).toBeGreaterThanOrEqual(4.5);
    }
    const dark = sparkiiDark.color;
    for (const background of [dark.bg, dark.surface, dark.surfaceMuted]) {
      expect(contrast(dark.textMuted, background)).toBeGreaterThanOrEqual(4.5);
    }
  });

  // 「先把对话存下来」：点侧栏历史就采用那条会话，开关按会话走，切会话不串内容。
  describe('session history', () => {
    it('opens the session picked in the sidebar instead of creating a new one', async () => {
      const sparkii = mockWindow();
      const { store } = memoryStore();
      const ledger = sessionLedger(sparkii);
      sparkii.openChatSession.mockImplementation(async (sessionId: string) => ({
        entries: sessionId === 'hist-1'
          ? [{ type: 'message', id: 'h1', message: { role: 'user', content: [{ type: 'text', text: '上周问过的商机' }] } }]
          : [],
      }));
      renderWithHost({ initial: 'hist-1', sparkii, store });
      await screen.findByText('上周问过的商机');
      expect(sparkii.openChatSession).toHaveBeenCalledWith('hist-1');
      // 新行为：有历史会话就不再「挂载即新建」。
      expect(sparkii.createSession).not.toHaveBeenCalled();
      fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '接着说' } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
      expect(sparkii.promptSession.mock.calls[0][0]).toBe('hist-1');
      // 采用时把当前开关记到这条会话上：下次回访不必再问。
      expect(ledger.get('privacy/session-flags/hist-1.json')).toContain('"privateModelAllowed":false');
    }, 15_000);
    it('asks before adopting a session whose privacy state differs, and widens on confirm', async () => {
      const sparkii = mockWindow();
      const { store } = memoryStore();
      const ledger = sessionLedger(sparkii);
      ledger.set('privacy/session-flags/hist-2.json', JSON.stringify({ privateModelAllowed: true, personalContextAllowed: false, recordedAt: '2026-12-01T00:00:00.000Z' }));
      renderWithHost({ initial: 'hist-2', sparkii, store });
      const dialog = await screen.findByRole('dialog', { name: '采用这条历史对话' });
      expect(dialog.textContent).toContain('我的商机');
      // 确认之前不切换、也不新建。
      expect(sparkii.openChatSession).not.toHaveBeenCalled();
      expect(sparkii.createSession).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: '采用并继续' }));
      await waitFor(() => expect(sparkii.openChatSession).toHaveBeenCalledWith('hist-2'));
      await waitForPrivacyIdle();
      expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('false');
      expect(ledger.get('privacy/session-flags/hist-2.json')).toContain('"privateModelAllowed":true');
      expect(sparkii.createSession).not.toHaveBeenCalled();
    }, 15_000);
    it('stays on the current session when the adoption is cancelled', async () => {
      const sparkii = mockWindow();
      const { store } = memoryStore();
      const ledger = sessionLedger(sparkii);
      const control = { switchTo: (_sessionId: string | null) => {}, sessionId: null as string | null };
      const view = renderWithHost({ initial: 'curr-1', sparkii, store, control });
      await waitFor(() => expect(sparkii.openChatSession).toHaveBeenCalledWith('curr-1'));
      ledger.set('privacy/session-flags/hist-3.json', JSON.stringify({ privateModelAllowed: true, personalContextAllowed: true }));
      act(() => control.switchTo('hist-3'));
      const dialog = await screen.findByRole('dialog', { name: '采用这条历史对话' });
      expect(control.sessionId).toBe('hist-3');
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '采用这条历史对话' })).toBeNull());
      // 取消要把宿主切回原来那条：侧栏高亮和面板不能分叉。
      await waitFor(() => expect(control.sessionId).toBe('curr-1'));
      expect(sparkii.createSession).not.toHaveBeenCalled();
      // 开关没被这条历史会话改掉，发送仍落在原来那条会话上。
      expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('false');
      fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '还是这条' } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
      expect(sparkii.promptSession.mock.calls[0][0]).toBe('curr-1');
      view.unmount();
    }, 15_000);
    it('creates a fresh session when the adoption is cancelled before any session exists', async () => {
      const sparkii = mockWindow();
      const { store } = memoryStore();
      sessionLedger(sparkii).set('privacy/session-flags/hist-4.json', JSON.stringify({ privateModelAllowed: true, personalContextAllowed: false }));
      renderWithHost({ initial: 'hist-4', sparkii, store });
      const dialog = await screen.findByRole('dialog', { name: '采用这条历史对话' });
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
      await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
      await waitFor(() => expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(false), { timeout: 3000 });
      fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '新开一条' } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
      expect(sparkii.promptSession.mock.calls[0][0]).toBe('session-1');
    }, 15_000);
    it('keeps each session’s flags and never re-adopts the session it rotated away from', async () => {
      const sparkii = mockWindow();
      const { store } = memoryStore();
      const enabled = { privateModelAllowed: true, personalContextAllowed: false };
      const prepared = await store.preparePrivacy(enabled);
      await store.commitPrivacy(enabled, prepared.revision);
      const ledger = sessionLedger(sparkii);
      ledger.set('privacy/session-flags/hist-5.json', JSON.stringify({ ...enabled, recordedAt: '2026-12-01T00:00:00.000Z' }));
      renderWithHost({ initial: 'hist-5', sparkii, store });
      await waitFor(() => expect(sparkii.openChatSession).toHaveBeenCalledWith('hist-5'));
      await waitForPrivacyIdle();
      fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
      await waitFor(() => expect(sparkii.isolateSession).toHaveBeenCalledWith('hist-5'));
      await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
      await waitForPrivacyIdle();
      // 新会话有自己的账本（两个都是关），历史会话的记录原样留着。
      expect(ledger.get('privacy/session-flags/session-1.json')).toContain('"privateModelAllowed":false');
      expect(ledger.get('privacy/session-flags/hist-5.json')).toContain('"privateModelAllowed":true');
      await waitFor(() => expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(false), { timeout: 3000 });
      fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '切换后再问' } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
      expect(sparkii.promptSession.mock.calls[0][0]).toBe('session-1');
    }, 15_000);
  });
  /** 导入那一格的四种形态：0 确认框、同商机不重建、进行中置灰、未知码落 F5。 */
  const openDemoDetail = async (sparkii: ReturnType<typeof mockWindow>, store: PersonalStore) => {
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, new TenderRadarMockTransport())} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    return sparkii;
  };
  it('reuses the imported project for the same tender and opens it instead of creating a second one', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    const confirmSpy = vi.spyOn(window, 'confirm');
    await openDemoDetail(sparkii, store);
    fireEvent.click(await screen.findByTestId('bid-import-start'));
    const imported = await screen.findByRole('button', { name: /已导入 · 打开标书项目/ });
    // 连点三次「已导入」：只切开已有会话，一次都不再新建项目/会话。
    fireEvent.click(imported); fireEvent.click(imported); fireEvent.click(imported);
    await waitFor(() => expect(sparkii.openAgentSession).toHaveBeenCalledTimes(3));
    expect(sparkii.openAgentSession).toHaveBeenCalledWith('bid-writing', 'bid-session');
    // 只调了一次命令（按钮/工具共用它），打开已有会话不再建任何东西。
    expect(sparkii.bidImportTender).toHaveBeenCalledTimes(1);
    expect(sparkii.openAgentWithContext).not.toHaveBeenCalled();
    // 全程 0 次确认框（导入不走原生确认框；真正的确认在标书写作里按「开始写作」）。
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    confirmSpy.mockRestore();
  }, 15_000);
  it('shows 已导入 on a freshly mounted surface when project.json already has the source (cross-navigation)', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    // 真机序列：导入成功 → 切到标书写作（surface 卸载、Map 清空）→ 切回雷达 → 重新打开同一商机。
    sparkii.bidImportLookup.mockResolvedValue({
      sessionId: 'bid-existing', projectName: '某园区直饮水设备采购', status: 'setup', importedAt: 1700000000000,
    });
    await openDemoDetail(sparkii, store);
    // 打开详情就查一次：按钮直接是「已导入 · 打开标书项目」，不是「导入到标书写作」。
    const imported = await screen.findByRole('button', { name: /已导入 · 打开标书项目/ });
    expect(screen.queryByRole('button', { name: /^导入到标书写作$/ })).toBeNull();
    expect(sparkii.bidImportLookup).toHaveBeenCalledWith('bid-writing', expect.any(String));
    // 次行告诉用户点下去会打开哪一份。
    expect(document.body.textContent).toContain('项目：某园区直饮水设备采购 · 待确认信息');
    // 点它：只调 openAgentSession（不新建、不预检）。
    fireEvent.click(imported);
    await waitFor(() => expect(sparkii.openAgentSession).toHaveBeenCalledWith('bid-writing', 'bid-existing'));
    expect(sparkii.bidImportTender).not.toHaveBeenCalled();
    expect(sparkii.openAgentWithContext).not.toHaveBeenCalled();
    expect(sparkii.connectorValidateTarget).not.toHaveBeenCalled();
  }, 15_000);
  it('never creates a second project when import is clicked before the lookup answers', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    let release!: (value: { sessionId: string; projectName?: string; status?: string } | null) => void;
    // 判重只有一条 IPC：详情页那次与点击那次都是同一个请求（真机上也这样）。
    const pending = new Promise<{ sessionId: string; projectName?: string; status?: string } | null>((resolve) => { release = resolve; });
    sparkii.bidImportLookup.mockImplementation(() => pending);
    await openDemoDetail(sparkii, store);
    // 判重还在飞：按钮还是「导入到标书写作」，用户先点了。
    fireEvent.click(await screen.findByTestId('bid-import-start'));
    release({ sessionId: 'bid-existing', projectName: '某园区直饮水设备采购', status: 'setup' });
    // 命中就只打开那一份：不建项目、不建会话、不发命令。
    await waitFor(() => expect(sparkii.openAgentSession).toHaveBeenCalledWith('bid-writing', 'bid-existing'));
    expect(sparkii.bidImportTender).not.toHaveBeenCalled();
    expect(sparkii.openAgentWithContext).not.toHaveBeenCalled();
    expect(sparkii.connectorValidateTarget).not.toHaveBeenCalled();
  }, 15_000);
  it('disables the slot while an import is in flight (single-flight)', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    let release!: (value: { ok: boolean; sessionId?: string }) => void;
    sparkii.bidImportTender.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as never);
    await openDemoDetail(sparkii, store);
    fireEvent.click(await screen.findByTestId('bid-import-start'));
    // 进行中：按钮那一格换成定高槽位（渠道 2），文案非空、没有可点的按钮。
    await waitFor(() => expect(screen.getByTestId('bid-import-slot').textContent).toContain('正在建项目…'));
    expect(screen.queryByTestId('bid-import-start')).toBeNull();
    // 进行中再点一下（点格子本身）：不会发出第二次建会话（单飞锁在 importer 里）。
    fireEvent.click(screen.getByTestId('bid-import-slot'));
    await act(async () => { release({ ok: true, sessionId: 'bid-session' }); });
    await screen.findByRole('button', { name: /已导入 · 打开标书项目/ });
    expect(sparkii.bidImportTender).toHaveBeenCalledTimes(1);
  }, 15_000);
  it('never blames the network for an unmapped code and stays retryable', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    sparkii.bidImportTender.mockResolvedValueOnce({
      ok: false, code: 'TARGET_QUARANTINED_V2', message: 'target is quarantined', retryable: true,
    });
    await openDemoDetail(sparkii, store);
    fireEvent.click(await screen.findByTestId('bid-import-start'));
    // 未知码兜底 = F5：行内决策卡 + [看原因]，保留原始码，绝不冒充传输失败。
    const card = await screen.findByTestId('bid-import-card');
    expect(card.textContent).toContain('平台没有接受这个商机的导入。');
    expect(card.textContent).toContain('导入被拒绝，项目没有建成；可以稍后重试。');
    const shown = document.body.textContent ?? '';
    expect(shown).not.toContain('网络连接中断');
    expect(shown).not.toContain('TRANSPORT_ERROR');
    expect(shown).not.toContain('quarantined');
    expect(screen.getByTestId('bid-import-reason')).toBeTruthy();
    // 失败态不出现「已导入」。
    expect(screen.queryByText(/已导入 · 打开标书项目/)).toBeNull();
  }, 15_000);
  it('keeps a code-less rejection retryable and out of the transport family', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    sparkii.bidImportTender.mockRejectedValueOnce(new Error('context file names must be unique'));
    await openDemoDetail(sparkii, store);
    fireEvent.click(await screen.findByTestId('bid-import-start'));
    // 没拿到结果的失败 = F2：常驻失败卡 + 详情弹窗；只有显式 [重试] 可再跑一次，不退回 idle。
    const card = await screen.findByTestId('bid-import-card');
    expect(card.textContent).toContain('导入没有完成，项目没有建成。');
    expect(document.body.textContent).not.toContain('网络连接中断');
    expect(document.body.textContent).not.toContain('context file names');
    expect(screen.getByTestId('bid-import-retry')).toBeTruthy();
    expect(screen.queryByTestId('bid-import-start')).toBeNull();
  }, 15_000);

  /**
   * PR-4 的列表行：已导入的行行尾一个「打开」，未导入的行没有任何导入控件；
   * 一次列表加载只发**一次**批量查询（不是每行一次）。
   */
  it('marks only imported rows and looks the whole table up once per load', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    sparkii.bidImportLookupBatch.mockImplementation(async (_agentId, ids) => Object.fromEntries(ids
      .filter((id) => id === 'demo-tender-002')
      .map((id) => [id, { sessionId: 'bid-existing', projectName: '某医院直饮水年度维保', status: 'drafting', importedAt: 1000 }])));
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, new TenderRadarMockTransport())} personalStore={store} />);
    // 已导入的那一行：行尾「已导入标书 · 打开」。
    const mark = await screen.findByTestId('row-imported-demo-tender-002');
    expect(mark.textContent).toContain('已导入标书 · 打开');
    // 一次加载只查一次，而且这一下盖住了整张表（不是每行一次）。
    await waitFor(() => expect(sparkii.bidImportLookupBatch).toHaveBeenCalledTimes(1));
    const [, ids] = sparkii.bidImportLookupBatch.mock.calls[0];
    expect(ids.length).toBeGreaterThan(1);
    expect(ids).toContain('demo-tender-002');
    // 未导入的行：没有任何导入控件（列表只读，不提供“从列表直接建项目”）。
    const other = screen.getByText('[演示] 某高校开水器更新（未评分）').closest('tr') as HTMLTableRowElement;
    expect(within(other).queryByText(/已导入标书/)).toBeNull();
    expect(within(other).queryByRole('button', { name: /导入/ })).toBeNull();
    // 列表只读：连「新建一份」也不能出现（那是详情页/模态里的动作）。
    expect(within(other).queryByText('新建一份')).toBeNull();
    expect(screen.queryByText('新建一份')).toBeNull();
    expect(screen.getAllByTestId(/^row-imported-/)).toHaveLength(1);
    // 点「打开」：只调 openAgentSession（不建项目、不建会话、不发导入命令），列表也不再重查。
    fireEvent.click(mark);
    await waitFor(() => expect(sparkii.openAgentSession).toHaveBeenCalledWith('bid-writing', 'bid-existing'));
    expect(sparkii.bidImportTender).not.toHaveBeenCalled();
    expect(sparkii.openAgentWithContext).not.toHaveBeenCalled();
    expect(sparkii.bidImportLookupBatch).toHaveBeenCalledTimes(1);
  }, 15_000);

  /**
   * 「已导入」格子的次级「新建一份」（PR-4 追问后的裁定，详情页一层）：
   * 写作中的项目 → 格子有次级入口 → 点它只开 F4 模态，不直接导入。
   */
  it('an imported drafting project offers 新建一份 in the cell, and it only opens the F4 modal', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    const drafting = { sessionId: 'bid-old', projectName: '某园区直饮水设备采购', status: 'drafting', importedAt: 1000 };
    sparkii.bidImportLookup.mockResolvedValue(drafting);
    sparkii.bidImportLookupBatch.mockResolvedValue({ 'demo-tender-001': drafting });
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, new TenderRadarMockTransport())} personalStore={store} />);
    await screen.findByTestId('row-imported-demo-tender-001');
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    // 详情页打开就是「已导入」（写作中），并多一个次级文字按钮。
    const secondary = await screen.findByTestId('bid-import-new-copy');
    expect(secondary.textContent).toBe('新建一份');
    expect((await screen.findByTestId('bid-import-slot')).textContent).toContain('项目：某园区直饮水设备采购 · 写作中');
    // 点它：只出模态，一次导入命令都不调。
    fireEvent.click(secondary);
    const modal = await screen.findByTestId('bid-import-conflict');
    expect(modal.textContent).toContain('这个商机已有标书项目「某园区直饮水设备采购」（写作中）。');
    expect(sparkii.bidImportTender).not.toHaveBeenCalled();
    expect(sparkii.openAgentSession).not.toHaveBeenCalled();
  }, 15_000);

  /**
   * F4 的「新建一份」（supersede）：模态三选一 → 显式 force 导入一次 → 判重指向**新**的那份，
   * 列表行标记随之指向新的 sessionId；旧的那份不删。全程不再弹第二个确认框。
   */
  it('F4 新建一份 imports once with force and both the slot and the list row follow the new project', async () => {
    const { store } = memoryStore();
    const sparkii = mockWindow();
    type Lookup = { sessionId: string; projectName: string; status: string; importedAt: number };
    let current: Lookup | null = null;
    sparkii.bidImportLookup.mockImplementation(async () => current);
    sparkii.bidImportLookupBatch.mockResolvedValue({});
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi({}, new TenderRadarMockTransport())} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    // 详情页打开时盘上还没有（probe = null → 按钮是「导入到标书写作」）。
    await screen.findByTestId('bid-import-start');
    // 另一个窗口在这之间建了一份并开始写作：点击时再查一次，命中非 setup → F4。
    current = { sessionId: 'bid-old', projectName: '某园区直饮水设备采购（旧）', status: 'drafting', importedAt: 1000 };
    fireEvent.click(screen.getByTestId('bid-import-start'));
    const modal = await screen.findByTestId('bid-import-conflict');
    expect(modal.textContent).toContain('这个商机已有标书项目「某园区直饮水设备采购（旧）」（写作中）。');
    // 三按钮都在（本片之后 `[新建一份]` 不再置灰）。
    expect(screen.getByTestId('bid-import-conflict-open')).toBeTruthy();
    expect((screen.getByTestId('bid-import-conflict-new') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('取消')).toBeTruthy();
    const confirmSpy = vi.spyOn(window, 'confirm');
    // [新建一份]：显式 force 导入一次（提交点写一个更大的 importedAt → 判重指向新的一份）。
    sparkii.bidImportTender.mockImplementation(async () => {
      current = { sessionId: 'bid-new', projectName: '某园区直饮水设备采购（新）', status: 'setup', importedAt: 2000 };
      return { ok: true, sessionId: 'bid-new', projectId: 'bid-2', workspacePath: 'C:/ws/bid-2', importedMaterials: 1, reused: false };
    });
    fireEvent.click(screen.getByTestId('bid-import-conflict-new'));
    await waitFor(() => expect(sparkii.bidImportTender).toHaveBeenCalledTimes(1));
    expect(sparkii.bidImportTender.mock.calls[0][0]).toMatchObject({ targetTenderId: 'demo-tender-001', force: true });
    // 不弹第二个确认框、不再出第二个模态。
    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('bid-import-conflict')).toBeNull());
    confirmSpy.mockRestore();
    // 详情页的「已导入」指向新的一份。
    await screen.findByRole('button', { name: /已导入 · 打开标书项目/ });
    expect(document.body.textContent).toContain('项目：某园区直饮水设备采购（新） · 待确认信息');
    // 列表行也指向新的那份（详情页与列表同一份状态）。
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    const mark = await screen.findByTestId('row-imported-demo-tender-001');
    expect(mark.getAttribute('title')).toContain('某园区直饮水设备采购（新）');
    fireEvent.click(mark);
    await waitFor(() => expect(sparkii.openAgentSession).toHaveBeenCalledWith('bid-writing', 'bid-new'));
    // 旧的那份没有被删除 / 没有被二次导入：整场只有一次导入命令。
    expect(sparkii.bidImportTender).toHaveBeenCalledTimes(1);
    expect(sparkii.openAgentWithContext).not.toHaveBeenCalled();
  }, 15_000);

  it('P1-6: radar detail 404/403 degrades neutrally from source.snapshot and opening the local project adds zero tender requests', async () => {
    for (const status of [404, 403] as const) {
      cleanup();
      const { store } = memoryStore();
      const sparkii = mockWindow();
      const found = {
        sessionId: 'bid-s1', projectName: '本地旧项目', status: 'setup', importedAt: 1700000000000,
        snapshot: {
          title: '快照标题', buyer: '快照采购人', deadline: '2026-12-31T09:00:00+08:00', contentVersion: 2, fetchedAt: 1700000000000,
        },
      };
      (sparkii.bidImportLookup as any).mockResolvedValue(found);
      (sparkii.bidImportLookupBatch as any).mockResolvedValue({ 'demo-tender-001': found });
      const base = new TenderRadarMockTransport();
      const calls: string[] = [];
      const transport: TenderRadarTransport = {
        async request(req) {
          calls.push(`${req.method} ${req.path}`);
          if (req.method === 'GET' && /^\/v1\/tenders\/[^/]+$/.test(req.path)) {
            return { status, headers: {}, data: { code: status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', message: 'gone' } } as any;
          }
          return base.request(req);
        },
        subscribe(req, options) { return base.subscribe(req, options); },
      };
      renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
      const row = await screen.findByText('[演示] 某园区直饮水设备采购');
      fireEvent.click(row);
      const fallback = await screen.findByTestId('imported-project-fallback');
      expect(fallback.textContent).toContain('来源：快照标题');
      expect(fallback.textContent).toContain('采购人 快照采购人');
      expect(fallback.textContent).toContain('打开标书项目（本机）');
      const beforeOpen = calls.filter((entry) => entry.includes('/v1/tenders')).length;
      fireEvent.click(screen.getByTestId('imported-fallback-open'));
      await waitFor(() => expect(sparkii.openAgentSession).toHaveBeenCalledWith('bid-writing', 'bid-s1'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.filter((entry) => entry.includes('/v1/tenders')).length).toBe(beforeOpen);
    }
  }, 15_000);
});

describe('Tender Radar unconfigured copy in platform-managed vs local state', () => {
  beforeEach(() => {
    installMemoryStorage();
  });
  const renderUnconfigured = async (
    platformStatus: { state?: string; managed?: boolean; source?: string } | null,
    config: Record<string, unknown>,
  ) => {
    const sparkii = mockWindow();
    sparkii.connectorGetConfig.mockResolvedValue({ ok: true as const, configured: false, mode: 'disabled' as const, ...config } as never);
    sparkii.platformStatus.mockResolvedValue(platformStatus);
    const { store } = memoryStore();
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii)} personalStore={store} />);
    return screen.findByTestId('radar-error-card');
  };
  it('platform-managed (logged out) never sends the user to the hidden 知识与数据 settings page', async () => {
    const card = await renderUnconfigured({ state: 'loggedOut', managed: true, source: 'platform' }, { managed: false, source: 'local' });
    expect(card.textContent).toContain('管理员');
    expect(card.textContent).not.toContain('知识与数据');
    await waitFor(() => expect(document.body.textContent ?? '').not.toContain('知识与数据'));
    expect(document.body.textContent).toContain('管理员在平台侧');
  }, 15_000);
  it('local (non-managed) unconfigured state keeps the original 设置 → 知识与数据 entry', async () => {
    const card = await renderUnconfigured({ state: 'loggedOut', managed: false, source: 'local' }, { managed: false, source: 'local' });
    expect(card.textContent).toContain('设置 → 知识与数据');
  }, 15_000);
});
