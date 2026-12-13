# P1b 渲染层：原始数据与复现方式

伴生报告：`2026-12-13-p1b-figure-onscreen.md`。本文只放原始数字、命令、截图与探针脚本。
代码：分支 `YueDJ/p1b-figure-onscreen`，base `997ea413`（origin/main 未前进）。
真机证据截图：`docs/superpowers/reports/p1b-shots/`（本机原始文件在 `.verify/ui/shots/`，`.verify/` 被 `.git/info/exclude` 排除）。

## 1. 真机（dev 构建 + 真实 Electron UI + 真实 Chromium 离屏渲染）

测试项目：`<worktree>/.verify/silver-pebble-3mf-test`（复制 `silver-pebble-3mf` 的 `project.json`、
`input/**`、`output/manuscript/**` 与 **7 份 `output/figures/*.json`，不含任何 .png/.drawio**）。
断言：工作区路径必须在本工作区 `.verify/` 前缀下（probe 里 fail fast）。

构建与运行：

```sh
pnpm --dir apps/desktop build:main
pnpm --dir apps/desktop build:renderer
node .verify/ui/probe2.mjs     # Playwright `_electron.launch`，SPARKII_DATA_DIR / --user-data-dir 都是临时目录
```

原始输出（2026-12-13，逐字）：

```text
2026-12-13T14:48:06.090Z CREATED {"ok":true,"sessionId":"01a26fe0-1488-759e-a082-ae5f7d457f48","workspacePath":"C:\\Users\\YDJ\\orca\\workspaces\\SparkiiDesktop-Pi\\p1b-figure-onscreen\\.verify\\silver-pebble-3mf-test"}
2026-12-13T14:48:07.362Z continue count 1
2026-12-13T14:48:08.919Z PROGRESS 正在补齐图表 6/7 at 1449 ms
2026-12-13T14:48:13.168Z CONVERGED 5698 ms progressShot true
2026-12-13T14:48:13.174Z STATES [{"name":"pending-涉水产品卫生许可批件附件页-7a6c57b5","state":"placeholder","ref":"resolved","version":""},{"name":"pending-信用中国_失信被执行人查询结果截图-4f1e653a","state":"placeholder","ref":"resolved","version":""},{"name":"pending-中国政府采购网严重违法失信记录查询截图-9ff81435","state":"placeholder","ref":"resolved","version":""},{"name":"pending-无重大违法记录声明函（盖章件）-b3701eee","state":"placeholder","ref":"resolved","version":""},{"name":"pending-财务审计报告或银行资信证明-5986ddd3","state":"placeholder","ref":"resolved","version":""},{"name":"pending-近三个月税收缴纳凭证-08abbf82","state":"placeholder","ref":"resolved","version":""},{"name":"pending-近三个月社保缴纳凭证-87211dc7","state":"placeholder","ref":"resolved","version":""},{"name":"water-process","state":"current","ref":"resolved","version":"2f2b63157970937f"},{"name":"iot-platform","state":"current","ref":"resolved","version":"9698ee969c437204"},{"name":"impl-org","state":"current","ref":"resolved","version":"ddeaf7bee4c42b01"},{"name":"impl-schedule","state":"current","ref":"resolved","version":"eafb565311a13557"},{"name":"install-flow","state":"current","ref":"resolved","version":"195f6faacde5ea91"},{"name":"pending-运维人员健康证明-b8694384","state":"placeholder","ref":"resolved","version":""},{"name":"pending-运维人员培训考核记录-cd7ff941","state":"placeholder","ref":"resolved","version":""},{"name":"ops-workflow","state":"current","ref":"resolved","version":"33f3cde63d36102d"},{"name":"emergency-flow","state":"current","ref":"resolved","version":"16654f63c101ecf6"},{"name":"pending-用户评价_感谢信-075c9162","state":"placeholder","ref":"resolved","version":""}]
2026-12-13T14:48:18.967Z SPEC_UPDATE 1171 ms 2f2b63157970937f -> 5d15a140f57eef69
2026-12-13T14:48:19.766Z FAILED_STATE failed 图表渲染失败
已试 1 次
图源不是合法 JSON
重试
编辑图源
删除引用
2026-12-13T14:48:19.879Z TOP_FAIL_BUTTON 1 图表异常 1
2026-12-13T14:48:20.833Z RETRY_BUTTON 1
2026-12-13T14:48:21.669Z RETRY_RECOVERED current
2026-12-13T14:48:22.575Z DELETE_PNG_TRANSITIONS current -> rendering at 823 ms
2026-12-13T14:48:22.710Z DONE
```

