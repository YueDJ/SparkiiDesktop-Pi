import { ipcMain, dialog, app } from 'electron';
import { basename, extname } from 'node:path';
import { getDocumentParseSupervisor } from '../document-parse-supervisor.js';
import { DOCUMENT_PARSE_NOT_READY, ensureDocumentParse, needsDocumentParse } from '../document-parse-layout.js';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../../preload/api-types.js';
import { saveDocumentParseSettings } from '../document-parse-settings.js';
import { DOWNLOAD_UNREACHABLE, downloadDocumentParseModule, importDocumentParseModule, listDocumentParseModules } from '../document-parse-modules.js';
import type { ChooseDocumentOptions } from '../../preload/api-types.js';
import { DEFAULT_CHOOSE_EXTENSIONS, grantDocumentPath, grantDocumentPathFromDrop, readGrantedDocumentBytes } from '../document-bytes.js';
import { documentErrorMessage } from '../../../shared/contract-review/document-errors.js';
import { type TaskGrant } from '@sparkii/approval';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';

import type { IpcContext } from './context.js';

export function createDocumentIpcRegistrars(ctx: IpcContext): Record<string, () => void> {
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
  const { rt, getWindow, logger, sessionDocumentAccess, isTrustedAppInvoke, win, logDocumentReadFailure, parseDocumentPreviewFor, parseSessionInputs } = ctx;
  return {
    'sparkii:getDocumentParse': () => {
      ipcMain.handle('sparkii:getDocumentParse', () => getDocumentParseSupervisor().snapshot());
    },
    'sparkii:stopDocumentParse': () => {
      ipcMain.handle('sparkii:stopDocumentParse', () => getDocumentParseSupervisor().stopCurrent());
    },
    'sparkii:releaseDocumentParse': () => {
      ipcMain.handle('sparkii:releaseDocumentParse', () => getDocumentParseSupervisor().release());
    },
    'sparkii:cancelDocumentParseLoad': () => {
      ipcMain.handle('sparkii:cancelDocumentParseLoad', () => getDocumentParseSupervisor().stopCurrent());
    },
    'sparkii:saveDocumentParseSettings': () => {
      ipcMain.handle('sparkii:saveDocumentParseSettings', async (_e, partial: { idleMinutes?: number; keepResident?: boolean } = {}) => {
          const next = await saveDocumentParseSettings(rt.dataDir, {
            idleMinutes: partial.idleMinutes,
            keepResident: partial.keepResident,
          });
          const supervisor = getDocumentParseSupervisor();
          supervisor.setIdleMinutes(next.idleMinutes);
          supervisor.setKeepResident(next.keepResident);
          supervisor.clearCircuit();
          return { ok: true };
        });
    },
    'sparkii:retryDocumentParse': () => {
      ipcMain.handle('sparkii:retryDocumentParse', async () => {
          getDocumentParseSupervisor().clearCircuit();
          return { ok: true };
        });
    },
    'sparkii:listDocumentParseModules': () => {
      ipcMain.handle('sparkii:listDocumentParseModules', () => listDocumentParseModules({ resourcesPath: process.resourcesPath }));
    },
    'sparkii:importDocumentParseModule': () => {
      ipcMain.handle('sparkii:importDocumentParseModule', async (_e, path?: string) => {
          let filePath = typeof path === 'string' && path.trim() ? path : '';
          if (!filePath) {
            const win = getWindow();
            const result = win
              ? await dialog.showOpenDialog(win, { properties: ['openFile', 'openDirectory'] })
              : { canceled: true, filePaths: [] as string[] };
            if (result.canceled || !result.filePaths[0]) return { ok: false };
            filePath = result.filePaths[0];
          }
          try {
            await ensureDocumentParse(process.env, { resourcesPath: process.resourcesPath });
            if (needsDocumentParse(process.env)) throw new Error(DOCUMENT_PARSE_NOT_READY);
            await importDocumentParseModule(filePath, { resourcesPath: process.resourcesPath });
            return { ok: true };
          } catch (e) {
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        });
    },
    'sparkii:downloadDocumentParseModule': () => {
      ipcMain.handle('sparkii:downloadDocumentParseModule', async (_e, id: string) => {
          try {
            await ensureDocumentParse(process.env, { resourcesPath: process.resourcesPath });
            if (needsDocumentParse(process.env)) throw new Error(DOCUMENT_PARSE_NOT_READY);
            await downloadDocumentParseModule(String(id ?? ''), { resourcesPath: process.resourcesPath });
            return { ok: true };
          } catch {
            return { ok: false, error: DOWNLOAD_UNREACHABLE };
          }
        });
    },
    'sparkii:chooseDocument': () => {
      ipcMain.handle('sparkii:chooseDocument', async (_e, opts?: ChooseDocumentOptions) => {
          if (!app.isPackaged && process.env.SPARKII_E2E_DOCUMENT) {
            grantDocumentPath(process.env.SPARKII_E2E_DOCUMENT, 'chooser');
            return { path: process.env.SPARKII_E2E_DOCUMENT };
          }
          const extensions = Array.isArray(opts?.extensions) && opts.extensions.length
            ? opts.extensions.map((ext) => ext.replace(/^\./, '').toLowerCase())
            : [...DEFAULT_CHOOSE_EXTENSIONS];
          const win = getWindow();
          const result = win
            ? await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: '文档', extensions }] })
            : { canceled: true, filePaths: [] as string[] };
          if (result.canceled || !result.filePaths[0]) return {};
          grantDocumentPath(result.filePaths[0], 'chooser');
          return { path: result.filePaths[0] };
        });
    },
    'sparkii:grantDroppedDocument': () => {
      ipcMain.handle('sparkii:grantDroppedDocument', async (event, rawPath: unknown) => {
          const path = typeof rawPath === 'string' ? rawPath : '';
          if (!isTrustedAppInvoke(event)) {
            try {
              void logger.log({
                level: 'warn',
                msg: 'document path grant failed',
                ctx: { code: 'DOCUMENT_DENIED', source: 'drop', errorCode: 'UNTRUSTED_SENDER' },
              });
            } catch { /* best-effort */ }
            return {
              ok: false,
              error: {
                code: 'DOCUMENT_DENIED',
                message: documentErrorMessage('DOCUMENT_DENIED') ?? '没有权限读取该合同文档',
              },
            };
          }
          const result = await grantDocumentPathFromDrop(path);
          if (result.ok) {
            try {
              const fileName = basename(result.path);
              void logger.log({
                level: 'info',
                msg: 'document path granted',
                ctx: { fileName, extension: extname(fileName).toLowerCase() || 'none', source: 'drop' },
              });
            } catch { /* best-effort */ }
          } else {
            try {
              const fileName = basename(path.trim()) || 'unknown';
              void logger.log({
                level: 'warn',
                msg: 'document path grant failed',
                ctx: {
                  code: result.error.code,
                  fileName,
                  extension: extname(fileName).toLowerCase() || 'none',
                  source: 'drop',
                  ...(result.error.fsCode ? { errorCode: result.error.fsCode } : {}),
                  ...(typeof result.error.errno === 'number' ? { errno: result.error.errno } : {}),
                },
              });
            } catch { /* best-effort */ }
          }
          return result;
        });
    },
    'sparkii:readDocumentBytes': () => {
      ipcMain.handle('sparkii:readDocumentBytes', async (_e, path: string, sessionId?: string | null) => {
          const rec = sessionId ? rt.chatSessions.get(sessionId) : null;
          const access = {
            inputs: parseSessionInputs(rec?.inputs),
            workspacePath: rec?.workspacePath ?? null,
          };
          let result = await readGrantedDocumentBytes(String(path ?? ''), access);
          if ('error' in result && result.error === 'denied' && sessionId && rec?.profileId === 'contract-review'
            && sessionDocumentAccess.reauthorize(sessionId, String(path ?? ''))) {
            result = await readGrantedDocumentBytes(String(path ?? ''), access);
          }
          if ('error' in result) {
            logDocumentReadFailure(String(path ?? ''), result);
          } else if (sessionId) {
            sessionDocumentAccess.remember(sessionId, String(path ?? ''));
          }
          return result;
        });
    },
    'sparkii:parseDocumentPreview': () => {
      ipcMain.handle(
          'sparkii:parseDocumentPreview',
          (_e, path: string, sessionId?: string | null, includeStructure?: boolean) =>
            parseDocumentPreviewFor(path, sessionId, includeStructure === true),
        );
    },
  };
}
