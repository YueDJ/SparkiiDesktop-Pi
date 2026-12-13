# P2 单一解析与编号 + 导出闸门：原始数据与复现方式

伴生报告：`2026-12-13-p2-single-parse.md`。本文只放原始数字、命令、探针输出与截图清单。
代码：分支 `YueDJ/p2-single-parse`，base `main` `369d1e7c`；提交后 origin/main 前进到 `577faf34`（只改图管线测试 harness，与本次改动无文件重叠）。
环境：Windows / Electron 44 / Node 26.14.0 / Chromium（Electron 内置）。

## 1. 单测（新增用例）

```sh
./node_modules/.bin/vitest run \
  apps/desktop/test/manuscript-parse-parity.test.ts \
  apps/desktop/test/manuscript-numbering.test.ts \
  apps/desktop/test/manuscript-assets-decoupled.test.tsx \
  apps/desktop/test/manuscript-two-endpoints-parity.test.tsx \
  apps/desktop/test/docx-missing-image-gate.test.ts \
  apps/desktop/test/export-version-pin.test.ts \
  apps/desktop/test/docx-compile-service.test.ts \
  apps/desktop/test/bid-writing-figure-placeholder.test.ts
```

```text
Test Files  8 passed (8)
     Tests  38 passed (38)
```

新增文件（7 个）：

```text
apps/desktop/test/manuscript-parse-parity.test.ts          round-trip / CRLF / mutate / 锚点写法 / 旧入口 parity
apps/desktop/test/manuscript-numbering.test.ts             图 5-3 不漂移 / numberCaptions.length === 1
apps/desktop/test/manuscript-assets-decoupled.test.tsx     改 PNG ⇒ resolveStructure 计数 0
apps/desktop/test/manuscript-two-endpoints-parity.test.tsx 阅读态/导出 label 逐项相等；{{fig:/{{tab: 各 0
apps/desktop/test/docx-missing-image-gate.test.ts          FIGURE_UNRESOLVED + 体检同判据
apps/desktop/test/export-version-pin.test.ts               VERSION_CHANGED + 可复制清单
```

显式改写的旧契约：

```text
apps/desktop/test/docx-compile-service.test.ts
  - 'skips missing images without failing the export'
  + 'missing image blocks the export and lists it'（断言 code/figures/label/chapter/reason）
  + 'gives the bytes back to the renderer when the image exists (positive case)'
```

`pnpm -r typecheck`：

```text
packages/ui typecheck: Done
apps/desktop typecheck: Done
```

## 2. 真机（dev 构建 + 真实 Electron UI）

测试工作区：`<worktree>/.verify/silver-pebble-3mf-test`（复制自
`C:\Users\YDJ\Documents\Sparkii\workspaces\bid-writing\silver-pebble-3mf`：
`project.json` + `input/**` + `output/manuscript/**` + 7 份 `output/figures/*.json`，
复制时去掉全部 `.png`/`.drawio`，`project.json.workspacePath` 改写到本工作区 `.verify/` 前缀；
探针内 fail fast 断言前缀）。

构建与运行：

```sh
pnpm --dir apps/desktop build:main
pnpm --dir apps/desktop build:renderer
node .verify/ui/probe-p2.mjs          # Playwright `_electron.launch`，SPARKII_DATA_DIR / --user-data-dir 都是临时目录
```

探针流程：打开项目 → 等 7 图 `current` → 点第 7 章读 7.5 节 → 删除
`ops-workflow.png` 与其 `.json`（让缺字节不可自愈）→ 点「导出 Word」→ 关闭清单 →
写回 `.json` 等管线自动重编 → 再导出成功。

原始输出（2026-12-13，逐字；`.verify/ui/probe-p2.log`）：

