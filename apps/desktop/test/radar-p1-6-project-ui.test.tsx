import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BidWritingSurface from '../agents/bid-writing/surface/index.js';
import type { AgentSession } from '../src/surface/contract.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';
import { projectListCacheKey } from '../shared/bid-project/project-list-cache.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  localStorage.clear();
});

const ACTIONS = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  focusSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
};

function emptySession(): AgentSession {
  return { entries: [], streaming: false, meta: {} };
}

function project(over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: 'bid-1',
    name: '项目一',
    client: '甲方一',
    deadline: '2027-01-15',
    status: 'drafting',
    workspacePath: 'C:/w/p1',
    knowledgeBases: [],
    chapters: [{ id: 'c1', title: '投标函', file: '01.md', status: 'draft' }],
    progress: { done: 0, total: 1 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

function radar(project: ProjectFile, accountId: string | undefined, target = 'T-1'): ProjectFile {
  return {
    ...project,
    source: {
      kind: 'tender-radar',
      targetTenderId: target,
      importedAt: 1700000000000,
      ...(accountId !== undefined ? { accountId } : {}),
      snapshot: { title: `${project.name} 平台标题`, buyer: '采购人', deadline: '2026-12-31T09:00:00+08:00', contentVersion: 2, fetchedAt: 1700000000000 },
    },
  };
}

interface TestAccount {
  state: 'confirmed' | 'local' | 'unconfirmed';
  scopeId?: string;
  email?: string;
  /** Test-only raw id used by the fake main-process classifier. Never returned by projectAccount. */
  rawAccountId?: string;
}

function makeApi(initial: ProjectFile[], options: {
  account?: TestAccount;
  onClaim?: (items: Array<{ sessionId: string; projectId?: string }>) => Promise<any>;
  precheck?: (items: Array<{ sessionId: string; projectId?: string }>) => Promise<any>;
} = {}) {
  const projects = initial.map((p) => JSON.parse(JSON.stringify(p)) as ProjectFile);
  const sessions = projects.map((p, index) => ({
    id: `s${index + 1}`,
    workspacePath: p.workspacePath,
    title: p.name,
    updatedAt: 10,
  }));
  let account: TestAccount = options.account ?? { state: 'confirmed', scopeId: 'scope_a', rawAccountId: 'user-A', email: 'a@example.test' };
  const bySession = new Map<string, ProjectFile>(sessions.map((s, i) => [s.id, projects[i]]));
  const byWorkspace = new Map(projects.map((p) => [p.workspacePath, p]));
  const sanitizeDiskProject = (entry: ProjectFile): ProjectFile => {
    if (!entry.source || entry.source.kind !== 'tender-radar') return entry;
    const rawOwner = typeof entry.source.accountId === 'string' ? entry.source.accountId.trim() : '';
    const source = { ...entry.source };
    if (account.state === 'confirmed' && rawOwner && rawOwner === account.rawAccountId) source.accountId = account.scopeId;
    else if (rawOwner === 'local') source.accountId = 'local';
    else delete source.accountId;
    return { ...entry, source };
  };
  const guardProjectWrite = (sessionId: string, content: string): { ok: true; content: string } | { ok: false; code: string; reason: string } => {
    let parsed: any;
    try { parsed = JSON.parse(content); } catch { return { ok: false, code: 'INVALID', reason: 'bad json' }; }
    const incomingIsRadar = parsed?.source?.kind === 'tender-radar';
    const existing = bySession.get(sessionId);
    if (existing) {
      const existingRawOwner = existing.source?.kind === 'tender-radar'
        ? (typeof existing.source.accountId === 'string' ? existing.source.accountId.trim() : '') || 'local'
        : '';
      const existingIsRadar = existing.source?.kind === 'tender-radar';
      if (existingIsRadar !== incomingIsRadar) return { ok: false, code: 'INVALID', reason: '禁止修改来源类型' };
      if (existingIsRadar) {
        if (account.state === 'unconfirmed') return { ok: false, code: 'DENIED', reason: 'unconfirmed' };
        let canonical: string;
        if (account.state === 'local') {
          if (existingRawOwner !== 'local') return { ok: false, code: 'DENIED', reason: '不能写入其他账号项目' };
          canonical = 'local';
        } else if (existingRawOwner === account.rawAccountId) canonical = account.rawAccountId!;
        else if (existingRawOwner === account.scopeId) canonical = account.rawAccountId!;
        else if (existingRawOwner === 'local') canonical = 'local';
        else return { ok: false, code: 'DENIED', reason: '不能覆盖其他账号项目归属' };
        parsed.source = { ...parsed.source, accountId: canonical };
        return { ok: true, content: JSON.stringify(parsed) };
      }
      return { ok: true, content };
    }
    if (incomingIsRadar) {
      if (account.state === 'unconfirmed') return { ok: false, code: 'DENIED', reason: 'unconfirmed' };
      const canonical = account.state === 'confirmed' ? account.rawAccountId! : 'local';
      parsed.source = { ...parsed.source, accountId: canonical };
      return { ok: true, content: JSON.stringify(parsed) };
    }
    return { ok: true, content };
  };
  const handlers: Record<string, (payload: unknown) => void> = {};
  const claimCalls: Array<{ items: Array<{ sessionId: string; projectId?: string }> }> = [];
  const precheckCalls: Array<{ items: Array<{ sessionId: string; projectId?: string }> }> = [];
  const requestLog: string[] = [];
  const api: any = {
    on: vi.fn((channel: string, cb: (payload: unknown) => void) => {
      handlers[channel] = cb;
      return () => { delete handlers[channel]; };
    }),
    projectAccount: vi.fn(async () => ({
      state: account.state,
      ...(account.state !== 'unconfirmed' && account.scopeId ? { scopeId: account.scopeId } : {}),
      ...(account.email ? { email: account.email } : {}),
    })),
    projectOwnership: vi.fn(async () => {
      if (account.state === 'unconfirmed') return { state: 'unconfirmed', ownership: {} };
      const ownership: Record<string, string> = {};
      for (const [sid, entry] of bySession) {
        if (!entry.source || entry.source.kind !== 'tender-radar') { ownership[sid] = 'manual'; continue; }
        const owner = String(entry.source.accountId ?? '').trim() || 'local';
        if (account.state === 'local') ownership[sid] = owner === 'local' ? 'current' : 'foreign';
        else if (owner === account.rawAccountId) ownership[sid] = 'current';
        else if (owner === 'local') ownership[sid] = 'unclaimed';
        else ownership[sid] = 'foreign';
      }
      return { state: account.state, ...(account.scopeId ? { scopeId: account.scopeId } : {}), ownership };
    }),
    listChatSessions: vi.fn(async () => sessions.map((s) => ({
      ...s,
      workspacePath: bySession.get(s.id)?.workspacePath ?? s.workspacePath,
      title: bySession.get(s.id)?.name ?? s.title,
      updatedAt: 10,
    }))),
    workspaceRead: vi.fn(async ({ sessionId, path }: { sessionId: string; path: string }) => {
      if (path === 'project.json') {
        const entry = bySession.get(sessionId) ?? projects.find((p) => p.workspacePath === byWorkspace.get(p.workspacePath)?.workspacePath && p.workspacePath === sessions.find((s) => s.id === sessionId)?.workspacePath);
        if (!entry) return { ok: false, code: 'NO_SESSION', reason: 'none' };
        return { ok: true, op: 'read', path, content: JSON.stringify(sanitizeDiskProject(entry)) };
      }
      if (path.startsWith('output/manuscript/')) return { ok: true, op: 'read', path, content: '# 正文\n\n测试正文。' };
      return { ok: false, code: 'INVALID', reason: 'none' };
    }),
    workspaceWrite: vi.fn(async ({ sessionId, path, content }: { sessionId: string; path: string; content: string }) => {
      if (path === 'project.json') {
        const guarded = guardProjectWrite(sessionId, content);
        if (!guarded.ok) return { ok: false, code: guarded.code, reason: guarded.reason };
        const parsed = JSON.parse(guarded.content) as ProjectFile;
        const prev = bySession.get(sessionId);
        if (prev) {
          const idx = projects.findIndex((p) => p.id === prev.id);
          if (idx >= 0) projects[idx] = parsed;
          bySession.set(sessionId, parsed);
        }
      }
      return { ok: true, op: 'write', path };
    }),
    workspaceList: vi.fn().mockResolvedValue({ ok: true, entries: [] }),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true }),
    workspaceReadBytes: vi.fn().mockResolvedValue({ ok: false, code: 'INVALID', reason: 'none' }),
    workspaceWriteBytes: vi.fn().mockResolvedValue({ ok: true }),
    artifactsSnapshot: vi.fn(async () => ({})),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
    createSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's-new' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/w/new' }),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    compileDocx: vi.fn().mockResolvedValue({ ok: true }),
    getChatState: vi.fn().mockResolvedValue({ steering: [], followUp: [] }),
    getChatSession: vi.fn().mockResolvedValue(null),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: null, models: [] }),
    getSettings: vi.fn().mockResolvedValue({}),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue([]),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    chooseDocument: vi.fn().mockResolvedValue({}),
    readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    openAgentSession: vi.fn(async () => ({ ok: true })),
    connectorRequest: vi.fn(async (req: { path?: string }) => { requestLog.push(String(req?.path ?? '')); return { ok: true, status: 200, headers: {}, data: {} }; }),
    bidImportTender: vi.fn(async () => { requestLog.push('/v1/tenders/import'); return { ok: false, code: 'UNAVAILABLE', message: 'x', retryable: false }; }),
    projectClaimPrecheck: vi.fn(async (input: { items: Array<{ sessionId: string; projectId?: string }> }) => {
      precheckCalls.push(input);
      if (options.precheck) return options.precheck(input.items);
      return { ok: true, conflicts: [] };
    }),
    projectClaim: vi.fn(async (input: { items: Array<{ sessionId: string; projectId?: string }> }) => {
      claimCalls.push(input);
      if (options.onClaim) return options.onClaim(input.items);
      const succeeded: any[] = [];
      const conflicts: any[] = [];
      const failed: any[] = [];
      for (const item of input.items) {
        const entry = bySession.get(item.sessionId);
        if (!entry?.source || entry.source.kind !== 'tender-radar') {
          failed.push({ sessionId: item.sessionId, projectId: entry?.id, code: 'CLAIM_FAILED' });
          continue;
        }
        const existing = projects.find((p) => p.id !== entry.id && p.source?.kind === 'tender-radar'
          && p.source.accountId === account.rawAccountId && p.source.targetTenderId === entry.source?.targetTenderId);
        if (existing) {
          conflicts.push({ sessionId: item.sessionId, projectId: entry.id, targetTenderId: entry.source.targetTenderId, existingSessionId: sessions.find((s) => bySession.get(s.id)?.id === existing.id)?.id, existingProjectName: existing.name });
          continue;
        }
        entry.source = { ...entry.source, accountId: account.rawAccountId ?? 'local' };
        succeeded.push({ projectId: entry.id, name: entry.name, sessionId: item.sessionId });
      }
      return { ok: succeeded.length > 0 || conflicts.length + failed.length === 0, succeeded, conflicts, failed };
    }),
  };
  return {
    api,
    handlers,
    claimCalls,
    precheckCalls,
    requestLog,
    setAccount: (next: typeof account) => { account = next; },
    projects: () => projects,
    emit: (channel: string, payload: unknown) => { handlers[channel]?.(payload); },
  };
}

