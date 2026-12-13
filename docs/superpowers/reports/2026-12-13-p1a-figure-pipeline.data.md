# P1a 图管线：原始数据与复现方式

伴生报告：`2026-12-13-p1a-figure-pipeline.md`。本文只放原始数字、命令与探针脚本（逐字）。
代码：分支 `YueDJ/p1a-figure-pipeline`，base `95cbfeea`（origin/main 未前进），代码 head `c4814d11`。

## 1. 真机 probe（主进程 + 真实 Chromium 离屏）

环境：Windows / Electron 44 / Node 26.14.0 / 真实 `fs.watch` + 真实 `artifactService` + `createFigurePipeline` + `createPipelinePrincipal` + `createElectronSvgRenderer`。
工作区：`<worktree>/.verify/silver-pebble-3mf-test`（7 份 json，复制自 `silver-pebble-3mf`，**不含 .png/.drawio**）。
断言：`workspacePath` 必须在本工作区 `.verify/` 前缀下（不满足 fail fast）。

执行（改了主进程先 build）：

```sh
pnpm --dir apps/desktop build:main
mkdir -p apps/desktop/.p1a-probe
node apps/desktop/node_modules/esbuild/bin/esbuild .verify/probe/probe.ts \
  --bundle --platform=node --format=esm --external:electron --external:better-sqlite3 \
  --banner:js="import { createRequire as nodeCreateRequire } from 'module'; const require = nodeCreateRequire(import.meta.url);" \
  --outfile=apps/desktop/.p1a-probe/probe.mjs
apps/desktop/node_modules/electron/dist/electron.exe apps/desktop/.p1a-probe/probe.mjs
git clean -fdx apps/desktop/.p1a-probe   # 探针 bundle 是临时产物（.verify/ 本身被 .git/info/exclude 排除）
```

原始输出（一行，逐字）：

```json
{"workspace":"C:\\Users\\YDJ\\orca\\workspaces\\SparkiiDesktop-Pi\\p1a-figure-pipeline\\.verify\\silver-pebble-3mf-test","figureCount":7,"convergeMs":3156,"totalMs":3592,"specChangeMs":427,"pngVersionChanged":true,"beforePngVersion":"645871ec49fdfbc0","afterPngVersion":"0df05dbb0b6ad4de","provenance":[{"name":"emergency-flow","ok":true,"specHash":"cedf1a05ade47856","expected":"cedf1a05ade47856","pngBytes":330684},{"name":"impl-org","ok":true,"specHash":"a0c13d978648490e","expected":"a0c13d978648490e","pngBytes":144097},{"name":"impl-schedule","ok":true,"specHash":"1d485647a865ab03","expected":"1d485647a865ab03","pngBytes":155461},{"name":"install-flow","ok":true,"specHash":"375195a79ce87de3","expected":"375195a79ce87de3","pngBytes":381333},{"name":"iot-platform","ok":true,"specHash":"9de7a0339e9c2afb","expected":"9de7a0339e9c2afb","pngBytes":171417},{"name":"ops-workflow","ok":true,"specHash":"d70ee89dadbb40bd","expected":"d70ee89dadbb40bd","pngBytes":328016},{"name":"water-process","ok":true,"specHash":"cb83aa81384b3557","expected":"cb83aa81384b3557","pngBytes":283388}],"deniedAudits":0,"pipelineEvents":24,"reconcileErrors":[],"finalStates":[{"name":"emergency-flow","asset":"current","reference":"resolved"},{"name":"impl-org","asset":"current","reference":"resolved"},{"name":"impl-schedule","asset":"current","reference":"resolved"},{"name":"install-flow","asset":"current","reference":"resolved"},{"name":"iot-platform","asset":"current","reference":"resolved"},{"name":"ops-workflow","asset":"current","reference":"resolved"},{"name":"water-process","asset":"current","reference":"resolved"}]}
```

对照目标：

| 指标 | 目标 | 实测 |
|---|---|---|
| 7/7 current（7 份 json、0 份 png，不点按钮） | ≤60s | **3156ms** |
| 改一张 spec → PNG 版本变化并回到 current | 记录 | **427ms**（`645871ec49fdfbc0` → `0df05dbb0b6ad4de`） |
| 7/7 PNG 内嵌 `sparkii` 且 specHash == sha256(json) | 全命中 | **7/7**（见上 provenance） |
| reconcile 错误 / denied 审计 | 0 | **0 / 0** |

## 2. 单测

新增/改动测试（本机，`vitest run`）：

