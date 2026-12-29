import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Analysis, AnalysisProgress, AnnotationList, TenderDetail, TenderTimelineItem } from '@sparkii/connectors';
import { TenderRadarError, type TenderRadarTransport, type TenderRadarTransportRequest, type TenderRadarTransportResponse } from '../../../packages/connectors/src/tender-radar/index.js';
import TenderRadarSurface from '../agents/tender-radar/surface/index.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';
import { ConnectorTransport, RadarApi } from '../agents/tender-radar/surface/api-client.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { RadarList, RADAR_ALERT_SLOT_HEIGHT, RADAR_REMOVED_SLOT_HEIGHT, removedBarTitle, type RemovedRow } from '../agents/tender-radar/surface/components/radar-list.js';
import { ARCHIVE_SLOT_HEIGHT, DETAIL_ALERT_SLOT_HEIGHT, RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import {
  DEFAULT_FILTERS, UNCLAIMED_ARCHIVED_RESULT_HINT, archiveListMeta, filterOpportunities, formatArchiveDate, writeConfirmCopy, type Opportunity,
} from '../agents/tender-radar/surface/model.js';
import { radarCapabilityGates } from '../agents/tender-radar/surface/capability-gates.js';
import { installMemoryStorage } from './fixtures/memory-storage.js';
import { createTenderRadarLocalActions } from '../electron/main/tender-radar-local-actions.js';
import { TenderRadarViewSnapshots } from '../electron/main/tender-radar-view-snapshot.js';
import { RadarLifecycleService } from '../electron/main/radar-lifecycle-service.js';
import type { AgentSurfaceProps } from '../src/surface/contract.js';

const noopActions: AgentSurfaceProps['actions'] = { newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() };

function teamTender(overrides: Partial<TenderDetail> = {}): TenderDetail {
  return {
    id: 'T-ACTIVE', title: '活跃团队商机', kind: 'announcement', buyer: '采购单位', region: '深圳', category: '直饮水',
    deadline: '2099-01-01', publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-01T00:00:00+08:00',
    version: 2, contentVersion: 2, attachmentsVersion: 1, revision: 100, sources: [], summary: '',
    facts: {}, hasDetail: false, privacy: 'team', attachments: [], versions: [],
    ...overrides,
  } as TenderDetail;
}
function archivedTender(overrides: Partial<TenderDetail> = {}): TenderDetail {
  return teamTender({
    id: 'T-ARCH', title: '归档商机', archiveState: 'archived', archiveReason: 'manual',
    archivedAt: '2026-12-25T00:43:22+08:00', revision: 511,
    attachments: [{ id: 'A1', name: '需求.pdf', contentType: 'application/pdf', size: 128, parseStatus: 'parsed' }],
    ...overrides,
  });
}
function privateItem(): Opportunity {
  return { kind: 'private', id: 'M-1', title: '本机手动商机', region: '深圳', category: '直饮水', status: 'new', createdAt: '', updatedAt: '', attachments: [], timeline: [] };
}

function memoryStore(extraRuntime: Record<string, unknown> = {}) {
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
  const localAction = createTenderRadarLocalActions({ agentData, agentDataSessions: sessions, subject: { userId: 'local-user' }, ...extraRuntime } as never, new TenderRadarViewSnapshots());
  const localActionMock = vi.fn(async (_service: string, action: string, args?: Record<string, unknown>) => localAction('desktop:local-user', action, args ?? {}));
  const store = new PersonalStore({
    agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path)! } : { ok: false, status: 404, error: 'missing' },
    agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
    agentDataSeal: async (_agent, value) => { sealed.push(value); const ref = `ref-${sealed.length}`; sealedValues.set(ref, value); return { ok: true, ref }; },
    agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref)! } : { ok: false, error: 'missing' },
    agentDataDeleteSealed: deleteSealed,
    connectorLocalAction: (service, action, args) => localActionMock(service, action, args),
  });
  return { files, sealed, deleteSealed, store, localActionMock };
}

function mockWindow(localActionMock?: ReturnType<typeof vi.fn>) {
  const createSession = vi.fn(async () => ({ ok: true, sessionId: `session-${createSession.mock.calls.length}` }));
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  const connectorLocalAction = localActionMock ?? vi.fn(async () => ({ ok: true as const, data: { revision: 1 } }));
  const sparkii = {
    createSession, promptSession: vi.fn(async () => ({ ok: true })), abortChat: vi.fn(async () => ({ ok: true })),
    isolateSession: vi.fn(async () => ({ ok: true as const })), connectorValidateTarget: vi.fn(async () => ({ ok: true })),
    connectorGetConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    connectorSaveConfig: vi.fn(async () => ({ ok: true as const, configured: true, mode: 'live' as const })),
    openAgentSession: vi.fn(async () => ({ ok: true as const })), openAgentWithContext: vi.fn(async () => ({ ok: true as const })),
    bidImportTender: vi.fn(async () => ({ ok: true, sessionId: 'bid-session', projectId: 'bid-1', reused: false })),
    bidImportLookup: vi.fn(async () => null), bidImportLookupBatch: vi.fn(async () => ({})),
    connectorLocalAction,
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }),
    emit(channel: string, payload: unknown) { for (const listener of listeners[channel] ?? []) listener(payload); },
    completeText: vi.fn(),
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })), setChatThinkingLevel: vi.fn(async () => ({ ok: true })), setChatTitle: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true, steering: [], followUp: [] })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: 'C:/ws/radar' })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    agentDataRead: vi.fn(async () => ({ ok: false as const, error: 'missing' })),
    agentDataWrite: vi.fn(async () => ({ ok: true as const })),
    openAttachmentFile: vi.fn(async () => ({ ok: true as const, path: 'C:/tmp/x' })),
    listPendingApprovals: vi.fn(async () => []), decideApproval: vi.fn(async () => ({ ok: true as const, status: 'approved' as const })),
  };
  (window as unknown as { sparkii: unknown }).sparkii = sparkii;
  return sparkii;
}
function renderSurface(ui: Parameters<typeof render>[0]) {
  const api = (window as unknown as { sparkii: never }).sparkii;
  return render(<ApprovalInboxProvider api={api}>{ui}</ApprovalInboxProvider>);
}

const props: AgentSurfaceProps = { agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }, sessionId: null, mode: 'live', session: { entries: [], streaming: false, meta: {} }, actions: noopActions };

function detailActions(overrides: Partial<DetailActions> = {}): DetailActions {
  const noop = vi.fn();
  return {
    generate: noop, cancel: noop, export: noop, share: noop, claim: noop, status: noop, feedback: noop,
    saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'T-ARCH', pages: [] })), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: '需求.pdf', bytes: new Uint8Array([1]) })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
    ...overrides,
  };
}

function jsonResponse(data: unknown, status = 200): TenderRadarTransportResponse<unknown> {
  return { status, headers: {}, data };
}

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function wireRadarActions(
  localActionMock: ReturnType<typeof vi.fn>,
  capabilityData: unknown,
  overrides: Record<string, ((args: Record<string, unknown>) => unknown) | unknown> = {},
) {
  const delegate = localActionMock.getMockImplementation();
  localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
    if (action === 'radar.capabilities.get') return { ok: true, data: capabilityData ?? null };
    if (Object.prototype.hasOwnProperty.call(overrides, action)) {
      const handler = overrides[action];
      const data = typeof handler === 'function' ? (handler as (a: Record<string, unknown>) => unknown)(args ?? {}) : handler;
      return { ok: true, data };
    }
    if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
    return delegate ? delegate(service, action, args) : { ok: true, data: { revision: 1 } };
  });
  return localActionMock;
}
const READY_CAPABILITY = { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true };

async function mountSurface(
  transport: TenderRadarTransport,
  opts: {
    capability?: unknown;
    overrides?: Record<string, ((args: Record<string, unknown>) => unknown) | unknown>;
    setup?: (store: PersonalStore) => Promise<void>;
  } = {},
) {
  const { store, localActionMock } = memoryStore();
  if (opts.setup) await opts.setup(store);
  wireRadarActions(localActionMock, opts.capability === undefined ? READY_CAPABILITY : opts.capability, opts.overrides);
  const sparkii = mockWindow(localActionMock);
  renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, transport)} personalStore={store} />);
  return { store, localActionMock, sparkii };
}

