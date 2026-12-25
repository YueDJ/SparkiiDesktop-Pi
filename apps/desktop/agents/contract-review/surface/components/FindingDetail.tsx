import type { ReviewDecision, ReviewItem } from '../../../../shared/contract-review/domain.js';
import {
  decisionFor,
  formatLegalBasis,
  formatTier,
  legalBasisRefsFor,
  noLegalBasisText,
  usableConcedeFallback,
} from '../state/contract-view-state.js';
import { findingTitle } from '../state/types.js';

export interface FindingDetailProps {
  item: ReviewItem;
  decisions: Record<string, ReviewDecision>;
  draftText: string;
  onDraftChange: (text: string) => void;
  onAccept: () => void;
  onIgnore: () => void;
  onUseFallback: () => void;
  onToggleLegal: () => void;
  onSaveEdit: () => void;
  onReset: () => void;
  pending: boolean;
  pendingLabel?: string | null;
  error: string | null;
  onCloseError: () => void;
}

export function FindingDetail(props: FindingDetailProps) {
  const {
    item, decisions, draftText, onDraftChange, onAccept, onIgnore, onUseFallback,
    onToggleLegal, onSaveEdit, onReset, pending, pendingLabel, error, onCloseError,
  } = props;
  const { decision } = decisionFor(item, decisions);
  const accepted = decision.status === 'accepted';
  const ignored = decision.status === 'ignored';
  const fallback = usableConcedeFallback(item);
  const lawRefs = legalBasisRefsFor(item);
  const ruleEvidence = (item.evidence ?? []).filter((e) => e.kind === 'rule') as Array<{ kind: 'rule'; ruleId: string; title?: string }>;
  const knowledgeEvidence = (item.evidence ?? []).filter((e) => e.kind === 'knowledge') as Array<{ kind: 'knowledge'; documentName: string; quote: string }>;
  const dirty = draftText !== decision.finalText;
  const hasConcedeSection = Boolean(fallback.text);

  return (
    <section className="cr-pane cr-detail-pane" data-testid="finding-detail" aria-label="发现详情">
      <div className="cr-dhead">
        <div className="cr-dhead-tags">
          <span className={`cr-tag ${item.severity === 'high' ? 'cr-tag--risk' : item.severity === 'medium' ? 'cr-tag--warn' : 'cr-tag--accent'}`}>
            {item.severity === 'high' ? '必改' : item.severity === 'medium' ? '建议争取' : '需确认'}
          </span>
          <span className="cr-tag">{formatTier(decision.chosenTier ?? item.negotiationTier)}</span>
          {accepted ? <span className="cr-tag cr-tag--ok">已采纳</span> : null}
          {ignored ? <span className="cr-tag">已忽略</span> : null}
          {item.unlocated || !item.quote.trim() ? <span className="cr-tag cr-tag--accent">原文未定位</span> : null}
          {item.needsConfirm ? <span className="cr-tag cr-tag--accent">需人工确认</span> : null}
          <span className="cr-dhead-meta">
            {item.anchor?.clauseNo ? `${item.anchor.clauseNo} · ` : ''}
            {item.ruleId ?? item.reviewPointId}
          </span>
        </div>
        <h3>{findingTitle(item)}</h3>
      </div>
      <div className="cr-dbody">
        {decision.needsLegal ? (
          <div className="cr-escalate" data-testid="needs-legal-notice">
            <span>已标记需法务确认（随审查意见书导出给法务）</span>
            <button type="button" className="cr-link-btn" disabled={pending} onClick={onToggleLegal}>撤销</button>
          </div>
        ) : null}
        {error ? (
          <div className="cr-error-box" role="alert" data-testid="decision-error">
            <div className="cr-error-body">
              <b>{error}</b>
              <span>未保存的修改会保留在编辑框中，可重试保存。</span>
            </div>
            <button type="button" className="cr-icon-btn" aria-label="关闭错误提示" onClick={onCloseError}>×</button>
          </div>
        ) : null}
        {item.unlocated || !item.quote.trim() ? (
          <div className="cr-inline-note cr-warn-text" data-testid="unlocated-notice">
            原文未定位：未找到可引用的真实签署区/正文上下文，本条不参与原文替换，请人工核对合同原文。
          </div>
        ) : null}
        <div className="cr-dsec">
          <div className="cr-dquote"><b>原文</b> · {item.quote || '原文未定位（缺少可引用原文，请人工核对）'}</div>
        </div>
        <div className="cr-dsec">
          <div className="cr-dlabel"><span>为什么</span></div>
          <div className="cr-dtext">{item.rationale || '—'}</div>
        </div>
        <div className="cr-dsec">
          <div className="cr-dlabel">
            <span>{accepted ? '建议改法（已编辑并采纳）' : decision.edited ? '建议改法（已修改）' : '建议改法（可编辑）'}</span>
            <span className="cr-hint">{accepted ? '已自动保存' : dirty ? '未保存' : '采纳时以当前文本为准'}</span>
          </div>
          <div className={`cr-edit-wrap ${accepted ? 'is-accepted' : ''}`}>
            <textarea
              className="cr-textarea cr-dedit"
              aria-label="建议改法"
              data-testid="finding-final-text"
              data-accepted={accepted ? 'true' : 'false'}
              value={draftText}
              disabled={pending}
              onChange={(e) => onDraftChange(e.target.value)}
            />
          </div>
          <div className="cr-edit-actions">
            <button
              type="button"
              className="cr-btn cr-btn--sm"
              data-testid="save-edit"
              disabled={pending || !dirty}
              onClick={onSaveEdit}
            >
              {pendingLabel === 'edit_text' ? '保存中…' : '保存改法'}
            </button>
            {dirty ? <span className="cr-hint cr-warn-text">有未保存的文本修改</span> : null}
          </div>
        </div>
        <div className="cr-dsec">
          <div className="cr-dlabel"><span>让步版</span><span className="cr-hint">可让步时使用</span></div>
          {hasConcedeSection ? (
            <div className="cr-dfallback">
              <div className="cr-dfallback-text">{fallback.text}</div>
              <button
                type="button"
                className="cr-btn cr-btn--sm"
                data-testid="use-fallback"
                disabled={pending || !fallback.usable}
                title={fallback.usable ? undefined : '让步版与建议改法相同'}
                onClick={onUseFallback}
              >
                {pendingLabel === 'use_fallback' ? '处理中…' : '用让步版'}
              </button>
            </div>
          ) : (
            <div className="cr-dfallback">
              <div className="cr-dfallback-text cr-hint">无让步版</div>
              <button type="button" className="cr-btn cr-btn--sm" data-testid="use-fallback" disabled>用让步版</button>
            </div>
          )}
          {hasConcedeSection && !fallback.usable ? (
            <div className="cr-hint">让步版与建议改法相同，无需切换。</div>
          ) : null}
        </div>
        <div className="cr-dsec">
          <div className="cr-dlabel"><span>依据</span></div>
          <div className="cr-basis">
            {ruleEvidence.length > 0 ? ruleEvidence.map((ev, i) => (
              <div key={`rule-${i}`} className="cr-basis-row">
                <span className="cr-bkind">公司规则</span>
                <span>{ev.title ? ev.title : ev.ruleId}</span>
              </div>
            )) : (
              <div className="cr-basis-row">
                <span className="cr-bkind">公司规则</span>
                <span>{item.ruleId ?? findingTitle(item)}</span>
              </div>
            )}
            {lawRefs.length > 0 ? lawRefs.map((ref) => (
              <div key={`law-${ref.entryId}`} className="cr-basis-row" data-testid="legal-ref">
                <span className="cr-bkind">法规库</span>
                <span>
                  {formatLegalBasis(ref)}
                  {ref.quote ? <small> · {ref.quote.length > 48 ? `${ref.quote.slice(0, 48)}…` : ref.quote}</small> : null}
                </span>
              </div>
            )) : (
              <div className="cr-basis-row" data-testid="no-legal-basis">
                <span className="cr-bkind">法规库</span>
                <span>{noLegalBasisText()}</span>
              </div>
            )}
            {knowledgeEvidence.map((ev, i) => (
              <div key={`kb-${i}`} className="cr-basis-row" data-testid="knowledge-ref">
                <span className="cr-bkind">知识库</span>
                <span>
                  《{ev.documentName}》
                  {ev.quote ? <small> · {ev.quote.length > 48 ? `${ev.quote.slice(0, 48)}…` : ev.quote}</small> : null}
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="cr-dtier">
          谈判档位 <b>{formatTier(decision.chosenTier ?? item.negotiationTier)}</b>
          <span>·</span>
          {accepted ? '导出时将包含此改法' : '未采纳时仅列入审查意见书'}
        </div>
      </div>
      <div className="cr-dacts">
        {accepted ? (
          <button type="button" className="cr-btn cr-btn--ok cr-btn--full" disabled>
            ✓ 已采纳（已保存）
          </button>
        ) : (
          <button
            type="button"
            className="cr-btn cr-btn--primary cr-btn--full"
            data-testid="accept-finding"
            disabled={pending}
            onClick={onAccept}
          >
            {pendingLabel === 'accept' ? '保存中…' : '采纳改法'}
          </button>
        )}
        <div className="cr-dacts-row">
          {accepted || ignored ? (
            <button
              type="button"
              className="cr-btn cr-btn--sm"
              data-testid="reset-finding"
              disabled={pending}
              onClick={onReset}
            >
              {accepted ? '撤销采纳' : '重置'}
            </button>
          ) : null}
          <button
            type="button"
            className={`cr-btn cr-btn--sm ${decision.needsLegal ? 'cr-btn--ok' : ''}`}
            data-testid="toggle-needs-legal"
            aria-pressed={decision.needsLegal}
            disabled={pending}
            onClick={onToggleLegal}
          >
            {decision.needsLegal ? '已标记需法务确认' : '标记需法务确认'}
          </button>
          <button
            type="button"
            className="cr-btn cr-btn--sm cr-btn--ghost"
            data-testid="ignore-finding"
            disabled={pending || ignored}
            onClick={onIgnore}
          >
            {ignored ? '已忽略' : '忽略'}
          </button>
        </div>
        <div className="cr-hint">
          {decision.needsLegal ? '需法务确认只作本机标记，随审查意见书导出给法务' : '需确认（low/定位不确定）不等于需法务确认'}
        </div>
      </div>
    </section>
  );
}
