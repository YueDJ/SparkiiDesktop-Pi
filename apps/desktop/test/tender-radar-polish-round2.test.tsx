/**
 * Second polish round: discoverability and small frictions. Each block here pins one
 * finding from docs/superpowers/reviews/2026-12-01-tender-radar-polish-audit.md §5.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RadarChatSurface } from '../agents/tender-radar/surface/components/radar-chat-surface.js';
import type { AgentSurfaceProps, SessionEntry } from '../src/surface/contract.js';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { RadarToast, TOAST_TIMEOUT_MS } from '../agents/tender-radar/surface/components/radar-toast.js';
import {
  DEFAULT_FILTERS, STATUS_FILTER_LABELS, daysLeft, statusAppliesTo, statusFiltersFor,
  type Filters, type Opportunity,
} from '../agents/tender-radar/surface/model.js';

const here = dirname(fileURLToPath(import.meta.url));

afterEach(() => { cleanup(); vi.useRealTimers(); });

function teamItem(id: string, title: string): Opportunity {
  return {
    id, title, kind: 'manual', buyer: '采购人', region: '深圳', category: '直饮水',
    publishedAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z', version: 1,
    sources: [], summary: '', hasDetail: false, privacy: 'team',
  } as Opportunity;
}

function renderList(args: { items?: Opportunity[]; filters?: Filters; selectedId?: string; onNotice?(text: string): void } = {}) {
  const setFilters = vi.fn();
  const onNotice = vi.fn(args.onNotice);
  render(<RadarList
    items={args.items ?? []}
    filters={args.filters ?? DEFAULT_FILTERS}
    selectedId={args.selectedId}
    setFilters={setFilters}
    onNotice={onNotice}
    loading={false}
    error={null}
    offline={false}
    onRefresh={vi.fn()}
    onOpen={vi.fn()}
    onManual={vi.fn()}
  />);
  return { setFilters, onNotice };
}

function statusValues(): string[] {
  // 筛选项现在在抽屉里（列表上方只留一个「筛选 N」），先打开抽屉 —— 与真实用户动作一致。
  if (!screen.queryByTestId('radar-filter-drawer')) {
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
  }
  const select = screen.getByLabelText('状态筛选') as HTMLSelectElement;
  return [...select.options].map((option) => option.value);
}

describe('radar status filter follows the range', () => {
  it('only offers statuses the range can produce', () => {
    // 已看/已忽略 exist on local rows only; 已中标/未中标/已暂停 on team rows only.
    expect(statusFiltersFor('team')).toEqual(expect.not.arrayContaining(['viewed', 'ignored']));
    expect(statusFiltersFor('team')).toEqual(expect.arrayContaining(['new', 'following', 'won', 'lost', 'paused']));
    expect(statusFiltersFor('private')).toEqual(expect.not.arrayContaining(['won', 'lost', 'paused']));
    expect(statusFiltersFor('private')).toEqual(expect.arrayContaining(['new', 'viewed', 'ignored', 'following']));
    expect(statusFiltersFor('all')).toEqual(expect.arrayContaining(['new', 'viewed', 'ignored', 'following', 'won', 'lost', 'paused']));
  });

  it('hides the other range statuses from the dropdown', () => {
    renderList({ filters: { ...DEFAULT_FILTERS, scope: 'team' } });
    expect(statusValues()).not.toContain('viewed');
    expect(statusValues()).not.toContain('ignored');
    expect(statusValues()).toContain('won');
    cleanup();
    renderList({ filters: { ...DEFAULT_FILTERS, scope: 'private' } });
    expect(statusValues()).toContain('viewed');
    expect(statusValues()).not.toContain('won');
  });

  it('clears a status the new range cannot use and tells the user why', () => {
    const { setFilters, onNotice } = renderList({ filters: { ...DEFAULT_FILTERS, scope: 'private', status: 'viewed' } });
    fireEvent.click(screen.getByRole('button', { name: '团队' }));
    expect(setFilters).toHaveBeenCalledWith(expect.objectContaining({ scope: 'team', status: 'all' }));
    expect(onNotice).toHaveBeenCalledOnce();
    expect(onNotice.mock.calls[0][0]).toContain(STATUS_FILTER_LABELS.viewed);
  });

  it('keeps a status that still applies to the new range', () => {
    const { setFilters, onNotice } = renderList({ filters: { ...DEFAULT_FILTERS, scope: 'team', status: 'following' } });
    fireEvent.click(screen.getByRole('button', { name: '我的' }));
    expect(setFilters).toHaveBeenCalledWith(expect.objectContaining({ scope: 'private', status: 'following' }));
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('knows which statuses a range accepts', () => {
    expect(statusAppliesTo('all', 'viewed')).toBe(true);
    expect(statusAppliesTo('all', 'won')).toBe(true);
    expect(statusAppliesTo('team', 'viewed')).toBe(false);
    expect(statusAppliesTo('private', 'won')).toBe(false);
    expect(statusAppliesTo('private', 'all')).toBe(true);
  });
});

const teamTender = {
  id: 'T-1', title: '某园区直饮水设备采购', kind: 'manual', buyer: '某园区管委会', region: '深圳', category: '直饮水',
  publishedAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z', version: 1, sources: [], summary: '', hasDetail: true, privacy: 'team',
  attachments: [{ id: 'A-1', name: '演示需求.pdf', contentType: 'application/pdf', size: 2048, parseStatus: 'parsed' }], versions: [],
  analysisSummary: { analysisId: 'AN-1', version: 1 },
} as unknown as Opportunity;

const teamAnalysis = {
  analysisId: 'AN-1', tenderId: 'T-1', type: 'team', visibility: 'team', version: 1,
  sections: [{ number: 1, title: '结论', markdown: '可以投。', citations: [] }], citations: [],
} as unknown as Parameters<typeof RadarDetail>[0]['analysis'];

const rawTender = {
  ...teamTender,
  attachments: [
    { id: 'A-dwg', name: '勘察图纸.dwg', contentType: 'application/acad', size: 4096, parseStatus: 'parsed' },
    { id: 'A-nostatus', name: '需求.pdf', contentType: 'application/pdf', size: 2048 },
  ],
} as unknown as Opportunity;

function detailActions(overrides: Partial<DetailActions> = {}): DetailActions {
  const noop = vi.fn();
  return {
    generate: noop, cancel: noop, export: noop, share: noop, claim: noop, status: noop, feedback: noop,
    saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'T-1', pages: [] })), loadTimeline: vi.fn(async () => []), loadCases: vi.fn(async () => ({ items: [] })),
    readAttachment: vi.fn(async () => ({ name: '演示需求.pdf', bytes: new Uint8Array([1, 2, 3]) })),
    openAttachment: vi.fn(async () => undefined), saveAttachment: vi.fn(async () => undefined),
    loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
    ...overrides,
  } as DetailActions;
}

function renderDetail(overrides: Partial<DetailActions> = {}, item: Opportunity = teamTender) {
  render(<RadarDetail
    item={item}
    items={[item]}
    notes={[]}
    analysis={teamAnalysis}
    progress={null}
    busy={false}
    error={null}
    onError={vi.fn()}
    onSelect={vi.fn()}
    actions={detailActions(overrides)}
    localContactAvailable={false}
  />);
  fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
}

describe('radar feedback is final', () => {
  it('makes 值得/不值得 single-use and says the feedback landed', async () => {
    const feedback = vi.fn();
    renderDetail({ feedback });
    fireEvent.click(await screen.findByRole('button', { name: '值得' }));
    expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ id: 'T-1' }), true);
    expect(await screen.findByText('已反馈，感谢')).toBeTruthy();
    const worth = screen.getByRole('button', { name: '值得' }) as HTMLButtonElement;
    const notWorth = screen.getByRole('button', { name: '不值得' }) as HTMLButtonElement;
    expect(worth.disabled).toBe(true);
    expect(notWorth.disabled).toBe(true);
    fireEvent.click(notWorth);
    expect(feedback).toHaveBeenCalledOnce();
  });
});

describe('radar attachment honesty', () => {
  it('explains a file type it cannot preview instead of leaving only 下载', async () => {
    renderDetail({}, rawTender);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    const rows = await screen.findAllByTestId('attachment-row');
    expect(rows[0].textContent).toContain('该类型不支持预览');
    expect(within(rows[0]).queryByRole('button', { name: '预览' })).toBeNull();
  });

  it('says the parse state is unknown instead of pretending it is pending', async () => {
    renderDetail({}, rawTender);
    fireEvent.click(screen.getByRole('tab', { name: '附件' }));
    const rows = await screen.findAllByTestId('attachment-row');
    expect(rows[1].textContent).toContain('解析状态未知');
    expect(rows[1].textContent).not.toContain('待解析');
    expect(rows[0].textContent).toContain('已解析');
  });
});

describe('radar list remembers the row you came back from', () => {
  it('marks the last opened row as selected', () => {
    renderList({ items: [teamItem('T-1', '第一条商机'), teamItem('T-2', '第二条商机')], selectedId: 'T-2' });
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0].getAttribute('aria-selected')).toBe('false');
    expect(rows[1].getAttribute('aria-selected')).toBe('true');
  });

  it('styles the selected row from the design tokens', () => {
    const css = readFileSync(resolve(here, '..', 'agents/tender-radar/surface/radar.css'), 'utf8');
    expect(css).toMatch(/\.tender-table tbody tr\[aria-selected="true"\][^}]*background:var\(--primary-soft\)/);
  });
});

describe('daysLeft counts local days', () => {
  const at = (value: string) => new Date(value).getTime();

  it('is zero on the deadline day whatever the hour', () => {
    expect(daysLeft('2026-12-05', at('2026-12-05T07:00:00'))).toBe(0);
    expect(daysLeft('2026-12-05', at('2026-12-05T23:30:00'))).toBe(0);
  });

  it('counts tomorrow as one day from any point today', () => {
    expect(daysLeft('2026-12-06', at('2026-12-05T00:01:00'))).toBe(1);
    expect(daysLeft('2026-12-06', at('2026-12-05T23:59:00'))).toBe(1);
  });

  it('goes negative only after the day has passed', () => {
    expect(daysLeft('2026-12-04', at('2026-12-05T00:01:00'))).toBe(-1);
    expect(daysLeft('2026-12-04', at('2026-12-04T23:59:00'))).toBe(0);
  });

  it('accepts a full ISO stamp and reads only its date part', () => {
    expect(daysLeft('2026-12-05T10:00:00Z', at('2026-12-05T09:00:00'))).toBe(0);
  });

  it('returns null for missing or unparsable deadlines', () => {
    expect(daysLeft(undefined)).toBeNull();
    expect(daysLeft('')).toBeNull();
    expect(daysLeft('下个月')).toBeNull();
  });
});

describe('radar toast gets out of the way', () => {
  it('closes itself after a few seconds', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<RadarToast message="已共享给团队" onClose={onClose} />);
    // 4–5s: not a flicker, not a permanent band.
    expect(TOAST_TIMEOUT_MS).toBeGreaterThanOrEqual(4000);
    expect(TOAST_TIMEOUT_MS).toBeLessThanOrEqual(5000);
    vi.advanceTimersByTime(3999);
    expect(onClose).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1501);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes on Escape and keeps the manual close button', () => {
    const onClose = vi.fn();
    render(<RadarToast message="已保存到本机" onClose={onClose} />);
    expect(screen.getByRole('status').textContent).toContain('已保存到本机');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('does not steal Escape from an open dialog', () => {
    const onClose = vi.fn();
    render(<><RadarToast message="已保存到本机" onClose={onClose} /><div aria-modal="true" role="dialog" /></>);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});

const radarSkills = [
  { name: 'explain_score', description: '解释评分' },
  { name: 'compare_tenders', description: '对比商机' },
  { name: 'followup_draft', description: '起草跟进' },
];
const noopActions: AgentSurfaceProps['actions'] = { newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() };

function chatApi() {
  return {
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: null, workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: radarSkills })),
    setChatModel: vi.fn(async () => ({ ok: true })),
    setChatThinkingLevel: vi.fn(async () => ({ ok: true })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    promptSession: vi.fn(async () => ({ ok: true })),
    abortChat: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: null })),
    on: vi.fn(() => () => undefined),
  };
}

function renderChat(entries: SessionEntry[], suggestions?: Array<{ label: string; prompt: string; skill?: string }>) {
  const api = chatApi();
  (window as unknown as { sparkii: unknown }).sparkii = api;
  render(<RadarChatSurface agent={{ id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' }} sessionId="session-1" mode="live" session={{ entries, streaming: false, meta: {} }} actions={noopActions} api={api as never} suggestions={suggestions} />);
  return api;
}

describe('radar chat skills are visible', () => {
  it('renders the whole snake_case skill name in the timeline chip', async () => {
    renderChat([{ kind: 'message', id: 'm-1', role: 'user', text: '/explain_score 解释当前匹配度' } as SessionEntry]);
    const chip = await screen.findByTestId('timeline-skill-chip');
    expect(chip.textContent).toBe('技能 · explain_score');
    expect(screen.getByText('解释当前匹配度')).toBeTruthy();
  });

  it('shows which skill a suggestion will use and sends it with the skill prefix', async () => {
    const api = renderChat([], [{ label: '解释当前匹配度', prompt: '/explain_score 解释当前匹配度', skill: 'explain_score' }]);
    const list = await screen.findByTestId('chat-suggestions');
    const explain = within(list).getAllByRole('button').find((button) => button.textContent?.includes('解释当前匹配度'));
    expect(explain?.textContent).toContain('explain_score');
    fireEvent.click(explain!);
    expect(api.promptSession).toHaveBeenCalled();
    expect(api.promptSession.mock.calls[0][1]).toBe('/explain_score 解释当前匹配度');
  });
});

describe('citation labels', () => {
  it('labels a citation by ref and never leaks the raw kind enum', () => {
    const analysis = {
      ...teamAnalysis,
      sections: [{ number: 1, title: '结论', markdown: '可以投。', citations: ['c-req', 'c-plain'] }],
      citations: [
        { id: 'c-req', kind: 'tender_document', ref: 'requirement', title: '资质要求', locator: '第 2 段' },
        { id: 'c-plain', kind: 'knowledge', title: '历史案例' },
      ],
    } as unknown as Parameters<typeof RadarDetail>[0]['analysis'];
    render(<RadarDetail
      item={teamTender} items={[teamTender]} notes={[]} analysis={analysis} progress={null} busy={false} error={null}
      onError={vi.fn()} onSelect={vi.fn()} actions={detailActions()} localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: '团队详评' }));
    expect(screen.getByText('招标要求')).toBeTruthy();
    for (const raw of ['tender_document', 'knowledge', 'inference']) {
      expect(screen.queryByText(raw)).toBeNull();
    }
    expect(screen.getByText(/历史案例/)).toBeTruthy();
  });
});
