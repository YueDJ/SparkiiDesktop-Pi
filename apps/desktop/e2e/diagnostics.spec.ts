import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBundleZip } from '../../../scripts/diagnostics/bundle-reader.mjs';
import { verifyBundle } from '../../../scripts/diagnostics/verify-bundle.mjs';
import { scanPending } from '../electron/main/update/local-artifacts.js';
import Database from 'better-sqlite3';
import { signatureInput } from '../electron/main/update/verifier.js';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const roots: string[] = [];

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}
function cleanupRoots(): void {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
  }
}

async function waitForMainWindow(app: ElectronApplication): Promise<Page> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    for (const candidate of app.windows()) {
      try {
        const ready = await Promise.race([
          candidate.evaluate(() => Boolean((window as unknown as { sparkii?: unknown }).sparkii)),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
        ]);
        if (ready) { await candidate.waitForLoadState('domcontentloaded').catch(() => undefined); return candidate; }
      } catch { /* splash window may close */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('app never exposed window.sparkii on any window');
}

async function launchIsolatedApp(root: string, env: Record<string, string | undefined> = {}) {
  const dataDir = join(root, 'data');
  const userDataDir = join(root, 'user-data');
  const documentsDir = join(root, 'documents');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(join(documentsDir, 'Sparkii', 'workspaces'), { recursive: true });
  const app = await electron.launch({
    args: [`--user-data-dir=${userDataDir}`, '.'],
    cwd: desktopRoot,
    env: {
      ...process.env,
      SPARKII_DATA_DIR: dataDir,
      SPARKII_USER_DATA_DIR: userDataDir,
      SPARKII_E2E_DOCUMENTS_DIR: documentsDir,
      SPARKII_CONTRACT_KNOWLEDGE_DISABLED: '1',
      SPARKII_AUDIT_RETENTION: 'off',
      ...env,
    },
    timeout: 120_000,
  });
  const page = await waitForMainWindow(app);
  // A splash window may appear first and close; always bind to the window whose preload exposes window.sparkii.
  await page.waitForLoadState('domcontentloaded').catch(() => undefined);
  await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60_000 }).catch(() => null);
  const dismiss = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
  if (await dismiss.count()) await dismiss.first().click();
  await page.waitForFunction(() => Boolean((window as unknown as { sparkii?: unknown }).sparkii), null, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: '账号' })).toBeVisible({ timeout: 60_000 });
  await waitDiagnosticsReady(page);
  return { app, page, dataDir, userDataDir };
}

async function waitDiagnosticsReady(page: Page): Promise<void> {
  await expect.poll(async () => page.evaluate(async () => {
    try {
      const preview = await window.sparkii.diagnosticsPreview({ range: '1h' });
      return Boolean(preview && typeof preview.previewToken === 'string' && preview.previewToken.length === 32);
    } catch { return false; }
  }), { timeout: 30_000 }).toBe(true);
}

async function patchSaveDialog(app: ElectronApplication, filePath: string): Promise<void> {
  const ok = await app.evaluate(({ dialog }, target) => {
    try {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
      return true;
    } catch {
      try {
        Object.defineProperty(dialog, 'showSaveDialog', { configurable: true, value: async () => ({ canceled: false, filePath: target }) });
        return true;
      } catch { return false; }
    }
  }, filePath);
  expect(ok, 'main dialog.showSaveDialog patch').toBe(true);
}

async function openFeedbackDialog(page: Page): Promise<void> {
  await page.getByRole('button', { name: '账号' }).click();
  await page.getByTestId('account-feedback-open').click();
  await expect(page.getByTestId('diagnostics-export-dialog')).toBeVisible({ timeout: 15_000 });
}

async function closeDialog(page: Page): Promise<void> {
  await page.getByTestId('diagnostics-export-dialog').getByRole('button', { name: '关闭' }).last().click();
  await expect(page.getByTestId('diagnostics-export-dialog')).toHaveCount(0, { timeout: 10_000 });
}

async function readZipText(zipPath: string): Promise<{ entries: Map<string, string>; raw: Map<string, Buffer> }> {
  const { entries } = await readBundleZip(zipPath);
  const raw = new Map<string, Buffer>();
  const text = new Map<string, string>();
  for (const [name, data] of entries) {
    raw.set(name, data);
    text.set(name, data.toString('utf8'));
  }
  return { entries: text, raw };
}

