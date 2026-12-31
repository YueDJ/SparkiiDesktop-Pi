import { app, dialog, ipcMain, shell } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { IpcContext } from './context.js';
import { documentsDir } from '../documents-dir.js';
import { loadSettings } from '../settings.js';
import { recordErrorSafe } from '../error-store.js';
import { collectDiagnosticsSnapshot } from '../diagnostics/diagnostics-snapshot.js';
import { DiagnosticsExportService } from '../diagnostics/diagnostics-export-service.js';
import { recoverPendingReplace, sweepStaleStaging } from '../diagnostics/bundle-writer.js';
import { hasUpdateService, getUpdateService } from '../update/service.js';
import { DiagnosticsSourceError } from '../diagnostics/source-errors.js';
import { isValidSessionId } from '../../../shared/diagnostics/schema.mjs';

const services = new WeakMap<object, DiagnosticsExportService>();

function getService(ctx: IpcContext): DiagnosticsExportService {
  const key = ctx.rt as object;
  const existing = services.get(key);
  if (existing) return existing;
  const rt = ctx.rt;
  try { recoverPendingReplace(rt.dataDir); } catch { /* startup recovery is best effort */ }
  try { sweepStaleStaging(rt.dataDir); } catch { /* startup sweep only cleans own dead staging */ }
  const service = new DiagnosticsExportService({
    dataDir: rt.dataDir,
    logsDir: join(rt.dataDir, 'logs'),
    errorsDbPath: join(rt.dataDir, 'errors.db'),
    auditDbPath: join(rt.dataDir, 'audit.db'),
    piAgentDir: rt.piAgentDir ?? join(rt.dataDir, 'pi-agent'),
    getSnapshot: () => collectDiagnosticsSnapshot({
      dataDir: rt.dataDir,
      appVersion: typeof app?.getVersion === 'function' ? app.getVersion() : rt.appVersion,
      appLocale: typeof app?.getLocale === 'function' ? app.getLocale() : undefined,
      errorsDbPath: join(rt.dataDir, 'errors.db'),
      auditDbPath: join(rt.dataDir, 'audit.db'),
      runtimeEnv: process.env,
      platform: rt.platform,
      knowledgeScrub: rt.knowledgeScrub ?? null,
      updateService: hasUpdateService() ? getUpdateService() : null,
      logger: ctx.logger as never,
      errors: rt.errors as never,
      audit: rt.audit as never,
      memory: rt.memory ?? null,
      settings: async () => (await loadSettings(rt.dataDir).catch(() => ({}))) as unknown as Record<string, unknown>,
    }),
    listSessions: () => {
      try {
        const rows = typeof rt.chatSessions?.list === 'function' ? rt.chatSessions.list() : [];
        return rows
          .filter((row) => isValidSessionId(row.id) && Number.isFinite(row.updatedAt))
          .map((row) => ({ sessionId: row.id, updatedAt: row.updatedAt }));
      } catch {
        return [];
      }
    },
    resolveSessionFile: (sessionId) => {
      try {
        const filePath = typeof rt.chatSessions?.rawPiSessionFile === 'function'
          ? rt.chatSessions.rawPiSessionFile(sessionId, true)
          : undefined;
        if (!filePath || !existsSync(filePath)) {
          return { error: { code: 'DIAG_SESSION_NOT_FOUND', message: '所选会话不存在或不可读取' } };
        }
        return { filePath };
      } catch {
        return { error: { code: 'DIAG_SESSION_NOT_FOUND', message: '所选会话不存在或不可读取' } };
      }
    },
    showSaveDialog: async (defaultName: string) => {
      let defaultDir = '';
      try { defaultDir = documentsDir(); } catch { defaultDir = ''; }
      const options: import('electron').SaveDialogOptions = {
        title: '保存诊断包',
        defaultPath: defaultDir ? join(defaultDir, defaultName) : defaultName,
        filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
        properties: ['createDirectory'],
      };
      const win = ctx.getWindow();
      const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return { canceled: true };
      const filePath = /\.zip$/i.test(result.filePath) ? result.filePath : `${result.filePath}.zip`;
      return { canceled: false, filePath };
    },
    audit: rt.audit as never,
    showInFolder: (filePath) => { try { shell.showItemInFolder(filePath); } catch { /* best effort */ } },
    recordErrorSafe: (input) => recordErrorSafe(rt.errors, input),
    recovery: async () => { try { recoverPendingReplace(rt.dataDir, { backupDirs: service.knownSaveDirsSnapshot() }); } catch { /* ignore */ } },
  });
  services.set(key, service);
  return service;
}

