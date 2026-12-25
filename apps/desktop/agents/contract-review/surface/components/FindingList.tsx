import type { ReviewDecision, ReviewItem } from '../../../../shared/contract-review/domain.js';
import {
  decisionFor,
  filterFindings,
  groupFindings,
  type FindingCounts,
  type FindingFilter,
} from '../state/contract-view-state.js';
import { findingTitle } from '../state/types.js';

export interface FindingListProps {
  items: readonly ReviewItem[];
  decisions: Record<string, ReviewDecision>;
  counts: FindingCounts;
  filter: FindingFilter;
  onFilterChange: (filter: FindingFilter) => void;
  selectedId: string | null;
  onSelect: (item: ReviewItem) => void;
}

const FILTERS: Array<{ id: FindingFilter; label: string; testId: string }> = [
  { id: 'all', label: '全部', testId: 'filter-all' },
  { id: 'mustFix', label: '必改', testId: 'filter-mustFix' },
  { id: 'negotiate', label: '建议争取', testId: 'filter-negotiate' },
  { id: 'lowConfirm', label: '需确认', testId: 'filter-lowConfirm' },
  { id: 'needsLegal', label: '需法务', testId: 'filter-needsLegal' },
];

export function FindingList(props: FindingListProps) {
  const { items, decisions, counts, filter, onFilterChange, selectedId, onSelect } = props;
  const filtered = filterFindings(items, decisions, filter);
  const groups = groupFindings(filtered);
  const countFor = (id: FindingFilter): number => {
    if (id === 'all') return counts.total;
    if (id === 'mustFix') return counts.mustFix;
    if (id === 'negotiate') return counts.negotiate;
    if (id === 'lowConfirm') return counts.lowConfirm;
    return counts.needsLegal;
  };

  return (
    <section className="cr-pane cr-findings-pane" data-testid="finding-list" aria-label="发现列表">
      <div className="cr-pane-head cr-finding-tabs" role="tablist" aria-label="筛选发现">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={filter === f.id}
            aria-label={f.label}
            data-testid={f.testId}
            className={`cr-ftab ${filter === f.id ? 'on' : ''} ${f.id === 'mustFix' ? 'risk' : ''} ${f.id === 'lowConfirm' || f.id === 'needsLegal' ? 'accent' : ''}`}
            onClick={() => onFilterChange(f.id)}
          >
            {f.label} <span className="cr-ftab-count">{countFor(f.id)}</span>
          </button>
        ))}
      </div>
      <div className="cr-flist" role="tabpanel">
        {groups.length === 0 ? (
          <div className="cr-empty" data-testid="finding-list-empty">
            {filter === 'needsLegal' ? '暂无标记需法务确认的发现' : '当前筛选下暂无发现'}
          </div>
        ) : (
          groups.map((group) => (
            <div className="cr-fgroup" key={group.category} data-category={group.category}>
              <div className="cr-fgroup-head">
                <span>{group.label}</span>
                <span>{group.items.length} 条</span>
              </div>
              {group.items.map((item) => {
                const { decision } = decisionFor(item, decisions);
                const selected = item.reviewPointId === selectedId;
                const handled = decision.status === 'accepted' || decision.status === 'ignored';
                return (
                  <button
                    key={item.reviewPointId}
                    type="button"
                    className={`cr-fitem ${selected ? 'on' : ''} ${decision.status === 'accepted' ? 'done' : ''} ${decision.status === 'ignored' ? 'ignored' : ''}`}
                    data-testid={`finding-item-${item.reviewPointId}`}
                    data-selected={selected ? 'true' : 'false'}
                    aria-pressed={selected}
                    onClick={() => onSelect(item)}
                  >
                    <div className="cr-fitem-top">
                      <span className={`cr-tag ${item.severity === 'high' ? 'cr-tag--risk' : item.severity === 'medium' ? 'cr-tag--warn' : 'cr-tag--accent'}`}>
                        {item.severity === 'high' ? '必改' : item.severity === 'medium' ? '建议争取' : '需确认'}
                      </span>
                      <b className="cr-fitem-title">{findingTitle(item)}</b>
                      <span className="cr-fitem-right">
                        {decision.status === 'accepted' ? <span className="cr-tag cr-tag--ok">已采纳</span> : null}
                        {decision.status === 'ignored' ? <span className="cr-tag">已忽略</span> : null}
                        {item.unlocated || !item.quote.trim() ? <span className="cr-tag cr-tag--accent" data-testid="unlocated-badge">原文未定位</span> : null}
                        {decision.needsLegal ? <span className="cr-tag cr-tag--accent">需法务确认</span> : null}
                      </span>
                    </div>
                    <div className="cr-fitem-quote">{item.quote || '原文未定位（缺少可引用原文，请人工核对）'}</div>
                    <div className="cr-fitem-meta">
                      {item.anchor?.clauseNo ? `${item.anchor.clauseNo} · ` : ''}
                      {handled && decision.edited ? '改法已编辑' : ''}
                      {item.unlocated || !item.quote.trim() ? <span className="cr-tag cr-tag--accent" data-testid="unlocated-list-badge">未定位</span> : null}
                      {item.needsConfirm ? <span className="cr-tag cr-tag--accent" data-testid="needs-confirm-badge">需确认</span> : null}
                    </div>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
      <div className="cr-flist-foot">
        已处理 {counts.handled} / {counts.total}
        {filter !== 'all' ? ` · 筛选：${FILTERS.find((f) => f.id === filter)?.label}` : ''}
      </div>
    </section>
  );
}
