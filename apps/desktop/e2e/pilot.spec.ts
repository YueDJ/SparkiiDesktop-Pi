import { test, expect, _electron as electron } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test.skip(process.env.SPARKII_SKIP_LLM === '1');

test('contract review pilot acceptance', async () => {
  // The full contract-review flow runs live model calls plus a 120s approval
  // wait, so the default 30s test timeout is not enough.
  test.setTimeout(360_000);
  const fixture = join(mkdtempSync(join(tmpdir(), 'pilot-')), 'contract.txt');
  writeFileSync(fixture, '合同标的：设备采购。付款：验收后 30 日。违约责任：逾期按日万分之五。');
  const dataDir = mkdtempSync(join(tmpdir(), 'pilot-data-'));
  const exportDir = mkdtempSync(join(tmpdir(), 'pilot-export-'));
  const app = await electron.launch({
    args: ['dist-electron/main/index.js'],
    env: {
      ...process.env,
      SPARKII_PROFILE_DIR: join(repoRoot, 'apps/desktop/agents/contract-review'),
      SPARKII_DATA_DIR: dataDir,
      SPARKII_E2E_DOCUMENT: fixture,
      SPARKII_E2E_EXPORT_DIR: exportDir,
    },
  });
  const page = await app.firstWindow();
  // W6 工作台：上传 → 确认条（真实 contractPreflight）→ 开始审核 → 进度/结果 → 导出（W5 审批门）
  await page.getByTestId('agent-card-contract-review').click();
  await expect(page.getByTestId('contract-workbench')).toBeVisible();
  await expect(page.getByTestId('dropzone')).toBeVisible();
  await page.getByTestId('upload').click();
  await expect(page.getByTestId('confirm-contract-type')).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId('confirm-checklist')).toBeVisible();
  await page.getByTestId('start-review').click();
  await expect(page.getByTestId('contract-progress')).toBeVisible({ timeout: 60_000 });
  const openResult = page.getByTestId('open-result');
  await expect(openResult).toBeEnabled({ timeout: 300_000 });
  await openResult.click();
  await expect(page.getByTestId('result-summary')).toBeVisible({ timeout: 60_000 });
  // 导出：真实 W5 服务生成 docx → report.export 审批门（写操作右侧面板）→ 允许 → 固定目录写入
  await page.getByTestId('open-export').click();
  await expect(page.getByTestId('export-panel')).toBeVisible();
  await page.getByTestId('export-submit').click();
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: 300_000 });
  await page.getByRole('button', { name: '允许' }).first().click();
  await expect(page.getByTestId('export-success')).toBeVisible({ timeout: 120_000 });
  await app.close();
});
