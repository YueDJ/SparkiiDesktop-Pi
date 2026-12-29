import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { Markdown } from '../src/workbench/Markdown.js';

afterEach(cleanup);

describe('Markdown', () => {
  it('renders paragraphs and inline code', () => {
    render(<Markdown text={'hello **world**\n\n`code`'} />);
    expect(screen.getByText(/hello/)).toBeTruthy();
    expect(screen.getByText('world').tagName).toBe('STRONG');
    expect(screen.getByText('code').tagName).toBe('CODE');
  });

  it('renders code blocks with a copy button', async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    render(<Markdown text={'```ts\nconst a = 1;\n```'} />);
    const block = screen.getByTestId('code-block');
    expect(block.textContent).toContain('const a = 1;');
    fireEvent.click(screen.getByTestId('copy-btn'));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('const a = 1;');
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('copy-btn').textContent).toBe('已复制');
  });

  it('shows a visible failure and restores the copy button when the clipboard rejects', async () => {
    vi.useFakeTimers();
    try {
      Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('clipboard denied')) } });
      render(<Markdown text={'```ts\nconst a = 1;\n```'} />);
      const button = screen.getByTestId('copy-btn');
      fireEvent.click(button);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(button.textContent).toBe('复制失败');
      expect(button.textContent).not.toBe('已复制');
      act(() => { vi.advanceTimersByTime(2500); });
      expect(button.textContent).toBe('复制');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports failure instead of 已复制 when the clipboard API is unavailable', async () => {
    Object.assign(navigator, { clipboard: {} });
    render(<Markdown text={'```ts\nconst a = 1;\n```'} />);
    const button = screen.getByTestId('copy-btn');
    fireEvent.click(button);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(button.textContent).toBe('复制失败');
    expect(button.textContent).not.toBe('已复制');
  });
});
