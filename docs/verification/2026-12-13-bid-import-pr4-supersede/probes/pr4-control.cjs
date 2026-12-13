// Evidence-only probe (never imported by the app).
//
// PR-4 has three facts that only the real main process can show:
//   1. 一次列表加载只发一次批量判重（`sparkii:bidImportLookupBatch` 被调几次、带了几条 id）；
//   2. F4 的「新建一份」是**显式**导入（`sparkii:bidImportTender` 收到 `force: true`），
//      而不是复用旧的那一份；
//   3. 一次导入只发一次 `agent-context-opened`。
//
// It also makes the F4 modal reachable deterministically: the detail page probes the
// disk on mount, and a warm probe would already flip the cell to 「已导入」. Control
// mode `hide-lookup` answers `null` to `sparkii:bidImportLookup` (the probe) while the
// project really exists on disk, so the next click re-checks and lands on F4 — exactly
// the race the modal exists for. The batch channel is unaffected.
//
// Control file (written by the run script):
//   { "mode": "pass" }          → everything through (default)
//   { "mode": "hide-lookup" }   → single lookup answers null
//
// Loaded via Electron's `-r`, in the main process, before electron/main/index.ts.
const fs = require('node:fs');
const electron = require('electron');
const { app, ipcMain } = electron;

// Same read-only `documents` redirect the other real-device runs use, so the import
// writes into this worktree and never into the owner's ~/Documents.
require('./documents-redirect.cjs');

const controlFile = process.env.SPARKII_E2E_PR4_CONTROL;
const callLog = process.env.SPARKII_E2E_PR4_LOG;
const readControl = () => {
  try { return JSON.parse(fs.readFileSync(controlFile, 'utf8')); } catch { return { mode: 'pass' }; }
};
const log = (entry) => {
  try { fs.appendFileSync(callLog, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`); } catch { /* evidence only */ }
};

if (controlFile) {
  fs.writeFileSync(callLog, '');
  // Navigation events from the emitting side: one successful import = exactly one.
  app.on('browser-window-created', (_event, win) => {
    const originalSend = win.webContents.send.bind(win.webContents);
    win.webContents.send = (channel, ...args) => {
      if (channel === 'sparkii:event:agent-context-opened') log({ channel, nav: args[0] ?? null });
      return originalSend(channel, ...args);
    };
  });
  const original = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => {
    if (!['sparkii:bidImportLookup', 'sparkii:bidImportLookupBatch', 'sparkii:bidImportTender'].includes(channel)) {
      return original(channel, listener);
    }
    return original(channel, async (event, ...args) => {
      const control = readControl();
      if (control.mode === 'hide-lookup' && channel === 'sparkii:bidImportLookup') {
        log({ channel, mode: 'hide-lookup', target: args[1] ?? null, answered: null });
        return null;
      }
      // `hide-lookup` 也把批量答案收起来：否则列表的批量预热会把 `known` 缓存填好，
      // 详情页的 `probe` 直接命中缓存，永远不会发那一次单条查询（也就摸不到 F4 的时序）。
      if (control.mode === 'hide-lookup' && channel === 'sparkii:bidImportLookupBatch') {
        log({ channel, mode: 'hide-lookup', ids: Array.isArray(args[1]) ? args[1].length : null, answered: 'hidden' });
        return {};
      }
      const result = await listener(event, ...args);
      if (channel === 'sparkii:bidImportLookupBatch') {
        log({ channel, mode: control.mode ?? 'pass', ids: Array.isArray(args[1]) ? args[1].length : null, hits: result ? Object.keys(result).length : 0 });
      } else if (channel === 'sparkii:bidImportTender') {
        log({ channel, mode: control.mode ?? 'pass', target: args[0]?.targetTenderId ?? null, force: args[0]?.force === true, ok: result?.ok ?? null, reused: result?.reused ?? null });
      } else {
        log({ channel, mode: control.mode ?? 'pass', target: args[1] ?? null, hit: result?.sessionId ?? null });
      }
      return result;
    });
  };
}
