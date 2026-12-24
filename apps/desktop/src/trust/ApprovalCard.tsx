import { useEffect, useState } from 'react';
import { Button } from '@sparkii/ui';
import { payloadSummary, type ApprovalProposalLike } from './types.js';
import { present } from './present.js';
import { ApprovalPreviewBlock } from './ApprovalPreviewBlock.js';
import { useApprovalInbox } from './ApprovalInbox.js';

export interface ApprovalCardProps {
  proposal: ApprovalProposalLike;
  onDecide?(id: string, approved: boolean, note?: string, scope?: 'once' | 'session' | 'trust-dir'): void;
  claimOnMount?: boolean;
}

function ClaimingApprovalCard({ proposal }: { proposal: ApprovalProposalLike }) {
  const { claim, release, decide } = useApprovalInbox();
  useEffect(() => {
    claim(proposal.id);
    return () => release(proposal.id);
  }, [proposal.id, claim, release]);
  return <ApprovalCard proposal={proposal} onDecide={(id, ok, note, scope) => { void decide(id, ok, note, scope); }} />;
}

export function ApprovalCard({ proposal, onDecide, claimOnMount = false }: ApprovalCardProps) {
  if (claimOnMount) return <ClaimingApprovalCard proposal={proposal} />;
  const vm = present(proposal);
  const [showPayload, setShowPayload] = useState(false);
  const decide = onDecide ?? (() => undefined);
  return (
    <div className="ui-approval-queue-item" data-testid="approval-queue-item">
      <div className="ui-approval-queue-item-head">
        <div className="ui-approval-queue-item-title"><b>{vm.title}</b></div>
        {proposal.targetSystem === 'platform:process.exec' && (
          <div className="ui-approval-queue-item-subtitle">宿主执行，非沙箱</div>
        )}
      </div>
      <ApprovalPreviewBlock preview={vm.preview} />
      <button type="button" className="ui-btn ui-btn--sm ui-approval-queue-toggle" onClick={() => setShowPayload((v) => !v)}>
        技术细节 {showPayload ? '▾' : '▸'}
      </button>
      {showPayload && <div className="ui-approval-queue-payload"><pre className="ui-payload">{payloadSummary(proposal.payload)}</pre></div>}
      <div className="ui-panel-actions">
        <Button className="ui-panel-action" onClick={() => decide(proposal.id, false)}>{vm.actions.reject}</Button>
        {vm.actions.session && (
          <Button className="ui-panel-action" onClick={() => decide(proposal.id, true, undefined, 'session')}>
            {vm.actions.session}
          </Button>
        )}
        {vm.actions.trustDir && (
          <Button className="ui-panel-action" onClick={() => decide(proposal.id, true, undefined, 'trust-dir')}>
            {vm.actions.trustDir}
          </Button>
        )}
        <Button variant="primary" className="ui-panel-action" onClick={() => decide(proposal.id, true, undefined, 'once')}>
          {vm.actions.allowOnce}
        </Button>
      </div>
    </div>
  );
}
