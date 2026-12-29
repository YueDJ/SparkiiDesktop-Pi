import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { ErrorProvider, useErrors, type ErrorRecord, type ErrorStoreAdapter, type ErrorPage } from '@sparkii/ui';

afterEach(cleanup);

const FP = 'a'.repeat(64);
const PROBLEM = 'E-AAAAAAAAAAAA';

function record(over: Partial<ErrorRecord> = {}): ErrorRecord {
  const now = Date.now();
  return {
    id: 'old-id',
    message: '同一故障',
    source: 'ui',
    createdAt: now,
    read: false,
    fingerprint: FP,
    problemCode: PROBLEM,
    occurrences: 1,
    firstSeen: now,
    lastSeen: now,
    ...over,
  };
}

function makeControlledStore(initial: ErrorRecord[]) {
  let current = [...initial];
  let listener: ((rec: ErrorRecord) => void) | undefined;
  let resolveAppend: ((rec: ErrorRecord) => void) | undefined;
  const appendCalls: Array<Omit<ErrorRecord, 'read'>> = [];
  const store: ErrorStoreAdapter = {
    loadPage: vi.fn(async (): Promise<ErrorPage> => ({
      items: current.slice(),
      totalGroups: current.length,
      unreadGroups: current.filter((r) => !r.read).length,
      hasMore: false,
    })),
    append: vi.fn((rec) => {
      appendCalls.push(rec);
      return new Promise<ErrorRecord>((resolve) => { resolveAppend = resolve; });
    }),
    clearOne: vi.fn(async (id) => { current = current.filter((r) => r.id !== id); }),
    clearAll: vi.fn(async () => { current = []; }),
    markAllRead: vi.fn(async () => { current = current.map((r) => ({ ...r, read: true })); }),
    subscribe: (handler) => {
      listener = handler;
      return () => { listener = undefined; };
    },
  };
  return {
    store,
    appendCalls,
    emit: (rec: ErrorRecord) => listener?.(rec),
    resolveAppend: (rec: ErrorRecord) => resolveAppend?.(rec),
    setServer: (rows: ErrorRecord[]) => { current = rows; },
  };
}

function Harness() {
  const { records, unreadCount, totalGroups, hasMore, loadMore, reportError, clearOne, clearAll, markAllRead } = useErrors();
  return (
    <div>
      <span data-testid="rows">{records.length}</span>
      <span data-testid="unread">{unreadCount}</span>
      <span data-testid="total">{totalGroups}</span>
      <span data-testid="hasMore">{hasMore ? '1' : '0'}</span>
      <span data-testid="ids">{records.map((r) => `${r.id}:${r.occurrences ?? 1}`).join(',')}</span>
      <button onClick={() => reportError('同一故障', { source: 'ui', id: 'X' })}>报错</button>
      <button onClick={markAllRead}>已读</button>
      <button onClick={loadMore}>加载更多</button>
      <button onClick={() => clearOne('id-10')}>删id-10</button>
      <button onClick={() => clearOne('id-550')}>删id-550</button>
      <button onClick={clearAll}>清空</button>
    </div>
  );
}

function makePagedServer(initial: ErrorRecord[]) {
  let current = [...initial];
  let listener: ((rec: ErrorRecord) => void) | undefined;
  const loadPage = vi.fn(async ({ limit = 500, offset = 0 } = {}): Promise<ErrorPage> => {
    const items = current.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    return {
      items,
      totalGroups: current.length,
      unreadGroups: current.filter((r) => !r.read).length,
      hasMore: nextOffset < current.length,
      nextOffset,
    };
  });
  const store: ErrorStoreAdapter = {
    loadPage,
    append: vi.fn(async (rec) => ({ ...rec, read: false, id: rec.id || 'appended' })),
    clearOne: vi.fn(async (id) => { current = current.filter((r) => r.id !== id); }),
    clearAll: vi.fn(async () => { current = []; }),
    markAllRead: vi.fn(async () => { current = current.map((r) => ({ ...r, read: true })); }),
    subscribe: (handler) => {
      listener = handler;
      return () => { listener = undefined; };
    },
  };
  return {
    store,
    loadPage,
    set: (rows: ErrorRecord[]) => { current = rows; },
    update: (index: number, over: Partial<ErrorRecord>) => {
      const next = { ...current[index]!, ...over };
      current = current.map((item, i) => (i === index ? next : item));
      return next;
    },
    emit: async (rec: ErrorRecord) => {
      await act(async () => {
        listener?.(rec);
        await Promise.resolve();
        await Promise.resolve();
      });
    },
  };
}

