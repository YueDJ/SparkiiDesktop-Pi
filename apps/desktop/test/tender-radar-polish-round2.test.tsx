/**
 * Second polish round: discoverability and small frictions. Each block here pins one
 * finding from docs/superpowers/reviews/2026-12-01-tender-radar-polish-audit.md §5.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RadarChatSurface } from '../agents/tender-radar/surface/components/radar-chat-surface.js';
import type { AgentSurfaceProps, SessionEntry } from '../src/surface/contract.js';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';
import {
  DEFAULT_FILTERS, STATUS_FILTER_LABELS, statusAppliesTo, statusFiltersFor,
  type Filters, type Opportunity,
} from '../agents/tender-radar/surface/model.js';

afterEach(() => cleanup());

function teamItem(id: string, title: string): Opportunity {
  return {
    id, title, kind: 'manual', buyer: '采购人', region: '深圳', category: '直饮水',
    publishedAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z', version: 1,
    sources: [], summary: '', hasDetail: false, privacy: 'team',
  } as Opportunity;
}

function renderList(args: { items?: Opportunity[]; filters?: Filters; onNotice?(text: string): void } = {}) {
  const setFilters = vi.fn();
  const onNotice = vi.fn(args.onNotice);
  render(<RadarList
    items={args.items ?? []}
    filters={args.filters ?? DEFAULT_FILTERS}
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