async function openRuntimeDiagnostics(page: Page): Promise<void> {
  await page.getByRole('button', { name: '账号' }).click();
  await page.getByRole('dialog', { name: '账号' }).getByRole('button', { name: /^设置/ }).click();
  await page.getByRole('button', { name: '智能体与运行' }).click();
  await expect(page.getByRole('heading', { name: '智能体与运行' })).toBeVisible();
}

test.beforeEach(() => { test.setTimeout(180_000); });
test.afterEach(() => { cleanupRoots(); });

test('E2E (a) account feedback -> default preview OFF -> export -> whitelist/no secrets/no filename -> settings diagnostics history', async () => {
  const root = tempRoot('sparkii-e2e-a-');
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'logs'), { recursive: true });
  writeFileSync(join(dataDir, 'logs', 'sparkii.log.jsonl'), `${JSON.stringify({
    ts: Date.now() - 1000, level: 'info',
    msg: '请发送 "机密标书.docx" api_key=sk-supersecret-12345678',
    ctx: { sessionId: 'secret-session' },
  })}\n`, 'utf8');
  const { app, page } = await launchIsolatedApp(root);
  try {
    const seeded = await page.evaluate(() => window.sparkii.appendError({
      id: 'e2e-seed-error',
      message: '错误 "机密标书.docx" api_key=sk-error-secret-12345678',
      source: 'E2E',
      createdAt: Date.now(),
    }));
    expect(seeded.problemCode).toMatch(/^E-[0-9A-F]{12}$/);

    await openFeedbackDialog(page);
    const dialog = page.getByTestId('diagnostics-export-dialog');
    await expect(dialog.getByRole('radio', { name: '最近 24 小时' })).toBeChecked();
    await expect(dialog.getByRole('checkbox', { name: '包含选中会话的已脱敏对话' })).not.toBeChecked();
    await expect(dialog.getByRole('checkbox', { name: '在会话内容中保留文件名' })).not.toBeChecked();
    await expect(dialog.getByRole('checkbox', { name: '在会话内容中保留文件名' })).toBeDisabled();
    await expect(dialog.getByText(/平台票/)).toBeVisible();
    await expect(dialog.getByText(/诊断包保存在本机/)).toBeVisible();

    const zipPath = join(root, 'default-export.zip');
    await patchSaveDialog(app, zipPath);
    await dialog.getByRole('button', { name: '导出诊断包' }).click();
    await expect(page.getByTestId('diagnostics-export-result')).toBeVisible({ timeout: 60_000 });
    expect(existsSync(zipPath)).toBe(true);

    const { entries, raw } = await readZipText(zipPath);
    const names = [...entries.keys()].sort();
    expect(names).toEqual([
      'README.txt', 'diagnostics.json', 'environment.txt', 'errors.jsonl', 'events.jsonl', 'manifest.json', 'summary.md',
    ]);
    expect(names.some((name) => name.startsWith('sessions/'))).toBe(false);
    const allText = [...entries.values()].join('\n');
    for (const forbidden of ['机密标书.docx', 'sk-supersecret-12345678', 'sk-error-secret-12345678']) {
      expect(allText, forbidden).not.toContain(forbidden);
    }
    const verified = await verifyBundle(zipPath);
    expect(verified.ok).toBe(true);
    expect(verified.manifest.scope).toMatchObject({ includeSessions: false, keepFileNames: false });
    expect(verified.manifest.problems.some((p: { errorCode?: string }) => p.errorCode === 'BID_IMPORT_CLEANUP')).toBe(false);
    const errs = await page.evaluate(() => window.sparkii.listErrorPage({ limit: 100 }));
    const errRows = Array.isArray(errs?.rows) ? errs.rows : Array.isArray(errs?.items) ? errs.items : [];
    expect(errRows.some((row: { errorCode?: string }) => row.errorCode === 'BID_IMPORT_CLEANUP'), 'isolated temp documents must not scan real user Documents').toBe(false);
    expect(existsSync(join(root, 'documents'))).toBe(true);
    expect(raw.has('manifest.json')).toBe(true);
    const manifest = JSON.parse(entries.get('manifest.json')!);
    expect(manifest.redaction.verified).toBe(true);
    expect(JSON.stringify(manifest.excluded)).toContain('document-filename-by-default');

    await closeDialog(page);
    await openRuntimeDiagnostics(page);
    const history = page.getByTestId('diagnostics-export-history');
    await expect(history).toBeVisible({ timeout: 15_000 });
    await expect(history).toContainText('exported');
    await expect(history).toContainText('24h');
  } finally {
    await app.close().catch(() => undefined);
  }
});

