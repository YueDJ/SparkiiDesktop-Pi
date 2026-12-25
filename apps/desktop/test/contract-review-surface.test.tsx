import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import {
  DOCUMENT_NAME,
  DOCUMENT_PATH,
  DOCUMENT_TEXT,
  REVIEW_ID,
  REVIEW_ID_2,
  builtinConfig,
  clearSparkii,
  enterpriseConfig,
  installSparkii,
  makeActions,
  makePreflight,
  makeReviewRecord,
  makeRunningProgress,
  makeSession,
} from './contract-review-ui-helpers.js';

const AGENT = { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' as const };

afterEach(() => {
  cleanup();
  clearSparkii();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function renderSurface(
  apiOver: Record<string, unknown> = {},
  actionsOver: Record<string, unknown> = {},
  opts: { sessionId?: string | null; session?: Parameters<typeof makeSession>[0] } = {},
) {
  const mock = installSparkii(apiOver);
  const actions = makeActions(actionsOver as any);
  const utils = render(
    <ContractAgentSurface
      agent={AGENT}
      sessionId={opts.sessionId === undefined ? 's-1' : opts.sessionId}
      mode="live"
      session={makeSession(opts.session ?? {})}
      actions={actions}
    />,
  );
  return { ...utils, api: mock.api, emit: mock.emit, actions };
}

function completedReviewList() {
  return {
    reviews: [{
      reviewId: REVIEW_ID,
      fileName: DOCUMENT_NAME,
      status: 'completed',
      configVersion: 3,
      configSource: 'enterprise',
      checklistLabel: '辰普森标准清单 v3',
      updatedAt: '2026-12-23T02:28:00Z',
      documentPath: DOCUMENT_PATH,
      summary: { total: 5, mustFix: 2, negotiate: 1, lowConfirm: 2, needsLegal: 1 },
    }],
  };
}

describe('W6 工作台与边界态（01/02/12/13/14）', () => {
  it('01 工作台空态：企业配置 v3 已同步、新版本提示、审核设置入口与空最近列表', async () => {
    const pendingUpdate = new Promise(() => {});
    const { api, actions } = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        newVersion: { configVersion: 4, discoveredFrom: 'bootstrap', updatedAt: '2026-12-24T09:00:00Z' },
      })),
      contractConfigUpdateNow: vi.fn().mockReturnValue(pendingUpdate),
    });
    await screen.findByTestId('dropzone');
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3 · 已同步'));
    expect(screen.getByText('把合同拖到这里，或点击选择')).toBeTruthy();
    expect(screen.getByText('支持 .docx / .pdf / .doc · 单文件 ≤ 50 MB · 扫描件自动识别')).toBeTruthy();
    expect(screen.getByTestId('upload').textContent).toBe('选择合同');
    await waitFor(() => expect(screen.getByTestId('recent-empty').textContent).toContain('暂无最近审核'));
    const updateBtn = screen.getByTestId('update-now');
    expect(updateBtn.textContent).toBe('新版本 v4 · 立即更新');
    fireEvent.click(updateBtn);
    fireEvent.click(updateBtn);
    expect(api.contractConfigUpdateNow).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId('update-now') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('open-settings'));
    expect(screen.getByTestId('contract-settings')).toBeTruthy();
    expect(actions.chooseDocument).toBeDefined();
  });

  it('02 未登录回退：明确标注通用内置清单，不冒充企业配置，上传仍可用', async () => {
    const { api } = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({ phase: 'auth-required' })),
    });
    await screen.findByTestId('dropzone');
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('通用内置清单 · 未登录'));
    const guest = screen.getByTestId('contract-config-guest');
    expect(guest.textContent).toContain('未登录 · 当前使用通用内置清单');
    expect(guest.textContent).toContain('登录后会自动同步企业配置、公司模板与知识库');
    expect(screen.getByTestId('contract-workbench').textContent).not.toContain('辰普森');
    expect(screen.getByTestId('contract-workbench').textContent).not.toContain('2026 版模板');
    expect(screen.getByTestId('contract-workbench').textContent).not.toContain('合同商务');
    // 上传仍然可用；preflight 用 builtin 默认值
    api.contractPreflight.mockResolvedValueOnce(makePreflight({
      contractType: 'other',
      contractTypeSource: 'fallback',
      contractTypeConfidence: 0.2,
      myRole: 'party_b',
      myRoleLabel: '乙方',
      businessLines: [],
      templateSummary: null,
      checklistPreview: { checklistLabel: '通用内置清单', effectiveRuleIds: [], enabledCount: 28, byCategory: {} },
    }));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    expect(api.contractPreflight).toHaveBeenCalledWith({ sessionId: 's-1', documentPath: DOCUMENT_PATH, source: 'chooser' });
    expect(screen.getByTestId('confirm-checklist').textContent).toContain('通用内置清单');
    expect(screen.getByTestId('range-template').textContent).toContain('未配置模板');
    expect(screen.getByText('通用内置清单（不含企业模板与知识库）')).toBeTruthy();
  });

  it('12 配置 5xx：常驻错误条保留缓存 v3、手动关闭、可重试，fake timers 不自动消失', async () => {
    const stale = enterpriseConfig({
      phase: 'stale',
      source: 'cache',
      lastError: { kind: 'server', message: '{"secret":"server-message"}', retryable: true, at: '2026-12-23T02:30:00Z' },
    });
    const refreshed = enterpriseConfig({ phase: 'ready', source: 'enterprise' });
    const refresh = vi.fn().mockResolvedValue(refreshed);
    const { container } = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(stale),
      contractConfigRefresh: refresh,
    });
    const banner = await screen.findByTestId('contract-config-error');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('配置同步失败：平台暂时不可用');
    expect(banner.textContent).toContain('企业配置 v3');
    expect(screen.getByTestId('config-sync-chip').textContent).toContain('配置同步失败 · 使用缓存 v3');
    expect(container.textContent).not.toContain('未配置');
    expect(container.textContent).not.toContain('通用内置清单');
    expect(container.textContent).not.toContain('secret');
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    expect(screen.getByTestId('contract-config-error')).toBeTruthy();
    vi.useRealTimers();
    fireEvent.click(screen.getByText('重试'));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('contract-config-error')).toBeNull());
    expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3 · 已同步');
    vi.useRealTimers();
  });

  it('12b 配置错误条可手动关闭且不自动消失', async () => {
    renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        phase: 'stale',
        source: 'cache',
        lastError: { kind: 'network', message: 'offline', retryable: true, at: '2026-12-23T02:30:00Z' },
      })),
    });
    await screen.findByTestId('contract-config-error');
    fireEvent.click(screen.getByTestId('close-config-notice'));
    expect(screen.queryByTestId('contract-config-error')).toBeNull();
  });

  it('12c bootstrap partial：保留缓存并提示同步异常，不标未配置/通用内置清单', async () => {
    const { container } = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        phase: 'stale',
        source: 'cache',
        lastError: { kind: 'bootstrap-partial', message: 'partial', retryable: true, at: '2026-12-23T02:30:00Z' },
      })),
    });
    const banner = await screen.findByTestId('contract-config-error');
    expect(banner.textContent).toContain('配置同步异常：平台返回配置不完整');
    expect(banner.textContent).toContain('企业配置 v3');
    expect(container.textContent).not.toContain('企业尚未发布配置');
    expect(container.textContent).not.toContain('通用内置清单');
  });

  it('N5 acl_not_ready / access-disabled / platform-unsupported 文案与分支可达', async () => {
    // acl_not_ready：phase=ready/source=builtin + lastError.kind=forbidden message=权限未就绪
    const aclCtx = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({
        phase: 'ready',
        source: 'builtin',
        lastError: { kind: 'forbidden', message: '权限未就绪', retryable: false, at: '2026-12-23T02:30:00Z' },
      })),
    });
    const aclBanner = await screen.findByTestId('contract-config-fallback');
    expect(aclBanner.textContent).toContain('权限未就绪，已使用通用内置清单');
    expect(aclBanner.textContent).not.toContain('当前账号无权限');
    expect(aclCtx.container.textContent).not.toContain('配置同步失败：平台暂时不可用');
    cleanup();
    clearSparkii();

    // access-disabled + builtin：无缓存才写通用内置清单
    const disabledCtx = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({
        phase: 'access-disabled',
        source: 'builtin',
        lastError: { kind: 'forbidden', message: '该部署未开放客户端接入', retryable: false, at: '2026-12-23T02:30:00Z' },
      })),
    });
    const disabledBanner = await screen.findByTestId('contract-config-fallback');
    expect(disabledBanner.textContent).toContain('企业配置暂不可用（权限未就绪）· 当前使用通用内置清单');
    expect(disabledCtx.container.textContent).not.toContain('配置同步失败：平台暂时不可用');
    cleanup();
    clearSparkii();

    // N5 回归：access-disabled + 已有缓存（config-service 保留 active/source=cache）→ 继续使用缓存 vN
    const cachedDisabledCtx = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        phase: 'access-disabled',
        source: 'cache',
        lastError: { kind: 'forbidden', message: '该部署未开放客户端接入', retryable: false, at: '2026-12-23T02:30:00Z' },
      })),
    });
    const cachedBanner = await screen.findByTestId('contract-config-fallback');
    expect(cachedBanner.textContent).toContain('继续使用缓存 v3');
    expect(cachedBanner.textContent).not.toContain('当前使用通用内置清单');
    expect(cachedDisabledCtx.container.textContent).not.toContain('配置同步失败：平台暂时不可用');
    cleanup();
    clearSparkii();

    // platform-unsupported 分支可达
    renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({
        phase: 'platform-unsupported',
        source: 'builtin',
        lastError: { kind: 'platform-unsupported', message: '平台暂不支持企业配置', retryable: false, at: '2026-12-23T02:30:00Z' },
      })),
    });
    const unsupportedBanner = await screen.findByTestId('contract-config-fallback');
    expect(unsupportedBanner.textContent).toContain('平台暂不支持企业配置 · 当前使用通用内置清单');
  });

  it('13 未配置/离线回退：标注通用内置清单且仍能上传审核', async () => {
    renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({ phase: 'unconfigured' })),
    });
    const banner = await screen.findByTestId('contract-config-fallback');
    expect(banner.textContent).toContain('企业尚未发布配置 · 当前使用通用内置清单');
    expect(screen.getByTestId('config-sync-chip').textContent).toContain('通用内置清单 · 无企业配置');
    expect(screen.getByTestId('dropzone').textContent).toContain('当前清单：通用内置清单');
    expect(screen.getByTestId('contract-workbench').textContent).not.toContain('辰普森');
    expect(screen.getByTestId('dropzone').textContent).not.toContain('2026 版模板');
  });

  it('14 离开后回到工作台：进行中审核常驻进度条，可继续查看', async () => {
    const progress = makeRunningProgress();
    const { api } = renderSurface({
      contractListReviews: vi.fn().mockResolvedValue({
        reviews: [{
          reviewId: REVIEW_ID,
          fileName: '采购框架协议_v2.docx',
          status: 'running',
          configVersion: 3,
          configSource: 'enterprise',
          checklistLabel: '辰普森标准清单 v3',
          updatedAt: '2026-12-23T02:31:00Z',
          documentPath: DOCUMENT_PATH,
          progress,
        }],
      }),
      contractGetReview: vi.fn().mockResolvedValue(makeReviewRecord({ progress, meta: { document: { fileName: '采购框架协议_v2.docx', path: DOCUMENT_PATH, kind: 'docx' } } })),
    });
    const strip = await screen.findByTestId('resume-strip');
    expect(strip.textContent).toContain('审核进行中 · 采购框架协议_v2.docx');
    expect(strip.textContent).toContain('核对原文');
    expect(screen.getByTestId('recent-row').textContent).toContain('审核中');
    fireEvent.click(screen.getByTestId('resume-review'));
    await screen.findByTestId('contract-progress');
    expect(screen.getByText('解析合同')).toBeTruthy();
    expect(screen.getByText('对照清单')).toBeTruthy();
    expect(screen.getByText('核对原文')).toBeTruthy();
    expect(screen.getByText('生成建议')).toBeTruthy();
    expect(api.contractGetReview).toHaveBeenCalled();
  });
});

