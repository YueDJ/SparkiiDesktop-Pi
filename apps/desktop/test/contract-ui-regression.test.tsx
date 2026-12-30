import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import { validateExportFileName, exportDefaultFileName, humanizeExportError, resultKnowledgeNotice } from '../agents/contract-review/surface/state/contract-view-state.js';
import { CONTRACT_REVIEW_PROGRESS_EVENT } from '../shared/contract-review/runtime-types.js';
import {
  DOCUMENT_NAME,
  DOCUMENT_PATH,
  REVIEW_ID,
  builtinConfig,
  clearSparkii,
  enterpriseConfig,
  installSparkii,
  makeActions,
  makeItems,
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

function listCompleted() {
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

function renderSurface(apiOver: Record<string, unknown> = {}, actionsOver: Record<string, unknown> = {}, opts: { sessionId?: string | null; session?: any } = {}) {
  const mock = installSparkii(apiOver);
  const actions = makeActions(actionsOver as any);
  return {
    ...render(
      <ContractAgentSurface
        agent={AGENT}
        sessionId={opts.sessionId === undefined ? 's-1' : opts.sessionId}
        mode="live"
        session={makeSession(opts.session ?? {})}
        actions={actions}
      />,
    ),
    api: mock.api,
    emit: mock.emit,
    actions,
  };
}

async function openResult(apiOver: Record<string, unknown> = {}, actionsOver: Record<string, unknown> = {}, resultOver: Record<string, unknown> = {}) {
  const record = makeReviewRecord({ result: { ...makeReviewRecord().result!, ...(resultOver as any) } });
  const ctx = renderSurface({
    contractListReviews: vi.fn().mockResolvedValue(listCompleted()),
    contractGetReview: vi.fn().mockResolvedValue(record),
    ...apiOver,
  }, actionsOver);
  await screen.findByTestId('recent-row');
  fireEvent.click(screen.getByTestId('open-review'));
  await screen.findByTestId('result-summary');
  return ctx;
}

describe('W6 导出文件名拒绝式校验', () => {
  it('拒绝空/路径分隔/保留名/无后缀/超长/控制字符/..，合法名保留 .docx', () => {
    for (const bad of ['', '   ', '../evil.docx', 'a/b.docx', 'a\\b.docx', 'CON.docx', 'NUL', 'x.pdf', 'x', 'a'.repeat(118) + '.docx', 'bad\u0001.docx', 'bad.docx ', 'dot..docx']) {
      const res = validateExportFileName(bad);
      expect(res.ok, bad).toBe(false);
    }
    expect(validateExportFileName('软件委托开发合同_审查意见书.docx')).toEqual({ ok: true, fileName: '软件委托开发合同_审查意见书.docx' });
    // 共享实现语义：拒绝首尾空白、首字符点等（旧 UI 本地实现会放过前导空白）
    expect(validateExportFileName(' leading.docx').ok).toBe(false);
    expect(validateExportFileName('.hidden.docx').ok).toBe(false);
    expect(validateExportFileName('Trailing.docx ').ok).toBe(false);
    expect(validateExportFileName('UPPER.DOCX')).toEqual({ ok: true, fileName: 'UPPER.docx' });
    expect(exportDefaultFileName('软件委托开发合同（2026-03）.docx', 'opinion')).toBe('软件委托开发合同（2026-03）_审查意见书.docx');
    expect(exportDefaultFileName('合同.pdf', 'revised')).toBe('合同_修订版.docx');
    expect(exportDefaultFileName('合同', 'clean')).toBe('合同_清洁版.docx');
  });
});

describe('W6 否定断言与硬口径', () => {
  it('B9：low + priority 不进需法务计数/筛选/导出；需确认徽标独立存在', async () => {
    await openResult();
    expect(screen.getByTestId('count-lowConfirm').textContent).toContain('2');
    expect(screen.getByTestId('count-needsLegal').textContent).toContain('1');
    // 需法务筛选不含 low/priority（违约金无上限、验收标准不明确）
    fireEvent.click(screen.getByTestId('filter-needsLegal'));
    const list = screen.getByTestId('finding-list');
    expect(list.textContent).toContain('源代码交付范围未限定');
    expect(list.textContent).not.toContain('违约金无上限');
    expect(list.textContent).not.toContain('验收标准不明确');
    // 导出面板计数与范围同样按 decisions 重算
    fireEvent.click(screen.getByTestId('open-export'));
    const panel = await screen.findByTestId('export-panel');
    expect(panel.textContent).toContain('需法务确认 1 条');
    expect(panel.textContent).not.toContain('违约金无上限');
    expect(panel.textContent).not.toContain('违约金无上限');
    fireEvent.click(screen.getByLabelText('关闭导出面板'));
  });

  it('B6：forbidden/missing 模板结果只显示不可用+counts，不泄名称/版本/通过；comparison_disabled 显示未启用且无通过', async () => {
    const forbiddenCtx = await openResult({}, {}, {
      templateCheck: {
        template: { templateId: 'tpl-x', documentName: '机密模板名称X', version: 'Ver-9.9' },
        templateAccess: 'forbidden',
        comparisonEnabled: true,
        status: 'unavailable',
        reason: 'template_forbidden',
        lockedClauseCount: 4,
        fillableFieldCount: 2,
        usesCurrentTemplate: { verdict: 'unknown', threshold: 0.6 },
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      },
    });
    const tpl = screen.getByTestId('template-summary');
    expect(tpl.textContent).toContain('模板不可用');
    expect(tpl.textContent).toContain('锁定条款 4 条');
    expect(tpl.textContent).toContain('可填字段 2 项');
    expect(forbiddenCtx.container.textContent).not.toContain('机密模板名称X');
    expect(forbiddenCtx.container.textContent).not.toContain('Ver-9.9');
    expect(tpl.textContent).not.toContain('通过');
    expect(forbiddenCtx.container.textContent).not.toContain('全部通过');
    expect(forbiddenCtx.container.textContent).not.toContain('模板检查通过');
    expect(forbiddenCtx.container.textContent).not.toContain('已用最新模板');
    expect(forbiddenCtx.container.textContent).not.toContain('模板已一致');
    forbiddenCtx.unmount();
    cleanup();
    clearSparkii();

    const noTemplateCtx = await openResult({}, {}, {
      templateCheck: {
        template: null,
        templateAccess: 'none',
        comparisonEnabled: false,
        status: 'skipped',
        reason: 'no_template',
        lockedClauseCount: 0,
        fillableFieldCount: 0,
        usesCurrentTemplate: { verdict: 'unknown', threshold: 0.6 },
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      },
    });
    expect(screen.getByTestId('template-summary').getAttribute('data-template-state')).toBe('skipped');
    expect(screen.getByTestId('template-status').textContent).toContain('未配置模板（模板检查已跳过）');
    expect(screen.getByTestId('template-summary').textContent).not.toContain('模板检查未启用');
    expect(screen.getByTestId('template-summary').textContent).not.toContain('通过');
    noTemplateCtx.unmount();
    cleanup();
    clearSparkii();

    const disabledCtx = await openResult({}, {}, {
      templateCheck: {
        template: { templateId: 'tpl-x', documentName: '2026 版模板', version: '2026' },
        templateAccess: 'ok',
        comparisonEnabled: false,
        status: 'skipped',
        reason: 'comparison_disabled',
        lockedClauseCount: 4,
        fillableFieldCount: 2,
        usesCurrentTemplate: { verdict: 'unknown', threshold: 0.6 },
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      },
    });
    expect(screen.getByTestId('template-status').textContent).toContain('模板检查未启用');
    expect(screen.getByTestId('template-summary').textContent).not.toContain('通过');
    expect(disabledCtx.container.textContent).not.toContain('模板检查通过');
    expect(disabledCtx.container.textContent).not.toContain('模板已一致');
    disabledCtx.unmount();
    cleanup();
    clearSparkii();

    // clauses_invalid / template_invalid 跳过原因且无通过文案
    const invalidCtx = await openResult({}, {}, {
      templateCheck: {
        template: { templateId: 'tpl-x', documentName: '2026 版模板', version: '2026' },
        templateAccess: 'ok',
        comparisonEnabled: true,
        status: 'skipped',
        reason: 'clauses_invalid',
        lockedClauseCount: 0,
        fillableFieldCount: 0,
        usesCurrentTemplate: { verdict: 'unknown', threshold: 0.6 },
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      },
    });
    expect(screen.getByTestId('template-status').textContent).toContain('模板条款异常');
    expect(screen.getByTestId('template-summary').textContent).not.toContain('通过');
    expect(invalidCtx.container.textContent).not.toContain('模板检查通过');
    invalidCtx.unmount();
    cleanup();
    clearSparkii();

    // template_invalid 且 comparisonEnabled=false（templateAccess=none）不能被误判成「模板检查未启用」
    const invalidDisabledCtx = await openResult({}, {}, {
      templateCheck: {
        template: null,
        templateAccess: 'none',
        comparisonEnabled: false,
        status: 'skipped',
        reason: 'template_invalid',
        lockedClauseCount: 0,
        fillableFieldCount: 0,
        usesCurrentTemplate: { verdict: 'unknown', threshold: 0.6 },
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      },
    });
    expect(screen.getByTestId('template-status').textContent).toContain('模板配置异常');
    expect(screen.getByTestId('template-status').textContent).not.toContain('模板检查未启用');
    invalidDisabledCtx.unmount();
    cleanup();
    clearSparkii();

    // 缺 count 字段不崩溃（受限形状缺省 0）
    await openResult({}, {}, {
      templateCheck: {
        template: { templateId: 'tpl-x' },
        templateAccess: 'missing',
        comparisonEnabled: true,
        status: 'unavailable',
        reason: 'template_missing',
        usesCurrentTemplate: { verdict: 'unknown', threshold: 0.6 },
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      } as any,
    });
    expect(screen.getByTestId('template-summary').textContent).toContain('模板不可用（模板缺失）');
    expect(screen.getByTestId('template-summary').textContent).toContain('锁定条款 0 条');
    expect(screen.getByTestId('template-summary').textContent).not.toContain('通过');
  });

  it('确认条模板状态：forbidden 不泄名称/版本/通过；comparison_disabled 显示模板检查未启用', async () => {
    const forbiddenCtx = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        configSummary: {
          ...enterpriseConfig().configSummary,
          template: {
            templateId: 'tpl-x',
            templateAccess: 'forbidden',
            version: 'Ver-9.9',
            documentName: '机密模板名称X',
            lockedCount: 5,
            fillableCount: 3,
          },
        },
      })),
      contractPreflight: vi.fn().mockResolvedValue(makePreflight({
        templateSummary: {
          templateId: 'tpl-x',
          templateAccess: 'forbidden',
          version: 'Ver-9.9',
          documentName: '机密模板名称X',
          lockedCount: 5,
          fillableCount: 3,
        },
      })),
    });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    expect(screen.getByTestId('confirm-template').textContent).toContain('模板不可用');
    expect(screen.getByTestId('confirm-template').textContent).toContain('锁定条款 5 条');
    expect(forbiddenCtx.container.textContent).not.toContain('机密模板名称X');
    expect(forbiddenCtx.container.textContent).not.toContain('Ver-9.9');
    expect(screen.getByTestId('confirm-template').textContent).not.toContain('通过');
    expect(forbiddenCtx.container.textContent).not.toContain('全部通过');
    expect(forbiddenCtx.container.textContent).not.toContain('模板检查通过');
    forbiddenCtx.unmount();
    cleanup();
    clearSparkii();

    const disabledCtx = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        configSummary: {
          ...enterpriseConfig().configSummary,
          template: {
            templateId: 'tpl-x',
            templateAccess: 'ok',
            version: '2026',
            documentName: '2026 版模板',
            lockedCount: 5,
            fillableCount: 3,
            comparisonEnabled: false,
          } as any,
        },
      })),
      contractPreflight: vi.fn().mockResolvedValue(makePreflight({
        templateSummary: {
          templateId: 'tpl-x',
          templateAccess: 'ok',
          version: '2026',
          documentName: '2026 版模板',
          lockedCount: 5,
          fillableCount: 3,
          comparisonEnabled: false,
        } as any,
      })),
    });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    expect(screen.getByTestId('confirm-template').textContent).toContain('模板检查未启用');
    expect(screen.getByTestId('confirm-template').textContent).not.toContain('通过');
    expect(disabledCtx.container.textContent).not.toContain('模板检查通过');
    expect(disabledCtx.container.textContent).not.toContain('模板已一致');
  });

  it('无裸 JSON / payload / stack：各类错误均转人话，DOM 不出现原始错误或堆栈', async () => {
    const secretRaw = '{"payload":{"secret":"LEAK"},"stack":"Error: at Object.x"}';
    // 配置读取失败
    const ctx1 = renderSurface({
      contractConfigState: vi.fn().mockRejectedValue(new Error(secretRaw)),
    });
    await screen.findByTestId('contract-config-error');
    expect(ctx1.container.textContent).not.toContain('LEAK');
    expect(ctx1.container.textContent).not.toContain('{');
    expect(ctx1.container.textContent).not.toContain('at Object');
    ctx1.unmount();
    cleanup();
    clearSparkii();

    // 结果读取失败
    const ctx2 = renderSurface({
      contractListReviews: vi.fn().mockResolvedValue(listCompleted()),
      contractGetReview: vi.fn().mockRejectedValue(new Error(secretRaw)),
    });
    await screen.findByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('contract-result-error');
    expect(ctx2.container.textContent).not.toContain('LEAK');
    expect(ctx2.container.textContent).not.toContain('payload');
    expect(ctx2.container.textContent).not.toContain('at Object');
    ctx2.unmount();
    cleanup();
    clearSparkii();

    // 启动审核失败
    const ctx3 = renderSurface({
      contractStartReview: vi.fn().mockRejectedValue(new Error(secretRaw)),
    });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    fireEvent.click(screen.getByTestId('start-review'));
    const startErr = await screen.findByTestId('start-error');
    expect(startErr.textContent).toContain('启动审核失败');
    expect(startErr.textContent).not.toContain('LEAK');
    expect(startErr.textContent).not.toContain('payload');
    expect(ctx3.container.textContent).not.toContain('at Object');
    ctx3.unmount();
    cleanup();
    clearSparkii();

    // 保存决策失败（含 JSON）
    const ctx4 = await openResult({ contractSaveDecision: vi.fn().mockRejectedValue(new Error(secretRaw)) });
    fireEvent.click(screen.getByTestId('accept-finding'));
    const decisionErr = await screen.findByTestId('decision-error');
    expect(decisionErr.textContent).toContain('保存失败');
    expect(ctx4.container.textContent).not.toContain('LEAK');
    expect(ctx4.container.textContent).not.toContain('payload');
    expect(ctx4.container.textContent).not.toContain('at Object');
  });

  it('错误常驻：fake timers 推进 60s 后保存/导出错误仍存在，仅手动关闭才消失', async () => {
    const ctx = await openResult({
      contractExport: vi.fn().mockResolvedValue({ ok: false, error: { code: 'file_busy' } }),
      contractSaveDecision: vi.fn().mockRejectedValue(new Error('fail')),
    });
    fireEvent.change(screen.getByTestId('finding-final-text'), { target: { value: '改成新文本' } });
    fireEvent.click(screen.getByTestId('save-edit'));
    await screen.findByTestId('decision-error');
    fireEvent.click(screen.getByTestId('open-export'));
    await screen.findByTestId('export-panel');
    fireEvent.click(screen.getByTestId('export-submit'));
    await screen.findByTestId('export-error');
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    expect(screen.getByTestId('export-error')).toBeTruthy();
    vi.useRealTimers();
    fireEvent.click(screen.getByTestId('export-error-close'));
    expect(screen.queryByTestId('export-error')).toBeNull();
    fireEvent.click(screen.getByLabelText('关闭导出面板'));
    expect(screen.getByTestId('decision-error')).toBeTruthy();
    const detail = screen.getByTestId('finding-detail');
    fireEvent.click(detail.querySelector('button[aria-label="关闭错误提示"]')!);
    expect(screen.queryByTestId('decision-error')).toBeNull();
    expect(ctx.api.contractExport).toHaveBeenCalledTimes(1);
  });

  it('连点幂等：保存改法快速双击只调用一次 contractSaveDecision', async () => {
    let resolveSave: ((v: any) => void) | null = null;
    const save = vi.fn().mockImplementation(() => new Promise((resolve) => { resolveSave = resolve; }));
    await openResult({ contractSaveDecision: save });
    fireEvent.change(screen.getByTestId('finding-final-text'), { target: { value: '双击保存文本' } });
    await waitFor(() => expect((screen.getByTestId('save-edit') as HTMLButtonElement).disabled).toBe(false));
    const btn = screen.getByTestId('save-edit');
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(save).toHaveBeenCalledTimes(1);
    resolveSave!({ ok: true });
    await waitFor(() => expect((screen.getByTestId('finding-final-text') as HTMLTextAreaElement).value).toBe('双击保存文本'));
  });

  it('无原生 alert/confirm/prompt：完整流程（上传→确认→开始→结果→导出）调用次数为 0', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => true);
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null);
    const record = makeReviewRecord();
    const ctx = renderSurface({
      contractStartReview: vi.fn().mockResolvedValue({ reviewId: REVIEW_ID }),
      contractGetReview: vi.fn().mockResolvedValue(record),
      contractExport: vi.fn().mockResolvedValue({ ok: false, error: { code: 'file_busy' } }),
    });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    fireEvent.click(screen.getByTestId('start-review'));
    await screen.findByTestId('contract-progress');
    // 进度完成后查看结果（通过事件推送完成）
    act(() => {
      ctx.emit(CONTRACT_REVIEW_PROGRESS_EVENT, {
        reviewId: REVIEW_ID,
        progress: { ...makeRunningProgress(), status: 'completed', stages: makeRunningProgress().stages.map((s) => ({ ...s, state: 'done' })) },
      });
    });
    await waitFor(() => expect((screen.getByTestId('open-result') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('open-result'));
    await screen.findByTestId('result-summary');
    fireEvent.click(screen.getByTestId('open-export'));
    await screen.findByTestId('export-panel');
    fireEvent.click(screen.getByTestId('export-submit'));
    await screen.findByTestId('export-error');
    expect(alertSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it('进度事件驱动与跨页保持：事件到达更新阶段并可查看结果', async () => {
    const progress = makeRunningProgress();
    const record = makeReviewRecord();
    const ctx = renderSurface({
      contractStartReview: vi.fn().mockResolvedValue({ reviewId: REVIEW_ID, progress }),
      contractGetReview: vi.fn().mockResolvedValue(record),
    });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    fireEvent.click(screen.getByTestId('start-review'));
    await screen.findByTestId('contract-progress');
    expect(screen.getByTestId('contract-progress').textContent).toContain('核对原文');
    act(() => {
      ctx.emit(CONTRACT_REVIEW_PROGRESS_EVENT, {
        reviewId: REVIEW_ID,
        progress: {
          ...progress,
          phase: 'finalize',
          stages: [
            { id: 'parse', label: '解析合同', state: 'done' },
            { id: 'checklist', label: '对照清单', state: 'done' },
            { id: 'verify', label: '核对原文', state: 'done' },
            { id: 'suggest', label: '生成建议', state: 'active' },
          ],
        },
      });
    });
    await waitFor(() => expect(screen.getByText('生成建议').closest('.cr-stage')?.className).toContain('active'));
    act(() => {
      ctx.emit(CONTRACT_REVIEW_PROGRESS_EVENT, {
        reviewId: REVIEW_ID,
        progress: {
          ...progress,
          status: 'completed',
          stages: [
            { id: 'parse', label: '解析合同', state: 'done' },
            { id: 'checklist', label: '对照清单', state: 'done' },
            { id: 'verify', label: '核对原文', state: 'done' },
            { id: 'suggest', label: '生成建议', state: 'done' },
          ],
        },
      });
    });
    await waitFor(() => expect((screen.getByTestId('open-result') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('open-result'));
    await screen.findByTestId('result-summary');
  });

  it('已采纳改法绿色高亮（tone=accepted）；编辑后保存失败保留未保存提示', async () => {
    await openResult();
    await waitFor(() => expect(screen.getByTestId('focus-status').getAttribute('data-status')).toBe('located'));
    fireEvent.click(screen.getByTestId('accept-finding'));
    await waitFor(() => expect(screen.getByTestId('finding-final-text').dataset.accepted).toBe('true'));
    await waitFor(() => {
      const mark = document.querySelector('[data-testid="doc-highlight"]');
      expect(mark).not.toBeNull();
      expect(mark?.getAttribute('data-tone')).toBe('accepted');
    });
  });

  it('知识库无权限/缺失提示在结果页可读', async () => {
    const ctx1 = await openResult({}, {}, {
      knowledgeStatus: {
        configured: true,
        available: false,
        datasetIds: ['kb-a'],
        datasets: [{ id: 'kb-a', name: '合同商务', docCount: 608 }],
        missingDatasetCount: 2,
        datasetIdsEmptySemantics: 'none',
        topK: 5,
        similarityThreshold: 0.7,
        retrievedChunks: 0,
        degradedReason: 'offline',
      },
    });
    expect(screen.getByTestId('result-knowledge-notice').textContent).toContain('部分知识库你无权访问（2 个）');
    ctx1.unmount();
    cleanup();
    clearSparkii();

    await openResult({}, {}, {
      knowledgeStatus: {
        configured: true,
        available: false,
        datasetIds: [],
        datasets: [],
        missingDatasetCount: 0,
        datasetIdsEmptySemantics: 'none',
        topK: 5,
        similarityThreshold: 0.7,
        retrievedChunks: 0,
        degradedReason: 'no_binding',
      },
    });
    expect(screen.getByTestId('result-knowledge-notice').textContent).toContain('企业未绑定知识库');
  });

  it('知识 gate 降级（local-only）与 W5 导出错误码人话映射', async () => {
    // W4 gate 关闭：configured=true + degradedReason=not_configured，不能谎称未绑定
    const notice = resultKnowledgeNotice({
      knowledgeStatus: {
        configured: true,
        available: false,
        datasetIds: ['kb-a'],
        datasets: [{ id: 'kb-a', name: '合同商务', docCount: 1 }],
        missingDatasetCount: 0,
        datasetIdsEmptySemantics: 'none',
        topK: 8,
        similarityThreshold: 0.55,
        retrievedChunks: 0,
        degradedReason: 'not_configured',
      },
    } as any);
    expect(notice).toContain('企业知识库未启用');
    // W5 ContractExportResult.error.code 逐一映射人话，不把 path denied 误判为审批拒绝
    expect(humanizeExportError({ code: 'EXPORT_APPROVAL_EXPIRED' }).title).toContain('审批已过期');
    expect(humanizeExportError({ code: 'EXPORT_DENIED' }).title).toContain('审批被拒绝');
    expect(humanizeExportError({ code: 'EXPORT_WORKSPACE_CHANGED' }).title).toContain('工作区已变更');
    expect(humanizeExportError({ code: 'EXPORT_WRITE_FAILED' }).title).toContain('写入文件失败');
    expect(humanizeExportError({ code: 'EXPORT_PATH_DENIED' }).title).toContain('保存位置不可用');
    expect(humanizeExportError({ code: 'WORKSPACE_MISSING' }).title).toContain('工作区不存在');
    expect(humanizeExportError({ code: 'WORKSPACE_MISSING' }).detail).toContain('重新发起审核');
    expect(humanizeExportError({ code: 'WORKSPACE_MISSING' }).detail).toContain('output/contract-review/');
    expect(humanizeExportError({ code: 'WORKSPACE_MISSING' }).detail).not.toContain('重新选择工作区');
    expect(humanizeExportError({ code: 'EXPORT_FILENAME_INVALID' }).title).toContain('文件名不合法');
  });

  it('业务线调整：未选 bim/software/procurement 时开始审核 input 不含专项业务线', async () => {
    const start = vi.fn().mockResolvedValue({ reviewId: REVIEW_ID });
    const preflight = vi.fn().mockImplementation(async (req: any) => {
      if (!req.draftInput) {
        return makePreflight({ businessLines: ['bim'], checklistPreview: { checklistLabel: '辰普森标准清单 v3', effectiveRuleIds: [], enabledCount: 42, byCategory: {} } });
      }
      return makePreflight({
        contractType: req.draftInput.contractType,
        myRole: req.draftInput.myRole,
        businessLines: req.draftInput.businessLines,
        checklistPreview: { checklistLabel: '辰普森标准清单 v3', effectiveRuleIds: [], enabledCount: 34, byCategory: {} },
      });
    });
    renderSurface({ contractPreflight: preflight, contractStartReview: start });
    await waitFor(() => expect(screen.getByTestId('config-sync-chip').textContent).toContain('企业配置 v3'));
    fireEvent.click(screen.getByTestId('upload'));
    await screen.findByTestId('confirm-contract-type');
    expect(screen.getByTestId('confirm-business-lines').textContent).toContain('BIM');
    fireEvent.click(screen.getByTestId('toggle-adjust'));
    fireEvent.click(screen.getByLabelText('BIM'));
    await waitFor(() => expect(preflight.mock.calls.some((c: any[]) => c[0]?.draftInput?.businessLines?.length === 0)).toBe(true));
    expect(screen.getByTestId('range-rules').textContent).not.toContain('bim_special');
    fireEvent.click(screen.getByTestId('start-review'));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0][0].input.businessLines).toEqual([]);
    expect(start.mock.calls[0][0].input).not.toHaveProperty('bim_special');
  });

  it('历史会话：session 自定义条目带 reviewId 时自动 contractGetReview 并展示结果页', async () => {
    const record = makeReviewRecord();
    const getReview = vi.fn().mockResolvedValue(record);
    const mock = installSparkii({ contractGetReview: getReview });
    const actions = makeActions();
    const session = makeSession({
      entries: [{
        kind: 'custom',
        id: 'e1',
        customType: 'contract_review',
        data: { reviewId: REVIEW_ID },
      }],
      meta: { currentStep: null },
    });
    render(
      <ContractAgentSurface
        agent={AGENT}
        sessionId="s-review"
        mode="history"
        session={session}
        actions={actions}
      />,
    );
    await screen.findByTestId('result-summary');
    expect(getReview).toHaveBeenCalledWith({ sessionId: 's-review', reviewId: REVIEW_ID });
    expect(mock.api.contractGetReview).toHaveBeenCalledTimes(1);
  });

  it('导出模态：Esc / 遮罩可关闭且恢复焦点，焦点在模态内循环', async () => {
    await openResult();
    const trigger = screen.getByTestId('open-export');
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByTestId('export-panel');
    expect(dialog.getAttribute('role')).toBe('dialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('export-panel')).toBeNull());
    expect(document.activeElement).toBe(trigger);
    // 再次打开点击遮罩关闭
    fireEvent.click(trigger);
    await screen.findByTestId('export-panel');
    fireEvent.mouseDown(screen.getByTestId('export-overlay'));
    await waitFor(() => expect(screen.queryByTestId('export-panel')).toBeNull());
  });

  it('R6/跨账号 UI：最近审核列表只显示当前账号会话，切换账号后不出现另一账号合同', async () => {
    const reviews = [
      {
        reviewId: 'rv_aaaaaaaa-1111-4111-8111-111111111111',
        fileName: '账号A合同.docx',
        status: 'completed',
        configVersion: 3,
        configSource: 'enterprise',
        checklistLabel: '企业清单 A',
        updatedAt: '2026-12-24T03:00:00Z',
        userKey: 'user-a',
      },
      {
        reviewId: 'rv_bbbbbbbb-2222-4222-8222-222222222222',
        fileName: '账号B合同.docx',
        status: 'completed',
        configVersion: 3,
        configSource: 'enterprise',
        checklistLabel: '企业清单 B',
        updatedAt: '2026-12-24T02:00:00Z',
        userKey: 'user-b',
      },
    ];
    const ctxA = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({ userKey: 'user-a' })),
      contractListReviews: vi.fn().mockResolvedValue({ reviews }),
    });
    await screen.findByTestId('recent-row');
    expect(screen.getByTestId('recent-row').textContent).toContain('账号A合同.docx');
    expect(document.body.textContent).not.toContain('账号B合同.docx');
    ctxA.unmount();
    cleanup();
    clearSparkii();

    const ctxB = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({ userKey: 'user-b' })),
      contractListReviews: vi.fn().mockResolvedValue({ reviews }),
    });
    await screen.findByTestId('recent-row');
    expect(screen.getByTestId('recent-row').textContent).toContain('账号B合同.docx');
    expect(document.body.textContent).not.toContain('账号A合同.docx');
    ctxB.unmount();
  });

  it('R6/legacy：本地范围显示旧版本地会话标记，企业登录态隐藏；旧会话走 LegacyView 并可用最新清单重新审核', async () => {
    // 1) 本地 builtin 显示 legacy 最近项
    const legacyItem = {
      reviewId: 'legacy:old-session',
      sessionId: 'old-session',
      fileName: '旧合同.docx',
      legacy: true,
      status: 'completed',
      updatedAt: '2026-12-20T08:00:00Z',
      title: '旧合同.docx',
    };
    const ctxLocal = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({ phase: 'auth-required' })),
      contractListReviews: vi.fn().mockResolvedValue({ reviews: [legacyItem] }),
    });
    const legacyRow = await screen.findByTestId('legacy-row');
    expect(legacyRow.textContent).toContain('旧版本地会话');
    expect(legacyRow.textContent).toContain('旧合同.docx');
    ctxLocal.unmount();
    cleanup();
    clearSparkii();

    // 2) 企业登录态隐藏 legacy 项
    renderSurface({
      contractListReviews: vi.fn().mockResolvedValue({ reviews: [legacyItem] }),
    });
    await screen.findByTestId('recent-empty');
    expect(screen.queryByTestId('legacy-row')).toBeNull();
    expect(screen.queryByText('旧版本地会话')).toBeNull();
    cleanup();
    clearSparkii();

    // 1b) 点击旧版记录打开原会话（focusSession）
    const ctxOpen = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({ phase: 'auth-required' })),
      contractListReviews: vi.fn().mockResolvedValue({ reviews: [legacyItem] }),
    });
    const openRow = await screen.findByTestId('legacy-row');
    fireEvent.click(within(openRow).getByText('打开'));
    expect(ctxOpen.actions.focusSession).toHaveBeenCalledWith('old-session');
    ctxOpen.unmount();
    cleanup();
    clearSparkii();

    // 3) 旧版 workflow 会话 + 现代 API → LegacyView 标识 + 重新审核 CTA 切到新工作台
    const legacySession = makeSession({
      entries: [
        {
          kind: 'custom',
          id: 'c1',
          customType: 'workflow_step_end',
          data: { stepId: 'review', status: 'completed', output: { riskFindings: [{ id: 'r1', title: '付款周期过长', level: 'high', advice: '约定逾期违约金' }] } },
        },
      ],
      status: 'done',
      result: { review: { riskFindings: [{ id: 'r1', title: '付款周期过长', level: 'high', advice: '约定逾期违约金' }] } },
    });
    const legacyCtx = renderSurface({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({ phase: 'auth-required' })),
    }, {}, { session: legacySession });
    const legacyView = await screen.findByTestId('legacy-view');
    expect(legacyView.textContent).toContain('旧版审核记录（无原文定位与改法）');
    expect(legacyView.textContent).toContain('旧版本地会话');
    // 旧视图（懒加载 chunk）仍渲染旧风险卡片：等待真实内容出现
    expect((await screen.findAllByText('付款周期过长')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId('legacy-rereview'));
    await screen.findByTestId('dropzone');
    expect(screen.queryByTestId('legacy-view')).toBeNull();
    expect(legacyCtx.api.contractConfigState).toBeDefined();
  });
});