test('E2E (b) injected privacy failure -> persistent alert + problem code + no zip/partial/staging + error center record', async () => {
  const root = tempRoot('sparkii-e2e-b-');
  const { app, page, dataDir } = await launchIsolatedApp(root);
  try {
    await openFeedbackDialog(page);
    const dialog = page.getByTestId('diagnostics-export-dialog');
    await dialog.getByRole('button', { name: '预览' }).click();
    await expect(page.getByTestId('diagnostics-preview')).toBeVisible({ timeout: 30_000 });

    mkdirSync(join(dataDir, 'memory'), { recursive: true });
    writeFileSync(join(dataDir, 'memory', '.privacy-write-block.json'), JSON.stringify({ version: 1, reason: 'e2e-injected' }), 'utf8');
    const saveDir = join(root, 'out');
    mkdirSync(saveDir, { recursive: true });
    const zipPath = join(saveDir, 'blocked.zip');
    await patchSaveDialog(app, zipPath);
    await dialog.getByRole('button', { name: '导出诊断包' }).click();
    const alert = page.getByTestId('diagnostics-export-error');
    await expect(alert).toBeVisible({ timeout: 30_000 });
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert).toHaveAttribute('aria-live', 'assertive');
    await expect(alert).toContainText('DIAG_PRIVACY_VERIFY_FAILED');
    const codeText = await page.getByTestId('diagnostics-export-problem-code').textContent();
    expect(codeText).toMatch(/^E-[0-9A-F]{12}$/);
    await page.waitForTimeout(1200);
    await expect(alert).toBeVisible();
    expect(existsSync(zipPath)).toBe(false);
    expect(readdirSync(saveDir)).toEqual([]);

    const errorPage = await page.evaluate(() => window.sparkii.listErrorPage({ limit: 100 }));
    const rows = Array.isArray(errorPage?.rows) ? errorPage.rows : Array.isArray(errorPage?.items) ? errorPage.items : [];
    const match = rows.find((row: { errorCode?: string; problemCode?: string }) => row.errorCode === 'DIAGNOSTICS_EXPORT_FAILED' && row.problemCode === codeText);
    expect(match, `new DIAGNOSTICS_EXPORT_FAILED record with problemCode=${codeText}`).toBeTruthy();
    expect(String(match.message ?? '')).toContain('诊断包导出失败');
  } finally {
    await app.close().catch(() => undefined);
  }
});