describe('P1-2 ①/②/⑧ list lifecycle, archive rows, no annotation count, shared feedback', () => {
  it('filters active/archived/all, renders archived badge + reason, and never shows annotation chips', () => {
    const active = teamTender({ id: 'A1', title: '活跃商机' });
    const archived = archivedTender({ id: 'R1', title: '归档商机' });
    const withFakeCount = { ...active, annotationCount: 9 } as unknown as Opportunity;
    const setFilters = vi.fn();
    const allItems = [withFakeCount as Opportunity, archived, privateItem()];
    const { container, rerender } = render(<RadarList
      items={filterOpportunities(allItems, DEFAULT_FILTERS)} filters={DEFAULT_FILTERS} setFilters={setFilters}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
    />);
    expect(screen.getByText('活跃商机')).toBeTruthy();
    expect(screen.getByText('本机手动商机')).toBeTruthy();
    expect(screen.queryByText('归档商机')).toBeNull();
    // #38: list never renders an annotation count/chip, even if a stale raw field arrives.
    expect(container.textContent).not.toMatch(/批注/);
    expect(container.querySelector('[data-testid*="annotation"]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    expect(setFilters).toHaveBeenCalledWith(expect.objectContaining({ archiveState: 'archived' }));
    rerender(<RadarList
      items={filterOpportunities(allItems, { ...DEFAULT_FILTERS, archiveState: 'archived' })} filters={{ ...DEFAULT_FILTERS, archiveState: 'archived' }} setFilters={setFilters}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
    />);
    expect(screen.getByText('归档商机')).toBeTruthy();
    expect(screen.getByTestId('archived-badge-R1').textContent).toBe('已归档');
    expect(screen.getByTestId('archived-meta-R1').textContent).toContain(`归档于 ${formatArchiveDate('2026-12-25T00:43:22+08:00')} · 管理员归档`);
    expect(screen.queryByText('活跃商机')).toBeNull();
    expect(screen.queryByRole('button', { name: /认领|生成/ })).toBeNull();

    rerender(<RadarList
      items={[]} filters={{ ...DEFAULT_FILTERS, archiveState: 'archived' }} setFilters={setFilters}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
    />);
    expect(screen.getByTestId('archived-empty').textContent).toContain('还没有归档公告');
    expect(screen.getByTestId('archived-empty').textContent).toContain('公告截止 7 天后会自动归到这里');
  });

  it('shows a removed count bar/view, never silently drops rows, and acknowledges manually', () => {
    const active = teamTender({ id: 'A1', title: '活跃商机' });
    const removed: RemovedRow[] = [{ id: 'gone-12345678', reason: 'deleted', lastTitle: '已删商机', removedAt: 1700000000000, acknowledged: false }];
    const onAck = vi.fn();
    const onOpen = vi.fn();
    const { container } = render(<RadarList
      items={[active, teamTender({ id: 'A2', title: '被移除商机' })]} filters={DEFAULT_FILTERS} setFilters={vi.fn()}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={onOpen} onManual={vi.fn()}
      removed={removed} onAcknowledgeRemoved={onAck}
      removedRowIds={{ A2: 'deleted' }}
    />);
    expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条公告已删除或不可见');
    // Removed row stays visible in place, disabled, with reason copy.
    expect(screen.getByText('被移除商机')).toBeTruthy();
    expect(screen.getByTestId('row-removed-A2').textContent).toBe('已删除 · 不可再操作');
    fireEvent.click(screen.getByTestId('tender-row-A2'));
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('removed-view-open'));
    const view = screen.getByTestId('removed-view');
    expect(view.textContent).toContain('已删商机');
    expect(view.textContent).toContain('已删除');
    expect(view.textContent).toContain('已导入的标书项目不受影响');
    expect(within(view).queryByRole('button', { name: /打开/ })).toBeNull();
    fireEvent.click(screen.getByTestId('removed-ack'));
    expect(onAck).toHaveBeenCalledOnce();
    expect(container.querySelector('.ui-fb.bw-decision-card')).toBeTruthy();
  });

  it('B3 removed row status column follows reason (never shows 已删除 for band_reject/archived/unarchived/excluded/unknown)', () => {
    const reasons = ['deleted', 'excluded', 'unknown', 'band_reject', 'archived', 'unarchived'] as const;
    const items = reasons.map((reason) => teamTender({ id: `T-${reason}`, title: `状态 ${reason}` }));
    const removedRowIds = Object.fromEntries(reasons.map((reason) => [`T-${reason}`, reason]));
    render(<RadarList
      items={items} filters={{ ...DEFAULT_FILTERS, archiveState: 'all' }} setFilters={vi.fn()}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
      removedRowIds={removedRowIds}
    />);
    const expected: Record<string, string> = {
      deleted: '已删除', excluded: '不可见', unknown: '不可见',
      band_reject: '已移出列表', archived: '已归档', unarchived: '活跃',
    };
    for (const reason of reasons) {
      const status = screen.getByTestId(`row-removed-status-T-${reason}`);
      expect(status.textContent).toBe(expected[reason]);
      const rowText = screen.getByTestId(`tender-row-T-${reason}`).textContent ?? '';
      if (reason === 'deleted') expect(rowText).toContain('已删除');
      else expect(rowText).not.toContain('已删除');
    }
  });

  it('renders errors through shared/feedback persistently and closes only on manual 关闭', async () => {
    const onDismiss = vi.fn();
    render(<RadarList
      items={[]} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error="平台服务出错" offline
      onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} onDismissError={onDismiss}
    />);
    const card = screen.getByTestId('radar-error-card');
    expect(card.className).toContain('ui-fb');
    expect(card.className).toContain('bw-decision-card');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByTestId('radar-error-card').textContent).toContain('平台服务出错');
    expect(screen.getByTestId('radar-offline-slot').textContent).toContain('当前离线');
    fireEvent.click(within(card).getByRole('button', { name: '关闭' }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

describe('P1-2 ②/③/⑧ detail archive matrix, annotations count, timeline deleted', () => {
  it('archived detail disables claim/generate locally, keeps attachments/timeline/L3, and shows fixed unclaimed hint', async () => {
    const item = archivedTender({
      id: 'T-ARCH', analysisSummary: { analysisId: 'AN1', type: 'team', version: 1, status: 'succeeded', createdAt: '2026-12-24T00:00:00+08:00' },
    });
    const actions = detailActions();
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    expect(screen.getByTestId('detail-archived-badge').textContent).toBe('已归档');
    const banner = screen.getByTestId('archive-banner');
    expect(banner.textContent).toContain('已归档 ·');
    expect(banner.textContent).toContain('管理员归档');
    expect(banner.textContent).toContain('仍可查看详情、原文、附件与时间线');

    const claim = screen.getByTestId('claim-toggle') as HTMLButtonElement;
    expect(claim.disabled).toBe(true);
    expect(claim.getAttribute('aria-disabled')).toBe('true');
    expect(claim.textContent).toBe('已归档 · 不能认领');
    fireEvent.click(claim);
    expect(actions.claim).not.toHaveBeenCalled();

    const generate = screen.getByTestId('generate-detail') as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    expect(generate.textContent).toBe('已归档 · 不能生成新详评');
    expect(generate.title).toBe('已归档商机不能生成新详评');
    fireEvent.click(generate);
    expect(actions.generate).not.toHaveBeenCalled();
    // In-place generate button also disabled.
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    const inPlace = screen.getByTestId('team-generate') as HTMLButtonElement;
    expect(inPlace.disabled).toBe(true);
    expect(inPlace.textContent).toBe('已归档 · 不能生成新详评');

    // Unclaimed archived row shows the fixed pre-confirm hint.
    expect(screen.getByTestId('detail-archived-result-hint').textContent).toBe(UNCLAIMED_ARCHIVED_RESULT_HINT);
    const select = screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement;
    const options = [...select.options];
    expect(options.find((option) => option.value === 'new')?.disabled).toBe(true);
    expect(options.find((option) => option.value === 'following')?.disabled).toBe(true);
    expect(options.find((option) => option.value === 'paused')?.disabled).toBe(true);
    expect(options.find((option) => option.value === 'won')?.disabled).toBe(false);
    expect(options.find((option) => option.value === 'lost')?.disabled).toBe(false);
    // Local guard: programmatic change to a disabled non-result status is a no-op (no request/card).
    fireEvent.change(select, { target: { value: 'following' } });
    expect(actions.status).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: 'won' } });
    expect(actions.status).toHaveBeenCalledWith(item, 'won');

    // Archived rows still open attachments / timeline / historical L3 and allow feedback/export.
    expect(actions.loadTimeline).toHaveBeenCalled();
    expect(actions.loadCases).toHaveBeenCalled();
    const exportButton = screen.getByTestId('export-brief') as HTMLButtonElement;
    expect(exportButton.disabled).toBe(false);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(document.body.textContent).toContain('已归档 · 附件只读');
    fireEvent.click(await screen.findByRole('button', { name: '在本机打开' }));
    await waitFor(() => expect(actions.openAttachment).toHaveBeenCalled());
    expect(screen.getByRole('tab', { name: '相似案例' })).toBeTruthy();
  });

  it('claimed archived row does not show the generic unclaimed hint', () => {
    const item = archivedTender({
      claim: { userId: 'u1', userName: '张三', claimedAt: '2026-12-24T00:00:00+08:00' },
      followUp: { status: 'following', ownerUserId: 'u1', ownerName: '张三', updatedAt: '2026-12-24T00:00:00+08:00' },
    });
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false}
    />);
    expect(screen.queryByTestId('detail-archived-result-hint')).toBeNull();
    expect(document.body.textContent).not.toContain(UNCLAIMED_ARCHIVED_RESULT_HINT);
  });

  it('loads team annotations only after opening the annotation tab and labels truncated results 已加载', async () => {
    const item = teamTender();
    const loadAnnotations = vi.fn(async (_item: Opportunity, cursor?: string): Promise<AnnotationList> => ({
      items: [
        { id: `ann-${cursor ?? 'p1'}`, tenderId: item.id, authorId: 'u1', authorName: '张三', body: `批注 ${cursor ?? 'p1'}`, visibility: 'team', createdAt: '2026-12-25T00:00:00+08:00', updatedAt: '2026-12-25T00:00:00+08:00', editedAt: null, source: 'platform', canEdit: true },
      ],
      page: { hasMore: false },
    }));
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions({ loadAnnotations })} localContactAvailable={false}
    />);
    expect(loadAnnotations).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/团队批注（/);
    expect(document.body.textContent).not.toContain('批注 0');

    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    expect(await screen.findByText('团队批注（1 条）')).toBeTruthy();
    expect(loadAnnotations).toHaveBeenCalledTimes(1);

    cleanup();
    let page = 0;
    const truncated = vi.fn(async (): Promise<AnnotationList> => {
      page += 1;
      return {
        items: [{ id: `ann-${page}`, tenderId: item.id, authorId: 'u1', authorName: '张三', body: `批注 ${page}`, visibility: 'team', createdAt: '2026-12-25T00:00:00+08:00', updatedAt: '2026-12-25T00:00:00+08:00', editedAt: null, source: 'platform', canEdit: true }],
        page: { hasMore: true, cursor: `c${page}` },
      };
    });
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions({ loadAnnotations: truncated })} localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    expect(await screen.findByText('团队批注（已加载 10 条）')).toBeTruthy();
    expect(truncated).toHaveBeenCalledTimes(10);
    // Truncated never claims a full total.
    expect(screen.queryByText('团队批注（10 条）')).toBeNull();
  });

  it('renders new timeline kinds and marks payload.deleted=true annotations as 已删除 with no edit/delete entries', async () => {
    const timeline: TenderTimelineItem[] = [
      { id: 'annotation-deleted', kind: 'annotation', occurredAt: '2026-12-25T08:00:00+08:00', title: '团队批注', actorName: '张三', payload: { deleted: true }, edited: false, visibility: 'team' },
      { id: 'feedback-1', kind: 'feedback', occurredAt: '2026-12-25T07:00:00+08:00', title: '反馈', payload: { verdict: 'worthwhile' } },
      { id: 'export-1', kind: 'export', occurredAt: '2026-12-25T06:00:00+08:00', title: '导出' },
      { id: 'attachment-1', kind: 'attachment', occurredAt: '2026-12-25T05:00:00+08:00', title: '附件' },
      { id: 'audit-1', kind: 'archived', occurredAt: '2026-12-25T04:00:00+08:00', title: '归档', payload: { archiveReason: 'manual' } },
      { id: 'audit-2', kind: 'restored', occurredAt: '2026-12-25T03:00:00+08:00', title: '恢复' },
      { id: 'claim-release-1', kind: 'released', occurredAt: '2026-12-25T02:00:00+08:00', title: '释放', actorName: '李四' },
      { id: 'future-1', kind: 'brand-new', occurredAt: '2026-12-25T01:00:00+08:00', title: '未来事件' },
    ];
    const item = teamTender();
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions({ loadTimeline: vi.fn(async () => timeline) })} localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    const feed = await screen.findByTestId('change-feed');
    const text = feed.textContent ?? '';
    expect(text).toContain('团队批注 · 已删除');
    expect(text).toContain('详评反馈');
    expect(text).toContain('值得');
    expect(text).toContain('导出简报');
    expect(text).toContain('附件更新');
    expect(text).toContain('商机已归档');
    expect(text).toContain('管理员归档');
    expect(text).toContain('商机已恢复');
    expect(text).toContain('取消认领');
    expect(text).not.toContain('未来事件');
    const unknownRow = screen.getAllByTestId('change-entry').find((row) => within(row).queryByTestId('change-title')?.textContent === '其他动态');
    expect(unknownRow).toBeTruthy();
    const titleEl = within(unknownRow!).getByTestId('change-title');
    expect(titleEl.textContent).toBe('其他动态');
    expect(titleEl.getAttribute('title') ?? '').not.toContain('未来事件');
    expect(unknownRow!.textContent ?? '').not.toContain('未来事件');
    for (const el of Array.from(unknownRow!.querySelectorAll('[title]'))) expect(el.getAttribute('title') ?? '').not.toContain('未来事件');
    // Deleted annotation event keeps the row but offers no edit/delete buttons.
    const deletedEntry = screen.getAllByTestId('change-entry').find((entry) => entry.textContent?.includes('团队批注 · 已删除'));
    expect(deletedEntry).toBeTruthy();
    expect(within(deletedEntry!).queryAllByRole('button')).toHaveLength(0);
  });
});

interface TransportFixtureOptions {
  listItems?: TenderDetail[];
  detailItem?: TenderDetail | null;
  detailStatus?: number;
  statusPost?: (request: TenderRadarTransportRequest) => TenderRadarTransportResponse<unknown>;
  listResponse?: (request: TenderRadarTransportRequest, attempt: number) => TenderRadarTransportResponse<unknown> | undefined;
  onRequest?: (request: TenderRadarTransportRequest) => TenderRadarTransportResponse<unknown> | undefined;
  capability?: unknown;
}

