# 变异探针记录

> 目的：区分"在保护的测试"和"看起来在保护的测试"。探针步骤见文件末尾。

判据只有一条：**把这条测试声称保护的那一行删掉（或改成恒真），它必须变红。**
还绿的不是 flaky，是**无效** —— 它看起来在保护某条行为，实际什么都没保护，
而且会让"rerun 到绿"看起来有效（规则见 `docs/design/evidence-rules.md` 第 5 条）。

## 结论表

**这张表绑定的是「测试用例标题」（`describe > it` 的完整名字），不是文件名。**
用例一被重写，它就从"已验证"变回"未验证" —— 文件名没变，保护的那条行为可能已经换了一条，
所以判断依据必须是标题；每个被绑定的用例上方还有一行注释指向本文件（见文末「锚点」）。

| 日期 | 测试文件 | 测试用例（`describe > it`） | 探针（删/改了什么） | 结果 | 结论 |
|---|---|---|---|---|---|
| 2026-12-13 | `apps/desktop/test/chat-fork-allowlist.test.ts` | `C4 宿主接线：谁传了哪几根线，就是用户看到的那几处差异 > 两侧宿主的 JSX 属性集与 passedBy / forbidden 完全一致`<br>`C5 安全绑定：允许差异的理由要能落到 profile 上 > 外发脱敏必须接上，且接的是脱敏器本体` | `apps/desktop/agents/tender-radar/surface/index.tsx:1271`：把雷达宿主已登记且 `passedBy: radar` 的 `sanitizeOutgoing={redactContactData}` 整行注释掉 | 红（2 failed / 12） | 有效：删线即隐私回归，两条用例同时抓到（C4 报"没接"，C5 报"没有初始化表达式"）。 |
| 2026-12-13 | `apps/desktop/test/tender-radar-chat-panel.test.tsx` | `聊天面板 · 样式契约 > 收起态用 visibility + 位移，不用 display:none（聊天里的测量必须活着）` | `apps/desktop/agents/tender-radar/surface/radar.css:532`：`.chat-panel` 收起态的 `visibility:hidden` 改回 `display:none` | 红（1 failed / 16） | 有效：`display:none` 会让聊天里的测量与「关闭后 focus 回得来」静默坏掉，样式契约用例立刻红。 |
| 2026-12-13 | `apps/desktop/test/tender-radar-partial-analysis.test.tsx` | `partial analysis · known reasons > labels skipped budget with its own sentence and the severity-first badge`<br>`partial analysis · known reasons > labels announcement gaps and only writes the gap count the platform sent`<br>`partial analysis · known reasons > labels requirements not extracted with its own sentence`<br>`partial analysis · known reasons > orders every present reason by platform severity inside one container`<br>`partial analysis · unknown code > falls back to “部分完成” and never leaks the raw code or an English enum`<br>`partial analysis · export stays available > keeps the export entry enabled and marks it when partial is true` | `apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx:318`：`const partial = partialNotice(analysis, gapCount)` 改成恒为 `null`（渲染忽略 `partial`） | 红（6 failed / 9） | 有效：徽标、三个已知原因、严重度顺序、未知 code 降级、导出入口标记六条全红。 |
| 2026-12-13 | `apps/desktop/test/tender-radar-evidence-basis.test.tsx` | `evidence basis · priority ladder > stays neutral before the document is loaded`<br>`evidence basis · data-derived, not a sticky flag > does not carry “未发现缺失” into another tender`<br>`evidence basis · data-derived, not a sticky flag > returns to neutral when a reload fails, instead of keeping the old verdict` | `apps/desktop/agents/tender-radar/surface/model.ts:555`：`evidenceBasis` 末行改成恒返回 `main: '原文未发现缺失'`（丢掉 `loaded ? … : '平台原文'` 这一层） | 红（3 failed / 8） | 有效：未加载、换商机、重载失败三条否定式断言全红。 |
| 2026-12-13 | `apps/desktop/test/bid-writing-run-with-loading.test.ts` | `runWithLoading — 失败路径 > 先给错误，再收尾；返回 failed 而不是 reject`<br>``runWithLoading — 失败路径 > 调用点自己抛错也不会再漏出去（`void runWithLoading(...)` 不会变成 unhandled rejection）``<br>`runWithLoading — 卸载 / 取消守卫 > 卸载之后才失败：不写状态、不报错、不清 loading（连 onSettled 都不调）` | `apps/desktop/agents/bid-writing/surface/run-with-loading.ts:71`：删掉整个 `catch (reason) { … }` 分支共 7 行（`finally` 保留），让拒绝直接漏出去 | 红（3 failed / 9） | 有效：失败路径不再归一、`void runWithLoading(...)` 变成 unhandled rejection，卸载守卫那条也跟着红。 |
| 2026-12-13 | `apps/desktop/test/tender-radar-page-gaps.test.tsx` | `page gaps · only the platform field produces them > never derives page gaps from pageCount when the platform sends no page field`<br>`page gaps · only the platform field produces them > keeps the platform order out of the copy: ascending pages with a Chinese separator` | `apps/desktop/agents/tender-radar/surface/model.ts` `attachmentGroup`：把 `const pagesWithoutText = pagesWithoutTextOf(chunks)` 换成「`pageCount` 减已出现页号」的减法兜底（即本次明确要禁止的实现） | 红（2 failed / 7） | 有效：`pageCount: 3` 而页面只有 `1,2`、**没有** `pagesWithoutText` 的那条立刻报 `expected [ '第 3 页没有可提取的文字' ] to deeply equal []`；升序顿号那条同时报成 `[ '第 2 页…' ]`（减法只认得「没出现」，不认得平台报的 5）。 |

