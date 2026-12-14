/**
 * 真机导出（本轮 P0/P1 修复的 before/after 证据）。
 *
 * 用**我自己的工作区副本**（默认 `tmp-real/workspaces/silver-pebble-3mf`）与**数据目录副本**
 * （`tmp-real/data`），绝不碰原项目：写盘前断言路径前缀，导出后再断言文件落在副本里。
 *
 * 准备（一次性，不进仓库）：
 *  1. `tmp-real/workspaces/silver-pebble-3mf` = 项目工作区副本（10 章 + 7 张图 + 占位图）；
 *  2. 副本 `project.json` 的 `id` 改成 `bid-p0-copy`、`workspacePath` 指向副本（列表里因此能精确点到副本那一行）；
 *  3. `tmp-real/data` = `%LOCALAPPDATA%/SparkiiDesktop/data` 的副本（`SPARKII_DATA_DIR`）。
 *
 * 流程：启动 dev 构建 → 跳过登录 → 打开标书写作 → `createSession` 把会话绑到副本
 * → 按 testid 点**副本**那一行 → 点「导出 Word」→ 等 docx 落盘（写错目录直接抛错）。
 */
import { _electron as electron } from '@playwright/test';
import { mkdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve('../../'); // apps/desktop → repo root
const dataDir = join(ROOT, 'tmp-real', 'data');
const workspacePath = join(ROOT, 'tmp-real', 'workspaces', 'silver-pebble-3mf');
const outDir = join(ROOT, 'tmp-real', 'shots');
const docx = join(workspacePath, 'output', 'final', '投标文件.docx');

// 写盘前断言前缀：任何路径跑到副本外面都是 bug，直接退出。
if (!docx.startsWith(workspacePath)) throw new Error(`refuse: out of copy: ${docx}`);
mkdirSync(outDir, { recursive: true });
if (existsSync(docx)) {
  throw new Error(`already exists: ${docx} — 先清 output/final（本脚本不删文件）`);
}

const app = await electron.launch({
  args: ['dist-electron/main/index.js'],
  env: { ...process.env, SPARKII_DATA_DIR: dataDir },
});
const page = await app.firstWindow();
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(5000);
const local = page.getByText('先不登录，只用本地 Agent');
if (await local.count()) {
  await local.first().click();
  await page.waitForTimeout(4000);
}
await page.getByTestId('agent-nav-bid-writing').click();
await page.waitForTimeout(24000);

// 把会话绑到副本工作区（原会话指着原项目；不碰它）。
const session = await page.evaluate(async (ws) => {
  const api = window.sparkii;
  const created = await api.createSession({ profileId: 'bid-writing', workspacePath: ws, workspaceKind: 'auto' });
  return created;
}, workspacePath);
console.log('createSession', JSON.stringify(session));

await page.locator('input[placeholder*="项目名"]').first().fill('常州');
await page.waitForTimeout(2500);
// 只点**副本**那一行（project.json 里的 id 改成 bid-p0-copy）：原项目行还在列表里，
// 点错一行就会把文件写进原项目——这里按 testid 精确点。
const rows = page.locator('[data-testid^="project-open-"]');
console.log('rows', await rows.count());
const copyRow = page.getByTestId('project-open-bid-p0-copy');
await copyRow.waitFor({ timeout: 20000 });
await copyRow.click();
await page.waitForTimeout(12000);
await page.getByTestId('figures-reconcile').click();
await page.waitForTimeout(15000);

await page.getByTestId('export-word').click();
console.log('clicked export');
for (let i = 0; i < 90; i += 1) {
  if (existsSync(docx)) break;
  await page.waitForTimeout(2000);
}
await page.waitForTimeout(3000);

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
if (!existsSync(docx)) {
  // 写错目录是最坏的 bug：立刻停下，别继续在被写的地方做任何事。
  throw new Error('export did not land in the copy: ' + docx);
}
await app.close();