async function renderReady(store: ErrorStoreAdapter) {
  render(<ErrorProvider store={store}><Harness /></ErrorProvider>);
  await waitFor(() => expect(store.loadPage).toHaveBeenCalled());
  await act(async () => { await Promise.resolve(); });
}

describe('ErrorProvider optimistic ↔ authoritative reconciliation (BLOCK-2)', () => {
  it('notifier arrives BEFORE append promise resolves: same fingerprint recurrence stays 1 row / 1 unread, no duplicate toast', async () => {
    const ctl = makeControlledStore([record()]);
    await renderReady(ctl.store);
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('1');

    fireEvent.click(screen.getByText('报错'));
    const authoritative = record({ id: 'X', occurrences: 2, lastSeen: Date.now() + 1 });
    act(() => { ctl.emit(authoritative); });
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('1');
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      ctl.resolveAppend(authoritative);
      await Promise.resolve();
    });
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('1');
    expect(screen.getByTestId('ids').textContent).toBe('X:2');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('append promise resolves BEFORE notifier: same fingerprint recurrence stays 1 row / 1 unread, no duplicate toast', async () => {
    const ctl = makeControlledStore([record()]);
    await renderReady(ctl.store);
    fireEvent.click(screen.getByText('报错'));
    const authoritative = record({ id: 'X', occurrences: 2, lastSeen: Date.now() + 1 });
    await act(async () => {
      ctl.resolveAppend(authoritative);
      await Promise.resolve();
    });
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('1');
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => { ctl.emit(authoritative); });
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('1');
    expect(screen.getByTestId('ids').textContent).toBe('X:2');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('new problem reconciles to one row with authoritative problemCode and keeps a toast', async () => {
    const ctl = makeControlledStore([]);
    await renderReady(ctl.store);
    fireEvent.click(screen.getByText('报错'));
    const authoritative = record({ id: 'X', occurrences: 1, createdAt: Date.now() });
    await act(async () => {
      ctl.resolveAppend(authoritative);
      ctl.emit(authoritative);
      await Promise.resolve();
    });
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('1');
    expect(screen.getByRole('alert').textContent).toContain(PROBLEM);
  });

  it('after markAllRead recurrence keeps read/unread accurate and does not re-toast; cooldown-expired new unread does toast', async () => {
    const ctl = makeControlledStore([record()]);
    await renderReady(ctl.store);
    fireEvent.click(screen.getByText('已读'));
    expect(screen.getByTestId('unread').textContent).toBe('0');
    ctl.setServer([record({ read: true })]);

    fireEvent.click(screen.getByText('报错'));
    const stillRead = record({ id: 'X', occurrences: 2, read: true });
    await act(async () => {
      ctl.emit(stillRead);
      ctl.resolveAppend(stillRead);
      await Promise.resolve();
    });
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('0');
    expect(screen.queryByRole('alert')).toBeNull();

    // 冷却期过后重新未读：仍 1 行，unread=1 且给出权威 toast
    fireEvent.click(screen.getByText('报错'));
    const reUnread = record({ id: 'Y', occurrences: 3, read: false });
    act(() => { ctl.emit(reUnread); });
    await act(async () => {
      ctl.resolveAppend(reUnread);
      await Promise.resolve();
    });
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('1');
    expect(screen.getByRole('alert').textContent).toContain(PROBLEM);
  });

  it('clearAll then subsequent same-problem reports start clean at 1 row / 1 unread', async () => {
    const ctl = makeControlledStore([record()]);
    await renderReady(ctl.store);
    fireEvent.click(screen.getByText('清空'));
    expect(screen.getByTestId('rows').textContent).toBe('0');
    expect(screen.getByTestId('unread').textContent).toBe('0');
    ctl.setServer([]);
    fireEvent.click(screen.getByText('报错'));
    const fresh = record({ id: 'N', occurrences: 1, createdAt: Date.now() });
    await act(async () => {
      ctl.emit(fresh);
      ctl.resolveAppend(fresh);
      await Promise.resolve();
    });
    expect(screen.getByTestId('rows').textContent).toBe('1');
    expect(screen.getByTestId('unread').textContent).toBe('1');
  });

  it('hidden READ off-page recurrence keeps unread 599 and new problem updates to 601/600; clearAll resets', async () => {
    const base = Date.now() - 5000;
    const rows = Array.from({ length: 600 }, (_, i) => record({
      id: `id-${i}`,
      fingerprint: (i + 1).toString(16).padStart(64, '0'),
      problemCode: 'E-' + (i + 1).toString(16).padStart(12, '0').toUpperCase(),
      message: `独立问题 ${i}`,
      createdAt: base + i,
      firstSeen: base + i,
      lastSeen: base + i,
      occurrences: 1,
    }));
    rows[550] = { ...rows[550]!, read: true };
    const srv = makePagedServer(rows);
    render(<ErrorProvider store={srv.store}><Harness /></ErrorProvider>);
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('500'));
    expect(screen.getByTestId('unread').textContent).toBe('599');
    expect(screen.getByTestId('total').textContent).toBe('600');
    expect(screen.getByTestId('hasMore').textContent).toBe('1');

    // 页外已读组冷却内重现（read 仍 true）：不能把 hidden unread 瞎减。
    const readRecurrence = srv.update(550, { occurrences: 2, read: true, lastSeen: base + 9000 });
    await srv.emit(readRecurrence);
    expect(screen.getByTestId('rows').textContent).toBe('501');
    expect(screen.getByTestId('unread').textContent).toBe('599');
    expect(screen.getByTestId('total').textContent).toBe('600');
    expect(screen.getByTestId('hasMore').textContent).toBe('1');

    // 新问题：未读 +1、总数 +1，不虚增 hidden 部分。
    const newIssue = record({
      id: 'id-new',
      fingerprint: 'f'.repeat(64),
      problemCode: 'E-FFFFFFFFFFFF',
      message: '新问题',
      read: false,
      occurrences: 1,
      createdAt: base + 9999,
      firstSeen: base + 9999,
      lastSeen: base + 9999,
    });
    srv.set([newIssue, ...rows.map((row) => (row.id === 'id-550' ? readRecurrence : row))]);
    await srv.emit(newIssue);
    expect(screen.getByTestId('rows').textContent).toBe('502');
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('total').textContent).toBe('601');
    expect(screen.getByTestId('hasMore').textContent).toBe('1');

    fireEvent.click(screen.getByText('清空'));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('rows').textContent).toBe('0');
    expect(screen.getByTestId('unread').textContent).toBe('0');
    expect(screen.getByTestId('total').textContent).toBe('0');
    expect(screen.getByTestId('hasMore').textContent).toBe('0');
  });

  it('hidden READ off-page group cooling to unread increases unread to 600 then loadMore shows all 600', async () => {
    const base = Date.now() - 5000;
    const rows = Array.from({ length: 600 }, (_, i) => record({
      id: `id-${i}`,
      fingerprint: (i + 1).toString(16).padStart(64, '0'),
      problemCode: 'E-' + (i + 1).toString(16).padStart(12, '0').toUpperCase(),
      message: `独立问题 ${i}`,
      createdAt: base + i,
      firstSeen: base + i,
      lastSeen: base + i,
      occurrences: 1,
    }));
    rows[550] = { ...rows[550]!, read: true };
    const srv = makePagedServer(rows);
    render(<ErrorProvider store={srv.store}><Harness /></ErrorProvider>);
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('500'));
    expect(screen.getByTestId('unread').textContent).toBe('599');
    expect(screen.getByTestId('total').textContent).toBe('600');

    const cooled = srv.update(550, { occurrences: 2, read: false, lastSeen: base + 9000 });
    await srv.emit(cooled);
    expect(screen.getByTestId('rows').textContent).toBe('501');
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('total').textContent).toBe('600');
    expect(screen.getByTestId('hasMore').textContent).toBe('1');

    await act(async () => { fireEvent.click(screen.getByText('加载更多')); await Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('600'));
    expect(srv.loadPage).toHaveBeenLastCalledWith({ limit: 500, offset: 500 });
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('total').textContent).toBe('600');
    expect(screen.getByTestId('hasMore').textContent).toBe('0');
    const ids = screen.getByTestId('ids').textContent!.split(',').map((part) => part.split(':')[0]);
    expect(ids).toHaveLength(600);
    expect(new Set(ids).size).toBe(600);
  });

  it('clearOne on a loaded row adjusts offset so loadMore keeps all remaining 599 including id-500', async () => {
    const base = Date.now() - 5000;
    const rows = Array.from({ length: 600 }, (_, i) => record({
      id: `id-${i}`,
      fingerprint: (i + 1).toString(16).padStart(64, '0'),
      problemCode: 'E-' + (i + 1).toString(16).padStart(12, '0').toUpperCase(),
      message: `独立问题 ${i}`,
      createdAt: base + i,
      firstSeen: base + i,
      lastSeen: base + i,
      occurrences: 1,
    }));
    const srv = makePagedServer(rows);
    render(<ErrorProvider store={srv.store}><Harness /></ErrorProvider>);
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('500'));
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('total').textContent).toBe('600');

    fireEvent.click(screen.getByText('删id-10'));
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('499'));
    await waitFor(() => expect(screen.getByTestId('total').textContent).toBe('599'));
    expect(screen.getByTestId('unread').textContent).toBe('599');
    expect(screen.getByTestId('hasMore').textContent).toBe('1');

    await act(async () => { fireEvent.click(screen.getByText('加载更多')); await Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('599'));
    expect(srv.loadPage).toHaveBeenLastCalledWith({ limit: 500, offset: 499 });
    expect(screen.getByTestId('total').textContent).toBe('599');
    expect(screen.getByTestId('unread').textContent).toBe('599');
    expect(screen.getByTestId('hasMore').textContent).toBe('0');
    const ids = screen.getByTestId('ids').textContent!.split(',').map((part) => part.split(':')[0]);
    expect(ids).toHaveLength(599);
    expect(new Set(ids).size).toBe(599);
    expect(ids).toContain('id-500');
    expect(ids).not.toContain('id-10');
  });

  it('clearOne on an off-page merged group then loadMore still loses no server groups', async () => {
    const base = Date.now() - 5000;
    const rows = Array.from({ length: 600 }, (_, i) => record({
      id: `id-${i}`,
      fingerprint: (i + 1).toString(16).padStart(64, '0'),
      problemCode: 'E-' + (i + 1).toString(16).padStart(12, '0').toUpperCase(),
      message: `独立问题 ${i}`,
      createdAt: base + i,
      firstSeen: base + i,
      lastSeen: base + i,
      occurrences: 1,
    }));
    const srv = makePagedServer(rows);
    render(<ErrorProvider store={srv.store}><Harness /></ErrorProvider>);
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('500'));
    const merged = srv.update(550, { occurrences: 2, read: false, lastSeen: base + 9000 });
    await srv.emit(merged);
    expect(screen.getByTestId('rows').textContent).toBe('501');
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('total').textContent).toBe('600');

    fireEvent.click(screen.getByText('删id-550'));
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('500'));
    await waitFor(() => expect(screen.getByTestId('total').textContent).toBe('599'));
    expect(screen.getByTestId('unread').textContent).toBe('599');
    expect(screen.getByTestId('hasMore').textContent).toBe('1');

    await act(async () => { fireEvent.click(screen.getByText('加载更多')); await Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('599'));
    expect(screen.getByTestId('total').textContent).toBe('599');
    expect(screen.getByTestId('unread').textContent).toBe('599');
    expect(screen.getByTestId('hasMore').textContent).toBe('0');
    const ids = screen.getByTestId('ids').textContent!.split(',').map((part) => part.split(':')[0]);
    expect(ids).toHaveLength(599);
    expect(new Set(ids).size).toBe(599);
    expect(ids).toContain('id-500');
    expect(ids).not.toContain('id-550');
  });

  it('markAllRead invalidates an in-flight reconcile so stale unread snapshot cannot overwrite unread=0', async () => {
    const base = Date.now() - 5000;
    let current = Array.from({ length: 600 }, (_, i) => record({
      id: `id-${i}`,
      fingerprint: (i + 1).toString(16).padStart(64, '0'),
      problemCode: 'E-' + (i + 1).toString(16).padStart(12, '0').toUpperCase(),
      message: `独立问题 ${i}`,
      createdAt: base + i,
      firstSeen: base + i,
      lastSeen: base + i,
      occurrences: 1,
    }));
    const pendingReconciles: Array<{ snapshot: ErrorRecord[]; resolve: () => void }> = [];
    let listener: ((rec: ErrorRecord) => void) | undefined;
    const store: ErrorStoreAdapter = {
      loadPage: vi.fn(async ({ limit = 500, offset = 0 } = {}): Promise<ErrorPage> => {
        if (limit === 1 && offset === 0) {
          // 模拟 IPC 在途：调用当下先取主进程旧快照，响应由测试手动释放。
          const snapshot = current.slice();
          await new Promise<void>((resolve) => { pendingReconciles.push({ snapshot, resolve }); });
          const items = snapshot.slice(0, 1);
          const nextOffset = 1;
          return {
            items,
            totalGroups: snapshot.length,
            unreadGroups: snapshot.filter((r) => !r.read).length,
            hasMore: nextOffset < snapshot.length,
            nextOffset,
          };
        }
        const items = current.slice(offset, offset + limit);
        const nextOffset = offset + items.length;
        return {
          items,
          totalGroups: current.length,
          unreadGroups: current.filter((r) => !r.read).length,
          hasMore: nextOffset < current.length,
          nextOffset,
        };
      }),
      append: vi.fn(async (rec) => ({ ...rec, read: false, id: rec.id || 'appended' })),
      clearOne: vi.fn(async (id) => { current = current.filter((r) => r.id !== id); }),
      clearAll: vi.fn(async () => { current = []; }),
      markAllRead: vi.fn(async () => { current = current.map((r) => ({ ...r, read: true })); }),
      subscribe: (handler) => {
        listener = handler;
        return () => { listener = undefined; };
      },
    };
    render(<ErrorProvider store={store}><Harness /></ErrorProvider>);
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('500'));
    expect(screen.getByTestId('unread').textContent).toBe('600');

    // 页外组通知触发一次 reconcile，此刻主进程快照仍是 unread=600（响应被挂起）。
    const updated = { ...current[550]!, occurrences: 2, read: false, lastSeen: base + 9000 };
    current[550] = updated;
    await act(async () => { listener?.(updated); await Promise.resolve(); });
    expect(pendingReconciles).toHaveLength(1);
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('total').textContent).toBe('600');

    // 用户点全部已读：立即归零，并让在途旧 reconcile 失效。
    fireEvent.click(screen.getByText('已读'));
    expect(screen.getByTestId('unread').textContent).toBe('0');
    expect(screen.getByTestId('total').textContent).toBe('600');
    const stale = pendingReconciles[0]!;
    await act(async () => {
      stale.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(pendingReconciles.length).toBeGreaterThanOrEqual(2));
    // 旧快照到达不得覆盖 unread=0。
    expect(screen.getByTestId('unread').textContent).toBe('0');
    expect(screen.getByTestId('total').textContent).toBe('600');

    // 释放 markAllRead 成功后触发的权威 reconcile（快照已全已读），计数保持 0。
    const fresh = pendingReconciles[pendingReconciles.length - 1]!;
    expect(fresh.snapshot.filter((r) => !r.read)).toHaveLength(0);
    await act(async () => {
      fresh.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('unread').textContent).toBe('0');
    expect(screen.getByTestId('total').textContent).toBe('600');

    // 后续 loadMore 也不能把旧 hidden unread 加回来；600 组全部可见/已读。
    await act(async () => { fireEvent.click(screen.getByText('加载更多')); await Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('600'));
    expect(screen.getByTestId('unread').textContent).toBe('0');
    expect(screen.getByTestId('total').textContent).toBe('600');
    expect(screen.getByTestId('hasMore').textContent).toBe('0');
  });

  it('markAllRead failure rolls unread back to the authoritative server count via reconcile', async () => {
    const base = Date.now() - 5000;
    let current = Array.from({ length: 600 }, (_, i) => record({
      id: `id-${i}`,
      fingerprint: (i + 1).toString(16).padStart(64, '0'),
      problemCode: 'E-' + (i + 1).toString(16).padStart(12, '0').toUpperCase(),
      message: `独立问题 ${i}`,
      createdAt: base + i,
      firstSeen: base + i,
      lastSeen: base + i,
      occurrences: 1,
    }));
    const store: ErrorStoreAdapter = {
      loadPage: vi.fn(async ({ limit = 500, offset = 0 } = {}): Promise<ErrorPage> => {
        const items = current.slice(offset, offset + limit);
        const nextOffset = offset + items.length;
        return {
          items,
          totalGroups: current.length,
          unreadGroups: current.filter((r) => !r.read).length,
          hasMore: nextOffset < current.length,
          nextOffset,
        };
      }),
      append: vi.fn(async (rec) => ({ ...rec, read: false, id: rec.id || 'appended' })),
      clearOne: vi.fn(async (id) => { current = current.filter((r) => r.id !== id); }),
      clearAll: vi.fn(async () => { current = []; }),
      markAllRead: vi.fn(async () => { throw new Error('mark all read failed'); }),
    };
    render(<ErrorProvider store={store}><Harness /></ErrorProvider>);
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('500'));
    expect(screen.getByTestId('unread').textContent).toBe('600');
    fireEvent.click(screen.getByText('已读'));
    expect(screen.getByTestId('unread').textContent).toBe('0');
    await waitFor(() => expect(screen.getByTestId('unread').textContent).toBe('600'));
    expect(screen.getByTestId('total').textContent).toBe('600');
  });

  it('markAllRead does not double totalGroups; 600 groups paged keeps total 600 and off-page notifier does not double count', async () => {
    const base = Date.now() - 5000;
    let current: ErrorRecord[] = Array.from({ length: 600 }, (_, i) => record({
      id: `id-${i}`,
      fingerprint: (i + 1).toString(16).padStart(64, '0'),
      problemCode: 'E-' + (i + 1).toString(16).padStart(12, '0').toUpperCase(),
      message: `独立问题 ${i}`,
      createdAt: base + i,
      firstSeen: base + i,
      lastSeen: base + i,
      occurrences: 1,
    }));
    let listener: ((rec: ErrorRecord) => void) | undefined;
    const store: ErrorStoreAdapter = {
      loadPage: vi.fn(async ({ limit = 500, offset = 0 } = {}): Promise<ErrorPage> => {
        const items = current.slice(offset, offset + limit);
        return {
          items,
          totalGroups: current.length,
          unreadGroups: current.filter((r) => !r.read).length,
          hasMore: offset + items.length < current.length,
        };
      }),
      append: vi.fn(async (rec) => record({ ...rec, id: rec.id || 'appended' })),
      clearOne: vi.fn(async () => {}),
      clearAll: vi.fn(async () => { current = []; }),
      markAllRead: vi.fn(async () => { current = current.map((r) => ({ ...r, read: true })); }),
      subscribe: (handler) => {
        listener = handler;
        return () => { listener = undefined; };
      },
    };
    render(<ErrorProvider store={store}><Harness /></ErrorProvider>);
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('500'));
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('total').textContent).toBe('600');
    expect(screen.getByTestId('hasMore').textContent).toBe('1');

    // 页外未读旧组（index 550 不在首批 500 内）重现更新：插入已加载后 rows=501，
    // hidden* 同步扣减，total/unread 仍为 600/600，hasMore 仍为 true。
    const hiddenUpdated = { ...current[550]!, read: false, occurrences: 2, lastSeen: base + 9000 };
    current = current.map((item, i) => (i === 550 ? hiddenUpdated : item));
    await act(async () => {
      listener?.(hiddenUpdated);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('rows').textContent).toBe('501');
    expect(screen.getByTestId('total').textContent).toBe('600');
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('hasMore').textContent).toBe('1');

    // loadMore 必须用服务端已消费前缀 offset=500（不是本地 501 条），否则会跳过 id-500 并提前 hasMore=false。
    await act(async () => { fireEvent.click(screen.getByText('加载更多')); await Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('600'));
    expect(store.loadPage).toHaveBeenLastCalledWith({ limit: 500, offset: 500 });
    expect(screen.getByTestId('total').textContent).toBe('600');
    expect(screen.getByTestId('unread').textContent).toBe('600');
    expect(screen.getByTestId('hasMore').textContent).toBe('0');
    const allIds = screen.getByTestId('ids').textContent!.split(',').map((part) => part.split(':')[0]);
    expect(allIds).toHaveLength(600);
    expect(new Set(allIds).size).toBe(600);
    for (let i = 0; i < 600; i += 1) expect(allIds).toContain(`id-${i}`);
    expect(allIds).toContain('id-500');

    // markAllRead 仍不翻倍；已加载组更新不再改总数。
    fireEvent.click(screen.getByText('已读'));
    expect(screen.getByTestId('unread').textContent).toBe('0');
    expect(screen.getByTestId('total').textContent).toBe('600');
    await waitFor(() => expect(store.markAllRead).toHaveBeenCalled());
    const readUpdated = { ...current[550]!, read: true, occurrences: 3, lastSeen: base + 9500 };
    current = current.map((item, i) => (i === 550 ? readUpdated : item));
    await act(async () => { listener?.(readUpdated); await Promise.resolve(); });
    expect(screen.getByTestId('rows').textContent).toBe('600');
    expect(screen.getByTestId('unread').textContent).toBe('0');
    expect(screen.getByTestId('total').textContent).toBe('600');
  });
});