describe('W6 上传确认（03/04）与 preflight/startReview', () => {
  async function enterConfirm(apiOver: Record<string, unknown> = {}, actionsOver: Record<string, unknown> = {}) {
    const ctx = renderSurface(apiOver, actionsOver);
    await waitFor(() => expect(ctx.api.contractConfigState).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    return ctx;
  }

  it('草稿态（sessionId=null）首次上传前自动 createSession 并绑定，preflight/startReview 使用新会话', async () => {
    const createSession = vi.fn().mockResolvedValue({ ok: true, sessionId: 's-new', workspacePath: 'C:/ws/new' });
    const workspaceMkdir = vi.fn().mockResolvedValue({ ok: true, op: 'mkdir', path: 'output/contract-review' });
    const contractPreflight = vi.fn().mockResolvedValue(makePreflight());
    const contractStartReview = vi.fn().mockResolvedValue({ ok: true, reviewId: REVIEW_ID, sessionId: 's-new', resumed: false });
    const ctx = renderSurface(
      { createSession, workspaceMkdir, contractPreflight, contractStartReview },
      {},
      { sessionId: null },
    );
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({ profileId: 'contract-review' });
    expect(ctx.actions.openSession).toHaveBeenCalledWith('s-new');
    expect(workspaceMkdir).toHaveBeenCalledWith({ sessionId: 's-new', path: 'output/contract-review' });
    expect(contractPreflight).toHaveBeenCalledWith({ sessionId: 's-new', documentPath: DOCUMENT_PATH, source: 'chooser' });
    fireEvent.click(screen.getByTestId('start-review'));
    await waitFor(() => expect(contractStartReview).toHaveBeenCalledTimes(1));
    expect(contractStartReview.mock.calls[0][0].sessionId).toBe('s-new');
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('并发 ensureSessionId 只 createSession 一次，且 workspaceMkdir 失败会常驻报错而非继续', async () => {
    let resolveCreate: ((v: any) => void) | null = null;
    const createSession = vi.fn().mockImplementation(() => new Promise((resolve) => { resolveCreate = resolve; }));
    const workspaceMkdir = vi.fn().mockResolvedValue({ ok: true, op: 'mkdir', path: 'output/contract-review' });
    const contractPreflight = vi.fn().mockResolvedValue(makePreflight());
    const ctx = renderSurface(
      { createSession, workspaceMkdir, contractPreflight },
      {},
      { sessionId: null },
    );
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    const dropzone = screen.getByTestId('dropzone');
    const dt = { files: [{ path: DOCUMENT_PATH, name: DOCUMENT_NAME }] };
    fireEvent.drop(dropzone, { dataTransfer: dt });
    fireEvent.drop(dropzone, { dataTransfer: dt });
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    resolveCreate!({ ok: true, sessionId: 's-new', workspacePath: 'C:/ws/new' });
    await screen.findByTestId('confirm-contract-type');
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(ctx.actions.openSession).toHaveBeenCalledTimes(1);
    expect(workspaceMkdir).toHaveBeenCalledWith({ sessionId: 's-new', path: 'output/contract-review' });
    expect(contractPreflight).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's-new', documentPath: DOCUMENT_PATH }));

    cleanup();
    clearSparkii();
    const badMkdir = vi.fn().mockResolvedValue({ ok: false, code: 'DENIED', reason: 'fenced' });
    const create2 = vi.fn().mockResolvedValue({ ok: true, sessionId: 's-2', workspacePath: 'C:/ws/2' });
    const contractPreflight2 = vi.fn().mockResolvedValue(makePreflight());
    renderSurface({ createSession: create2, workspaceMkdir: badMkdir, contractPreflight: contractPreflight2 }, {}, { sessionId: null });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    const err = await screen.findByTestId('preflight-error');
    expect(err.textContent).toContain('无法准备审核工作区');
    expect(err.textContent).not.toContain('无法读取合同内容');
    expect(contractPreflight2).not.toHaveBeenCalled();
  });

  it('createSession 失败/返回 ok:false 时显示会话错误而不是「无法读取合同内容」，重试可恢复', async () => {
    const createSession = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: { code: 'SESSION_LIMIT', message: 'raw' } })
      .mockResolvedValueOnce({ ok: true, sessionId: 's-retry', workspacePath: 'C:/ws/retry' });
    const contractPreflight = vi.fn().mockResolvedValue(makePreflight());
    renderSurface({ createSession, contractPreflight }, {}, { sessionId: null });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    const err = await screen.findByTestId('preflight-error');
    expect(err.textContent).toContain('创建审核会话失败');
    expect(err.textContent).not.toContain('无法读取合同内容');
    expect(contractPreflight).not.toHaveBeenCalled();
    // 失败后不缓存 promise，重试会再次 createSession
    fireEvent.click(within(err).getByRole('button', { name: '重试' }));
    await screen.findByTestId('confirm-contract-type');
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(contractPreflight).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's-retry' }));
  });

  it('已有会话复用同一 workspaceReady promise：多次 preflight 不重复 mkdir', async () => {
    const workspaceMkdir = vi.fn().mockResolvedValue({ ok: true, op: 'mkdir', path: 'output/contract-review' });
    const contractPreflight = vi.fn().mockResolvedValue(makePreflight());
    renderSurface({ workspaceMkdir, contractPreflight }, {}, { sessionId: 's-old' });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    expect(workspaceMkdir).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('toggle-adjust'));
    fireEvent.change(screen.getByTestId('select-contract-type'), { target: { value: 'service' } });
    await waitFor(() => expect(contractPreflight.mock.calls.some((c: any[]) => c[0]?.draftInput?.contractType === 'service')).toBe(true));
    expect(workspaceMkdir).toHaveBeenCalledTimes(1);
    // 重新选文件会让工作区缓存失效，重新做一次 workspaceMkdir 校验/补建
    fireEvent.click(screen.getByText('更换文件'));
    await waitFor(() => expect(workspaceMkdir).toHaveBeenCalledTimes(2));
    await screen.findByTestId('confirm-contract-type');
  });

  it('已有会话（旧会话）每次 preflight 前也确保 workspaceMkdir ok；失败常驻报错', async () => {
    const workspaceMkdir = vi.fn().mockResolvedValue({ ok: false, code: 'IO_FAILED', reason: 'x' });
    const contractPreflight = vi.fn().mockResolvedValue(makePreflight());
    renderSurface({ workspaceMkdir, contractPreflight }, {}, { sessionId: 's-old' });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    const err = await screen.findByTestId('preflight-error');
    expect(err.textContent).toContain('无法准备审核工作区');
    expect(workspaceMkdir).toHaveBeenCalledWith({ sessionId: 's-old', path: 'output/contract-review' });
    expect(contractPreflight).not.toHaveBeenCalled();
  });

  it('新会话绑定后最近审核仍按用户全量拉取（不传 sessionId 过滤）', async () => {
    const createSession = vi.fn().mockResolvedValue({ ok: true, sessionId: 's-new', workspacePath: 'C:/ws/new' });
    const allReviews = [
      { reviewId: REVIEW_ID, sessionId: 's-old', fileName: '旧合同.docx', status: 'completed', configVersion: 4, configSource: 'enterprise', checklistLabel: '企业审查清单', updatedAt: '2026-12-23T02:28:00Z' },
      { reviewId: REVIEW_ID_2, sessionId: 's-another', fileName: '另一份.docx', status: 'completed', configVersion: 4, configSource: 'enterprise', checklistLabel: '企业审查清单', updatedAt: '2026-12-23T02:29:00Z' },
    ];
    const contractListReviews = vi.fn(async (req?: { sessionId?: string }) => ({
      reviews: req?.sessionId ? allReviews.filter((r) => r.sessionId === req.sessionId) : allReviews,
    }));
    const contractPreflight = vi.fn().mockResolvedValue(makePreflight());
    const { rerender, api, actions } = renderSurface({ createSession, contractListReviews, contractPreflight }, {}, { sessionId: null });
    await screen.findAllByTestId('recent-row');
    expect(screen.getAllByTestId('recent-row')).toHaveLength(2);
    expect(contractListReviews).toHaveBeenLastCalledWith();
    expect(api.contractListReviews.mock.calls.some((c: any[]) => c[0]?.sessionId)).toBe(false);
    // 模拟新会话绑定（父级把 sessionId 从 null 更新为 s-new）
    rerender(
      <ContractAgentSurface
        agent={AGENT}
        sessionId="s-new"
        mode="live"
        session={makeSession()}
        actions={actions}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getAllByTestId('recent-row')).toHaveLength(2);
    expect(contractListReviews).toHaveBeenCalledTimes(1);
    expect(contractListReviews.mock.calls.every((c: any[]) => c.length === 0 || c[0] === undefined)).toBe(true);
  });

  it('草稿态点击已有 review 能打开：contractGetReview 使用记录所属 sessionId，结果读写也用它', async () => {
    const record = makeReviewRecord({ meta: { sessionId: 's-old' } });
    const contractListReviews = vi.fn().mockResolvedValue({
      reviews: [{
        reviewId: REVIEW_ID,
        sessionId: 's-old',
        fileName: DOCUMENT_NAME,
        status: 'completed',
        configVersion: 3,
        configSource: 'enterprise',
        checklistLabel: '辰普森标准清单 v3',
        updatedAt: '2026-12-23T02:28:00Z',
        documentPath: DOCUMENT_PATH,
      }],
    });
    const contractGetReview = vi.fn().mockResolvedValue(record);
    const contractSaveDecision = vi.fn().mockResolvedValue({ ok: true });
    const ctx = renderSurface({ contractListReviews, contractGetReview, contractSaveDecision }, {}, { sessionId: null });
    await screen.findByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('result-summary');
    expect(contractGetReview).toHaveBeenCalledWith({ sessionId: 's-old', reviewId: REVIEW_ID });
    fireEvent.click(screen.getByTestId('accept-finding'));
    await waitFor(() => expect(contractSaveDecision).toHaveBeenCalledTimes(1));
    expect(contractSaveDecision.mock.calls[0][0]).toMatchObject({ sessionId: 's-old', reviewId: REVIEW_ID });
    expect(ctx.actions.openSession).not.toHaveBeenCalled();
  });

  it('BLOCK C: 草稿→旧 review→重新审核保留进度页，不被 history 恢复覆盖且 getReview 只调 1 次', async () => {
    const record = makeReviewRecord({ meta: { sessionId: 's-old' } });
    const contractListReviews = vi.fn().mockResolvedValue({
      reviews: [{
        reviewId: REVIEW_ID,
        sessionId: 's-old',
        fileName: DOCUMENT_NAME,
        status: 'completed',
        configVersion: 3,
        configSource: 'enterprise',
        checklistLabel: '辰普森标准清单 v3',
        updatedAt: '2026-12-23T02:28:00Z',
        documentPath: DOCUMENT_PATH,
      }],
    });
    const contractGetReview = vi.fn().mockResolvedValue(record);
    const contractStartReview = vi.fn().mockResolvedValue({
      ok: true, reviewId: REVIEW_ID_2, sessionId: 's-old', resumed: false,
    });
    const ctx = renderSurface({ contractListReviews, contractGetReview, contractStartReview }, {}, { sessionId: null });
    await screen.findAllByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('result-summary');
    expect(contractGetReview).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('rereview'));
    await screen.findByTestId('rereview-panel');
    fireEvent.click(screen.getByTestId('confirm-rereview'));
    await waitFor(() => expect(contractStartReview).toHaveBeenCalledTimes(1));
    expect(contractStartReview.mock.calls[0][0]).toMatchObject({ sessionId: 's-old' });
    await screen.findByTestId('contract-progress');
    expect(ctx.actions.focusSession).toHaveBeenCalledWith('s-old');

    // 模拟 App 收到 focusSession 后把当前工作面切成 s-old 的 history 模式；旧实现会触发历史恢复 effect 覆盖结果页。
    ctx.rerender(
      <ContractAgentSurface
        agent={AGENT}
        sessionId="s-old"
        mode="history"
        session={makeSession()}
        actions={ctx.actions}
      />,
    );
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    expect(screen.getByTestId('contract-progress')).toBeTruthy();
    expect(screen.queryByTestId('result-summary')).toBeNull();
    expect(contractGetReview).toHaveBeenCalledTimes(1);
  });

  it('BLOCK D: live 同会话起审后切到历史旧会话仍能加载（不会被一次置位永久跳过）', async () => {
    const oldRecord = makeReviewRecord({ meta: { sessionId: 's-old' } });
    const contractListReviews = vi.fn().mockResolvedValue({
      reviews: [{
        reviewId: REVIEW_ID,
        sessionId: 's-old',
        fileName: DOCUMENT_NAME,
        status: 'completed',
        configVersion: 3,
        configSource: 'enterprise',
        checklistLabel: '辰普森标准清单 v3',
        updatedAt: '2026-12-23T02:28:00Z',
        documentPath: DOCUMENT_PATH,
      }],
    });
    const contractGetReview = vi.fn().mockResolvedValue(oldRecord);
    const contractStartReview = vi.fn().mockResolvedValue({
      ok: true, reviewId: REVIEW_ID_2, sessionId: 's-new', resumed: false,
    });
    const ctx = renderSurface(
      { contractListReviews, contractGetReview, contractStartReview },
      {},
      { sessionId: 's-new' },
    );
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    await screen.findAllByTestId('recent-row');
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    fireEvent.click(screen.getByTestId('start-review'));
    await screen.findByTestId('contract-progress');
    expect(ctx.actions.focusSession).not.toHaveBeenCalled();
    // live 同会话起审不应触发旧 review 读取
    expect(contractGetReview).not.toHaveBeenCalled();

    // 从侧栏切到另一个历史会话 s-old：必须触发历史恢复并用 s-old 读旧 review
    ctx.rerender(
      <ContractAgentSurface
        agent={AGENT}
        sessionId="s-old"
        mode="history"
        session={makeSession()}
        actions={ctx.actions}
      />,
    );
    await screen.findByTestId('result-summary');
    expect(contractGetReview).toHaveBeenCalledWith({ sessionId: 's-old', reviewId: REVIEW_ID });
    expect(contractGetReview).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('contract-progress')).toBeNull();
  });

  it('history A→B→A 切换：每次切到不同/回到旧会话都能重新加载对应 review', async () => {
    const contractListReviews = vi.fn().mockResolvedValue({
      reviews: [
        { reviewId: REVIEW_ID, sessionId: 's-a', fileName: 'A.docx', status: 'completed', configVersion: 3, configSource: 'enterprise', checklistLabel: '辰普森标准清单 v3', updatedAt: '2026-12-23T02:28:00Z', documentPath: DOCUMENT_PATH },
        { reviewId: REVIEW_ID_2, sessionId: 's-b', fileName: 'B.docx', status: 'completed', configVersion: 3, configSource: 'enterprise', checklistLabel: '辰普森标准清单 v3', updatedAt: '2026-12-23T02:29:00Z', documentPath: DOCUMENT_PATH },
      ],
    });
    const contractGetReview = vi.fn(async (req: any) => makeReviewRecord({
      meta: { sessionId: req.sessionId, document: { fileName: `${req.sessionId}.docx`, path: DOCUMENT_PATH, kind: 'docx' } },
      result: { ...makeReviewRecord().result!, reviewId: req.reviewId, sessionId: req.sessionId },
    }));
    const ctx = renderSurface({ contractListReviews, contractGetReview }, {}, { sessionId: null });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    await screen.findAllByTestId('recent-row');
    const rerenderHistory = (sid: string) => ctx.rerender(
      <ContractAgentSurface
        agent={AGENT}
        sessionId={sid}
        mode="history"
        session={makeSession()}
        actions={ctx.actions}
      />,
    );
    rerenderHistory('s-a');
    await waitFor(() => expect(contractGetReview).toHaveBeenCalledTimes(1));
    expect(contractGetReview.mock.calls[0][0]).toMatchObject({ sessionId: 's-a', reviewId: REVIEW_ID });
    await screen.findByTestId('result-summary');
    rerenderHistory('s-b');
    await waitFor(() => expect(contractGetReview).toHaveBeenCalledTimes(2));
    expect(contractGetReview.mock.calls[1][0]).toMatchObject({ sessionId: 's-b', reviewId: REVIEW_ID_2 });
    rerenderHistory('s-a');
    await waitFor(() => expect(contractGetReview).toHaveBeenCalledTimes(3));
    expect(contractGetReview.mock.calls[2][0]).toMatchObject({ sessionId: 's-a', reviewId: REVIEW_ID });
  });

  it('focusSession 抛错时不抑制该会话后续 history 加载', async () => {
    const record = makeReviewRecord({ meta: { sessionId: 's-old' } });
    const contractListReviews = vi.fn().mockResolvedValue({
      reviews: [{ reviewId: REVIEW_ID, sessionId: 's-old', fileName: DOCUMENT_NAME, status: 'completed', configVersion: 3, configSource: 'enterprise', checklistLabel: '辰普森标准清单 v3', updatedAt: '2026-12-23T02:28:00Z', documentPath: DOCUMENT_PATH }],
    });
    const contractGetReview = vi.fn().mockResolvedValue(record);
    const contractStartReview = vi.fn().mockResolvedValue({ ok: true, reviewId: REVIEW_ID_2, sessionId: 's-old', resumed: false });
    const focusSession = vi.fn(() => { throw new Error('nav failed'); });
    const ctx = renderSurface(
      { contractListReviews, contractGetReview, contractStartReview },
      { focusSession },
      { sessionId: null },
    );
    await screen.findAllByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('result-summary');
    expect(contractGetReview).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('rereview'));
    await screen.findByTestId('rereview-panel');
    fireEvent.click(screen.getByTestId('confirm-rereview'));
    await waitFor(() => expect(contractStartReview).toHaveBeenCalledTimes(1));
    await screen.findByTestId('contract-progress');
    expect(focusSession).toHaveBeenCalledWith('s-old');
    // focusSession 抛错未真正切 history：之后切 history 仍应加载 s-old（不被误标已处理）
    ctx.rerender(
      <ContractAgentSurface
        agent={AGENT}
        sessionId="s-old"
        mode="history"
        session={makeSession()}
        actions={ctx.actions}
      />,
    );
    await waitFor(() => expect(contractGetReview).toHaveBeenCalledTimes(2));
    expect(contractGetReview.mock.calls[1][0]).toMatchObject({ sessionId: 's-old', reviewId: REVIEW_ID });
    await screen.findByTestId('result-summary');
  });

  it('03/04 折叠默认值来自 configSummary/preflight，展开修改后重装审查范围，开始审核传入确认值且连点一次', async () => {
    const { api, actions } = await enterConfirm({
      contractStartReview: vi.fn().mockResolvedValue({ reviewId: REVIEW_ID }),
    });
    expect(actions.chooseDocument).toHaveBeenCalledWith({ extensions: ['pdf', 'docx', 'txt'] });
    expect(api.contractPreflight).toHaveBeenCalledWith({ sessionId: 's-1', documentPath: DOCUMENT_PATH, source: 'chooser' });
    expect(screen.getByText('审核前确认')).toBeTruthy();
    expect(screen.getByText(DOCUMENT_NAME)).toBeTruthy();
    expect(screen.getByTestId('confirm-contract-type').textContent).toContain('软件合同');
    expect(screen.getByTestId('confirm-contract-type').textContent).toContain('自动识别 · 置信度 88%');
    expect(screen.getByTestId('confirm-my-role').textContent).toContain('乙方');
    expect(screen.getByTestId('confirm-checklist').textContent).toContain('辰普森标准清单 v3');
    expect(screen.getByTestId('confirm-checklist').textContent).toContain('38 条启用');
    expect(screen.getByTestId('confirm-template').textContent).toContain('2026 版模板');
    expect(screen.getByTestId('confirm-template').textContent).toContain('2026');
    expect(screen.getByTestId('confirm-business-lines').textContent).toContain('软件');
    expect(screen.queryByTestId('select-contract-type')).toBeNull();
    expect(screen.getByTestId('range-rules').textContent).toContain('38 条启用');
    expect(screen.getByTestId('range-template').textContent).toContain('2026 版模板');
    expect(screen.getByTestId('confirm-knowledge-notice').textContent).toContain('部分知识库你无权访问（1 个）');

    // 展开调整
    fireEvent.click(screen.getByTestId('toggle-adjust'));
    expect(screen.getByTestId('select-contract-type')).toBeTruthy();
    fireEvent.change(screen.getByTestId('select-contract-type'), { target: { value: 'service' } });
    fireEvent.change(screen.getByTestId('select-my-role'), { target: { value: 'party_a' } });
    await waitFor(() => {
      const draftCalls = api.contractPreflight.mock.calls.filter((c: any[]) => c[0]?.draftInput);
      expect(draftCalls.length).toBeGreaterThanOrEqual(2);
      expect(draftCalls[draftCalls.length - 1][0].draftInput).toMatchObject({
        contractType: 'service',
        myRole: 'party_a',
        templateId: 'tpl-2026',
      });
    });
    // 取消 BIM 业务线后规则数变化（mock: 34 + 0 + 0 = 34）
    const bimCheckbox = screen.getByLabelText('BIM') as HTMLInputElement;
    fireEvent.click(bimCheckbox);
    await waitFor(() => expect(screen.getByTestId('range-rules').textContent).toContain('34 条启用'));

    // 连点开始审核只调用一次，且载荷是用户确认值
    const startBtn = screen.getByTestId('start-review');
    fireEvent.click(startBtn);
    fireEvent.click(startBtn);
    await waitFor(() => expect(api.contractStartReview).toHaveBeenCalledTimes(1));
    expect(api.contractStartReview).toHaveBeenCalledWith({
      sessionId: 's-1',
      documentPath: DOCUMENT_PATH,
      input: {
        contractType: 'service',
        myRole: 'party_a',
        businessLines: ['software'],
        templateId: 'tpl-2026',
      },
    });
    await screen.findByTestId('contract-progress');
  });

  it('03b 单文件限制：拖入多文件只取第一份并忽略其余；取消/更换文件重置', async () => {
    const { api, actions } = renderSurface();
    await screen.findByTestId('dropzone');
    const dropzone = screen.getByTestId('dropzone');
    const fileA = { name: 'A.docx', path: 'C:/tmp/A.docx' };
    const fileB = { name: 'B.pdf', path: 'C:/tmp/B.pdf' };
    fireEvent.drop(dropzone, { dataTransfer: { files: [fileA, fileB] } });
    await screen.findByTestId('confirm-contract-type');
    expect(api.grantDroppedDocument).toHaveBeenCalledWith(fileA);
    expect(api.contractPreflight).toHaveBeenCalledWith({ sessionId: 's-1', documentPath: 'C:/tmp/A.docx', source: 'drop' });
    expect(screen.getByTestId('ignored-multi-files').textContent).toContain('已忽略其余 1 个文件');
    expect(actions.chooseDocument).not.toHaveBeenCalled();
    // 取消重置回工作台
    fireEvent.click(screen.getByText('取消'));
    await screen.findByTestId('dropzone');
    expect(screen.queryByTestId('confirm-contract-type')).toBeNull();
    // 更换文件重新走 chooseDocument + 重置
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    expect(actions.chooseDocument).toHaveBeenCalledTimes(1);
    actions.chooseDocument.mockResolvedValueOnce({ path: 'C:/tmp/另一个合同.docx' });
    fireEvent.click(screen.getByText('更换文件'));
    await waitFor(() => expect(api.contractPreflight).toHaveBeenCalledWith({ sessionId: 's-1', documentPath: 'C:/tmp/另一个合同.docx', source: 'chooser' }));
  });

  it('03c preflight 失败常驻可读、可重试', async () => {
    const preflight = vi.fn()
      .mockRejectedValueOnce(new Error('{"stack":"secret"}'))
      .mockResolvedValueOnce(makePreflight());
    renderSurface({ contractPreflight: preflight });
    await screen.findByTestId('dropzone');
    fireEvent.click(screen.getByTestId('upload'));
    const err = await screen.findByTestId('preflight-error');
    expect(err.textContent).toContain('无法完成审核前识别');
    expect(err.textContent).not.toContain('无法读取合同内容，请更换文件后重试');
    expect(err.textContent).not.toContain('secret');
    expect(err.textContent).not.toContain('{');
    fireEvent.click(within(err).getByText('重试'));
    await screen.findByTestId('confirm-contract-type');
  });

  it('拖拽 File 必须先在主进程授权，授权失败不发起 preflight 且显示具体原因', async () => {
    const grantDroppedDocument = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'DOCUMENT_UNSUPPORTED', message: 'secret internal fs message' },
    });
    const { api } = renderSurface({ grantDroppedDocument });
    await screen.findByTestId('dropzone');
    const dropzone = screen.getByTestId('dropzone');
    const file = { name: '合同（中文）.pdf', path: 'C:/tmp/合同（中文）.pdf' };
    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });
    const err = await screen.findByTestId('preflight-error');
    expect(grantDroppedDocument).toHaveBeenCalledWith(file);
    expect(err.textContent).toContain('暂不支持读取该文件类型');
    expect(err.textContent).not.toContain('secret internal fs message');
    expect(err.textContent).not.toContain('无法读取合同内容，请更换文件后重试');
    expect(api.contractPreflight).not.toHaveBeenCalled();
  });

  it('拖拽授权成功后走 drop source 完成 preflight，并在成功后发布文件名标题', async () => {
    const path = 'D:/OneDrive/项目/采购合同（2026）.pdf';
    const grantDroppedDocument = vi.fn().mockResolvedValue({ ok: true, path });
    const { api } = renderSurface({ grantDroppedDocument });
    await screen.findByTestId('dropzone');
    const file = { name: '采购合同（2026）.pdf', path };
    fireEvent.drop(screen.getByTestId('dropzone'), { dataTransfer: { files: [file] } });
    await screen.findByTestId('confirm-contract-type');
    expect(grantDroppedDocument).toHaveBeenCalledWith(file);
    expect(grantDroppedDocument.mock.invocationCallOrder[0]).toBeLessThan(api.contractPreflight.mock.invocationCallOrder[0]);
    expect(api.contractPreflight).toHaveBeenCalledWith({ sessionId: 's-1', documentPath: path, source: 'drop' });
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('s-1', '采购合同（2026）', 'agent'));
  });

  it('新 surface 选择文件即发布标题（不依赖 LegacySurface）', async () => {
    const { api } = renderSurface();
    await waitFor(() => expect(api.contractConfigState).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith(
      's-1',
      '软件委托开发合同（2026-03）'.slice(0, 20),
      'agent',
    ));
    expect(api.grantDroppedDocument).not.toHaveBeenCalled();
  });

  it('preflight 失败时不会提前发布文件名标题', async () => {
    const { api } = renderSurface({
      contractPreflight: vi.fn().mockResolvedValue({ ok: false, error: { code: 'DOCUMENT_DENIED' } }),
    });
    await waitFor(() => expect(api.contractConfigState).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('preflight-error');
    expect(api.setChatTitle).not.toHaveBeenCalled();
  });

  it('preflight 失败按错误码给出可操作文案，不再统一成通用失败文案', async () => {
    const cases: Array<[string, string]> = [
      ['DOCUMENT_PERMISSION_DENIED', '访问权限'],
      ['DOCUMENT_CLOUD_NOT_LOCAL', '尚未下载到本地'],
      ['DOCUMENT_UNSUPPORTED', '暂不支持读取该文件类型'],
      ['DOCUMENT_MISSING', '不存在'],
      ['DOCUMENT_PARSE_FAILED', '解析失败'],
    ];
    for (const [code, expected] of cases) {
      const { api } = renderSurface({
        contractPreflight: vi.fn().mockResolvedValue({ ok: false, error: { code, message: 'RAW_SECRET_MESSAGE' } }),
      });
      await waitFor(() => expect(api.contractConfigState).toHaveBeenCalled());
      fireEvent.click(screen.getByTestId('upload'));
      const err = await screen.findByTestId('preflight-error');
      expect(err.textContent).toContain(expected);
      expect(err.textContent).not.toContain('RAW_SECRET_MESSAGE');
      expect(err.textContent).not.toContain('无法读取合同内容，请更换文件后重试');
      cleanup();
      clearSparkii();
    }
  });
});

