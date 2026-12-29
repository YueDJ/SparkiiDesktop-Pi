import { Button, EmptyState } from '@sparkii/ui';
import { ApprovalCard } from './ApprovalCard.js';
import { useApprovalInbox } from './ApprovalInbox.js';
import { isIndividualOnlyApproval } from './present.js';

export interface ApprovalCenterProps {
  currentSessionId?: string | null;
  paused: boolean;
  onPauseToggle(paused: boolean): void;
  onOpenPermissions?(): void;
}

/** 顶部「审批」入口真正打开的页面（不再是无页面/空操作）。 */
export function ApprovalCenter({ currentSessionId = null, paused, onPauseToggle, onOpenPermissions }: ApprovalCenterProps) {
  const { proposals, claimed, decide } = useApprovalInbox();
  const routine = [...proposals.values()].filter((p) => p.risk !== 'high-risk' && !isIndividualOnlyApproval(p) && !claimed.has(p.id));
  const individual = [...proposals.values()].filter((p) => p.risk !== 'high-risk' && isIndividualOnlyApproval(p) && !claimed.has(p.id));
  const highRisk = [...proposals.values()].filter((p) => p.risk === 'high-risk');
  const current = routine.filter((p) => p.sessionId === currentSessionId);
  const others = routine.filter((p) => p.sessionId !== currentSessionId);

  return (
    <div className="ui-approval-center" data-testid="approval-center">
      <div className="ui-approval-center-head">
        <h2>审批中心</h2>
        <div className="ui-approval-center-actions">
          <Button size="sm" variant={paused ? 'primary' : 'ghost'} onClick={() => onPauseToggle(!paused)}>
            {paused ? '恢复自动弹出' : '暂停自动弹出（本次运行有效）'}
          </Button>
          {onOpenPermissions && (
            <Button size="sm" variant="secondary" onClick={onOpenPermissions}>权限与审批设置</Button>
          )}
        </div>
      </div>
      {paused && (
        <div className="ui-approval-paused-note" data-testid="approval-paused-note" role="status">
          自动弹出已暂停（本次运行有效；高风险操作仍逐条确认，不受影响）。
        </div>
      )}
      <p className="ui-muted ui-approval-center-hint">
        普通审批可逐条或批量处理；<b>高危 / requireApproval 操作永远逐次确认，不可关闭、不可批量、不受静音影响</b>。
        减少普通弹窗可在「权限与审批设置」中添加信任目录或撤销会话级授权。
      </p>
      {highRisk.length > 0 && (
        <div className="ui-approval-center-highrisk" role="status" data-testid="approval-center-highrisk">
          当前有 {highRisk.length} 条高风险操作需在单独弹窗中逐条二次确认。
        </div>
      )}
      {routine.length === 0 && individual.length === 0 ? (
        <EmptyState title="当前没有待审批的普通操作" description="有普通审批时会在这里列出，也可在顶部审批抽屉中处理。" />
      ) : (
        <>
          {current.length > 0 && (
            <section className="ui-approval-group">
              <div className="ui-approval-group-title">当前会话</div>
              {current.map((p) => (
                <ApprovalCard key={p.id} proposal={p} onDecide={(id, ok, note, scope) => decide(id, ok, note, scope)} />
              ))}
            </section>
          )}
          {others.length > 0 && (
            <section className="ui-approval-group">
              <div className="ui-approval-group-title">其他会话</div>
              {others.map((p) => (
                <ApprovalCard key={p.id} proposal={p} onDecide={(id, ok, note, scope) => decide(id, ok, note, scope)} />
              ))}
            </section>
          )}
          {individual.length > 0 && (
            <section className="ui-approval-group" data-testid="approval-individual-group">
              <div className="ui-approval-group-title">必须逐条确认（不可批量/不可暂停绕过）</div>
              {individual.map((p) => (
                <ApprovalCard key={p.id} proposal={p} onDecide={(id, ok, note, scope) => decide(id, ok, note, scope)} />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