```text
apps/desktop/test/figure-queue.test.ts          6 tests
apps/desktop/test/figure-pipeline.test.ts       13 tests
apps/desktop/test/figure-provenance.test.ts     7 tests
apps/desktop/test/figure-state.test.ts          9 tests
apps/desktop/test/pipeline-events.test.ts       6 tests
apps/desktop/test/pipeline-principal.test.ts    9 tests
apps/desktop/test/artifact-single-writer.test.ts 4 tests
apps/desktop/test/support/{fake-clock,fake-png,figure-pipeline-harness}.ts  （夹具）
```

定向回归（11 个文件，含 arch/artifact/版本 hook/HTML）：

```text
Test Files  11 passed (11)
     Tests  112 passed (112)
```

全量（`vitest run`，本机，最终代码）：

```text
Test Files  3 failed | 400 passed | 3 skipped (406)
     Tests  4 failed | 4642 passed | 19 skipped (4665)
Duration  179.21s
```

本机全量的失败集**每次不同**，全部是环境/负载相关，均不在本 PR 改动集内：

1. `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`：本机 Pi 装了 `orca-cli` / `orca-computer-use` / `orchestration` 三个 skill，用例只期望 `skill-alpha`（P0 报告：base 上 `git stash` 复跑同样失败）。
2. `packages/agent-host/test/pi-sdk-host-tools.test.ts`：本机 Pi 暴露 `web_fetch` / `web_search`，用例期望空工具集（同上）。
3. 负载相关的 app 用例（两次全量分别命中不同组合）：`project-source-lookup` perf 门（warm p95 34.29ms > 30ms / 5s 超时）、`memory-truth-probe-daemon`、`tender-radar-bid-import-states`。三条文件**单跑 32/32 通过**：

```text
Test Files  3 passed (3)
     Tests  32 passed (32)
```

`pnpm -r typecheck`：0 错误（`packages/ui` / `apps/desktop` 两处 `tsc --noEmit` 全绿）。

## 3. 探针脚本（逐字）