function renderList(api: any) {
  (window as any).sparkii = api;
  return render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
      sessionId={null}
      mode="live"
      session={emptySession()}
      actions={ACTIONS as any}
      title="标书写作"
    />,
  );
}

function renderWithSession(api: any, sessionId: string, workspacePath: string) {
  (window as any).sparkii = api;
  return render(
    <BidWritingSurface
      agent={{ id: 'bid-writing', name: '标书写作智能体', surfaceType: 'custom' } as any}
      sessionId={sessionId}
      mode="live"
      session={{ entries: [], streaming: false, meta: { workspacePath } }}
      actions={ACTIONS as any}
      title="标书写作"
    />,
  );
}

async function ready(api: any) {
  const view = renderList(api);
  await waitFor(() => {
    expect(
      screen.queryByTestId('project-list-body') ?? screen.queryByTestId('project-account-confirming'),
    ).toBeTruthy();
  });
  return view;
}

describe('P1-6 project ownership in list', () => {
  it('account B cannot see/export/open account A radar project; manual project stays visible and openable', async () => {
    const a = radar(project({ id: 'a', name: 'A 项目', workspacePath: 'C:/w/a' }), 'user-A');
    const b = radar(project({ id: 'b', name: 'B 项目', workspacePath: 'C:/w/b' }), 'user-B');
    const manual = project({ id: 'm', name: '手动历史项目', workspacePath: 'C:/w/m' });
    const fixture = makeApi([a, b, manual], { account: { state: 'confirmed', scopeId: 'scope_b', rawAccountId: 'user-B', email: 'b@example.test' } });
    await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('project-row-b')).toBeTruthy());
    expect(screen.getByTestId('project-row-m')).toBeTruthy();
    expect(screen.queryByTestId('project-row-a')).toBeNull();
    expect(screen.queryByText('A 项目')).toBeNull();
    // unclaimed list does not include manual or other-account projects
    expect(screen.getByTestId('unclaimed-title').textContent).toBe('本机未归属项目（0）');
    expect(screen.queryByTestId('unclaimed-row-m')).toBeNull();
    expect(screen.queryByTestId('unclaimed-row-a')).toBeNull();
    // export exists only for current account radar + manual; A is entirely absent
    expect(screen.getByTestId('project-export-b')).toBeTruthy();
    expect(screen.getByTestId('project-export-m')).toBeTruthy();
    // manual opens with zero /v1/tenders* traffic
    fireEvent.click(screen.getByTestId('project-continue-m'));
    await waitFor(() => expect(ACTIONS.focusSession).toHaveBeenCalledWith('s3'));
    expect(fixture.requestLog.filter((path) => path.startsWith('/v1/tenders'))).toEqual([]);
  });

  it('does not leak account A cache rows into account B cache key', async () => {
    const a = radar(project({ id: 'a', name: 'A 私密项目', workspacePath: 'C:/w/a' }), 'user-A');
    const fixture = makeApi([a], { account: { state: 'confirmed', scopeId: 'scope_a', rawAccountId: 'user-A' } });
    const view = await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('project-row-a')).toBeTruthy());
    await waitFor(() => expect(localStorage.getItem(projectListCacheKey('scope_a'))).toContain('A 私密项目'));
    view.unmount();

    fixture.setAccount({ state: 'confirmed', scopeId: 'scope_b', rawAccountId: 'user-B' });
    renderList(fixture.api);
    await waitFor(() => expect(screen.getByTestId('unclaimed-title').textContent).toBe('本机未归属项目（0）'));
    expect(localStorage.getItem(projectListCacheKey('scope_b')) ?? '').not.toContain('A 私密项目');
    expect(screen.queryByText('A 私密项目')).toBeNull();
    const dump = Object.keys(localStorage).map((key) => key + '=' + (localStorage.getItem(key) ?? '')).join('\n');
    expect(dump).not.toContain('user-A');
    expect(dump).not.toContain('user-B');
    const accountView = await fixture.api.projectAccount();
    expect(JSON.stringify(accountView)).not.toContain('user-');
    expect(accountView).toMatchObject({ state: 'confirmed', scopeId: 'scope_b' });
  });

  it('unconfirmed shows confirming account and lists nothing', async () => {
    const manual = project({ id: 'm', name: '手动项目', workspacePath: 'C:/w/m' });
    const fixture = makeApi([manual], { account: { state: 'unconfirmed' } });
    await ready(fixture.api);
    expect(screen.getByTestId('project-account-confirming').textContent).toContain('正在确认账号…');
    await waitFor(() => expect(screen.queryByTestId('project-row-m')).toBeNull());
    expect(screen.queryByTestId('unclaimed-projects')).toBeNull();
  });

  it('local logged-out mode shows local radar + manual projects without claim entry', async () => {
    const local = radar(project({ id: 'l', name: '本机雷达旧项目', workspacePath: 'C:/w/l' }), undefined);
    const foreign = radar(project({ id: 'f', name: '他人项目', workspacePath: 'C:/w/f' }), 'user-A');
    const manual = project({ id: 'm', name: '手动项目', workspacePath: 'C:/w/m' });
    const fixture = makeApi([local, foreign, manual], { account: { state: 'local', scopeId: 'local' } });
    await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('project-row-l')).toBeTruthy());
    expect(screen.getByTestId('project-row-m')).toBeTruthy();
    expect(screen.queryByTestId('project-row-f')).toBeNull();
    expect(screen.queryByTestId('unclaimed-projects')).toBeNull();
  });
});

