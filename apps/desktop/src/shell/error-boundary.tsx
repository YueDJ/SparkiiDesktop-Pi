/**
 * 白屏的最后一道防线。
 *
 * React 19 中，渲染 / 生命周期抛出的异常如果没有 error boundary，会卸载整棵树：
 * 侧栏、顶栏、工作区一起消失，`body` 只剩主题底色 —— 这正是「切智能体后整屏纯白 /
 * 纯黑，必须 reload」的现场形态。这里把 agent surface 和整棵 App 各包一层：
 * surface 挂掉只降级它自己的 frame，App 挂掉也显示一段可读的提示与重试入口。
 *
 * 文案与颜色：只用 token（`--color-*` / `--radius-*` / `--spacing-*`），浅色与深色
 * 都跟随主题；不在这里改布局或视觉语言。
 */
import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { diag, diagError } from '../platform/surface-diagnostics.js';

function describe(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error ?? '未知错误'));
}

interface SurfaceBoundaryProps {
  agentId: string;
  /** 切会话 / 切草稿时清掉旧的失败状态，给新上下文一次机会。 */
  resetKey?: string | null;
  onError?(message: string, agentId: string): void;
  children: ReactNode;
}

interface SurfaceBoundaryState {
  error: Error | null;
  attempt: number;
}

export class SurfaceBoundary extends Component<SurfaceBoundaryProps, SurfaceBoundaryState> {
  state: SurfaceBoundaryState = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<SurfaceBoundaryState> {
    return { error: describe(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const message = describe(error).message;
    diagError('surface-render-error', error, {
      agentId: this.props.agentId,
      componentStack: (info.componentStack ?? '').slice(0, 2000),
    });
    try {
      this.props.onError?.(`页面加载失败：${message}`, this.props.agentId);
    } catch {
      /* 报错中心自己失败时不能二次抛，否则又把树带下去 */
    }
  }

  componentDidUpdate(prev: SurfaceBoundaryProps): void {
    if (prev.resetKey !== this.props.resetKey && this.state.error) {
      diag('surface-auto-reset', { agentId: this.props.agentId });
      this.setState((state) => ({ error: null, attempt: state.attempt + 1 }));
    }
  }

  private retry = (): void => {
    diag('surface-retry', { agentId: this.props.agentId });
    this.setState((state) => ({ error: null, attempt: state.attempt + 1 }));
  };

  render(): ReactNode {
    const { error, attempt } = this.state;
    if (error) {
      return (
        <div
          className="ui-surface-error"
          role="alert"
          data-testid="surface-error"
          data-agent-id={this.props.agentId}
        >
          <div className="ui-surface-error-text">
            <div className="ui-surface-error-title">这个页面加载失败</div>
            <div className="ui-surface-error-hint">可以点重试；如果反复失败，请重新加载窗口。</div>
          </div>
          <button
            type="button"
            className="ui-btn ui-btn--sm"
            data-testid="surface-error-retry"
            onClick={this.retry}
          >
            重试
          </button>
        </div>
      );
    }
    // key 变化强制 remount 子树：重试不能复用挂在半途的 surface state。
    return <Fragment key={attempt}>{this.props.children}</Fragment>;
  }
}

interface RootErrorBoundaryState {
  error: Error | null;
  attempt: number;
}

/**
 * App 最外层的 boundary：任何没被 surface boundary 接住的渲染错误都在这里变成
 * 一段可读提示，而不是整屏底色。`重新加载` 是确定的恢复路径；`重试` 只重挂子树。
 */
export class RootErrorBoundary extends Component<{ children: ReactNode }, RootErrorBoundaryState> {
  state: RootErrorBoundaryState = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<RootErrorBoundaryState> {
    return { error: describe(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    diagError('app-render-error', error, {
      componentStack: (info.componentStack ?? '').slice(0, 2000),
    });
  }

  private retry = (): void => {
    diag('app-retry');
    this.setState((state) => ({ error: null, attempt: state.attempt + 1 }));
  };

  private reload = (): void => {
    diag('app-reload');
    window.location.reload();
  };

  render(): ReactNode {
    const { error, attempt } = this.state;
    if (error) {
      return (
        <div className="ui-root-error" role="alert" data-testid="app-error">
          <div className="ui-error-card">
            <h1 className="ui-error-title">界面加载失败</h1>
            <p className="ui-error-detail">
              当前页面没能渲染出来。可以先重试；如果还是空白，请重新加载。
            </p>
            <p className="ui-error-detail ui-error-diagnostic" data-testid="app-error-detail">
              {error.message}
            </p>
            <div className="ui-error-actions">
              <button
                type="button"
                className="ui-btn ui-btn--primary"
                data-testid="app-error-reload"
                onClick={this.reload}
              >
                重新加载
              </button>
              <button
                type="button"
                className="ui-btn"
                data-testid="app-error-retry"
                onClick={this.retry}
              >
                重试
              </button>
            </div>
          </div>
        </div>
      );
    }
    return <Fragment key={attempt}>{this.props.children}</Fragment>;
  }
}
