import { useState } from 'react';
import { isIndividualOnlyApproval } from './present.js';
import { Button, Drawer, EmptyState } from '@sparkii/ui';
import { ApprovalCard } from './ApprovalCard.js';
import { useApprovalInbox } from './ApprovalInbox.js';

export interface ApprovalDrawerProps {
  open: boolean;
  currentSessionId?: string | null;
  onClose(): void;
  paused?: boolean;
  onPauseToggle?(paused: boolean): void;
}

type SortKey = 'session' | 'tool' | 'time';

export function ApprovalDrawer({ open, currentSessionId = null, onClose, paused = false, onPauseToggle }: ApprovalDrawerProps) {
  const { proposals, claimed, decide, decideMany } = useApprovalInbox();
  const [sortKey, setSortKey] = useState<SortKey>('session');
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchMessage, setBatchMessage] = useState('');
  const unclaimed = [...proposals.values()].filter((p) => p.risk !== 'high-risk' && !claimed.has(p.id));
  const routine = unclaimed.filter((p) => !isIndividualOnlyApproval(p));
  const individual = unclaimed.filter((p) => isIndividualOnlyApproval(p));
  const sortList = (list: typeof unclaimed) => [...list].sort((a, b) => {
    if (sortKey === 'tool') return String(a.toolName ?? '').localeCompare(String(b.toolName ?? '')) || (b.createdAt ?? 0) - (a.createdAt ?? 0);
    if (sortKey === 'time') return (b.createdAt ?? 0) - (a.createdAt ?? 0);
    return String(a.sessionId ?? '').localeCompare(String(b.sessionId ?? '')) || (b.createdAt ?? 0) - (a.createdAt ?? 0);
  });
  const current = sortList(routine.filter((p) => p.sessionId === currentSessionId));
  const others = sortList(routine.filter((p) => p.sessionId !== currentSessionId));
  const individualSorted = sortList(individual);

  const runBatch = async (approved: boolean) => {
    if (batchBusy || routine.length === 0) return;
    setBatchBusy(true);
    setBatchMessage('');
    try {
      const res = await decideMany(routine.map((p) => p.id), approved);
      if (!res.ok) setBatchMessage('批量操作未完成，请稍后重试');
      else if (res.skipped > 0) setBatchMessage(`已处理 ${res.decided} 条，${res.skipped} 条高风险/已失效项保持逐条处理`);
      else setBatchMessage(`已批量${approved ? '允许' : '拒绝'} ${res.decided} 条普通审批`);
    } finally {
      setBatchBusy(false);
    }
  };

  return (
    <Drawer open={open} fixed title="需要你确认" onClose={onClose} className="ui-approval-drawer">
      <div className="ui-approval-queue">
        <div className="ui-approval-controls">
          <label className="ui-approval-sort-label">
            排序
            <select
              aria-label="审批排序"
              data-testid="approval-sort"
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as SortKey)}
            >
              <option value="session">按会话</option>
              <option value="tool">按工具</option>
              <option value="time">按时间</option>
            </select>
          </label>
          {routine.length > 0 && (
            <div className="ui-approval-batch-actions">
              <Button size="sm" disabled={batchBusy} onClick={() => void runBatch(true)}>全部允许（普通）</Button>
              <Button size="sm" disabled={batchBusy} onClick={() => void runBatch(false)}>全部拒绝（普通）</Button>
            </div>
          )}
          {onPauseToggle && (
            <Button size="sm" variant="ghost" onClick={() => onPauseToggle(!paused)}>
              {paused ? '恢复自动弹出' : '稍后处理 / 暂停自动弹出（本次运行有效）'}
            </Button>
          )}
        </div>
        {paused && (
          <div className="ui-approval-paused-note" data-testid="approval-paused-note" role="status">
            自动弹出已暂停（本次运行有效；高风险操作仍逐条确认，不受影响）。
          </div>
        )}
        {batchMessage && <div className="ui-approval-batch-note" role="status" data-testid="approval-batch-note">{batchMessage}</div>}
        {unclaimed.length === 0 ? (
          <EmptyState title="没有待确认的事项" description="当前没有待审批的普通操作；高风险操作会单独弹窗逐条确认。" />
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
            {individualSorted.length > 0 && (
              <section className="ui-approval-group" data-testid="approval-individual-group">
                <div className="ui-approval-group-title">必须逐条确认（不可批量/不可暂停绕过）</div>
                {individualSorted.map((p) => (
                  <ApprovalCard key={p.id} proposal={p} onDecide={(id, ok, note, scope) => decide(id, ok, note, scope)} />
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}
