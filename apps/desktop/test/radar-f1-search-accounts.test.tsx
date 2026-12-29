import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountListItem, OpportunityListItem, TenderRadarClient } from '@sparkii/connectors';
import { RadarOpportunities } from '../agents/tender-radar/surface/components/radar-opportunities.js';
import { RadarAccounts } from '../agents/tender-radar/surface/components/radar-accounts.js';

const ACCOUNT: AccountListItem = {
  id: 'acc_1', name: '某客户有限公司', creditCode: null, creditCodeMissing: true,
  aliasCount: 0, opportunityCount: 0, revision: 1, updatedAt: '2026-12-24T17:30:00+08:00',
};

const OPPORTUNITY: OpportunityListItem = {
  id: 'opp_1', opportunityId: 'opp_1', primaryTenderId: 'tender_1', tenderId: 'tender_1',
  title: '旧机会', stage: 'lead', paused: false, status: 'new', archiveState: 'active',
  ownerId: null, ownerName: null, accountId: null, accountName: null, accountMatch: null,
  creditCodeMissing: false, tenderCount: 0, revision: 1, updatedAt: '2026-12-24T17:30:00+08:00',
};

function opportunity(id: string, title: string): OpportunityListItem {
  return { ...OPPORTUNITY, id, opportunityId: id, primaryTenderId: `tender_${id}`, tenderId: `tender_${id}`, title };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function noopClient(overrides: Partial<Record<string, unknown>>) {
  return overrides as unknown as TenderRadarClient;
}

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('F1 B-04 · search q is sent trimmed (or omitted when blank)', () => {
  it('opportunities: sends trimmed q, omits q for whitespace-only input', async () => {
    const listOpportunities = vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } }));
    render(<RadarOpportunities
      client={noopClient({ listOpportunities, listAccounts: vi.fn(async () => ({ items: [], page: { hasMore: false } })) })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await waitFor(() => expect(listOpportunities).toHaveBeenCalledTimes(1));
    const input = screen.getByLabelText('搜索跟进');
    fireEvent.change(input, { target: { value: '  智慧  ' } });
    await waitFor(() => expect(listOpportunities).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(listOpportunities.mock.calls[1]![0]).toEqual({ scope: 'active', limit: 20, q: '智慧', mine: 1 });
    fireEvent.change(input, { target: { value: '   ' } });
    await waitFor(() => expect(listOpportunities).toHaveBeenCalledTimes(3), { timeout: 1500 });
    expect(listOpportunities.mock.calls[2]![0]).toEqual({ scope: 'active', limit: 20, mine: 1 });
    expect(listOpportunities.mock.calls[2]![0]).not.toHaveProperty('q');
  });

  it('accounts: sends trimmed q, omits q for whitespace-only input', async () => {
    const listAccounts = vi.fn(async () => ({ items: [ACCOUNT], page: { hasMore: false } }));
    render(<RadarAccounts
      client={noopClient({ listAccounts })}
      selectedAccountId={null} onSelectAccount={vi.fn()} onOpenOpportunity={vi.fn()} onForbidden={vi.fn()}
    />);
    await waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(1));
    expect(listAccounts.mock.calls[0]![0]).toEqual({ limit: 20 });
    const input = screen.getByLabelText('搜索客户');
    fireEvent.change(input, { target: { value: '  某客户  ' } });
    await waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(listAccounts.mock.calls[1]![0]).toEqual({ limit: 20, q: '某客户' });
    fireEvent.change(input, { target: { value: '   ' } });
    await waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(3), { timeout: 1500 });
    expect(listAccounts.mock.calls[2]![0]).toEqual({ limit: 20 });
    expect(listAccounts.mock.calls[2]![0]).not.toHaveProperty('q');
  });

  it('opportunities: blocks raw >128 even when trimmed q is <=128 with zero request', async () => {
    const listOpportunities = vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } }));
    render(<RadarOpportunities
      client={noopClient({ listOpportunities, listAccounts: vi.fn(async () => ({ items: [], page: { hasMore: false } })) })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await waitFor(() => expect(listOpportunities).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('搜索跟进'), { target: { value: ` ${'字'.repeat(128)}` } });
    await screen.findByText('搜索关键词不能超过 128 字', {}, { timeout: 1500 });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(listOpportunities).toHaveBeenCalledTimes(1);
  });

  it('accounts: blocks raw >128 even when trimmed q is <=128 with zero request', async () => {
    const listAccounts = vi.fn(async () => ({ items: [ACCOUNT], page: { hasMore: false } }));
    render(<RadarAccounts
      client={noopClient({ listAccounts })}
      selectedAccountId={null} onSelectAccount={vi.fn()} onOpenOpportunity={vi.fn()} onForbidden={vi.fn()}
    />);
    await waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('搜索客户'), { target: { value: ` ${'字'.repeat(128)}` } });
    await screen.findByText(/搜索关键词不能超过 128 字/, {}, { timeout: 1500 });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(listAccounts).toHaveBeenCalledTimes(1);
  });
});

