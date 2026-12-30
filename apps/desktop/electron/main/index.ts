import { app, BrowserWindow, Menu, nativeImage, nativeTheme, net, powerMonitor, shell } from 'electron';
import { sparkiiDark, sparkiiLight } from '@sparkii/theme';
import { mkdirSync, readdirSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assemble, schedulePrivacyRecovery, type Runtime } from './runtime.js';import { registerIpc } from './ipc.js';
import { startRadarNetworkRecovery } from './radar-network-recovery.js';
import { createAppWindowOptions, createSplashWindowOptions, lockSplashNavigation } from './boot-window.js';
import { KnowledgeScrubber } from './knowledge-scrub.js';
import { MaintenanceScheduler, yieldToMain } from './maintenance/scheduler.js';
import { recordError } from './error-store.js';
import { installDocumentParseQuitHook } from './document-parse-quit.js';
import { getDocumentParseSupervisor } from './document-parse-supervisor.js';
import { Logger, markFirstPaint } from './logger.js';
import { attachRecovery } from './recovery.js';
import { sweepAttachmentTemp } from './open-attachment.js';
import { defaultDataDir } from './paths.js';
import { loadSettings, updateSettings } from './settings.js';
import {
  ensurePortableGit,
  ensureSearchTools,
  runtimeArchivePath,
  runtimeToolsPath,
  verifyRuntime,
} from './runtime-provision.js';
import { initUpdateService, type UpdateDeps, type UpdateService } from './update/service.js';
import { snapshotDataDir } from './update/installer.js';
import { pruneExpiredWorkspaceBackups } from './security/workspace-backup.js';
import type { AppSettingsLike } from './update/config.js';
import type { LoggerLike } from './update/types.js';
import {
  createShutdownController, createShutdownHooks, createSeqMirror, createUpdateAuditSink,
  createUpdateQuitGuard, resolveUpdateHmacKey, startUpdateScheduling, type SchedulingHandle,
} from './update-bootstrap.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let rt: Runtime;
let win: BrowserWindow | null = null;
let splashWin: BrowserWindow | null = null;
/** §7.7 步骤 1：更新退出专用标志。before-quit 钩子据此放行，不再 preventDefault。 */
const isUpdating: { value: boolean } = { value: false };
let updateService: UpdateService | null = null;
let updateScheduling: SchedulingHandle | null = null;
let appQuitting = false;
const maintenanceScheduler = new MaintenanceScheduler();

/** 与渲染进程 shell/theme.ts 共用的唯一存储键；主进程不再维护第二份主题状态。 */
const THEME_STORAGE_KEY = 'sparkii-theme';

/**
 * BrowserWindow 的底色要在窗口显示前就跟渲染进程一致，否则深色启动会先闪一帧浅色。
 * 主题选择只在渲染进程的 localStorage['sparkii-theme'] 里，所以窗口先隐藏加载，
 * 读到该键后再定底色并显示；读不到（首次启动 / 存储不可用）就保持浅色兜底。
 */
async function applyWindowBackground(target: BrowserWindow): Promise<void> {
  let saved: unknown = null;
  try {
    saved = await target.webContents.executeJavaScript(
      `localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)})`,
      true,
    );
  } catch {
    saved = null;
  }
  const dark = saved === 'dark' || (saved === 'system' && nativeTheme.shouldUseDarkColors);
  try {
    target.setBackgroundColor(dark ? sparkiiDark.color.bg : sparkiiLight.color.bg);
  } catch {
    /* 窗口已销毁时无需再改底色 */
  }
}

function resolveWindowIcon() {
  const candidates = [
    join(__dirname, '../../build/icon.png'),
    join(__dirname, '../../dist/icon-512.png'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return nativeImage.createFromBuffer(readFileSync(p));
      } catch {
        /* keep looking */
      }
    }
  }
  return undefined;
}

