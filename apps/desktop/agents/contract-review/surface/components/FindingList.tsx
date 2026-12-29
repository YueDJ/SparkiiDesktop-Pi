import { useRef, type KeyboardEvent } from 'react';
import type { ReviewDecision, ReviewItem } from '../../../../shared/contract-review/domain.js';
import {
  decisionFor,
  filterFindings,
  groupFindings,
  type FindingCounts,
  type FindingFilter,
} from '../state/contract-view-state.js';
import { findingTitle } from '../state/types.js';
import { ContractTag, SeverityTag } from './ContractTag.js';

export interface FindingListProps {
  items: readonly ReviewItem[];
  decisions: Record<string, ReviewDecision>;
  counts: FindingCounts;
  filter: FindingFilter;
  onFilterChange: (filter: FindingFilter) => void;
  selectedId: string | null;
  onSelect: (item: ReviewItem) => void;
}

const FILTERS: Array<{ id: FindingFilter; label: string; testId: string; tone: 'risk' | 'warn' | 'accent' | null }> = [
  { id: 'all', label: '全部', testId: 'filter-all', tone: null },
  { id: 'mustFix', label: '必改', testId: 'filter-mustFix', tone: 'risk' },
  { id: 'negotiate', label: '建议争取', testId: 'filter-negotiate', tone: 'warn' },
  { id: 'lowConfirm', label: '需确认', testId: 'filter-lowConfirm', tone: 'accent' },
  { id: 'needsLegal', label: '需法务', testId: 'filter-needsLegal', tone: 'accent' },
];

export function FindingList(props: FindingListProps) {
  const { items, decisions, counts, filter, onFilterChange, selectedId, onSelect } = props;
  const filtered = filterFindings(items, decisions, filter);
  const groups = groupFindings(filtered);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusTab = (index: number) => {
    const next = FILTERS[index];
    if (!next) return;
    onFilterChange(next.id);
    tabRefs.current[index]?.focus();
  };
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % FILTERS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + FILTERS.length) % FILTERS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = FILTERS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    focusTab(nextIndex);
  };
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
        {FILTERS.map((f, index) => (
          <button
            key={f.id}
            ref={(node) => { tabRefs.current[index] = node; }}
            type="button"
            role="tab"
            id={`finding-tab-${f.id}`}
            aria-selected={filter === f.id}
            aria-controls="finding-tabpanel"
            aria-label={f.label}
            tabIndex={filter === f.id ? 0 : -1}
            data-testid={f.testId}
            className={`cr-ftab ${filter === f.id ? 'on' : ''} ${f.tone ? `cr-ftab--${f.tone}` : ''}`}
            onClick={() => onFilterChange(f.id)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
          >
            {f.label} <span className="cr-ftab-count">{countFor(f.id)}</span>
          </button>
        ))}
      </div>
      <div className="cr-flist" role="tabpanel" id="finding-tabpanel" aria-labelledby={`finding-tab-${filter}`} tabIndex={0}>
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
                      <SeverityTag severity={item.severity} data-testid="severity-tag" />
                      <b className="cr-fitem-title">{findingTitle(item)}</b>
                      <span className="cr-fitem-right">
                        {decision.status === 'accepted' ? <ContractTag tone="ok">已采纳</ContractTag> : null}
                        {decision.status === 'ignored' ? <ContractTag>已忽略</ContractTag> : null}
                        {item.unlocated || !item.quote.trim() ? <ContractTag tone="accent" data-testid="unlocated-badge">原文未定位</ContractTag> : null}
                        {decision.needsLegal ? <ContractTag tone="accent">需法务确认</ContractTag> : null}
                      </span>
                    </div>
                    <div className="cr-fitem-quote">{item.quote || '原文未定位（缺少可引用原文，请人工核对）'}</div>
                    <div className="cr-fitem-meta">
                      {item.anchor?.clauseNo ? `${item.anchor.clauseNo} · ` : ''}
                      {handled && decision.edited ? '改法已编辑' : ''}
                      {item.unlocated || !item.quote.trim() ? <ContractTag tone="accent" data-testid="unlocated-list-badge">未定位</ContractTag> : null}
                      {item.needsConfirm ? <ContractTag tone="accent" data-testid="needs-confirm-badge">需确认</ContractTag> : null}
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