function fixtureTransport(options: TransportFixtureOptions = {}) {
  const requests: TenderRadarTransportRequest[] = [];
  const archived = options.detailItem === undefined ? archivedTender() : options.detailItem;
  let listAttempt = 0;
  const analysis: Analysis = {
    analysisId: 'AN1', tenderId: 'T-ARCH', type: 'team', version: 1, status: 'succeeded', visibility: 'team',
    summary: '历史详评', rubricVersion: 'r', modelVersion: 'm', triggeredBy: 'u1',
    createdAt: '2026-12-24T00:00:00+08:00', completedAt: '2026-12-24T00:10:00+08:00',
    sections: [{ number: 1, title: '历史章节', markdown: '历史 L3 正文', citations: [] }], citations: [],
  } as unknown as Analysis;
  const progress: AnalysisProgress = {
    analysisId: 'AN1', tenderId: 'T-ARCH', status: 'succeeded', stage: 'completed', progress: 100,
    updatedAt: '2026-12-24T00:10:00+08:00',
  } as unknown as AnalysisProgress;
  const transport: TenderRadarTransport = {
    async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
      requests.push(request);
      const customAny = options.onRequest?.(request);
      if (customAny) return customAny as TenderRadarTransportResponse<T>;
      const path = request.path;
      if (path === '/v1/tenders') {
        listAttempt += 1;
        const custom = options.listResponse?.(request, listAttempt);
        if (custom) return custom as TenderRadarTransportResponse<T>;
        return jsonResponse({ items: options.listItems ?? [], page: { hasMore: false } }) as TenderRadarTransportResponse<T>;
      }
      if (path === '/v1/tenders/T-ARCH' && request.method === 'GET') {
        const status = options.detailStatus ?? 200;
        if (status !== 200) return jsonResponse({ error: { code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND', message: 'nope' } }, status) as TenderRadarTransportResponse<T>;
        return jsonResponse(archived) as TenderRadarTransportResponse<T>;
      }
      if (path === '/v1/tenders/T-ACTIVE' && request.method === 'GET') {
        const status = options.detailStatus ?? 200;
        if (status !== 200) return jsonResponse({ error: { code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND', message: 'nope' } }, status) as TenderRadarTransportResponse<T>;
        return jsonResponse(options.listItems?.[0] ?? teamTender()) as TenderRadarTransportResponse<T>;
      }
      if (path.endsWith('/status') && request.method === 'POST' && path === '/v1/tenders/T-ARCH/status') {
        const custom = options.statusPost?.(request);
        if (custom) return custom as TenderRadarTransportResponse<T>;
        return jsonResponse({
          status: 'won', updatedAt: '2026-12-25T01:00:00+08:00',
          revision: 512, contentVersion: 2, attachmentsVersion: 1,
          archiveState: 'archived', archivedAt: '2026-12-25T00:43:22+08:00', archiveReason: 'manual',
        }) as TenderRadarTransportResponse<T>;
      }
      if (path === '/v1/analyses/AN1/status') return jsonResponse(progress) as TenderRadarTransportResponse<T>;
      if (path === '/v1/analyses/AN1') return jsonResponse(analysis) as TenderRadarTransportResponse<T>;
      if (path === '/v1/analyses/AN1/feedback' && request.method === 'POST') {
        return jsonResponse({ id: 'fb-1', analysisId: 'AN1', userId: 'u1', verdict: 'worthwhile', reason: '值得', feedbackId: 'fb-1', revision: 513 }) as TenderRadarTransportResponse<T>;
      }
      if (path === '/v1/analyses/AN1/export' && request.method === 'POST') {
        return jsonResponse({ exportId: 'exp-1', url: 'https://example.invalid/export', expiresAt: '2026-12-26T00:00:00+08:00', revision: 514 }) as TenderRadarTransportResponse<T>;
      }
      if (/^\/v1\/tenders\/[^/]+\/claim$/.test(path) && request.method === 'POST') {
        return jsonResponse({ userId: 'u1', userName: '张三', claimedAt: '2026-12-25T01:00:00+08:00', revision: 101 }) as TenderRadarTransportResponse<T>;
      }
      if (/^\/v1\/tenders\/[^/]+\/timeline$/.test(path)) return jsonResponse([]) as TenderRadarTransportResponse<T>;
      if (/^\/v1\/tenders\/[^/]+\/document$/.test(path)) return jsonResponse({ tenderId: 'T-ARCH', pages: [] }) as TenderRadarTransportResponse<T>;
      if (/^\/v1\/tenders\/[^/]+\/similar$/.test(path)) return jsonResponse({ items: [], page: { hasMore: false, total: 0 } }) as TenderRadarTransportResponse<T>;
      if (path === '/v1/tenders/T-ARCH/attachments/A1') return jsonResponse(new TextEncoder().encode('pdf')) as TenderRadarTransportResponse<T>;
      if (path === '/v1/usage') return jsonResponse({}) as TenderRadarTransportResponse<T>;
      if (path === '/v1/news') return jsonResponse([]) as TenderRadarTransportResponse<T>;
      if (path === '/v1/me') return jsonResponse({ userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['sales'], permissions: [] }) as TenderRadarTransportResponse<T>;
      return jsonResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404) as TenderRadarTransportResponse<T>;
    },
    subscribe() { throw new TenderRadarError('NOT_FOUND', 'no sse in fixture'); },
  };
  return { transport, requests };
}

describe('P1-2 ①②③ surface: archived request count 0, readable resources, backfill success/403', () => {
  beforeEach(() => { installMemoryStorage(); });

  it('archived row: claim/generate send 0 requests; attachments/timeline/history L3 still open; won backfill succeeds once', async () => {
    const archivedWithAnalysis = archivedTender({
      analysisSummary: { analysisId: 'AN1', type: 'team', version: 1, status: 'succeeded', createdAt: '2026-12-24T00:00:00+08:00' },
    });
    const fixture = fixtureTransport({ listItems: [archivedWithAnalysis], detailItem: archivedWithAnalysis });
    const { store, localActionMock } = memoryStore();
    // Provide removed/capabilities via the same personal/session local action delegate.
    const delegate = localActionMock.getMockImplementation();
    localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true } };
      if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
      return delegate!(service, action, args);
    });
    const sparkii = mockWindow(localActionMock);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
    await screen.findByRole('heading', { level: 1, name: '招标公告' });
    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    const row = await screen.findByText('归档商机');
    fireEvent.click(row);
    await screen.findByRole('heading', { name: '归档商机' });
    await waitFor(() => expect(screen.getByTestId('archive-banner')).toBeTruthy());
    // Historical L3 loaded.
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    expect(await screen.findByText('历史 L3 正文')).toBeTruthy();
    // Archived rows still allow feedback and export (sent once, success path).
    fireEvent.click(await screen.findByRole('button', { name: '值得' }));
    const feedbackDialog = await screen.findByRole('dialog', { name: '提交详评反馈' });
    fireEvent.click(within(feedbackDialog).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fixture.requests.some((request) => request.method === 'POST' && request.path === '/v1/analyses/AN1/feedback')).toBe(true));
    fireEvent.click(screen.getByTestId('export-brief'));
    const exportDialog = await screen.findByRole('dialog', { name: '导出团队简报' });
    fireEvent.click(within(exportDialog).getByRole('button', { name: '确认导出' }));
    await waitFor(() => expect(fixture.requests.some((request) => request.method === 'POST' && request.path === '/v1/analyses/AN1/export')).toBe(true));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '导出简报' })).getByRole('button', { name: '取消' }));
    // Timeline & attachments endpoints remain readable.
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders/T-ARCH/timeline')).toBe(true));
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    fireEvent.click(await screen.findByRole('button', { name: '在本机打开' }));
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders/T-ARCH/attachments/A1')).toBe(true));
    expect(sparkii.openAttachmentFile).toHaveBeenCalled();

    // Archived local gates: zero claim/analysis POSTs.
    const claimButton = screen.getByTestId('claim-toggle') as HTMLButtonElement;
    const generateButton = screen.getByTestId('generate-detail') as HTMLButtonElement;
    const beforeWrites = fixture.requests.filter((request) => request.method !== 'GET').length;
    fireEvent.click(claimButton);
    fireEvent.click(generateButton);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.requests.filter((request) => request.method !== 'GET').length).toBe(beforeWrites);
    expect(fixture.requests.some((request) => request.path.endsWith('/claim') || request.path.endsWith('/analyses'))).toBe(false);

    // Unclaimed hint is fixed before confirm; won/lost backfill succeeds (owner/admin path).
    expect(screen.getByTestId('detail-archived-result-hint').textContent).toBe(UNCLAIMED_ARCHIVED_RESULT_HINT);
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'won' } });
    const dialog = await screen.findByRole('dialog', { name: '回填中标结果' });
    expect(within(dialog).getByTestId('archived-result-hint').textContent).toBe(UNCLAIMED_ARCHIVED_RESULT_HINT);
    fireEvent.change(within(dialog).getByLabelText('结果说明（选填）'), { target: { value: '  已中标，说明  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认回填' }));
    await waitFor(() => expect(fixture.requests.some((request) => request.method === 'POST' && request.path.endsWith('/status'))).toBe(true));
    const post = fixture.requests.find((request) => request.method === 'POST' && request.path.endsWith('/status'))!;
    expect(post.json).toEqual({ status: 'won', note: '  已中标，说明  ' });
    expect(post.headers?.['If-Match']).toBe('W/"514"');
    expect(fixture.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/status'))).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '回填中标结果' })).toBeNull());
    expect((screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement).value).toBe('won');
  });

  it('archived ordinary-member 403: exact copy persistent card, request count 1, no retry, no auto refresh', async () => {
    const fixture = fixtureTransport({
      listItems: [archivedTender()],
      statusPost: () => jsonResponse({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403),
    });
    const { store, localActionMock } = memoryStore();
    const delegate = localActionMock.getMockImplementation();
    localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true } };
      if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
      return delegate!(service, action, args);
    });
    const sparkii = mockWindow(localActionMock);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
    await screen.findByRole('heading', { level: 1, name: '招标公告' });
    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    fireEvent.click(await screen.findByText('归档商机'));
    await screen.findByRole('heading', { name: '归档商机' });
    await waitFor(() => expect(screen.getByTestId('archive-banner')).toBeTruthy());
    const detailRequestsBefore = fixture.requests.filter((request) => request.path === '/v1/tenders/T-ARCH').length;
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'lost' } });
    const dialog = await screen.findByRole('dialog', { name: '回填未中标结果' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认回填' }));
    const card = await screen.findByTestId('radar-conflict-card');
    expect(card.textContent).toContain('没有权限执行这次操作');
    expect(card.textContent).toContain(UNCLAIMED_ARCHIVED_RESULT_HINT);
    expect(within(card).queryByRole('button', { name: '重试' })).toBeNull();
    expect(fixture.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/status'))).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fixture.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/status'))).toHaveLength(1);
    expect(fixture.requests.filter((request) => request.path === '/v1/tenders/T-ARCH').length).toBe(detailRequestsBefore);
    expect(screen.getByTestId('radar-conflict-card')).toBeTruthy();
    fireEvent.click(screen.getByTestId('conflict-close'));
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
  }, 20_000);

  it('archived result note >4000 code points is blocked locally with request count 0', async () => {
    const archivedWithAnalysis = archivedTender();
    const fixture = fixtureTransport({ listItems: [archivedWithAnalysis], detailItem: archivedWithAnalysis });
    const { store, localActionMock } = memoryStore();
    const delegate = localActionMock.getMockImplementation();
    localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true } };
      if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
      return delegate!(service, action, args);
    });
    const sparkii = mockWindow(localActionMock);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
    await screen.findByRole('heading', { level: 1, name: '招标公告' });
    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    fireEvent.click(await screen.findByText('归档商机'));
    await waitFor(() => expect(screen.getByTestId('archive-banner')).toBeTruthy());
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'won' } });
    const dialog = await screen.findByRole('dialog', { name: '回填中标结果' });
    const note = '😀'.repeat(4001);
    const textarea = within(dialog).getByLabelText('结果说明（选填）') as HTMLTextAreaElement;
    expect(textarea.maxLength).toBe(-1);
    fireEvent.change(textarea, { target: { value: note } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认回填' }));
    expect(within(dialog).getByTestId('status-note-error').textContent).toContain('结果说明不能超过 4000 字');
    expect(fixture.requests.some((request) => request.method === 'POST' && request.path.endsWith('/status'))).toBe(false);
    expect(fixture.requests.filter((request) => request.method !== 'GET')).toHaveLength(0);
  }, 20_000);

  it('409 TENDER_ARCHIVED / REVISION_CONFLICT are defensively shown as persistent cards without retry', async () => {
    for (const code of ['TENDER_ARCHIVED', 'REVISION_CONFLICT'] as const) {
      cleanup();
      const archived = archivedTender();
      const fixture = fixtureTransport({
        listItems: [archived], detailItem: archived,
        statusPost: () => jsonResponse({ error: { code, message: code === 'TENDER_ARCHIVED' ? 'archived' : 'conflict' } }, 409),
      });
      const { store, localActionMock } = memoryStore();
      const delegate = localActionMock.getMockImplementation();
      localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
        if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true } };
        if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
        return delegate!(service, action, args);
      });
      const sparkii = mockWindow(localActionMock);
      renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
      await screen.findByRole('heading', { level: 1, name: '招标公告' });
      fireEvent.click(screen.getByRole('button', { name: '已归档' }));
      fireEvent.click(await screen.findByText('归档商机'));
      await waitFor(() => expect(screen.getByTestId('archive-banner')).toBeTruthy());
      fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'won' } });
      const dialog = await screen.findByRole('dialog', { name: '回填中标结果' });
      fireEvent.click(within(dialog).getByRole('button', { name: '确认回填' }));
      const card = await screen.findByTestId('radar-conflict-card');
      if (code === 'TENDER_ARCHIVED') {
        expect(card.textContent).toContain('这条商机已归档');
        expect(card.textContent).toContain('更新状态没有提交');
        expect(screen.getByTestId('claim-toggle').textContent).toBe('已归档 · 不能认领');
      } else {
        expect(card.textContent).toContain('这条商机已被其他人更新');
        expect(card.textContent).toContain('你的操作没有提交，输入和草稿已保留。');
      }
      expect(within(card).queryByRole('button', { name: '重试' })).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(fixture.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/status'))).toHaveLength(1);
    }
  }, 30_000);
});

describe('P1-2 ④⑤⑥⑦⑨ surface: removed panel, sync failure cache, search, legacy, detail 403', () => {
  beforeEach(() => { installMemoryStorage(); });

  it('⑤ failed refresh keeps cached team rows (not fallback to manual only) and error card closes manually', async () => {
    const fixture = fixtureTransport({ listItems: [teamTender({ id: 'T-ACTIVE', title: '缓存团队商机' })] });
    let failing = false;
    const original = fixture.transport.request.bind(fixture.transport);
    fixture.transport.request = async <T,>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> => {
      if (failing && request.path === '/v1/tenders') throw new TenderRadarError('TRANSPORT_ERROR', '没有连上招标雷达平台', { retryable: true });
      return original<T>(request);
    };
    const { store, localActionMock } = memoryStore();
    const delegate = localActionMock.getMockImplementation();
    localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true } };
      if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
      return delegate!(service, action, args);
    });
    const sparkii = mockWindow(localActionMock);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
    expect(await screen.findByText('缓存团队商机')).toBeTruthy();
    failing = true;
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }));
    const card = await screen.findByTestId('radar-error-card');
    expect(card.textContent).toContain('无法连接招标雷达');
    expect(screen.getByText('缓存团队商机')).toBeTruthy();
    expect(screen.getByTestId('radar-offline-slot').textContent).toContain('当前离线，显示最近可用的团队数据');
    fireEvent.click(within(card).getByRole('button', { name: '关闭' }));
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
  });

  it('④ detail 404 is neutral (not asserted deleted): generic copy, no retry, neutral record reason only for known cached rows', async () => {
    const fixture = fixtureTransport({ listItems: [teamTender({ id: 'T-ACTIVE', title: '将下线商机' })], detailStatus: 404 });
    const { store, localActionMock } = memoryStore();
    const delegate = localActionMock.getMockImplementation();
    localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true } };
      if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
      if (action === 'radar.lifecycle.removed.record') return { ok: true, data: { recorded: true, reason: 'unknown' } };
      return delegate!(service, action, args);
    });
    const sparkii = mockWindow(localActionMock);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('将下线商机'));
    const panel = await screen.findByTestId('detail-removed-panel');
    expect(panel.textContent).toContain('内容不可用');
    expect(panel.textContent).not.toContain('内容已下线');
    expect(panel.textContent).toContain('平台已不提供这条商机（已删除或不可见）');
    expect(panel.textContent).not.toContain('这条商机已从平台删除');
    expect(panel.textContent).not.toContain('请检查网络');
    expect(panel.textContent).not.toContain('连不上');
    expect(within(panel).queryByRole('button', { name: '重试' })).toBeNull();
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.removed.record', expect.objectContaining({ id: 'T-ACTIVE', reason: 'unknown', revision: 100, title: '将下线商机' })));
    expect(within(panel).getByRole('button', { name: '返回列表' })).toBeTruthy();
  });

  it('⑨ detail 403 clears team UI cache + calls forbidden local action and shows the forbidden panel', async () => {
    const fixture = fixtureTransport({ listItems: [teamTender({ id: 'T-ACTIVE', title: '无权商机' })], detailStatus: 403 });
    const { store, localActionMock } = memoryStore();
    const delegate = localActionMock.getMockImplementation();
    localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true } };
      if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
      return delegate!(service, action, args);
    });
    const sparkii = mockWindow(localActionMock);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
    fireEvent.click(await screen.findByText('无权商机'));
    const panel = await screen.findByTestId('detail-forbidden-panel');
    expect(panel.textContent).toContain('无权查看这条商机');
    expect(panel.textContent).toContain('当前账号没有雷达读权限，或权限已被收回。');
    expect(panel.textContent).not.toContain('请检查网络');
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'FORBIDDEN' })));
    fireEvent.click(within(panel).getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(screen.queryByText('无权商机')).toBeNull());
    expect(screen.queryByTestId('tender-row-T-ACTIVE')).toBeNull();
  });

  it('⑥ server search maps offset/keyset, hides local manual rows, uses scope=mine, dates YYYY-MM-DD, no syncToken/cache write', async () => {
    const fixture = fixtureTransport({
      listItems: [teamTender({ id: 'T-ACTIVE', title: '搜索命中医院商机' })],
      listResponse: (request) => {
        if (request.query?.q === '医院' && request.query?.archiveState === 'active' && request.query?.scope !== 'mine') {
          return jsonResponse({ items: [teamTender({ id: 'T-ACTIVE', title: '搜索命中医院商机' })], page: { hasMore: true, cursor: 'o:50' } });
        }
        if (request.query?.q === '医院') {
          return jsonResponse({ items: [teamTender({ id: 'T-ACTIVE', title: '搜索命中医院商机', buyer: '某采购人' })], page: { hasMore: false } });
        }
        return undefined;
      },
    });
    const { store, localActionMock } = memoryStore();
    await store.addManual(privateItem() as never, {});
    const delegate = localActionMock.getMockImplementation();
    localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'ready', legacy: false, enabled: { lifecycle: true, delta: false, annotations: true, writeIdempotency: true }, confirmed: true } };
      if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
      return delegate!(service, action, args);
    });
    const sparkii = mockWindow(localActionMock);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
    await screen.findByText('搜索命中医院商机');
    // Local manual row is visible in default cache view.
    expect(screen.getByText('本机手动商机')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '医院' } });
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders' && request.query?.q === '医院')).toBe(true), { timeout: 3000 });
    const first = fixture.requests.find((request) => request.path === '/v1/tenders' && request.query?.q === '医院')!;
    expect(first.query).toMatchObject({ q: '医院', archiveState: 'active', limit: 50 });
    expect(first.query?.cursor).toBeUndefined();
    expect(first.query?.syncToken).toBeUndefined();
    expect(first.query?.band).toBeUndefined();
    expect(first.query?.urgent).toBeUndefined();
    expect(screen.getByTestId('search-mode-note').textContent).toContain('搜索显示平台公告；本机手动记录请清除搜索后查看');
    expect(screen.queryByText('本机手动商机')).toBeNull();
    expect(screen.getByTestId('search-kpi').textContent).toContain('已加载');
    expect(fixture.requests.some((request) => request.path === '/v1/tenders/delta')).toBe(false);

    // 我的 in search mode sends scope=mine (server semantics = claimed by me, not local manual).
    fireEvent.click(screen.getByRole('button', { name: '我的' }));
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders' && request.query?.scope === 'mine')).toBe(true), { timeout: 3000 });
    expect(screen.queryByText('本机手动商机')).toBeNull();

    // Changing to 已归档 switches cursor family (keyset) and drops the old offset cursor.
    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders' && request.query?.archiveState === 'archived')).toBe(true), { timeout: 3000 });
    const archivedQuery = fixture.requests.filter((request) => request.path === '/v1/tenders' && request.query?.archiveState === 'archived').at(-1)!;
    expect(archivedQuery.query?.cursor).toBeUndefined();
    expect(archivedQuery.query?.scope).toBe('mine');

    // Buyer + dates are sent as YYYY-MM-DD strings untouched (server interprets half-open [from,to)).
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
    fireEvent.change(screen.getByLabelText('采购人'), { target: { value: '某采购人' } });
    fireEvent.change(screen.getByLabelText('截止日期从'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText('截止日期到'), { target: { value: '2026-12-31' } });
    await waitFor(() => {
      const query = fixture.requests.filter((request) => request.path === '/v1/tenders' && request.query?.archiveState === 'archived').at(-1)?.query;
      expect(query).toMatchObject({ buyer: '某采购人', deadlineFrom: '2026-12-01', deadlineTo: '2026-12-31' });
    }, { timeout: 3000 });
    // Search never writes local personal/cache files or sync state / token.
    expect(store.snapshot().manual).toHaveLength(1);
    expect(localActionMock.mock.calls.some((call) => call[1] === 'radar.lifecycle.sync')).toBe(false);
    expect(fixture.requests.some((request) => request.path === '/v1/tenders/delta')).toBe(false);
    expect(fixture.requests.every((request) => request.query?.syncToken === undefined)).toBe(true);
  }, 25_000);

  it('③⑦ legacy server: old responses render, no lifecycle segments, and search sends no P1-only query keys', async () => {
    const legacyItem = teamTender({ id: 'T-ACTIVE', title: '旧服务端商机' });
    delete legacyItem.revision; delete legacyItem.archiveState; delete legacyItem.archivedAt; delete legacyItem.archiveReason;
    delete legacyItem.contentVersion; delete legacyItem.attachmentsVersion;
    const fixture = fixtureTransport({ listItems: [legacyItem] });
    const { store, localActionMock } = memoryStore();
    const delegate = localActionMock.getMockImplementation();
    localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
      if (action === 'radar.capabilities.get') return { ok: true, data: { state: 'legacy', legacy: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false }, confirmed: true } };
      if (action === 'radar.lifecycle.removed.list') return { ok: true, data: { items: [] } };
      return delegate!(service, action, args);
    });
    const sparkii = mockWindow(localActionMock);
    renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
    expect(await screen.findByText('旧服务端商机')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '已归档' })).toBeNull();
    expect(screen.getByTestId('legacy-lifecycle-note').textContent).toContain('当前平台不支持归档筛选');
    // Open detail: old response renders without archive banner or fake 0 values.
    fireEvent.click(screen.getByText('旧服务端商机'));
    await screen.findByRole('heading', { name: '旧服务端商机' });
    expect(screen.queryByTestId('archive-banner')).toBeNull();
    expect(screen.queryByTestId('detail-archived-badge')).toBeNull();

    // Legacy writes never send If-Match (no revision on old response).
    fireEvent.click(screen.getByTestId('claim-toggle'));
    const claimDialog = await screen.findByRole('dialog', { name: '认领并跟进' });
    fireEvent.click(within(claimDialog).getByRole('button', { name: '确认认领' }));
    await waitFor(() => expect(fixture.requests.some((request) => request.method === 'POST' && request.path === '/v1/tenders/T-ACTIVE/claim')).toBe(true));
    const claimRequest = fixture.requests.find((request) => request.method === 'POST' && request.path === '/v1/tenders/T-ACTIVE/claim')!;
    expect(claimRequest.headers?.['If-Match']).toBeUndefined();
    expect(JSON.stringify(claimRequest.json ?? {})).not.toMatch(/revision|ifMatch/);

    // Search on legacy server uses old params only.
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '旧' } });
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders' && request.query?.q === '旧')).toBe(true), { timeout: 3000 });
    const query = fixture.requests.find((request) => request.path === '/v1/tenders' && request.query?.q === '旧')!.query!;
    expect(query).toEqual({ limit: 50, q: '旧' });
    expect(query).not.toHaveProperty('archiveState');
    expect(query).not.toHaveProperty('buyer');
    expect(query).not.toHaveProperty('deadlineFrom');
    expect(query).not.toHaveProperty('deadlineTo');
    expect(fixture.requests.some((request) => request.path === '/v1/tenders/delta')).toBe(false);
    // Legacy/annotations=false never injects the team-annotations reader.
    fireEvent.click(screen.getByText('旧服务端商机'));
    await screen.findByRole('heading', { name: '旧服务端商机' });
    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fixture.requests.some((request) => request.path.endsWith('/annotations'))).toBe(false);
  }, 20_000);
});