describe('F1 C-07 · search debounce keeps the old list and fences stale responses', () => {
  it('opportunities: five rapid keystrokes send one trailing request, old rows stay visible without loading flash', async () => {
    const listOpportunities = vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } }));
    render(<RadarOpportunities
      client={noopClient({ listOpportunities, listAccounts: vi.fn(async () => ({ items: [], page: { hasMore: false } })) })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    const input = screen.getByLabelText('搜索跟进');
    for (const value of ['智', '智慧', '智慧城', '智慧城市', '智慧城市一']) {
      fireEvent.change(input, { target: { value } });
      expect(screen.getByText('旧机会')).toBeTruthy();
      expect(screen.queryByTestId('crm-opportunities-loading')).toBeNull();
    }
    await waitFor(() => expect(listOpportunities).toHaveBeenCalledTimes(2), { timeout: 1500 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(listOpportunities).toHaveBeenCalledTimes(2);
    expect(listOpportunities.mock.calls[1]![0]).toMatchObject({ q: '智慧城市一' });
  });

  it('opportunities: stale slower response does not overwrite the newer query result', async () => {
    const slow = deferred<{ items: OpportunityListItem[]; page: { hasMore: boolean } }>();
    const fast = deferred<{ items: OpportunityListItem[]; page: { hasMore: boolean } }>();
    const listOpportunities = vi.fn()
      .mockResolvedValueOnce({ items: [OPPORTUNITY], page: { hasMore: false } })
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(() => fast.promise);
    render(<RadarOpportunities
      client={noopClient({ listOpportunities, listAccounts: vi.fn(async () => ({ items: [], page: { hasMore: false } })) })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    const input = screen.getByLabelText('搜索跟进');
    fireEvent.change(input, { target: { value: '甲' } });
    await waitFor(() => expect(listOpportunities).toHaveBeenCalledTimes(2), { timeout: 1500 });
    fireEvent.change(input, { target: { value: '乙' } });
    await waitFor(() => expect(listOpportunities).toHaveBeenCalledTimes(3), { timeout: 1500 });
    fast.resolve({ items: [opportunity('opp_new', '新结果')], page: { hasMore: false } });
    await screen.findByText('新结果');
    slow.resolve({ items: [opportunity('opp_stale', '旧响应')], page: { hasMore: false } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText('新结果')).toBeTruthy();
    expect(screen.queryByText('旧响应')).toBeNull();
  });

  it('opportunities: non-q filter switches remain immediate', async () => {
    const listOpportunities = vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } }));
    render(<RadarOpportunities
      client={noopClient({ listOpportunities, listAccounts: vi.fn(async () => ({ items: [], page: { hasMore: false } })) })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    expect(listOpportunities).toHaveBeenCalledTimes(2);
    expect(listOpportunities.mock.calls[1]![0]).toMatchObject({ scope: 'archived' });
  });

  it('accounts: five rapid keystrokes send one trailing request and keep old rows visible', async () => {
    const listAccounts = vi.fn(async () => ({ items: [ACCOUNT], page: { hasMore: false } }));
    render(<RadarAccounts
      client={noopClient({ listAccounts })}
      selectedAccountId={null} onSelectAccount={vi.fn()} onOpenOpportunity={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('某客户有限公司');
    const input = screen.getByLabelText('搜索客户');
    for (const value of ['某', '某客', '某客户', '某客户有', '某客户有限']) {
      fireEvent.change(input, { target: { value } });
      expect(screen.getByText('某客户有限公司')).toBeTruthy();
      expect(screen.queryByTestId('accounts-loading')).toBeNull();
    }
    await waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(2), { timeout: 1500 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(listAccounts).toHaveBeenCalledTimes(2);
    expect(listAccounts.mock.calls[1]![0]).toEqual({ limit: 20, q: '某客户有限' });
  });
});

describe('F1 B-05 · opportunity customer filter searches and paginates beyond the first 20 accounts', () => {
  it('searches accounts with trimmed q, loads more, and sends the chosen accountId without an unlinked-customer option', async () => {
    const accounts: AccountListItem[] = Array.from({ length: 25 }, (_, index) => ({
      ...ACCOUNT,
      id: `acc_${index + 1}`,
      name: `客户 ${String(index + 1).padStart(2, '0')}`,
    }));
    const listAccounts = vi.fn(async (query: { q?: string; limit?: number; cursor?: string } = {}) => {
      const q = (query.q ?? '').trim();
      const matched = accounts.filter((account) => !q || account.name.includes(q));
      const start = query.cursor ? Number(query.cursor) : 0;
      const limit = query.limit ?? 20;
      const items = matched.slice(start, start + limit);
      const next = start + limit < matched.length ? String(start + limit) : undefined;
      return { items, page: next ? { hasMore: true, cursor: next } : { hasMore: false } };
    });
    const listOpportunities = vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } }));
    render(<RadarOpportunities
      client={noopClient({ listOpportunities, listAccounts })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    const select = screen.getByLabelText('客户');
    fireEvent.focus(select);
    await waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(1));
    expect(listAccounts.mock.calls[0]![0]).toEqual({ limit: 20 });
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy());
    expect(screen.queryByRole('option', { name: '客户 21' })).toBeNull();
    expect(screen.queryByRole('option', { name: /未关联客户/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '加载更多客户' }));
    await waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(2));
    expect(listAccounts.mock.calls[1]![0]).toEqual({ limit: 20, cursor: '20' });
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 21' })).toBeTruthy());
    fireEvent.change(select, { target: { value: 'acc_21' } });
    await waitFor(() => expect(listOpportunities.mock.calls.at(-1)?.[0]).toMatchObject({ accountId: 'acc_21', scope: 'active', limit: 20 }));

    const search = screen.getByLabelText('搜索客户');
    fireEvent.change(search, { target: { value: '  客户 25  ' } });
    await waitFor(() => expect(listAccounts.mock.calls.at(-1)?.[0]).toEqual({ limit: 20, q: '客户 25' }), { timeout: 1500 });
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 25' })).toBeTruthy());
    fireEvent.change(select, { target: { value: 'acc_25' } });
    await waitFor(() => expect(listOpportunities.mock.calls.at(-1)?.[0]).toMatchObject({ accountId: 'acc_25' }));
  });

  it('shows a readable customer-filter error with a working retry', async () => {
    let fail = true;
    const listAccounts = vi.fn(async () => {
      if (fail) throw new Error('accounts down');
      return { items: [ACCOUNT], page: { hasMore: false } };
    });
    render(<RadarOpportunities
      client={noopClient({ listOpportunities: vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } })), listAccounts })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    fireEvent.focus(screen.getByLabelText('客户'));
    const card = await screen.findByTestId('crm-accounts-filter-error');
    expect(card.textContent).toContain('客户读取失败');
    fail = false;
    fireEvent.click(within(card).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByRole('option', { name: '某客户有限公司' })).toBeTruthy());
    expect(listAccounts).toHaveBeenCalledTimes(2);
  });

  it('customer search blocks raw >128 even when trimmed q is <=128 with zero request', async () => {
    const accounts: AccountListItem[] = Array.from({ length: 25 }, (_, index) => ({
      ...ACCOUNT, id: `acc_${index + 1}`, name: `客户 ${String(index + 1).padStart(2, '0')}`,
    }));
    const listAccounts = vi.fn(async (query: { q?: string; limit?: number; cursor?: string } = {}) => {
      const q = (query.q ?? '').trim();
      const matched = accounts.filter((account) => !q || account.name.includes(q));
      const start = query.cursor ? Number(query.cursor) : 0;
      const limit = query.limit ?? 20;
      const items = matched.slice(start, start + limit);
      const next = start + limit < matched.length ? String(start + limit) : undefined;
      return { items, page: next ? { hasMore: true, cursor: next } : { hasMore: false } };
    });
    render(<RadarOpportunities
      client={noopClient({ listOpportunities: vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } })), listAccounts })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    fireEvent.focus(screen.getByLabelText('客户'));
    await waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('搜索客户'), { target: { value: ` ${'字'.repeat(128)}` } });
    await screen.findByText(/搜索关键词不能超过 128 字/, {}, { timeout: 1500 });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(listAccounts).toHaveBeenCalledTimes(1);
  });

  it('keeps the selected customer option and accountId when the customer search is cleared', async () => {
    const accounts: AccountListItem[] = Array.from({ length: 25 }, (_, index) => ({
      ...ACCOUNT, id: `acc_${index + 1}`, name: `客户 ${String(index + 1).padStart(2, '0')}`,
    }));
    const listAccounts = vi.fn(async (query: { q?: string; limit?: number; cursor?: string } = {}) => {
      const q = (query.q ?? '').trim();
      const matched = accounts.filter((account) => !q || account.name.includes(q));
      const start = query.cursor ? Number(query.cursor) : 0;
      const limit = query.limit ?? 20;
      const items = matched.slice(start, start + limit);
      const next = start + limit < matched.length ? String(start + limit) : undefined;
      return { items, page: next ? { hasMore: true, cursor: next } : { hasMore: false } };
    });
    const listOpportunities = vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } }));
    render(<RadarOpportunities
      client={noopClient({ listOpportunities, listAccounts })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    fireEvent.focus(screen.getByLabelText('客户'));
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('搜索客户'), { target: { value: '  客户 25  ' } });
    await waitFor(() => expect(listAccounts.mock.calls.at(-1)?.[0]).toEqual({ limit: 20, q: '客户 25' }), { timeout: 1500 });
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 25' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('客户'), { target: { value: 'acc_25' } });
    await waitFor(() => expect(listOpportunities.mock.calls.at(-1)?.[0]).toMatchObject({ accountId: 'acc_25' }));

    fireEvent.click(screen.getByRole('button', { name: '清除客户搜索' }));
    await waitFor(() => expect(listAccounts.mock.calls.at(-1)?.[0]).toEqual({ limit: 20 }), { timeout: 1500 });
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy());
    const select = screen.getByLabelText('客户') as HTMLSelectElement;
    expect(select.value).toBe('acc_25');
    expect(within(select).getByRole('option', { name: '客户 25' })).toBeTruthy();
    const callsBeforeRefresh = listOpportunities.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(listOpportunities.mock.calls.length).toBe(callsBeforeRefresh + 1));
    expect(listOpportunities.mock.calls.at(-1)?.[0]).toMatchObject({ accountId: 'acc_25' });
  });

  it('restores the customer search text to the last successful query when closing a search error card', async () => {
    const accounts: AccountListItem[] = Array.from({ length: 25 }, (_, index) => ({
      ...ACCOUNT, id: `acc_${index + 1}`, name: `客户 ${String(index + 1).padStart(2, '0')}`,
    }));
    let failSearch = false;
    const listAccounts = vi.fn(async (query: { q?: string; limit?: number; cursor?: string } = {}) => {
      if (failSearch) throw new Error('search down');
      const q = (query.q ?? '').trim();
      const matched = accounts.filter((account) => !q || account.name.includes(q));
      const start = query.cursor ? Number(query.cursor) : 0;
      const limit = query.limit ?? 20;
      const items = matched.slice(start, start + limit);
      const next = start + limit < matched.length ? String(start + limit) : undefined;
      return { items, page: next ? { hasMore: true, cursor: next } : { hasMore: false } };
    });
    render(<RadarOpportunities
      client={noopClient({ listOpportunities: vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } })), listAccounts })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    fireEvent.focus(screen.getByLabelText('客户'));
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy());
    failSearch = true;
    const input = screen.getByLabelText('搜索客户') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '客户 25' } });
    const card = await screen.findByTestId('crm-accounts-filter-error');
    expect(card.textContent).toContain('客户读取失败');
    expect(input.value).toBe('客户 25');
    fireEvent.click(within(card).getByRole('button', { name: '关闭' }));
    expect(input.value).toBe('');
    expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy();
  });

  it('retries only the failed load-more page without dropping already loaded customers', async () => {
    const accounts: AccountListItem[] = Array.from({ length: 25 }, (_, index) => ({
      ...ACCOUNT, id: `acc_${index + 1}`, name: `客户 ${String(index + 1).padStart(2, '0')}`,
    }));
    let failCursor = true;
    const listAccounts = vi.fn(async (query: { q?: string; limit?: number; cursor?: string } = {}) => {
      if (query.cursor && failCursor) { failCursor = false; throw new Error('page down'); }
      const q = (query.q ?? '').trim();
      const matched = accounts.filter((account) => !q || account.name.includes(q));
      const start = query.cursor ? Number(query.cursor) : 0;
      const limit = query.limit ?? 20;
      const items = matched.slice(start, start + limit);
      const next = start + limit < matched.length ? String(start + limit) : undefined;
      return { items, page: next ? { hasMore: true, cursor: next } : { hasMore: false } };
    });
    render(<RadarOpportunities
      client={noopClient({ listOpportunities: vi.fn(async () => ({ items: [OPPORTUNITY], page: { hasMore: false } })), listAccounts })}
      onOpenOpportunity={vi.fn()} onViewAnnouncements={vi.fn()} onForbidden={vi.fn()}
    />);
    await screen.findByText('旧机会');
    fireEvent.focus(screen.getByLabelText('客户'));
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '加载更多客户' }));
    const card = await screen.findByTestId('crm-accounts-filter-error');
    expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy();
    const callsBeforeRetry = listAccounts.mock.calls.length;
    fireEvent.click(within(card).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByRole('option', { name: '客户 25' })).toBeTruthy());
    expect(listAccounts.mock.calls.length).toBe(callsBeforeRetry + 1);
    expect(listAccounts.mock.calls.at(-1)?.[0]).toEqual({ limit: 20, cursor: '20' });
    expect(screen.getByRole('option', { name: '客户 01' })).toBeTruthy();
  });
});
