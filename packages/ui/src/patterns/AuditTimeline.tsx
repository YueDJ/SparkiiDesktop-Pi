import { useState } from 'react';

export interface AuditTimelineRow {
  id?: string;
  action?: string;
  actor?: string;
  ts?: number;
  payloadSummary?: string;
  denied?: boolean;
  executed?: boolean;
  /** 聚合行代表多少次事件（降噪后的高频读事件）；缺省 / 1 表示逐条留痕。 */
  eventCount?: number;
  /** 聚合行里最早一次的时间。 */
  firstTs?: number;
}

/** 超过这个长度就先折起：真机上单条详情是一串几千字符的 JSON，铺开就是一屏噪点。 */
const DETAIL_FOLD_LENGTH = 180;

function AuditTimelineItem({ row }: { row: AuditTimelineRow }) {
  const [expanded, setExpanded] = useState(false);
  const detail = row.payloadSummary;
  const foldable = Boolean(detail && detail.length > DETAIL_FOLD_LENGTH);
  return (
    <div className={`ui-audit-item ${row.denied ? 'denied' : row.executed ? 'executed' : ''}`}>
      <b className="ui-audit-action">{row.action ?? '-'}</b>
      <div className="ui-muted ui-audit-meta">
        {row.actor ?? '-'} · {row.ts ? new Date(row.ts).toLocaleString('zh-CN') : '-'}
        {row.eventCount && row.eventCount > 1 ? ` · 共 ${row.eventCount} 次` : ''}
        {row.eventCount && row.eventCount > 1 && row.firstTs ? `（首 ${new Date(row.firstTs).toLocaleString('zh-CN')}）` : ''}
      </div>
      {detail && (
        <div className={`ui-audit-detail${expanded ? ' is-expanded' : ''}`}>{detail}</div>
      )}
      {foldable && (
        <button
          type="button"
          className="ui-audit-detail-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起详情' : '展开详情'}
        </button>
      )}
      {row.executed !== undefined && (
        <span className={`ui-risk-badge ui-risk-badge--${row.denied ? 'high' : 'low'}`}>{row.denied ? '未执行' : '已执行'}</span>
      )}
    </div>
  );
}

export function AuditTimeline({ rows }: { rows: AuditTimelineRow[] }) {
  return <div className="ui-audit-timeline">{rows.map((r, i) => <AuditTimelineItem key={r.id ?? i} row={r} />)}</div>;
}