/**
 * §7.7 单实例锁：必须在 app.whenReady() 之前申请。
 * 拿不到锁直接 app.exit(0)——不走 before-quit，避免第二实例把首实例的库/进程拖进关机协议。
 */
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    // 窗口可能已被关掉（应用仍活着）：对已销毁的 BrowserWindow 调 isMinimized/focus 会抛。
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
}

/**
 * 审计库维护：一次性历史降噪 + 90 天/5 万行归档。
 *
 * 为什么必须放在启动后的空闲期而不是审计页打开路径上：
 *   - 历史降噪要把 7.8 万条读事件折成近 2 千条（一次性写放大）；
 *   - 归档要把旧行搬到 audit-archive-YYYY-MM.db（磁盘写）；
 * 这两件事放进“打开审计”就等于用打开页面的时间去换后台维护，测出来的卡顿又回来了。
 * `SPARKII_AUDIT_RETENTION=off` 可整体跳过（例如审计取证期间不希望数据库变化）。
 */
function scheduleAuditMaintenance(runtime: Runtime, logger: Logger): void {
  if ((process.env.SPARKII_AUDIT_RETENTION ?? '').toLowerCase() === 'off') {
    void logger.log({ level: 'info', msg: 'audit maintenance skipped (SPARKII_AUDIT_RETENTION=off)' });
    return;
  }
  // P1-4: post-first-paint cooperative task (serial with other maintenance); abort-friendly.
  void maintenanceScheduler.schedule('audit-maintenance', async ({ signal }) => {
    try {
      const coalesced = await runtime.audit.compactReadHistory();
      if (coalesced) {
        void logger.log({ level: 'info', msg: 'audit history coalesced', ctx: { ...coalesced } });
      }
      if (signal.aborted) return;
      await yieldToMain();
      const archived = await runtime.audit.archive();
      if (archived.archived > 0) {
        void logger.log({
          level: 'info',
          msg: 'audit archived',
          ctx: { archived: archived.archived, remaining: archived.remaining, files: archived.files },
        });
      }
    } catch (error) {
      // 维护失败只影响“库不变小”，绝不影响审计可读；失败必须可见。
      void logger.log({ level: 'error', msg: 'audit maintenance failed', ctx: { error: error instanceof Error ? error.message : String(error) } });
    }
  }, { logger, delayMs: 1_500 }).catch(() => undefined);
}

function scheduleWorkspaceBackupPrune(runtime: Runtime, logger: Logger): void {
  void maintenanceScheduler.schedule('workspace-backup-prune', async () => {
    const removed = await pruneExpiredWorkspaceBackups(runtime.dataDir);
    if (removed > 0) {
      void logger.log({ level: 'info', msg: 'workspace backups pruned', ctx: { removed } });
    }
  }, { logger, delayMs: 1_500 }).catch((error) => {
    void logger.log({
      level: 'warn',
      msg: 'workspace backup prune failed',
      ctx: { error: error instanceof Error ? error.message : String(error) },
    });
  });
}

function loggerAdapter(logger: Logger): LoggerLike {
  return {
    info: (m) => { void logger.log({ level: 'info', msg: m }); },
    warn: (m) => { void logger.log({ level: 'warn', msg: m }); },
    error: (m) => { void logger.log({ level: 'error', msg: m }); },
  };
}

/**
 * 装配更新服务（契约 §8 集成收口）。任何前置条件不满足都「不装配」而不是「装配一个降级版」：
 * IPC 层用 hasUpdateService() 兜底为结构化「更新未就绪」，更新链路对外表现为完全关闭。
 */