| 2026-12-14 | `apps/desktop/test/tender-radar-doc-shapes.test.tsx` | `原文 · 形状探测与 parity > renders the same content identically in both shapes`<br>`原文 · 形状探测与 parity > groups the same content the same way at the model layer`<br>`原文 · status 三值各有自己的话与出口 > …`（×2）<br>`原文 · contentGaps 与 pagesWithoutText 分两句、互不冒充 > …`（×2）<br>`两条独立事实 · 正文缺失 与 额度跳过 互不替代（契约 §1.5） > …`（×4） | `model.ts` `hasStructuredPages` 恒 `false`（新形状也按 chunk 页号渲染） | 红（4 failed / 13） | 有效：形状探测、parity、分区顺序三条同时红，新形状不再被当成旧形状。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-doc-shapes.test.tsx` | `原文 · status 三值各有自己的话与出口 > says “任何版本都没有正文” for missing …`<br>`… > says the old version stays unreadable for outdated …`<br>`两条独立事实 … > never turns a missing document into a budget-skip explanation` | `radar-detail.tsx` `OriginalEmpty`：`const status = document.status` 改成恒 `undefined`（三值退回一句话） | 红（3 failed / 13） | 有效：`missing`/`outdated` 两套文案与「看不到旧版内容」同时红。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-page-gaps.test.tsx` | `… > never derives page gaps from pageCount …`<br>`… > marks the page the platform reports …`<br>`原文 · contentGaps 与 pagesWithoutText 分两句、互不冒充 > shows the paragraph hole when only contentGaps is reported`<br>`… > keeps both sentences apart …` | `model.ts` `pagesWithoutTextOf` 改回 `pageCount − 已出现页号` 的减法兜底 | 红（4 failed / 20） | 有效：没有 `pagesWithoutText` 时凭空长出「第 3 页…」，反向断言同时红。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-doc-shapes.test.tsx`<br>`apps/desktop/test/tender-radar-document.test.tsx` | `原文 · 形状探测与 parity > renders the same content identically in both shapes`<br>`original document · legacy shape (no source) > renders page by page …` | `model.ts` `legacyGroups`：`title: number > 0 ? 第 N 页 : 公告正文` 改成恒「第 N 页」（旧行为） | 红（3 failed / 44） | 有效：`page=0` 的公告重新印成「第 0 页」，parity 与 legacy 用例同时抓。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-case-state.test.tsx` | `同类中标 · 条数与「最近一家」都读平台字段 > …`（×4）<br>`同类中标 · 四种「少」互不冒充 > renders a page that came back empty …` | `radar-detail.tsx`：不渲染 `cases-summary`（无 `page.total`、无「最近一家」） | 红（5 failed / 9） | 有效：条数、最近一家、无时间窗、服务端顺序、空页五条全红。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-case-state.test.tsx` | `同类中标 · 四种「少」互不冒充 > renders a page that came back empty while the platform still counts rows` | `radar-detail.tsx`：`items=[]` 时一律走 `cases-empty`（「没有找到同类中标记录」） | 红（1 failed / 9） | 有效：`total=197` 却说「没有」，反向断言即红。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-quota-boundaries.test.tsx` | `额度 · 三种边界只按平台字段读 > reads limit=0 as unlimited instead of “0 left”`<br>`详情页 · 额度行与生成按钮 > writes 不限 and keeps the button clickable when the limit is 0` | `model.ts` `dailyQuota`：`limit === 0` 改回 `state: unknown`（不显示「不限」） | 红（2 failed / 9） | 有效：`limit=0` 的语义只此一处，两处断言同时红。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-quota-boundaries.test.tsx` | `额度 … > says nothing at all for a member whose /v1/usage is 403`<br>`详情页 … > shows no quota line at all for the 403 case …`<br>`工作台 … > keeps the workspace quiet for a member whose /v1/usage is 403` | `model.ts` `dailyQuota`：`access === forbidden` 改成返回一行 `available 0/3` | 红（3 failed / 9） | 有效：403 一旦显示数字，成员端三条断言全红。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-quota-boundaries.test.tsx` | `额度 … > says “今日已用完（明日 0 点重置）” and blocks …`<br>`详情页 … > writes 今日已用完（明日 0 点重置）and disables the button …` | `model.ts` `dailyQuotaBlocked` 恒 `false`（用完也不禁用） | 红（2 failed / 9） | 有效：语义与按钮可用性两条同时红。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-quota-boundaries.test.tsx` | `工作台 · 成员端 403 不报错、不显示次数、按钮可用 > keeps the workspace quiet for a member whose /v1/usage is 403` | `index.tsx` `loadSettings`：403 也写 `额度暂不可用` 横幅 | 红（1 failed / 9） | 有效：成员端不该看到的错误横幅一出现就被抓。 |
| 2026-12-14 | `apps/desktop/test/tender-radar-doc-shapes.test.tsx` | `两条独立事实 … > shows both facts, each in its own place, when the platform reports both`<br>`… > shows the budget reason in the warning area even when the document has a body`<br>`… > never turns a budget skip into “no version has a body”` | `model.ts` `evidenceBasis`：删掉 `skipped_budget` 那句（额度事实只剩团队详评区的 partial 提示） | 红（3 failed / 13） | 有效：两条事实必须两处都显示，少了依据区那一处立刻红。 |

**无效候选：无。** 六个探针全部变红，且恢复后全部回绿（见文末「本次记录的环境」）。

## 红的样子（取证）

下面每段都是**探针打上之后**真实跑出来的输出，不是转述。取证方式逐段注明：
前五段都是 2026-12-13 为补录本文件而**按同一探针改动复现重跑**所得
（首次探针的原始输出没有随记录归档，所以不冒充"原始截屏"）；
第 ⑥ 段是本轮（页级缺口）探针的原始输出，环境见文末。

<details>
<summary>① chat-fork-allowlist.test.ts —— 删掉雷达宿主的 sanitizeOutgoing</summary>

改动（一句话）：`apps/desktop/agents/tender-radar/surface/index.tsx:1271` 把
`sanitizeOutgoing={redactContactData}` 换成一行注释。

```
× 两侧宿主的 JSX 属性集与 passedBy / forbidden 完全一致
× 外发脱敏必须接上，且接的是脱敏器本体

 FAIL  ... > C4 宿主接线：谁传了哪几根线，就是用户看到的那几处差异 > 两侧宿主的 JSX 属性集与 passedBy / forbidden 完全一致
