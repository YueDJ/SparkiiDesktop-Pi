import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { AuditView } from '../src/audit/AuditView.js';
import {
  AUDIT_PAGE_SIZE,
  buildAuditPage,
  filterAuditRows,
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

/** 无分页导出请求故意返回未过滤且带派生 agent 字段的完整 raw 行，强制 AuditView 自己过滤/剥离。 */
function pagedApi(rows: AuditQueryRow[]) {
  const queryAudit = vi.fn(async (filter: AuditQueryFilter) => {
    const attributed = rows.map(withAgent);
    if (filter.limit === undefined && filter.cursor === undefined) return attributed;
    return buildAuditPage(attributed, filter);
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

describe('AuditView — 真机回归（溢出 / 智能体维度 / 分页兜底）', () => {
  it('never renders a full array as one page', async () => {
    // 真机复现：主进程返回了整表数组而不是一页。渲染层必须只挂首页并说明。
    const rows = longRows(5000);
    const api = { queryAudit: vi.fn(async () => rows) } as any;
    render(<AuditView api={api} />);
    await screen.findByText(/完整记录集（5000 条）/);
    expect(document.querySelectorAll('.ui-audit-item').length).toBe(AUDIT_PAGE_SIZE);
    expect(screen.queryByText('加载更多')).toBeNull();
  });

  it('keeps the agent filter usable and explains when attribution is unavailable', async () => {
    // 真机复现：会话库读不到 / 审计行的 sessionId 对不上会话 → 只能按「全部」或「未归属会话」筛。
    const rows = longRows(4);
    const api = {
      queryAudit: vi.fn(async (filter: AuditQueryFilter) => buildAuditPage(rows, filter, { attributionAvailable: false })),
    } as any;
    render(<AuditView api={api} />);
    await screen.findAllByText('tool.read');
    const agentFilter = screen.getByLabelText('智能体') as HTMLButtonElement;
    expect(agentFilter.disabled).toBe(false);
    expect(agentFilter.textContent).toContain('全部智能体（暂不可用）');
    fireEvent.click(agentFilter);
    expect(screen.getByRole('menuitem', { name: /未归属会话/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /标书写作/ })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.getByText(/会话归属暂不可用/)).toBeTruthy();
  });

  it('folds the long JSON detail instead of blowing out the row width', async () => {
    const longJson = `{"sessionId":"s-a","path":"C:/${'a'.repeat(3000)}"}`;
    const api = pagedApi([{ id: 'e1', ts: 10, actor: 'local-user', action: 'workspace-file.read', sessionId: 's-a', payloadSummary: longJson }]);
    render(<AuditView api={api} />);
    await screen.findByText('workspace-file.read');
    const detail = document.querySelector('.ui-audit-detail') as HTMLElement;
    expect(detail).toBeTruthy();
    expect(detail.textContent).toBe(longJson);
    // 默认折起，点开展示全部。
    expect(detail.className).not.toContain('is-expanded');
    fireEvent.click(screen.getByText('展开详情'));
    expect(document.querySelector('.ui-audit-detail')!.className).toContain('is-expanded');
    fireEvent.click(screen.getByText('收起详情'));
    expect(document.querySelector('.ui-audit-detail')!.className).not.toContain('is-expanded');
  });

  it('caps the event type menu at the most frequent options', async () => {
    const rows: AuditQueryRow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `e-${i}`,
      ts: 1000 - i,
      actor: 'local-user',
      action: `${String.fromCharCode(97 + (i % 20))}.event`,
      sessionId: 's-a',
    }));
    const api = pagedApi(rows);
    render(<AuditView api={api} />);
    await screen.findByText('已显示 40 / 40 条');
    expect(screen.getByText(/事件类型下拉只列出现次数最多的 12 个（共 20 个）/)).toBeTruthy();
  });
});

describe('AuditView export filtering', () => {
  it('exports only rows matching the selected agent and result filters', async () => {
    const api = pagedApi(MIXED);
    const onExport = vi.fn();
    render(<AuditView api={api} onExport={onExport} />);
    await screen.findByText('tool.read.doc-a');
    fireEvent.click(screen.getByLabelText('智能体'));
    fireEvent.click(screen.getByRole('menuitem', { name: /合同审核/ }));
    fireEvent.click(screen.getByLabelText('结果'));
    fireEvent.click(screen.getByRole('menuitem', { name: '未执行' }));
    await screen.findByText('report.export.two');
    fireEvent.click(screen.getByText('导出'));
    await waitFor(() => expect(onExport).toHaveBeenCalled());
    const lines = (onExport.mock.calls[0][0] as string).split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ action: 'report.export.two', decision: 'denied' });
    expect(onExport.mock.calls[0][0]).not.toContain('tool.read.doc-a');
    expect(onExport.mock.calls[0][0]).not.toContain('report.export.one');
    expect(onExport.mock.calls[0][0]).not.toContain('agentId');
    expect(onExport.mock.calls[0][0]).not.toContain('agentName');
  });

  it('filters and strips derived agent fields when export receives an AuditPage-shaped response', async () => {
    const api = {
      queryAudit: vi.fn(async (filter: AuditQueryFilter) => {
        if (filter.limit === undefined && filter.cursor === undefined) {
          return {
            rows: MIXED.map(withAgent),
            nextCursor: null,
            hasMore: false,
            total: MIXED.length,
            facets: { agents: [], eventTypes: [], results: [] },
            attributionAvailable: true,
          };
        }
        return buildAuditPage(MIXED.map(withAgent), filter);
      }),
    } as any;
    const onExport = vi.fn();
    render(<AuditView api={api} onExport={onExport} />);
    await screen.findByText('tool.read.doc-a');
    fireEvent.click(screen.getByLabelText('智能体'));
    fireEvent.click(screen.getByRole('menuitem', { name: /合同审核/ }));
    fireEvent.click(screen.getByLabelText('结果'));
    fireEvent.click(screen.getByRole('menuitem', { name: '未执行' }));
    await screen.findByText('report.export.two');
    fireEvent.click(screen.getByText('导出'));
    await waitFor(() => expect(onExport).toHaveBeenCalled());
    const jsonl = onExport.mock.calls[0][0] as string;
    const lines = jsonl.split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ action: 'report.export.two', decision: 'denied' });
    expect(jsonl).not.toContain('agentId');
    expect(jsonl).not.toContain('agentName');
  });
});
