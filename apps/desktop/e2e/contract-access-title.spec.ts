import { test, expect, _electron as electron } from '@playwright/test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const desktopRoot = join(repoRoot, 'apps', 'desktop');
const fixturePdf = join(desktopRoot, 'test', 'fixtures', 'electronic.pdf');

function contractSessionTitle(fileName: string): string {
  const base = fileName.replace(/\.[^./\\]+$/, '').trim().slice(0, 20);
  return base || '合同审核';
}

function localContractUserKey(): string {
  return createHash('sha256').update('\nunknown', 'utf8').digest('hex').slice(0, 16);
}

test('contract review: chooser + real drop on Chinese/non-ASCII PDF path use controlled grant and publish filename title', async () => {
  test.setTimeout(240_000);
  const root = mkdtempSync(join(tmpdir(), 'contract-access-title-e2e-'));
  const dataDir = join(root, 'data');
  const userData = join(root, 'userData');
  mkdirSync(dataDir, { recursive: true });
  const chooserPdf = join(root, '易选_合同（中文）_20261225.pdf');
  const dropPdf = join(root, '拖拽_合同（测试）_20261225.pdf');
  copyFileSync(fixturePdf, chooserPdf);
  copyFileSync(fixturePdf, dropPdf);

  const app = await electron.launch({
    args: [`--user-data-dir=${userData}`, '.'],
    cwd: desktopRoot,
    env: {
      ...process.env,
      SPARKII_DATA_DIR: dataDir,
      SPARKII_E2E_DOCUMENT: chooserPdf,
      SPARKII_CONTRACT_KNOWLEDGE_DISABLED: '1',
    },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60_000 }).catch(() => null);
    const dismiss = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
    if (await dismiss.count()) await dismiss.first().click();
    await page.getByTestId('agent-card-contract-review').click({ timeout: 60_000 });
    await page.getByTestId('dropzone').waitFor({ timeout: 60_000 });

    // 旧的任意路径 grant API 必须不存在；伪造 File 不能取得本地路径授权
    const surfaceApi = await page.evaluate(() => ({
      hasGrantDocumentPath: 'grantDocumentPath' in window.sparkii,
      hasGrantDroppedDocument: typeof window.sparkii.grantDroppedDocument === 'function',
    }));
    expect(surfaceApi).toEqual({ hasGrantDocumentPath: false, hasGrantDroppedDocument: true });
    const forged = await page.evaluate(async () => {
      const fake = new File(['x'], 'secret.pdf', { type: 'application/pdf' });
      (fake as unknown as { path?: string }).path = 'C:/Users/me/secret.pdf';
      return window.sparkii.grantDroppedDocument(fake);
    });
    expect(forged).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });

    // chooser path
    await page.getByTestId('upload').click();
    await page.getByTestId('confirm-contract-type').waitFor({ timeout: 120_000 });
    const sessionsAfterChooser = await page.evaluate(() => window.sparkii.listChatSessions('contract-review', { includeEmpty: true }));
    expect(sessionsAfterChooser.some((s) => s.title === contractSessionTitle('易选_合同（中文）_20261225.pdf'))).toBe(true);
    expect(sessionsAfterChooser.some((s) => typeof s.title === 'string' && s.title.includes('<skill'))).toBe(false);

    // ungranted drop path must be denied by the real main-process fence
    const sessionId = sessionsAfterChooser[0]?.id;
    const denied = await page.evaluate(async ({ sessionId, path }) => {
      try {
        const res = await window.sparkii.contractPreflight({ sessionId, documentPath: path, source: 'drop' });
        return res;
      } catch (error) {
        return { thrown: String((error as Error)?.message ?? error) };
      }
    }, { sessionId, path: dropPdf });
    expect(denied).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });

    // reset and perform a real Chromium drag-and-drop with a native file path
    await page.getByRole('button', { name: '取消' }).click();
    await page.getByTestId('dropzone').waitFor({ timeout: 30_000 });
    const box = await page.getByTestId('dropzone').boundingBox();
    if (!box) throw new Error('dropzone has no bounding box');
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    const cdp = await page.context().newCDPSession(page);
    const data = { items: [], files: [dropPdf], dragOperationsMask: 1 };
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data });
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data });
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', x, y, data });
    await page.getByTestId('confirm-contract-type').waitFor({ timeout: 120_000 });
    const sessionsAfterDrop = await page.evaluate(() => window.sparkii.listChatSessions('contract-review', { includeEmpty: true }));
    expect(sessionsAfterDrop.some((s) => s.title === contractSessionTitle('拖拽_合同（测试）_20261225.pdf'))).toBe(true);
    expect(sessionsAfterDrop.some((s) => typeof s.title === 'string' && s.title.includes('<skill'))).toBe(false);
  } finally {
    await app.close().catch(() => undefined);
  }
});