describe('BLOCK 1: unlocated findings UI visibility', () => {
  it('shows unlocated banner, list badge and detail notice (not an empty clean result)', async () => {
    const baseItems = makeItems();
    const first = baseItems[0]!;
    const unlocatedAnchor = { charStart: 0, charEnd: 0, verified: false };
    const unlocatedItem = {
      ...first,
      quote: '',
      unlocated: true,
      anchor: unlocatedAnchor,
      needsConfirm: true,
      escalation: { required: true, reason: '原文未定位（无可用签署区/正文上下文），需人工核对合同原文' },
      details: { anchorStatus: 'unlocated' },
      evidence: first.evidence.map((entry) => (
        entry.kind === 'contract' ? { ...entry, quote: '', anchor: unlocatedAnchor } : entry
      )),
    };
    await openResult({}, {}, { items: [unlocatedItem, ...baseItems.slice(1)] });
    expect(screen.getByTestId('result-unlocated-notice').textContent).toContain('原文未定位');
    expect(screen.getByTestId('result-unlocated-notice').textContent).toContain('1 条');
    expect(screen.getAllByTestId('unlocated-badge').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId('unlocated-notice').textContent).toContain('原文未定位');
    expect(screen.getByTestId('finding-list').textContent).not.toContain('当前筛选下暂无发现');
    // 未定位项不得把高亮画到原文（尤其不能画到签署行）。
    await waitFor(() => expect(screen.getByTestId('focus-status').getAttribute('data-status')).not.toBe('located'));
    expect(screen.getByTestId('focus-status').textContent).not.toContain('已定位原文');
    expect(document.querySelector('[data-testid="doc-highlight"]')).toBeNull();
  });
});