describe('W6 进度（05）与跨页保持', () => {
  it('05 执行中显示四阶段与版本固定，可取消且连点一次；进度事件/轮询更新', async () => {
    const cancel = vi.fn().mockResolvedValue({ ok: true });
    const progress = makeRunningProgress();
    const { api, actions } = renderSurface({
      contractStartReview: vi.fn().mockResolvedValue({ reviewId: REVIEW_ID, progress }),
      contractGetReview: vi.fn().mockResolvedValue(makeReviewRecord({ progress })),
      contractCancelReview: cancel,
    });
    await screen.findByTestId('dropzone');
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    fireEvent.click(screen.getByTestId('start-review'));
    await screen.findByTestId('contract-progress');
    expect(screen.getByText('正在按辰普森标准清单 v3 审核 · 本次使用企业配置 v3（固定不随新版本变化）。')).toBeTruthy();
    expect(screen.getByText('可以离开此页。')).toBeTruthy();
    expect(screen.getByTestId('progress-current-group').textContent).toContain('金额、税费与付款');
    const viewResult = screen.getByTestId('open-result') as HTMLButtonElement;
    expect(viewResult.disabled).toBe(true);
    const cancelBtn = screen.getByTestId('cancel-review') as HTMLButtonElement;
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    expect(cancel).toHaveBeenCalledWith({ sessionId: 's-1', reviewId: REVIEW_ID });
    await screen.findByTestId('resume-cancelled-review');
    // 返回工作台后进行中/已取消不显示为审核中
    fireEvent.click(screen.getByLabelText('返回工作台'));
    await screen.findByTestId('dropzone');
    expect(actions.newSession).toBeDefined();
    expect(api.contractCancelReview).toHaveBeenCalledTimes(1);
  });

  it('05b 切走页面再回到进度页，阶段进度保持', async () => {
    const progress = makeRunningProgress();
    renderSurface({
      contractStartReview: vi.fn().mockResolvedValue({ reviewId: REVIEW_ID, progress }),
      contractGetReview: vi.fn().mockResolvedValue(makeReviewRecord({ progress })),
    });
    await screen.findByTestId('dropzone');
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    fireEvent.click(screen.getByTestId('start-review'));
    await screen.findByTestId('contract-progress');
    expect(screen.getByTestId('contract-progress').textContent).toContain('核对原文');
    fireEvent.click(screen.getByText('返回工作台'));
    const strip = await screen.findByTestId('resume-strip');
    expect(strip.textContent).toContain('核对原文');
    fireEvent.click(screen.getByTestId('resume-review'));
    await screen.findByTestId('contract-progress');
    expect(screen.getByTestId('contract-progress').textContent).toContain('核对原文');
  });
});