describe('P1-2 review-block fixes (B1/B2/B8/B10/B11 + non-blocking)', () => {
  it('B2 capability gates: null/unknown is unknown (not legacy, not enabled); 4 per-bit false flags stay independent', () => {
    expect(radarCapabilityGates(null)).toMatchObject({ known: false, legacy: false, unknown: true, lifecycle: false, delta: false, annotations: false, writeIdempotency: false, label: '正在确认平台能力…' });
    expect(radarCapabilityGates({ state: 'capability_unknown' })).toMatchObject({ known: false, legacy: false, unknown: true, lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    expect(radarCapabilityGates({ state: 'legacy', legacy: true })).toMatchObject({ known: true, legacy: true, unknown: false, lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    const ready = { lifecycle: true, delta: true, annotations: true, writeIdempotency: true };
    expect(radarCapabilityGates({ state: 'ready', enabled: ready })).toMatchObject({ known: true, legacy: false, unknown: false, lifecycle: true, delta: true, annotations: true, writeIdempotency: true });
    for (const bit of ['lifecycle', 'delta', 'annotations', 'writeIdempotency'] as const) {
      const gates = radarCapabilityGates({ state: 'ready', enabled: { ...ready, [bit]: false } });
      expect(gates).toMatchObject({ known: true, legacy: false, unknown: false });
      for (const other of ['lifecycle', 'delta', 'annotations', 'writeIdempotency'] as const) {
        expect(gates[other]).toBe(other === bit ? false : true);
      }
    }
  });

  it('B1 historical followUp owner does not hide the unclaimed archived hint; a current claim hides both detail and modal hint', () => {
    const unclaimed = archivedTender({
      claim: undefined,
      followUp: { status: 'following', ownerUserId: 'old-u', ownerName: '旧认领人', updatedAt: '2026-12-02T00:00:00+08:00' },
    });
    render(<RadarDetail
      item={unclaimed} items={[unclaimed]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false}
    />);
    expect(screen.getByTestId('detail-archived-result-hint').textContent).toBe(UNCLAIMED_ARCHIVED_RESULT_HINT);
    expect(writeConfirmCopy('status', { item: unclaimed, status: 'won' }).hint).toBe(UNCLAIMED_ARCHIVED_RESULT_HINT);
    cleanup();
    const claimed = archivedTender({
      claim: { userId: 'u1', userName: '张三', claimedAt: '2026-12-24T00:00:00+08:00' },
      followUp: { status: 'following', ownerUserId: 'old-u', ownerName: '旧认领人', updatedAt: '2026-12-02T00:00:00+08:00' },
    });
    render(<RadarDetail
      item={claimed} items={[claimed]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false}
    />);
    expect(screen.queryByTestId('detail-archived-result-hint')).toBeNull();
    expect(writeConfirmCopy('status', { item: claimed, status: 'won' }).hint).toBeUndefined();
  });

  it('B8 archived unscored row disables Fit 生成/重算评分 locally with zero generate calls', () => {
    const item = archivedTender({
      score: undefined,
      scoreUnavailable: { code: 'failed', reason: '评分失败', retryable: true },
      hasDetail: false,
    });
    const actions = detailActions();
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    const retry = screen.getByTestId('fit-generate-retry') as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    expect(retry.textContent).toContain('重算评分');
    expect(retry.title).toBe('已归档商机不能生成新详评');
    fireEvent.click(retry);
    expect(actions.generate).not.toHaveBeenCalled();
  });

  it('non-blocking #5 offline detail disables team writes with an explicit offline reason', () => {
    const item = teamTender({ id: 'T-OFF', title: '离线商机' });
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} offline
    />);
    expect((screen.getByTestId('claim-toggle') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('claim-toggle') as HTMLButtonElement).title).toBe('当前离线，联网后才能提交');
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).title).toBe('当前离线，联网后才能提交');
    expect((screen.getByTestId('export-brief') as HTMLButtonElement).disabled).toBe(true);
    const statusSelect = screen.getByRole('combobox', { name: '商机状态' }) as HTMLSelectElement;
    expect(statusSelect.disabled).toBe(true);
    expect(statusSelect.title).toBe('当前离线，联网后才能提交');
  });

  it('B10 measures real row height for virtualized rows (88px rows -> spacer uses 88)', () => {
    const items = Array.from({ length: 250 }, (_, index) => teamTender({ id: `V-${index}`, title: `商机 ${index}` }));
    const spy = vi.spyOn(HTMLTableRowElement.prototype, 'getBoundingClientRect').mockReturnValue({
      height: 88, width: 600, top: 0, left: 0, right: 600, bottom: 88, x: 0, y: 0, toJSON() { return {}; },
    } as DOMRect);
    try {
      const { container } = render(<RadarList
        items={items} filters={{ ...DEFAULT_FILTERS, archiveState: 'all' }} setFilters={vi.fn()}
        loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
      />);
      fireEvent.scroll(container.querySelector('.table-scroll')!, { target: { scrollTop: 1760 } });
      const spacer = container.querySelector('.tender-table tbody tr[aria-hidden="true"] td') as HTMLElement;
      expect(spacer.style.height).toBe(`${15 * 88}px`);
    } finally {
      spy.mockRestore();
    }
  });

  it('B11 radar-detail source has no standalone merge-residue text node n', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(here, '..', 'agents/tender-radar/surface/components/radar-detail.tsx'), 'utf8');
    expect(source.split(/\r?\n/).some((line) => line === 'n')).toBe(false);
  });
});

