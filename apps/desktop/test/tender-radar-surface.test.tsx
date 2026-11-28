import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TenderRadarMockTransport, type TenderRadarTransport } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';
import { DEFAULT_FILTERS, type Opportunity, type PrivateOpportunity } from '../agents/tender-radar/surface/model.js';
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
  const localAction = createTenderRadarLocalActions({ agentData, agentDataSessions: sessions, subject: { userId: 'local-user' } } as never);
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
  const sparkii = { createSession, promptSession, abortChat, isolateSession: vi.fn(async () => ({ ok: true as const })), connectorValidateTarget, connectorGetConfig, connectorSaveConfig, openAgentWithContext, openChatSession: vi.fn(async () => ({ entries: [] })), on: vi.fn(() => () => undefined), completeText: vi.fn() };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return sparkii;
}
async function waitForPrivacyIdle() {
  await waitFor(() => {
    expect((screen.getByRole('button', { name: '我的商机' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: '我的补充' }) as HTMLButtonElement).disabled).toBe(false);
  });
}
const props: AgentSurfaceProps = { agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }, sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions };
afterEach(cleanup);
describe('Tender Radar surface', () => {
  beforeEach(() => { mockWindow(); });
  it('filters scopes and only shows private manual opportunities in 我的', () => {
    const items: Opportunity[] = [{ id: 'T1', title: '团队商机', kind: 'manual', buyer: '', region: '广州', category: '直饮水', publishedAt: '', updatedAt: '', version: 1, sources: [], summary: '', hasDetail: false, privacy: 'team' }, privateItem];
    render(<RadarList items={items} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} />);
    expect(screen.getByText('团队商机')).toBeTruthy();
    expect(screen.getByText('我的私有商机')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /我的/ })[0]).toBeTruthy();
  });
  it('shares manual business fields while keeping contacts only in the local sidecar', async () => {
    const transport = new TenderRadarMockTransport();
    const { store, sealed } = memoryStore();
    mockWindow();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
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
    await screen.findByText('已共享给团队：demo-tender-002');
  });
  it('falls back to polling after an SSE subscription failure', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const radar = new RadarApi({}, transport);
    render(<TenderRadarSurface {...props} radarApi={radar} personalStore={store} />);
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
  });

  it('keeps the server-confirmed cancelled state when a stale SSE event arrives', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const radar = new RadarApi({}, transport);
    render(<TenderRadarSurface {...props} radarApi={radar} personalStore={store} />);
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
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    await screen.findByText('团队详评已取消');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByText('团队详评已取消')).toBeTruthy();
    expect(screen.queryByText('正在生成团队详评')).toBeNull();
    expect(status).not.toHaveBeenCalled();
  });

  it('rejects contact details before personal notes reach local plaintext', async () => {
    const { store, files } = memoryStore();
    await store.addManual(privateItem);
    const before = files.get('personal/store.json');
    await expect(store.setNotes('M1', [{ id: 'N1', tenderId: 'M1', text: '联系 王主任 13800138000', createdAt: '', basedOn: 0 }]))
      .rejects.toThrow('个人补充不能包含联系人或电话');
    expect(files.get('personal/store.json')).toBe(before);
    expect(store.snapshot().overlays.M1).toBeUndefined();
  });
  it('makes zero server requests in private detail and omits forbidden tabs/actions', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual(privateItem);
    const radar = new RadarApi({}, transport);
    const view = render(<TenderRadarSurface {...props} radarApi={radar} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await screen.findByTestId('mock-badge');
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/sources/health')).toBe(true));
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
  });
  it('persists private follow-up changes locally with zero server requests', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual(privateItem);
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/sources/health')).toBe(true));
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
  });
  it('exports private opportunities locally without radar service requests', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual(privateItem);
    await store.setNotes(privateItem.id, [{ id: 'note-export', tenderId: privateItem.id, text: '私人批注不能导出', createdAt: '', basedOn: 0 }]);
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/sources/health')).toBe(true));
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
    try {
      fireEvent.click(screen.getByRole('button', { name: '本地导出' }));
      await screen.findByText('已导出到本机');
      expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
      const exported = await createObjectURL.mock.calls[0][0].text();
      expect(exported).toContain('我的私有商机');
      expect(exported).not.toContain('私人批注不能导出');
      expect(click).toHaveBeenCalledOnce();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-export');
      expect(transport.requests).toHaveLength(initialRequests);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      click.mockRestore();
    }
  });
  it('starts a new isolated session after either privacy switch is disabled', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    const view = render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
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
  });
  it('keeps model access blocked when a persisted privacy revocation cannot be committed', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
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
    fireEvent.change(screen.getByLabelText('对话内容'), { target: { value: '继续发送' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(sparkii.promptSession).not.toHaveBeenCalled();
  });
  it('recovers a persisted revocation tombstone and allows a fresh session', async () => {
    const fixture = new TenderRadarMockTransport();
    const transport: TenderRadarTransport = { request: fixture.request.bind(fixture), subscribe: fixture.subscribe.bind(fixture) };
    const { store } = memoryStore();
    const enabled = { privateModelAllowed: true, personalContextAllowed: false };
    const prepared = await store.preparePrivacy(enabled);
    await store.commitPrivacy(enabled, prepared.revision);
    await store.preparePrivacy({ privateModelAllowed: false, personalContextAllowed: false });
    const sparkii = mockWindow();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
    await screen.findByText('[演示] 某园区直饮水设备采购');
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(sparkii.isolateSession).toHaveBeenCalledWith('session-1'));
    await waitFor(() => expect((screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('对话内容'), { target: { value: '使用新对话' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
    expect(sparkii.promptSession.mock.calls[0][0]).toBe('session-2');
  });
  it('persists a revocation tombstone before isolation and never commits it after isolation fails', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    const preparePrivacy = vi.spyOn(store, 'preparePrivacy');
    const commitPrivacy = vi.spyOn(store, 'commitPrivacy');
    sparkii.isolateSession.mockRejectedValueOnce(new Error('isolation unavailable'));
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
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
    fireEvent.change(screen.getByLabelText('对话内容'), { target: { value: '继续发送' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(sparkii.promptSession).not.toHaveBeenCalled();
  });
  it('does not apply a pre-switch privacy snapshot after an overlapping load', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    let finishLoad!: (value: Awaited<ReturnType<PersonalStore['load']>>) => void;
    vi.spyOn(store, 'load').mockImplementationOnce(() => new Promise((resolve) => { finishLoad = resolve; }));
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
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
  });
  it('blocks overlapping privacy changes and prompts until isolation finishes', async () => {
    const fixture = new TenderRadarMockTransport();
    const transport: TenderRadarTransport = { request: fixture.request.bind(fixture), subscribe: fixture.subscribe.bind(fixture) };
    const { store } = memoryStore();
    await store.addManual(privateItem);
    const sparkii = mockWindow();
    let finishIsolation!: (value: { ok: true }) => void;
    sparkii.isolateSession.mockImplementationOnce(() => new Promise((resolve) => { finishIsolation = resolve; }));
    render(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
    await screen.findByText('我的私有商机');
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的商机' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '我的补充' }).getAttribute('aria-pressed')).toBe('true'));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByText('[演示] 某园区直饮水设备采购'));
    await screen.findByRole('heading', { name: '[演示] 某园区直饮水设备采购' });
    fireEvent.change(screen.getByLabelText('对话内容'), { target: { value: '分析团队商机' } });
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(sparkii.isolateSession).toHaveBeenCalledTimes(1));
    expect((screen.getByRole('button', { name: '我的补充' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(sparkii.promptSession).not.toHaveBeenCalled();
    expect(sparkii.isolateSession).toHaveBeenCalledTimes(1);
    finishIsolation({ ok: true });
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(2));
    await waitForPrivacyIdle();
    expect(store.snapshot().privacy).toEqual({ privateModelAllowed: false, personalContextAllowed: true });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
    expect(sparkii.promptSession.mock.calls[0][0]).toBe('session-2');
  });
  it('sends the next prompt in a fresh session without closed private context', async () => {
    const fixture = new TenderRadarMockTransport();
    const transport: TenderRadarTransport = { request: fixture.request.bind(fixture), subscribe: fixture.subscribe.bind(fixture) };
    const { store } = memoryStore();
    const sparkii = mockWindow();
    await store.addManual({ ...privateItem, description: '私有描述标记' });
    await store.setNotes('M1', [{ id: 'private-note', tenderId: 'M1', text: '私有补充标记', createdAt: '', basedOn: 0 }]);
    render(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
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
    fireEvent.change(screen.getByLabelText('对话内容'), { target: { value: '分析私有商机' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(1));
    expect(sparkii.promptSession.mock.calls[0][0]).toBe('session-1');
    expect(sparkii.promptSession.mock.calls[0][1]).toContain('私有补充标记');
    fireEvent.click(screen.getByRole('button', { name: '我的商机' }));
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(2));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByRole('button', { name: '我的补充' }));
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(3));
    await waitForPrivacyIdle();
    fireEvent.click(screen.getByText('[演示] 某园区直饮水设备采购'));
    await screen.findByRole('heading', { name: '[演示] 某园区直饮水设备采购' });
    fireEvent.change(screen.getByLabelText('对话内容'), { target: { value: '分析团队商机' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sparkii.promptSession).toHaveBeenCalledTimes(2));
    expect(sparkii.promptSession.mock.calls[1][0]).toBe('session-3');
    expect(sparkii.promptSession.mock.calls[1][1]).not.toContain('我的私有商机');
    expect(sparkii.promptSession.mock.calls[1][1]).not.toContain('私有补充标记');
    expect(sparkii.promptSession.mock.calls[1][1]).not.toContain('私有描述标记');
  });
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
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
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
  });
  it('marks personal notes based on an older team analysis without merging them', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.setNotes('demo-tender-001', [{ id: 'old-note', tenderId: 'demo-tender-001', text: '旧版判断', createdAt: '', basedOn: 0 }]);
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    expect(await screen.findByText('部分批注基于旧版详评，未自动合并。')).toBeTruthy();
    expect(screen.getByText('旧版判断')).toBeTruthy();
  });
  it('loads team attachments and enables export only after a confirmed analysis has an id', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(await screen.findByText('演示需求.pdf')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /团队详评/ }));
    fireEvent.click(screen.getByRole('button', { name: '重新生成详评' }));
    fireEvent.click(screen.getByRole('button', { name: '确认并生成' }));
    await screen.findByRole('heading', { name: '演示第 1 节' });
    const exportButton = screen.getByRole('button', { name: '导出简报' }) as HTMLButtonElement;
    await waitFor(() => expect(exportButton.disabled).toBe(false));
    fireEvent.click(exportButton);
    await screen.findByRole('dialog', { name: '导出简报' });
    expect(transport.requests.some((request) => request.method === 'POST' && request.path === '/v1/analyses/demo-analysis-001/export')).toBe(true);
  });
  it('rejects a detailed report that is not bound to the selected tender version', async () => {
    const transport = new (class extends TenderRadarMockTransport {
      override async request<T>(request: Parameters<TenderRadarTransport['request']>[0]) {
        const result = await super.request<T>(request);
        if (request.path !== '/v1/analyses/demo-analysis-001') return result;
        return { ...result, data: { ...(result.data as unknown as Record<string, unknown>), version: 999 } as T };
      }
    })();
    const { store } = memoryStore();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    expect(await screen.findByText('团队详评与当前商机版本不一致，请刷新后重试')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '值得' })).toBeNull();
    expect(screen.queryByRole('button', { name: '不值得' })).toBeNull();
    expect(transport.requests.some((request) => request.path.endsWith('/export'))).toBe(false);
  });
  it('shares only redacted business fields and removes the local private original', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    await store.addManual({ ...privateItem, description: '直饮水需求' }, { name: '王主任', phone: '13800138000' });
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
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
  });
  it('keeps contacts out of local plaintext and out of model recognition', async () => {
    const transport = new TenderRadarMockTransport();
    const { store, sealed, files, deleteSealed } = memoryStore();
    const sparkii = mockWindow();
    sparkii.completeText.mockResolvedValue({ ok: true, text: JSON.stringify({ title: '识别商机', description: '正文', contact: '王主任', phone: '13800138000' }) });
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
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
    await waitFor(() => expect(store.snapshot().manual[0].contact).toBeUndefined());
    expect(deleteSealed).toHaveBeenCalledTimes(2);
    expect(await store.readContact(saved.id)).toEqual({});
  });
  it('validates the immutable team target before opening bid writing', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(screen.getByRole('button', { name: '创建投标项目' }));
    await waitFor(() => expect(sparkii.connectorValidateTarget).toHaveBeenCalledWith('tender-radar', 'demo-tender-001', 'button'));
    await waitFor(() => expect(sparkii.openAgentWithContext).toHaveBeenCalledWith('bid-writing', expect.objectContaining({
      promptContext: expect.objectContaining({ tenderId: 'demo-tender-001', title: '[演示] 某园区直饮水设备采购' }),
      externalTarget: { service: 'tender-radar', targetTenderId: 'demo-tender-001', action: 'button' },
    }), []));
  });
  it('does not create a bid session when target validation fails', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    sparkii.connectorValidateTarget.mockResolvedValueOnce({ ok: false, error: { message: '目标不是团队商机' } });
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('[演示] 某园区直饮水设备采购'));
    fireEvent.click(screen.getByRole('button', { name: '创建投标项目' }));
    await screen.findByText('目标不是团队商机');
    expect(sparkii.openAgentWithContext).not.toHaveBeenCalled();
  });
  it('persists private attachment bytes locally and uploads them only after sharing', async () => {
    const transport = new TenderRadarMockTransport();
    const { store, files } = memoryStore();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    fireEvent.click(screen.getByRole('button', { name: '手动添加商机' }));
    fireEvent.change(screen.getByLabelText('商机名称'), { target: { value: '带附件商机' } });
    const attachment = new File([new Uint8Array([1, 2, 3])], '13800138000-王主任-需求.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('本地附件'), { target: { files: [attachment] } });
    fireEvent.click(screen.getByRole('button', { name: '保存并本地评分' }));
    await screen.findByRole('heading', { name: '带附件商机' });
    const saved = store.snapshot().manual[0];
    expect(saved.attachments[0].name).not.toContain('13800138000');
    expect(saved.attachments[0].name).not.toContain('王主任');
    expect(saved.attachments[0].storagePath).toContain('personal/attachments/');
    expect([...files.values()].join('')).toContain(btoa('\u0001\u0002\u0003'));
    expect(transport.requests.some((request) => request.path === '/v1/uploads')).toBe(false);
    fireEvent.click(screen.getByRole('tab', { name: '本地附件' }));
    expect(await screen.findByRole('button', { name: /下载/ })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '共享给团队' })[0]);
    fireEvent.click(screen.getByRole('button', { name: '确认共享' }));
    await waitFor(() => expect(transport.requests.some((request) => request.path === '/v1/uploads')).toBe(true));
    const upload = transport.requests.find((request) => request.path === '/v1/uploads');
    expect(new Uint8Array(upload?.bytes ?? [])).toEqual(new Uint8Array([1, 2, 3]));
    expect(upload?.headers?.['Content-Type']).toBe('text/plain');
    const opportunity = transport.requests.find((request) => request.path === '/v1/opportunities');
    expect(JSON.parse(JSON.stringify(opportunity?.json)).uploadIds).toEqual(['demo-upload-001']);
  });
  it('virtualizes lists over 200 rows and reveals later rows on scroll', () => {
    const items: Opportunity[] = Array.from({ length: 250 }, (_, index) => ({ id: `T-${index}`, title: `商机 ${index}`, kind: 'manual', buyer: '', region: '广州', category: '直饮水', publishedAt: '', updatedAt: '', version: 1, sources: [], summary: '', hasDetail: false, privacy: 'team' }));
    const { container } = render(<RadarList items={items} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} />);
    expect(container.querySelectorAll('.tender-table tbody tr').length).toBeLessThan(30);
    expect(screen.queryByText('商机 249')).toBeNull();
    fireEvent.scroll(container.querySelector('.table-scroll')!, { target: { scrollTop: 17_000 } });
    expect(screen.getByText('商机 249')).toBeTruthy();
    expect(container.querySelectorAll('.tender-table tbody tr').length).toBeLessThan(30);
  });

  it('shows per-tender cost and lets only server admins update automatic analysis', async () => {
    const transport = new TenderRadarMockTransport({ admin: true });
    const { store } = memoryStore();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(await screen.findByRole('button', { name: '预算' }));
    const toggle = await screen.findByRole('switch', { name: '自动详评' }) as HTMLInputElement;
    expect(toggle.disabled).toBe(false);
    expect(screen.getByText('每条标成本')).toBeTruthy();
    expect(screen.getByText('12,000 tokens')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '每条标成本' }).closest('section')?.textContent).toContain('¥ 12');
    expect(screen.getByText(/2026-12-01 重置/)).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(transport.requests.some((request) => request.method === 'PUT' && request.path === '/v1/config/tenant')).toBe(true));
    const update = transport.requests.find((request) => request.method === 'PUT' && request.path === '/v1/config/tenant');
    expect(update?.json).toMatchObject({ automaticAnalysis: { enabled: true, dailyLimit: 10 } });
    expect(update?.idempotencyKey).toBeTruthy();
    await waitFor(() => expect(toggle.checked).toBe(true));
  });

  it('keeps automatic analysis read-only for sales and sends no tenant write', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi({}, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(await screen.findByRole('button', { name: '预算' }));
    const toggle = await screen.findByRole('switch', { name: '自动详评' }) as HTMLInputElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(transport.requests.some((request) => request.method === 'PUT')).toBe(false);
  });

  it('saves live connector settings without retaining the token in the form', async () => {
    const transport = new TenderRadarMockTransport();
    const { store } = memoryStore();
    const sparkii = mockWindow();
    render(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
    await screen.findByTestId('mock-badge');
    await waitFor(() => expect(sparkii.createSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(await screen.findByLabelText('模式'), { target: { value: 'live' } });
    fireEvent.change(screen.getByLabelText('服务地址'), { target: { value: 'https://radar.example.test' } });
    fireEvent.change(screen.getByLabelText('租户兑换凭据'), { target: { value: 'secret-token' } });
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));
    await waitFor(() => expect(sparkii.connectorSaveConfig).toHaveBeenCalledWith('tender-radar', {
      mode: 'live', baseUrl: 'https://radar.example.test', timeoutMs: 30000, token: 'secret-token',
    }, 'session-1'));
    expect((screen.getByLabelText('租户兑换凭据') as HTMLInputElement).value).toBe('');
  });
  it('declares the three prototype container breakpoints and no viewport width dependency', () => {
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'agents/tender-radar/surface/radar.css'), 'utf8');
    expect(css).toContain('container-type:inline-size');
    expect(css).toContain('@container (max-width:1439px)');
    expect(css).toContain('@container (max-width:1180px)');
    expect(css).toContain('@container (max-width:900px)');
    expect(css).not.toContain('window.innerWidth');
    expect(css).toContain('.mini-list{display:none}');
    expect(css).toContain('.chat-panel{display:none');
  });
});
