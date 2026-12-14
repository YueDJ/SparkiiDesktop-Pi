/**
 * 真机导出（P1 剩余七项 + P2 八条）：只写**本工作区副本** `tmp-real/`。
 *
 * 写盘前断言路径前缀；导出后断言 docx 落在副本里。
 * 副本的 7 份 figure JSON 已追加换行（spec 版本变化）→ 管线用本轮渲染器重画
 * （12.67px = 9.5pt、灰阶 tone-0…5 第二编码），不是旧 PNG。
 */
import { _electron as electron } from '@playwright/test';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve('../../');
const dataDir = join(ROOT, 'tmp-real', 'data');
const workspacePath = join(ROOT, 'tmp-real', 'workspaces', 'silver-pebble-3mf');
const outDir = join(ROOT, 'tmp-real', 'shots');
const docx = join(workspacePath, 'output', 'final', '投标文件.docx');
if (!docx.startsWith(workspacePath)) throw new Error(`refuse out of copy: ${docx}`);
mkdirSync(outDir, { recursive: true });

const app = await electron.launch({
  args: ['dist-electron/main/index.js'],
  env: { ...process.env, SPARKII_DATA_DIR: dataDir, SPARKII_DOCX_CONVERT: 'D:/software/wps/WPS Office/12.1.0.29690/office6/kwpsconvert.exe' },
});
const page = await app.firstWindow();
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(5000);
const local = page.getByText('先不登录，只用本地 Agent');
if (await local.count()) { await local.first().click(); await page.waitForTimeout(4000); }
await page.getByTestId('agent-nav-bid-writing').click();
await page.waitForTimeout(24000);
const session = await page.evaluate(async (ws) => {
  const api = window.sparkii;
  return api.createSession({ profileId: 'bid-writing', workspacePath: ws, workspaceKind: 'auto' });
}, workspacePath);
console.log('createSession', JSON.stringify(session));
// createSession 只写会话；项目列表按会话目录对账。刷新一次让副本这一行上屏。
await page.reload();
await page.waitForTimeout(6000);
const local2 = page.getByText('先不登录，只用本地 Agent');
if (await local2.count()) { await local2.first().click(); await page.waitForTimeout(4000); }
await page.getByTestId('agent-nav-bid-writing').click();
await page.waitForTimeout(12000);
await page.locator('input[placeholder*="项目名"]').first().fill('常州');
await page.waitForTimeout(2500);
const copyRow = page.getByTestId('project-open-bid-p1p2-copy');
await copyRow.waitFor({ timeout: 20000 });
await copyRow.click();
console.log('opened copy');
await page.waitForTimeout(12000);
await page.getByTestId('figures-reconcile').click();
console.log('clicked reconcile, waiting for redraw');
// 7 张真图重绘：每张 1–3 秒；额外等待 40 秒确保管线稳定。
await page.waitForTimeout(40000);
const figureState = await page.evaluate(() => document.body.innerText.match(/图表[^\n]*/g)?.slice(-8) ?? []);
console.log('figure UI', JSON.stringify(figureState));
await page.getByTestId('export-word').click();
console.log('clicked export');
for (let i = 0; i < 120; i += 1) {
  if (existsSync(docx)) break;
  await page.waitForTimeout(2000);
}
await page.waitForTimeout(4000);
const ui = await page.evaluate(() => ({
  status: document.querySelector('[data-testid=status-slot]')?.textContent ?? '',
  materials: document.querySelector('[data-testid=export-materials-summary]')?.textContent ?? '',
  blocked: document.querySelector('[data-testid=export-blocked]')?.textContent ?? '',
  findings: document.querySelector('[data-testid=export-findings-summary]')?.textContent ?? '',
  gate: document.querySelector('[data-testid=export-gate-dialog]')?.textContent ?? '',
  toast: document.body.innerText.match(/已导出[^\n]*/g) ?? [],
}));
console.log(JSON.stringify(ui, null, 1));
await page.screenshot({ path: join(outDir, 'export-done.png'), fullPage: false });
console.log('docx exists:', existsSync(docx), existsSync(docx) ? statSync(docx).size : 0);
if (!existsSync(docx)) throw new Error('export did not land in the copy: ' + docx);
await app.close();
