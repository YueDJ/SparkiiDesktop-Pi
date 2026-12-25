import type { AgentSurfaceProps } from '../../../../src/surface/contract.js';
import { LegacyContractAgentSurface } from '../LegacySurface.js';
import { ContractTag } from './ContractTag.js';

export interface LegacyViewProps extends AgentSurfaceProps {
  localScope?: boolean;
  onRereview: () => void;
}

/**
 * 旧会话（无 reviewId / v1 riskFindings / workflow_step_*）只读兼容视图。
 * 保留旧的确认/忽略/升级/旧导出；顶部提示并可「用最新清单重新审核」。
 */
export function LegacyView(props: LegacyViewProps) {
  const { localScope, onRereview, ...surfaceProps } = props;
  return (
    <div className="cr-legacy-view" data-testid="legacy-view">
      <div className="cr-banner cr-banner--info cr-legacy-banner">
        <div className="cr-banner-body">
          <b>
            旧版审核记录（无原文定位与改法）
            {localScope ? <ContractTag data-testid="legacy-local-badge">旧版本地会话</ContractTag> : null}
          </b>
          <span>旧会话继续以旧版视图展示；重新审核会按最新清单新建一条记录，旧记录不会被覆盖。</span>
        </div>
        <div className="cr-banner-actions">
          <button type="button" className="cr-btn cr-btn--sm cr-btn--primary" data-testid="legacy-rereview" onClick={onRereview}>
            用最新清单重新审核
          </button>
        </div>
      </div>
      <div className="cr-legacy-body">
        <LegacyContractAgentSurface {...surfaceProps} />
      </div>
    </div>
  );
}
