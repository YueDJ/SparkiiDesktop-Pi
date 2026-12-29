import { randomUUID } from 'node:crypto';
import type { ConnectorExecutionStatePort, MainAdmissionToken, Proposal, ProposalSubmission, SecurityAction, TaskGrant } from '@sparkii/approval';
import type { ProposalDecision } from '@sparkii/agent-host';
import type { BrokerMeta } from '../workflow.js';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';
import type { ExportProposeInput, ContractExportProposeResult } from './export-service.js';
import type { Runtime } from '../runtime.js';
import { recordError } from '../error-store.js';

export interface ContractExportProposeContextDeps {
  rt: Pick<Runtime, 'security' | 'errors' | 'gate' | 'chatSessions'>;
  broker: { route(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
  startSessionTask: (sessionId: string, profileId: string, replace: boolean, assertBinding?: () => void) => Promise<{ grant?: TaskGrant; admission?: TaskAdmissionToken }>;
  captureRuntimeBinding: (sessionId: string) => { assertBinding(): void };
  isCurrentAdmissionToken: (sessionId: string, token: MainAdmissionToken) => boolean;
  toMainAdmissionToken: (token: TaskAdmissionToken) => MainAdmissionToken;
  buildBusinessAction: (proposal: Proposal, grant: TaskGrant) => SecurityAction;
  executionStatePort: ConnectorExecutionStatePort;
}
export function createContractExportProposeContext(deps: ContractExportProposeContextDeps): (input: ExportProposeInput) => Promise<ContractExportProposeResult> {
  return async (input: ExportProposeInput): Promise<ContractExportProposeResult> => {
    const { rt, broker, startSessionTask, captureRuntimeBinding, isCurrentAdmissionToken, toMainAdmissionToken, buildBusinessAction, executionStatePort } = deps;
    const rec = rt.chatSessions.get(input.sessionId);
    if (!rec) return { decision: { approved: false, status: 'denied', proposalId: input.request.requestId } };
    const { sessionId, profileId } = input;
    let grant: TaskGrant | undefined;
    let admission: TaskAdmissionToken | undefined;
    let capturedBinding: { assertBinding(): void } | undefined;
    let revoked = false;
    let revokeTry: Promise<void> | undefined;
    const assertBinding = (): void => {
      if (!capturedBinding) throw new Error('TASK_REVOKED');
      capturedBinding.assertBinding();
      const lc = rt.security?.taskLifecycle;
      if (!lc) throw new Error('TASK_REVOKED');
      if (admission) lc.assertCurrentAdmission(sessionId, admission);
      if (grant?.taskId) lc.assertOwner(sessionId, { taskId: grant.taskId, ...(admission ? { admission } : {}) });
    };
    const revokeOnce = (): Promise<void> => {
      if (revoked) return Promise.resolve();
      if (!revokeTry) {
        const g = grant;
        const a = admission;
        if (!g) { revoked = true; return Promise.resolve(); }
        const lc = rt.security?.taskLifecycle;
        if (!lc) {
          try { recordError(rt.errors, { message: 'revokeTask skipped: security unavailable task=' + g.taskId + ' session=' + sessionId, source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_REVOKE_SKIPPED' }); } catch { /* best effort */ }
          revoked = true;
          return Promise.resolve();
        }
        revokeTry = lc.revokeTask(g.taskId, 'runtime-released', a).then(() => { revoked = true; }).catch((e) => {
          try { recordError(rt.errors, { message: 'revokeTask failed: task=' + g.taskId + ' error=' + String(e) + ' session=' + sessionId, source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_REVOKE_FAILED' }); } catch { /* best effort */ }
          throw e;
        }).finally(() => { revokeTry = undefined; });
      }
      return revokeTry;
    };
    try {
      try { capturedBinding = captureRuntimeBinding(sessionId); }
      catch (e) {
        try { recordError(rt.errors, { message: 'captureRuntimeBinding failed: session=' + sessionId + ' error=' + String(e), source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_BINDING_FAILED' }); } catch { /* best effort */ }
        throw e;
      }
      const started = await startSessionTask(sessionId, profileId, true, assertBinding).catch((e) => {
        try { recordError(rt.errors, { message: 'startSessionTask failed: session=' + sessionId + ' error=' + String(e), source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_TASK_FAILED' }); } catch { /* best effort */ }
        return {} as { grant?: TaskGrant; admission?: TaskAdmissionToken };
      });
      grant = started.grant;
      admission = started.admission;
      if (!grant || !admission) throw new Error('TASK_REVOKED');
      let mainAdmission: MainAdmissionToken;
      try { mainAdmission = toMainAdmissionToken(admission); }
      catch (e) {
        try { recordError(rt.errors, { message: 'toMainAdmissionToken failed: session=' + sessionId + ' error=' + String(e), source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_ADMISSION_FAILED' }); } catch { /* best effort */ }
        throw new Error('INVALID_ADMISSION_TOKEN');
      }
      if (!isCurrentAdmissionToken(sessionId, mainAdmission)) throw new Error('TASK_REVOKED');
      const decision = await broker.route(input.request, { sessionId, profileId, taskId: grant.taskId, proposalTaskId: grant.taskId, admission }, assertBinding);
      if (decision.approved !== true) { await revokeOnce(); return { decision }; }
      const pid = decision.proposalId;
      if (typeof pid !== 'string' || pid.length === 0) throw new Error('APPROVAL_INVALIDATED');
      const proposal = rt.gate.get(pid);
      if (!proposal || !rt.gate.isApprovedExecutable(proposal)) throw new Error('APPROVAL_INVALIDATED');
      return { decision, proposal, action: buildBusinessAction(proposal, grant), grant, state: executionStatePort, assertOwner: assertBinding, admission: mainAdmission, release: revokeOnce };
    } catch (e) {
      try { await revokeOnce(); } catch { /* error-store already recorded; keep original error */ }
      throw e;
    }
  };
}