async function setupUpdateService(dataDir: string, logger: Logger): Promise<void> {
  const log = loggerAdapter(logger);
  let hmacSecret: Buffer;
  try {
    hmacSecret = await resolveUpdateHmacKey(rt.keyring);
  } catch (e) {
    log.error(`update service disabled (HMAC key unavailable): ${String(e)}`);
    return; // fail closed：宁可没有更新，也不带一个可篡改的防降级状态运行
  }

  // §7.7 步骤 2–5 + §7.8 快照：句柄接线在 update-bootstrap 里（可单测），这里只提供真实对象。
  const controller = createShutdownController(
    createShutdownHooks({
      pool: rt.pool,
      audit: rt.audit,
      chatSessions: rt.chatSessions,
      errors: rt.errors,
      gate: rt.gate,
      reviewer: { dispose: async () => {} },
      documentParseSupervisor: { beginQuit: async () => { await getDocumentParseSupervisor().beginQuit(); } },
    }, dataDir, {
      audit: rt.audit,
      logger: log,
      snapshot: snapshotDataDir,
    }),
    { onError: (e) => log.error(`update shutdown sequence failed: ${String(e)}`) },
  );

  const deps: UpdateDeps = {
    dataDir,
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    logger: log,
    // §7.9：update.* 只写 AuditStore，但 verify-failed 额外镜像一份到 errors 供只读展示（装配层完成）。
    audit: createUpdateAuditSink(rt.audit, rt.errors) as unknown as UpdateDeps['audit'],
    sendEvent: (channel, payload) => {
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    },
    loadSettings: async () => (await loadSettings(dataDir)) as unknown as AppSettingsLike,
    // 平台登录会话（有票）才是「已登录」：登出后 platform.baseUrl 仍保留作记住地址，不能让旧派生源继续生效。
    isPlatformLoggedIn: () => rt.platform.platformSessionExists(),
    // R1：只给主进程 updater 的「当前平台票 + origin」；绝不暴露到 renderer/preload。
    getPlatformUpdateAuth: () => rt.platform.updateAuthContext(),
    saveSettings: async (patch) => {
      // 保留既有 merge 语义（§7.4）：读-改-写都在 settings 队列里完成，
      // 不会把同时落盘的平台/迁移字段整文件抹掉。
      await updateSettings(dataDir, (current) => ({ ...current, ...(patch as Record<string, unknown>) }));
    },
    keyringSecret: async () => hmacSecret,
    // §6.3 第 4 条的下限判别锚：区分「首次装机」与「状态文件被删」。
    seqMirror: createSeqMirror(rt.keyring),
    rt: {
      pool: rt.pool,
      auditStore: rt.audit,
      chatSessions: rt.chatSessions,
      errors: rt.errors,
      gate: rt.gate,
      reviewer: { dispose: async () => {} },
      documentParseSupervisor: { beginQuit: async () => { await getDocumentParseSupervisor().beginQuit(); } },
    },
    isUpdatingRef: isUpdating,
    shutdownController: controller,
    // §7.10 闸门输入：活跃任务 = Pi 池有会话或有待审批提案；离线取 Electron net.online。
    hasActiveWork: () => rt.pool.activeCount() > 0 || rt.gate.listPending().length > 0,
    isNetworkOffline: () => net.online === false,
    // §7.7 步骤 7.2：先 quit()，3s 内没退掉再 exit(0) 兜底（仅由安装事务调用）。
    quitApp: () => {
      app.quit();
      const timer = setTimeout(() => app.exit(0), 3000);
      timer.unref?.();
    },
    now: () => Date.now(),
  };

  updateService = initUpdateService(deps);
  app.on('before-quit', createUpdateQuitGuard({
    service: updateService,
    controller,
    app,
    isUpdatingRef: isUpdating,
    logger: log,
  }));

  // Fast init only: start the local pending scan in the background (no 345MB hash before
  // first paint). hasUpdateService() is already true, so early update IPC waits on whenReady().
  const scanService = updateService;
  void scanService.startupScan().catch((err) => {
    log.warn(`update startup scan failed: ${err instanceof Error ? err.message : String(err)}`);
  });

  void scanService.whenReady().then(() => {
    if (!updateService || appQuitting) return;
    updateScheduling = startUpdateScheduling({
      service: updateService,
      settings: async () => (await loadSettings(dataDir)) as unknown as AppSettingsLike,
      isPlatformLoggedIn: () => rt.platform.platformSessionExists(),
      logger: log,
      now: () => Date.now(),
      hasActiveWork: deps.hasActiveWork,
      net,
      powerMonitor,
      // 抖动种子只用本地目录 + 版本，永不出网（§6.6）。
      jitterSeed: `${dataDir}|${app.getVersion()}`,
    });
  }).catch((err) => {
    log.warn(`update scheduling setup failed: ${err instanceof Error ? err.message : String(err)}`);
  });

  // R1：登录 / 换号 / 登出后更新源与票立即跟随；登出停止自动更新，换号后新票/新 origin 直接生效。
  rt.platform.subscribe(() => {
    void updateService?.onPlatformSessionChanged().then((changed) => {
      if (changed && rt.platform.platformSessionExists()) updateScheduling?.tickNow();
    }).catch(() => undefined);
  });
}

