import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import {
  DOCUMENT_NAME,
  DOCUMENT_PATH,
  DOCUMENT_TEXT,
  REVIEW_ID,
  clearSparkii,
  enterpriseConfig,
  installSparkii,
  makeActions,
  makeReviewRecord,
  makeSession,
} from './contract-review-ui-helpers.js';

const AGENT = { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' as const };
const HERE = __dirname;
const CONTRACT_CSS = readFileSync(join(HERE, '..', 'agents', 'contract-review', 'surface', 'styles.css'), 'utf8');
const RADAR_CSS = readFileSync(join(HERE, '..', 'agents', 'tender-radar', 'surface', 'radar.css'), 'utf8');

afterEach(() => {
  cleanup();
  clearSparkii();
  vi.restoreAllMocks();
});

async function openResult() {
  const record = makeReviewRecord();
  const mock = installSparkii({
    contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig()),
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
    contractSaveDecision: vi.fn().mockResolvedValue({ ok: true }),
    parseDocumentPreview: vi.fn().mockResolvedValue({
      ok: true,
      text: DOCUMENT_TEXT,
      engine: 'txt',
      structure: { parserVersion: 'doc-struct-v1', text: DOCUMENT_TEXT, blocks: [], pages: [] },
    }),
  });
  const actions = makeActions({ text: DOCUMENT_TEXT });
  render(
    <ContractAgentSurface
      agent={AGENT}
      sessionId="s-1"
      mode="live"
      session={makeSession({})}
      actions={actions}
    />,
  );
  await screen.findByTestId('recent-row');
  fireEvent.click(screen.getByTestId('open-review'));
  await screen.findByTestId('result-summary');
  return mock;
}

function classTokens(el: Element): string[] {
  return (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
}

describe('结果页摘要标签样式统一（item 351）', () => {
  it('五类摘要计数标签共用同一组件/同一套胶囊样式，色调仍按语义区分', async () => {
    await openResult();
    // 触发「已采纳」计数标签出现，覆盖第五类标签。
    fireEvent.click(screen.getByTestId('accept-finding'));
    const accepted = await screen.findByTestId('count-accepted');

    const expected: Array<[string, string]> = [
      ['count-mustFix', 'cr-tag--risk'],
      ['count-negotiate', 'cr-tag--warn'],
      ['count-lowConfirm', 'cr-tag--accent'],
      ['count-needsLegal', 'cr-tag--accent'],
      ['count-accepted', 'cr-tag--ok'],
    ];
    for (const [testId, toneClass] of expected) {
      const el = screen.getByTestId(testId);
      const tokens = classTokens(el);
      // 全部走同一个基础类 + 同一个计数修饰类，不再有谁独享一套样式。
      expect(tokens, testId).toContain('cr-tag');
      expect(tokens, testId).toContain('cr-tag--count');
      expect(tokens, testId).toContain(toneClass);
      // 不得出现会被其它 surface 的同名类（如 radar.css 的 .risk）命中的裸色调类。
      for (const bare of ['risk', 'warn', 'accent', 'ok']) {
        expect(tokens, `${testId} bare .${bare}`).not.toContain(bare);
      }
      // 数字与文字共用一个胶囊：数字是等宽加粗子节点，文字不再各写一套。
      expect(el.querySelector('b.cr-tag-num')?.textContent).toMatch(/^\d+$/);
      expect(el.className).not.toContain('cr-cntpill');
    }
    expect(accepted.textContent).toContain('已采纳');
  });

  it('列表与详情的 severity 徽标共用同一 .cr-tag 基础类并保留高/中/低语义色', async () => {
    await openResult();
    const list = screen.getByTestId('finding-list');
    const listTags = Array.from(list.querySelectorAll('[data-testid="severity-tag"]'));
    expect(listTags.length).toBeGreaterThanOrEqual(3);
    for (const tag of listTags) {
      const tokens = classTokens(tag);
      expect(tokens).toContain('cr-tag');
      expect(tokens).not.toContain('cr-tag--count');
      expect(tokens.some((c) => ['cr-tag--risk', 'cr-tag--warn', 'cr-tag--accent'].includes(c))).toBe(true);
      for (const bare of ['risk', 'warn', 'accent', 'ok']) {
        expect(tokens).not.toContain(bare);
      }
    }
    const listTones = new Set(listTags.map((tag) => classTokens(tag).find((c) => c.startsWith('cr-tag--'))));
    expect(listTones).toEqual(new Set(['cr-tag--risk', 'cr-tag--warn', 'cr-tag--accent']));

    const detail = screen.getByTestId('finding-detail');
    const detailTag = detail.querySelector('[data-testid="severity-tag"]');
    expect(detailTag).toBeTruthy();
    expect(classTokens(detailTag!)).toContain('cr-tag');
    expect(classTokens(detailTag!)).toContain('cr-tag--risk');
  });

  it('CSS 契约：胶囊外形只定义一份，且 radar 的 .risk 不再泄漏到全局', () => {
    // 合同审核标签：基础类统一负责圆角/边框/padding/字号/换行/对齐，计数标签只加尺寸修饰。
    expect(CONTRACT_CSS).toMatch(/\.cr-tag\s*\{[^}]*border:\s*1px solid/s);
    expect(CONTRACT_CSS).toMatch(/\.cr-tag\s*\{[^}]*border-radius:\s*var\(--radius-pill\)/s);
    expect(CONTRACT_CSS).toMatch(/\.cr-tag\s*\{[^}]*white-space:\s*nowrap/s);
    expect(CONTRACT_CSS).toMatch(/\.cr-tag\s*\{[^}]*align-items:\s*center/s);
    expect(CONTRACT_CSS).toMatch(/\.cr-tag--count\s*\{/);
    expect(CONTRACT_CSS).toMatch(/\.cr-tag--risk\s*\{[^}]*--color-riskBg/s);
    expect(CONTRACT_CSS).toMatch(/\.cr-tag--warn\s*\{[^}]*--color-warnBg/s);
    expect(CONTRACT_CSS).toMatch(/\.cr-tag--accent\s*\{[^}]*--color-primaryBg/s);
    expect(CONTRACT_CSS).toMatch(/\.cr-tag--ok\s*\{[^}]*--color-okBg/s);
    expect(CONTRACT_CSS).not.toContain('cr-cntpill');
    // 合同审核 surface 不再出现裸 .risk / .warn / .accent / .ok 选择器。
    expect(CONTRACT_CSS).not.toMatch(/^\s*\.(risk|warn|accent|ok)\s*\{/m);
    expect(CONTRACT_CSS).not.toMatch(/\.cr-[a-z-]+\.(risk|warn|accent|ok)\s*\{/);

    // 招标雷达的风险行样式必须收在 .tender-radar 下，不能再以裸 `.risk` 覆盖别处同名类。
    expect(RADAR_CSS).not.toMatch(/^\.risk\s*\{/m);
    expect(RADAR_CSS).not.toMatch(/^\.risk\[data-tone/m);
    expect(RADAR_CSS).toMatch(/^\.tender-radar \.risk\s*\{/m);
    expect(RADAR_CSS).toMatch(/^\.tender-radar \.risk\[data-tone="risk"\]/m);
  });
});
