# Token 漂移审计（基线 `61761d4`，只读）

范围：`apps/desktop/agents/*/surface/*.css`（实存 4 份：bid-writing / contract-review / procurement-review / tender-radar；general、knowledge-qa 无 surface css）、6 份 `ui/theme/tokens.json`、`packages/ui/src/**`、`apps/desktop/src/styles.css`。契约 = `DESIGN.md`。
前置事实：`--color-*` 由 `packages/theme/src/tokens.ts:25`（`--{group}-{key}`）从 `sparkii.ts` 运行时生成，不在任何 css 里，故 css 中 `grep '--color-primary:'` 为 0 属正常。

## 颜色

| 值 | 次数 | 契约 | 判定 |
|---|---|---|---|
| `#E2E8F0` 34 / `#2563EB` 26 / `#FFFFFF` 19 / `#1E293B` 13 / `#475569` 12 / `#EFF6FF` 9 | — | ✓ | 合规 |
| `#94A3B8` | 16 | 契约「弱」 | 合规但越级，见下 |
| `#F8FAFC` | 11 | 无 | 候选 token（第三档表面） |
| `#F1F5F9` | 5 | 无（`sparkii.ts:47` 有 `disabledBg`） | 文档缺口 |
| `#D7DEE8` / `#93C5FD` | 4 / 3 | 无 | 候选 token |
| `#B45309` | 3 | 等待橙是 `#C2410C` | **漂移** |
| `#0F766E` | 2 | 无（青色） | **漂移**（tokens.json） |

契约的 `#EAF0F6` / `#FFF7ED` / `#C2410C` 全仓各仅 1 次 —— 两档边框与等待橙基本没被用起来。

同一语义多值并存：

| 语义 | 并存值 | 证据 |
|---|---|---|
| 等待橙 | `#C2410C` ✕ `#B45309` ✕ 兜底 `#fff7e6` | `sparkii.ts:44` / `radar.css:10`、bid-writing 2 次 / `src/styles.css:271` |
| 弱/次文字 | `#475569` `#64748B` `#5B6B80` `#5F6F86` `#94A3B8` | `procurement-review/styles.css:8`、`radar.css:8`（`#5F6F86`）、`radar.css:12`（`#5B6B80`） |
| 页面底 | `#F5F7FB` ✕ `#F4F6FA` | `sparkii.ts:31` / `radar.css:6` |
| 边框 | `#EAF0F6` `#E2E8F0` `#D7DEE8` `#E7EDF5` `#D6E1EE` | `procurement:4-5` / `radar.css:7` |

`#94A3B8` 承载正文（违反「不得用低对比灰承载正文级别信息」，对白底约 2.8:1）：bid-writing 用 14 次，其中 `.bw-hit-snippet`（`bid-writing/surface/styles.css:251`）是搜索摘要、`:212` hint、`:213` disclaimer、`:77` empty 均为可读内容。

## 字号

刻度 11.5/12/13/14/15/18/22/28。刻度内：12px 34、13px 14、14px 10、22px 3、15px 2。**刻度外合计 34 处**：

| 值 | 次数 | 位置 |
|---|---|---|
| 11px | 20 | bid 11 / proc 3 / shell 3 / contract 2 / ui 1（契约应为 11.5） |
| 10px | 3 | bid 1、`packages/ui/src/styles.css` 2 |
| 16px | 3 | bid 2、`procurement-review/styles.css` 1 |
| 24px | 2 | `radar.css` 1、`contract-review/styles.css` 1 |
| 21px / 20px | 2 / 2 | `radar.css` / bid |
| 17px / 8px | 1 / 1 | proc / `packages/ui/src/styles.css` |

`11.5px` 仅 1 处、`18px` 与 `28px` 零字面使用；完整 8 档只存在于 `radar.css:16`，而主题源 `sparkii.ts:9` 只有 7 档（最小 `11px`、最大 `22px`，缺 28px）。

## 圆角与阴影

| 圆角 | 次数 | 判定 |
|---|---|---|
| 8px / 999px / 10px / 12px | 32 / 14 / 10 / 8 | ✓ |
| 9px | 7 | ✗ `radar.css:15`（`--r-sm:9px`）、`:133,:255,:273` |
| 6px | 5 | ✗ bid 2 处、`radar.css:227`、4 份 tokens.json |
| 7px / 5px / 16px | 6 | ✗ `bid-writing:388,408`、`radar.css:15,223`、`procurement:121` |