function recentLogsGate(rt: IpcContext['rt'], logger: IpcContext['logger']): { code: string; message: string } | null {
  const privacyFailure = { code: 'DIAG_PRIVACY_VERIFY_FAILED', message: '日志处于隐私恢复待处理状态' };
  try {
    const health = typeof (logger as unknown as { privacyHealth?: () => unknown })?.privacyHealth === 'function'
      ? (logger as unknown as { privacyHealth: () => { ok?: boolean; pending?: boolean; blocking?: boolean } }).privacyHealth()
      : null;
    if (health && (health.ok === false || health.pending === true || health.blocking === true)) return privacyFailure;
    if (typeof (logger as unknown as { hasPendingScrub?: () => boolean })?.hasPendingScrub === 'function'
      && (logger as unknown as { hasPendingScrub: () => boolean }).hasPendingScrub()) return privacyFailure;
    if (typeof (logger as unknown as { hasBlockingPrivacyCorruption?: () => boolean })?.hasBlockingPrivacyCorruption === 'function'
      && (logger as unknown as { hasBlockingPrivacyCorruption: () => boolean }).hasBlockingPrivacyCorruption()) return privacyFailure;
    const errors = rt.errors as unknown as { hasPendingScrub?: () => boolean; hasBlockingPrivacyCorruption?: () => boolean } | undefined;
    if (errors?.hasPendingScrub?.() || errors?.hasBlockingPrivacyCorruption?.()) return privacyFailure;
    const audit = rt.audit as unknown as { hasPendingBackfill?: () => boolean; hasBlockingPrivacyCorruption?: () => boolean } | undefined;
    if (audit?.hasPendingBackfill?.() || audit?.hasBlockingPrivacyCorruption?.()) return privacyFailure;
    const memory = rt.memory as unknown as { privacyHealthSnapshot?: () => { privacyRecoveryFailed?: boolean } } | undefined;
    if (memory?.privacyHealthSnapshot?.().privacyRecoveryFailed === true) return privacyFailure;
  } catch {
    return privacyFailure;
  }
  return null;
}

export function createDiagnosticsIpcRegistrars(ctx: IpcContext): Record<string, () => void> {
  return {
    'sparkii:recentLogs': () => {
      ipcMain.handle('sparkii:recentLogs', async (_e, opts?: unknown) => {
        try {
          const raw = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts as Record<string, unknown> : {};
          const limitRaw = typeof raw.limit === 'number' && Number.isFinite(raw.limit)
            ? Math.min(200, Math.max(1, Math.floor(raw.limit))) : undefined;
          const from = typeof raw.from === 'number' && Number.isFinite(raw.from) ? raw.from : undefined;
          const to = typeof raw.to === 'number' && Number.isFinite(raw.to) ? raw.to : undefined;
          const gate = recentLogsGate(ctx.rt, ctx.logger);
          if (gate) return { ok: false, ...gate };
          return await ctx.logger.recentLogs({ ...(limitRaw !== undefined ? { limit: limitRaw } : {}), ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) });
        } catch (error) {
          return {
            ok: false,
            code: error instanceof DiagnosticsSourceError ? error.code : 'DIAG_ERROR_STORE_UNAVAILABLE',
            message: '日志暂时不可读取',
          };
        }
      });
    },
    'sparkii:diagnosticsPreview': () => {
      ipcMain.handle('sparkii:diagnosticsPreview', async (_e, request: unknown) => {
        const service = getService(ctx);
        return await service.preview(request);
      });
    },
    'sparkii:diagnosticsListSessions': () => {
      ipcMain.handle('sparkii:diagnosticsListSessions', () => {
        return getService(ctx).listSessions();
      });
    },
    'sparkii:diagnosticsExport': () => {
      ipcMain.handle('sparkii:diagnosticsExport', async (_e, input: unknown) => {
        return await getService(ctx).export(input);
      });
    },
    'sparkii:listDiagnosticsExports': () => {
      ipcMain.handle('sparkii:listDiagnosticsExports', async () => {
        return await getService(ctx).listExports(5);
      });
    },
    'sparkii:showDiagnosticsInFolder': () => {
      ipcMain.handle('sparkii:showDiagnosticsInFolder', (_e, input: unknown) => {
        const rec = input && typeof input === 'object' ? input as { bundleId?: unknown } : {};
        return getService(ctx).showDiagnosticsInFolder(rec.bundleId);
      });
    },
  };
}