AssertionError: C4 有 1 处不符合白名单：
  - radar 宿主没有接 sanitizeOutgoing（required）：雷达对话会引用商机联系人，外发前必须脱敏；这条线删掉即隐私回归，由 tender-radar-chat-privacy-wiring.test.tsx 再兜一层行为
: expected [ Array(1) ] to deeply equal []

 FAIL  ... > C5 安全绑定：允许差异的理由要能落到 profile 上 > 外发脱敏必须接上，且接的是脱敏器本体
AssertionError: C5 脱敏 有 1 处不符合白名单：
  - radar 的 sanitizeOutgoing 没有初始化表达式（安全项不能用 {...} 透传）
: expected [ Array(1) ] to deeply equal []

Tests  2 failed | 10 passed (12)
```

取证方式：复现重跑（2026-12-13），与首次探针结果一致（2 failed / 12）。

</details>

<details>
<summary>② tender-radar-chat-panel.test.tsx —— 收起态改回 display:none</summary>

改动（一句话）：`apps/desktop/agents/tender-radar/surface/radar.css:532` 把 `.chat-panel` 的
`visibility:hidden` 换成 `display:none`。

```
× 收起态用 visibility + 位移，不用 display:none（聊天里的测量必须活着）

 FAIL  ... > 聊天面板 · 样式契约 > 收起态用 visibility + 位移，不用 display:none（聊天里的测量必须活着）
