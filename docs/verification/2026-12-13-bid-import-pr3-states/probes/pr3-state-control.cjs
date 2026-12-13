// Evidence-only probe (never imported by the app).
//
// PR-3 needs four *frames* of the import cell, and two of them cannot be produced by
// the mock transport on this machine: the import finishes in well under a second, so
// "正在建项目…" and ">8s 正在解析附件" would be gone before a screenshot. This hook
// wraps the main-process handler for `sparkii:openAgentWithContext` and, per call,
// reads a control file written by the probe:
//
//   { "mode": "pass" }                                   → call through (default)
//   { "mode": "delay", "delayMs": 9500 }                  → wait, then call through
//   { "mode": "deny", "code": "TARGET_DENIED", "requestId": "req-pr3" }
//
// The delay happens **before** the real handler, so the session/project lands at the
// end of the wait and the radar keeps its in-flight slot the whole time (the shell
// navigates only after main emits `agent-context-opened`). The deny branch returns the
// same envelope shape the platform connector returns on a real gate denial.
//
// Loaded via Electron's `-r`, in the main process, before electron/main/index.ts.
const fs = require('node:fs');
const electron = require('electron');
const { app, ipcMain } = electron;

// Same read-only `documents` redirect the other real-device runs use, so the import
// writes into this worktree and never into the owner's ~/Documents.
require('./documents-redirect.cjs');

const controlFile = process.env.SPARKII_E2E_PR3_CONTROL;
const callLog = process.env.SPARKII_E2E_PR3_LOG;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readControl = () => {
  try { return JSON.parse(fs.readFileSync(controlFile, 'utf8')); } catch { return { mode: 'pass' }; }
};
const log = (line) => {
  try { fs.appendFileSync(callLog, `${line}\n`); } catch { /* evidence only */ }
};

if (controlFile) {
  fs.writeFileSync(callLog, '');
  // Count the shell's navigation events from the emitting side: one successful import
  // must produce exactly one `agent-context-opened` (the radar no longer sends its own).
  app.on('browser-window-created', (_event, win) => {
    const originalSend = win.webContents.send.bind(win.webContents);
    win.webContents.send = (channel, ...args) => {
      if (channel === 'sparkii:event:agent-context-opened') {
        log(JSON.stringify({ at: new Date().toISOString(), channel, nav: args[0] ?? null }));
      }
      return originalSend(channel, ...args);
    };
  });
  const original = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => {
    if (channel !== 'sparkii:openAgentWithContext') return original(channel, listener);
    return original(channel, async (event, ...args) => {
      const control = readControl();
      const startedAt = Date.now();
      if (control.mode === 'deny') {
        log(JSON.stringify({ at: new Date().toISOString(), channel, mode: 'deny', code: control.code }));
        await sleep(control.delayMs ?? 0);
        return {
          ok: false,
          error: { code: control.code ?? 'TARGET_DENIED', message: control.code ?? 'TARGET_DENIED', ...(control.requestId ? { requestId: control.requestId } : {}) },
        };
      }
      if (control.mode === 'delay') await sleep(control.delayMs ?? 0);
      const result = await listener(event, ...args);
      log(JSON.stringify({ at: new Date().toISOString(), channel, mode: control.mode ?? 'pass', elapsedMs: Date.now() - startedAt, ok: result?.ok ?? null }));
      return result;
    });
  };
}