describe('P1-2 review-block fixes: B2/B3/B4/B6/B7/B8/B9 surface fixtures', () => {
  beforeEach(() => { installMemoryStorage(); });

  it('B2 capability null and capability_unknown show confirming state, old-only search params, and never call annotations', async () => {
    for (const capabilityData of [null, { state: 'capability_unknown', legacy: false, confirmed: false, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } }]) {
      cleanup();
      const item = teamTender({ id: 'T-ACTIVE', title: '能力未确认商机' });
      const fixture = fixtureTransport({
        listItems: [item],
        onRequest: (request) => {
          if (request.path === '/v1/tenders/T-ACTIVE/annotations') return jsonResponse({ items: [], page: { hasMore: false } });
          if (request.path === '/v1/tenders/T-ACTIVE') return jsonResponse(item);
          return undefined;
        },
      });
      const { localActionMock } = await mountSurface(fixture.transport, { capability: capabilityData });
      expect(await screen.findByText('能力未确认商机')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '已归档' })).toBeNull();
      expect(screen.getByTestId('capability-unknown-note').textContent).toContain('正在确认平台能力…');
      fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '能力' } });
      await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders' && request.query?.q === '能力')).toBe(true), { timeout: 3000 });
      const query = fixture.requests.find((request) => request.path === '/v1/tenders' && request.query?.q === '能力')!.query!;
      expect(query).toEqual({ limit: 50, q: '能力' });
      expect(query).not.toHaveProperty('archiveState');
      expect(query).not.toHaveProperty('buyer');
      expect(query).not.toHaveProperty('deadlineFrom');
      expect(query).not.toHaveProperty('deadlineTo');
      fireEvent.click(await screen.findByText('能力未确认商机'));
      await screen.findByRole('heading', { name: '能力未确认商机' });
      fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(fixture.requests.some((request) => request.path.endsWith('/annotations'))).toBe(false);
      expect(localActionMock.mock.calls.some((call) => call[1] === 'radar.lifecycle.sync')).toBe(false);
      expect(fixture.requests.some((request) => request.path === '/v1/tenders/delta')).toBe(false);
    }
  }, 25_000);

  it('B2 ready lifecycle=false hides only archive segments, still sends buyer/date search, and still allows annotations', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '按位能力商机' });
    const fixture = fixtureTransport({
      listItems: [item],
      onRequest: (request) => {
        if (request.path === '/v1/tenders/T-ACTIVE/annotations') return jsonResponse({ items: [], page: { hasMore: false } });
        if (request.path === '/v1/tenders/T-ACTIVE') return jsonResponse(item);
        return undefined;
      },
    });
    await mountSurface(fixture.transport, {
      capability: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: false, delta: false, annotations: true, writeIdempotency: true } },
    });
    expect(await screen.findByText('按位能力商机')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '已归档' })).toBeNull();
    expect(screen.getByTestId('lifecycle-disabled-note').textContent).toContain('当前平台不支持归档筛选');
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
    fireEvent.change(screen.getByLabelText('采购人'), { target: { value: '某采购人' } });
    fireEvent.change(screen.getByLabelText('截止日期从'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '按位' } });
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders' && request.query?.q === '按位')).toBe(true), { timeout: 3000 });
    const query = fixture.requests.find((request) => request.path === '/v1/tenders' && request.query?.q === '按位')!.query!;
    expect(query).toMatchObject({ q: '按位', buyer: '某采购人', deadlineFrom: '2026-12-01' });
    expect(query).not.toHaveProperty('archiveState');
    fireEvent.click(await screen.findByText('按位能力商机'));
    await screen.findByRole('heading', { name: '按位能力商机' });
    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    expect(await screen.findByTestId('team-annotations-heading')).toBeTruthy();
    await waitFor(() => expect(fixture.requests.some((request) => request.path.endsWith('/annotations'))).toBe(true));
  }, 25_000);

  it('B2 ready annotations=false hides the team annotation reader; delta=false/writeIdempotency=false issue no delta/sync', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '禁批注商机' });
    const fixture = fixtureTransport({
      listItems: [item],
      onRequest: (request) => {
        if (request.path === '/v1/tenders/T-ACTIVE') return jsonResponse(item);
        if (request.path.endsWith('/annotations')) return jsonResponse({ items: [], page: { hasMore: false } });
        return undefined;
      },
    });
    const { localActionMock } = await mountSurface(fixture.transport, {
      capability: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: false, annotations: false, writeIdempotency: false } },
    });
    expect(await screen.findByText('禁批注商机')).toBeTruthy();
    fireEvent.click(screen.getByText('禁批注商机'));
    await screen.findByRole('heading', { name: '禁批注商机' });
    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fixture.requests.some((request) => request.path.endsWith('/annotations'))).toBe(false);
    expect(screen.queryByTestId('team-annotations')).toBeNull();
    expect(fixture.requests.some((request) => request.path === '/v1/tenders/delta')).toBe(false);
    expect(localActionMock.mock.calls.some((call) => call[1] === 'radar.lifecycle.sync')).toBe(false);
  }, 20_000);

  it('B3 band_reject event never shows 内容已下线; row shows matching-reject copy and removed bar increments', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '降档商机' });
    let removedItems: RemovedRow[] = [];
    const fixture = fixtureTransport({
      listItems: [item],
      onRequest: (request) => {
        if (request.path === '/v1/tenders/T-ACTIVE') return jsonResponse(item);
        if (request.path.endsWith('/annotations')) return jsonResponse({ items: [], page: { hasMore: false } });
        return undefined;
      },
    });
    const { localActionMock, sparkii } = await mountSurface(fixture.transport, {
      overrides: { 'radar.lifecycle.removed.list': () => ({ items: removedItems }) },
    });
    fireEvent.click(await screen.findByText('降档商机'));
    await screen.findByRole('heading', { name: '降档商机' });
    removedItems = [{ id: 'T-ACTIVE', reason: 'band_reject', lastTitle: '降档商机', removedAt: Date.now(), acknowledged: false }];
    act(() => { sparkii.emit('radar-cache-changed', { reason: 'tender-removed', tenderId: 'T-ACTIVE', removedReason: 'band_reject' }); });
    expect(screen.queryByTestId('detail-removed-panel')).toBeNull();
    expect(screen.queryByText('内容已下线')).toBeNull();
    expect(screen.getByRole('heading', { name: '降档商机' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条公告因匹配度已移出默认列表'));
    expect(screen.getByTestId('removed-bar').textContent).not.toContain('已删除或不可见');
    expect(screen.getByTestId('row-removed-T-ACTIVE').textContent).toBe('已移出默认列表（匹配度） · 不可再操作');
    expect(screen.getByTestId('row-removed-T-ACTIVE').textContent).not.toContain('已删除');
    expect(screen.getByTestId('row-removed-status-T-ACTIVE').textContent).toBe('已移出列表');
    expect(screen.getByTestId('tender-row-T-ACTIVE').textContent).not.toContain('已删除');
    expect(localActionMock.mock.calls.some((call) => call[1] === 'radar.lifecycle.forbidden')).toBe(false);
  }, 20_000);

  it('B3 archived/unarchived events move window direction without offline page; deleted event shows 内容已下线', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '窗口商机' });
    const fixture = fixtureTransport({
      listItems: [item],
      onRequest: (request) => {
        if (request.path === '/v1/tenders/T-ACTIVE') return jsonResponse(item);
        if (request.path.endsWith('/annotations')) return jsonResponse({ items: [], page: { hasMore: false } });
        return undefined;
      },
    });
    const { sparkii, localActionMock } = await mountSurface(fixture.transport);
    fireEvent.click(await screen.findByText('窗口商机'));
    await screen.findByRole('heading', { name: '窗口商机' });
    act(() => { sparkii.emit('radar-cache-changed', { reason: 'tender-removed', tenderId: 'T-ACTIVE', removedReason: 'archived' }); });
    expect(screen.queryByTestId('detail-removed-panel')).toBeNull();
    act(() => { sparkii.emit('radar-cache-changed', { reason: 'tender-removed', tenderId: 'T-ACTIVE', removedReason: 'unarchived' }); });
    expect(screen.queryByTestId('detail-removed-panel')).toBeNull();
    expect(localActionMock.mock.calls.some((call) => call[1] === 'attachment.clear-tender')).toBe(false);
    act(() => { sparkii.emit('radar-cache-changed', { reason: 'tender-removed', tenderId: 'T-ACTIVE', removedReason: 'deleted' }); });
    const panel = await screen.findByTestId('detail-removed-panel');
    expect(panel.textContent).toContain('内容已下线');
    expect(panel.textContent).toContain('这条商机已从平台删除，无法继续查看或操作');
  }, 20_000);

  it('B4 detail 404 with existing excluded tombstone shows excluded copy and preserves excluded overlay; unknown-id 404 stays neutral with no removed row', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '排除商机' });
    const fixture = fixtureTransport({ listItems: [item], detailStatus: 404 });
    await mountSurface(fixture.transport, {
      overrides: {
        'radar.lifecycle.removed.list': () => ({ items: [{ id: 'T-ACTIVE', reason: 'excluded', lastTitle: '排除商机', removedAt: Date.now(), acknowledged: false }] }),
        'radar.lifecycle.removed.record': () => ({ recorded: false, reason: 'excluded', existing: true }),
      },
    });
    fireEvent.click(await screen.findByText('排除商机'));
    const panel = await screen.findByTestId('detail-removed-panel');
    expect(panel.textContent).toContain('内容已下线');
    expect(panel.textContent).toContain('平台已将这条商机排除，不再对桌面可见。');
    expect(panel.textContent).not.toContain('从平台删除');
    fireEvent.click(within(panel).getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条公告已删除或不可见'));
    expect(screen.getByTestId('row-removed-T-ACTIVE').textContent).toBe('平台不可见 · 不可再操作');
    cleanup();

    const item2 = teamTender({ id: 'T-ACTIVE', title: '未知商机' });
    delete (item2 as { revision?: number }).revision;
    const fixture2 = fixtureTransport({ listItems: [item2], detailStatus: 404 });
    const mounted2 = await mountSurface(fixture2.transport, {
      overrides: { 'radar.lifecycle.removed.record': () => ({ recorded: false, reason: null }) },
    });
    fireEvent.click(await screen.findByText('未知商机'));
    const neutral = await screen.findByTestId('detail-removed-panel');
    expect(neutral.textContent).toContain('内容不可用');
    expect(neutral.textContent).toContain('平台已不提供这条商机（已删除或不可见）');
    expect(screen.queryByTestId('removed-bar')).toBeNull();
    const noRevCall = mounted2.localActionMock.mock.calls.find((call) => call[1] === 'radar.lifecycle.removed.record');
    expect(noRevCall?.[2]).toMatchObject({ id: 'T-ACTIVE', reason: 'unknown' });
    expect(noRevCall?.[2]).not.toHaveProperty('revision');
    fireEvent.click(within(neutral).getByRole('button', { name: '返回列表' }));
    expect(screen.queryByTestId('row-removed-T-ACTIVE')).toBeNull();
  }, 25_000);

  it('B6 search result detail 403 clears all team UI/search state, resets search, and keeps local manual row', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '搜索403商机' });
    const fixture = fixtureTransport({
      listItems: [item],
      detailStatus: 403,
      listResponse: (request) => request.query?.q === '搜索'
        ? jsonResponse({ items: [item], page: { hasMore: false } })
        : undefined,
    });
    const { localActionMock } = await mountSurface(fixture.transport, {
      setup: async (store) => { await store.addManual(privateItem() as never, {}); },
    });
    await screen.findByText('搜索403商机');
    expect(screen.getByText('本机手动商机')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '搜索' } });
    await waitFor(() => expect(screen.queryByText('本机手动商机')).toBeNull());
    fireEvent.click(await screen.findByText('搜索403商机'));
    const panel = await screen.findByTestId('detail-forbidden-panel');
    expect(panel.textContent).toContain('无权查看这条商机');
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'FORBIDDEN' })));
    fireEvent.click(within(panel).getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(screen.getByText('本机手动商机')).toBeTruthy());
    expect(screen.queryByText('搜索403商机')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
  }, 20_000);

  it('B6 search 加载更多 403 triggers forbidden cleanup once (no retry), clears search results and shows forbidden state', async () => {
    const first = teamTender({ id: 'T-S1', title: '分页结果一' });
    const fixture = fixtureTransport({
      listItems: [first],
      listResponse: (request) => {
        if (request.query?.q !== '分页') return undefined;
        if (request.query?.cursor === 'o:50') return jsonResponse({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403);
        return jsonResponse({ items: [first], page: { hasMore: true, cursor: 'o:50' } });
      },
    });
    const { localActionMock } = await mountSurface(fixture.transport);
    await screen.findByText('分页结果一');
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '分页' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy(), { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    const card = await screen.findByTestId('radar-forbidden-card');
    expect(card.textContent).toContain('当前账号无权查看团队商机');
    expect(card.textContent).toContain('你的本机商机仍可使用');
    expect(card.textContent).not.toContain('重试');
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'FORBIDDEN' })));
    await new Promise((resolve) => setTimeout(resolve, 60));
    const pageRequests = fixture.requests.filter((request) => request.path === '/v1/tenders' && request.query?.q === '分页');
    expect(pageRequests).toHaveLength(2);
    expect(pageRequests[1]?.query?.cursor).toBe('o:50');
    expect(screen.queryByText('分页结果一')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    expect(localActionMock.mock.calls.filter((call) => call[1] === 'radar.lifecycle.forbidden')).toHaveLength(1);
  }, 20_000);

  it('B6 annotations GET 403 enters forbidden panel, clears team UI, and calls forbidden once with original code', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '批注403商机' });
    const fixture = fixtureTransport({
      listItems: [item],
      onRequest: (request) => {
        if (request.path === '/v1/tenders/T-ACTIVE') return jsonResponse(item);
        if (request.path === '/v1/tenders/T-ACTIVE/annotations') return jsonResponse({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403);
        return undefined;
      },
    });
    const { localActionMock } = await mountSurface(fixture.transport);
    fireEvent.click(await screen.findByText('批注403商机'));
    await screen.findByRole('heading', { name: '批注403商机' });
    fireEvent.click(screen.getByRole('tab', { name: /我的补充/ }));
    const panel = await screen.findByTestId('detail-forbidden-panel');
    expect(panel.textContent).toContain('无权查看这条商机');
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'FORBIDDEN' })));
    fireEvent.click(within(panel).getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(screen.queryByText('批注403商机')).toBeNull());
  }, 20_000);

  it('B7 search ignores stale local band/urgent/local status filters, disables sort, sends scope=mine, and paginates offset cursor o:50', async () => {
    const strong = teamTender({ id: 'T-S1', title: '医院强匹配', score: { type: 'quick', total: 90, band: 'strong', confidence: 'high', dimensions: [], reasons: [], risks: [], blockers: [], rubricVersion: 'r', modelVersion: 'm' } as never });
    const watch = teamTender({ id: 'T-S2', title: '医院观察中', deadline: '2099-12-31', score: { type: 'quick', total: 55, band: 'watch', confidence: 'high', dimensions: [], reasons: [], risks: [], blockers: [], rubricVersion: 'r', modelVersion: 'm' } as never });
    const third = teamTender({ id: 'T-S3', title: '医院第三页' });
    const fixture = fixtureTransport({
      listItems: [strong],
      listResponse: (request) => {
        if (request.query?.q !== '医院') return undefined;
        if (request.query?.cursor === 'o:50') return jsonResponse({ items: [third], page: { hasMore: false } });
        return jsonResponse({ items: [strong, watch], page: { hasMore: true, cursor: 'o:50' } });
      },
    });
    const { localActionMock } = await mountSurface(fixture.transport, {
      setup: async (store) => { await store.addManual(privateItem() as never, {}); },
    });
    await screen.findByText('医院强匹配');
    // Set all local-only filters that would normally hide server rows.
    fireEvent.click(screen.getByRole('button', { name: '我的' }));
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
    fireEvent.change(screen.getByLabelText('状态筛选'), { target: { value: 'viewed' } });
    fireEvent.change(screen.getByLabelText('匹配度筛选'), { target: { value: 'strong' } });
    fireEvent.click(screen.getByLabelText('仅紧急'));
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '医院' } });
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders' && request.query?.q === '医院')).toBe(true), { timeout: 3000 });
    await waitFor(() => expect(screen.getByText('医院观察中')).toBeTruthy());
    expect(screen.getByText('医院强匹配')).toBeTruthy();
    expect(screen.queryByText('本机手动商机')).toBeNull();
    const first = fixture.requests.find((request) => request.path === '/v1/tenders' && request.query?.q === '医院')!;
    expect(first.query).toMatchObject({ q: '医院', archiveState: 'active', scope: 'mine', limit: 50 });
    expect(first.query).not.toHaveProperty('band');
    expect(first.query).not.toHaveProperty('urgent');
    expect(first.query).not.toHaveProperty('status');
    expect((screen.getByLabelText('招标公告排序') as HTMLSelectElement).disabled).toBe(true);
    // Offset continuation carries the opaque o:50 cursor without mixing families.
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(fixture.requests.some((request) => request.path === '/v1/tenders' && request.query?.q === '医院' && request.query?.cursor === 'o:50')).toBe(true), { timeout: 3000 });
    expect(await screen.findByText('医院第三页')).toBeTruthy();
    const second = fixture.requests.find((request) => request.path === '/v1/tenders' && request.query?.q === '医院' && request.query?.cursor === 'o:50')!;
    expect(second.query).toMatchObject({ archiveState: 'active', scope: 'mine', cursor: 'o:50', limit: 50 });
    expect(second.query).not.toHaveProperty('syncToken');
    expect(fixture.requests.some((request) => request.path === '/v1/tenders/delta')).toBe(false);
    expect(localActionMock.mock.calls.some((call) => call[1] === 'radar.lifecycle.sync')).toBe(false);
  }, 25_000);

  it('B8 surface: archived unscored Fit retry click sends zero non-GET requests', async () => {
    const archived = archivedTender({ score: undefined, scoreUnavailable: { code: 'failed', reason: '评分失败', retryable: true }, hasDetail: false, analysisSummary: undefined });
    const fixture = fixtureTransport({ listItems: [archived], detailItem: archived });
    await mountSurface(fixture.transport);
    await screen.findByRole('heading', { level: 1, name: '招标公告' });
    fireEvent.click(await screen.findByRole('button', { name: '已归档' }));
    fireEvent.click(await screen.findByText('归档商机'));
    await screen.findByRole('heading', { name: '归档商机' });
    const retry = screen.getByTestId('fit-generate-retry') as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    fireEvent.click(retry);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fixture.requests.filter((request) => request.method !== 'GET')).toHaveLength(0);
  }, 20_000);

  it('B9 loadMore failure stays as a persistent closeable error card (never a success toast) beyond 6s', async () => {
    const first = teamTender({ id: 'T-ACTIVE', title: '分页失败首页' });
    const fixture = fixtureTransport({
      listItems: [first],
      listResponse: (request) => request.query?.cursor === 'next'
        ? jsonResponse({ error: { code: 'VALIDATION_ERROR', message: '加载失败' } }, 400)
        : jsonResponse({ items: [first], page: { hasMore: true, cursor: 'next' } }),
    });
    await mountSurface(fixture.transport);
    expect(await screen.findByText('分页失败首页')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    const card = await screen.findByTestId('radar-error-card');
    expect(card.textContent).toContain('加载更多失败');
    expect(within(card).getByRole('button', { name: '关闭' })).toBeTruthy();
    expect(screen.queryByTestId('notice-toast')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 6100));
    expect(screen.getByTestId('radar-error-card')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '关闭' }));
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
  }, 25_000);

  it('⑤ delta=true sync failure uses real coordinator shape: cached team rows kept, human copy (never offline_stale raw enum), offline slot, closable card', async () => {
    const cached = teamTender({ id: 'T-ACTIVE', title: '同步缓存团队商机' });
    let failSync = false;
    const fixture = fixtureTransport({ listItems: [cached] });
    const { localActionMock } = await mountSurface(fixture.transport, {
      capability: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } },
      overrides: {
        'radar.lifecycle.sync': () => failSync
          ? {
            ok: false, status: 'offline_stale', epoch: 2, lastSyncedAt: null, errorCode: 'SERVICE_UNAVAILABLE',
            statusView: { epoch: 2, status: 'offline_stale', lastSyncedAt: null, errorCode: 'SERVICE_UNAVAILABLE' },
          }
          : { ok: true, status: 'synced', epoch: 1, lastSyncedAt: Date.now(), errorCode: null, pages: 1, itemsAccepted: 1 },
        'radar.lifecycle.snapshot': () => ({
          accountState: 'confirmed',
          rows: [{ payload: cached }],
          syncState: { syncToken: 'token-1', rebuilding: 0, lastSyncedAt: Date.now() },
        }),
      },
    });
    expect(await screen.findByText('同步缓存团队商机')).toBeTruthy();
    expect(fixture.requests.some((request) => request.path === '/v1/tenders')).toBe(false);
    failSync = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    const card = await screen.findByTestId('radar-error-card');
    expect(card.textContent).toContain('同步失败');
    expect(card.textContent).toContain('平台服务出错');
    expect(card.textContent).toContain('SERVICE_UNAVAILABLE');
    expect(card.textContent).toContain('平台服务暂时不可用');
    expect(card.textContent).not.toContain('无法连接招标雷达');
    expect(card.textContent).not.toContain('offline_stale');
    expect(screen.getByText('同步缓存团队商机')).toBeTruthy();
    expect(screen.getByTestId('radar-offline-slot').textContent).toContain('当前离线，显示最近可用的团队数据');
    expect(within(card).getByRole('button', { name: '关闭' })).toBeTruthy();
    expect(localActionMock.mock.calls.filter((call) => call[1] === 'radar.lifecycle.sync')).toHaveLength(2);
    expect(fixture.requests.some((request) => request.path === '/v1/tenders')).toBe(false);
  }, 20_000);

  it('B4 coordinator forbidden result preserves ACCESS_DISABLED and never falls back to GET /v1/tenders', async () => {
    const cached = teamTender({ id: 'T-ACTIVE', title: '权限收回缓存商机' });
    const fixture = fixtureTransport({ listItems: [cached] });
    const { localActionMock } = await mountSurface(fixture.transport, {
      capability: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } },
      setup: async (store) => { await store.addManual(privateItem() as never, {}); },
      overrides: {
        'radar.lifecycle.sync': () => ({
          ok: false, status: 'forbidden', epoch: 1, lastSyncedAt: null, errorCode: 'ACCESS_DISABLED',
          statusView: { epoch: 1, status: 'forbidden', lastSyncedAt: null, errorCode: 'ACCESS_DISABLED' },
        }),
        'radar.lifecycle.snapshot': () => ({ accountState: 'confirmed', rows: [{ payload: cached }], syncState: null }),
      },
    });
    const card = await screen.findByTestId('radar-forbidden-card');
    expect(card.textContent).toContain('当前账号无权查看团队商机');
    expect(card.textContent).toContain('你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。');
    expect(card.textContent).not.toContain('无法连接招标雷达');
    expect(within(card).getByRole('button', { name: '重新检查' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
    expect(screen.queryByText('权限收回缓存商机')).toBeNull();
    expect(await screen.findByText('本机手动商机')).toBeTruthy();
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'ACCESS_DISABLED' })));
    expect(fixture.requests.some((request) => request.path === '/v1/tenders')).toBe(false);
  }, 20_000);

  it('B4 skipped forbidden uses forbidden branch (no fallback), skipped backoff keeps cached rows offline (no fallback)', async () => {
    const cached = teamTender({ id: 'T-ACTIVE', title: '回退检查缓存商机' });
    const fixture = fixtureTransport({ listItems: [cached] });
    const { localActionMock, sparkii } = await mountSurface(fixture.transport, {
      capability: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } },
      overrides: {
        'radar.lifecycle.sync': () => ({
          ok: false, status: 'forbidden', epoch: 1, lastSyncedAt: null, errorCode: 'ACCESS_DISABLED', skipped: 'forbidden',
        }),
        'radar.lifecycle.snapshot': () => ({ accountState: 'confirmed', rows: [{ payload: cached }], syncState: null }),
      },
    });
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'ACCESS_DISABLED' })));
    expect(fixture.requests.some((request) => request.path === '/v1/tenders')).toBe(false);
    expect(screen.queryByText('回退检查缓存商机')).toBeNull();
    cleanup();

    const fixture2 = fixtureTransport({ listItems: [cached] });
    await mountSurface(fixture2.transport, {
      capability: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } },
      overrides: {
        'radar.lifecycle.sync': () => ({
          ok: false, status: 'offline_stale', epoch: 1, lastSyncedAt: null, errorCode: 'SERVICE_UNAVAILABLE', skipped: 'backoff',
          statusView: { epoch: 1, status: 'offline_stale', lastSyncedAt: null, errorCode: 'SERVICE_UNAVAILABLE' },
        }),
        'radar.lifecycle.snapshot': () => ({ accountState: 'confirmed', rows: [{ payload: cached }], syncState: null }),
      },
    });
    expect(await screen.findByText('回退检查缓存商机')).toBeTruthy();
    const card = await screen.findByTestId('radar-error-card');
    expect(card.textContent).toContain('同步失败');
    expect(card.textContent).toContain('平台服务出错');
    expect(card.textContent).toContain('平台服务暂时不可用');
    expect(card.textContent).not.toContain('无法连接招标雷达');
    expect(card.textContent).not.toContain('offline_stale');
    expect(fixture2.requests.some((request) => request.path === '/v1/tenders')).toBe(false);
    // Avoid unused variable if future refactors remove one branch.
    expect(sparkii).toBeTruthy();
  }, 25_000);

  it('B3/B6 refreshConflictLatest GET 403 enters forbidden cleanup once, clears conflict, and shows forbidden panel', async () => {
    const archived = archivedTender();
    let forbidDetail = false;
    const fixture = fixtureTransport({
      listItems: [archived], detailItem: archived,
      statusPost: () => jsonResponse({ error: { code: 'REVISION_CONFLICT', message: '冲突' } }, 409),
      onRequest: (request) => {
        if (forbidDetail && request.path === '/v1/tenders/T-ARCH' && request.method === 'GET') {
          return jsonResponse({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403);
        }
        return undefined;
      },
    });
    const { localActionMock } = await mountSurface(fixture.transport);
    await screen.findByRole('heading', { level: 1, name: '招标公告' });
    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    fireEvent.click(await screen.findByText('归档商机'));
    await screen.findByRole('heading', { name: '归档商机' });
    await waitFor(() => expect(screen.getByTestId('archive-banner')).toBeTruthy());
    fireEvent.change(screen.getByRole('combobox', { name: '商机状态' }), { target: { value: 'won' } });
    const dialog = await screen.findByRole('dialog', { name: '回填中标结果' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认回填' }));
    await screen.findByTestId('radar-conflict-card');
    forbidDetail = true;
    const detailGetsBefore = fixture.requests.filter((request) => request.path === '/v1/tenders/T-ARCH' && request.method === 'GET').length;
    fireEvent.click(screen.getByTestId('conflict-refresh'));
    const panel = await screen.findByTestId('detail-forbidden-panel');
    expect(panel.textContent).toContain('无权查看这条商机');
    expect(screen.queryByTestId('radar-conflict-card')).toBeNull();
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'FORBIDDEN' })));
    expect(fixture.requests.filter((request) => request.path === '/v1/tenders/T-ARCH' && request.method === 'GET')).toHaveLength(detailGetsBefore + 1);
    expect(fixture.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/status'))).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(localActionMock.mock.calls.filter((call) => call[1] === 'radar.lifecycle.forbidden')).toHaveLength(1);
  }, 25_000);

  it('B6 coordinator forbidden events (read-forbidden / permission-revoked / sync-status forbidden) show list forbidden state with copy, 重新检查 button, manual rows usable, no retry', async () => {
    for (const event of [
      { reason: 'read-forbidden', code: 'FORBIDDEN' },
      { reason: 'permission-revoked', errorCode: 'ACCESS_DISABLED' },
      { reason: 'sync-status', status: 'forbidden', errorCode: 'ACCESS_DISABLED', sync: { status: 'forbidden', errorCode: 'ACCESS_DISABLED' } },
    ]) {
      cleanup();
      const team = teamTender({ id: 'T-ACTIVE', title: '事件清场团队商机' });
      const fixture = fixtureTransport({ listItems: [team] });
      const { localActionMock, sparkii } = await mountSurface(fixture.transport, {
        setup: async (store) => { await store.addManual(privateItem() as never, {}); },
      });
      await screen.findByText('事件清场团队商机');
      expect(screen.getByText('本机手动商机')).toBeTruthy();
      act(() => { sparkii.emit('radar-cache-changed', event); });
      await waitFor(() => expect(screen.queryByText('事件清场团队商机')).toBeNull());
      const card = screen.getByTestId('radar-forbidden-card');
      expect(card.textContent).toContain('当前账号无权查看团队商机');
      expect(card.textContent).toContain('你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。');
      expect(within(card).getByRole('button', { name: '重新检查' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
      expect(screen.queryByTestId('radar-error-card')).toBeNull();
      expect(await screen.findByText('本机手动商机')).toBeTruthy();
      // Manual row stays usable: it opens local detail with zero network requests.
      fireEvent.click(screen.getByTestId('tender-row-M-1'));
      await screen.findByRole('heading', { name: '本机手动商机' });
      fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
      const listGetsBefore = fixture.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders').length;
      fireEvent.click(screen.getByTestId('radar-forbidden-recheck'));
      await waitFor(() => expect(fixture.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders')).toHaveLength(listGetsBefore + 1));
      expect(await screen.findByText('本机手动商机')).toBeTruthy();
      expect(localActionMock.mock.calls.some((call) => call[1] === 'radar.lifecycle.forbidden')).toBe(false);
    }
  }, 35_000);

  it('BLOCK1 load 403 (non-event legacy list GET) shows same list forbidden copy + 重新检查 + manual row; recheck triggers one request', async () => {
    const fixture = fixtureTransport({
      listResponse: (request) => request.path === '/v1/tenders' ? jsonResponse({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403) : undefined,
    });
    const { localActionMock } = await mountSurface(fixture.transport, {
      setup: async (store) => { await store.addManual(privateItem() as never, {}); },
    });
    const card = await screen.findByTestId('radar-forbidden-card');
    expect(card.textContent).toContain('当前账号无权查看团队商机');
    expect(card.textContent).toContain('你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。');
    expect(within(card).getByRole('button', { name: '重新检查' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
    expect(await screen.findByText('本机手动商机')).toBeTruthy();
    await waitFor(() => expect(localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'FORBIDDEN' })));
    const getsBefore = fixture.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders').length;
    fireEvent.click(within(card).getByRole('button', { name: '重新检查' }));
    await waitFor(() => expect(fixture.requests.filter((request) => request.method === 'GET' && request.path === '/v1/tenders')).toHaveLength(getsBefore + 1));
    expect(await screen.findByTestId('radar-forbidden-card')).toBeTruthy();
    expect(screen.getByText('本机手动商机')).toBeTruthy();
  }, 25_000);
});

function installRealConnector(fixture: ReturnType<typeof fixtureTransport>, disabled: (request: TenderRadarTransportRequest) => boolean) {
  const api = (window as unknown as { sparkii: { connectorRequest?: ReturnType<typeof vi.fn>; connectorCancel?: ReturnType<typeof vi.fn> } }).sparkii;
  const disabledRequests: Array<{ method: string; path: string; query?: Record<string, unknown> }> = [];
  api.connectorCancel = vi.fn(async () => ({ ok: true }));
  api.connectorRequest = vi.fn(async (_service: string, req: TenderRadarTransportRequest & { signalId?: string; action?: string }) => {
    const { signalId: _signalId, action: _action, ...wire } = req;
    if (disabled(wire as TenderRadarTransportRequest)) {
      disabledRequests.push({ method: wire.method, path: wire.path, ...(wire.query ? { query: { ...wire.query } } : {}) });
      return { ok: false, status: 403, error: { code: 'PLATFORM_ACCESS_DISABLED', message: '该部署未开放客户端接入', status: 403 } };
    }
    const res = await fixture.transport.request(wire as TenderRadarTransportRequest);
    if (res.status >= 400) {
      const data = res.data as { error?: { code?: string; message?: string; current?: unknown } } | undefined;
      return {
        ok: false, status: res.status,
        error: { code: data?.error?.code ?? 'HTTP_ERROR', message: data?.error?.message ?? 'error', status: res.status, ...(data?.error?.current !== undefined ? { current: data.error.current } : {}) },
      };
    }
    return { ok: true, status: res.status, headers: res.headers ?? {}, data: res.data };
  });
  return { disabledRequests };
}

async function mountRealConnectorSurface(
  fixture: ReturnType<typeof fixtureTransport>,
  opts: {
    capability?: unknown;
    overrides?: Record<string, ((args: Record<string, unknown>) => unknown) | unknown>;
    setup?: (store: PersonalStore) => Promise<void>;
    disabled: (request: TenderRadarTransportRequest) => boolean;
  },
) {
  const { store, localActionMock } = memoryStore();
  if (opts.setup) await opts.setup(store);
  wireRadarActions(localActionMock, opts.capability === undefined ? READY_CAPABILITY : opts.capability, opts.overrides);
  const sparkii = mockWindow(localActionMock);
  const { disabledRequests } = installRealConnector(fixture, opts.disabled);
  renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, new ConnectorTransport(sparkii))} personalStore={store} />);
  return { store, localActionMock, sparkii, disabledRequests };
}

describe('M1 real ConnectorTransport PLATFORM_ACCESS_DISABLED/403 read path', () => {
  beforeEach(() => { installMemoryStorage(); });

  it('list GET PLATFORM_ACCESS_DISABLED/403 clears team rows, keeps manual, no offline, calls forbidden cleanup with ACCESS_DISABLED', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '无权列表商机' });
    const fixture = fixtureTransport({ listItems: [item] });
    let forbid = false;
    const mounted = await mountRealConnectorSurface(fixture, {
      setup: async (store) => { await store.addManual(privateItem() as never, {}); },
      disabled: (request) => forbid && request.method === 'GET' && request.path === '/v1/tenders',
    });
    expect(await screen.findByText('无权列表商机')).toBeTruthy();
    expect(screen.getByText('本机手动商机')).toBeTruthy();
    forbid = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    const card = await screen.findByTestId('radar-forbidden-card');
    expect(card.textContent).toContain('当前账号无权查看团队商机');
    expect(screen.queryByText('无权列表商机')).toBeNull();
    expect(screen.getByText('本机手动商机')).toBeTruthy();
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
    expect(screen.queryByText(/当前离线/)).toBeNull();
    await waitFor(() => expect(mounted.localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'ACCESS_DISABLED' })));
    expect(mounted.localActionMock.mock.calls.filter((call) => call[1] === 'radar.lifecycle.forbidden')).toHaveLength(1);
  }, 25_000);

  it('search GET PLATFORM_ACCESS_DISABLED/403 clears search/team rows, keeps manual, no offline, calls forbidden cleanup', async () => {
    const item = teamTender({ id: 'T-ACTIVE', title: '搜索403商机' });
    const fixture = fixtureTransport({
      listItems: [item],
      listResponse: (request) => request.query?.q === '禁用' ? jsonResponse({ error: { code: 'FORBIDDEN', message: 'x' } }, 403) : undefined,
    });
    const mounted = await mountRealConnectorSurface(fixture, {
      setup: async (store) => { await store.addManual(privateItem() as never, {}); },
      disabled: (request) => request.method === 'GET' && request.path === '/v1/tenders' && request.query?.q === '禁用',
    });
    expect(await screen.findByText('搜索403商机')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '禁用' } });
    const card = await screen.findByTestId('radar-forbidden-card', undefined, { timeout: 3000 });
    expect(card.textContent).toContain('当前账号无权查看团队商机');
    expect(screen.queryByText('搜索403商机')).toBeNull();
    expect(await screen.findByText('本机手动商机')).toBeTruthy();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
    expect(screen.queryByText(/当前离线/)).toBeNull();
    await waitFor(() => expect(mounted.localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'ACCESS_DISABLED' })));
  }, 25_000);

  it('list loadMore PLATFORM_ACCESS_DISABLED/403 clears team rows, keeps manual, no offline, calls forbidden cleanup', async () => {
    const first = teamTender({ id: 'T-1', title: '第一页商机' });
    const fixture = fixtureTransport({
      listItems: [first],
      listResponse: (request) => request.query?.cursor === 'o:50' ? undefined : jsonResponse({ items: [first], page: { hasMore: true, cursor: 'o:50' } }),
    });
    const mounted = await mountRealConnectorSurface(fixture, {
      setup: async (store) => { await store.addManual(privateItem() as never, {}); },
      disabled: (request) => request.method === 'GET' && request.path === '/v1/tenders' && request.query?.cursor === 'o:50',
    });
    expect(await screen.findByText('第一页商机')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    const card = await screen.findByTestId('radar-forbidden-card');
    expect(card.textContent).toContain('当前账号无权查看团队商机');
    expect(screen.queryByText('第一页商机')).toBeNull();
    expect(await screen.findByText('本机手动商机')).toBeTruthy();
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
    expect(screen.queryByText(/当前离线/)).toBeNull();
    await waitFor(() => expect(mounted.localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'ACCESS_DISABLED' })));
  }, 25_000);

  it('search loadMore PLATFORM_ACCESS_DISABLED/403 clears search results, keeps manual, no offline, calls forbidden cleanup', async () => {
    const first = teamTender({ id: 'T-S1', title: '分页结果一' });
    const fixture = fixtureTransport({
      listItems: [first],
      listResponse: (request) => {
        if (request.query?.q !== '分页') return undefined;
        if (request.query?.cursor === 'o:50') return undefined;
        return jsonResponse({ items: [first], page: { hasMore: true, cursor: 'o:50' } });
      },
    });
    const mounted = await mountRealConnectorSurface(fixture, {
      setup: async (store) => { await store.addManual(privateItem() as never, {}); },
      disabled: (request) => request.method === 'GET' && request.path === '/v1/tenders' && request.query?.q === '分页' && request.query?.cursor === 'o:50',
    });
    await screen.findByText('分页结果一');
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '分页' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy(), { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    const card = await screen.findByTestId('radar-forbidden-card');
    expect(card.textContent).toContain('当前账号无权查看团队商机');
    expect(screen.queryByText('分页结果一')).toBeNull();
    expect(await screen.findByText('本机手动商机')).toBeTruthy();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    expect(screen.queryByTestId('radar-error-card')).toBeNull();
    expect(screen.queryByText(/当前离线/)).toBeNull();
    await waitFor(() => expect(mounted.localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.forbidden', expect.objectContaining({ code: 'ACCESS_DISABLED' })));
  }, 25_000);
});

async function mountLifecycleSurface(
  fixture: ReturnType<typeof fixtureTransport>,
  opts: {
    capability?: unknown;
    overrides?: Record<string, ((args: Record<string, unknown>) => unknown) | unknown>;
    setup?: (store: PersonalStore) => Promise<void>;
  } = {},
) {
  const base = mkdtempSync(join(tmpdir(), 'radar-p1-2-ui-'));
  const lifecycle = new RadarLifecycleService({ dataDir: base, now: () => 1000 });
  const resolution = { state: 'confirmed' as const, accountKey: 'user-A' };
  const { store, localActionMock } = memoryStore({
    radarLifecycle: lifecycle,
    platform: { resolveAccount: () => resolution, knowledgeConnection: () => null },
  });
  if (opts.setup) await opts.setup(store);
  const delegate = localActionMock.getMockImplementation()!;
  localActionMock.mockImplementation(async (service: string, action: string, args?: Record<string, unknown>) => {
    if (action === 'radar.capabilities.get') return { ok: true, data: opts.capability === undefined ? READY_CAPABILITY : opts.capability };
    if (opts.overrides && Object.prototype.hasOwnProperty.call(opts.overrides, action)) {
      const handler = opts.overrides[action];
      return { ok: true, data: typeof handler === 'function' ? (handler as (a: Record<string, unknown>) => unknown)(args ?? {}) : handler };
    }
    return delegate!(service, action, args);
  });
  const sparkii = mockWindow(localActionMock);
  renderSurface(<TenderRadarSurface {...props} radarApi={new RadarApi(sparkii, fixture.transport)} personalStore={store} />);
  return {
    base, lifecycle, store, localActionMock, sparkii,
    dispose() { lifecycle.close(); rmSync(base, { recursive: true, force: true }); },
  };
}

describe('M2 uncached search detail 404 tombstone semantics', () => {
  beforeEach(() => { installMemoryStorage(); });

  it('search uncached row rev12/title passes revision+title, writes deleted tombstone rev13, removed bar persists through refresh, stale rev12 upsert cannot revive', async () => {
    const uncached = teamTender({ id: 'S-uncached', title: '搜索未缓存', revision: 12 });
    const fixture = fixtureTransport({
      listItems: [],
      listResponse: (request) => request.query?.q === '未缓存' ? jsonResponse({ items: [uncached], page: { hasMore: false } }) : undefined,
      onRequest: (request) => request.path === '/v1/tenders/S-uncached' && request.method === 'GET'
        ? jsonResponse({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404)
        : undefined,
    });
    const mounted = await mountLifecycleSurface(fixture);
    try {
      await screen.findByText('还没有招标公告');
      fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '未缓存' } });
      fireEvent.click(await screen.findByText('搜索未缓存', undefined, { timeout: 1500 }));
      const panel = await screen.findByTestId('detail-removed-panel');
      expect(panel.textContent).toContain('内容已下线');
      expect(panel.textContent).toContain('这条商机已从平台删除');
      await waitFor(() => expect(mounted.localActionMock).toHaveBeenCalledWith('tender-radar', 'radar.lifecycle.removed.record', expect.objectContaining({
        id: 'S-uncached', reason: 'unknown', revision: 12, title: '搜索未缓存',
      })));
      expect(mounted.lifecycle.getTender('user-A', 'S-uncached')).toBeUndefined();
      expect(mounted.lifecycle.getRemoved('user-A', 'S-uncached')).toMatchObject({
        reason: 'deleted', revision: 13, lastTitle: '搜索未缓存',
      });
      fireEvent.click(within(panel).getByRole('button', { name: '返回列表' }));
      expect(await screen.findByTestId('removed-bar')).toBeTruthy();
      expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条公告已删除或不可见');
      fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
      await waitFor(() => expect(screen.queryByTestId('search-mode-note')).toBeNull());
      fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
      await waitFor(() => expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条公告已删除或不可见'));
      // stale list/delta re-upsert at rev12 cannot revive the removed row.
      mounted.lifecycle.upsertTenderFromList('user-A', { id: 'S-uncached', revision: 12, title: 'stale-revive', archiveState: 'active' });
      expect(mounted.lifecycle.getTender('user-A', 'S-uncached')).toBeUndefined();
      expect(mounted.lifecycle.getRemoved('user-A', 'S-uncached')).toMatchObject({ reason: 'deleted', revision: 13 });
      fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
      await waitFor(() => expect(screen.getByTestId('removed-bar').textContent).toContain('有 1 条公告已删除或不可见'));
      expect(screen.queryByText('stale-revive')).toBeNull();
    } finally {
      mounted.dispose();
    }
  }, 25_000);

  it('search uncached row without any revision passes no revision, writes no tombstone and shows no removed bar after refresh', async () => {
    const noRev = teamTender({ id: 'S-norev', title: '无版本搜索行' });
    delete (noRev as { revision?: number }).revision;
    const fixture = fixtureTransport({
      listItems: [],
      listResponse: (request) => request.query?.q === '无版本' ? jsonResponse({ items: [noRev], page: { hasMore: false } }) : undefined,
      onRequest: (request) => request.path === '/v1/tenders/S-norev' && request.method === 'GET'
        ? jsonResponse({ error: { code: 'NOT_FOUND', message: 'gone' } }, 404)
        : undefined,
    });
    const mounted = await mountLifecycleSurface(fixture);
    try {
      await screen.findByText('还没有招标公告');
      fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '无版本' } });
      fireEvent.click(await screen.findByText('无版本搜索行', undefined, { timeout: 1500 }));
      const panel = await screen.findByTestId('detail-removed-panel');
      expect(panel.textContent).toContain('内容不可用');
      expect(panel.textContent).toContain('平台已不提供这条商机（已删除或不可见）');
      const recordCall = mounted.localActionMock.mock.calls.find((call) => call[1] === 'radar.lifecycle.removed.record');
      expect(recordCall?.[2]).toMatchObject({ id: 'S-norev', reason: 'unknown', title: '无版本搜索行' });
      expect(recordCall?.[2]).not.toHaveProperty('revision');
      expect(mounted.lifecycle.getRemoved('user-A', 'S-norev')).toBeUndefined();
      expect(mounted.lifecycle.listRemoved('user-A')).toEqual([]);
      fireEvent.click(within(panel).getByRole('button', { name: '返回列表' }));
      expect(screen.queryByTestId('removed-bar')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
      await waitFor(() => expect(screen.queryByTestId('search-mode-note')).toBeNull());
      fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]!);
      await waitFor(() => expect(mounted.lifecycle.listRemoved('user-A')).toEqual([]));
      expect(screen.queryByTestId('removed-bar')).toBeNull();
      expect(screen.queryByText('无版本搜索行')).toBeNull();
    } finally {
      mounted.dispose();
    }
  }, 25_000);
});