主题源 `sparkii.ts:5` 的 `control 8 / button 10 / card 12 / overlay 14 / pill 999` 与契约 + Component Character **完全一致**，偏差全在表面 css 手写值上。

阴影：`var(--shadow-card)` 18 次、`var(--shadow-overlay)` 7 次 ✓；例外为字面量 `0 2px 8px rgba(15,23,42,.04)` 4 次（值对但绕过变量）、`radar.css:13-14` 自造 `--shadow-sm/-md/-lg`（含 `0 12px 32px rgba(15,23,42,.16)` 第三档）、tokens.json 4 份 `0 1px 2px rgba(0,0,0,.2)`（黑色重投影，与「不用重投影」冲突）。

## 单一来源判断

**三套并行，只有一套是活的。**

1. **活源**：`packages/theme/src/sparkii.ts` → `--color-*`。`packages/ui` 与壳层确实在消费：`var(--color-text` 81、`--color-primary` 43、`--color-control` 31、`--color-border` 30。`contract-review/surface/styles.css` 是唯一 0 硬编码 hex、35 次 `var(--color-*)` 的表面，**正确样板**。`packages/ui` 仅 8 处硬编码：5 处文件类型品牌色（`styles.css:182-186`）、3 处图标渐变（`icons/index.tsx:325-327`），不算漂移。
2. **本地重写**：`procurement-review`（24 个自定义变量，值基本对上契约）与 `tender-radar`（21 个变量，每个值都改了：`--bg:#F4F6FA`、`--border:#E7EDF5`、`--text-3:#5F6F86`、`--amber:#B45309`、`--r-sm:9px`、自造 `--purple:#6D28D9`）。两者用**与主题不同的变量名**，主题/`.dark` 切换照不到；`radar.css:22` 只好手写一份 `html.dark`，其中 `--border:#1E2A3E`、`--border-strong:#2A3A52`、`--text-2:#A9B7C9` 与契约暗色（`#1E293B`/`#28364A`/`#93A4BB`）不一致 —— 暗色 token 复制了两份。
3. **死配置**：6 份 `ui/theme/tokens.json` 渲染期无人消费，只被 `packages/config` loader 与测试引用（`grep -rln tokens.json` 命中全在 `packages/config/src|test`、`apps/desktop/test`）。内容亦不可信：4 份是同一段脚手架（带 `radius.md "6px"` 与 `shadow.md "0 1px 2px rgba(0,0,0,.2)"`），`contract-review`/`knowledge-qa` 主色 `#0F766E`，`general` 是 `{}`。**属伪单一来源，最易误导后来者。**

## 建议的最小修复（按优先级）

| P | 动作 | 位置 |
|---|---|---|
| P0 | 4 份脚手架 tokens.json 改为引用主题源（或删除），一次消掉 `#0F766E` / `radius 6px` / 黑色投影三处错值，0 行 UI 改动 | `agents/*/ui/theme/tokens.json` |
| P0 | 补 `11.5px` 与 `28px` 档，`size-xs` 由 `11px` 改 `11.5px` | `sparkii.ts:9` |
| P1 | bid-writing 132 处硬编码先换三类：`#94A3B8`→`--color-textSecondary`、`#B45309`→`--color-warn`、`#F8FAFC`→`--color-controlBg`（覆盖 25 处） | `bid-writing:77,212,213,251,277` |
| P1 | radar / procurement 变量改名为 `var(--color-*)` 别名（如 `--bg: var(--color-bg)`），删 `radar.css:22` 手写暗色块，只留真正需覆盖的 3 个值 | `radar.css:6-12,22`、`procurement:1-12` |
| P2 | 等待橙收敛 `#C2410C`、正文级弱字收敛 `#5B6B80`/`#475569`、边框只留 `#EAF0F6`/`#E2E8F0` | `radar.css:8,10`、`procurement:8` |
| P2 | 圆角只用 8/10/12/14/999，改 `radar.css:15` 的 9px/7px 与 bid 的 7px/6px | `radar.css:15,133,255,273`、`bid:388,408` |
| P3 | `DESIGN.md` 补记 `controlBg #F8FAFE`、`disabled #CBD5E1`、`disabledBg #F1F5F9`、`primaryActive #1E40AF`、暗色次文字 `#94A3B8` | `DESIGN.md` |

未改动任何代码。`sparkii.ts` 与契约的颜色值本身一致（bg / border / warn / 暗色全部对上），漂移集中在**表面 css 本地手写值**与 **tokens.json 死配置**两处。
