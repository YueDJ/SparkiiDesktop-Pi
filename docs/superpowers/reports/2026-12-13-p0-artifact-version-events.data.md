# P0 真机测量原始数据（20 轮：写盘 → 正文可见）

配套报告：`docs/superpowers/reports/2026-12-13-p0-artifact-version-events.md`

## 环境与构建

- 机器：Windows（本机），Node 26.14.0，pnpm 9.15.9，Electron 44（dev 构建，未打包）。
- 构建：`cd apps/desktop && pnpm build:renderer && pnpm build:main`（与 `start.cmd` 同产物；`start.cmd` 的 `Source: <branch> @ <sha>` 即 `YueDJ/p0-artifact-versions @ b846e6fe`，测量在提交后重跑以对上 sha）。
- 数据目录：临时 `SPARKII_DATA_DIR`；Electron `--user-data-dir` 也用临时目录（单实例锁按 userData 走，不跟用户正在跑的实例抢锁）。
- **工作区**：`<repo>/.p0-measure/ws-*`（`mkdtempSync`），脚本在启动前就断言 `resolve(workspacePath).startsWith(resolve(<repo>/.p0-measure) + sep)`；再用 `artifactsResolveWorkspace`/`createSession` 返回的 workspacePath 断言一次。不满足直接 fail fast（不靠 `app.getPath('documents')` 重定向）。
- 写盘方 = **宿主 Node 进程**（`writeFileSync` temp + `renameSync`），模拟智能体工具写盘，**不经过渲染层 IPC**；两次写盘间隔 400ms。
- 计时：页面 `performance.timeOrigin + performance.now()` 记检测时刻；宿主在 rename 前记 `Date.now()`；`latencyMs = 检测 − 写盘`（同一台机器，含 fs.watch 传播 + fenced 读 + sha256 + IPC + 重读 + React 渲染 + DOM 变更）。
- 分位数：升序后 nearest-rank，`p = values[ceil(p/100 × n) − 1]`。

## 第 1 次运行（当时代码 = 分支工作树，未提交；20 轮全中）

| 轮 | ms | 轮 | ms | 轮 | ms | 轮 | ms |
|---|---|---|---|---|---|---|---|
| 1 | 338 | 6 | 256 | 11 | 236 | 16 | 241 |
| 2 | 300 | 7 | 258 | 12 | 225 | 17 | 225 |
| 3 | 252 | 8 | 290 | 13 | 254 | 18 | 282 |
| 4 | 241 | 9 | 264 | 14 | 299 | 19 | 247 |
| 5 | 285 | 10 | 214 | 15 | 209 | 20 | 219 |

`min 209 / p50 252 / p95 300 / max 338`（20 轮全部在首次轮询内出现，无超时轮）。

## 第 2 次运行（提交 `b846e6fe` 后重新 `build:renderer` + `build:main`；报告采用的数字）

| 轮 | ms | 轮 | ms | 轮 | ms | 轮 | ms |
|---|---|---|---|---|---|---|---|
| 1 | 483 | 6 | 268 | 11 | 278 | 16 | 219 |
| 2 | 319 | 7 | 342 | 12 | 281 | 17 | 230 |
| 3 | 375 | 8 | 315 | 13 | 332 | 18 | 187 |
| 4 | 274 | 9 | 288 | 14 | 240 | 19 | 204 |
| 5 | 339 | 10 | 296 | 15 | 297 | 20 | 229 |

`min 187 / p50 281 / p95 375 / max 483`。

原始 JSON（第 2 次）：`.p0-measure/raw-samples.json`（目录已 gitignore，清理用 `git clean -fdx .p0-measure`）。

## 一轮样本（逐字段）

```json
{ "round": 1,
  "marker": "P0MEASURE-1-<sha1 前 8 位>",
  "write": "writeFileSync(<ws>/output/manuscript/.p0-1.tmp) → renameSync → 01-章节一.md（Date.now() 记在 rename 前）",
  "detect": "页面 MutationObserver 命中 document.body.textContent.includes(marker)，返回 performance.timeOrigin + performance.now()",
  "latencyMs": 483,
  "after": "正文 DOM 已渲染「P0MEASURE-1-… 正文（第 1 轮）」" }
```

## 测量脚本（一次性，未入库）

完整脚本（与真机运行的那一份逐字一致；路径已按仓库布局给出）：