describe('P1-6 legacy local project claim UI', () => {
  it('shows local radar project only in unclaimed entry and claims it to current account', async () => {
    const local = radar(project({ id: 'l', name: '旧本机雷达项目', workspacePath: 'C:/w/l', client: '甲方L', deadline: '2027-02-02' }), undefined, 'T-1');
    const fixture = makeApi([local], { account: { state: 'confirmed', scopeId: 'scope_a', rawAccountId: 'user-A', email: 'a@example.test' } });
    await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('unclaimed-title').textContent).toBe('本机未归属项目（1）'));
    expect(screen.queryByTestId('project-row-l')).toBeNull();
    expect(screen.queryByTestId('project-export-l')).toBeNull();
    const row = screen.getByTestId('unclaimed-row-l');
    expect(row.textContent).toContain('旧本机雷达项目');
    expect(row.textContent).toContain('采购人 甲方L');
    expect(row.textContent).toContain('截止 2027-02-02');
    expect(row.textContent).toContain('来源商机');

    fireEvent.click(screen.getByTestId('unclaimed-claim-l'));
    const modal = await screen.findByTestId('project-claim-modal');
    expect(modal.textContent).toContain('认领本机项目到当前账号');
    expect(modal.textContent).toContain('将把以下 1 个项目归到你当前账号 a@example.test');
    expect(modal.textContent).toContain('取消不会写入任何文件。');
    expect(screen.getByTestId('project-claim-modal-confirm').textContent).toBe('确认认领');
    // renderer never sends accountId
    fireEvent.click(screen.getByTestId('project-claim-modal-confirm'));
    await waitFor(() => expect(fixture.claimCalls).toHaveLength(1));
    expect(fixture.claimCalls[0].items).toEqual([{ sessionId: 's1', projectId: 'l' }]);
    expect(Object.keys(fixture.claimCalls[0].items[0])).not.toContain('accountId');
    await waitFor(() => expect(screen.getByTestId('project-row-l')).toBeTruthy());
    expect(screen.getByTestId('unclaimed-title').textContent).toBe('本机未归属项目（0）');
    expect(screen.queryByTestId('unclaimed-row-l')).toBeNull();
    expect(screen.getByTestId('project-claim-result').textContent).toContain('已认领 1 项；冲突 0 项；失败 0 项');
  });

  it('cancel / Esc / backdrop close modal with zero claim calls and cache unchanged', async () => {
    const local = radar(project({ id: 'l', name: '旧本机雷达项目', workspacePath: 'C:/w/l' }), undefined);
    const fixture = makeApi([local]);
    const view = await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('unclaimed-row-l')).toBeTruthy());
    // prime cache via refresh first
    await waitFor(() => expect(localStorage.getItem(projectListCacheKey('scope_a'))).toBeTruthy());
    const beforeCache = localStorage.getItem(projectListCacheKey('scope_a'));

    fireEvent.click(screen.getByTestId('unclaimed-claim-l'));
    await screen.findByTestId('project-claim-modal');
    fireEvent.click(screen.getByTestId('project-claim-modal-cancel'));
    expect(screen.queryByTestId('project-claim-modal')).toBeNull();
    expect(fixture.claimCalls).toHaveLength(0);

    fireEvent.click(screen.getByTestId('unclaimed-claim-l'));
    await screen.findByTestId('project-claim-modal');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('project-claim-modal')).toBeNull();
    expect(fixture.claimCalls).toHaveLength(0);

    fireEvent.click(screen.getByTestId('unclaimed-claim-l'));
    await screen.findByTestId('project-claim-modal');
    fireEvent.mouseDown(screen.getByTestId('project-claim-modal-backdrop'));
    expect(screen.queryByTestId('project-claim-modal')).toBeNull();
    expect(fixture.claimCalls).toHaveLength(0);
    expect(JSON.parse(fixture.projects()[0].source ? JSON.stringify(fixture.projects()[0].source) : '{}').accountId).toBeUndefined();
    expect(localStorage.getItem(projectListCacheKey('scope_a'))).toBe(beforeCache);
    expect(localStorage.getItem('bw:account-migration') ?? null).toBeNull();
    view.unmount();
  });

  it('shows conflict warning, opens existing project, claims only conflict-free items', async () => {
    const existing = radar(project({ id: 'existing', name: '已有同商机项目', workspacePath: 'C:/w/existing' }), 'user-A', 'T-1');
    const conflictLocal = radar(project({ id: 'l1', name: '本机冲突项目', workspacePath: 'C:/w/l1' }), undefined, 'T-1');
    const freeLocal = radar(project({ id: 'l2', name: '本机无冲突项目', workspacePath: 'C:/w/l2' }), undefined, 'T-2');
    const fixture = makeApi([existing, conflictLocal, freeLocal], {
      precheck: async () => ({
        ok: true,
        conflicts: [{
          sessionId: 's2', projectId: 'l1', name: '本机冲突项目', targetTenderId: 'T-1',
          existingSessionId: 's1', existingProjectId: 'existing', existingProjectName: '已有同商机项目', reason: 'same-tender',
        }],
      }),
    });
    await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('unclaimed-title').textContent).toBe('本机未归属项目（2）'));
    expect(screen.getByTestId('project-row-existing')).toBeTruthy();
    fireEvent.click(screen.getByTestId('unclaimed-check-l1'));
    fireEvent.click(screen.getByTestId('unclaimed-check-l2'));
    fireEvent.click(screen.getByTestId('unclaimed-claim-selected'));
    const modal = await screen.findByTestId('project-claim-modal');
    expect(modal.textContent).toContain('当前账号已有同一条商机的项目');
    expect(modal.textContent).toContain('同一商机已有项目：已有同商机项目');
    expect(screen.getByTestId('project-claim-modal-confirm').textContent).toBe('只认领无冲突项（1 个）');
    // open existing project from conflict row
    fireEvent.click(screen.getByTestId('claim-conflict-open-s2'));
    await waitFor(() => expect(ACTIONS.focusSession).toHaveBeenCalledWith('s1'));
    // confirm only conflict-free item
    fireEvent.click(screen.getByTestId('project-claim-modal-confirm'));
    await waitFor(() => expect(fixture.claimCalls).toHaveLength(1));
    expect(fixture.claimCalls[0].items.map((item) => item.sessionId)).toEqual(['s3']);
    await waitFor(() => expect(screen.getByTestId('unclaimed-title').textContent).toBe('本机未归属项目（1）'));
    expect(screen.getByTestId('project-row-l2')).toBeTruthy();
    expect(screen.queryByTestId('project-row-l1')).toBeNull();
  });

  it('disables only-conflict-free action when all items conflict and never calls projectClaim', async () => {
    const existing = radar(project({ id: 'existing', name: '已有项目', workspacePath: 'C:/w/existing' }), 'user-A', 'T-1');
    const local = radar(project({ id: 'l1', name: '本机冲突项目', workspacePath: 'C:/w/l1' }), undefined, 'T-1');
    const fixture = makeApi([existing, local], {
      precheck: async () => ({
        ok: true,
        conflicts: [{ sessionId: 's2', projectId: 'l1', name: '本机冲突项目', targetTenderId: 'T-1', existingSessionId: 's1', existingProjectId: 'existing', existingProjectName: '已有项目', reason: 'same-tender' }],
      }),
    });
    await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('unclaimed-row-l1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('unclaimed-claim-l1'));
    await screen.findByTestId('project-claim-modal');
    const confirm = screen.getByTestId('project-claim-modal-confirm') as HTMLButtonElement;
    expect(confirm.textContent).toBe('只认领无冲突项（0 个）');
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(fixture.claimCalls).toHaveLength(0);
  });

  it('collapses repeated confirm clicks into one projectClaim request (gate)', async () => {
    const local = radar(project({ id: 'l', name: '旧本机项目', workspacePath: 'C:/w/l' }), undefined);
    let release!: (value: any) => void;
    const fixture = makeApi([local], {
      onClaim: () => new Promise((resolve) => { release = resolve; }),
    });
    await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('unclaimed-row-l')).toBeTruthy());
    fireEvent.click(screen.getByTestId('unclaimed-claim-l'));
    await screen.findByTestId('project-claim-modal');
    const confirm = screen.getByTestId('project-claim-modal-confirm');
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    await waitFor(() => expect(fixture.claimCalls).toHaveLength(1));
    expect((screen.getByTestId('project-claim-modal-confirm') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      release({ ok: true, succeeded: [{ projectId: 'l', name: '旧本机项目', sessionId: 's1' }], conflicts: [], failed: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('project-claim-result')).toBeTruthy());
    expect(fixture.claimCalls).toHaveLength(1);
  });

  it('P1-6 BLOCK 4: list export of current-account radar project restores disk raw accountId and stays current (never scope_*)', async () => {
    const a = radar(project({ id: 'a', name: 'A 导出项目', workspacePath: 'C:/w/a', deadline: '2027-01-15' }), 'user-A');
    const fixture = makeApi([a], { account: { state: 'confirmed', scopeId: 'scope_a', rawAccountId: 'user-A' } });
    await ready(fixture.api);
    await waitFor(() => expect(screen.getByTestId('project-row-a')).toBeTruthy());
    // workspaceRead to renderer is sanitized to opaque scope (no raw userId)
    const rendererRead = await fixture.api.workspaceRead({ sessionId: 's1', path: 'project.json' });
    expect(JSON.stringify(rendererRead)).not.toContain('user-A');
    expect(JSON.parse(rendererRead.content).source.accountId).toBe('scope_a');
    // list row observed by renderer is sanitized to opaque scope
    const cachedBefore = localStorage.getItem(projectListCacheKey('scope_a')) ?? '';
    expect(cachedBefore).not.toContain('user-A');
    fireEvent.click(screen.getByTestId('project-export-a'));
    await waitFor(() => expect(fixture.projects()[0].source?.accountId).toBe('user-A'));
    expect(fixture.projects()[0].source?.accountId).not.toMatch(/^scope_/);
    // renderer write payload never carries scope_* as accountId
    const projectWrites = fixture.api.workspaceWrite.mock.calls.filter((call: any[]) => call[0].path === 'project.json');
    expect(projectWrites.length).toBeGreaterThan(0);
    const lastWrite = JSON.parse(projectWrites[projectWrites.length - 1][0].content);
    expect(String(lastWrite.source?.accountId ?? '')).not.toMatch(/^scope_/);
    // still current after refresh and still in list
    await waitFor(() => expect(screen.getByTestId('project-row-a')).toBeTruthy());
    expect((await fixture.api.projectOwnership()).ownership.s1).toBe('current');
  });

  it('account A opens workbench, switching to B or logging out clears active project/workbench and hides A project', async () => {
    for (const nextAccount of [
      { state: 'confirmed' as const, scopeId: 'scope_b', rawAccountId: 'user-B' },
      { state: 'local' as const, scopeId: 'local' },
    ]) {
      cleanup();
      localStorage.clear();
      ACTIONS.focusSession.mockClear();
      const a = radar(project({ id: 'a', name: 'A 的工作台项目', workspacePath: 'C:/w/a' }), 'user-A');
      const fixture = makeApi([a], { account: { state: 'confirmed', scopeId: 'scope_a', rawAccountId: 'user-A' } });
      renderWithSession(fixture.api, 's1', 'C:/w/a');
      await screen.findByTestId('bw-topbar');
      expect(screen.getByText('A 的工作台项目')).toBeTruthy();
      fixture.setAccount(nextAccount);
      await act(async () => { fixture.emit('platform-status', { state: nextAccount.state === 'local' ? 'loggedOut' : 'live' }); });
      await waitFor(() => expect(screen.queryByTestId('bw-topbar')).toBeNull());
      expect(screen.getByText('我的标书项目')).toBeTruthy();
      await waitFor(() => expect(screen.queryByTestId('project-row-a')).toBeNull());
      expect(fixture.api.compileDocx).not.toHaveBeenCalled();
    }
  });

  it('workbench export is blocked with persistent feedback for a foreign-account project (compileDocx 0)', async () => {
    const a = radar(project({ id: 'a', name: 'A 的工作台项目', workspacePath: 'C:/w/a' }), 'user-A');
    const fixture = makeApi([a], { account: { state: 'confirmed', scopeId: 'scope_b', rawAccountId: 'user-B' } });
    renderWithSession(fixture.api, 's1', 'C:/w/a');
    await screen.findByTestId('bw-topbar');
    const exportButton = document.querySelector('[data-testid="export-word"]') as HTMLButtonElement;
    expect(exportButton).toBeTruthy();
    fireEvent.click(exportButton);
    await waitFor(() => expect(screen.getAllByText(/这个项目不属于当前账号，不能导出/).length).toBeGreaterThan(0));
    expect(fixture.api.compileDocx).not.toHaveBeenCalled();
  });

  it('unconfirmed hides unclaimed list and shows confirming state', async () => {
    const local = radar(project({ id: 'l', name: '旧本机项目', workspacePath: 'C:/w/l' }), undefined);
    const fixture = makeApi([local], { account: { state: 'unconfirmed' } });
    await ready(fixture.api);
    expect(screen.getByTestId('project-account-confirming').textContent).toContain('正在确认账号…');
    expect(screen.queryByTestId('unclaimed-projects')).toBeNull();
    expect(screen.queryByTestId('project-row-l')).toBeNull();
  });
});
