/**
 * 商机详情 · 决策页首屏信息架构（2026-12-15 那一批）。
 *
 * 设计依据：`radar-detail-decision/docs/superpowers/design/2026-12-12-radar-detail-decision.md`。
 * 这一组用例只钉首屏三问的**降级口径**——平台没给的字段绝不补、补不到位就说「—」或「平台未提供」：
 *
 *  ① 事实条：任何状态都显示已知值，未知写「—」（不是空白、不是 0、不是「暂无」）；
 *  ② 判断区：维度 `reason` 为空也要出 label + score/max；依据只认 `reason`，不凑；
 *  ③ 风险与缺口：`qualification` 平台没有端点 → 这块整块不出现，也不拿近似字段顶替；
 *  ④ 1024 窄形态：底部「下一步」条是 CSS 断点里的 fixed，正文让位由 CSS 给出（不靠 JS 判断可见）；
 *  ⑤ 「下一步」是动作的唯一主人：同一动作在首屏只出现一次。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Analysis, SimilarCasesResult, TenderDetail, TenderScore } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { documentGroups, factStripOf, riskItemsOf, type Opportunity } from '../agents/tender-radar/surface/model.js';

const here = dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(resolve(here, '..', 'agents/tender-radar/surface/radar.css'), 'utf8');
const SOURCE = readFileSync(resolve(here, '..', 'agents/tender-radar/surface/components/radar-detail.tsx'), 'utf8');

/** 平台真机形状：7 维 label 都在、reason 全是空串（盘点报告 §二）。 */
const PLATFORM_DIMENSIONS: TenderScore['dimensions'] = [
  { key: 'category', label: '品类/产品线匹配', score: 20, max: 25, reason: '', evidence: [] },
  { key: 'region', label: '区域/服务半径', score: 8, max: 10, reason: '', evidence: [] },
];
const SCORE: TenderScore = {
  type: 'quick', total: 61, band: 'watch', confidence: 'low', dimensions: PLATFORM_DIMENSIONS,
  reasons: [], risks: [], blockers: [], rubricVersion: 'm1', modelVersion: 'deepseek-flash',
};

const BASE = {
  id: 'T-ia-1', title: '决策页商机', kind: 'announcement' as const, buyer: '某采购人', region: '深圳',
  category: '系统集成', budget: { amount: 18_600_000, currency: 'CNY' as const },
  deadline: '2026-12-19T09:30:00+08:00', publishedAt: '2026-12-01T00:00:00+08:00',
  updatedAt: '2026-12-11T18:20:00+08:00', version: 1, sources: [], summary: '平台摘要',
  hasDetail: true, privacy: 'team' as const, attachments: [], versions: [], facts: {},
};

function actions(loadCases: () => Promise<SimilarCasesResult> = async () => ({ items: [], total: 0 })): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: BASE.id, pages: [] })), loadTimeline: vi.fn(async () => []),
    loadCases: vi.fn(loadCases),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function renderDetail(item: Partial<TenderDetail> & Record<string, unknown> = {}, extra: {
  analysis?: Analysis | null;
  actions?: DetailActions;
  bidImported?: { imported: boolean; projectName?: string } | null;
} = {}) {
  const merged = { ...BASE, ...item } as unknown as TenderDetail;
  const detailActions = extra.actions ?? actions();
  render(<RadarDetail
    item={merged} items={[merged]} notes={[]} analysis={extra.analysis ?? null} progress={null}
    busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={detailActions}
    localContactAvailable={false} bidImported={extra.bidImported}
  />);
  return detailActions;
}

function analysisOf(overrides: Partial<Analysis> = {}): Analysis {
  return {
    analysisId: 'A-1', tenderId: BASE.id, tenderVersion: 1, type: 'team', status: 'succeeded', version: 3,
    visibility: 'team', summary: '', rubricVersion: 'r', modelVersion: 'm', triggeredBy: 'u',
    createdAt: '2026-12-11T18:20:00+08:00', completedAt: '2026-12-11T18:20:00+08:00', citations: [],
    sections: [
      { number: 1, title: '资格符合性', markdown: '# 资格\n本项目要求系统集成二级资质；我们持有三级。', citations: [] },
      { number: 2, title: '技术要求匹配', markdown: '| 项 | 要求 |\n|---|---|\n12 项要求里 11 项有现成方案。', citations: [] },
    ],
    ...overrides,
  } as unknown as Analysis;
}

