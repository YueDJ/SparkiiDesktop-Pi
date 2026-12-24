import { useState } from 'react';
import type { Proposal } from '@sparkii/approval';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '@sparkii/approval/src/constants.js';
import { Button, Countdown, Modal, RiskBadge, TextArea } from '@sparkii/ui';
import { payloadSummary } from './types.js';
import { present } from './present.js';
import { ApprovalPreviewBlock } from './ApprovalPreviewBlock.js';
import { useApprovalInbox } from './ApprovalInbox.js';

type InboxDecide = ReturnType<typeof useApprovalInbox>['decide'];

function HighRiskDialogBody({ proposal, decide }: { proposal: Proposal; decide: InboxDecide }) {
  const [note, setNote] = useState('');
  const [showPayload, setShowPayload] = useState(false);
  const [armed, setArmed] = useState(false);

  const vm = present(proposal);
  const timeoutMs = proposal.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const approve = () => {
    if (!armed) { setArmed(true); return; }
    setArmed(false);
    void decide(proposal.id, true, note, 'once');
  };
  const reject = () => {
    setArmed(false);
    void decide(proposal.id, false, note);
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
        <Button size="sm" onClick={() => setShowPayload((v) => !v)}>技术细节 {showPayload ? '▾' : '▸'}</Button>
        {showPayload && <pre className="ui-payload">{payloadSummary(proposal.payload)}</pre>}
      </div>
      {vm.chrome.showNote && (
        <TextArea rows={2} placeholder="审批意见（可选）" value={note} onChange={(e) => setNote(e.target.value)} />
      )}
      <div className="ui-panel-actions">
        <Button className="ui-panel-action" onClick={reject}>{vm.actions.reject}</Button>
        <Button variant="primary" className="ui-panel-action" onClick={approve}>
          {armed ? vm.actions.confirmAllow : vm.actions.allow}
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
