import { useEffect, useRef, useState } from 'react';
import { Button } from '@sparkii/ui';
import { payloadSummary, type ApprovalProposalLike } from './types.js';
import { present } from './present.js';
import { ApprovalPreviewBlock } from './ApprovalPreviewBlock.js';
import { useApprovalInbox, type ApprovalDecisionResult } from './ApprovalInbox.js';

export interface ApprovalCardProps {
  proposal: ApprovalProposalLike;
  onDecide?(
    id: string,
    approved: boolean,
    note?: string,
    scope?: 'once' | 'session' | 'trust-dir',
  ): void | Promise<ApprovalDecisionResult | void>;
  claimOnMount?: boolean;
}

function ClaimingApprovalCard({ proposal }: { proposal: ApprovalProposalLike }) {
  const { claim, release, decide } = useApprovalInbox();
  useEffect(() => {
    claim(proposal.id);
    return () => release(proposal.id);
  }, [proposal.id, claim, release]);
  return <ApprovalCard proposal={proposal} onDecide={(id, ok, note, scope) => decide(id, ok, note, scope)} />;
}

type ActionKey = 'reject' | 'session' | 'trust-dir' | 'once';
interface LastAction { key: ActionKey; approved: boolean; scope?: 'once' | 'session' | 'trust-dir' }

export function ApprovalCard({ proposal, onDecide, claimOnMount = false }: ApprovalCardProps) {
  if (claimOnMount) return <ClaimingApprovalCard proposal={proposal} />;
  const vm = present(proposal);
  const [showPayload, setShowPayload] = useState(false);
  const [pendingAction, setPendingAction] = useState<ActionKey | null>(null);
  const [error, setError] = useState('');
  const pendingRef = useRef(false);
  const lastActionRef = useRef<LastAction | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const decide = onDecide ?? (() => undefined);
  const busy = pendingAction !== null;

  const run = async (action: LastAction) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    lastActionRef.current = action;
    setPendingAction(action.key);
    setError('');
    try {
      const result = await decide(proposal.id, action.approved, undefined, action.scope);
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

  const retry = () => {
    const last = lastActionRef.current;
    if (!last || pendingRef.current) return;
    void run(last);
  };

  const label = (key: ActionKey, fallback: string) => (pendingAction === key ? '提交中…' : fallback);

  return (
    <div className="ui-approval-queue-item" data-testid="approval-queue-item" aria-busy={busy || undefined}>
      <div className="ui-approval-queue-item-head">
        <div className="ui-approval-queue-item-title"><b>{vm.title}</b></div>
        {proposal.targetSystem === 'platform:process.exec' && (
          <div className="ui-approval-queue-item-subtitle">宿主执行，非沙箱</div>
        )}
      </div>
      {vm.subtitle && <div className="ui-approval-queue-item-subtitle" data-testid="approval-subtitle">{vm.subtitle}</div>}
      {(vm.ruleId || vm.reason) && (
        <div className="ui-approval-queue-item-subtitle ui-approval-reason" data-testid="approval-reason">
          {vm.ruleId && <code className="ui-approval-rule">{vm.ruleId}</code>}
          {vm.reason && <span>{vm.reason}</span>}
        </div>
      )}
      {vm.impact && <div className="ui-approval-impact ui-muted" data-testid="approval-impact">影响范围：{vm.impact}</div>}
      <ApprovalPreviewBlock preview={vm.preview} />
      {vm.noiseHint && <div className="ui-approval-noise-hint" data-testid="approval-noise-hint">{vm.noiseHint}</div>}
      <button
        type="button"
        className="ui-btn ui-btn--sm ui-approval-queue-toggle"
        aria-expanded={showPayload}
        onClick={() => setShowPayload((v) => !v)}
      >
        技术细节 {showPayload ? '▾' : '▸'}
      </button>
      {showPayload && (
        <div className="ui-approval-queue-payload" data-testid="approval-queue-payload">
          <pre className="ui-payload">{payloadSummary(proposal.payload)}</pre>
        </div>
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
        <Button className="ui-panel-action" disabled={busy} onClick={() => void run({ key: 'reject', approved: false })}>
          {label('reject', vm.actions.reject)}
        </Button>
        {vm.actions.session && (
          <Button className="ui-panel-action" disabled={busy} onClick={() => void run({ key: 'session', approved: true, scope: 'session' })}>
            {label('session', vm.actions.session)}
          </Button>
        )}
        {vm.actions.trustDir && (
          <Button className="ui-panel-action" disabled={busy} onClick={() => void run({ key: 'trust-dir', approved: true, scope: 'trust-dir' })}>
            {label('trust-dir', vm.actions.trustDir)}
          </Button>
        )}
        <Button variant="primary" className="ui-panel-action" disabled={busy} onClick={() => void run({ key: 'once', approved: true, scope: 'once' })}>
          {label('once', vm.actions.allowOnce)}
        </Button>
      </div>
    </div>
  );
}