afterEach(cleanup);

describe('① 事实条：五格常显，未知写「—」', () => {
  it('renders all five cells and writes an em dash for every unknown value', () => {
    const blank = { buyer: '', region: '', category: '', budget: undefined, deadline: undefined, facts: {} };
    const cells = factStripOf({ ...BASE, ...blank, score: undefined } as unknown as Opportunity);
    expect(cells.map((cell) => cell.key)).toEqual(['buyer', 'deadline', 'budget', 'category', 'score']);
    for (const cell of cells) {
      expect(cell.value).toBe('—');
      expect(cell.tone).toBe('missing');
    }

    renderDetail({ ...blank, score: undefined });
    const strip = screen.getByTestId('fact-strip');
    // 五格都在（不因缺字段整页变骨架），且每格都有读数占位。
    expect(strip.querySelectorAll('[data-fact-cell]')).toHaveLength(5);
    expect(within(strip).getAllByText('—')).toHaveLength(5);
    expect(strip.textContent).not.toMatch(/暂无|未知|undefined|null/);
  });

  it('keeps the deadline as 还剩 N 天（MM-DD HH:mm） and the raw ISO in the title', () => {
    const now = Date.parse('2026-12-12T09:30:00+08:00');
    const cells = factStripOf({ ...BASE, score: SCORE } as unknown as Opportunity, now);
    const deadline = cells.find((cell) => cell.key === 'deadline')!;
    expect(deadline.value).toMatch(/^还剩 7 天（12-19 09:30）$/);
    expect(deadline.title).toBe('2026-12-19T09:30:00+08:00');

    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      renderDetail({ score: SCORE });
      const shown = screen.getByTestId('deadline-copy');
      expect(shown.textContent).toBe('还剩 7 天（12-19 09:30）');
      expect(shown.getAttribute('title')).toBe('2026-12-19T09:30:00+08:00');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('② 判断区：维度分照出，依据只认 reason', () => {
  it('renders label + score/max for dimensions whose reason is empty, and adds no 依据 rows', () => {
    renderDetail({ score: SCORE, facts: { bidNo: 'YJ-1' } });
    const fit = screen.getByTestId('fit-panel');
    expect(fit.querySelectorAll('[data-dim]')).toHaveLength(2);
    expect(fit.textContent).toContain('品类/产品线匹配');
    expect(fit.textContent).toContain('20/25');
    expect(fit.textContent).toContain('区域/服务半径');
    // reason 全空 → 一条依据都不凑（标题也不许出现「来源直达原文」这种平台并不支持的说法）。
    expect(screen.queryByTestId('fit-basis')).toBeNull();
    expect(document.body.textContent).not.toContain('来源直达原文');
    // 三个数字：匹配度 / 距截止 / 同类中标。
    const nums = screen.getByTestId('fit-nums');
    expect(nums.textContent).toContain('61');
    expect(nums.textContent).toContain('距截止');
    expect(nums.textContent).toContain('同类中标');
  });

  it('uses the dimension reason as 依据 when the platform sends one', () => {
    renderDetail({
      score: {
        ...SCORE,
        dimensions: [{ key: 'category', label: '品类/产品线匹配', score: 20, max: 25, reason: '近两年中标 3 个同品类项目', evidence: [] }],
      },
    });
    const basis = screen.getByTestId('fit-basis');
    expect(basis.textContent).toContain('近两年中标 3 个同品类项目');
    expect(basis.textContent).toContain('品类/产品线匹配');
  });
});

describe('③ 风险与缺口：只写能验证的判据，缺的整块不出', () => {
  it('renders no qualification block at all and does not throw when the platform has no endpoint', () => {
    renderDetail({ score: SCORE, facts: { bidNo: 'YJ-1' } });
    const panel = screen.getByTestId('risk-panel');
    expect(within(panel).queryByTestId('risk-qualification')).toBeNull();
    expect(document.body.textContent).not.toContain('资质对标');
    expect(document.body.textContent).not.toContain('缺系统集成二级');
    // 判据为空时给中性说明：说「平台没下发」，不说「没有风险」。
    expect(within(panel).getByTestId('risk-empty').textContent).toContain('不是「没有风险」');
  });

  it('lists platform blockers, platform risks and the bid-file quadrants without inventing anything', () => {
    const items = riskItemsOf({
      item: { ...BASE, score: { ...SCORE, blockers: ['需要系统集成二级资质'], risks: ['甲方近两年换过两次集成商'] }, facts: { hasBidFile: false } } as unknown as Opportunity,
      attachments: [],
    });
    expect(items.map((item) => item.title)).toEqual(['需要系统集成二级资质', '甲方近两年换过两次集成商', '平台没有这条商机的标书文件']);
    // `hasBidFile` 缺失 = 平台没说过，不据此造风险。
    expect(riskItemsOf({ item: { ...BASE, score: SCORE, facts: {} } as unknown as Opportunity, attachments: [] })).toEqual([]);

    renderDetail({ score: { ...SCORE, blockers: ['需要系统集成二级资质'] }, facts: { hasBidFile: true } });
    const panel = screen.getByTestId('risk-panel');
    expect(panel.textContent).toContain('需要系统集成二级资质');
    expect(panel.querySelectorAll('[data-risk]')).toHaveLength(2);
  });
});

describe('④ 1024 窄形态：底部条与正文让位都由 CSS 负责', () => {
  /** 取出容器断点那一块（缩进规则，块以行首 `}` 结束）。 */
  function containerBlock(width: number): string {
    const start = CSS.indexOf(`@container (max-width:${width}px)`);
    expect(start).toBeGreaterThan(-1);
    return CSS.slice(start).split('\n}')[0]!;
  }

  it('makes 下一步 a fixed bottom bar and reserves content clearance in the same breakpoint', () => {
    const block = containerBlock(1060);
    expect(block).toMatch(/\.next-card\s*\{[^}]*position:fixed/);
    expect(block).toMatch(/\.next-card\s*\{[^}]*bottom:28px/);
    // 正文让位：条高 + FAB 既有让位，最后一行正文不会被条盖住。
    const clearance = /padding-bottom:calc\(var\(--fab-clearance\) \+ (\d+)px\)/.exec(block);
    expect(clearance).not.toBeNull();
    expect(Number(clearance![1])).toBeGreaterThanOrEqual(96);
    // 单栏 + 右栏置后：判断区在「下一步」之前。
    expect(block).toMatch(/\.decision-body\s*\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
    expect(block).toMatch(/\.decision-side\s*\{[^}]*order:3/);
  });

  it('compacts the narrow bar: one action row, one tight secondary row, reason only in title', () => {
    const block = containerBlock(1060);
    // 说明文字在窄条里不占行：整条 card 的 title 带着它（组件里 title={reason}）。
    expect(block).toMatch(/\.next-reason \{ display:none; \}/);
    expect(SOURCE).toContain('aria-label="下一步" title={reason}');
    // 次行按钮更矮，但仍是可点控件（26px ≥ 24px 的最小命中高度）。
    expect(block).toMatch(/\.next-row \.btn \{ height:26px/);
    expect(block).toMatch(/\.next-card \{[^}]*padding:8px 16px/);
  });

  it('keeps the narrow layout in CSS instead of guessing visibility in JS', () => {
    expect(SOURCE).not.toMatch(/matchMedia|innerWidth|clientWidth/);
    // 底部条不是「用 display 藏起来」的第二套状态：宽窄只由断点决定。
    expect(CSS).not.toMatch(/\.next-card\s*\{[^}]*display:none/);
  });
});

describe('⑤ 下一步：同一个动作只出现一次', () => {
  it('keeps claim in the header action area and generate / export in the next-step rail exactly once', () => {
    renderDetail({ score: SCORE, hasDetail: true, analysisSummary: { analysisId: 'A-1', version: 3, partial: false } as never }, { analysis: analysisOf() });
    expect(screen.getAllByRole('button', { name: /重新生成详评/ })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /导出简报/ })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /认领并跟进/ })).toHaveLength(1);
    const header = document.querySelector('.detail-actions') as HTMLElement;
    expect(header).toBeTruthy();
    expect(within(header).getAllByRole('button', { name: /认领并跟进/ })).toHaveLength(1);
    const next = screen.getByTestId('next-steps');
    for (const name of [/重新生成详评/, /导出简报/]) {
      expect(within(next).getAllByRole('button', { name })).toHaveLength(1);
    }
    expect(within(next).queryByRole('button', { name: /认领并跟进/ })).toBeNull();
  });

  it('explains why this is the next step, and reads 标书项目 from the import state', () => {
    renderDetail({ score: SCORE, facts: { hasBidFile: true } }, { bidImported: { imported: false } });
    expect(screen.getByTestId('next-reason').textContent).toContain('先认领');
    expect(screen.getByTestId('next-reason').textContent).toContain('导入写作');
    const who = screen.getByTestId('who-follows');
    expect(who.textContent).toContain('标书项目');
    expect(who.textContent).toContain('未导入');

    cleanup();
    renderDetail({ score: SCORE }, { bidImported: { imported: true, projectName: '直饮水项目' } });
    expect(screen.getByTestId('who-follows').textContent).toContain('已导入 · 直饮水项目');
  });
});

describe('⑥ 私有行：本地规则分不冒充平台判据', () => {
  it('keeps the local reasons on screen and says the risks are local, not platform', () => {
    const privateItem = {
      kind: 'private' as const, id: 'P-ia', title: '本地维保商机', buyer: '本地采购人', region: '深圳',
      category: '维保服务', budget: 480_000, deadline: '2099-02-01', createdAt: '2026-12-01',
      updatedAt: '2026-12-01', attachments: [], timeline: [],
      score: {
        type: 'quick' as const, total: 70, band: 'follow' as const, confidence: 'medium' as const,
        dimensions: [{ key: '品类匹配', score: 20, max: 30, reason: '本地规则评分', evidence: [] }],
        reasons: ['按品类、字段完整度与截止时间进行本地规则评分'], risks: ['信息可能不完整，请核对公告'],
        blockers: [], rubricVersion: 'local-v1', modelVersion: 'rules',
      },
    } as unknown as TenderDetail;
    render(<RadarDetail
      item={privateItem} items={[privateItem]} notes={[]} analysis={null} progress={null} busy={false}
      error={null} onError={vi.fn()} onSelect={vi.fn()} actions={actions()} localContactAvailable={false}
    />);
    // 私有行没有二屏团队详评：本地评分理由必须留在首屏。
    expect(screen.getByTestId('fit-panel').textContent).toContain('按品类、字段完整度与截止时间进行本地规则评分');
    expect(screen.queryByTestId('fit-reasons-more')).toBeNull();
    const risk = screen.getByTestId('risk-panel');
    expect(risk.textContent).toContain('信息可能不完整，请核对公告');
    expect(risk.textContent).toContain('不是平台判据');
    // 没有「生成团队详评 / 导出简报」这类平台动作。
    expect(screen.queryByRole('button', { name: /生成.*详评/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /导出简报/ })).toBeNull();
  });
});

describe('⑦ 附件段头：有序有量（平台已认同）', () => {
  it('numbers every attachment in document order instead of each one reading 附件', () => {
    const doc = {
      tenderId: 'T-att', contentGaps: [],
      pages: [
        { page: 1, text: '甲', source: 'attachment' as const, attachmentId: 'a1', pageCount: 3 },
        { page: 1, text: '乙', source: 'attachment' as const, attachmentId: 'zz' },
        { page: 1, text: '丙', source: 'attachment' as const, attachmentId: 'yy', pageCount: 6 },
      ],
    };
    const groups = documentGroups(doc as never, []);
    expect(groups.map((group) => group.title)).toEqual(['附件 1 · 3 页', '附件 2', '附件 3 · 6 页']);
    expect(groups.map((group) => group.ordinal)).toEqual([1, 2, 3]);
    // 页数只读平台字段：没给 pageCount 的那份不写「0 页」，也不自己数页。
    expect(groups[1]!.pageCount).toBeUndefined();
    expect(groups[1]!.title).not.toContain('页');
  });
});
