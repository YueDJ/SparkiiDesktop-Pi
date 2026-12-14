# 详情页交互与渲染修复（owner 真机五条）

- 2026-12-15｜base `main@0d2104db`（开工前 `origin/main` 未前进）｜分支 `fix/radar-detail-fixes`｜真机只读复验详见 `live/README.md`
- 文案与行为对齐；**未自己 merge**（等 owner 核完）。1 条既有断言按新契约改写（见 §五）。

## 一、原生弹窗 → APP 内模态（原话：样式像系统错误框）
- 改前：认领/取消认领/跟进状态/生成详评/导出/反馈/取消详评都弹 `dialog.showMessageBox`，并且写「会更新团队商机记录」（实际是新建分析）。
- 改后：写操作在渲染层先开 `ConfirmModal`（`pendingWrite`），点确认才发第一个 IPC；主进程不再弹窗，只做校验+审计；打开/保存文件仍走原生。生成确认写「平台会新建一次团队详评分析（消耗额度）」。
- 断言：`tender-radar-detail-fixes.test.tsx`「① 原生弹窗」「① APP 内确认」（含**确认前宿主 0 次调用**的请求计数）；`tender-radar-tools.test.ts` 两条改写为「主进程不再要确认」。
- 截图：`live/01-detail-1920.png`；模态文案原文在 `live/live.json` 的 `claimClick/statusClick/generateClick/teamGenerateClick`。

## 二、Markdown 表格（原话：正文印出 `|（依据不足，需核实）|---|---|`）
- 改前：`remark-gfm` 认不出被压成一行的分隔行，整段当正文原样印管道与 `---`。
- 改后：`normalizeMarkdownTables()` 把「表头+分隔行同一行」「分隔行格数与表头不符」「只有分隔行」修成合法 GFM；空单元格/整行占位不崩，表格套 `.md-table-wrap` 横向滚动；行内代码/加粗/对齐保留。
- 断言：`tender-radar-detail-fixes.test.tsx`「② 详评正文的 GFM 表格」四条（真回包形状 → `<table>`、无字面 `|---`、`[9][10]` 保留、空表/占位、`:---:` 对齐、代码块不误伤）。
- 截图：`live/02-team-panel-1920.png`（真回包 13 张表，`literalPipes=false`）。

## 三、宽屏不占满（原话：1080p 最大化后左右大片空白）
- 改前：`.report-wrap` 固定 960 封顶但卡片铺满整行，1920 下正文两侧各空 300+。
- 改后：`.detail-view` 封顶 1440 + `margin:0 auto`；`.report-wrap` 跟随容器（上限 1180），不再自己缩到 960。
- 断言：`tender-radar-detail-fixes.test.tsx`「③ 详评主内容封顶 + 居中」三条（CSS 契约：1440 上限、居中、1180 上限、两栏比例未变）。
- 截图：`live/01-detail-1920.png`、`live/03-detail-1024.png`。
- 真机实测（容器=窗口减侧栏；1920 的 90/100 差 10px 是滚动条）：

| 窗口 | 容器 | `.detail-view` | `.report-wrap` | 事实条 | 判断区 | 右栏 |
| --- | --- | --- | --- | --- | --- | --- |
| 1024 | 790 | 748 | 746 | 710 | 710 | 单栏 710 |
| 1280 | 990 | 948 | 946 | 910 | 910 | 单栏 910 |
| 1440 | 1150 | 1108 | 1106 | 1070 | 714 | 340 |
| 1920 | 1630 | **1440（封顶）** | **1180（封顶）** | 1128 | 772 | 340 |

阈值依据：1440 窗口可用宽只有 1150 < 1440，故 ≤1440 一律用满；1920 可用 1630，封 1440 才有对称留白（两侧各 90，滚动条再占 10）；1180 是「正文行宽 ≤1128 且右栏 340 不挤」的实测值。

## 四、生成详评入口（原话：滚到「团队详评」就找不到入口）
- 改前：只有右栏「下一步」一颗，详评区空态还写「生成入口在右栏」。
- 改后：详评区就地入口按状态给：空态「生成团队详评」（主按钮）/ 失败「重试」/ 部分结果「补齐缺失」；右栏保留但只是小按钮，两处用同一句 `GENERATE_CONFIRM_NOTE`。
- 断言：`tender-radar-detail-fixes.test.tsx`「④ 详评区就地生成入口」四条（就地按钮存在且能触发、三种状态文案、同动作只剩一颗主按钮）。
- 截图：`live/02-team-panel-1920.png`（部分完成态 →「补齐缺失」）。

## 五、认领人显示成 UserID
- 改前：`claim.userName` 为空或平台把 UUID 塞进 `userName` 时，界面直接印 UUID。
- 改后：唯一出口 `claimDisplay()`——有名用名；没名或名其实是 UUID 就写「某成员」，id 只进 `title`；跟进话术那句不再拼「某成员」。
- 断言：`tender-radar-detail-fixes.test.tsx`「⑤ 认领人显示」两条（可见文本无 UUID、id 在 title）；真机这条商机是「未认领」，故以单测为准。
- 截图：`live/01-detail-1920.png`（谁在跟：未认领）。

## 六、验证
- 新断言 20 条全绿；五组各自「改回旧行为」逐一复验会红（原生弹窗 / 渲染层顺序 / 表格 / 宽度 / 就地入口 / 认领人）。
- 既有 `tender-radar-*` 套件：`tender-radar-surface` 57、`tender-radar-tools` 110、`tender-radar-detail-ia` 全绿；仅按新契约改了 3 处：导出/取消各多一步 APP 内确认，`tender-radar-tools` 的「确认框」两条。
- `pnpm -r typecheck` 0 错；全仓 `pnpm test` 仅 2 条与本批无关的既有失败（`pi-sdk-host-tools`/`pi-runtime-pool-skill-isolation`，在未改动的 base 上同样红），另有几条长跑/性能用例在本机高负载下超时，单独跑全绿（base 同样现象）。
- 真机：`state=live`（票到 2027-01-13）打开 `fa3b9b1f`，四次点到模态即取消；平台请求 8 条**全 GET**、写动作 0、`showMessageBox` 计数 0。
- 复跑：`node scripts/live-verify-detail-fixes.mjs`（数据目录与 `%APPDATA%\Sparkii\Local State` 一起拷进 `_live/`，否则 DPAPI 解不开）。
