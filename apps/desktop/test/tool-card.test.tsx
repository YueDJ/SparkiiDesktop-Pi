import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ToolCard as UiToolCard } from '@sparkii/ui';
import { ToolCard } from '../src/workbench/ToolCard.js';
import { ToolRow } from '../src/surface/chat-timeline-rows.js';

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

  it('renders reference summary for redacted write/edit and TTL/truncated summaries without blank', () => {
    render(<ToolCard toolName="write" input={{ path: 'C:/ws/a.txt', sha256: 'a'.repeat(64), bytes: 42, lineCount: 3, redacted: true, note: '正文已引用化，需要时请重新 read 该文件' }} result={{ ok: true, path: 'C:/ws/a.txt', bytes: 42 }} />);
    expect(screen.getByText(/已引用化/)).toBeTruthy();
    expect(screen.getByText(/C:\/ws\/a\.txt/)).toBeTruthy();
    let cards = screen.getAllByTestId('tool-card');
    expect(cards.at(-1)!.textContent).toContain('aaaaaaaaaaaa');

    render(<ToolCard toolName="bash" input={{ command: '<命令正文已过 TTL，已省略>', commandSha256: 'b'.repeat(64), commandLength: 18, redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行' }} result={{ content: [{ type: 'text', text: '{"redacted":"ttl-expired","sha256":"' + 'c'.repeat(64) + '","bytes":9,"note":"输出已过 TTL，需要时重新执行"}' }] }} />);
    cards = screen.getAllByTestId('tool-card');
    expect(cards).toHaveLength(2);
    expect(cards.at(-1)!.textContent).toContain('TTL');
    expect(cards.at(-1)!.textContent).toContain('bbbbbbbbbbbb');

    render(<ToolCard toolName="read" input={{ path: 'big.txt' }} result={{ content: [{ type: 'text', text: 'HEAD\n[truncated: totalBytes=999, sha256=' + 'd'.repeat(64) + ']' }] }} />);
    cards = screen.getAllByTestId('tool-card');
    expect(cards).toHaveLength(3);
    expect(cards.at(-1)!.textContent).toContain('截断');
    expect(cards.at(-1)!.textContent).toContain('999');
    expect(cards.at(-1)!.textContent).toContain('dddddddddddd');
  });

  it('does not duplicate an arbitrary display label as an automatic summary', () => {
    render(<UiToolCard toolName="查看当前界面" input={{}} />);
    expect(screen.getAllByText('查看当前界面')).toHaveLength(1);
    expect(screen.queryByText(/已引用化|TTL|已截断/)).toBeNull();
  });

  it('keeps reference summaries for localized bid-writing labels by using the raw tool name', () => {
    render(<ToolRow
      entry={{ kind: 'tool', id: 't-write', toolName: 'write', input: { path: 'C:/ws/a.txt', sha256: 'a'.repeat(64), bytes: 42, lineCount: 3, redacted: true } }}
      label="写入文件"
      detailLevel="debug"
    />);
    render(<ToolRow
      entry={{ kind: 'tool', id: 't-edit', toolName: 'edit', input: { path: 'C:/ws/b.txt', sha256After: 'b'.repeat(64), bytesAfter: 7, redacted: true, edits: [{ range: { startLine: 2, endLine: 4 } }] } }}
      label="修改文件"
      detailLevel="debug"
    />);
    const cards = screen.getAllByTestId('tool-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]!.textContent).toContain('已引用化');
    expect(cards[0]!.textContent).toContain('aaaaaaaaaaaa');
    expect(cards[0]!.textContent).toContain('42 B');
    expect(cards[0]!.textContent).toContain('3 行');
    expect(cards[1]!.textContent).toContain('已引用化');
    expect(cards[1]!.textContent).toContain('bbbbbbbbbbbb');
    expect(cards[1]!.textContent).toContain('行 2-4');
  });

  it('shows truncation summary for a multi-part read result when the marker is on the last part', () => {
    render(<UiToolCard toolName="read" input={{ path: 'big.txt' }} result={{
      content: [
        { type: 'text', text: 'A'.repeat(256 * 1024 - 1000) },
        { type: 'text', text: 'TAIL\n[truncated: totalBytes=999, sha256=' + 'd'.repeat(64) + ']' },
      ],
    }} />);
    const text = screen.getAllByTestId('tool-card').at(-1)!.textContent ?? '';
    expect(text).toContain('截断');
    expect(text).toContain('999');
    expect(text).toContain('dddddddddddd');
  });
});
