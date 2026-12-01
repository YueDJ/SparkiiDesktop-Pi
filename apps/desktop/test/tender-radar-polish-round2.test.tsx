/**
 * Second polish round: discoverability and small frictions. Each block here pins one
 * finding from docs/superpowers/reviews/2026-12-01-tender-radar-polish-audit.md §5.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
