import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { SessionList, SESSION_PREVIEW_LIMIT, type SessionGroup } from '@sparkii/ui';

afterEach(cleanup);

function group(agentId: string, agentName: string, names: string[]): SessionGroup {
  return {
    agentId,
    agentName,
    sessions: names.map((name, i) => ({ id: `${agentId}-${i + 1}`, name })),
  };
}

describe('SessionList preview', () => {
  it('shows only the preview limit per agent and reveals the rest via 更多', () => {
    const generalNames = Array.from({ length: SESSION_PREVIEW_LIMIT + 3 }, (_, i) => `通用会话 ${i + 1}`);
    const contractNames = ['合同会话 1', '合同会话 2'];
    render(
      <SessionList
        groups={[
          group('general', '通用智能体', generalNames),
          group('contract-review', '合同审核智能体', contractNames),
        ]}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.getByText('通用会话 1')).toBeTruthy();
    expect(screen.getByText(`通用会话 ${SESSION_PREVIEW_LIMIT}`)).toBeTruthy();
    expect(screen.queryByText(`通用会话 ${SESSION_PREVIEW_LIMIT + 1}`)).toBeNull();
    expect(screen.getByText('合同会话 1')).toBeTruthy();
    expect(screen.getByText('合同会话 2')).toBeTruthy();

    const more = screen.getByTestId('session-more-general');
    expect(more.textContent).toContain('更多');
    expect(screen.queryByTestId('session-more-contract-review')).toBeNull();

    fireEvent.click(more);
    expect(screen.getByText(`通用会话 ${SESSION_PREVIEW_LIMIT + 1}`)).toBeTruthy();
    expect(screen.getByText(`通用会话 ${SESSION_PREVIEW_LIMIT + 3}`)).toBeTruthy();
    expect(screen.getByTestId('session-more-general').textContent).toBe('收起');

    fireEvent.click(screen.getByTestId('session-more-general'));
    expect(screen.queryByText(`通用会话 ${SESSION_PREVIEW_LIMIT + 1}`)).toBeNull();
    expect(screen.getByTestId('session-more-general').textContent).toContain('更多');
  });

  it('does not truncate matching sessions while searching', () => {
    const names = Array.from({ length: SESSION_PREVIEW_LIMIT + 2 }, (_, i) => `会话 ${i + 1}`);
    render(
      <SessionList
        groups={[group('general', '通用智能体', names)]}
        filter={`会话 ${SESSION_PREVIEW_LIMIT + 2}`}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByText(`会话 ${SESSION_PREVIEW_LIMIT + 2}`)).toBeTruthy();
    expect(screen.queryByTestId('session-more-general')).toBeNull();
  });
});

describe('SessionList search empty state', () => {
  it('does not show 无匹配会话 when only an archived session matches, and keeps it expandable', () => {
    const groups: SessionGroup[] = [{
      agentId: 'general',
      agentName: '通用智能体',
      sessions: [{ id: 'archived-1', name: '验收重命名', archived: true }],
    }];
    render(<SessionList groups={groups} filter="验收重命名" onOpen={vi.fn()} />);
    expect(screen.getByText(/已归档 \(1\)/)).toBeTruthy();
    expect(screen.queryByText('无匹配会话')).toBeNull();
    fireEvent.click(screen.getByText(/已归档 \(1\)/));
    expect(screen.getByTestId('session-archived-1')).toBeTruthy();
  });
});

describe('SessionList delete confirmation', () => {
  it('shows the agent and session names and only deletes after confirmation', () => {
    const onDelete = vi.fn();
    render(
      <SessionList
        groups={[group('general', '通用智能体', ['会话 08-25'])]}
        onOpen={vi.fn()}
        onDelete={onDelete}
      />,
    );

    fireEvent.contextMenu(screen.getByTestId('session-general-1'));
    fireEvent.click(screen.getByRole('menuitem', { name: /删除/ }));
    const dialog = screen.getByRole('dialog', { name: '删除会话' });
    expect(dialog.textContent).toContain('通用智能体');
    expect(dialog.textContent).toContain('会话 08-25');
    expect(onDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '删除会话' })).toBeNull();

    fireEvent.contextMenu(screen.getByTestId('session-general-1'));
    fireEvent.click(screen.getByRole('menuitem', { name: /删除/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    expect(onDelete).toHaveBeenCalledWith('general', 'general-1');
    expect(screen.queryByRole('dialog', { name: '删除会话' })).toBeNull();
  });
});