AssertionError: expected '\r\n  position:absolute; right:16px; …' to contain 'visibility:hidden'

- visibility:hidden
+ display:none; opacity:0; transform:translateY(10px); pointer-events:none; /* MUTATION PROBE: collapse by display */

Tests  1 failed | 15 passed (16)
```

（Received 块原文是整条 `.chat-panel` 规则（十几行）；上面只摘了与探针有关的那一行，
`'\r\n  position:absolute; right:16px; …'` 里的 `…` 是 vitest 自己截断的。）

取证方式：复现重跑（2026-12-13），与首次探针结果一致（1 failed / 16）。

</details>

<details>
<summary>③ tender-radar-partial-analysis.test.tsx —— 渲染忽略 partial</summary>

改动（一句话）：`apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx:318`
把 `const partial = partialNotice(analysis, gapCount)` 改成恒为 `null`（保留类型标注，
这样它是"渲染忽略 partial"而不是类型错误）。

```
× labels skipped budget with its own sentence and the severity-first badge
× labels announcement gaps and only writes the gap count the platform sent
× labels requirements not extracted with its own sentence
× orders every present reason by platform severity inside one container
× falls back to “部分完成” and never leaks the raw code or an English enum
× keeps the export entry enabled and marks it when partial is true

 FAIL  ... > partial analysis · known reasons > labels skipped budget with its own sentence and the severity-first badge
TestingLibraryElementError: Unable to find an element by: [data-testid="partial-badge"]

 FAIL  ... > partial analysis · export stays available > keeps the export entry enabled and marks it when partial is true
AssertionError: expected '' to contain '部分完成'

Tests  6 failed | 3 passed (9)
```

（前五条报 `data-testid="partial-badge"` / `report-partial` 找不到元素；最后一条是导出入口
`title` 的空值断言。）取证方式：复现重跑（2026-12-13），与首次探针结果一致（6 failed / 9）。

</details>

<details>
<summary>④ tender-radar-evidence-basis.test.tsx —— 未加载原文也说「未发现缺失」</summary>

改动（一句话）：`apps/desktop/agents/tender-radar/surface/model.ts:555` 把
`if (!details.length) return { main: loaded ? '原文未发现缺失' : '平台原文', details };`
改成恒返回 `main: '原文未发现缺失'`。

```
× stays neutral before the document is loaded
× does not carry “未发现缺失” into another tender
× returns to neutral when a reload fails, instead of keeping the old verdict

 FAIL  ... > evidence basis · priority ladder > stays neutral before the document is loaded
AssertionError: expected '依据：原文未发现缺失' to contain '依据：平台原文'

