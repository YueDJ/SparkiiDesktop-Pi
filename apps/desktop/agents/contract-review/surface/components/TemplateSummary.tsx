import type { TemplateCheckSummary } from '../../../../shared/contract-review/domain.js';
import { templateDisplayFromCheck } from '../state/contract-view-state.js';

export interface TemplateSummaryProps {
  check: TemplateCheckSummary | null | undefined;
  compact?: boolean;
}

/**
 * 结果页模板检查结论（B6=A）。
 * - ok/evaluated：名称/版本 + 是否使用当前模板 + 锁定 x 通过/y 改动/缺失 m + 可填缺 z
 * - forbidden/missing：只显示不可用 + lockedCount/fillableCount，绝不显示名称/版本或「通过」
 * - comparison_disabled：模板检查未启用，不输出任何通过结论
 */
export function TemplateSummary({ check, compact = false }: TemplateSummaryProps) {
  const display = templateDisplayFromCheck(check);
  const unavailable = display.access === 'forbidden' || display.access === 'missing';
  const skippedOrDisabled = !display.canClaimChecked;
  return (
    <section
      className={`cr-template-summary ${unavailable ? 'is-unavailable' : ''} ${compact ? 'is-compact' : ''}`}
      data-testid="template-summary"
      data-template-state={unavailable ? 'unavailable' : display.canClaimChecked ? 'evaluated' : 'skipped'}
    >
      <div className="cr-template-summary-head">
        <b>模板检查</b>
        <span className={`cr-chip ${display.canClaimChecked ? 'cr-chip--ok' : unavailable ? 'cr-chip--warn' : 'cr-chip--warn'}`}>
          {display.canClaimChecked ? '已执行' : unavailable ? '不可用' : '已跳过'}
        </span>
      </div>
      <div className="cr-template-summary-body">
        {display.showNameVersion && (display.name || display.version) ? (
          <div className="cr-template-name" data-testid="template-name-version">
            {display.name ?? '企业模板'}{display.version ? ` · ${display.version}` : ''}
          </div>
        ) : null}
        <div className="cr-template-status" data-testid="template-status">{display.statusText}</div>
        {display.verdictText ? <div>{display.verdictText}</div> : null}
        {display.coverageText ? <div>{display.coverageText}</div> : null}
        {display.lockedDetail ? <div data-testid="template-locked-detail">{display.lockedDetail}</div> : null}
        {display.fillableDetail ? <div data-testid="template-fillable-detail">{display.fillableDetail}</div> : null}
        {display.unresolvedText ? <div className="cr-warn-text" data-testid="template-unresolved">{display.unresolvedText}</div> : null}
        {skippedOrDisabled ? (
          <div className="cr-hint" data-testid="template-skip-note">
            {unavailable
              ? '模板不可用，已退回基础清单审查（未执行模板检查）；基础审查与导出仍可正常完成。'
              : '本次不执行模板检查，不判定为模板一致。'}
          </div>
        ) : null}
      </div>
    </section>
  );
}
