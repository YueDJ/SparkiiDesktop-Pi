/**
 * B2：partial 必须可见（进度页 / 结果页 / 最近审核），完成态页脚不再显示「审核中 / 阶段 4/4 解析合同」。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import { ProgressView } from '../agents/contract-review/surface/components/ProgressView.js';
import { stageSummary } from '../agents/contract-review/surface/state/contract-view-state.js';
import {
  REVIEW_ID,
  clearSparkii,
  enterpriseConfig,
  installSparkii,
  makeActions,
  makeResult,
  makeReviewRecord,
  makeRunningProgress,
  makeSession,
} from './contract-review-ui-helpers.js';

const AGENT = { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' as const };

afterEach(() => {
  cleanup();
  clearSparkii();
  vi.restoreAllMocks();
});

const FAILED_GROUP = {
  id: 'g_ip_confidentiality_1',
  title: '七、知识产权与保密',
  state: 'failed' as const,
  attempts: 2,
  error: '模型输出格式无效',
};

function completedStages() {
  return [
    { id: 'parse' as const, label: '解析合同', state: 'done' as const },
    { id: 'checklist' as const, label: '对照清单', state: 'done' as const },
    { id: 'verify' as const, label: '核对原文', state: 'done' as const },
    { id: 'suggest' as const, label: '生成建议', state: 'done' as const },
  ];
}

function partialProgress() {
  return makeRunningProgress({
    status: 'partial',
    phase: 'finalize',
    stages: completedStages(),
    groups: [FAILED_GROUP],
  });
}

function completedProgress() {
  return makeRunningProgress({
    status: 'completed',
    phase: 'finalize',
    stages: completedStages(),
    groups: [],
  });
}

describe('B2 stageSummary 完成态', () => {
  it('全部阶段 done：currentIndex=4，currentLabel=完成（不得是解析合同）', () => {
    const summary = stageSummary(completedProgress());
    expect(summary.currentIndex).toBe(4);
    expect(summary.currentLabel).toBe('完成');
    expect(summary.currentLabel).not.toBe('解析合同');
    const partial = stageSummary(partialProgress());
    expect(partial.currentIndex).toBe(4);
    expect(partial.currentLabel).not.toBe('解析合同');
  });
});

describe('B2 ProgressView partial / completed', () => {
  function renderProgress(activeStatus: 'partial' | 'completed', progress = activeStatus === 'partial' ? partialProgress() : completedProgress()) {
    return render(
      <ProgressView
        api={{} as any}
        sessionId="s-1"
        active={{
          reviewId: REVIEW_ID,
          sessionId: 's-1',
          fileName: 'contract.docx',
          status: activeStatus,
          progress,
        }}
        configState={enterpriseConfig()}
        onBack={vi.fn()}
        onOpenResult={vi.fn()}
        onProgressChanged={vi.fn()}
        onStatusChanged={vi.fn()}
      />,
    );
  }

  it('partial：显示「部分完成」、warn chip、progress-partial-notice 列出失败分组标题与错误；页脚不显示审核中/阶段 4/4 解析合同', () => {
    renderProgress('partial');
    expect(screen.getByTestId('contract-progress').textContent).toContain('部分完成');
    const title = screen.getByTestId('contract-progress').querySelector('.cr-prog-title');
    expect(title?.textContent).toBe('部分完成');
    expect(title?.textContent).not.toContain('审核完成');
    const notice = screen.getByTestId('progress-partial-notice');
    expect(notice.textContent).toContain('七、知识产权与保密');
    expect(notice.textContent).toContain('模型输出格式无效');
    expect(notice.textContent).toContain('1 个分组');
    // chip 不能是成功绿
    const chip = screen.getByTestId('contract-progress').querySelector('.cr-chip');
    expect(chip?.className).not.toContain('cr-chip--ok');
    expect(chip?.className).toContain('cr-chip--warn');
    const footer = screen.getByTestId('contract-status-bar');
    expect(footer.textContent).toContain('部分完成');
    expect(footer.textContent).not.toContain('审核中');
    expect(footer.textContent).not.toContain('阶段 4/4 解析合同');
    expect(screen.getByTestId('open-result').hasAttribute('disabled')).toBe(false);
  });

  it('completed 且无失败分组：显示审核完成，不出现 partial 提示；页脚不显示审核中/阶段 4/4 解析合同', () => {
    renderProgress('completed');
    expect(screen.getByTestId('contract-progress').querySelector('.cr-prog-title')?.textContent).toBe('审核完成');
    expect(screen.queryByTestId('progress-partial-notice')).toBeNull();
    const footer = screen.getByTestId('contract-status-bar');
    expect(footer.textContent).not.toContain('审核中');
    expect(footer.textContent).not.toContain('阶段 4/4 解析合同');
    expect(footer.textContent).not.toContain('部分完成');
  });
});

function partialReviewRecord() {
  const result = makeResult({
    status: 'partial',
    diagnostics: {
      ...makeResult().diagnostics,
      failedGroups: 1,
    },
  });
  return makeReviewRecord({
    result,
    meta: { status: 'partial' },
    progress: partialProgress(),
  });
}

function completedReviewRecord() {
  const result = makeResult({ status: 'completed' });
  return makeReviewRecord({
    result,
    meta: { status: 'completed' },
    progress: completedProgress(),
  });
}

function listFor(record: ReturnType<typeof makeReviewRecord>, status: string) {
  return {
    reviews: [{
      reviewId: REVIEW_ID,
      fileName: 'contract.docx',
      status,
      configVersion: 3,
      configSource: 'enterprise',
      checklistLabel: '辰普森标准清单 v3',
      updatedAt: '2026-12-23T02:28:00Z',
      documentPath: 'C:/tmp/contract.docx',
      summary: { total: 5, mustFix: 2, negotiate: 1, lowConfirm: 2, needsLegal: 1 },
      progress: record.progress,
    }],
  };
}

function renderSurface(apiOver: Record<string, unknown>) {
  const mock = installSparkii(apiOver);
  const actions = makeActions();
  render(
    <ContractAgentSurface
      agent={AGENT}
      sessionId="s-1"
      mode="live"
      session={makeSession()}
      actions={actions}
    />,
  );
  return mock;
}

describe('B2 ResultView partial / completed', () => {
  it('partial：文件条 chip 为部分完成/warn，result-partial-notice 含失败分组数与标题/错误，页脚含部分完成；仍可打开导出', async () => {
    const record = partialReviewRecord();
    renderSurface({
      contractListReviews: vi.fn().mockResolvedValue(listFor(record, 'partial')),
      contractGetReview: vi.fn().mockResolvedValue(record),
    });
    await screen.findByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('result-summary');

    const page = screen.getByTestId('contract-result');
    expect(page.textContent).toContain('部分完成');
    expect(page.textContent).not.toContain('审核完成');
    const filebarChip = page.querySelector('.cr-filebar .cr-chip');
    expect(filebarChip?.className).not.toContain('cr-chip--ok');
    expect(filebarChip?.className).toContain('cr-chip--warn');

    const notice = screen.getByTestId('result-partial-notice');
    expect(notice.textContent).toContain('1 个分组');
    expect(notice.textContent).toContain('七、知识产权与保密');
    expect(notice.textContent).toContain('模型输出格式无效');

    const footer = screen.getByTestId('contract-status-bar');
    expect(footer.textContent).toContain('部分完成');
    expect(footer.textContent).not.toContain('审核中');
    expect(footer.textContent).not.toContain('阶段 4/4 解析合同');

    // partial 仍可导出
    fireEvent.click(screen.getByTestId('open-export'));
    const panel = await screen.findByTestId('export-panel');
    expect(panel.textContent).toContain('部分完成');
    expect(panel.textContent).toContain('七、知识产权与保密');
    fireEvent.click(screen.getByLabelText('关闭导出面板'));
  });

  it('completed 且 failedGroups=0：显示审核完成，不出现 partial banner', async () => {
    const record = completedReviewRecord();
    renderSurface({
      contractListReviews: vi.fn().mockResolvedValue(listFor(record, 'completed')),
      contractGetReview: vi.fn().mockResolvedValue(record),
    });
    await screen.findByTestId('recent-row');
    fireEvent.click(screen.getByTestId('open-review'));
    await screen.findByTestId('result-summary');

    expect(screen.queryByTestId('result-partial-notice')).toBeNull();
    const page = screen.getByTestId('contract-result');
    expect(page.textContent).toContain('审核完成');
    expect(page.textContent).not.toContain('部分完成');
    const filebarChip = page.querySelector('.cr-filebar .cr-chip');
    expect(filebarChip?.className).toContain('cr-chip--ok');
  });
});

describe('B2 WorkbenchHome 最近审核 chip 颜色', () => {
  it('partial/failed/cancelled 不用成功绿 cr-chip--ok', async () => {
    const record = partialReviewRecord();
    const base = listFor(record, 'partial').reviews[0]!;
    const list = {
      reviews: [
        { ...base, reviewId: REVIEW_ID, status: 'partial' },
        { ...base, reviewId: 'rv_22222222-2222-4222-8222-222222222222', status: 'failed', progress: null },
        { ...base, reviewId: 'rv_33333333-3333-4333-8333-333333333333', status: 'cancelled', progress: null },
      ],
    };
    renderSurface({ contractListReviews: vi.fn().mockResolvedValue(list) });
    const rows = await screen.findAllByTestId('recent-row');
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const chip = row.querySelector('.cr-chip');
      expect(chip, row.textContent ?? '').toBeTruthy();
      expect(chip?.className, row.textContent ?? '').not.toContain('cr-chip--ok');
    }
  });
});