test('historical contract session backfill shows filename in sidebar and never overwrites existing title', async () => {
  test.setTimeout(120_000);
  const root = mkdtempSync(join(tmpdir(), 'contract-title-backfill-e2e-'));
  const dataDir = join(root, 'data');
  const userData = join(root, 'userData');
  const sessionsDir = join(dataDir, 'pi-agent', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const userKey = localContractUserKey();
  const workspaceDir = join(root, 'Sparkii', 'workspaces', 'contract-review', 'hist-key');
  mkdirSync(workspaceDir, { recursive: true });

  const seedSession = (id: string, existingName?: string) => {
    const file = join(sessionsDir, `${id}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-12-25T00:00:00.000Z', cwd: workspaceDir }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-25T00:00:01.000Z', message: { role: 'user', content: '<skill name="contract_review_group" location="C:/skills">x</skill>' } }),
    ];
    if (existingName) {
      lines.push(JSON.stringify({ type: 'session_info', id: 'n1', parentId: 'm1', timestamp: '2026-12-25T00:00:02.000Z', name: existingName }));
    }
    writeFileSync(file, lines.join('\n'), 'utf8');
    return file;
  };
  const seedReviewMeta = (reviewId: string, sessionId: string, fileName: string) => {
    const dir = join(dataDir, 'contract-review', 'users', userKey, 'reviews', reviewId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      reviewId,
      sessionId,
      userKey,
      owner: { userKey, sessionId },
      scopeKey: 'local',
      documentPath: `C:/tmp/${fileName}`,
      document: { fileName, path: `C:/tmp/${fileName}`, kind: 'pdf' },
      input: {},
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      status: 'completed',
      seedVersion: 'seed',
      configSource: 'builtin',
      configVersion: null,
      lawLibrary: { id: '', version: '', checksum: '', snapshotSource: 'none' },
    }), 'utf8');
  };

  const backfillFile = seedSession('hist-contract-1');
  const namedFile = seedSession('hist-named-1', '我改的名字');
  seedReviewMeta('rv_11111111-1111-4111-8111-111111111111', 'hist-contract-1', '历史合同（2026）.pdf');
  seedReviewMeta('rv_22222222-2222-4222-8222-222222222222', 'hist-named-1', '覆盖合同.pdf');

  const app = await electron.launch({
    args: [`--user-data-dir=${userData}`, '.'],
    cwd: desktopRoot,
    env: {
      ...process.env,
      SPARKII_DATA_DIR: dataDir,
      SPARKII_CONTRACT_KNOWLEDGE_DISABLED: '1',
    },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60_000 }).catch(() => null);
    const dismiss = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
    if (await dismiss.count()) await dismiss.first().click();
    await page.getByTestId('agent-card-contract-review').click({ timeout: 60_000 });
    await page.getByTestId('dropzone').waitFor({ timeout: 60_000 });
    const backfilledRow = page.getByTestId('session-hist-contract-1');
    await expect(backfilledRow).toBeVisible({ timeout: 30_000 });
    await expect(backfilledRow).toContainText('历史合同（2026）');
    await expect(backfilledRow).not.toContainText('<skill');
    const namedRow = page.getByTestId('session-hist-named-1');
    await expect(namedRow).toBeVisible({ timeout: 30_000 });
    await expect(namedRow).toContainText('我改的名字');
    await expect(namedRow).not.toContainText('覆盖合同');
    expect(readFileSync(backfillFile, 'utf8')).toContain('"name":"历史合同（2026）"');
    expect(readFileSync(namedFile, 'utf8')).toContain('"name":"我改的名字"');
    expect(readFileSync(namedFile, 'utf8')).not.toContain('覆盖合同');
  } finally {
    await app.close().catch(() => undefined);
  }
});
