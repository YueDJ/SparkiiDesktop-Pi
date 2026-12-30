import { ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { connectorWriteProposal, writeToolPresentation, safePresentationLine } from '@sparkii/agent-host';
import { recordError } from '../error-store.js';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../../preload/api-types.js';
import { BID_IMPORT_AGENT } from '../bid-import.js';
import { importTenderHandoff, readTenderHandoff } from '../../../shared/bid-project/tender-handoff.js';
import { type TaskGrant } from '@sparkii/approval';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';
import { snapshotFromTender } from '../../../shared/bid-project/project-store.js';
import { claimProjects } from '../project-claim.js';
import { buildBusinessAction, toMainAdmissionToken } from '../security/connector-action-executor.js';

import type { IpcContext } from './context.js';

export function createContractIpcRegistrars(ctx: IpcContext): Record<string, () => void> {
type OpenSession = {
    slot: Awaited<ReturnType<typeof rt.pool.acquire>>;
    profileId: string;
    lease: number;
  };

type StartedSessionTask = {
    grant?: TaskGrant;
    admission?: TaskAdmissionToken;
  };

type RuntimeRequestBinding = {
    sessionId: string;
    client: OpenSession['slot']['client'];
    lease: number | undefined;
    open?: OpenSession;
    assertBinding: () => void;
  };

interface PromptTurn {
    promptId: string;
    originToken: string;
    taskId?: string;
    admission?: TaskAdmissionToken;
    client: OpenSession['slot']['client'];
    lease: number;
    readyForSettled: boolean;
    terminal: boolean;
    started: boolean;
    retainTask: boolean;
    settled: Promise<void>;
    resolveSettled: () => void;
    queued: Promise<void>;
    releaseQueued: () => void;
  }

type UpdateServiceLike = {
    getAppVersion(): Promise<string>;
    getState(): Promise<UpdateState>;
    checkForUpdate(force?: boolean): Promise<UpdateActionResult>;
    downloadUpdate(opts: { version: string }): Promise<UpdateActionResult>;
    cancelDownload(): Promise<UpdateActionResult>;
    installUpdate(opts: { version: string }): Promise<UpdateActionResult>;
    clearDownloaded(opts: { version: string }): Promise<UpdateActionResult>;
    deferUpdate(): Promise<UpdateActionResult>;
    skipUpdate(opts: { version: string }): Promise<UpdateActionResult>;
    getSettings(): Promise<UpdateSettingsPublic>;
    saveSettings(partial: UpdateSettingsPatch): Promise<UpdateActionResult>;
    resetInstallId(): Promise<UpdateActionResult>;
    whenReady(): Promise<void>;
  };
  const { rt, broker, executionStatePort, isCurrentAdmissionToken, exportAudit, requestExportBindSavePath, connectorActionExecutor, startSessionTask, resolveProjectAccount, emitProjectChanged, hasCurrentWorkflowRun, scheduleIdleRelease, assertOpenBinding, assertCapturedBinding, ensureOpenSession, ensureProcessPipe, importWorkspaceApi, claimItemsFromInput, projectClaimHost, serializedClaim } = ctx;
  return {
    'sparkii:projectImportFromHandoff': () => {
      ipcMain.handle('sparkii:projectImportFromHandoff', async (_event, input: unknown) => {
          const rec = input && typeof input === 'object' ? input as { sessionId?: unknown } : {};
          const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
          if (!sessionId) {
            return { ok: false as const, code: 'INVALID_ARGS' as const, message: '缺少会话 id', retryable: false };
          }
          const resolved = resolveProjectAccount();
          if (resolved.state === 'unconfirmed') {
            return { ok: false as const, code: 'IDENTITY_UNCONFIRMED' as const, message: '当前账号尚未确认，请联网后重试', retryable: true };
          }
          const record = rt.chatSessions.get(sessionId) as { profileId?: string; workspacePath?: string | null } | null;
          const workspacePath = typeof record?.workspacePath === 'string' ? record.workspacePath.trim() : '';
          if (!record || record.profileId !== BID_IMPORT_AGENT || !workspacePath) {
            return { ok: false as const, code: 'NO_HANDOFF' as const, message: '没有可导入的招标交接单', retryable: false };
          }
          try {
            const api = importWorkspaceApi(sessionId);
            const found = await readTenderHandoff({ api: api as never, workspacePath }, sessionId);
            if (!found) {
              return { ok: false as const, code: 'NO_HANDOFF' as const, message: '没有可导入的招标交接单', retryable: false };
            }
            const accountKey = resolved.state === 'confirmed' ? resolved.accountKey : 'local';
            const tender = found.handoff.promptContext.tender as unknown as Record<string, unknown>;
            const snapshot = snapshotFromTender(tender, Date.now());
            const imported = await importTenderHandoff({
              api,
              sessionId,
              workspacePath,
              dir: found.dir,
              handoff: found.handoff,
            }, {
              accountId: accountKey,
              ...(snapshot ? { snapshot } : {}),
            });
            emitProjectChanged({ reason: 'handoff-imported' });
            return {
              ok: true as const,
              projectId: imported.project.id,
              name: imported.project.name,
              savedCount: imported.saved.length,
              residue: imported.residue,
            };
          } catch (error) {
            return {
              ok: false as const,
              code: 'PROJECT_COMMIT_FAILED' as const,
              message: error instanceof Error ? error.message : String(error),
              retryable: true,
            };
          }
        });
    },
    'sparkii:projectClaim': () => {
      ipcMain.handle('sparkii:projectClaim', async (_event, input: unknown) => {
          const items = claimItemsFromInput(input);
          return serializedClaim(() => claimProjects(projectClaimHost, items));
        });
    },
    'sparkii:isolateSession': () => {
      ipcMain.handle('sparkii:isolateSession', async (_event, sessionId: string) => {
          if (!rt.sessionIsolation) return { ok: false, error: { code: 'SESSION_ISOLATION_UNAVAILABLE', message: '会话隔离暂不可用' } };
          return rt.sessionIsolation(sessionId);
        });
    },
    'sparkii:updateWorkflowState': () => {
      ipcMain.handle('sparkii:updateWorkflowState', async (_e, sessionId: string, entry: Record<string, unknown>) => {
          const open = await ensureOpenSession(sessionId);
          const assertBinding = (): void => assertCapturedBinding(sessionId, open, open.slot.client, open.lease);
          assertBinding();
          ensureProcessPipe(open.slot);
          assertBinding();
          const resp = await open.slot.client.send({
            type: 'append_workflow_entry',
            customType: 'workflow_state',
            data: entry,
          });
          assertBinding();
          if (!resp.success) throw new Error(resp.error ?? 'append workflow_state failed');
          if (!hasCurrentWorkflowRun(sessionId)) scheduleIdleRelease(sessionId);
          return { ok: true };
        });
    },
    'sparkii:requestExportReport': () => {
      ipcMain.handle('sparkii:requestExportReport', async (_e, sessionId: string, summary: Record<string, unknown>) => {
          const open = await ensureOpenSession(sessionId);
          assertOpenBinding(sessionId, open);
          ensureProcessPipe(open.slot);
          const safeSummary = { ...(summary ?? {}) };
          delete (safeSummary as Record<string, unknown>).path;
          const capturedForStart = (): void => assertCapturedBinding(sessionId, open, open.slot.client, open.lease);
          let grant: TaskGrant | undefined;
          let admission: TaskAdmissionToken | undefined;
          let revoked = false;
          const revokeOnce = async (): Promise<void> => {
            if (revoked || !grant) return;
            try { await rt.security?.taskLifecycle.revokeTask(grant.taskId, 'runtime-released', admission); revoked = true; }
            catch (e) {
              try { recordError(rt.errors, { message: `revokeTask failed: task=${grant.taskId} error=${String(e)} session=${sessionId}`, source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_REVOKE_FAILED' }); } catch { /* best effort */ }
            }
          };
          const assertBinding = (): void => {
            capturedForStart();
            if (admission) rt.security?.taskLifecycle.assertCurrentAdmission(sessionId, admission);
            if (grant?.taskId) rt.security?.taskLifecycle.assertOwner(sessionId, { taskId: grant.taskId, ...(admission ? { admission } : {}) });
          };
          const emitError = (message: string, extra: Record<string, unknown> = {}) => {
            try { recordError(rt.errors, { message, source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_FAILED', ...extra }); } catch { /* best effort */ }
          };
          const block = (proposalId: string, detail: string) => exportAudit.businessProvenance({ type: 'execution.blocked', proposalId, toolName: 'report.export', sessionId, detail }).catch(() => {});
          const fail = async (code: string, message: string, detail: string, proposalId = '') => {
            emitError(`${code}: ${message}`);
            await block(proposalId, detail);
            await revokeOnce();
            return { ok: false, approved: false, error: { code, message } };
          };
          try {
            let started: { grant?: TaskGrant; admission?: TaskAdmissionToken } = {};
            try {
              started = await startSessionTask(sessionId, open.profileId, true, capturedForStart);
            } catch {
              return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked');
            }
            grant = started.grant;
            admission = started.admission;
            const committed = Boolean(grant?.taskId && admission && isCurrentAdmissionToken(sessionId, toMainAdmissionToken(admission)));
            if (!committed) return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked');
            const toolPres = writeToolPresentation('report.export', safeSummary);
            const safeLines = (toolPres.preview?.lines ?? []).map((line) => safePresentationLine(line)).filter((line): line is string => Boolean(line));
            const summaryLine = safePresentationLine(toolPres.summary, 240) ?? '导出报告';
            const details = safeLines.length > 0 ? safeLines : [summaryLine];
            const presentation = { summary: summaryLine, details };
            const submission = {
              ...connectorWriteProposal('report.export', safeSummary, {
                requestId: randomUUID(), risk: 'write', memoryEligible: null, presentation,
              }),
              auditMode: 'business-proposal' as const,
            };
            const d = await broker.route(submission, {
              sessionId, profileId: open.profileId, taskId: grant!.taskId, proposalTaskId: grant!.taskId,
              admission,
            }, assertBinding);
            assertBinding();
            if (d.code === 'PRIVACY_REDACTED') return await fail('PRIVACY_REDACTED', 'privacy.redacted', 'privacy-redacted', typeof d.proposalId === 'string' ? d.proposalId : '');
            if (d.code === 'TASK_REVOKED') return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', typeof d.proposalId === 'string' ? d.proposalId : '');
            if (!d.approved) {
              const code = d.status === 'expired' ? 'EXPORT_APPROVAL_EXPIRED' : 'EXPORT_DENIED';
              return await fail(code, d.status === 'expired' ? 'approval expired' : 'export denied', d.cancelReason ?? d.status, typeof d.proposalId === 'string' ? d.proposalId : '');
            }
            const pid = d.proposalId;
            if (typeof pid !== 'string' || pid.length === 0) return await fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'approval.invalidated');
            const proposal = rt.gate.get(pid);
            if (!proposal || !rt.gate.isApprovedExecutable(proposal)) return await fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'approval.invalidated', pid);
            if (!connectorActionExecutor) return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', pid);
            const mainAdmission = toMainAdmissionToken(admission!);
            const result = await connectorActionExecutor.executeApprovedExport({
              proposal, action: buildBusinessAction(proposal, grant!), grant: grant!, admission: mainAdmission,
              auditMode: 'business-proposal', audit: exportAudit, state: executionStatePort,
              assertOwner: assertBinding, bindSavePath: requestExportBindSavePath,
            });
            if (!result.ok) {
              await revokeOnce();
              emitError(`report.export failed: ${result.error.code} proposal=${result.canonicalProposalId ?? ''}`);
              return { ok: false, approved: false, error: { code: result.error.code, message: result.error.message } };
            }
            try { assertBinding(); }
            catch (e) {
              emitError(`post-export binding inactive: session=${sessionId} error=${String(e)} proposal=${result.canonicalProposalId} path=${result.path}`);
            }
            try {
              const resp = await open.slot.client.send({
                type: 'append_workflow_entry', customType: 'workflow_state',
                data: { stepId: 'report', action: 'report_exported', at: new Date().toISOString(), ...safeSummary },
              });
              if (!resp.success) throw new Error(resp.error ?? 'append workflow_state failed');
            } catch (e) {
              try { recordError(rt.errors, { message: `append report_exported failed: session=${sessionId} error=${String(e)} proposal=${result.canonicalProposalId} path=${result.path}`, source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_AUDIT_FAILED' }); } catch { /* best effort */ }
            }
            if (!hasCurrentWorkflowRun(sessionId)) scheduleIdleRelease(sessionId);
            return { ok: true, approved: true };
          } catch (error) {
            await revokeOnce();
            throw error;
          }
        });
    },
  };
}
