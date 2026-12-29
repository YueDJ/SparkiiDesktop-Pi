/**
 * 详评排队 / 预计 + 认领人名字（契约已定、平台还没部署 —— 字段缺失必须能活）。
 *
 *  ① `status=queued` + `queuePosition` → 「排队第 N 位」；卡片不再把 85% 当成“第 4 步卡住”。
 *  ② 非终态 + `etaSeconds` → 「预计约 X 分钟」；`etaEstimated=true` 才加「估算中」。
 *  ③ 终态（succeeded/failed/cancelled）+ 脏数据（仍带 queuePosition/etaSeconds）→ 一个都不显示。
 *  ④ 键缺失 / 垃圾值 → DOM 里没有 null、undefined、NaN、「排队第 位」、「预计约 0 分钟」。
 *  ⑤ `followUp.ownerName` / 时间线 `actorName` 优先；缺失仍「某成员」+ id 进 title；不印裸 UUID。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalysisProgress, TenderDetail, TenderTimelineItem } from '@sparkii/connectors';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import type { AnalysisTaskView } from '../agents/tender-radar/surface/analysis-task-store.js';
import { analysisTiming, type Opportunity } from '../agents/tender-radar/surface/model.js';

const UUID = '8f3c2a10-5d4b-4c9e-9a71-6b2c0d9e4f11';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const STEPS = ['读取招标文件', '匹配产品与资质', '检索相似案例', '生成报告'];

function itemOf(extra: Record<string, unknown> = {}): TenderDetail {
  return {
    id: 'T-queue', title: '待排队商机', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水',
    deadline: '2099-01-01', publishedAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', version: 1,
    sources: [], summary: '', hasDetail: true, privacy: 'team', attachments: [], versions: [],
    analysisSummary: { analysisId: 'AN-1', type: 'team', version: 1, status: 'queued', createdAt: '2026-12-01T00:00:00Z' },
    ...extra,
  } as unknown as TenderDetail;
}

function progressOf(extra: Record<string, unknown> = {}): AnalysisProgress {
  return {
    analysisId: 'AN-1', tenderId: 'T-queue', status: 'queued', stage: 'queued', progress: 0,
    updatedAt: '2026-12-16T00:00:00Z', ...extra,
  } as AnalysisProgress;
}

function detailActions(timeline: TenderTimelineItem[] = []): DetailActions {
  return {
    generate: vi.fn(), cancel: vi.fn(), export: vi.fn(), share: vi.fn(), claim: vi.fn(), status: vi.fn(),
    feedback: vi.fn(), saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'T-queue', pages: [] })),
    loadTimeline: vi.fn(async () => timeline),
    loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: 'x', bytes: new Uint8Array() })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
  };
}

function renderDetail(options: { item?: TenderDetail; progress?: AnalysisProgress | null; timeline?: TenderTimelineItem[]; analysis?: null; task?: AnalysisTaskView | null; onRetryHydrate?: () => void; generating?: boolean } = {}) {
  const item = options.item ?? itemOf();
  render(<RadarDetail
    item={item as unknown as Opportunity} items={[item as unknown as Opportunity]} notes={[]}
    analysis={options.analysis ?? null} progress={options.progress ?? null} task={options.task}
    onRetryHydrate={options.onRetryHydrate} generating={options.generating}
    busy={false} error={null} onError={vi.fn()} onSelect={vi.fn()} actions={detailActions(options.timeline)}
    localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
  return item;
}

const visibleText = () => document.body.textContent ?? '';

afterEach(cleanup);

describe('① 排队第 N 位 / 预计 X 分钟', () => {
  it('shows 排队第 3 位 and 3 分钟 when queued with queuePosition=3 and etaSeconds=180', () => {
    renderDetail({ progress: progressOf({ status: 'queued', queuePosition: 3, etaSeconds: 180 }) });
    expect(screen.getByTestId('progress-timing').textContent).toContain('排队第 3 位');
    expect(screen.getByTestId('progress-timing').textContent).toContain('预计约 3 分钟');
  });

  it('keeps the four steps but stops pretending the queued job is stuck at 85% / step 4', () => {
    renderDetail({ progress: progressOf({ status: 'queued', progress: 85, queuePosition: 3, etaSeconds: 180 }) });
    for (const label of STEPS) expect(screen.getByText(label)).toBeTruthy();
    // 排队不是 85%：不印百分比，也不把第 4 步画成“正在做”。
    expect(visibleText()).not.toContain('85%');
    expect(document.querySelectorAll('.progress-steps .step.done')).toHaveLength(0);
    // 进度条只在有百分比时才在（排队时它只会说谎）。
    expect(document.querySelector('.progress-bar')).toBeNull();
  });

  it('shows the estimate for a running job too (non-terminal)', () => {
    renderDetail({ progress: progressOf({ status: 'running', stage: 'generating_report', progress: 85, etaSeconds: 120 }) });
    expect(screen.getByTestId('progress-timing').textContent).toContain('预计约 2 分钟');
    expect(visibleText()).toContain('85%');
  });
});

describe('② 「估算中」只在 etaEstimated=true 时出现', () => {
  it('marks the estimate when etaEstimated is true', () => {
    renderDetail({ progress: progressOf({ status: 'queued', queuePosition: 1, etaSeconds: 240, etaEstimated: true }) });
    expect(screen.getByTestId('eta-estimated').textContent).toContain('估算');
  });

  it('says nothing about estimating when etaEstimated is false or missing', () => {
    renderDetail({ progress: progressOf({ status: 'queued', queuePosition: 1, etaSeconds: 240, etaEstimated: false }) });
    expect(screen.queryByTestId('eta-estimated')).toBeNull();
    expect(visibleText()).not.toContain('估算');
    cleanup();
    renderDetail({ progress: progressOf({ status: 'queued', queuePosition: 1, etaSeconds: 240 }) });
    expect(screen.queryByTestId('eta-estimated')).toBeNull();
    expect(visibleText()).not.toContain('估算');
  });
});

describe('③ 终态不显示排队与预计（脏数据也不行）', () => {
  // 纯函数层先钉死：终态回包即使带着 queue/eta，也不许换出一行。
  for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
    it(`analysisTiming returns nothing for ${status} even with dirty queue/eta`, () => {
      expect(analysisTiming({ status, queuePosition: 3, etaSeconds: 180, etaEstimated: true })).toEqual({ estimated: false });
    });
  }
  it('analysisTiming still answers for the two non-terminal states', () => {
    expect(analysisTiming({ status: 'queued', queuePosition: 3, etaSeconds: 180 })).toMatchObject({ queuePosition: 3, etaMinutes: 3, estimated: false });
    expect(analysisTiming({ status: 'running', etaSeconds: 180 })).toMatchObject({ etaMinutes: 3, estimated: false });
  });
  for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
    it(`ignores queuePosition/etaSeconds on ${status}`, () => {
      renderDetail({ progress: progressOf({ status, stage: 'completed', progress: 100, queuePosition: 3, etaSeconds: 180, etaEstimated: true }) });
      expect(visibleText()).not.toMatch(/排队第|预计约|估算/);
      expect(screen.queryByTestId('progress-timing')).toBeNull();
    });
  }
});

describe('④ 键缺失 / 垃圾值：不出现空壳', () => {
  it('renders no 排队第 null 位 / 预计约 0 分钟 / NaN / undefined when the fields are missing', () => {
    renderDetail({ progress: progressOf({ status: 'queued', progress: 85 }) });
    const text = visibleText();
    for (const shell of ['null', 'undefined', 'NaN', '排队第 位', '预计约 0 分钟', '排队第 null 位', '排队第 undefined 位']) {
      expect(text).not.toContain(shell);
    }
    expect(screen.queryByTestId('progress-timing')).toBeNull();
    // 字段没来时也别说“马上就好”，只说平台还没给。
    expect(text).toContain('排队');
    expect(text).toContain('平台');
  });

  it('drops zero / negative / non-numeric queue and eta values instead of printing them', () => {
    renderDetail({ progress: progressOf({ status: 'queued', queuePosition: 0, etaSeconds: 0 }) });
    expect(visibleText()).not.toMatch(/排队第|预计约/);
    cleanup();
    renderDetail({ progress: progressOf({ status: 'queued', queuePosition: -2, etaSeconds: -30 }) });
    expect(visibleText()).not.toMatch(/排队第|预计约/);
    cleanup();
    renderDetail({ progress: progressOf({ status: 'queued', queuePosition: '3' as never, etaSeconds: Number.NaN }) });
    const text = visibleText();
    expect(text).not.toMatch(/排队第|预计约/);
    expect(text).not.toContain('NaN');
  });

  it('never prints a sub-minute estimate as 0 分钟', () => {
    renderDetail({ progress: progressOf({ status: 'running', stage: 'generating_report', progress: 50, etaSeconds: 20 }) });
    expect(screen.getByTestId('progress-timing').textContent).toContain('预计约 1 分钟');
    expect(visibleText()).not.toContain('0 分钟');
  });
});

describe('⑤ 认领人名字：followUp.ownerName 优先，缺失兜底', () => {
  it('shows followUp.ownerName without printing the raw uuid', () => {
    renderDetail({ item: itemOf({ followUp: { status: 'following', ownerUserId: UUID, ownerName: '王工', updatedAt: '2026-12-01T00:00:00Z' } }) });
    const row = document.querySelector('[data-who="claim"]') as HTMLElement;
    expect(row.textContent).toContain('王工');
    expect(row.textContent).not.toMatch(UUID_PATTERN);
    expect(visibleText()).not.toMatch(UUID_PATTERN);
  });

  it('falls back to 某成员 with the id in title when ownerName is missing', () => {
    renderDetail({ item: itemOf({ followUp: { status: 'following', ownerUserId: UUID, updatedAt: '2026-12-01T00:00:00Z' } }) });
    const row = document.querySelector('[data-who="claim"]') as HTMLElement;
    expect(row.textContent).toContain('某成员');
    expect(row.textContent).not.toMatch(UUID_PATTERN);
    expect(row.getAttribute('title')).toContain(UUID);
    expect(visibleText()).not.toMatch(UUID_PATTERN);
  });

  it('treats a uuid echoed in ownerName as “no name” and keeps claim.userName as the fallback', () => {
    renderDetail({ item: itemOf({ followUp: { status: 'following', ownerUserId: UUID, ownerName: UUID, updatedAt: '2026-12-01T00:00:00Z' } }) });
    const row = document.querySelector('[data-who="claim"]') as HTMLElement;
    expect(row.textContent).toContain('某成员');
    expect(visibleText()).not.toMatch(UUID_PATTERN);
    cleanup();
    renderDetail({ item: itemOf({
      followUp: { status: 'following', ownerUserId: UUID, ownerName: UUID, updatedAt: '2026-12-01T00:00:00Z' },
      claim: { userId: UUID, userName: '李工', claimedAt: '2026-12-01T00:00:00Z' },
    }) });
    expect((document.querySelector('[data-who="claim"]') as HTMLElement).textContent).toContain('李工');
  });

  it('prefers timeline actorName over the raw actor id, and falls back with the id in title', async () => {
    const named: TenderTimelineItem[] = [{ id: 'e1', kind: 'claimed', occurredAt: '2026-12-01T00:00:00Z', title: '认领商机', actor: UUID, actorName: '赵工' }];
    renderDetail({ timeline: named });
    const entry = await screen.findByTestId('change-title');
    expect(entry.textContent).toContain('赵工');
    expect(entry.textContent).not.toMatch(UUID_PATTERN);
    cleanup();

    const legacy: TenderTimelineItem[] = [{ id: 'e2', kind: 'claimed', occurredAt: '2026-12-01T00:00:00Z', title: '认领商机', actor: UUID }];
    renderDetail({ timeline: legacy });
    const fallback = await screen.findByTestId('change-title');
    expect(fallback.textContent).toContain('某成员');
    expect(fallback.textContent).not.toMatch(UUID_PATTERN);
    expect(fallback.getAttribute('title')).toContain(UUID);
  });
});

describe('⑥ hydrating / reconnecting / undefined progress UI copy (item 266)', () => {
  const taskOf = (extra: Partial<AnalysisTaskView> = {}): AnalysisTaskView => ({
    analysisId: 'AN-1', tenderId: 'T-queue', status: 'hydrating', phase: 'hydrating', ...extra,
  });

  it('hydrating shows 正在同步分析进度… with no 0%/progress bar and disables generation', () => {
    renderDetail({ task: taskOf(), item: itemOf({ analysisSummary: { analysisId: 'AN-1', type: 'team', version: 1, status: 'running', createdAt: '2026-12-01T00:00:00Z' } } as never) });
    expect(screen.getByTestId('analysis-hydrating').textContent).toContain('正在同步分析进度…');
    expect(document.querySelector('.progress-bar')).toBeNull();
    expect(visibleText()).not.toContain('0%');
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('team-generate')).toBeNull();
  });

  it('hydrating-error shows retry copy and invokes the retry callback without staying stuck', () => {
    const retry = vi.fn();
    renderDetail({ task: taskOf({ phase: 'hydrating-error', hydratingError: '网络中断' }), onRetryHydrate: retry });
    expect(screen.getByTestId('hydrate-error').textContent).toContain('读取进度失败');
    fireEvent.click(screen.getByTestId('hydrate-retry'));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('reconnecting keeps the last percent with a phase note and never paints 0%', () => {
    renderDetail({ task: taskOf({ status: 'running', phase: 'reconnecting', progress: 45 }) });
    expect(screen.getByText('45%')).toBeTruthy();
    expect(screen.getByTestId('progress-phase').textContent).toMatch(/重连中|重新获取进度/);
    expect(visibleText()).not.toContain('0%');
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(true);
  });

  it('running with undefined progress uses sync copy and no percent/bar', () => {
    renderDetail({ task: taskOf({ status: 'running', phase: 'live' }) });
    expect(screen.getByText('正在同步分析进度…')).toBeTruthy();
    expect(document.querySelector('.progress-bar')).toBeNull();
    expect(visibleText()).not.toContain('%');
  });

  it('live hydrate error keeps the last percent and offers a working retry button without painting 0%', () => {
    const retry = vi.fn();
    renderDetail({ task: taskOf({ status: 'running', phase: 'hydrating-error', progress: 45, hydratingError: '网络中断' }), onRetryHydrate: retry });
    expect(screen.getByText('45%')).toBeTruthy();
    expect(screen.getByTestId('hydrate-error').textContent).toContain('读取进度失败');
    expect(screen.getByTestId('hydrate-error').textContent).toContain('网络中断');
    expect(visibleText()).not.toContain('0%');
    fireEvent.click(screen.getByTestId('hydrate-retry'));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('succeeded report retry error shows the report error with a retry button', () => {
    const retry = vi.fn();
    renderDetail({ task: taskOf({ status: 'succeeded', phase: 'terminal', reportError: '团队详评报告刷新失败：网络中断' }), onRetryHydrate: retry });
    expect(screen.getByTestId('report-error').textContent).toContain('团队详评报告刷新失败');
    expect(screen.getByTestId('report-loading').textContent).toContain('正在读取团队详评');
    fireEvent.click(screen.getByTestId('report-retry'));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('generating (per-tender submitting) disables generation even without an active entry', () => {
    renderDetail({ task: null, generating: true });
    expect((screen.getByTestId('generate-detail') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('team-generate') as HTMLButtonElement).disabled).toBe(true);
  });
});
