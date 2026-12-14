import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ToolCard as UiToolCard } from '@sparkii/ui';
import { ToolCard } from '../src/workbench/ToolCard.js';

afterEach(cleanup);

describe('ToolCard', () => {
  it('shows running state before result', () => {
    render(<ToolCard toolName="bash" input={{ command: 'ls' }} />);
    expect(screen.getByText(/运行中/)).toBeTruthy();
    expect(screen.getByText(/ls/)).toBeTruthy();
  });

  it('shows awaiting approval state', () => {
    render(<ToolCard toolName="write" input={{ path: 'C:/ws/a.txt' }} awaitingApproval />);
    expect(screen.getByText(/等待审批/)).toBeTruthy();
  });

  it('expands details and renders diff from result', () => {
    render(<ToolCard toolName="edit" input={{ path: 'a.txt' }} result={{ details: { diff: '--- a/a.txt\n+++ b/a.txt\n+hi' } }} />);
    expect(screen.getByText(/完成/)).toBeTruthy();
    fireEvent.click(screen.getByText('详情 ▸'));
    expect(screen.getByTestId('diff-view')).toBeTruthy();
  });

  it('badges a bash call as host execution', () => {
    render(<ToolCard toolName="bash" input={{ command: 'pnpm test' }} result={{ exitCode: 0, output: 'ok' }} />);
    expect(screen.getByTestId('tool-card-host-badge').textContent).toBe('Host');
  });

  it('badges any result that ran on the host boundary', () => {
    render(<ToolCard toolName="run" input={{ command: 'x' }} result={{ executionBoundary: 'host', exitCode: 0 }} />);
    expect(screen.getByTestId('tool-card-host-badge').textContent).toBe('Host');
  });

  it('does not claim a sandbox', () => {
    render(<ToolCard toolName="bash" input={{ command: 'pnpm test' }} result={{ exitCode: 0 }} />);
    expect(document.body.textContent).not.toMatch(/沙箱|sandbox/);
  });

  it.each([
    ['false', false],
    ['0', 0],
    ["''", ''],
    ['null', null],
  ])('treats a falsy result (%s) as completed', (_label, value) => {
    render(<ToolCard toolName="bash" input={{ command: 'true' }} result={value} />);
    expect(screen.getByTestId('tool-card').className).toContain('ui-tool-card--ok');
    expect(screen.getByText('完成')).toBeTruthy();
    expect(screen.queryByText('运行中')).toBeNull();
  });

  it('shows awaiting approval even when a result is already present', () => {
    render(<ToolCard toolName="write" input={{ path: 'a.txt' }} result={{ ok: true }} awaitingApproval />);
    expect(screen.getByText('等待审批')).toBeTruthy();
    expect(screen.queryByText('完成')).toBeNull();
  });

  it('does not let completion override the error state', () => {
    render(<UiToolCard toolName="bash" input={{ command: 'false' }} result={{ exitCode: 1 }} isError />);
    expect(screen.getByText('失败')).toBeTruthy();
    expect(screen.queryByText('完成')).toBeNull();
    expect(screen.getByTestId('tool-card').className).toContain('ui-tool-card--fail');
  });

  it('shows 失败 for a tool result with ok:false even without the isError flag', () => {
    render(<ToolCard toolName="knowledge_fetch_document" input={{ documentId: 'd1' }} result={{ ok: false, error: { code: 'CONNECTOR_IO', message: 'timeout' } }} />);
    expect(screen.getByText('失败')).toBeTruthy();
    expect(screen.queryByText('完成')).toBeNull();
    expect(screen.getByTestId('tool-card').className).toContain('ui-tool-card--fail');
  });

  it('shows 失败 for a Pi-wrapped JSON tool result with ok:false', () => {
    const wrapped = {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'CONNECTOR_IO', message: '原文下载超时' } }) }],
      details: {},
    };
    render(<UiToolCard toolName="knowledge_fetch_document" input={{ documentId: 'd1' }} result={wrapped} />);
    expect(screen.getByText('失败')).toBeTruthy();
    expect(screen.queryByText('完成')).toBeNull();
  });
});
