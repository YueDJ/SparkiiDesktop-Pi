import { Component, Suspense, lazy, type ErrorInfo, type ReactNode } from 'react';
import type { AgentSurfaceProps } from '../../../../src/surface/contract.js';
import type { ContractSurfaceProps } from '../contract-surface-props.js';

const LazyLegacyContractSurface = lazy(() =>
  import('../LegacySurface.js').then((m) => ({ default: m.LegacyContractSurface })));
const LazyLegacyContractAgentSurface = lazy(() =>
  import('../LegacySurface.js').then((m) => ({ default: m.LegacyContractAgentSurface })));

export type { ContractSurfaceProps };

function LegacySurfaceFallback() {
  return (
    <div className="cr-page" data-testid="legacy-surface-loading" role="status">
      <div className="cr-card cr-card-pad">旧版视图加载中…</div>
    </div>
  );
}

interface LegacyBoundaryState { failed: boolean; message: string }

/** Fail-closed render boundary: a failed lazy chunk shows an error card instead of a white screen. */
class LegacySurfaceErrorBoundary extends Component<{ children: ReactNode }, LegacyBoundaryState> {
  state: LegacyBoundaryState = { failed: false, message: '' };

  static getDerivedStateFromError(error: unknown): LegacyBoundaryState {
    return {
      failed: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    void error;
    void info;
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="cr-card cr-card-pad cr-error-box" role="alert" data-testid="legacy-surface-error">
          <div className="cr-error-body">
            <b>旧版审核视图加载失败</b>
            <p>旧版会话仍保存在本机；请重试打开或使用「用最新清单重新审核」新建记录。</p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function LegacySurfaceBoundary({ children }: { children: ReactNode }) {
  return (
    <LegacySurfaceErrorBoundary>
      <Suspense fallback={<LegacySurfaceFallback />}>{children}</Suspense>
    </LegacySurfaceErrorBoundary>
  );
}

/** Synchronous named export kept for existing consumers/tests; internally Suspense-wrapped. */
export function ContractSurface(props: ContractSurfaceProps) {
  return (
    <LegacySurfaceBoundary>
      <LazyLegacyContractSurface {...props} />
    </LegacySurfaceBoundary>
  );
}

export function ContractAgentLegacySurface(props: AgentSurfaceProps) {
  return (
    <LegacySurfaceBoundary>
      <LazyLegacyContractAgentSurface {...props} />
    </LegacySurfaceBoundary>
  );
}

export { LazyLegacyContractSurface, LazyLegacyContractAgentSurface };
