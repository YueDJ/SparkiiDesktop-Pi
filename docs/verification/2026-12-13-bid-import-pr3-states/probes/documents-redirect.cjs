// Evidence-only probe (never imported by the app): redirect Electron's
// `app.getPath('documents')` and record every native dialog call, so the
// real-device run writes bid workspaces into this worktree and we can prove
// "no native confirmation dialog appeared".
//
// Loaded via Electron's `-r` (same mechanism Playwright uses for its loader)
// so it runs in the main process before electron/main/index.ts.
const fs = require('node:fs');
const electron = require('electron');
const { app, dialog } = electron;

const root = process.env.SPARKII_E2E_DOCUMENTS;
const log = process.env.SPARKII_E2E_DOCUMENTS_LOG;
if (root) {
  const original = app.getPath.bind(app);
  app.getPath = (name, ...rest) => (name === 'documents' ? root : original(name, ...rest));
  if (log) {
    try {
      fs.appendFileSync(log, `patched documents -> ${root}\n`);
      fs.appendFileSync(log, `getPath(documents) now -> ${app.getPath('documents')}\n`);
    } catch { /* evidence only */ }
  }
}

const dialogLog = process.env.SPARKII_E2E_DIALOG_LOG;
if (dialogLog) {
  fs.writeFileSync(dialogLog, '');
  const record = (kind, args) => {
    try {
      fs.appendFileSync(dialogLog, `${new Date().toISOString()} ${kind} ${JSON.stringify(args)}\n`);
    } catch { /* evidence only */ }
  };
  for (const kind of ['showMessageBox', 'showMessageBoxSync', 'showErrorBox', 'showOpenDialog', 'showOpenDialogSync', 'showSaveDialog', 'showSaveDialogSync']) {
    const original = dialog[kind];
    if (typeof original !== 'function') continue;
    dialog[kind] = (...args) => {
      record(kind, args);
      // Never block the acceptance run on a hidden native dialog.
      if (kind.endsWith('Sync')) return 0;
      if (kind === 'showMessageBox') return Promise.resolve({ response: 0, checkboxChecked: false });
      return Promise.resolve({ canceled: true, filePaths: [] });
    };
  }
}