Tests  3 failed | 5 passed (8)
```

三条报错逐字相同（都是 `expected '依据：原文未发现缺失' to contain '依据：平台原文'`），
因为三处否定式断言钉的是同一件事：没有"已加载且属于这条商机"的文档，就不许出现「未发现缺失」。
取证方式：复现重跑（2026-12-13），与首次探针结果一致（3 failed / 8）。

</details>

<details>
<summary>⑤ bid-writing-run-with-loading.test.ts —— 去掉 helper 的 catch</summary>

改动（一句话）：`apps/desktop/agents/bid-writing/surface/run-with-loading.ts:71` 删掉
`catch (reason) { … }` 整个分支（7 行），只留 `} finally {`。

```
× 先给错误，再收尾；返回 failed 而不是 reject
× 调用点自己抛错也不会再漏出去（`void runWithLoading(...)` 不会变成 unhandled rejection）
× 卸载之后才失败：不写状态、不报错、不清 loading（连 onSettled 都不调）

 FAIL  ... > runWithLoading — 失败路径 > 先给错误，再收尾；返回 failed 而不是 reject
Error: EACCES: 权限不足

 FAIL  ... > runWithLoading — 失败路径 > 调用点自己抛错也不会再漏出去（`void runWithLoading(...)` 不会变成 unhandled rejection）
AssertionError: expected [ Error: EPERM ] to deeply equal []

Tests  3 failed | 6 passed (9)
```

取证方式：复现重跑（2026-12-13），与首次探针结果一致（3 failed / 9）。
注意这里第二条红的是**未处理拒绝**（`Error: EPERM` 冒到进程里），正是本期最容易
"用例看着绿、进程退出 1"的那类红。

</details>

<details>
<summary>⑥ tender-radar-page-gaps.test.tsx —— 用 pageCount 减已出现页号兜底</summary>

改动（一句话）：`apps/desktop/agents/tender-radar/surface/model.ts` `attachmentGroup` 里把
`const pagesWithoutText = pagesWithoutTextOf(chunks)` 换成减法：
`Array.from({ length: pageCount }, (_, i) => i + 1).filter((page) => !present.has(page))`。
这正是本次要禁止的「客户端自己数页」实现。

```
× never derives page gaps from pageCount when the platform sends no page field
AssertionError: expected [ '第 3 页没有可提取的文字' ] to deeply equal []

× keeps the platform order out of the copy: ascending pages with a Chinese separator
AssertionError: expected [ '第 2 页没有可提取的文字' ] to deeply equal [ '第 2、5 页没有可提取的文字' ]

Tests  2 failed | 5 passed (7)
```

取证方式：原始输出（2026-12-13，本工作区 `YueDJ/feat-client-side-page`），探针打上后只跑该文件。
第二条红得有意思：减法认为「没出现的页」才算缺口，所以只剩 `2`，
而平台 `pagesWithoutText: [5,2]` 里的 5 是有 chunk 却没抽到字的页 —— 减法连这个形状都认不出来。
恢复后重跑：`7 passed (7)`。

</details>


**改了断言、换了夹具、或者重写了用例体 —— 对应那一行立刻作废，标记为「待重新验证」，
不许继续当成已验证。**

具体做法：

1. 在结论表里给那一行的「结论」列前面加上 `⚠ 待重新验证（<日期>，<原因：重写了断言/换了夹具/改了行为>）`，
   **不要删掉原来的结论** —— 保留"它曾经红过、红在哪"这一半信息。
2. 按文末五步重跑一次探针；变红就把新的 `<details>` 段落整段替换掉（旧的没意义了），
   在段落里写明这次是"复现重跑"还是"原始输出"以及日期。
3. 只有重新变红，才去掉 `⚠ 待重新验证`。

反过来说：**只改文件名、移动文件、或者改 describe 的措辞** 同样会让锚点失配 ——
标题变了就等于换了一条用例，同样要走上面三步（这也是为什么表里写的是完整标题而不是文件）。

## 锚点：用例上方的那行注释

被探针验证过的用例，上方都有一行注释：

```ts
// 变异探针验证过（docs/operations/mutation-audit.md）——重写这个用例后需要重新探针。
```

它只是一句路标，不参与断言、不改变行为；作用是让改这条用例的人在自己的 diff 里
就看到"这里有过一次探针"。目前落在：

| 文件 | 用例 | 位置 |
|---|---|---|
| `apps/desktop/test/chat-fork-allowlist.test.ts` | `C5 … > 外发脱敏必须接上，且接的是脱敏器本体` | `it(` 上一行（C4 与它同一次探针一起红，见上表） |
| `apps/desktop/test/tender-radar-chat-panel.test.tsx` | `聊天面板 · 样式契约 > 收起态用 visibility + 位移…` | `it(` 上一行 |
| `apps/desktop/test/tender-radar-partial-analysis.test.tsx` | `partial analysis · known reasons > labels skipped budget…` | `it(` 上一行（同一次探针红 6 条，见上表） |
| `apps/desktop/test/tender-radar-evidence-basis.test.tsx` | `evidence basis · priority ladder > stays neutral before the document is loaded` | `it(` 上一行（同一次探针红 3 条，见上表） |
| `apps/desktop/test/bid-writing-run-with-loading.test.ts` | `runWithLoading — 失败路径 > 先给错误，再收尾；返回 failed 而不是 reject` | `it(` 上一行（同一次探针红 3 条，见上表） |
| `apps/desktop/test/tender-radar-page-gaps.test.tsx` | `page gaps · only the platform field produces them > never derives page gaps from pageCount when the platform sends no page field` | `it(` 上一行（同一次探针红 2 条，见上表） |

## 探针的操作步骤与恢复方式

每个探针都走同一套五步，**顺序不能省**（没有基线绿，红/绿都读不出来）：

1. **基线**：只跑目标文件，确认基线是绿的。
   ```sh
   pnpm exec vitest run apps/desktop/test/<目标文件>
   ```
2. **打探针**：只改必要的那一行/那一块，改动处留一行注释 `// MUTATION PROBE`（CSS 用 `/* MUTATION PROBE: … */`）。
   **不要**顺手改测试断言或夹具 —— 探针只动被测行为那一侧。
3. **跑**：仍然只跑那个测试文件，记录结果（红/绿 + 关键报错一行）。看的是用例的 failed 数，
   不是"有没有输出 Error"：未处理的 rejection 会让 vitest 退出 1，而用例可能仍显示通过。
   **把失败用例标题与一条关键报错原文贴进本文件的 `<details>` 段落**（见上文「红的样子」）——
   这正是本文件能反驳"当时真红过吗"的唯一依据，别只写"红 2/12"。
4. **恢复**：`git checkout -- <探针改过的文件>`，然后再跑一次，确认**回绿**。
   只恢复探针文件，不要 `git checkout -- .`（那会顺手把别人的改动也扔掉）。
5. **收尾**：全部结束后 `git status --porcelain` 必须是干净的
   （本机 `windows-sandbox` 的 exe 产物噪声除外，见 `docs/design/evidence-rules.md` 的「已知本机差异」）。

探针没变红时**不要**改测试、也不要改产品去迁就它：把那条记成"无效候选"，
写清它实际测的是什么（通常是断言了渲染结果、而没断言行为），再决定是补钉还是删掉。

## 本次记录的环境

- 基线：`main`（`e2c31424`）之上，`pnpm install --prefer-offline` 后 `node_modules` 干净生成。
- 基线绿：五个文件第一次一起跑 **5 passed / 54 tests**。
- 探针结果：5/5 变红；恢复后五个文件各自再跑，逐个回绿（12 / 16 / 9 / 8 / 9）。
- 探针结束后 `git status --porcelain` 为空（无残留探针、无 exe 噪声）。
- 2026-12-13 补录「红的样子」时，在 `main`（`a43c64c6`）上按同一探针改动**复现重跑**了一次：
  五个文件基线仍 54 passed，五个探针仍全红且 failed 数与上表逐条一致，恢复后仍全绿。
- 2026-12-13 页级缺口（⑥）的探针在新分支 `YueDJ/feat-client-side-page`（基线 `4d5c7a47`）上跑：
  探针前 `7 passed (7)`，探针后 `2 failed | 5 passed (7)`，恢复后 `7 passed (7)`；
  探针结束后 `git diff` 只剩本轮的正向改动。


## 2026-12-14 原文双形状 / 同类中标 / 额度边界（11 个探针）

- 探针脚本：`scripts/mutation-probe-doc-shapes.sh`（每组探针 = 改一行 → 只跑目标文件 → 从备份恢复 → 再跑确认回绿）。
- 基线：`main` `bf92b9a8` 之上；探针前四个目标文件一起跑 **33 passed**，全部恢复后仍 **33 passed**。
- 结果：11/11 变红（failed 数见上表），恢复后全绿；`git status --porcelain` 无探针残留（`windows-sandbox` 的 exe 产物已 checkout 回原状）。
- 红的样子（M6，`limit=0` 回「未知」）：

```
× reads limit=0 as unlimited instead of “0 left” 5ms
× writes 不限 and keeps the button clickable when the limit is 0 40ms
AssertionError: expected 'unknown' to be 'unlimited' // Object.is equality
      Tests  2 failed | 7 passed (9)
```
