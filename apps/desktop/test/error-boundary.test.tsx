/**
 * Boundary 自身的语义：重试必须真的 remount 子树，resetKey 变化（切会话）要清掉
 * 上一次的失败状态；降级提示只能引用 token，不能写死色值。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { RootErrorBoundary, SurfaceBoundary } from '../src/shell/error-boundary.js';

const boom = vi.hoisted(() => ({ armed: true, renders: 0 }));

function Boom({ label }: { label: string }) {
  boom.renders += 1;
  if (boom.armed) throw new Error(`${label} exploded`);
  return <div data-testid="child">{label} ok</div>;
}

afterEach(() => {
  cleanup();
  boom.armed = true;
  boom.renders = 0;
  vi.restoreAllMocks();
});

describe('RootErrorBoundary', () => {
  it('renders a readable, token-bound fallback instead of an empty body', () => {
    boom.armed = true;
    render(
      <RootErrorBoundary>
        <Boom label="app" />
      </RootErrorBoundary>,
    );
    const fallback = screen.getByTestId('app-error');
    expect(fallback.getAttribute('role')).toBe('alert');
    expect(fallback.textContent).toContain('界面加载失败');
    expect(fallback.textContent).toContain('app exploded');
    // 只允许 class + token；这里的 DOM 里不应出现任何写死色值。
    expect(fallback.outerHTML).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(fallback.outerHTML).not.toMatch(/rgba?\(/);
    expect(document.body.textContent?.length).toBeGreaterThan(10);
  });

  it('retries by remounting the tree', async () => {
    boom.armed = true;
    render(
      <RootErrorBoundary>
        <Boom label="app" />
      </RootErrorBoundary>,
    );
    boom.armed = false;
    const before = boom.renders;
    await act(async () => {
      fireEvent.click(screen.getByTestId('app-error-retry'));
    });
    await waitFor(() => expect(screen.getByTestId('child')).toBeTruthy());
    expect(boom.renders).toBeGreaterThan(before);
    expect(screen.queryByTestId('app-error')).toBeNull();
  });
});

describe('SurfaceBoundary', () => {
  it('scopes a failure to its own agent frame and retries', async () => {
    boom.armed = true;
    const onError = vi.fn();
    render(
      <SurfaceBoundary agentId="contract-review" resetKey="s1" onError={onError}>
        <Boom label="surface" />
      </SurfaceBoundary>,
    );
    const fallback = screen.getByTestId('surface-error');
    expect(fallback.getAttribute('data-agent-id')).toBe('contract-review');
    expect(fallback.textContent).toContain('这个页面加载失败');
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('surface exploded'), 'contract-review');

    boom.armed = false;
    await act(async () => {
      fireEvent.click(screen.getByTestId('surface-error-retry'));
    });
    await waitFor(() => expect(screen.getByTestId('child')).toBeTruthy());
  });

  it('clears a stale failure when the session changes', async () => {
    boom.armed = true;
    const { rerender } = render(
      <SurfaceBoundary agentId="general" resetKey="s1">
        <Boom label="surface" />
      </SurfaceBoundary>,
    );
    expect(screen.getByTestId('surface-error')).toBeTruthy();

    boom.armed = false;
    rerender(
      <SurfaceBoundary agentId="general" resetKey="s2">
        <Boom label="surface" />
      </SurfaceBoundary>,
    );
    await waitFor(() => expect(screen.getByTestId('child')).toBeTruthy());
    expect(screen.queryByTestId('surface-error')).toBeNull();
  });

  it('logs a greppable diag line with the agent id', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    boom.armed = true;
    render(
      <SurfaceBoundary agentId="tender-radar" resetKey="draft">
        <Boom label="surface" />
      </SurfaceBoundary>,
    );
    const line = info.mock.calls.map((call) => call.map(String).join(' ')).find((text) => text.includes('surface-render-error'));
    expect(line).toBeTruthy();
    expect(line).toContain('tender-radar');
    expect(line).toContain('surface exploded');
  });
});