describe('M3 lifecycle=false + delta=true gated UI', () => {
  beforeEach(() => { installMemoryStorage(); });

  it('ready lifecycle=false delta=true syncs, hides archived rows/segments/badges and detail archived chrome', async () => {
    const active = teamTender({ id: 'A-ACTIVE', title: '活跃按位商机' });
    const archived = archivedTender({ id: 'A-ARCH', title: '不应显示的归档商机' });
    const fixture = fixtureTransport({
      listItems: [],
      listResponse: (request) => request.query?.q === '归档'
        ? jsonResponse({ items: [archived], page: { hasMore: false } })
        : undefined,
    });
    const syncCalls: Array<Record<string, unknown>> = [];
    const mounted = await mountSurface(fixture.transport, {
      capability: { state: 'ready', legacy: false, confirmed: true, enabled: { lifecycle: false, delta: true, annotations: false, writeIdempotency: true } },
      overrides: {
        'radar.lifecycle.sync': (args) => { syncCalls.push(args); return { ok: true, status: 'synced' }; },
        'radar.lifecycle.snapshot': () => ({ accountState: 'confirmed', rows: [{ payload: active }, { payload: archived }], syncState: null }),
        'radar.lifecycle.removed.list': () => ({ items: [] }),
      },
    });
    expect(await screen.findByText('活跃按位商机')).toBeTruthy();
    expect(syncCalls).toHaveLength(1);
    expect(screen.queryByText('不应显示的归档商机')).toBeNull();
    expect(screen.queryByTestId('tender-row-A-ARCH')).toBeNull();
    expect(screen.queryByTestId('archived-badge-A-ARCH')).toBeNull();
    expect(screen.queryByTestId('archived-meta-A-ARCH')).toBeNull();
    expect(screen.queryByRole('button', { name: '已归档' })).toBeNull();
    expect(screen.getByTestId('lifecycle-disabled-note').textContent).toContain('当前平台不支持归档筛选');
    // Server search must also defensively hide archived rows when lifecycle=false.
    fireEvent.change(screen.getByLabelText('搜索招标公告'), { target: { value: '归档' } });
    await waitFor(() => expect(fixture.requests.some((request) => request.query?.q === '归档')).toBe(true), { timeout: 3000 });
    expect(screen.queryByText('不应显示的归档商机')).toBeNull();
    expect(screen.queryByTestId('archived-badge-A-ARCH')).toBeNull();
    expect(mounted.localActionMock.mock.calls.some((call) => call[1] === 'radar.lifecycle.sync')).toBe(true);
  }, 25_000);

  it('RadarDetail/RadarList lifecycleEnabled=false never render archived badge/banner/readonly/hint', () => {
    const archived = archivedTender({ id: 'A-ARCH' });
    const { unmount } = render(<RadarDetail
      item={archived} items={[archived]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} lifecycleEnabled={false}
    />);
    expect(screen.queryByTestId('detail-archived-badge')).toBeNull();
    expect(screen.queryByTestId('archive-banner')).toBeNull();
    expect(screen.queryByTestId('archived-readonly-note')).toBeNull();
    expect(screen.queryByTestId('archived-result-action-note')).toBeNull();
    expect(screen.queryByTestId('detail-archived-result-hint')).toBeNull();
    const claim = screen.getByTestId('claim-toggle') as HTMLButtonElement;
    expect(claim.disabled).toBe(false);
    expect(claim.textContent).not.toContain('已归档');
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    expect(screen.queryByTestId('attachment-archived-status')).toBeNull();
    unmount();

    render(<RadarList
      items={[archived]} filters={{ ...DEFAULT_FILTERS, archiveState: 'active' }} setFilters={vi.fn()}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
      lifecycleEnabled={false}
    />);
    expect(screen.queryByTestId('archived-badge-A-ARCH')).toBeNull();
    expect(screen.queryByTestId('archived-meta-A-ARCH')).toBeNull();
    expect(screen.getByTestId('tender-row-A-ARCH').getAttribute('data-archived')).toBeNull();
  });
});