describe('W6 结果页（06/07/08/15）', () => {
  async function openResult(resultOver: Record<string, unknown> = {}, apiOver: Record<string, unknown> = {}, actionsOver: Record<string, unknown> = {}) {
    const record = makeReviewRecord({ result: { ...makeReviewRecord().result!, ...(resultOver as any) } });
    const text = (actionsOver as any).text ?? DOCUMENT_TEXT;
    const ctx = renderSurface({
      contractListReviews: vi.fn().mockResolvedValue(completedReviewList()),
      contractGetReview: vi.fn().mockResolvedValue(record),
      parseDocumentPreview: vi.fn().mockResolvedValue({
        ok: true,
        text,
        engine: 'txt',
        structure: { parserVersion: 'doc-struct-v1', text, blocks: [], pages: [] },
      }),
      ...apiOver,
    }, actionsOver);
    await screen.findByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('result-summary');
    return ctx;
  }

  it('06 三栏结果页：四计数分开、要素表、模板摘要、筛选需法务/需确认、依据与原文定位', async () => {
    const { container } = await openResult();
    expect(screen.getByTestId('finding-list')).toBeTruthy();
    expect(screen.getByTestId('contract-document-pane')).toBeTruthy();
    expect(screen.getByTestId('finding-detail')).toBeTruthy();
    expect(screen.getByTestId('count-mustFix').textContent).toContain('2');
    expect(screen.getByTestId('count-negotiate').textContent).toContain('1');
    expect(screen.getByTestId('count-lowConfirm').textContent).toContain('2');
    expect(screen.getByTestId('count-needsLegal').textContent).toContain('1');
    expect(screen.getByTestId('result-summary').textContent).toContain('上海锐思网络科技有限公司');
    expect(screen.getByTestId('result-summary').textContent).toContain('860,000');
    expect(screen.getByTestId('result-summary').textContent).toContain('120 个自然日');
    expect(screen.getByTestId('result-summary').textContent).toContain('40% · 60%');
    // 模板摘要 ok/evaluated
    const tpl = screen.getByTestId('template-summary');
    expect(tpl.textContent).toContain('2026 版模板 · 2026');
    expect(tpl.textContent).toContain('使用当前模板：是');
    expect(tpl.textContent).toContain('锁定条款 12 条：通过 10 / 改动 1 / 缺失 1');
    expect(tpl.textContent).toContain('可填字段 18 项：已填 15 / 缺 2');
    expect(tpl.textContent).toContain('可填字段待人工确认 1 项');
    expect(screen.getByTestId('result-knowledge-notice').textContent).toContain('部分知识库你无权访问（1 个）');
    // 默认选中必改项并定位原文
    await waitFor(() => expect(screen.getByTestId('focus-status').textContent).toContain('已定位原文'));
    expect(screen.getByTestId('finding-detail').textContent).toContain('付款节点未与验收挂钩');
    expect(screen.getByTestId('finding-detail').textContent).toContain('《中华人民共和国民法典》第五百零九条（v2026.12）');
    expect(screen.getByTestId('finding-detail').textContent).toContain('《软件项目付款管理办法》');

    // 需确认筛选：low 项都在（含 low+priority），需确认徽标单独存在
    fireEvent.click(screen.getByTestId('filter-lowConfirm'));
    expect(screen.getByTestId('finding-list').textContent).toContain('违约金无上限');
    expect(screen.getByTestId('finding-list').textContent).toContain('验收标准不明确');
    expect(screen.getByTestId('finding-list').textContent).not.toContain('付款节点与验收挂钩');
    expect(screen.getAllByTestId('needs-confirm-badge').length).toBeGreaterThan(0);

    // 需法务筛选：只含 legal_confirm 默认项，绝不含 low+priority
    fireEvent.click(screen.getByTestId('filter-needsLegal'));
    expect(screen.getByTestId('finding-list').textContent).toContain('源代码交付范围未限定');
    expect(screen.getByTestId('finding-list').textContent).not.toContain('违约金无上限');
    expect(screen.getByTestId('finding-list').textContent).not.toContain('验收标准不明确');
    expect(screen.getByTestId('finding-detail').textContent).toContain('已标记需法务确认（随审查意见书导出给法务）');
    expect(container.textContent).not.toContain('待李静处理');
    expect(container.textContent).not.toContain('平台待办');

    // 全部 → 选中无法条项显示精确 not_found 文案
    fireEvent.click(screen.getByTestId('filter-all'));
    const itemB = screen.getByTestId('finding-item-rule:pay-02#cp1');
    fireEvent.click(itemB);
    expect(screen.getByTestId('no-legal-basis').textContent).toContain('未在法规库找到对应依据');
  });

  it('07 需法务手动标记与撤销：needsLegal 计数/筛选随 decisions 重算', async () => {
    const save = vi.fn().mockResolvedValue({ ok: true });
    const { api } = await openResult({}, { contractSaveDecision: save });
    // 选中规则项（非 legal_confirm）
    fireEvent.click(screen.getByTestId('finding-item-rule:pay-02#cp1'));
    expect(screen.getByTestId('count-needsLegal').textContent).toContain('1');
    fireEvent.click(screen.getByTestId('toggle-needs-legal'));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's-1',
      reviewId: REVIEW_ID,
      reviewPointId: 'rule:pay-02#cp1',
      action: 'needs_legal',
      needsLegal: true,
    })));
    await waitFor(() => expect(screen.getByTestId('count-needsLegal').textContent).toContain('2'));
    expect(screen.getByTestId('needs-legal-notice').textContent).toContain('已标记需法务确认（随审查意见书导出给法务）');
    fireEvent.click(screen.getByTestId('filter-needsLegal'));
    expect(screen.getByTestId('finding-list').textContent).toContain('逾期付款责任不对等');
    // 在筛选内撤销标记（当前详情仍在）
    fireEvent.click(within(screen.getByTestId('needs-legal-notice')).getByText('撤销'));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'needs_legal', needsLegal: false })));
    await waitFor(() => expect(screen.getByTestId('count-needsLegal').textContent).toContain('1'));
    expect(api.contractSaveDecision).toHaveBeenCalledTimes(2);
  });

  it('08 采纳/让步/编辑保存/撤销：已采纳绿标、计数重算、连点只保存一次', async () => {
    let resolveSave: ((v: any) => void) | null = null;
    const save = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }))
      .mockResolvedValue({ ok: true });
    const { api } = await openResult({}, { contractSaveDecision: save });
    const accept = screen.getByTestId('accept-finding');
    fireEvent.click(accept);
    fireEvent.click(accept);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ action: 'accept', reviewPointId: 'rule:pay-01#cp1' }));
    resolveSave!({ ok: true });
    await waitFor(() => expect(screen.getByTestId('count-accepted').textContent).toContain('1'));
    // N3 统一口径：采纳后四计数仍按全部 items（与 IPC/导出 summarizeDecisions 一致），
    // “已处理”单独展示，不再把必改/建议/需确认扣成“剩余”。
    await waitFor(() => expect(screen.getByTestId('count-mustFix').textContent).toContain('2'));
    expect(screen.getByTestId('count-negotiate').textContent).toContain('1');
    expect(screen.getByTestId('count-lowConfirm').textContent).toContain('2');
    expect(screen.getByTestId('count-needsLegal').textContent).toContain('1');
    expect(screen.getByTestId('summary-line').textContent).toContain('已处理 1 处');
    expect(screen.getByTestId('summary-line').textContent).not.toContain('剩余必改');
    const textarea = screen.getByTestId('finding-final-text') as HTMLTextAreaElement;
    expect(textarea.dataset.accepted).toBe('true');
    expect(screen.getByTestId('finding-final-text').closest('.cr-edit-wrap')?.className).toContain('is-accepted');
    expect(screen.getByTestId('finding-detail').textContent).toContain('已采纳（已保存）');

    // 编辑保存（未改文本时保存按钮禁用；编辑后保存动作 edit_text）
    fireEvent.click(screen.getByTestId('reset-finding'));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'reset' })));
    await waitFor(() => expect(screen.getByTestId('accept-finding')).toBeTruthy());
    const edit = screen.getByTestId('finding-final-text') as HTMLTextAreaElement;
    fireEvent.change(edit, { target: { value: '编辑后的改法文本：30% / 60% / 10%。' } });
    fireEvent.click(screen.getByTestId('save-edit'));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'edit_text',
      finalText: '编辑后的改法文本：30% / 60% / 10%。',
    })));
    await waitFor(() => expect((screen.getByTestId('finding-final-text') as HTMLTextAreaElement).value).toBe('编辑后的改法文本：30% / 60% / 10%。'));

    // 用让步版
    const fallbackBtn = screen.getByTestId('use-fallback');
    fireEvent.click(fallbackBtn);
    await waitFor(() => expect(api.contractSaveDecision).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'use_fallback' })));
    await waitFor(() => expect(screen.getByTestId('finding-detail').textContent).toContain('可让步'));
    await waitFor(() => expect((screen.getByTestId('finding-final-text') as HTMLTextAreaElement).value).toContain('质保金 10%'));
  });

  it('08b 编辑保存失败：未保存文本与错误提示常驻（fake timers 60s 仍在），成功后可重试', async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(new Error('{"secret":"stack"}'))
      .mockResolvedValueOnce({ ok: true });
    await openResult({}, { contractSaveDecision: save });
    const textarea = screen.getByTestId('finding-final-text') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '未保存文本' } });
    fireEvent.click(screen.getByTestId('save-edit'));
    const err = await screen.findByTestId('decision-error');
    expect(err.getAttribute('role')).toBe('alert');
    expect(err.textContent).toContain('保存失败');
    expect(err.textContent).not.toContain('secret');
    expect(err.textContent).not.toContain('{');
    expect((screen.getByTestId('finding-final-text') as HTMLTextAreaElement).value).toBe('未保存文本');
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    expect(screen.getByTestId('decision-error')).toBeTruthy();
    vi.useRealTimers();
    fireEvent.click(screen.getByTestId('save-edit'));
    await waitFor(() => expect(screen.queryByTestId('decision-error')).toBeNull());
    expect((screen.getByTestId('finding-final-text') as HTMLTextAreaElement).value).toBe('未保存文本');
  });

  it('结果页原文定位：ambiguous / not_found 标需人工确认且不伪造高亮', async () => {
    // ambiguous：quoteB 出现两次
    const duplicated = `${DOCUMENT_TEXT}\n4.2 甲方逾期付款仅按同期贷款利率计息。`;
    const ctx1 = await openResult({}, {}, { text: duplicated });
    fireEvent.click(screen.getByTestId('finding-item-rule:pay-02#cp1'));
    await waitFor(() => expect(screen.getByTestId('focus-status').getAttribute('data-status')).toBe('ambiguous'));
    expect(screen.getByTestId('focus-status').textContent).toContain('需人工确认');
    expect(document.querySelector('[data-testid="doc-highlight"]')).toBeNull();
    ctx1.unmount();
    cleanup();
    clearSparkii();

    // not_found：文档不含 quoteB
    const missing = DOCUMENT_TEXT.replace('4.2 甲方逾期付款仅按同期贷款利率计息。', '4.2 其他约定。');
    await openResult({}, {}, { text: missing });
    fireEvent.click(screen.getByTestId('finding-item-rule:pay-02#cp1'));
    await waitFor(() => expect(screen.getByTestId('focus-status').getAttribute('data-status')).toBe('not_found'));
    expect(screen.getByTestId('focus-status').textContent).toContain('需人工确认');
    expect(document.querySelector('[data-testid="doc-highlight"]')).toBeNull();
  });

  it('重新审核：提示版本差异，新建 reviewId 且不覆盖旧记录（不传旧 reviewId/resume）', async () => {
    const start = vi.fn().mockResolvedValue({ reviewId: REVIEW_ID_2 });
    const { api } = await openResult({}, {
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        active: { configVersion: 4, updatedAt: '2026-12-24T09:00:00Z', publishedAt: '2026-12-24T09:00:00Z', publishedBy: { id: 'u', displayName: '李静' }, fetchedAt: '2026-12-24T09:01:00Z', stale: false, etagMatched: true },
        configSummary: { ...enterpriseConfig().configSummary, configVersion: 4 },
      })),
      contractStartReview: start,
      contractGetReview: vi.fn().mockResolvedValue(makeReviewRecord()),
    });
    fireEvent.click(screen.getByTestId('rereview'));
    const panel = await screen.findByTestId('rereview-panel');
    expect(panel.textContent).toContain('新建记录，不覆盖旧结果');
    expect(panel.textContent).toContain('企业配置 v3');
    expect(panel.textContent).toContain('最新企业配置为 v4');
    fireEvent.click(screen.getByTestId('confirm-rereview'));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const payload = start.mock.calls[0][0];
    expect(payload).toMatchObject({
      sessionId: 's-1',
      documentPath: DOCUMENT_PATH,
      input: { contractType: 'software', myRole: 'party_b', businessLines: ['software'] },
    });
    expect(payload.reviewId).toBeUndefined();
    expect(payload.resume).toBeUndefined();
    await screen.findByTestId('contract-progress');
    expect(api.contractGetReview).toHaveBeenCalled();
  });

  it('15 宽屏：1440 下结果页使用宽屏三栏 class（336/自适应/360）', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    try {
      await openResult();
      const page = screen.getByTestId('contract-result');
      expect(page.className).toContain('is-wide');
      expect(page.getAttribute('data-wide')).toBe('true');
      expect(page.querySelector('.cr-panes')?.className).toContain('cr-panes--wide');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: original });
    }
  });
});