对照完成门：

| 指标 | 目标 | 实测 |
|---|---|---|
| 打开项目、不点按钮 ⇒ 7 张成品图自己出现 | ≤60s | **5698ms**（7/7 `current`） |
| 进度位显示「正在补齐图表 k/7」 | 有 | **6/7 @1449ms**（截图 `01-progress-slot.png`） |
| 改一张 spec，不切章换图 | ≤1.5s | **1171ms**（`data-figure-version` 与 `<img src>` 都变） |
| 失败红卡 + 人话原因 + 三出口 | 有 | `failed` +「图源不是合法 JSON」+ 重试/编辑图源/删除引用（截图 `05-failed-card.png`） |
| 失败清单可从顶栏打开 | 有 | 「图表异常 1」→ `PayloadDialog`（截图 `06-failures-dialog.png`） |
| 点「重试」恢复 | 有 | `failed` → `current`（截图 `07-retry-recovered.png`） |
| 删一张 PNG | 完成门写“红卡 + 重试”，设计表写 `stale` 自动重编 | **`current → rendering → current` 823ms**，无红卡（截图 `08-delete-png-recovered.png`） |

截图（逐张）：

```text
docs/superpowers/reports/p1b-shots/01-progress-slot.png             正在补齐图表 6/7（定高槽位）
docs/superpowers/reports/p1b-shots/02-seven-figures-full.png        工作台：第 5 章图位已出图
docs/superpowers/reports/p1b-shots/03-chapter-6.png                 第 6 章
docs/superpowers/reports/p1b-shots/03-chapter-7.png                 第 7 章
docs/superpowers/reports/p1b-shots/03-chapter-8.png                 第 8 章
docs/superpowers/reports/p1b-shots/03-figure-{emergency-flow,iot-platform,impl-org,impl-schedule,install-flow,ops-workflow,water-process}.png
docs/superpowers/reports/p1b-shots/04-spec-updated.png              改 spec 后重读的新 blob
docs/superpowers/reports/p1b-shots/05-failed-card.png               红卡 + 原因 + 三出口
docs/superpowers/reports/p1b-shots/06-failures-dialog.png           失败清单弹窗（JSON + 复制）
docs/superpowers/reports/p1b-shots/07-retry-recovered.png           点重试后的成品图
docs/superpowers/reports/p1b-shots/08-delete-png-recovered.png      删 PNG 后自动补回
```

## 2. 单测 / 类型检查 / 全量

新增用例（本机 `vitest run`）：

```text
apps/desktop/test/figure-onscreen.test.tsx         26 tests
apps/desktop/test/figure-pipeline-actions.test.ts   3 tests
apps/desktop/test/figure-refs.test.ts               4 tests
apps/desktop/test/preload-api.test.ts               2 tests（方法名清单 +3）
```

定向回归（6 个文件）：

```text
Test Files  6 passed (6)
     Tests  55 passed (55)
```

`pnpm -r typecheck`：

```text
packages/ui typecheck: Done
apps/desktop typecheck: Done        # tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.electron.json
```

全量（本机最终代码）：

```text
Test Files  2 failed | 404 passed | 3 skipped (409)
     Tests  2 failed | 4677 passed | 19 skipped (4698)
Duration  206.04s
```

失败集（**不在改动集内**，与 P1a 报告同因：本机 Pi 装了 `orca-cli` / `orca-computer-use` / `orchestration`
与 `web_fetch` / `web_search`）：

1. `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`：`skills` 期望仅 `skill-alpha`，实收多 3 个本机 skill。
2. `packages/agent-host/test/pi-sdk-host-tools.test.ts`：未配置 saddle 时期望 `[]`，实收 `web_fetch, web_search`。

CI（`.github/workflows/ci.yml` = `pnpm test`，PR #137，run 49125069194，head `199a851c`）：

```text
Test Files  405 passed | 4 skipped (409)
     Tests  4651 passed | 47 skipped (4698)
  Duration  168.09s
```

