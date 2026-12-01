import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { AuditView } from '../src/audit/AuditView.js';
import {
  AUDIT_PAGE_SIZE,
  buildAuditPage,
  type AuditQueryFilter,
  type AuditQueryRow,
} from '../src/audit/audit-query.js';

afterEach(cleanup);

function makeApi(rows: unknown[]) {
  return { queryAudit: vi.fn().mockResolvedValue(rows) } as any;
}

const ROWS = [
  { ts: 2000, action: 'proposal.approved', actor: 'admin', decision: 'approved', sessionId: 's1' },
  { ts: 1000, action: 'report.export', actor: 'admin', decision: 'denied', sessionId: 's2' },
];

const AGENT_BY_SESSION: Record<string, { id: string; name: string }> = {
  's-a': { id: 'bid-writing', name: '标书写作' },
  's-b': { id: 'contract-review', name: '合同审核' },
};

function withAgent(row: AuditQueryRow): AuditQueryRow {
  const owner = row.sessionId ? AGENT_BY_SESSION[row.sessionId] : undefined;
  return owner ? { ...row, agentId: owner.id, agentName: owner.name } : row;
}

/** 与主进程同一条路径：只有分页请求才补 agentId/agentName，导出请求保持原样。 */
function pagedApi(rows: AuditQueryRow[]) {
  const queryAudit = vi.fn(async (filter: AuditQueryFilter) => {
    if (filter.limit === undefined && filter.cursor === undefined) return rows;
    return buildAuditPage(rows.map(withAgent), filter);
  });
  return { queryAudit } as any;
}

function longRows(count: number): AuditQueryRow[] {
  const actions = ['tool.read', 'proposal.approved', 'report.export'];
  return Array.from({ length: count }, (_, i) => ({
    id: `evt-${String(i).padStart(4, '0')}`,
    ts: 1_700_000_000_000 - i * 1000,
    actor: 'local-user',
    action: actions[i % actions.length],
    sessionId: i % 2 === 0 ? 's-a' : 's-b',
    // 每三条一条 denied：结果维度有真实分布。
    decision: i % 3 === 0 ? 'denied' : i % 3 === 1 ? 'approved' : undefined,
  }));
}

const MIXED: AuditQueryRow[] = [
  { id: 'e1', ts: 5000, actor: 'local-user', action: 'tool.read.doc-a', sessionId: 's-a' },
  { id: 'e2', ts: 4000, actor: 'local-user', action: 'report.export.one', sessionId: 's-a', decision: 'denied' },
  { id: 'e3', ts: 3000, actor: 'local-user', action: 'tool.read.doc-b', sessionId: 's-b', decision: 'approved' },
  { id: 'e4', ts: 2000, actor: 'local-user', action: 'report.export.two', sessionId: 's-b', decision: 'denied' },
];