test('E2E (c) error card export-this-problem uses problem code and zip contains only target trace chain', async () => {
  const root = tempRoot('sparkii-e2e-c-');
  const { app, page, dataDir } = await launchIsolatedApp(root);
  try {
    const seeded = await page.evaluate(() => window.sparkii.appendError({
      id: 'e2e-target-error', message: '目标导出问题 E2E_TARGET', source: 'E2E', component: 'main', errorCode: 'E2E_TARGET_FAILURE',
      traceId: 'trace-target-0000000000000001', createdAt: Date.now(),
    }));
    const other = await page.evaluate(() => window.sparkii.appendError({
      id: 'e2e-other-error', message: '其他问题 E2E_OTHER', source: 'E2E', component: 'main', errorCode: 'E2E_OTHER_FAILURE',
      traceId: 'trace-other-0000000000000001', createdAt: Date.now(),
    }));
    expect(seeded.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(seeded.problemCode).toMatch(/^E-[0-9A-F]{12}$/);
    expect(seeded.problemCode).not.toBe(other.problemCode);

    mkdirSync(join(dataDir, 'logs'), { recursive: true });
    const now = Date.now();
    appendFileSync(join(dataDir, 'logs', 'sparkii.log.jsonl'), [
      { v: 1, ts: now - 3000, kind: 'diag', level: 'info', component: 'main', event: 'error.recorded', fingerprint: seeded.fingerprint, traceId: 'trace-target-0000000000000001' },
      { v: 1, ts: now - 2000, kind: 'diag', level: 'info', component: 'main', event: 'document.parse', traceId: 'trace-target-0000000000000001', fingerprint: seeded.fingerprint, problemCode: seeded.problemCode },
      { v: 1, ts: now - 1000, kind: 'diag', level: 'info', component: 'main', event: 'error.recorded', fingerprint: other.fingerprint, traceId: 'trace-other-0000000000000001' },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');

    await page.getByRole('button', { name: /通知/ }).first().click();
    const row = page.locator('[data-testid="error-center-row"]', { hasText: seeded.problemCode });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.getByTestId('error-export-problem').click();
    const dialog = page.getByTestId('diagnostics-export-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('radio', { name: '按问题编号' })).toBeChecked();
    await expect(dialog.getByTestId('diagnostics-problem-code')).toHaveValue(seeded.problemCode);

    const zipPath = join(root, 'problem-export.zip');
    await patchSaveDialog(app, zipPath);
    await dialog.getByRole('button', { name: '导出诊断包' }).click();
    await expect(page.getByTestId('diagnostics-export-result')).toBeVisible({ timeout: 60_000 });
    const { entries } = await readZipText(zipPath);
    const errorRows = (entries.get('errors.jsonl') ?? '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(errorRows).toHaveLength(1);
    expect(errorRows[0]).toMatchObject({ fingerprint: seeded.fingerprint, problemCode: seeded.problemCode });
    const eventRows = (entries.get('events.jsonl') ?? '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(eventRows.length).toBeGreaterThan(0);
    expect(eventRows.every((row) => row.traceId === 'trace-target-0000000000000001' || row.fingerprint === seeded.fingerprint || row.problemCode === seeded.problemCode)).toBe(true);
    expect(eventRows.some((row) => row.traceId === 'trace-other-0000000000000001')).toBe(false);
    const manifest = JSON.parse(entries.get('manifest.json')!);
    expect(manifest.scope.problemCode).toBe(seeded.problemCode);
    expect(manifest.problems).toHaveLength(1);
    expect(manifest.problems[0].problemCode).toBe(seeded.problemCode);
    expect((await verifyBundle(zipPath)).ok).toBe(true);
  } finally {
    await app.close().catch(() => undefined);
  }
});

test('E2E (d) session content only included after manual selection; keepFileNames only affects session body', async () => {
  const root = tempRoot('sparkii-e2e-d-');
  const { app, page, dataDir } = await launchIsolatedApp(root);
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const created = await page.evaluate(async (ws) => window.sparkii.createSession({
      profileId: 'general', workspacePath: ws, workspaceKind: 'user',
    }), workspace);
    expect(created, `createSession failed: ${JSON.stringify(created)}`).toMatchObject({ ok: true });
    const sessionId = String(created.sessionId);
    const sessionsDir = join(dataDir, 'pi-agent', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const sessionFile = join(sessionsDir, `${sessionId}.jsonl`);
    const sessionLines = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-12-31T00:00:00.000Z', cwd: workspace }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-31T00:00:01.000Z', message: { role: 'user', content: '请审阅 机密标书.docx 与 "my report.docx" 以及 SECRET_SESSION_BODY_USER' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-31T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '审阅完成 "my report.docx" C:\\Users\\Alice\\机密标书.docx SECRET_SESSION_BODY_ASSISTANT' }, { type: 'toolCall', id: 't1', name: 'write', arguments: { content: 'TOOL_SECRET_BODY' } }] } }),
    ];
    writeFileSync(sessionFile, `${sessionLines.join('\n')}\n`, 'utf8');
    // createSession starts a Pi runtime lazily; point the authoritative chat_sessions row at our
    // isolated fixture session file so the diagnostics service resolves it without model calls.
    {
      const db = new Database(join(dataDir, 'sessions.db'), { timeout: 2000 });
      try {
        db.prepare('UPDATE chat_sessions SET pi_session_file = ?, pi_session_file_raw = NULL WHERE id = ?').run(sessionFile, sessionId);
      } finally { db.close(); }
    }

    await openFeedbackDialog(page);
    const dialog = page.getByTestId('diagnostics-export-dialog');
    await dialog.getByRole('checkbox', { name: '包含选中会话的已脱敏对话' }).check();
    await expect(page.getByTestId('diagnostics-session-picker')).toBeVisible({ timeout: 15_000 });
    const option = page.locator('[data-testid="diagnostics-session-option"]', { hasText: `会话 ${sessionId.slice(0, 8)}` });
    await expect(option).toBeVisible({ timeout: 15_000 });
    await option.locator('input').check();
    await expect(dialog.getByRole('checkbox', { name: '在会话内容中保留文件名' })).toBeEnabled();

    const foldedZip = join(root, 'session-folded.zip');
    await patchSaveDialog(app, foldedZip);
    await dialog.getByRole('button', { name: '导出诊断包' }).click();
    await expect(page.getByTestId('diagnostics-export-result')).toBeVisible({ timeout: 60_000 });
    const folded = await readZipText(foldedZip);
    const sessionEntry = [...folded.entries.keys()].find((name) => name.startsWith('sessions/'));
    expect(sessionEntry).toBeTruthy();
    const foldedText = folded.entries.get(sessionEntry!)!;
    expect(foldedText).not.toContain('机密标书.docx');
    expect(foldedText).not.toContain('my report.docx');
    expect(foldedText).not.toContain('C:\\\\Users');
    expect(foldedText).not.toContain('TOOL_SECRET_BODY');
    expect(foldedText).toContain('SECRET_SESSION_BODY_USER');
    expect(foldedText).toContain('SECRET_SESSION_BODY_ASSISTANT');
    expect(foldedText).toContain('审阅完成');
    const foldedManifest = JSON.parse(folded.entries.get('manifest.json')!);
    expect(foldedManifest.saveSensitive ?? foldedManifest.containsSensitive).toBeTruthy();
    expect((await verifyBundle(foldedZip)).ok).toBe(true);

    await page.getByTestId('diagnostics-export-again').click();
    await dialog.getByRole('checkbox', { name: '包含选中会话的已脱敏对话' }).check();
    await expect(page.getByTestId('diagnostics-session-picker')).toBeVisible({ timeout: 15_000 });
    const option2 = page.locator('[data-testid="diagnostics-session-option"]', { hasText: `会话 ${sessionId.slice(0, 8)}` });
    await option2.locator('input').check();
    await dialog.getByRole('checkbox', { name: '在会话内容中保留文件名' }).check();
    const keptZip = join(root, 'session-kept.zip');
    await patchSaveDialog(app, keptZip);
    await dialog.getByRole('button', { name: '导出诊断包' }).click();
    await expect(page.getByTestId('diagnostics-export-result')).toBeVisible({ timeout: 60_000 });
    const kept = await readZipText(keptZip);
    const keptSessionEntry = [...kept.entries.keys()].find((name) => name.startsWith('sessions/'));
    const keptText = kept.entries.get(keptSessionEntry!)!;
    expect(keptText).toContain('机密标书.docx');
    expect(keptText).toContain('my report.docx');
    expect(keptText).not.toContain('C:\\\\Users');
    expect(keptText).not.toContain('TOOL_SECRET_BODY');
    for (const [name, content] of kept.entries) {
      if (name.startsWith('sessions/')) continue;
      expect(content, name).not.toContain('机密标书.docx');
      expect(content, name).not.toContain('my report.docx');
    }
    expect((await verifyBundle(keptZip)).ok).toBe(true);
  } finally {
    await app.close().catch(() => undefined);
  }
});

test('E2E (e) offline/abort renderer network + main fetch stays 0 during diagnostics export', async () => {
  const root = tempRoot('sparkii-e2e-e-');
  const { app, page } = await launchIsolatedApp(root);
  const networkRequests: string[] = [];
  page.on('request', (req) => {
    if (/^https?:/i.test(req.url())) networkRequests.push(req.url());
  });
  try {
    await page.route('http://**', (route) => route.abort());
    await page.route('https://**', (route) => route.abort());
    await app.evaluate(() => {
      const g = globalThis as unknown as { __e2eFetchCalls?: number; fetch: (...args: unknown[]) => Promise<unknown> };
      g.__e2eFetchCalls = 0;
      const original = g.fetch;
      g.fetch = (...args: unknown[]) => {
        g.__e2eFetchCalls = (g.__e2eFetchCalls ?? 0) + 1;
        void original;
        void args;
        return Promise.reject(new Error('network disabled in E2E'));
      };
    });
    await openFeedbackDialog(page);
    const zipPath = join(root, 'offline-export.zip');
    await patchSaveDialog(app, zipPath);
    const dialog = page.getByTestId('diagnostics-export-dialog');
    await dialog.getByRole('button', { name: '导出诊断包' }).click();
    await expect(page.getByTestId('diagnostics-export-result')).toBeVisible({ timeout: 60_000 });
    expect(networkRequests).toEqual([]);
    const fetchCalls = await app.evaluate(() => (globalThis as unknown as { __e2eFetchCalls?: number }).__e2eFetchCalls ?? 0);
    expect(fetchCalls).toBe(0);
    expect(existsSync(zipPath)).toBe(true);
    expect((await verifyBundle(zipPath)).ok).toBe(true);
  } finally {
    await app.close().catch(() => undefined);
  }
});

test('E2E (f) restart keeps problem code stable and same fingerprint dedupes into one row', async () => {
  const root = tempRoot('sparkii-e2e-f-');
  const dataDir = join(root, 'data');
  const userDataDir = join(root, 'user-data');
  const first = await launchIsolatedApp(root);
  let problemCode = '';
  let fingerprint = '';
  try {
    const meta = { message: '重复失败 E2E_DEDUPE', source: 'E2E', component: 'main', errorCode: 'E2E_DEDUPE' };
    const e1 = await first.page.evaluate((m) => window.sparkii.appendError({ ...m, id: 'dedupe-1', createdAt: Date.now() }), meta);
    const e2 = await first.page.evaluate((m) => window.sparkii.appendError({ ...m, id: 'dedupe-2', createdAt: Date.now() }), meta);
    expect(e1.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(e2.fingerprint).toBe(e1.fingerprint);
    expect(e2.problemCode).toBe(e1.problemCode);
    problemCode = e1.problemCode;
    fingerprint = e1.fingerprint;
    const page1 = await first.page.evaluate(() => window.sparkii.listErrorPage({ limit: 100 }));
    const rows1 = Array.isArray(page1?.rows) ? page1.rows : Array.isArray(page1?.items) ? page1.items : [];
    const matching1 = rows1.filter((row: { problemCode?: string }) => row.problemCode === problemCode);
    expect(matching1).toHaveLength(1);
    expect(matching1[0].occurrences).toBe(2);
    expect(matching1[0].fingerprint).toBe(fingerprint);
  } finally {
    await first.app.close().catch(() => undefined);
  }

  // Restart same isolated dataDir/userData via a fresh Electron launch.
  mkdirSync(join(root, 'documents', 'Sparkii', 'workspaces'), { recursive: true });
  const app = await electron.launch({
    args: [`--user-data-dir=${userDataDir}`, '.'],
    cwd: desktopRoot,
    env: {
      ...process.env, SPARKII_DATA_DIR: dataDir, SPARKII_USER_DATA_DIR: userDataDir,
      SPARKII_E2E_DOCUMENTS_DIR: join(root, 'documents'),
      SPARKII_CONTRACT_KNOWLEDGE_DISABLED: '1', SPARKII_AUDIT_RETENTION: 'off',
    },
    timeout: 120_000,
  });
  try {
    const page = await waitForMainWindow(app);
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60_000 }).catch(() => null);
    const dismiss = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
    if (await dismiss.count()) await dismiss.first().click();
    await page.waitForFunction(() => Boolean((window as unknown as { sparkii?: unknown }).sparkii), null, { timeout: 60_000 });
    await waitDiagnosticsReady(page);
    const pageBefore = await page.evaluate(() => window.sparkii.listErrorPage({ limit: 100 }));
    const rowsBefore = Array.isArray(pageBefore?.rows) ? pageBefore.rows : Array.isArray(pageBefore?.items) ? pageBefore.items : [];
    const matchingBefore = rowsBefore.filter((row: { problemCode?: string }) => row.problemCode === problemCode);
    expect(matchingBefore).toHaveLength(1);
    expect(matchingBefore[0]).toMatchObject({ fingerprint, problemCode, occurrences: 2 });
    const e3 = await page.evaluate(() => window.sparkii.appendError({
      id: 'dedupe-3', message: '重复失败 E2E_DEDUPE', source: 'E2E', component: 'main', errorCode: 'E2E_DEDUPE', createdAt: Date.now(),
    }));
    expect(e3.problemCode).toBe(problemCode);
    expect(e3.fingerprint).toBe(fingerprint);
    const pageAfter = await page.evaluate(() => window.sparkii.listErrorPage({ limit: 100 }));
    const rowsAfter = Array.isArray(pageAfter?.rows) ? pageAfter.rows : Array.isArray(pageAfter?.items) ? pageAfter.items : [];
    const matchingAfter = rowsAfter.filter((row: { problemCode?: string }) => row.problemCode === problemCode);
    expect(matchingAfter).toHaveLength(1);
    expect(matchingAfter[0].occurrences).toBe(3);
  } finally {
    await app.close().catch(() => undefined);
  }
});