run 日志里的失败文件集为空（`grep -E "FAIL|Test Files|Tests  "` 无 FAIL 行）。
本机 2 条环境失败在 CI 上不存在（runner 没有本机 skill 目录 / web 工具），与 P1a 记录同因。

## 3. 探针脚本（逐字，本机 `.verify/ui/probe2.mjs`，不进仓库）

```js
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const require = createRequire(resolve('apps/desktop/package.json'));
const { _electron: electron } = require('@playwright/test');
const dataDir = mkdtempSync(join(tmpdir(), 'p1b-ui-'));
const workspace = resolve('.verify/silver-pebble-3mf-test');
if (!workspace.startsWith(resolve('.verify'))) throw new Error('workspace outside .verify');
const out = resolve('.verify/ui'); const shots = join(out, 'shots');
const log = (...a) => console.log(new Date().toISOString(), ...a);
const app = await electron.launch({ args: ['.', '--user-data-dir=' + mkdtempSync(join(tmpdir(), 'p1b-userdata-'))], cwd: resolve('apps/desktop'), env: { ...process.env, SPARKII_DATA_DIR: dataDir } });
const page = await app.firstWindow();
page.on('pageerror', (e) => log('PAGEERROR', e.message));
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(1200);
const skip = page.getByText('先不登录，只用本地 Agent', { exact: true });
if (await skip.count()) { await skip.click(); await page.waitForTimeout(1800); }
log('CREATED', JSON.stringify(await page.evaluate(async (workspacePath) => window.sparkii.createSession({ profileId: 'bid-writing', workspacePath, workspaceKind: 'user' }), workspace)));
await page.getByTestId('agent-nav-bid-writing').click();
await page.waitForTimeout(1200);
const cont = page.getByText('继续写作', { exact: true }).first();
log('continue count', await cont.count());
await cont.click();

// ① 不点任何按钮：进度位出现（rendering）→ 7 张图自己出现。
let progressShot = false;
const started = Date.now();
for (let i = 0; i < 120; i += 1) {
  const text = await page.locator('.bw-fig-progress-text').first().textContent().catch(() => null);
  if (text) {
    log('PROGRESS', text.trim(), 'at', Date.now() - started, 'ms');
    await page.locator('[data-figure-state="rendering"]').first().screenshot({ path: join(shots, '01-progress-slot.png') }).catch(() => {});
    progressShot = true;
    break;
  }
  if (await page.locator('img.bw-fig-img').count() >= 7) break;
  await page.waitForTimeout(100);
}
await page.waitForFunction(() => document.querySelectorAll('img.bw-fig-img').length >= 7, null, { timeout: 60000 });
await page.waitForFunction(() => document.querySelectorAll('[data-figure-state="rendering"]').length === 0, null, { timeout: 60000 });
const convergeMs = Date.now() - started;
log('CONVERGED', convergeMs, 'ms', 'progressShot', progressShot);
const states = await page.locator('[data-figure-state]').evaluateAll((els) => els.map((e) => ({
  name: e.getAttribute('data-figure-name'), state: e.getAttribute('data-figure-state'), ref: e.getAttribute('data-figure-ref'), version: e.getAttribute('data-figure-version'),
})));
log('STATES', JSON.stringify(states));
await page.screenshot({ path: join(shots, '02-seven-figures-full.png'), fullPage: true });
for (const s of states) {
  const loc = page.locator(`[data-figure-name="${s.name}"]`).first();
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  await loc.screenshot({ path: join(shots, `03-figure-${s.name}.png`) }).catch(() => {});
}
for (const id of ['6', '7', '8']) {
  const ch = page.locator(`[data-testid="chapter-${id}"]`).first();
  if (await ch.count()) { await ch.click(); await page.waitForTimeout(500); await page.screenshot({ path: join(shots, `03-chapter-${id}.png`) }); }
}

// ② 改一张 spec，不切章：正文 ≤1.5s 换图。
const specPath = join(workspace, 'output/figures/water-process.json');
const spec = JSON.parse(readFileSync(specPath, 'utf8'));
const beforeVersion = states.find((s) => s.name === 'water-process')?.version;
const beforeImg = await page.locator('[data-figure-name="water-process"] img').first().getAttribute('src').catch(() => null);
spec.title = `${spec.title}（改）`;
const t0 = Date.now();
writeFileSync(specPath, JSON.stringify(spec, null, 2));
await page.waitForFunction(([name, before, beforeSrc]) => {
  const el = [...document.querySelectorAll('[data-figure-name]')].find((e) => e.getAttribute('data-figure-name') === name);
  const v = el && el.getAttribute('data-figure-version');
  const src = el?.querySelector('img')?.getAttribute('src');
  return Boolean(v && v !== before && src && src !== beforeSrc);
}, ['water-process', beforeVersion, beforeImg], { timeout: 5000 });
const updateMs = Date.now() - t0;
log('SPEC_UPDATE', updateMs, 'ms', beforeVersion, '->', await page.locator('[data-figure-name="water-process"]').first().getAttribute('data-figure-version'));
await page.waitForTimeout(400);
await page.locator('[data-figure-name="water-process"]').first().screenshot({ path: join(shots, '04-spec-updated.png') });

// ③ 失败红卡：写坏一张 spec（出图失败），红卡必须带人话原因 + 三个出口。
const failPath = join(workspace, 'output/figures/impl-org.json');
const goodSpec = readFileSync(failPath, 'utf8');
writeFileSync(failPath, '{ 这不是合法 JSON');
await page.waitForFunction(() => [...document.querySelectorAll('[data-figure-state="failed"]')].some((e) => e.getAttribute('data-figure-name') === 'impl-org'), null, { timeout: 20000 }).catch(() => {});
const failedNode = page.locator('[data-figure-name="impl-org"]').first();
log('FAILED_STATE', await failedNode.getAttribute('data-figure-state'), await failedNode.innerText().catch(() => ''));
await failedNode.screenshot({ path: join(shots, '05-failed-card.png') });
// 失败清单弹窗（顶栏入口）
const dlgBtn = page.getByTestId('figure-failures-open-topbar');
log('TOP_FAIL_BUTTON', await dlgBtn.count(), await dlgBtn.innerText().catch(() => ''));
if (await dlgBtn.count()) { await dlgBtn.click(); await page.waitForTimeout(400); await page.screenshot({ path: join(shots, '06-failures-dialog.png') }); await page.getByTestId('figure-failures-dialog-close').click().catch(async () => { await page.keyboard.press('Escape'); }); }

// ④ 修好 spec 后点「重试」→ 管线补出来。先让 watcher 看到修复，再点重试。
writeFileSync(failPath, goodSpec);
await page.waitForTimeout(150);
const retry = page.locator('[data-figure-name="impl-org"] [data-figure-action="retry"]').first();
log('RETRY_BUTTON', await retry.count());
if (await retry.count()) { await retry.click(); }
await page.waitForFunction((name) => {
  const el = [...document.querySelectorAll('[data-figure-name]')].find((e) => e.getAttribute('data-figure-name') === name);
  const img = el?.querySelector('img');
  return el?.getAttribute('data-figure-state') === 'current' && Boolean(img?.getAttribute('src'));
}, 'impl-org', { timeout: 20000 });
await page.waitForTimeout(600);
log('RETRY_RECOVERED', await page.locator('[data-figure-name="impl-org"]').first().getAttribute('data-figure-state'));
await page.locator('[data-figure-name="impl-org"]').first().screenshot({ path: join(shots, '07-retry-recovered.png') });

// ⑤ 删一张 PNG：状态会自己从 stale/rendering 回到 current（设计 §6 自动重编），记录原始状态序列。
const pngPath = join(workspace, 'output/figures/impl-schedule.png');
rmSync(pngPath, { force: true });
const seen = new Set();
const delT0 = Date.now();
for (let i = 0; i < 200; i += 1) {
  const st = await page.locator('[data-figure-name="impl-schedule"]').first().getAttribute('data-figure-state').catch(() => null);
  if (st) seen.add(st);
  const img = await page.locator('[data-figure-name="impl-schedule"] img').count().catch(() => 0);
  if (st === 'current' && seen.size > 1 && img > 0) break;
  await page.waitForTimeout(100);
}
log('DELETE_PNG_TRANSITIONS', [...seen].join(' -> '), 'at', Date.now() - delT0, 'ms');
await page.locator('[data-figure-name="impl-schedule"]').first().screenshot({ path: join(shots, '08-delete-png-recovered.png') });
log('DONE');
await app.close();
```