describe('AuditView', () => {
  it('renders the timeline with executed and denied markers', async () => {
    render(<AuditView api={makeApi(ROWS)} />);
    expect(await screen.findByText('proposal.approved')).toBeTruthy();
    expect(screen.getAllByText('已执行').length).toBeGreaterThan(0);
    expect(screen.getAllByText('未执行').length).toBeGreaterThan(0);
    expect(document.querySelector('.adot')).toBeNull();
    expect(screen.queryByText('●')).toBeNull();
  });

  it('switches to the table view', async () => {
    render(<AuditView api={makeApi(ROWS)} />);
    await screen.findByText('proposal.approved');
    fireEvent.click(screen.getByText('表格'));
    expect(screen.getByText('时间')).toBeTruthy();
  });

  it('has no native select and filters from the in-page menu', async () => {
    const { container } = render(<AuditView api={makeApi(ROWS)} />);
    await screen.findByText('proposal.approved');
    expect(container.querySelector('select')).toBeNull();
    fireEvent.click(screen.getByLabelText('结果'));
    fireEvent.click(screen.getByRole('menuitem', { name: '未执行' }));
    expect(screen.queryByText('proposal.approved')).toBeNull();
    expect(screen.getByText('report.export')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('结果'));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.body.querySelector('.ui-menu--fixed')).toBeNull();
  });

  it('exports the queried rows as JSONL', async () => {
    const onExport = vi.fn();
    render(<AuditView api={makeApi(ROWS)} onExport={onExport} />);
    await screen.findByText('proposal.approved');
    fireEvent.click(screen.getByText('导出'));
    await waitFor(() => expect(onExport).toHaveBeenCalled());
    expect(onExport.mock.calls[0][0]).toContain('proposal.approved');
    expect(onExport.mock.calls[0][0]).toContain('report.export');
  });

  it('loads only the first page of 1000 records and pages with 加载更多', async () => {
    const api = pagedApi(longRows(1000));
    render(<AuditView api={api} />);
    expect(await screen.findByText(`已显示 ${AUDIT_PAGE_SIZE} / 1000 条`)).toBeTruthy();
    expect(api.queryAudit).toHaveBeenCalledWith(expect.objectContaining({ limit: AUDIT_PAGE_SIZE }));
    expect(document.querySelectorAll('.ui-audit-item').length).toBe(AUDIT_PAGE_SIZE);

    fireEvent.click(screen.getByText('加载更多'));
    expect(await screen.findByText(`已显示 ${AUDIT_PAGE_SIZE * 2} / 1000 条`)).toBeTruthy();
    expect(document.querySelectorAll('.ui-audit-item').length).toBe(AUDIT_PAGE_SIZE * 2);
    expect(api.queryAudit.mock.calls[1][0]).toEqual(expect.objectContaining({
      limit: AUDIT_PAGE_SIZE,
      cursor: '1699999901000:evt-0099',
    }));
  });

  it('shows a retryable error instead of an empty state when the IPC rejects', async () => {
    const api = {
      queryAudit: vi.fn()
        .mockRejectedValueOnce(new Error('IPC 通道已断开'))
        .mockResolvedValue(ROWS),
    } as any;
    render(<AuditView api={api} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('审计记录读取失败');
    expect(alert.textContent).toContain('IPC 通道已断开');
    expect(screen.queryByText('暂无审计记录')).toBeNull();

    fireEvent.click(screen.getByText('重试'));
    expect(await screen.findByText('proposal.approved')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stacks agent, event type and result filters', async () => {
    const api = pagedApi(MIXED);
    render(<AuditView api={api} />);
    await screen.findByText('tool.read.doc-a');

    fireEvent.click(screen.getByLabelText('智能体'));
    fireEvent.click(screen.getByRole('menuitem', { name: /合同审核/ }));
    expect(await screen.findByText('tool.read.doc-b')).toBeTruthy();
    expect(screen.queryByText('tool.read.doc-a')).toBeNull();

    fireEvent.click(screen.getByLabelText('事件类型'));
    fireEvent.click(screen.getByRole('menuitem', { name: /^report/ }));
    expect(await screen.findByText('report.export.two')).toBeTruthy();
    expect(screen.queryByText('tool.read.doc-b')).toBeNull();

    fireEvent.click(screen.getByLabelText('结果'));
    fireEvent.click(screen.getByRole('menuitem', { name: '未执行' }));
    await waitFor(() => expect(screen.queryByText('report.export.one')).toBeNull());
    expect(screen.getByText('report.export.two')).toBeTruthy();
    expect(api.queryAudit.mock.calls.at(-1)![0]).toEqual({
      agent: 'contract-review', eventType: 'report', result: 'not-executed', limit: AUDIT_PAGE_SIZE,
    });

    fireEvent.click(screen.getByLabelText('结果'));
    fireEvent.click(screen.getByRole('menuitem', { name: '已执行' }));
    expect(await screen.findByText('没有匹配的审计记录')).toBeTruthy();
  });

  it('exports the whole record set, not just the loaded page', async () => {
    const api = pagedApi(longRows(250));
    const onExport = vi.fn();
    render(<AuditView api={api} onExport={onExport} />);
    await screen.findByText(`已显示 ${AUDIT_PAGE_SIZE} / 250 条`);

    fireEvent.click(screen.getByText('导出'));
    await waitFor(() => expect(onExport).toHaveBeenCalled());
    const jsonl = onExport.mock.calls[0][0] as string;
    expect(jsonl.split('\n').filter(Boolean).length).toBe(250);
    expect(jsonl).toContain('evt-0249');
    // 导出请求不带分页参数：主进程照旧返回完整数组。
    const lastFilter = api.queryAudit.mock.calls.at(-1)![0];
    expect(lastFilter.limit).toBeUndefined();
    expect(lastFilter.cursor).toBeUndefined();
    expect(jsonl).not.toContain('agentId');
  });
});
