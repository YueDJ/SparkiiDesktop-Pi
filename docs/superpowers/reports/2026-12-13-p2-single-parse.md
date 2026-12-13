# P2 单一解析与编号 + 导出闸门

- 分支 `YueDJ/p2-single-parse`，base `main` `369d1e7c`（开工前确认 `origin/main` 未前进）；提交后 `origin/main` 前进到 `577faf34`（只改图管线测试 harness，与本次改动无文件重叠）。
- 设计依据：`artifact-pipeline-design/docs/superpowers/plans/2026-12-13-bid-writing-artifact-pipeline.md` v3.1（P2/P3 合并期，B7）。
- 原始数据、命令、探针输出与截图清单：`2026-12-13-p2-single-parse.data.md`。

## 交付

**1. `apps/desktop/shared/manuscript/`（唯一解析与编号）**

| 文件 | 内容 |
|---|---|
| `parse.ts` | 块边界 `parseBlocks`/`serializeBlocks`（只吃 blocks、锚点原文与空白逐字保留；CRLF→LF 是唯一允许变化）+ 语义块 `parseManuscript`（从 docx 服务移入）+ `tocEntries*` + `topLevelChapterNumber` |
| `refs.ts` | `{{fig:}}`/`{{tab:}}`/图片块/字面编号的**唯一**正则表 + `figureKey` |
| `numbering.ts` | `numberCaptions`（从 docx 服务移入，**删除 `imageExists`**：缺图仍占号） |
| `resolve.ts` | `resolveStructure(chapters)`（只吃正文，返回 blocks/figures/tables/literals/heads/structureVersion）、`applyReferenceLabels`、`resolveReferences`、`unresolvedFigureBlocks`（交付闸门与体检的唯一判据） |
| `hash.ts` | 纯 JS sha256（结构版本；渲染层与主进程共用，不引 node:crypto） |

- 阅读态、导出链、体检都调 `resolveStructure`/`numberCaptions`；导出不再自己 `parseManuscript` 一遍。
- `block-merge` 的块解析改为消费 `shared/manuscript/parse.ts`（`block-ownership` 经它同源）。

**2. 阅读态解析（消灭字面量）**

- `wysiwyg.tsx`：每个正文块先 `applyReferenceLabels`，`{{fig:x}}`→「图 7-3」、`{{tab:x}}`→「表 7-3」；与导出同一张 label 表。
- 未出图的图**仍占号**，label 标「（未出图）」（判据：管线 `reference === 'unresolved'`，或版本表里没有该 PNG），图位徽标沿用 P1b 的 7×2 状态属性。
- 真机 `body.textContent`：`{{fig:` 0 次、`{{tab:` 0 次。

**3. 导出闸门（B7-(a)）**

- `compileDocx` 先跑 `unresolvedFigureBlocks`：缺字节 ⇒ `{ok:false, code:'FIGURE_UNRESOLVED', figures:[{name,ref,label,chapter,reason}]}`，**不生成 docx**；`case 'image'` 的 `if (!data) break` 已删除（闸门后仍缺 = 实现错误直接抛）。
- 界面：横幅 + `PayloadDialog` 可复制清单（哪张图、哪一章、什么原因）；不许塞占位框、不许静默跳过。
- 体检新增 `FIGURE_UNRESOLVED`（high、blocking），与闸门同一函数 `unresolvedFigureBlocks`；不知道资产状态时不下结论。
- 导出带 `imageVersions`（渲染层用 `artifactsVersions` 取），编译期 `versionOf(bytes)` 不符 ⇒ `{ok:false, code:'VERSION_CHANGED', changes:[{ref,version,expectedVersion}]}`；IPC 落审计 `docx.export.blocked`（`denied`，payloadSummary 含 `{ref, version}`）。
- 旧契约 `test/docx-compile-service.test.ts:30` 已显式改为「missing image blocks the export and lists it」，并新增有字节的正例。
- `figure-source-warnings.ts` 改吃 `pipeline` 快照的 `task.warnings`，不再读 `output/figures/*.json`。

## 完成门（全部可红）

| 门 | 用例 | 结果 |
|---|---|---|
| round-trip 字节不变 + mutate + CRLF/LF/空白变体 | `manuscript-parse-parity.test.ts`（7） | 绿 |
| 改 PNG ⇒ `resolveStructure` 计数 0；改正文才重算 | `manuscript-assets-decoupled.test.tsx` | 绿 |
| 缺第 2 图 ⇒ 第 3 图仍「图 5-3」；`numberCaptions` 不接 `imageExists` | `manuscript-numbering.test.ts` | 绿 |
| 阅读态/导出 label 逐项相等；两端 0 字面量 | `manuscript-two-endpoints-parity.test.tsx` | 绿 |
| `FIGURE_UNRESOLVED` blocking 与闸门同判据 | `docx-missing-image-gate.test.ts` | 绿 |
| 导出期版本变化 ⇒ 失败列清单 | `export-version-pin.test.ts` | 绿 |

- `pnpm -r typecheck`：0 错误；改动文件 eslint 0 error。
- 真机（dev 构建 + 真实 Electron，`.verify/silver-pebble-3mf-test`）：打开项目 7 图 1.7s 自动补齐；7.5 节显示「流程见 图 7-3」；删图后导出被拦 + 清单点名「图 7-3 ops-workflow ·《运维服务及水质保障方案》· 没有图片字节」；补回图源后管线自动重编，导出成功，docx 4,110,008 B、真实图 7 张 + 题注全部正确（7 张 placeholder 图另计，P2b 契约不变）。
- 本机全量：`Test Files 3 failed | 410 passed | 3 skipped`；失败集 = 2 条 agent-host 环境用例（本机装有 web 工具/skill，P1a/P1b 报告同因）+ 1 条 `project-source-lookup` 200 项目性能门（并发满载超时，单跑 8/8 绿）。CI run 49138697864（rerun）绿：失败文件集为空。

## 实施中发现并修掉的真实缺陷

素材占位图文件名保留了 `（）`，而管线写盘白名单是 `[\p{L}\p{N}._-]`：占位图渲染被 principal 拒掉 ⇒ 缺字节。旧契约把它静默跳过，所以一直没暴露；新闸门会如实拦下。`placeholderSlug` 已改为「非白名单字符一律 `_`」，并加断言 `isPipelineWritablePath(output/figures/pending-…png) === true`。

## 留给 P3

- 删 `figure-batch.ts` 的 `NO_PNG` 分支与「重渲图表」按钮（现在仍是 allowlist 口径）。
- PNG 写者收紧到仅 `electron/main/artifacts/**`（现为 allowlist + 到期期次）。
- `chapter-heads.ts`/`block-ownership.ts` 进一步只消费 `parse.ts` 边界、列表页 `artifactSnapshot`、`figureKindOf` 并入 `resolveStructure`、旧 re-export 桩清理。