```js
/**
 * P0 真机测量（一次性脚本，不入 CI、不进产品代码）：
 * 「写盘 → 正文出现新文字」20 轮，记录端到端延迟（含渲染层重读与 DOM 更新）。
 *
 * 方法：
 *  - 用 dev 构建（dist/ + dist-electron/，与 start.cmd 同产物）启动真 Electron；
 *  - 工作区显式指到本仓库工作区内（./.p0-measure/ws-*），并断言前缀；
 *  - 写盘由**宿主进程**做原子替换（temp + rename），模拟智能体工具写盘（不经过渲染层 IPC，
 *    因此不存在"界面自己已经知道"的捷径）；两次写盘间隔 400ms；
 *  - 页面里先装 MutationObserver 并记下 t0（epoch ms），宿主记下 rename 前的 Date.now()，
 *    检测到 marker 时用页面时钟返回检测时刻，Δ = 检测 - 写盘（同一台机器）。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const desktopDir = join(repoRoot, 'apps', 'desktop');
const desktopRequire = createRequire(join(desktopDir, 'package.json'));
const { _electron: electron } = desktopRequire('@playwright/test');

const workspaceRoot = join(repoRoot, '.p0-measure');
mkdirSync(workspaceRoot, { recursive: true });
const workspacePath = mkdtempSync(join(workspaceRoot, 'ws-'));
// 断言：绝不把测试项目写进用户目录（历史教训：靠 env 重定向 app.getPath('documents') 静默失效）。
const expectedPrefix = resolve(workspaceRoot) + (process.platform === 'win32' ? '\\' : '/');
if (!resolve(workspacePath).startsWith(expectedPrefix)) {
  throw new Error(`refusing to measure outside my workspace: ${workspacePath}`);
}
console.log('[P0] workspacePath =', workspacePath);

const projectId = 'bid-p0-measure';
const chapterFile = '01-章节一.md';
const PROJECT = {
  id: projectId,
  name: 'P0 真机测量项目',
  status: 'drafting',
  workspacePath,
  knowledgeBases: [],
  chapters: [{ id: '1', title: '章节一', file: chapterFile, status: 'draft' }],
  progress: { done: 0, total: 1 },
  version: 1,
  createdAt: 1,
  updatedAt: 2,
};

const dataDir = mkdtempSync(join(tmpdir(), 'p0-measure-data-'));
// 单实例锁在 Electron 的 userData 里：用独立目录，绝不跟用户正在跑的实例抢锁。
const userDataDir = mkdtempSync(join(tmpdir(), 'p0-measure-userdata-'));
const samples = [];
let app;
try {
  app = await electron.launch({
    args: [`--user-data-dir=${userDataDir}`, '.'],
    cwd: desktopDir,
    env: { ...process.env, SPARKII_DATA_DIR: dataDir },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  // 首次启动会先落在平台登录闸门：本地测量不登录，走“只用本地 Agent”。
  const skipLogin = page.getByText('先不登录，只用本地 Agent');
  if (await skipLogin.count()) {
    await skipLogin.click();
    await page.getByTestId('agent-nav-bid-writing').waitFor({ state: 'visible', timeout: 60000 });
  }
  const appVersion = await page.evaluate(() => window.sparkii.getAppVersion());
  console.log('[P0] app version =', appVersion);

  const created = await page.evaluate(async ({ workspacePath, PROJECT, chapterFile }) => {
    const api = window.sparkii;
    const result = await api.createSession({ profileId: 'bid-writing', workspacePath, workspaceKind: 'user' });
    if (!result?.sessionId) throw new Error('createSession failed: ' + JSON.stringify(result));
    const sessionId = result.sessionId;
    await api.workspaceMkdir({ sessionId, path: 'output/manuscript' });
    await api.workspaceWrite({ sessionId, path: 'project.json', content: JSON.stringify(PROJECT, null, 2) });
    await api.workspaceWrite({ sessionId, path: `output/manuscript/${chapterFile}`, content: '# 章节一\n\n初始正文' });
    await api.setChatTitle(sessionId, PROJECT.name, 'agent');
    return { sessionId, workspacePath: result.workspacePath };
  }, { workspacePath, PROJECT, chapterFile });
  console.log('[P0] session =', created.sessionId, 'resolved =', created.workspacePath);
  if (!resolve(String(created.workspacePath ?? workspacePath)).startsWith(expectedPrefix)) {
    throw new Error(`session workspace escaped my workspace: ${created.workspacePath}`);
  }

  // UI：标书写作 → 项目列表 → 继续写作（工作台）。
  await page.getByTestId('agent-nav-bid-writing').click();
  await page.getByTestId(`project-continue-${projectId}`).click({ timeout: 60000 });
  await page.waitForFunction((text) => document.body.textContent?.includes(text), '初始正文', { timeout: 60000 });
  console.log('[P0] workbench opened (initial body visible)');

  const target = join(workspacePath, 'output', 'manuscript', chapterFile);
  for (let round = 1; round <= 20; round += 1) {
    const marker = `P0MEASURE-${round}-${createHash('sha1').update(String(Date.now())).digest('hex').slice(0, 8)}`;
    await page.evaluate((marker) => {
      window.__p0ArmedAt = performance.timeOrigin + performance.now();
      window.__p0Seen = new Promise((resolveSeen) => {
        const check = () => document.body.textContent?.includes(marker) ?? false;
        if (check()) {
          resolveSeen({ detection: performance.timeOrigin + performance.now() });
          return;
        }
        const observer = new MutationObserver(() => {
          if (!check()) return;
          observer.disconnect();
          resolveSeen({ detection: performance.timeOrigin + performance.now() });
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      });
    }, marker);

    const temp = join(dirname(target), `.p0-${round}.tmp`);
    writeFileSync(temp, `# 章节一\n\n${marker} 正文（第 ${round} 轮）`);
    const writeAt = Date.now();
    renameSync(temp, target);
    const seen = await page.evaluate(async (marker) => {
      const timeout = new Promise((resolveTimeout) => setTimeout(() => resolveTimeout({ timeout: true }), 8000));
      return Promise.race([window.__p0Seen, timeout]).then((value) => ({ ...value, markerStillInDom: document.body.textContent.includes(marker) }));
    }, marker);
    if (seen.timeout) throw new Error(`round ${round}: body never showed ${marker}`);
    samples.push({ round, latencyMs: Math.round(seen.detection - writeAt) });
    process.stdout.write(`[P0] round ${round}: ${samples[samples.length - 1].latencyMs}ms\n`);
    await page.waitForTimeout(400);
  }
} finally {
  if (app) await app.close().catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(userDataDir, { recursive: true, force: true });
}