```text
2026-12-13T17:05:10.723Z CREATED {"ok":true,"sessionId":"01a2705d-9422-77d1-b36b-d2f46610f040","workspacePath":"C:\\Users\\YDJ\\orca\\workspaces\\SparkiiDesktop-Pi\\p2-single-parse\\.verify\\silver-pebble-3mf-test"}
2026-12-13T17:05:13.664Z FIGURES_READY 1686 ms
2026-12-13T17:05:14.614Z READING_LITERALS {"figLiteral":0,"tabLiteral":0}
2026-12-13T17:05:14.614Z READING_LABELS ["表 1-1","表 2-1","表 3-1","表 3-2","表 3-3","表 3-4","表 4-1","表 4-2","图 5-1","表 5-1","表 5-2","表 5-3","图 5-2","表 5-4","图 6-1","表 6-1","图 6-2","图 6-3","表 6-2","表 6-3","表 7-1","表 7-2","表 7-3","表 7-4","图 7-3","表 8-1","图 8-1","表 8-2","表 9-1","表 9-2","表 10-1"]
2026-12-13T17:05:14.614Z READING_75 ["流程见 图 6-3。质量控制重点放在四处：","流程见 图 7-3。要点有三：一是分级即触发时限，工单生成时自动带出响应与到场时限，超时预警向上推送；二是水质影响必判定，凡涉及管路、滤芯、罐体的维修，均需判定是否影响水质，影响即停用该点位并复检合格后恢复；三是关闭需确认，由报修人或校方对接人确认后方可关闭，避免\"自行结案\"。"]
2026-12-13T17:05:15.555Z UNRESOLVED_LABEL {"hasSuffix":true}
2026-12-13T17:05:15.961Z EXPORT_BLOCKED_BANNER ["导出被拦住：有 1 处必须先处理（如《运维服务及水质保障方案》图 7-3 ops-workflow：没有可用的图片字节（PNG 缺失或还没出图）），改完再导","正文体检：高 1 · 中 2 · 低 0（高严重度请先改）"]
2026-12-13T17:05:15.961Z EXPORT_BLOCKED_LIST ["导出被拦住：有 1 处必须先处理（如《运维服务及水质保障方案》图 7-3 ops-workflow：没有可用的图片字节（PNG 缺失或还没出图）），改完再导","【高】图表未出图 ·《运维服务及水质保障方案》整章「图 7-3 ops-workflow：没有可用的图片字节（PNG 缺失或还没出图）」"]
2026-12-13T17:05:16.818Z BANNER_CLEARED true
2026-12-13T17:05:17.634Z RECOVERED_PNG true
2026-12-13T17:05:22.850Z STATUS_SLOT "正在导出…"
2026-12-13T17:05:22.852Z EXPORT_OK {"exists":true,"bytes":4110008}
2026-12-13T17:05:23.727Z DONE
```

docx 逐项核对（`unzip -p … word/document.xml` + `unzip -l`）：

```json
{"bytes":4110008,"media":35,"placeholders":28,"realFigures":7,
 "captions":{"图 5-1":"直饮水处理工艺流程","图 5-2":"智能运维平台总体架构","图 6-1":"项目实施组织架构","图 6-2":"设备交付与安装实施进度计划","图 6-3":"单点位安装实施流程","图 7-3":"运维工单闭环流程","图 8-1":"水质突发事件应急处置流程"}}
```

说明：7 张真实数据图之外还有 28 张素材占位图（P2b 契约：占位图是合法交付物，
在 Word 里双击替换）。7.5 节的 `ops-workflow` 是本章第 3 张图（前两张是 7.1/7.2 的
素材占位块），所以写作「图 7-3」——阅读态与导出拿到的是同一个号。

截图（`docs/superpowers/reports/p2-shots/`）：

```text
p2-01-reading-labels.png    7.5 节正文「流程见 图 7-3」，无 {{fig:}}
p2-02-export-blocked.png    导出被拦：横幅 + 可复制清单（哪张图/哪一章/什么原因）
p2-03-export-ok.png         补回图源后的导出结果
```

## 3. 本机全量

```sh
./node_modules/.bin/vitest run > .verify/full-test.log
```

```text
Test Files  3 failed | 410 passed | 3 skipped (416)
     Tests  3 failed | 4703 passed | 19 skipped (4725)
```

失败集（均不在本次改动集内）：

1. `packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`：本机 skill 目录多 3 个。
2. `packages/agent-host/test/pi-sdk-host-tools.test.ts`：未配置 saddle 时实收 `web_fetch, web_search`。
   （两条与 P1a/P1b 报告同因：本机装了 orca/web 工具；CI runner 没有。）
3. `apps/desktop/test/project-source-lookup.test.ts` 的 200 项目性能门：并发满载下超 5s；
   单跑 `8 passed (8)`（`Duration 3.35s`）。

## 4. CI

PR #140，CI run **49138697864**（`.github/workflows/ci.yml` = `pnpm test`）：

```text
第一次：Test Files 1 failed | 411 passed | 4 skipped (416)
        apps/desktop/test/logger.test.ts > R7 redaction ... Test timed out in 5005ms（与本改动无关，CI 满载抖动）
...
rerun：conclusion success
第一次失败的 logger 用例在重跑中通过；失败文件集为空（grep -E "FAIL|Test Files|Tests  " 无 FAIL 行）。
```

## 5. 实施中修掉的真实缺陷

`placeholderSlug` 以前保留 `（）`，占位图落盘路径不满足管线白名单
`/^output\/figures\/[\p{L}\p{N}._-]+\.(png|drawio)$/u` ⇒ principal 拒写 ⇒ 缺字节。
旧契约（缺图静默跳过）把它藏住了；新闸门第一次真机导出就把它拦出来。修复：
所有非 `[\p{L}\p{N}._-]` 字符换 `_`；用例断言
`isPipelineWritablePath('output/figures/' + pendingFigureFile('无重大违法记录声明函（盖章件）')) === true`。
