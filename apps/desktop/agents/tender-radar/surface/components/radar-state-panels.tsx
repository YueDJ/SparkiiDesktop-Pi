import { DecisionCard } from '../../../../shared/feedback/index.js';

/** Detail 403 panel (design §4.4/§9.3 B): no network-error copy, manual actions only. */
export function TenderForbiddenPanel({ onBack, onRecheck }: { onBack(): void; onRecheck(): void }) {
  return <div className="detail-view" data-testid="detail-forbidden-panel">
    <article className="report-pane"><div className="report-wrap">
      <DecisionCard
        tone="error"
        testId="forbidden-card"
        title="无权查看这条商机"
        detail="当前账号没有雷达读权限，或权限已被收回。"
        actions={<>
          <button type="button" className="btn small" onClick={onBack}>返回列表</button>
          <button type="button" className="btn small" onClick={onRecheck}>重新检查</button>
        </>}
      />
    </div></article>
  </div>;
}

function removedTitle(reason?: string | null): string {
  // Only deleted/excluded are asserted as 内容已下线 (design §4.4 / review B3/B4).
  if (reason === 'deleted' || reason === 'excluded') return '内容已下线';
  return '内容不可用';
}
function removedCopy(reason?: string | null): string {
  if (reason === 'deleted') return '这条商机已从平台删除，无法继续查看或操作。已导入的标书项目仍可在本机打开。';
  if (reason === 'excluded') return '平台已将这条商机排除，不再对桌面可见。';
  if (reason === 'band_reject') return '这条商机的匹配度变为不推荐，已移出默认列表（不是删除）；可清除筛选或刷新后查看。';
  if (reason === 'archived') return '这条商机已归档，可在「已归档」查看。';
  if (reason === 'unarchived') return '这条商机已恢复为活跃。';
  return '平台已不提供这条商机（已删除或不可见）。';
}

/** Detail removed/404 panel (design §4.4): content offline, never a network error or retry. */
export function TenderRemovedPanel({
  reason,
  onBack,
  onOpenImported,
  projectName,
}: {
  reason?: string | null;
  onBack(): void;
  onOpenImported?(): void;
  projectName?: string;
}) {
  return <div className="detail-view" data-testid="detail-removed-panel">
    <article className="report-pane"><div className="report-wrap">
      <DecisionCard
        tone="info"
        testId="removed-card"
        title={removedTitle(reason)}
        detail={removedCopy(reason)}
        actions={<>
          <button type="button" className="btn small" onClick={onBack}>返回列表</button>
          {onOpenImported ? <button type="button" className="btn small primary" onClick={onOpenImported}>打开标书项目（本机）</button> : null}
        </>}
      />
      {projectName ? <p className="muted" data-testid="removed-project-name">{projectName}</p> : null}
      <p className="muted" data-testid="removed-imported-note">已导入的标书项目不受影响，可在标书写作打开。</p>
    </div></article>
  </div>;
}