const SPLASH_FALLBACK_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Sparkii</title>
<style>
  html, body { height: 100%; margin: 0; background: #f6f7f9; color: #1f2328; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  @media (prefers-color-scheme: dark) { html, body { background: #16181d; color: #e6e8eb; } }
  body { display: flex; align-items: center; justify-content: center; }
  main { text-align: center; padding: 32px; max-width: 520px; }
  h1 { font-size: 28px; margin: 0 0 16px; letter-spacing: 0.02em; }
  #boot-status { font-size: 15px; margin: 0 0 8px; }
  .hint { font-size: 13px; opacity: 0.7; margin: 0; }
  .retry { font-size: 13px; margin-top: 12px; }
  .spinner { width: 24px; height: 24px; border: 3px solid rgba(127,127,127,.25); border-top-color: #4b7bec; border-radius: 50%; margin: 0 auto 18px; animation: spin 0.9s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
<main>
  <div class="spinner" aria-hidden="true"></div>
  <h1>Sparkii</h1>
  <p id="boot-status" data-state="preparing">正在准备运行环境…</p>
  <p class="hint">首次启动可能需要一些时间，请稍候。</p>
  <p class="retry" hidden>如长时间无响应，请重新启动应用重试。</p>
</main>
</body>
</html>`;

async function loadBootSplash(target: BrowserWindow, devServerUrl: string | undefined): Promise<void> {
  const bootPath = join(__dirname, '../../dist/boot.html');
  if (!devServerUrl && existsSync(bootPath)) {
    try {
      await target.loadFile(bootPath);
      if (!target.isDestroyed()) target.show();
      return;
    } catch {
      /* fall through to inline splash */
    }
  }
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(SPLASH_FALLBACK_HTML)}`;
  try {
    await target.loadURL(dataUrl);
  } catch {
    /* window may be destroyed while loading */
  }
  if (!target.isDestroyed()) target.show();
}

async function showBootError(target: BrowserWindow | null, message: string): Promise<void> {
  if (!target || target.isDestroyed()) return;
  try {
    const payload = JSON.stringify(`启动失败：${message}`);
    await target.webContents.executeJavaScript(
      `(() => {
        const el = document.getElementById('boot-status');
        if (el) { el.textContent = ${payload}; el.dataset.state = 'error'; }
        const retry = document.querySelector('.retry');
        if (retry) retry.hidden = false;
        const spinner = document.querySelector('.spinner');
        if (spinner) spinner.style.display = 'none';
      })()`,
      true,
    );
  } catch {
    /* splash may already be replaced/destroyed */
  }}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const dataDir = process.env.SPARKII_DATA_DIR ?? defaultDataDir();
  mkdirSync(dataDir, { recursive: true });
  let logger: Logger | null = null;
  let appPageReady = false;
  try {
    logger = new Logger(join(dataDir, 'logs'), !app.isPackaged);
    logger.onWriteError = (op, error) => {
      try {
        const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
        const message = op === 'scrub' ? (code || 'privacy_scrub_failed') : (error instanceof Error ? error.message : String(error));
        process.stderr.write(`[sparkii-logger:${op}] ${message}\n`);
      } catch { /* stderr must not break startup */ }
    };
    const settings = await loadSettings(dataDir);
    logger.level = settings.logLevel ?? 'info';

    // Show a dedicated splash window (no preload/API) before provisioning or heavy assembly.
    const devServerUrl = process.env.VITE_DEV_SERVER_URL;
    splashWin = new BrowserWindow(createSplashWindowOptions({
      icon: resolveWindowIcon(),
      backgroundColor: sparkiiLight.color.bg,
    }));
    lockSplashNavigation(splashWin.webContents as unknown as Parameters<typeof lockSplashNavigation>[0]);
    await loadBootSplash(splashWin, devServerUrl);

    // Abort in-flight provisioning child processes on quit (keep partial dirs for retry).
    const provisionAbort = new AbortController();
    app.on('before-quit', () => { provisionAbort.abort(); });

    // Background provisioning: copy fd/rg first, extract Portable Git independently, then verify.
    const toolsDir = runtimeToolsPath(process.env, process.resourcesPath);
    const archivePath = runtimeArchivePath(process.env, process.resourcesPath);
    const activeLogger = logger;
    void (async () => {
      void activeLogger.log({ level: 'info', msg: 'runtime provision start' });
      const searchToolsTask = ensureSearchTools(process.env, toolsDir, { signal: provisionAbort.signal })
        .then(() => {
          void activeLogger.log({ level: 'info', msg: 'runtime search tools ready' });
        })
        .catch((e) => {
          if (!provisionAbort.signal.aborted) {
            void activeLogger.log({
              level: 'error', msg: 'runtime ensure failed',
              ctx: { step: 'search-tools', error: e instanceof Error ? e.message : String(e) },
            });
          }
        });
      const portableGitTask = ensurePortableGit({
        archivePath,
        toolsDir,
        resourcesPath: process.resourcesPath,
        env: process.env,
        signal: provisionAbort.signal,
      }).catch((e) => {
        if (!provisionAbort.signal.aborted) {
          void activeLogger.log({
            level: 'error', msg: 'runtime ensure failed',
            ctx: { step: 'portable-git', error: e instanceof Error ? e.message : String(e) },
          });
        }
      });
      await Promise.allSettled([searchToolsTask, portableGitTask]);
      if (!provisionAbort.signal.aborted) {
        const runtimeCheck = await verifyRuntime(process.env).catch(() => null);
        void activeLogger.log({
          level: 'debug', msg: 'runtime verify',
          ctx: (runtimeCheck ?? { error: 'verify failed' }) as unknown as Record<string, unknown>,
        });
      }
      if (!provisionAbort.signal.aborted) {
        void activeLogger.log({ level: 'info', msg: 'runtime provision complete' });
      }
    })();

    const single = process.env.SPARKII_PROFILE_DIR;
    const profileRoot = single
      ? dirname(single)
      : (app.isPackaged ? join(process.resourcesPath, 'agents') : join(__dirname, '../../agents'));
    const profileDirs = single
      ? [{ id: basename(single), dir: single }]
      : readdirSync(profileRoot, { withFileTypes: true })
          .filter((e) => e.isDirectory() && existsSync(join(profileRoot, e.name, 'manifest.yaml')))
          .map((e) => ({ id: e.name, dir: join(profileRoot, e.name) }));
    rt = await assemble({
      profiles: profileDirs,
      dataDir,
      allowUnsigned: process.env.NODE_ENV !== 'production',
      logger,
      version: app.getVersion(),
    });
    // 会话 JSONL 的知识正文：启动清扫（崩溃残留也走同一条路径），失败必须可见；延后到应用页切换后启动。
    const knowledgeScrub = new KnowledgeScrubber({
      dirs: [join(dataDir, 'pi-agent', 'sessions')],
      log: (level, msg, ctx) => { void logger!.log({ level, msg, ctx }); },
      registerError: (rec) => {
        recordError(rt.errors, { message: rec.message, source: rec.source });
      },
    });
    rt.knowledgeScrub = knowledgeScrub;
    await rt.platform.init().catch((e) => {
      void logger!.log({ level: 'error', msg: 'platform init failed', ctx: { error: e instanceof Error ? e.message : String(e) } });
    });
    await rt.platformLlm?.syncInitialState().catch(() => undefined);
    await rt.contractConfig?.init().catch((e) => {
      void logger!.log({ level: 'error', msg: 'contract config init failed', ctx: { error: e instanceof Error ? e.message : String(e) } });
    });
    // Plaintext "open in place" copies live in temp for at most the session; sweep on quit.
    app.on('before-quit', () => {
      void sweepAttachmentTemp(join(app.getPath('temp'), 'sparkii-attachments'), 0).catch(() => undefined);
    });
    app.on('before-quit', () => {
      rt.security?.approvalMemory.clear();
    });
    attachRecovery(rt, logger);

    // Application window (preload only attached here, after assemble, right before the app page loads).
    win = new BrowserWindow(createAppWindowOptions({
      icon: resolveWindowIcon(),
      backgroundColor: sparkiiLight.color.bg,
      preloadPath: join(__dirname, '../preload/index.cjs'),
    }));
    registerIpc(rt, () => (win && !win.isDestroyed() ? win : null), logger);
    if (rt.radarSyncCoordinator) {
      const sync = rt.radarSyncCoordinator;
      const updateVisibility = () => {
        sync.setVisible(Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()));
      };
      win.on('show', updateVisibility);
      win.on('hide', updateVisibility);
      win.on('minimize', updateVisibility);
      win.on('restore', updateVisibility);
      win.on('focus', () => {
        updateVisibility();
        void sync.notifyForeground({ visible: sync.isVisible() }).catch(() => undefined);
      });
      // Network offline→online edge recovery (Electron net has no online event; poll edge like update-bootstrap).
      const networkRecovery = startRadarNetworkRecovery({ net, coordinator: sync });
      win.on('closed', () => { networkRecovery.stop(); sync.dispose(); });
      updateVisibility();
      sync.startPeriodicTimer();
    }
    rt.platform.start();
    /**
     * 白屏诊断：渲染进程 / GPU 崩溃、preload 失败、主文档加载失败都必须落到主进程日志。
     * 窗口只剩主题底色时，React 抛错由 renderer 的 `[sparkii:diag]` 行定位；
     * 渲染进程直接没了则只有这里能留下 reason 与 exitCode，两者不能混为一谈。
     */
    const surface = win.webContents;
    surface.on('render-process-gone', (_event, details) => {
      void logger!.log({ level: 'error', msg: 'renderer process gone', ctx: { reason: details.reason, exitCode: details.exitCode } });
    });
    surface.on('preload-error', (_event, preloadPath, error) => {
      void logger!.log({ level: 'error', msg: 'renderer preload failed', ctx: { preloadPath, error: error.message } });
    });
    surface.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      void logger!.log({ level: 'error', msg: 'renderer page load failed', ctx: { errorCode, errorDescription, validatedURL, isMainFrame } });
    });
    surface.on('unresponsive', () => {
      void logger!.log({ level: 'warn', msg: 'renderer unresponsive', ctx: {} });
    });
    surface.on('responsive', () => {
      void logger!.log({ level: 'info', msg: 'renderer responsive again', ctx: {} });
    });
    // GPU / utility 子进程重启也要留痕：canvas/pdf 预览把 GPU 打挂时，窗口同样会空白。
    app.on('child-process-gone', (_event, details) => {
      if (details.type === 'Utility' && details.reason === 'clean-exit') return;
      void logger!.log({
        level: details.reason === 'clean-exit' ? 'info' : 'error',
        msg: 'child process gone',
        ctx: { processType: details.type, reason: details.reason, exitCode: details.exitCode, serviceName: details.serviceName },
      });
    });
    // isUpdating 时该钩子直接放行（不 preventDefault、不二次 quit），避免与更新关机协议抢退出（§7.7 步骤 1）。
    installDocumentParseQuitHook(app, undefined, () => isUpdating.value);
    app.on('before-quit', () => {
      appQuitting = true;
      maintenanceScheduler.cancelAll();
      // 任何退出路径都先停掉调度与下载：绝不在关机途中再发一次网络检查。
      updateScheduling?.stop();
      updateScheduling = null;
      void updateService?.shutdown().catch(() => {});
    });
    await setupUpdateService(dataDir, logger).catch((e) => {
      // 装配失败只影响更新能力本身：IPC 侧退化为「更新未就绪」，主流程照常启动。
      void logger!.log({ level: 'error', msg: 'update service setup failed', ctx: { error: e instanceof Error ? e.message : String(e) } });
    });

    // 导航守卫：Sparkii 是本地页面应用，任何外链（聊天里点链接等）都必须交给系统浏览器打开，
    // 绝不允许主窗口离开应用页面——否则窗口会去加载外网并可能白屏/丢失整个 UI。
    const appIndexUrl = devServerUrl ?? pathToFileURL(join(__dirname, '../../dist/index.html')).toString();
    const isAppUrl = (url: string) => {
      try {
        if (devServerUrl) {
          const parsed = new URL(url);
          const dev = new URL(devServerUrl);
          if (parsed.origin !== dev.origin) return false;
          const basePath = dev.pathname.replace(/\/+$/, '');
          return basePath === '' || parsed.pathname === basePath || parsed.pathname.startsWith(`${basePath}/`);
        }
        return url === appIndexUrl || url.startsWith(`${appIndexUrl}#`) || url.startsWith(`${appIndexUrl}?`);
      } catch {
        return false;
      }
    };
    const openExternalIfWeb = (url: string) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    };
    win.webContents.setWindowOpenHandler(({ url }) => {
      openExternalIfWeb(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (isAppUrl(url)) return;
      event.preventDefault();
      openExternalIfWeb(url);
    });

    if (devServerUrl) await win.loadURL(devServerUrl);
    else await win.loadFile(join(__dirname, '../../dist/index.html'));
    await applyWindowBackground(win);
    if (!win.isDestroyed()) win.show();
    appPageReady = true;
    if (splashWin && !splashWin.isDestroyed()) splashWin.destroy();
    splashWin = null;
    markFirstPaint();
    scheduleAuditMaintenance(rt, logger);
    scheduleWorkspaceBackupPrune(rt, logger);
    schedulePrivacyRecovery({ logger, audit: rt.audit, errors: rt.errors }, { delayMs: 0 });
    const taskLogger = logger ?? undefined;
    const scrubTimer = setTimeout(() => {
      void maintenanceScheduler.schedule('knowledge-scrub', async () => knowledgeScrub.sweep(), taskLogger ? { logger: taskLogger } : {}).catch((e) => {
        void logger!.log({ level: 'error', msg: 'knowledge scrub sweep failed', ctx: { error: e instanceof Error ? e.message : String(e) } });
      });
    }, 0);
    scrubTimer.unref?.();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await logger?.log({ level: 'error', msg: 'startup failed', ctx: { error: message } });
    } catch { /* logging must not mask startup failure */ }
    if (!appPageReady && win && !win.isDestroyed()) {
      try { win.destroy(); } catch { /* ignore cleanup failure */ }
    }
    const bootTarget = splashWin && !splashWin.isDestroyed() ? splashWin : win;
    await showBootError(bootTarget, message);
  }
});