```ts
/**
 * P1 真机探针（不是产品代码）：Electron 44 + 真实 Chromium 离屏渲染 + 真实 fs.watch +
 * 真实产物服务/管线/principal，工作区指向本工作区的测试项目。
 *
 * 跑法（改了主进程先 `pnpm --dir apps/desktop build:main`）：
 *   node_modules/.bin/esbuild .verify/probe/probe.ts --bundle --platform=node \
 *     --format=cjs --external:electron --outfile=.verify/probe/probe.cjs
 *   pnpm exec electron .verify/probe/probe.cjs
 *
 * 断言（失败即非零退出）：
 *  1. workspacePath 必须在本工作区 `.verify/` 前缀下（fail fast，绝不写到别处）；
 *  2. 7 份 json / 0 份 png，不点任何按钮 ⇒ 7/7 current，≤60s；
 *  3. 每张 PNG 都内嵌 `sparkii` 且 specHash == sha256(json)；
 *  4. 改一张 spec ⇒ 该图 PNG 版本变化并回到 current（记录耗时）。
 */
import { app } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuditStore, WorkspacePathProbe } from '@sparkii/approval';
import { createWorkspaceFileFence, createWorkspaceFileService } from '../../apps/desktop/electron/main/security/workspace-file-service.js';
import { createRenderDiagramService } from '../../apps/desktop/electron/main/security/render-diagram-service.js';
import { createElectronSvgRenderer } from '../../apps/desktop/electron/main/security/electron-svg-renderer.js';
import { createWindowsPathProbe } from '../../apps/desktop/electron/main/security/windows-platform.js';
import { createArtifactService } from '../../apps/desktop/electron/main/artifacts/service.js';
import { createFigurePipeline, type FigurePipeline } from '../../apps/desktop/electron/main/artifacts/pipeline.js';
import { versionOf } from '../../apps/desktop/electron/main/artifacts/version.js';
import { readFigureProvenance } from '../../apps/desktop/shared/artifacts/figure-provenance.js';
import type { PipelineEventPayload } from '../../apps/desktop/shared/artifacts/pipeline-events.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 从 bundle 所在目录向上找仓库根（`pnpm-workspace.yaml`）：bundle 输出位置不影响断言。 */
function findWorktree(start: string): string {
  let current = resolve(start);
  for (;;) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error(`找不到仓库根（从 ${start} 向上）：pnpm-workspace.yaml`);
    current = parent;
  }
}

const WORKTREE = findWorktree(HERE);
const WORKSPACE = resolve(WORKTREE, '.verify', 'silver-pebble-3mf-test');
const SESSION_ID = 'p1a-probe';
const CONVERGE_BUDGET_MS = 60_000;

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

function assertInsideWorktree(path: string): void {
  const prefix = join(WORKTREE, '.verify');
  const normalized = resolve(path);
  if (!normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
    throw new Error(`workspacePath 不在本工作区 .verify/ 下，拒绝写盘：${normalized}`);
  }
}

function figureNames(): string[] {
  const dir = join(WORKSPACE, 'output', 'figures');
  return readdirSync(dir)
    .map((entry) => /^(.+)\.json$/i.exec(entry)?.[1])
    .filter((name): name is string => Boolean(name))
    .sort();
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<number> {
  const started = Date.now();
  for (;;) {
    if (predicate()) return Date.now() - started;
    if (Date.now() - started > timeoutMs) throw new Error(`${label} 超时（${timeoutMs}ms）`);
    await sleep(100);
  }
}

async function main(): Promise<void> {
  assertInsideWorktree(WORKSPACE);
  mkdirSync(join(WORKSPACE, 'output', 'figures'), { recursive: true });
  mkdirSync(join(WORKSPACE, 'output', 'manuscript'), { recursive: true });

  await app.whenReady();

  const audits: Array<{ decision?: string; ruleId?: string; resource?: string }> = [];
  const audit = {
    append: async (event: never) => {
      audits.push(event as never);
      return event;
    },
  } as unknown as AuditStore;

  const pathProbe: WorkspacePathProbe = createWindowsPathProbe({
    home: homedir(),
    windowsDir: process.env.windir ?? 'C:/Windows',
    programFiles: process.env.ProgramFiles ?? 'C:/Program Files',
    appData: process.env.APPDATA ?? join(homedir(), 'AppData/Roaming'),
    localAppData: process.env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local'),
    dataDir: join(WORKSPACE, '.probe-data'),
    readReparsePointAttribute: async () => 0,
  });
  const security = { protectedRoots: [], pathProbe };

  const session = { id: SESSION_ID, profileId: 'bid-writing', workspacePath: WORKSPACE };
  const workspaceFiles = createWorkspaceFileService({
    chatSessions: { get: (id: string) => (id === SESSION_ID ? session : undefined) } as never,
    audit,
    security: security as never,
    subjectUserId: 'p1a-probe',
  });

  const diagramRenderer = createRenderDiagramService(createElectronSvgRenderer());
  const fence = createWorkspaceFileFence(security as never);

  const snapshots = new Map<string, PipelineEventPayload['tasks'][number]>();
  const events: Array<{ at: number; tasks: PipelineEventPayload['tasks']; reconcileError?: string }> = [];

  let pipeline: FigurePipeline | null = null;
  const artifacts = createArtifactService({
    chatSessions: { get: (id: string) => (id === SESSION_ID ? session : undefined) } as never,
    security: security as never,
    workspaceFiles: { execute: (op, req) => workspaceFiles.execute(op, req) },
    emit: (payload) => {
      const pipelineEvent = payload as PipelineEventPayload;
      if (pipelineEvent.kind !== 'pipeline') return;
      for (const task of pipelineEvent.tasks) snapshots.set(task.name, task);
      events.push({
        at: Date.now(),
        tasks: pipelineEvent.tasks,
        ...(pipelineEvent.reconcile?.error ? { reconcileError: pipelineEvent.reconcile.error.message } : {}),
      });
    },
    pipeline: {
      register: (input) => pipeline?.register(input),
      changes: (input) => pipeline?.handleChanges(input),
    },
  });

  pipeline = createFigurePipeline({
    chatSessions: {
      list: () => [{ id: SESSION_ID, workspacePath: WORKSPACE, updatedAt: Date.now() }],
    } as never,
    fence,
    audit,
    render: async (request) => {
      const rendered = await diagramRenderer.render({
        html: request.html,
        width: request.width,
        height: request.height,
        scale: request.scale,
        ...(request.sourceXml ? { sourceXml: request.sourceXml } : {}),
        provenance: request.provenance,
      });
      if (!rendered.ok || !rendered.png) return { ok: false, error: rendered.error ?? 'render failed' };
      return { ok: true, png: rendered.png };
    },
    emit: (payload) => {
      const pipelineEvent = payload as PipelineEventPayload;
      for (const task of pipelineEvent.tasks) snapshots.set(task.name, task);
      events.push({
        at: Date.now(),
        tasks: pipelineEvent.tasks,
        ...(pipelineEvent.reconcile?.error ? { reconcileError: pipelineEvent.reconcile.error.message } : {}),
      });
    },
    nextSeq: () => artifacts.nextSeq(),
  });

  const started = Date.now();
  const resolved = await artifacts.resolveWorkspace(SESSION_ID);
  if (!resolved) throw new Error('resolveWorkspace 失败');
  const names = figureNames();
  if (names.length !== 7) throw new Error(`期望 7 份 json，实际 ${names.length}`);

  const allCurrent = () => names.every((name) => snapshots.get(name)?.asset === 'current');
  const convergeMs = await waitFor(allCurrent, CONVERGE_BUDGET_MS, '7/7 current');

  const provenanceReport: Array<{ name: string; ok: boolean; specHash?: string; expected?: string; pngBytes?: number }> = [];
  for (const name of names) {
    const json = readFileSync(join(WORKSPACE, 'output', 'figures', `${name}.json`));
    const pngPath = join(WORKSPACE, 'output', 'figures', `${name}.png`);
    const png = existsSync(pngPath) ? readFileSync(pngPath) : null;
    const provenance = png ? readFigureProvenance(png) : null;
    const expected = versionOf(json);
    provenanceReport.push({
      name,
      ok: Boolean(provenance && provenance.specHash === expected && provenance.printProfile && provenance.renderer),
      ...(provenance ? { specHash: provenance.specHash } : {}),
      expected,
      pngBytes: png?.length ?? 0,
    });
  }
  if (provenanceReport.some((entry) => !entry.ok)) {
    throw new Error(`provenance 校验失败：${JSON.stringify(provenanceReport)}`);
  }

  // 改一张 spec：真实写盘（temp + rename，与产品同一口径）+ watcher 自动触发。
  const target = 'iot-platform';
  const specPath = join(WORKSPACE, 'output', 'figures', `${target}.json`);
  const beforePngVersion = versionOf(readFileSync(join(WORKSPACE, 'output', 'figures', `${target}.png`)));
  const spec = JSON.parse(readFileSync(specPath, 'utf8')) as { title?: string };
  spec.title = `${String(spec.title ?? target)}（P1 真机改动）`;
  const nextSpecBytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  const expectedSpecVersion = versionOf(nextSpecBytes);
  const temp = join(dirname(specPath), `.${target}.${Date.now()}.tmp`);
  writeFileSync(temp, nextSpecBytes);
  renameSync(temp, specPath);
  const changeStarted = Date.now();

  const specChangeMs = await waitFor(() => {
    const snapshot = snapshots.get(target);
    if (snapshot?.asset !== 'current' || snapshot.specVersion !== expectedSpecVersion) return false;
    const pngPath = join(WORKSPACE, 'output', 'figures', `${target}.png`);
    if (!existsSync(pngPath)) return false;
    const png = readFileSync(pngPath);
    if (readFigureProvenance(png)?.specHash !== expectedSpecVersion) return false;
    return versionOf(png) !== beforePngVersion;
  }, 60_000, 'spec 改动 → PNG 新版本 current');
  const afterPngVersion = versionOf(readFileSync(join(WORKSPACE, 'output', 'figures', `${target}.png`)));

  const summary = {
    workspace: WORKSPACE,
    figureCount: names.length,
    convergeMs,
    totalMs: Date.now() - started,
    specChangeMs,
    pngVersionChanged: beforePngVersion !== afterPngVersion,
    beforePngVersion,
    afterPngVersion,
    provenance: provenanceReport,
    deniedAudits: audits.filter((entry) => entry.decision === 'denied').length,
    pipelineEvents: events.length,
    reconcileErrors: events.filter((event) => event.reconcileError).map((event) => event.reconcileError),
    finalStates: names.map((name) => ({ name, asset: snapshots.get(name)?.asset, reference: snapshots.get(name)?.reference })),
  };
  console.log(`P1A_PROBE_RESULT ${JSON.stringify(summary)}`);

  pipeline.dispose();
  artifacts.dispose();
  app.exit(0);
}

main().catch((error) => {
  console.error(`P1A_PROBE_FAILED ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  app.exit(1);
});
```

## 4. CI（GitHub Actions，ubuntu）

- run：`49119651764`（PR #136，head `780e9b10`），**最终 attempt 2 = pass**，3m33s；测试耗时 190.74s。
- 从 run 日志抽取（attempt 2，逐字）：

```text
Test Files  402 passed | 4 skipped (406)
     Tests  4618 passed | 47 skipped (4665)
  Duration  190.74s (transform 13.49s, setup 7.55s, import 104.13s, tests 152.48s, environment 243.39s)
```

- 失败文件集：**空**（attempt 2 无 `FAIL` 行）。
- attempt 1 有 **1 条**失败：`apps/desktop/test/tender-radar-surface.test.tsx > persists private attachment bytes locally and uploads them only after sharing`，10s 内找不到「下载」按钮（该用例 outer timeout 30s）。**该文件不在本 PR 改动集内**（我们只动了 figures/artifacts/workspace-file-service），原样 rerun 通过；按 P0 report 对 tender-radar 抖动的口径记录，未改断言。
- 本机那 3 条（2 条 `packages/agent-host` 环境相关 + `project-source-lookup` 全量并发 perf 门）在 CI 上不复现；`project-source-lookup` 单跑 8/8 通过（本机）。
