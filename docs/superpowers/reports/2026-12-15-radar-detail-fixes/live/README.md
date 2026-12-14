# 真机只读复验（2026-12-15 · 详情页五条）

**这次是真的平台数据**：本机桌面端是登录态，`platformStatus.state=live`、`source=platform`、
`displayName=sadmin`、`features.tenderRadar=true`（票到 2027-01-13）。没有用离线回放替身。

- 商机：`fa3b9b1f`「黔江区管道直饮水项目EPC工程总承包（设计-采购-施工总承包）招标公告」（`live.json.item.matchedWanted=true`）
- 跑法：`node scripts/live-verify-detail-fixes.mjs`（工作区 dev 构建：`build:renderer` + `build:main`）。
  数据目录用 `%LOCALAPPDATA%\SparkiiDesktop\data` 与 `%APPDATA%\Sparkii` 的**本工作区副本**
  （`_live/data`、`_live/user-data`）。`Local State` 必须一起拷：少它 DPAPI 解不开，平台票就变 `loggedOut`。
- 只读：本次会话平台请求 8 条，**全是 GET**（bootstrap / news / usage / tenders / timeline / detail / similar / analyses），
  写动作 0 条（`live.json.requests` / `.writes`）。没认领、没生成、没改状态：四处点击都只到「APP 内模态出现」就按取消。

## ① 原生弹窗（`showMessageBox` 运行期计数 = 0）

主进程里把 `dialog.showMessageBox` 换成计数包装（只计数、不阻断），四次点击前后都是 0：

| 点击 | 出现的 APP 内模态（`live.json` 原文） | messagebox | 平台写请求 |
| --- | --- | --- | --- |
| 右栏「认领并跟进」 | `认领并跟进`＋「认领后这条商机记在你名下…也不新建分析」 | 0 → 0 | 0 |
| 右栏「商机状态」改「已暂停」 | `更新跟进状态`＋「只改这一个字段，不新建分析」 | 0 → 0 | 0 |
| 右栏「重新生成详评」 | `重新生成团队详评`＋「平台会新建一次团队详评分析（消耗额度）」 | 0 → 0 | 0 |
| 详评区「补齐缺失」 | 同上（同一个生成动作，同一句文案） | 0 → 0 | 0 |

模态按「取消」后都消失（`modalGone=true`），全程没有系统弹框，也没有发请求。

## ② 表格（真回包形状：管道被压扁）

真机这份详评的正文是**平台侧就有损的**：分隔行 `|---|---|` 常单独成行、表头与行常缺前导 `|`、占位行整行是
「（依据不足，需核实）」。渲染结果（`live.json.team1920`）：

- `tables=13`、`headers=46`、`cells=416`、`literalPipes=false`（DOM 里没有字面 `|---`）
- 例：`商机速览` 的 6 行现在是一张表：`预算 | 约8500万元 [4]`、`截止 | …`、`地区 | …`，占位行占一格。
- 这类降级表的表头是空的（源里没有表头），这是照实渲染，不编表头。
- 截图：`02-team-panel-1920.png`、`04-team-panel-1024.png`。

## ③ 宽度（真机四档，`live.json.widths`）

| 窗口 | 容器 | `.detail-view` | `.report-wrap` | 事实条 | 判断区 | 右栏 | 横向溢出 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1024×768 | 790 | 748 | 746 | 710 | 710 | 单栏 710 | 0 |
| 1280×800 | 990 | 948 | 946 | 910 | 910 | 单栏 910 | 0 |
| 1440×900 | 1150 | 1108 | 1106 | 1070 | 714 | 340 | 0 |
| 1920×1080 | 1630 | **1440** | **1180** | 1128 | 772 | 340 | 0 |

1920 两侧留白 90 / 100（差 10px 是窗口滚动条；正文在滚动视口内是 90 / 90 对称）。
截图：`01-detail-1920.png`、`03-detail-1024.png`。

## ④ 详评区就地入口

真机这条是**部分完成**态，详评区就地是「补齐缺失」（`btn small`，不是主按钮），右栏仍是小按钮
「重新生成详评」——同一动作用同一句文案，面板里没有第二颗主按钮（`primaryCount=0`）。

## ⑤ 认领人

这条商机真机是「未认领」（`live.json.claimRow.value=未认领`、`uuidVisible.bodyHasUuid=false`），
所以「只有 id」的分支以单测为准（`tender-radar-detail-fixes.test.tsx` ⑤）。

## 复跑 checklist

1. `pnpm --filter @sparkii/desktop build:renderer && pnpm --filter @sparkii/desktop build:main`
2. 拷 `%LOCALAPPDATA%\SparkiiDesktop\data` → `_live/data`；拷 `%APPDATA%\Sparkii\Local State` → `_live/user-data/Local State`
3. `node scripts/live-verify-detail-fixes.mjs`（脚本会拒绝往工作区外写、拒绝无平台票的数据目录）
