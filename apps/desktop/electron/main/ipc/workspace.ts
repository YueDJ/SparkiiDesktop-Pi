import { ipcMain, dialog, app, shell } from 'electron';
import { isAbsolute } from 'node:path';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../../preload/api-types.js';
import { allocateAutoWorkspace, assertAgentId, ensureWorkspaceDir } from '../workspace.js';
import { relocateWorkspace, type RelocateResult } from '../workspace-relocation.js';
import { type TaskGrant } from '@sparkii/approval';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';
import { versionOf } from '../artifacts/version.js';

import type { IpcContext } from './context.js';
import { documentsDir } from '../documents-dir.js';

export function createWorkspaceIpcRegistrars(ctx: IpcContext): Record<string, () => void> {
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
  const { rt, getWindow, isProjectJsonPath, sanitizeProjectJsonForRenderer, workspaceFileHandler, workspaceMutationHandler, projectJsonWriteHandler, figurePipeline, artifacts, pipelineAction, win, openSessions, buildSaddle, assertCapturedBinding } = ctx;
  return {
    'sparkii:workspaceRead': () => {
      ipcMain.handle('sparkii:workspaceRead', workspaceFileHandler('read'));
    },
    'sparkii:workspaceReadBytes': () => {
      ipcMain.handle('sparkii:workspaceReadBytes', workspaceFileHandler('readBytes'));
    },
    'sparkii:workspaceWrite': () => {
      ipcMain.handle('sparkii:workspaceWrite', projectJsonWriteHandler('write'));
    },
    'sparkii:workspaceWriteBytes': () => {
      ipcMain.handle('sparkii:workspaceWriteBytes', projectJsonWriteHandler('writeBytes'));
    },
    'sparkii:workspaceList': () => {
      ipcMain.handle('sparkii:workspaceList', workspaceFileHandler('list'));
    },
    'sparkii:workspaceMkdir': () => {
      ipcMain.handle('sparkii:workspaceMkdir', workspaceFileHandler('mkdir'));
    },
    'sparkii:workspaceDelete': () => {
      ipcMain.handle('sparkii:workspaceDelete', workspaceMutationHandler('delete'));
    },
    'sparkii:workspaceRename': () => {
      ipcMain.handle('sparkii:workspaceRename', workspaceMutationHandler('rename'));
    },
    'sparkii:workspaceMove': () => {
      ipcMain.handle('sparkii:workspaceMove', workspaceMutationHandler('move'));
    },
    'sparkii:artifactsVersions': () => {
      ipcMain.handle('sparkii:artifactsVersions', async (_e, req: { sessionId?: unknown; paths?: unknown }) => {
          const sessionId = String(req?.sessionId ?? '');
          const paths = Array.isArray(req?.paths) ? req.paths.map((path) => String(path ?? '')) : [];
          if (!sessionId) return {};
          return artifacts.versions(sessionId, paths);
        });
    },
    'sparkii:artifactsSnapshot': () => {
      ipcMain.handle('sparkii:artifactsSnapshot', async (_e, req: { sessionId?: unknown; paths?: unknown }) => {
          const sessionId = String(req?.sessionId ?? '');
          const paths = Array.isArray(req?.paths) ? req.paths.map((path) => String(path ?? '')) : [];
          if (!sessionId) return {};
          const snapshot = await artifacts.snapshot(sessionId, paths);
          for (const [path, entry] of Object.entries(snapshot)) {
            if (!isProjectJsonPath(path) || typeof entry.text !== 'string') continue;
            const sanitized = sanitizeProjectJsonForRenderer(entry.text);
            if (sanitized !== entry.text) snapshot[path] = { text: sanitized, version: versionOf(sanitized) };
          }
          return snapshot;
        });
    },
    'sparkii:artifactsResolveWorkspace': () => {
      ipcMain.handle('sparkii:artifactsResolveWorkspace', async (_e, req: { sessionId?: unknown }) => {
          const sessionId = String(req?.sessionId ?? '');
          if (!sessionId) return null;
          return artifacts.resolveWorkspace(sessionId);
        });
    },
    'sparkii:figureRetry': () => {
      ipcMain.handle('sparkii:figureRetry', async (_e, req: { sessionId?: unknown; name?: unknown }) =>
          pipelineAction(req, (input) => figurePipeline!.retry({ workspaceId: input.workspaceId, name: input.name }), '重试失败'));
    },
    'sparkii:figureKeepManual': () => {
      ipcMain.handle('sparkii:figureKeepManual', async (_e, req: { sessionId?: unknown; name?: unknown }) =>
          pipelineAction(req, (input) => figurePipeline!.keepManual({ workspaceId: input.workspaceId, name: input.name }), '保留人工图失败'));
    },
    'sparkii:figureRedraw': () => {
      ipcMain.handle('sparkii:figureRedraw', async (_e, req: { sessionId?: unknown; name?: unknown; token?: unknown }) =>
          pipelineAction(req, (input) => figurePipeline!.acceptRedraw(input), '重绘失败'));
    },
    'sparkii:figureReconcile': () => {
      ipcMain.handle('sparkii:figureReconcile', async (_e, req: { sessionId?: unknown }) => {
          const sessionId = String(req?.sessionId ?? '');
          if (!sessionId) return { ok: false, reason: '缺少会话' };
          if (!figurePipeline) return { ok: false, reason: '图管线未就绪' };
          const resolved = await artifacts.resolveWorkspace(sessionId);
          if (!resolved?.workspaceId) return { ok: false, reason: '工作区未就绪' };
          try {
            await figurePipeline.reconcile(resolved.workspaceId);
            return { ok: true, figures: figurePipeline.snapshot(resolved.workspaceId) };
          } catch (error) {
            return { ok: false, reason: error instanceof Error ? error.message : '重新检查失败' };
          }
        });
    },
    'sparkii:relocateWorkspace': () => {
      ipcMain.handle('sparkii:relocateWorkspace', async (
          _e,
          sessionId: string,
          newPath: string,
        ): Promise<RelocateResult> => {
          const security = rt.security;
          if (!security) {
            return { ok: false, code: 'ADMISSION_FAILED', reason: 'security layer unavailable' };
          }
          const capturedOpen = openSessions.get(sessionId);
          const capturedBinding = rt.pool.getBinding(sessionId);
          const capturedClient = capturedOpen?.slot.client ?? capturedBinding?.client;
          const capturedLease = capturedOpen?.lease ?? capturedBinding?.lease;
          const assertBinding = (): void => assertCapturedBinding(sessionId, capturedOpen, capturedClient, capturedLease);
          assertBinding();
          const result = await relocateWorkspace(
            { sessionId: String(sessionId ?? ''), newPath: String(newPath ?? ''), workspaceKind: 'user' },
            {
              getSession: (id) => rt.chatSessions.get(id),
              sessionsByWorkspace: (wp) => {
                assertBinding();
                return rt.chatSessions.list().filter((r) => r.workspacePath === wp)
                  .map((r) => ({ id: r.id, profileId: r.profileId, open: openSessions.has(r.id) }));
              },
              updateWorkspacePathInTransaction: (oldPath, nextPath, kind) => {
                assertBinding();
                rt.chatSessions.updateWorkspacePathInTransaction(oldPath, nextPath, kind);
              },
              isIdle: (id) => security ? security.taskLifecycle.active(id) === undefined : true,
              configureSession: async (id, profileId) => {
                assertBinding();
                if (!capturedOpen) return;
                const resp = await capturedOpen.slot.client.send({
                  type: 'configure_session',
                  saddle: buildSaddle(profileId, id),
                });
                assertBinding();
                if (!resp.success) throw new Error(resp.error ?? 'configure_session failed');
              },
              pathProbe: security.pathProbe,
              protectedRoots: security.protectedRoots,
              audit: (event) => rt.audit.append(event as never),
              actor: rt.subject?.userId ?? 'agent',
            },
          );
          if (result.ok) {
            assertBinding();
            // 跨窗口状态同步：其他窗口的 activeProject.workspacePath 仍是旧值，
            // 需强制 refreshProjects，否则后续 writeProject 会把旧路径写回。
            getWindow()?.webContents.send('sparkii:event:workspace-relocated', {
              sessionId,
              workspacePath: result.workspacePath,
            });
          }
          return result;
        });
    },
    'sparkii:allocateAutoWorkspace': () => {
      ipcMain.handle('sparkii:allocateAutoWorkspace', (_e, agentId: string) => {
          assertAgentId(agentId);
          if (!rt.agents.has(agentId) && !rt.profiles.has(agentId)) throw new Error('unknown agent');
          return { workspacePath: allocateAutoWorkspace(documentsDir(), agentId).workspacePath };
        });
    },
    'sparkii:chooseWorkspace': () => {
      ipcMain.handle('sparkii:chooseWorkspace', async (_e, opts?: { defaultPath?: string }) => {
          const defaultPath = String(opts?.defaultPath ?? '').trim();
          const dialogOpts: { properties: ['openDirectory']; defaultPath?: string } = { properties: ['openDirectory'] };
          const win = getWindow();
          if (!win) return {};
          if (defaultPath && isAbsolute(defaultPath)) {
            await ensureWorkspaceDir(defaultPath);
            dialogOpts.defaultPath = defaultPath;
          }
          const result = await dialog.showOpenDialog(win, dialogOpts);
          return result.canceled ? {} : { path: result.filePaths[0] };
        });
    },
    'sparkii:openWorkspace': () => {
      ipcMain.handle('sparkii:openWorkspace', async (_e, path?: string) => {
          const target = String(path ?? '').trim();
          if (!target || !isAbsolute(target)) return { ok: false };
          await ensureWorkspaceDir(target);
          const error = await shell.openPath(target);
          return error ? { ok: false, error } : { ok: true };
        });
    },
  };
}
