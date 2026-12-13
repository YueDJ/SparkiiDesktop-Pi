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

```js
// .p0-measure/measure.mjs（节选：启动 + 一轮；完整文件 175 行，逻辑与下面一致）
const repoRoot = resolve(here, '..');
const desktopDir = join(repoRoot, 'apps', 'desktop');
const { _electron: electron } = createRequire(join(desktopDir, 'package.json'))('@playwright/test');

const workspaceRoot = join(repoRoot, '.p0-measure');
mkdirSync(workspaceRoot, { recursive: true });
const workspacePath = mkdtempSync(join(workspaceRoot, 'ws-'));
const expectedPrefix = resolve(workspaceRoot) + (process.platform === 'win32' ? '\\' : '/');
if (!resolve(workspacePath).startsWith(expectedPrefix)) throw new Error('refusing to measure outside my workspace');

const app = await electron.launch({
  args: [`--user-data-dir=${userDataDir}`, '.'],       // 独立 userData：不抢单实例锁
  cwd: desktopDir,
  env: { ...process.env, SPARKII_DATA_DIR: dataDir },
});
const page = await app.firstWindow();
await page.waitForLoadState('domcontentloaded');
// 首次启动的平台登录闸门：不登录，只用本地 Agent。
if (await page.getByText('先不登录，只用本地 Agent').count()) {
  await page.getByText('先不登录，只用本地 Agent').click();
}
// 显式把 workspacePath 指到我的工作区（createSession + workspaceWrite 都走 fenced 服务）。
const created = await page.evaluate(async ({ workspacePath, PROJECT, chapterFile }) => {
  const api = window.sparkii;
  const result = await api.createSession({ profileId: 'bid-writing', workspacePath, workspaceKind: 'user' });
  await api.workspaceMkdir({ sessionId: result.sessionId, path: 'output/manuscript' });
  await api.workspaceWrite({ sessionId: result.sessionId, path: 'project.json', content: JSON.stringify(PROJECT, null, 2) });
  await api.workspaceWrite({ sessionId: result.sessionId, path: `output/manuscript/${chapterFile}`, content: '# 章节一\n\n初始正文' });
  return result;
}, { workspacePath, PROJECT, chapterFile });
await page.getByTestId('agent-nav-bid-writing').click();
await page.getByTestId(`project-continue-${projectId}`).click();

for (let round = 1; round <= 20; round += 1) {
  const marker = `P0MEASURE-${round}-…`;
  await page.evaluate((marker) => {
    window.__p0Seen = new Promise((resolveSeen) => {
      const check = () => document.body.textContent?.includes(marker) ?? false;
      const observer = new MutationObserver(() => {
        if (!check()) return;
        observer.disconnect();
        resolveSeen({ detection: performance.timeOrigin + performance.now() });
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    });
  }, marker);
  writeFileSync(`${dirname(targetPath)}/.p0-${round}.tmp`, `# 章节一\n\n${marker} 正文（第 ${round} 轮）`);
  const writeAt = Date.now();
  renameSync(`${dirname(targetPath)}/.p0-${round}.tmp`, targetPath);
  const seen = await page.evaluate(() => window.__p0Seen);
  samples.push({ round, latencyMs: Math.round(seen.detection - writeAt) });
  await page.waitForTimeout(400);
}
// p50/p95 = 升序 nearest-rank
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

- **CI（GitHub Actions ubuntu，run 49111433128）：全绿** —— `Test Files 395 passed | 4 skipped (399)`、`Tests 4562 passed | 47 skipped (4609)`；日志里五个新/改文件均 ✓：`artifact-version.test.ts (9)`、`artifact-service.test.ts (10)`、`artifact-versions-hook.test.tsx (5)`、`bid-writing-body-refresh-causal.test.tsx (7)`、`bid-writing-reload-reads.test.tsx (3)`。
- 本机全量 `pnpm test`：`Tests 3 failed | 4587 passed | 19 skipped (4609)`。
  - `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`、`packages/agent-host/test/pi-sdk-host-tools.test.ts`：`git stash`（回到 base `dc8a544f`）后**同样 2 条失败** → 本机环境既有问题，与本 PR 无关（CI 里这两条是绿的）。
  - `apps/desktop/test/project-source-lookup.test.ts` 的 30ms p95 性能门在全量并发下超时，单跑 8/8 通过（负载相关）。
- `pnpm -r typecheck`：0 错误。
- Windows sandbox spike 用例在全量并发下超时，单跑通过（同上，负载相关）。
