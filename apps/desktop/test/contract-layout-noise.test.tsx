/**
 * B4 1280×820 结果页布局 / B5 审批抽屉让位 / B7 空知识库与未配置模板降噪。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import { TemplateSummary } from '../agents/contract-review/surface/components/TemplateSummary.js';
import {
  DOCUMENT_NAME,
  DOCUMENT_PATH,
  REVIEW_ID,
  clearSparkii,
  installSparkii,
  makeActions,
  makeReviewRecord,
  makeSession,
} from './contract-review-ui-helpers.js';

const AGENT = { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' as const };
const STYLES = readFileSync(join(__dirname, '..', 'agents', 'contract-review', 'surface', 'styles.css'), 'utf8');
const UI_STYLES = readFileSync(join(__dirname, '..', '..', '..', 'packages', 'ui', 'src', 'styles.css'), 'utf8');

afterEach(() => {
  cleanup();
  clearSparkii();
  vi.restoreAllMocks();
});

function blockOf(css: string, marker: string): string {
  const start = css.indexOf(marker);
  expect(start, `missing CSS marker ${marker}`).toBeGreaterThanOrEqual(0);
  return css.slice(start);
}

async function openResult(over: Partial<NonNullable<ReturnType<typeof makeReviewRecord>['result']>> = {}) {
  const base = makeReviewRecord().result!;
  const record = makeReviewRecord({ result: { ...base, ...over } });
  installSparkii({
    contractListReviews: vi.fn().mockResolvedValue({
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
    }),
    contractGetReview: vi.fn().mockResolvedValue(record),
  });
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
  await screen.findByTestId('recent-row');
  fireEvent.click(screen.getByTestId('open-review'));
  await screen.findByTestId('result-summary');
}

describe('B4/B5 布局与审批抽屉让位的 CSS 契约', () => {
  it('1280 级窄屏：三栏让步、事实值/标题/引用可换行、筛选 tab 换行不横向溢出；1920 宽屏保持 336/自适应/360', () => {
    expect(STYLES).toContain('.cr-panes--wide { grid-template-columns: 336px minmax(0, 1fr) 360px; }');
    expect(STYLES).toContain('@media (min-width: 1400px) { .cr-panes { grid-template-columns: 336px minmax(0, 1fr) 360px; } }');
    const narrowMatch = /@media \(max-width: 1399px\) \{([\s\S]*?)\r?\n\}/.exec(STYLES);
    expect(narrowMatch, 'missing @media (max-width: 1399px) block').toBeTruthy();
    const narrowRule = narrowMatch![1]!;
    expect(narrowRule).toContain('minmax(220px, 252px) minmax(0, 1fr) minmax(248px, 286px)');
    expect(narrowRule).toContain('.cr-elems { grid-template-columns: repeat(3, minmax(0, 1fr))');
    expect(narrowRule).toContain('.cr-elem-v { white-space: normal');
    expect(narrowRule).toContain('.cr-finding-tabs { flex-wrap: wrap');
    expect(narrowRule).toContain('.cr-fitem-title { white-space: normal');
    expect(narrowRule).toContain('.cr-fitem-quote { white-space: normal');
  });

  it('审批抽屉打开时导出弹窗右侧让位；审批抽屉仍高于弹窗（允许按钮可点）', () => {
    const drawerRule = blockOf(STYLES, 'body:has(.ui-drawer.ui-approval-drawer) .cr-modal-layer');
    expect(drawerRule.slice(0, drawerRule.indexOf('}'))).toContain('right: min(420px, 92vw)');
    expect(UI_STYLES).toContain('.ui-drawer.ui-approval-drawer { z-index: calc(var(--z-modal) + 1); }');
    expect(STYLES).toContain('.cr-modal-layer { position: absolute; inset: 0; z-index: var(--z-modal);');
  });
});

describe('B7 空知识库/未配置模板降噪为中性说明（不隐藏真实失败）', () => {
  const base = makeReviewRecord().result!;

  it('结果页「企业未绑定知识库」为中性说明，不带告警色', async () => {
    await openResult({
      knowledgeStatus: {
        ...base.knowledgeStatus!,
        configured: true,
        available: false,
        degradedReason: 'no_binding',
        datasetIds: [],
        missingDatasetCount: 0,
      },
    });
    const notice = screen.getByTestId('result-knowledge-notice');
    expect(notice.textContent).toContain('企业未绑定知识库');
    expect(notice.getAttribute('data-tone')).toBe('neutral');
    expect(notice.className).not.toContain('cr-warn-text');
  });

  it('真实知识库失败（无权访问）仍保留告警色，不被降噪隐藏', async () => {
    await openResult({
      knowledgeStatus: {
        ...base.knowledgeStatus!,
        configured: true,
        available: true,
        degradedReason: undefined,
        datasetIds: ['kb-contract'],
        missingDatasetCount: 2,
      },
    });
    const notice = screen.getByTestId('result-knowledge-notice');
    expect(notice.textContent).toContain('部分知识库你无权访问（2 个）');
    expect(notice.getAttribute('data-tone')).toBe('warn');
    expect(notice.className).toContain('cr-warn-text');
  });

  it('未配置模板跳过检查为中性 chip（不是 warn/ok 告警）', () => {
    const { container } = render(
      <TemplateSummary
        check={{
          ...base.templateCheck!,
          status: 'skipped',
          reason: 'no_template',
          templateAccess: 'none',
          comparisonEnabled: false,
          template: null,
        }}
      />,
    );
    const chip = container.querySelector('.cr-chip');
    expect(chip?.textContent).toContain('已跳过');
    expect(chip?.className.trim()).toBe('cr-chip');
    expect(chip?.className).not.toContain('cr-chip--warn');
    expect(chip?.className).not.toContain('cr-chip--ok');
    expect(container.textContent).toContain('未配置模板（模板检查已跳过）');
  });
});