const values = samples.map((s) => s.latencyMs).sort((a, b) => a - b);
const pick = (p) => values[Math.min(values.length - 1, Math.max(0, Math.ceil((p / 100) * values.length) - 1))];
const summary = {
  branch: process.env.P0_BRANCH ?? '',
  samples,
  p50: pick(50),
  p95: pick(95),
  min: values[0],
  max: values[values.length - 1],
};
console.log('[P0] RESULT ' + JSON.stringify(summary));
writeFileSync(join(here, 'raw-samples.json'), JSON.stringify(summary, null, 2));
```

## 逆否演示（改回 token 依赖 ⇒ 红）

```text
$ cp index.tsx /tmp/index-p0.tsx
$ # 临时把触发源改回：依赖 session.entries + setTimeout(1500) 尾沿、整本重读
$ pnpm vitest run apps/desktop/test/bid-writing-body-refresh-causal.test.tsx
     × 零 token tick：只发一条产物事件（不 rerender、entries 不变），正文必更新 4850ms
     × 一次写盘 ⇒ 恰好一次正文重读（且不读没变的章） 2555ms
     × 连续 20 次写盘 ⇒ 20 次重读、无丢失无重复，正文停在最后一稿 4554ms
     × 乱序 seq（先 5 后 3）被丢弃：不回退到旧正文，后续合法事件照常生效 4846ms
     × 逆否：只发 token tick（entries 变）、不发产物事件 ⇒ 不重读、正文不变 3781ms
      Tests  5 failed | 2 passed (7)
$ cp /tmp/index-p0.tsx index.tsx     # 恢复
$ pnpm vitest run apps/desktop/test/bid-writing-body-refresh-causal.test.tsx
      Tests  7 passed (7)
```

## 全量套件（“失败文件集”比对）

- **CI（GitHub Actions ubuntu，最终 head `8c91a9ad` 的 run 49112752902）：全绿** —— `Test Files 395 passed | 4 skipped (399)`、`Tests 4562 passed | 47 skipped (4609)`；日志里五个新/改文件均 ✓：`artifact-version.test.ts (9)`、`artifact-service.test.ts (10)`、`artifact-versions-hook.test.tsx (5)`、`bid-writing-body-refresh-causal.test.tsx (7)`、`bid-writing-reload-reads.test.tsx (3)`。
- 期间有一次 docs-only 提交的 run 49112290686 红在 `apps/desktop/test/tender-radar-bid-import-states.test.tsx`（同一份代码上一个 run 是绿的）：`waitFor` 去等 5ms 的 creating 阶段，CI 慢一拍就只看得见“正在解析附件…”。本 PR 顺带把这条用例的阶段窗口钉到 60s（`creatingMs/parsingMs`，断言一条未改），此后 3/3 本地复跑 + 最终 CI 均绿。不是 P0 代码的回归。
- 本机全量 `pnpm test`：`Tests 3 failed | 4587 passed | 19 skipped (4609)`。
  - `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`、`packages/agent-host/test/pi-sdk-host-tools.test.ts`：`git stash`（回到 base `dc8a544f`）后**同样 2 条失败** → 本机环境既有问题，与本 PR 无关（CI 里这两条是绿的）。
  - `apps/desktop/test/project-source-lookup.test.ts` 的 30ms p95 性能门在全量并发下超时，单跑 8/8 通过（负载相关）。
- `pnpm -r typecheck`：0 错误。
- Windows sandbox spike 用例在全量并发下超时，单跑通过（同上，负载相关）。