describe('P1-7 closeout — fixed slots, forbidden empty state, search status chip, removed copy, subresource retry', () => {
  it('omits empty list and detail slots while non-empty slots keep fixed heights and stay visible', () => {
    const active = teamTender({ id: 'A1', title: '活跃商机' });
    const removed: RemovedRow[] = [{ id: 'gone-1', reason: 'deleted', lastTitle: '已删商机', removedAt: 1700000000000, acknowledged: false }];
    const { container, rerender } = render(<RadarList
      items={[active]} filters={DEFAULT_FILTERS} setFilters={vi.fn()}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
    />);
    // Normal healthy state: all four list slots are out of the DOM, so the heading is
    // immediately followed by the KPI grid (only .radar-heading's 16px margin-bottom remains).
    expect(screen.queryByTestId('radar-offline-slot')).toBeNull();
    expect(screen.queryByTestId('radar-alert-slot')).toBeNull();
    expect(screen.queryByTestId('radar-removed-slot')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    const heading = container.querySelector('.radar-heading');
    expect(heading?.nextElementSibling).toBe(container.querySelector('.kpi-grid'));
    rerender(<RadarList
      items={[active]} filters={DEFAULT_FILTERS} setFilters={vi.fn()}
      loading={false} error="同步失败：平台服务出错" offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
      removed={removed} onAcknowledgeRemoved={vi.fn()}
    />);
    // Error and pendingRemoved live in TWO separate fixed-height slots; neither grows the other.
    expect(container.querySelectorAll('.radar-alert-slot')).toHaveLength(1);
    expect(container.querySelectorAll('.radar-removed-slot')).toHaveLength(1);
    expect(screen.getByTestId('radar-alert-slot').style.height).toBe(`${RADAR_ALERT_SLOT_HEIGHT}px`);
    expect(getComputedStyle(screen.getByTestId('radar-alert-slot')).height).toBe(`${RADAR_ALERT_SLOT_HEIGHT}px`);
    expect(screen.getByTestId('radar-removed-slot').style.height).toBe(`${RADAR_REMOVED_SLOT_HEIGHT}px`);
    expect(getComputedStyle(screen.getByTestId('radar-removed-slot')).height).toBe(`${RADAR_REMOVED_SLOT_HEIGHT}px`);
    expect(screen.getByTestId('radar-error-card')).toBeTruthy();
    expect(screen.getByTestId('removed-bar')).toBeTruthy();
    expect(screen.queryByTestId('radar-offline-slot')).toBeNull();
    expect(screen.queryByTestId('search-mode-note')).toBeNull();
    cleanup();

    const actions = detailActions();
    const rendered = render(<RadarDetail
      item={active} items={[active]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    // Healthy detail: no empty 78px/92px/18px shells in the DOM, so FactStrip follows the header directly.
    expect(screen.queryByTestId('archive-slot')).toBeNull();
    expect(screen.queryByTestId('detail-alert-slot')).toBeNull();
    expect(screen.queryByTestId('detail-offline-slot')).toBeNull();
    expect(screen.queryByTestId('archive-banner')).toBeNull();
    const reportWrap = rendered.container.querySelector('.report-wrap');
    expect(reportWrap?.querySelector('.detail-header')?.nextElementSibling).toBe(screen.getByTestId('fact-strip'));
    const archived = archivedTender();
    rendered.rerender(<RadarDetail
      item={archived} items={[archived]} notes={[]} analysis={null} progress={null} busy={false} error="读取失败原因"
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    const archiveSlot = screen.getByTestId('archive-slot');
    const detailAlertSlot = screen.getByTestId('detail-alert-slot');
    expect(archiveSlot.getAttribute('data-empty')).toBe('false');
    expect(detailAlertSlot.getAttribute('data-empty')).toBe('false');
    expect(archiveSlot.style.height).toBe(`${ARCHIVE_SLOT_HEIGHT}px`);
    expect(detailAlertSlot.style.height).toBe(`${DETAIL_ALERT_SLOT_HEIGHT}px`);
    expect(getComputedStyle(archiveSlot).height).toBe(`${ARCHIVE_SLOT_HEIGHT}px`);
    expect(getComputedStyle(detailAlertSlot).height).toBe(`${DETAIL_ALERT_SLOT_HEIGHT}px`);
    const banner = screen.getByTestId('archive-banner');
    const errorCard = screen.getByTestId('detail-error-card');
    expect(archiveSlot.contains(banner)).toBe(true);
    expect(detailAlertSlot.contains(errorCard)).toBe(true);
    expect(banner.textContent).toContain('已归档');
    expect(errorCard.textContent).toContain('读取失败原因');
    expect(screen.getByTestId('fact-strip')).toBeTruthy();
    rendered.rerender(<RadarDetail
      item={active} items={[active]} notes={[]} analysis={null} progress={null} busy={false} error={null} offline
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    expect(screen.queryByTestId('archive-slot')).toBeNull();
    expect(screen.queryByTestId('detail-alert-slot')).toBeNull();
    const offlineSlot = screen.getByTestId('detail-offline-slot');
    expect(offlineSlot.textContent).toContain('离线');
    expect(offlineSlot.getAttribute('data-empty')).toBe('false');
  });

  it('forbidden with no manual rows hides the generic empty state; manual rows stay visible', () => {
    const { rerender } = render(<RadarList
      items={[]} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false}
      onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} forbidden
    />);
    expect(screen.getByTestId('radar-forbidden-card')).toBeTruthy();
    expect(screen.queryByText('还没有招标公告')).toBeNull();
    rerender(<RadarList
      items={[privateItem()]} filters={DEFAULT_FILTERS} setFilters={vi.fn()} loading={false} error={null} offline={false}
      onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()} forbidden
    />);
    expect(screen.getByText('本机手动商机')).toBeTruthy();
  });

  it('search mode hides local-only status chips (viewed/ignored) but keeps server status chips', () => {
    const active = teamTender({ id: 'A1', title: '活跃商机' });
    const { rerender } = render(<RadarList
      items={[active]} filters={{ ...DEFAULT_FILTERS, q: '活跃', status: 'viewed' }} setFilters={vi.fn()}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
      searchMode
    />);
    expect(screen.queryByTestId('radar-filter-chips')).toBeNull();
    rerender(<RadarList
      items={[active]} filters={{ ...DEFAULT_FILTERS, q: '活跃', status: 'following' }} setFilters={vi.fn()}
      loading={false} error={null} offline={false} onRefresh={vi.fn()} onOpen={vi.fn()} onManual={vi.fn()}
      searchMode
    />);
    expect(screen.getByTestId('radar-filter-chips').textContent).toContain('跟进中');
  });

  it('removed bar copy is reason-aware and archive list meta uses local calendar date', () => {
    expect(removedBarTitle([{ id: 'a', reason: 'deleted' }])).toBe('有 1 条公告已删除或不可见');
    expect(removedBarTitle([{ id: 'b', reason: 'band_reject' }])).toBe('有 1 条公告因匹配度已移出默认列表');
    expect(removedBarTitle([{ id: 'c', reason: 'archived' }])).toBe('有 1 条公告已移入已归档');
    expect(removedBarTitle([{ id: 'd', reason: 'deleted' }, { id: 'e', reason: 'band_reject' }])).toBe('有 2 条公告已删除或不可见');
    const archived = archivedTender({ archivedAt: '2026-12-25T23:30:00-08:00' });
    const meta = archiveListMeta(archived)!;
    const local = new Date('2026-12-25T23:30:00-08:00');
    const expected = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
    expect(meta).toContain(`归档于 ${expected}`);
    expect(meta).not.toContain('归档于 2026-12-25');
  });

  it('timeline, cases and document failures each render an independent retry row that re-requests that sub-resource', async () => {
    const item = teamTender({ id: 'T-SUB', title: '子资源重试' });
    let timelineCalls = 0;
    let casesCalls = 0;
    let documentCalls = 0;
    const actions = detailActions({
      loadTimeline: vi.fn(async () => {
        timelineCalls += 1;
        if (timelineCalls === 1) throw new Error('时间线网络失败');
        return [{ id: 'version-1', kind: 'published', occurredAt: '2026-12-24T00:00:00+08:00', title: '版本 v1' }];
      }),
      loadCases: vi.fn(async () => {
        casesCalls += 1;
        if (casesCalls === 1) throw new Error('同类案例网络失败');
        return { items: [], total: 0 };
      }),
      loadOriginal: vi.fn(async () => {
        documentCalls += 1;
        if (documentCalls === 1) throw new Error('原文网络失败');
        return { tenderId: item.id, pages: [] };
      }),
    });
    const onError = vi.fn();
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={onError} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    const timelineError = await screen.findByTestId('timeline-error-card');
    expect(timelineError.textContent).toContain('时间线网络失败');
    expect(onError).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('timeline-retry'));
    await waitFor(() => expect(timelineCalls).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('timeline-error-card')).toBeNull());

    fireEvent.click(screen.getByRole('tab', { name: /相似案例/ }));
    const casesError = await screen.findByTestId('cases-error-card');
    expect(casesError.textContent).toContain('同类案例网络失败');
    expect(onError).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('cases-retry'));
    await waitFor(() => expect(casesCalls).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('cases-error-card')).toBeNull());

    fireEvent.click(screen.getByRole('tab', { name: /招标原文/ }));
    const documentError = await screen.findByTestId('document-error-card');
    expect(documentError.textContent).toContain('原文网络失败');
    expect(onError).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('document-retry'));
    await waitFor(() => expect(documentCalls).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('document-error-card')).toBeNull());
  });
});