describe('W6 导出面板（09/10）', () => {
  async function openExport(apiOver: Record<string, unknown> = {}) {
    const record = makeReviewRecord();
    const ctx = renderSurface({
      contractListReviews: vi.fn().mockResolvedValue(completedReviewList()),
      contractGetReview: vi.fn().mockResolvedValue(record),
      ...apiOver,
    });
    await screen.findByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('result-summary');
    fireEvent.click(screen.getByTestId('open-export'));
    await screen.findByTestId('export-panel');
    return ctx;
  }

  it('09 三选一卡片默认意见书、文件名联动与非法名拒绝、审批门提示、连点提交一次、成功展示路径与打开文件夹', async () => {
    let resolveExport: ((v: any) => void) | null = null;
    const exportMock = vi.fn().mockImplementation(() => new Promise((resolve) => { resolveExport = resolve; }));
    const openWorkspace = vi.fn().mockResolvedValue({ ok: true });
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => true);
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null);
    const { api } = await openExport({ contractExport: exportMock, openWorkspace });
    const dialog = screen.getByTestId('export-panel');
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByTestId('export-kind-opinion').getAttribute('aria-checked')).toBe('true');
    expect((screen.getByTestId('export-filename') as HTMLInputElement).value).toBe('软件委托开发合同（2026-03）_审查意见书.docx');
    expect(dialog.textContent).toContain('导出需经现有审批门');
    expect(dialog.textContent).toContain('output/contract-review/');
    // UI 口径：0 已采纳必须明示；“未定位”改为与导出实际 locate 结果不混淆的“原文锚点降级”，不承诺具体附录数
    expect(screen.getByTestId('export-scope-summary').textContent).toContain('已采纳 0 条');
    expect(screen.getByTestId('export-scope-summary').textContent).toContain('原文锚点降级');
    expect(screen.getByTestId('export-scope-summary').textContent).not.toMatch(/· 未定位 \d+ 条/);
    expect(screen.getByTestId('export-gate-hint').textContent).toContain('实际数量以导出结果提示为准');
    fireEvent.click(screen.getByTestId('export-kind-revised'));
    expect((screen.getByTestId('export-filename') as HTMLInputElement).value).toBe('软件委托开发合同（2026-03）_修订版.docx');
    fireEvent.click(screen.getByTestId('export-kind-clean'));
    expect((screen.getByTestId('export-filename') as HTMLInputElement).value).toBe('软件委托开发合同（2026-03）_清洁版.docx');
    // 非法文件名就地拒绝（W5 共享 validateExportFileName 拒绝式语义），不调用后端
    fireEvent.change(screen.getByTestId('export-filename'), { target: { value: '../evil.docx' } });
    expect(screen.getByTestId('filename-error').textContent).toContain('文件名不能包含');
    expect((screen.getByTestId('export-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('export-submit'));
    expect(exportMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('export-filename'), { target: { value: '合法文件名.docx' } });
    expect(screen.queryByTestId('filename-error')).toBeNull();
    const submit = screen.getByTestId('export-submit');
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(exportMock).toHaveBeenCalledTimes(1);
    expect(exportMock).toHaveBeenCalledWith({
      sessionId: 's-1',
      reviewId: REVIEW_ID,
      kind: 'clean',
      fileName: '合法文件名.docx',
    });
    expect((screen.getByTestId('export-submit') as HTMLButtonElement).disabled).toBe(true);
    resolveExport!({
      ok: true,
      kind: 'clean',
      fileName: '合法文件名.docx',
      targetPath: 'C:/ws/output/contract-review/合法文件名.docx',
      warnings: ['1 条已采纳建议因无法定位原文未自动应用'],
    });
    const success = await screen.findByTestId('export-success');
    expect(success.textContent).toContain('导出成功');
    expect(screen.getByTestId('export-target').textContent).toContain('合法文件名.docx');
    // W5 ContractExportResult.warnings：面板常驻可读提示（不丢失）
    expect(screen.getByTestId('export-warnings').textContent).toContain('1 条已采纳建议因无法定位原文未自动应用');
    fireEvent.click(screen.getByTestId('open-export-folder'));
    // 打开的是固定导出目录（不能把文件路径交给 openWorkspace 当目录）
    expect(openWorkspace).toHaveBeenCalledWith('C:/ws/output/contract-review');
    expect(screen.getByTestId('result-status-right').textContent).toContain('已导出');
    expect(alertSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(api.contractExport).toHaveBeenCalledTimes(1);
  });

  it('10 导出失败：面板内常驻错误块（人话、无 JSON/stack、无免重审承诺）、关闭×/重试/换文件名、状态栏同步', async () => {
    const exportMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: { code: 'file_busy', message: '{"secret":"stack","at":"x"}' } })
      .mockResolvedValueOnce({ ok: false, error: { code: 'approval_expired', message: 'raw server message' } });
    await openExport({ contractExport: exportMock });
    fireEvent.click(screen.getByTestId('export-submit'));
    const err = await screen.findByTestId('export-error');
    expect(err.getAttribute('role')).toBe('alert');
    expect(err.textContent).toContain('导出失败：文件被占用');
    expect(err.textContent).toContain('请关闭占用该文件的 Word 窗口后重试');
    expect(screen.getByTestId('export-panel').textContent).toContain('重试（如审批已过期，会再次提示）');
    expect(screen.getByTestId('export-panel').textContent).not.toContain('免重审');
    expect(screen.getByTestId('export-panel').textContent).not.toContain('不需要再次提交审批');
    expect(document.body.textContent).not.toContain('secret');
    expect(document.body.textContent).not.toContain('raw server message');
    expect(screen.getByTestId('result-status-right').textContent).toContain('导出失败：文件被占用');
    // fake timers 推进后错误仍在（不自动消失）
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    expect(screen.getByTestId('export-error')).toBeTruthy();
    vi.useRealTimers();
    // 重试：审批过期提示
    fireEvent.click(screen.getByTestId('export-retry'));
    await waitFor(() => expect(exportMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('export-error').textContent).toContain('审批已过期'));
    // 换文件名聚焦输入框且保留错误
    fireEvent.click(screen.getByTestId('export-change-name'));
    expect(document.activeElement).toBe(screen.getByTestId('export-filename'));
    expect(screen.getByTestId('export-error')).toBeTruthy();
    // 关闭错误块（手动）
    fireEvent.click(screen.getByTestId('export-error-close'));
    expect(screen.queryByTestId('export-error')).toBeNull();
    // 正常提交按钮仍可用（未被错误锁死）
    expect((screen.getByTestId('export-submit') as HTMLButtonElement).disabled).toBe(false);
  });
});
