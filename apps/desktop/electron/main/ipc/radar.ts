import { ipcMain } from 'electron';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../../preload/api-types.js';
import { BID_IMPORT_ACTION, BID_IMPORT_AGENT, BID_IMPORT_SERVICE } from '../bid-import.js';
import { projectScopeIdForAccount } from '../tender-radar-account.js';
import { type TaskGrant } from '@sparkii/approval';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';
import { effectiveAccountId } from '../../../shared/bid-project/project-store.js';

import type { IpcContext } from './context.js';

export function createRadarIpcRegistrars(ctx: IpcContext): Record<string, () => void> {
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
  const { rt, principalFor, ownerFor, resolveProjectTitles, resolveProjectAccount, currentProjectAccountKey, bidImporter, importIdentityUnconfirmed } = ctx;
  return {
    'sparkii:bidImportTender': () => {
      ipcMain.handle('sparkii:bidImportTender', async (event, request: {
          agentId?: string; targetTenderId?: string; source?: 'renderer' | 'tool'; force?: boolean; opportunityId?: string;
        }) => {
          const principal = principalFor(event);
          if (!principal || !rt.externalServices) {
            return { ok: false, code: 'PLATFORM_OFFLINE', message: '平台服务不可用。', retryable: true };
          }
          const identityBlocked = importIdentityUnconfirmed();
          if (identityBlocked) return identityBlocked;
          const rawTargetId = typeof request?.targetTenderId === 'string' ? request.targetTenderId.trim() : '';
          const rawOpportunityId = typeof request?.opportunityId === 'string' ? request.opportunityId.trim() : '';
          if (rawOpportunityId && ((rawOpportunityId === rawTargetId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(rawOpportunityId))) {
            return { ok: false, code: 'INVALID_ARGS', message: '机会 id 不能作为公告 id 导入', retryable: false };
          }
          return bidImporter.importTender({
            agentId: typeof request?.agentId === 'string' ? request.agentId : BID_IMPORT_AGENT,
            targetTenderId: typeof request?.targetTenderId === 'string' ? request.targetTenderId : '',
            source: request?.source === 'tool' ? 'tool' : 'renderer',
            owner: ownerFor(principal),
            serviceId: BID_IMPORT_SERVICE,
            action: BID_IMPORT_ACTION,
            // P2 additive: opportunityId only (never used as targetTenderId).
            ...(rawOpportunityId ? { opportunityId: rawOpportunityId } : {}),
            // F4 的「新建一份」：显式新建第二份（判重只看最新一份，旧的不删）。
            ...(request?.force === true ? { force: true } : {}),
          });
        });
    },
    'sparkii:bidImportLookup': () => {
      ipcMain.handle('sparkii:bidImportLookup', async (_event, agentId: string, targetTenderId: string) => {
          if (typeof agentId !== 'string' || !agentId || !rt.agents.has(agentId)) return null;
          const target = typeof targetTenderId === 'string' ? targetTenderId.trim() : '';
          if (!target) return null;
          try {
            // 会话行来自会话表（`list()` 已脱敏）：id 与渲染层手里的那个一致，
            // `openAgentSession` / fenced 读都接受它；`profileId` 决定只看这个智能体的项目。
            const accountKey = currentProjectAccountKey();
            if (!accountKey) return null;
            const rows = rt.chatSessions.list()
              .filter((record) => record.profileId === agentId)
              .map((record) => ({ id: record.id, workspacePath: record.workspacePath }));
            const hit = await resolveProjectTitles.findLatestBySource(
              rows,
              (source) => source.kind === 'tender-radar'
                && source.targetTenderId === target
                && effectiveAccountId({ accountId: source.accountId }) === accountKey,
            );
            if (!hit) return null;
            const snapshot = hit.source?.snapshot;
            return {
              sessionId: hit.sessionId,
              ...(hit.name ? { projectName: hit.name } : {}),
              ...(hit.status ? { status: hit.status } : {}),
              ...(hit.importedAt ? { importedAt: hit.importedAt } : {}),
              ...(snapshot ? { snapshot } : {}),
            };
          } catch {
            return null;
          }
        });
    },
    'sparkii:bidImportLookupBatch': () => {
      ipcMain.handle('sparkii:bidImportLookupBatch', async (_event, agentId: string, targetTenderIds: string[]) => {
          if (typeof agentId !== 'string' || !agentId || !rt.agents.has(agentId)) return {};
          if (!Array.isArray(targetTenderIds)) return {};
          const targets: string[] = [];
          for (const value of targetTenderIds) {
            const target = typeof value === 'string' ? value.trim() : '';
            if (target && !targets.includes(target)) targets.push(target);
            // 上限与列表的加载上限同量级：超出就截断（不扫 500 条以外的商机）。
            if (targets.length >= 500) break;
          }
          if (targets.length === 0) return {};
          try {
            const accountKey = currentProjectAccountKey();
            if (!accountKey) return {};
            const rows = rt.chatSessions.list()
              .filter((record) => record.profileId === agentId)
              .map((record) => ({ id: record.id, workspacePath: record.workspacePath }));
            const hits = await resolveProjectTitles.findLatestBySourceBatch(rows, targets, {
              accept: (source) => source.kind === 'tender-radar'
                && effectiveAccountId({ accountId: source.accountId }) === accountKey,
            });
            const result: Record<string, { sessionId: string; projectName?: string; status?: string; importedAt?: number; snapshot?: unknown }> = {};
            for (const [target, hit] of hits) {
              const snapshot = hit.source?.snapshot;
              result[target] = {
                sessionId: hit.sessionId,
                ...(hit.name ? { projectName: hit.name } : {}),
                ...(hit.status ? { status: hit.status } : {}),
                ...(hit.importedAt ? { importedAt: hit.importedAt } : {}),
                ...(snapshot ? { snapshot } : {}),
              };
            }
            return result;
          } catch {
            return {};
          }
        });
    },
    'sparkii:projectAccount': () => {
      ipcMain.handle('sparkii:projectAccount', () => {
          const resolved = resolveProjectAccount();
          if (resolved.state === 'unconfirmed') return { state: 'unconfirmed' };
          const email = (rt.platform as { status?: () => { email?: string } } | undefined)?.status?.()?.email;
          return {
            state: resolved.state,
            scopeId: projectScopeIdForAccount(resolved.accountKey ?? 'local'),
            ...(typeof email === 'string' && email ? { email } : {}),
          };
        });
    },
    'sparkii:projectOwnership': () => {
      ipcMain.handle('sparkii:projectOwnership', async () => {
          const resolved = resolveProjectAccount();
          if (resolved.state === 'unconfirmed') return { state: 'unconfirmed', ownership: {} };
          const accountKey = resolved.accountKey ?? 'local';
          const scopeId = projectScopeIdForAccount(accountKey);
          const rows = rt.chatSessions.list()
            .filter((record) => record.profileId === BID_IMPORT_AGENT)
            .map((record) => ({ id: record.id, workspacePath: record.workspacePath }));
          const ownership = await resolveProjectTitles.classifyOwnership(rows, (source) => {
            if (!source || source.kind !== 'tender-radar') return 'manual';
            const owner = effectiveAccountId({ accountId: source.accountId });
            if (resolved.state === 'local') return owner === 'local' ? 'current' : 'foreign';
            if (owner === accountKey) return 'current';
            if (owner === 'local') return 'unclaimed';
            return 'foreign';
          });
          return { state: resolved.state, scopeId, ownership };
        });
    },
  };
}