test('E2E (g) 0.2.4 seq15 old package retained without audit; new-version seq regression rejected with verify-failed', async () => {
  const root = tempRoot('sparkii-e2e-g-');
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const kid = 'e2e-key-1';
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const keys = { [kid]: { pem: publicKey, notBefore: '2000-01-01T00:00:00.000Z', notAfter: '2099-12-31T23:59:59.000Z' } };
  const now = Date.parse('2026-12-31T00:00:00.000Z');
  const signEnvelope = (bytes: Buffer) => JSON.stringify({
    kid, signature: sign(null, signatureInput(bytes, kid), privateKey).toString('base64'),
  });
  function buildCompanion(version: string, sequence: number, over: Record<string, unknown> = {}) {
    const artifact = Buffer.from(`E2E-ARTIFACT-${version}-${sequence}`);
    const sha512 = createHash('sha512').update(artifact).digest('base64');
    const name = `Sparkii-${version}-win-x64.exe`;
    const release = {
      schemaVersion: 2, product: 'Sparkii', channel: 'stable', platform: 'win-x64', sequence,
      nonce: `e2e-nonce-${version}`, publishedAt: new Date(now - 3600_000).toISOString(),
      expiresAt: new Date(now + 72 * 3600_000).toISOString(), version, minSupportedVersion: '0.1.0',
      rollback: false, allowDowngrade: false, mandatory: false, mandatoryAfter: null,
      rollout: { percentage: 100, salt: 's' }, releaseNotes: { summary: 's', highlights: ['h'] },
      artifact: { name, bytes: artifact.length, sha512, url: `releases/${version}/${name}` },
      requires: { minOSBuild: '10.0.0', minFreeDiskBytes: 0 },
      ...over,
    };
    const releaseBytes = Buffer.from(JSON.stringify(release), 'utf8');
    const channel = {
      schemaVersion: 1, product: 'Sparkii', channel: 'stable', platform: 'win-x64', sequence,
      targetVersion: version, manifestPath: `releases/${version}/release.json`,
      manifestSha256: createHash('sha256').update(releaseBytes).digest('hex'),
      signaturePath: `releases/${version}/release.json.sig`, publishedAt: release.publishedAt,
    };
    const channelBytes = Buffer.from(JSON.stringify(channel), 'utf8');
    return {
      release, channel,
      files: {
        'release.json': releaseBytes,
        'release.json.sig': Buffer.from(signEnvelope(releaseBytes)),
        'channel.json': channelBytes,
        'channel.json.sig': Buffer.from(signEnvelope(channelBytes)),
        [name]: artifact,
      },
    };
  }
  function writePending(version: string, files: Record<string, Buffer>): string {
    const vdir = join(dataDir, 'updates', 'pending', version);
    mkdirSync(vdir, { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(vdir, name), body);
    return vdir;
  }
  const oldCompanion = buildCompanion('0.2.4', 15, { expiresAt: new Date(now - 1000).toISOString() });
  const oldDir = writePending('0.2.4', oldCompanion.files);
  const auditOld = { append: async () => ({}) };
  const oldLocals = await scanPending(dataDir, {
    currentVersion: '0.2.5', keys, lastSeenSequence: 16, nonceFor: () => null, now: () => now, audit: auditOld as any,
  });
  expect(oldLocals).toEqual([]);
  expect(existsSync(oldDir)).toBe(true);
  expect(readFileSync(join(oldDir, 'release.json')).length).toBeGreaterThan(0);

  // New version sequence regression must still be rejected and audited.
  const newCompanion = buildCompanion('0.2.6', 15);
  const newDir = writePending('0.2.6', newCompanion.files);
  const auditCalls: Array<Record<string, unknown>> = [];
  const newLocals = await scanPending(dataDir, {
    currentVersion: '0.2.5', keys, lastSeenSequence: 16, nonceFor: () => null, now: () => now,
    audit: { append: async (event: Record<string, unknown>) => { auditCalls.push(event); return {}; } } as any,
  });
  expect(newLocals).toEqual([]);
  expect(existsSync(newDir)).toBe(false);
  expect(auditCalls.some((call) => call.action === 'update.verify-failed' && /SEQUENCE_REGRESSION/.test(JSON.stringify(call)))).toBe(true);
});
