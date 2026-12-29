import { useEffect, useRef, useState } from 'react';
import type { Proposal } from '@sparkii/approval';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '@sparkii/approval/src/constants.js';
import { Button, Countdown, Modal, RiskBadge, TextArea } from '@sparkii/ui';
import { payloadSummary } from './types.js';
import { present } from './present.js';
import { ApprovalPreviewBlock } from './ApprovalPreviewBlock.js';
import { useApprovalInbox } from './ApprovalInbox.js';

type InboxDecide = ReturnType<typeof useApprovalInbox>['decide'];
type HighRiskAction = 'approve' | 'reject';

function HighRiskDialogBody({ proposal, decide }: { proposal: Proposal; decide: InboxDecide }) {
  const [note, setNote] = useState('');
  const [showPayload, setShowPayload] = useState(false);
  const [armed, setArmed] = useState(false);
  const [pendingAction, setPendingAction] = useState<HighRiskAction | null>(null);
  const [error, setError] = useState('');
  const pendingRef = useRef(false);
  const lastActionRef = useRef<HighRiskAction | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const vm = present(proposal);
  const timeoutMs = proposal.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const busy = pendingAction !== null;

  const run = async (action: HighRiskAction) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    lastActionRef.current = action;
    setPendingAction(action);
    setError('');
    try {
      const result = action === 'approve'
        ? await decide(proposal.id, true, note, 'once')
        : await decide(proposal.id, false, note);
      if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
        const reason = result.error?.message?.trim() || result.error?.code || '请稍后重试';
        if (mountedRef.current) setError(reason);
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
      if (mountedRef.current) setError(message || '请稍后重试');
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setPendingAction(null);
    }
  };

  const approve = () => {
    if (pendingRef.current) return;
    if (!armed) { setArmed(true); return; }
    setArmed(false);
    void run('approve');
  };
  const reject = () => {
    if (pendingRef.current) return;
    setArmed(false);
    void run('reject');
  };
  const retry = () => {
    const last = lastActionRef.current;
    if (!last || pendingRef.current) return;
    void run(last);
  };

  return (
    <Modal open title={vm.title} onClose={() => {}}>
      <div className="ui-kv">
        {vm.subtitle && <div role="alert">{vm.subtitle}</div>}
        {vm.chrome.showRisk && <RiskBadge risk={proposal.risk} />}
        {vm.chrome.showCountdown && (
          <> · 剩余 <Countdown until={proposal.createdAt + timeoutMs} className="ui-countdown" /></>
        )}
      </div>
      <ApprovalPreviewBlock preview={vm.preview} />
      <div className="ui-panel-block">
        <Button size="sm" aria-expanded={showPayload} onClick={() => setShowPayload((v) => !v)}>技术细节 {showPayload ? '▾' : '▸'}</Button>
        {showPayload && <pre className="ui-payload">{payloadSummary(proposal.payload)}</pre>}
      </div>
      {vm.chrome.showNote && (
        <TextArea rows={2} placeholder="审批意见（可选）" value={note} onChange={(e) => setNote(e.target.value)} />
      )}
      {error && (
        <div className="ui-approval-queue-error" role="alert" data-testid="approval-error">
          <span>审批未提交：{error}</span>
          <Button size="sm" className="ui-panel-action" data-testid="approval-retry" disabled={busy} onClick={retry}>
            重试
          </Button>
        </div>
      )}
      <div className="ui-panel-actions">
        <Button className="ui-panel-action" disabled={busy} onClick={reject}>
          {pendingAction === 'reject' ? '提交中…' : vm.actions.reject}
        </Button>
        <Button variant="primary" className="ui-panel-action" disabled={busy} onClick={approve}>
          {pendingAction === 'approve' ? '提交中…' : armed ? vm.actions.confirmAllow : vm.actions.allow}
        </Button>
      </div>
      <div className="ui-muted ui-panel-hint">超时自动拒绝 · 拒绝即不写</div>
    </Modal>
  );
}

export function HighRiskApprovalDialog() {
  const { proposals, decide } = useApprovalInbox();
  const proposal = [...proposals.values()].find((p) => p.risk === 'high-risk');

  if (!proposal) return null;

  return <HighRiskDialogBody key={proposal.id} proposal={proposal} decide={decide} />;
}
