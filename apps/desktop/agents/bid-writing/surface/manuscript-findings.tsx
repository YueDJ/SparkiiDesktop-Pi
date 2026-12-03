/**
 * 正文体检明细（导出横幅里的可展开部分）：按 **高/中/低** 分组，一条一行。
 *
 * 为什么要单独一个组件：工作台横幅和项目列表横幅都要这块，两处各写一遍
 * 必然漂移（一边加了建议、另一边没有）。分组顺序固定 高→中→低：先看丢脸的。
 */
import { groupBySeverity, severityCounts, type ManuscriptFinding } from './manuscript-health.js';

const SEVERITY_WORD = { high: '高', medium: '中', low: '低' } as const;

/** 横幅上那一行：`正文体检：高 2 · 中 1 · 低 3`（高严重度必须一眼看见）。 */
export function describeFindings(findings: ManuscriptFinding[]): string {
  const counts = severityCounts(findings);
  return `正文体检：高 ${counts.high} · 中 ${counts.medium} · 低 ${counts.low}`;
}

export function ManuscriptFindingsList({ findings }: { findings: ManuscriptFinding[] }) {
  const groups = groupBySeverity(findings);
  if (!groups.length) return null;
  return (
    <div className="bw-manuscript-findings" data-testid="manuscript-findings">
      {groups.map((group) => (
        <section
          key={group.severity}
          className={`bw-manuscript-group is-${group.severity}`}
          data-testid={`manuscript-findings-${group.severity}`}
        >
          <div className="bw-manuscript-group-head">
            {SEVERITY_WORD[group.severity]}严重度 · {group.findings.length} 条
          </div>
          <ul className="bw-manuscript-list">
            {group.findings.map((item, index) => (
              <li key={`${item.code}-${item.line}-${index}`} data-code={item.code}>
                <span className="bw-manuscript-msg">{item.message}</span>
                <span className="bw-manuscript-suggestion">建议：{item.suggestion}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