describe('P1-7 BLOCK1 — P1 error channels use closable shared DecisionCard/StatusSlot', () => {
  it('contactError and casesMoreError render closable DecisionCards; closing keeps a retry entry', async () => {
    const item = teamTender({ id: 'T-ERR', title: '错误渠道商机' });
    let casesCalls = 0;
    const actions = detailActions({
      loadContact: vi.fn(async () => { throw new Error('联系人读取失败'); }),
      loadCases: vi.fn(async () => {
        casesCalls += 1;
        if (casesCalls === 1) return { items: [{ id: 'C1', kind: 'award', title: '案例一', similarity: 1 }], total: 1, hasMore: true, cursor: 'c1' };
        throw new Error('同类案例加载更多失败');
      }),
    });
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable
    />);
    const contactCard = await screen.findByTestId('contact-error');
    expect(contactCard.className).toContain('bw-decision-card');
    expect(within(contactCard).getByTestId('contact-error-close')).toBeTruthy();
    fireEvent.click(within(contactCard).getByTestId('contact-error-close'));
    await waitFor(() => expect(screen.queryByTestId('contact-error')).toBeNull());

    fireEvent.click(screen.getByRole('tab', { name: /相似案例/ }));
    fireEvent.click(await screen.findByTestId('cases-load-more'));
    const moreCard = await screen.findByTestId('cases-more-error');
    expect(moreCard.className).toContain('bw-decision-card');
    expect(within(moreCard).getByTestId('cases-more-error-close')).toBeTruthy();
    fireEvent.click(within(moreCard).getByTestId('cases-more-error-close'));
    await waitFor(() => expect(screen.queryByTestId('cases-more-error')).toBeNull());
    expect(screen.getByTestId('cases-load-more')).toBeTruthy();
  });

  it('hydrate/report failures render closable DecisionCards; closing shows fixed-height retry slot', async () => {
    const item = teamTender({ id: 'T-TASK', title: '任务失败商机' });
    const onRetryHydrate = vi.fn();
    const renderDetail = (task: unknown) => <RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} task={task as never} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false} onRetryHydrate={onRetryHydrate}
    />;
    const view = render(renderDetail({ analysisId: 'A1', tenderId: 'T-TASK', status: 'hydrating', phase: 'hydrating-error', hydratingError: '网络中断' }));
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    const hydrateCard = await screen.findByTestId('hydrate-error');
    expect(hydrateCard.className).toContain('bw-decision-card');
    fireEvent.click(within(hydrateCard).getByTestId('hydrate-error-close'));
    await waitFor(() => expect(screen.queryByTestId('hydrate-error')).toBeNull());
    expect(screen.getByTestId('hydrate-error-dismissed')).toBeTruthy();
    fireEvent.click(screen.getByTestId('hydrate-retry'));
    await waitFor(() => expect(onRetryHydrate).toHaveBeenCalledTimes(1));
    view.unmount();

    const reportView = render(renderDetail({ analysisId: 'A1', tenderId: 'T-TASK', status: 'succeeded', phase: 'polling', reportError: '报告刷新失败' }));
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    const reportCard = await screen.findByTestId('report-error');
    expect(reportCard.className).toContain('bw-decision-card');
    fireEvent.click(within(reportCard).getByTestId('report-error-close'));
    await waitFor(() => expect(screen.queryByTestId('report-error')).toBeNull());
    expect(screen.getByTestId('report-error-dismissed')).toBeTruthy();
    reportView.unmount();
  });

  it('closing timeline/document/cases error cards leaves a visible retry entry (never blank)', async () => {
    const item = teamTender({ id: 'T-CLOSE', title: '关闭保底重试商机' });
    const actions = detailActions({
      loadTimeline: vi.fn(async () => { throw new Error('时间线失败'); }),
      loadCases: vi.fn(async () => { throw new Error('同类案例失败'); }),
      loadOriginal: vi.fn(async () => { throw new Error('原文失败'); }),
    });
    render(<RadarDetail
      item={item} items={[item]} notes={[]} analysis={null} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={actions} localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    const timelineCard = await screen.findByTestId('timeline-error-card');
    fireEvent.click(within(timelineCard).getByTestId('timeline-error-close'));
    expect(screen.getByTestId('timeline-dismissed-slot').textContent).toContain('时间线读取失败');
    expect(screen.getByTestId('timeline-retry')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /相似案例/ }));
    const casesCard = await screen.findByTestId('cases-error-card');
    fireEvent.click(within(casesCard).getByTestId('cases-error-close'));
    expect(screen.getByTestId('cases-idle')).toBeTruthy();
    expect(screen.getByTestId('cases-idle-retry')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /招标原文/ }));
    const documentCard = await screen.findByTestId('document-error-card');
    fireEvent.click(within(documentCard).getByTestId('document-error-close'));
    expect(screen.getByTestId('original-unavailable')).toBeTruthy();
    expect(screen.getByTestId('original-unavailable-retry')).toBeTruthy();
  });

  it('manual drawer error uses closable DecisionCard instead of inline error-text', async () => {
    const { ManualDrawer, EMPTY_MANUAL } = await import('../agents/tender-radar/surface/components/radar-forms.js');
    render(<ManualDrawer open onClose={vi.fn()} onSave={vi.fn(async () => undefined)} onRecognize={vi.fn(async () => ({}))} privateModelAllowed={false} busy={false} />);
    expect(EMPTY_MANUAL.files).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '保存并本地评分' }));
    const card = await screen.findByTestId('manual-error');
    expect(card.className).toContain('bw-decision-card');
    expect(within(card).getByTestId('manual-error-close')).toBeTruthy();
    fireEvent.click(within(card).getByTestId('manual-error-close'));
    await waitFor(() => expect(screen.queryByTestId('manual-error')).toBeNull());
  });
});
