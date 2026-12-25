import { test, expect, _electron as electron } from '@playwright/test';
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const fixturePdf = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'electronic.pdf');

test('contract review: chooser + real drop on Chinese/non-ASCII PDF path publish filename title', async () => {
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
    cwd: join(repoRoot, 'apps', 'desktop'),
    env: {
      ...process.env,
      SPARKII_DATA_DIR: dataDir,
      SPARKII_E2E_DOCUMENT: chooserPdf,
      SPARKII_CONTRACT_KNOWLEDGE_DISABLED: '1',
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60_000 }).catch(() => null);
  const dismiss = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
  if (await dismiss.count()) await dismiss.first().click();
  await page.getByTestId('agent-card-contract-review').click({ timeout: 60_000 });
  await page.getByTestId('dropzone').waitFor({ timeout: 60_000 });

  // chooser path
  await page.getByTestId('upload').click();
  await page.getByTestId('confirm-contract-type').waitFor({ timeout: 120_000 });
  const afterChooser = await page.locator('body').innerText();
  expect(afterChooser).toContain('易选_合同（中文）');
  expect(afterChooser).not.toContain('<skill');

  // ungranted drop path must be denied by the real main-process fence
  const sessions = await page.evaluate(() => window.sparkii.listChatSessions('contract-review', { includeEmpty: true }));
  const sessionId = sessions[0]?.id;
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
  const afterDrop = await page.locator('body').innerText();
  expect(afterDrop).toContain('拖拽_合同（测试）');
  expect(afterDrop).not.toContain('<skill');

  await app.close();
});
