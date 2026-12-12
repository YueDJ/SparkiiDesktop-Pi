# 变异探针记录

> 目的：区分"在保护的测试"和"看起来在保护的测试"。探针步骤见文件末尾。

判据只有一条：**把这条测试声称保护的那一行删掉（或改成恒真），它必须变红。**
还绿的不是 flaky，是**无效** —— 它看起来在保护某条行为，实际什么都没保护，
而且会让"rerun 到绿"看起来有效（规则见 `docs/design/evidence-rules.md` 第 5 条）。

| 日期 | 测试文件 | 探针（删/改了什么） | 结果 | 结论 |
|---|---|---|---|---|
| 2026-12-13 | `apps/desktop/test/chat-fork-allowlist.test.ts` | 注释掉雷达宿主 `apps/desktop/agents/tender-radar/surface/index.tsx` 里已登记且 `passedBy: radar` 的 `sanitizeOutgoing={redactContactData}` | 红（2 failed / 12） | 有效：C4 报「radar 宿主没有接 sanitizeOutgoing（required）」，C5 报「radar 的 sanitizeOutgoing 没有初始化表达式」。删线即隐私回归，测试抓到了。 |
| 2026-12-13 | `apps/desktop/test/tender-radar-chat-panel.test.tsx` | 把 `apps/desktop/agents/tender-radar/surface/radar.css` 里 `.chat-panel` 收起态的 `visibility:hidden` 改回 `display:none` | 红（1 failed / 16） | 有效：样式契约用例报 `expected '…' to contain 'visibility:hidden'`。收起态一旦回到 `display:none`，聊天里的测量与「关闭后 focus 回得来」都会静默坏掉。 |
| 2026-12-13 | `apps/desktop/test/tender-radar-partial-analysis.test.tsx` | 让渲染忽略 `partial`：`radar-detail.tsx` 里 `const partial = partialNotice(analysis, gapCount)` 改成恒为 `null` | 红（6 failed / 9） | 有效：徽标、三个已知原因、严重度顺序、未知 code 降级、导出入口标记全部变红（`expected '' to contain '部分完成'`）。 |
| 2026-12-13 | `apps/desktop/test/tender-radar-evidence-basis.test.tsx` | 让依据区在"未加载原文"时也说「未发现缺失」：`model.ts` 的 `evidenceBasis` 末行改成 `main: '原文未发现缺失'`（丢掉 `loaded ? … : '平台原文'` 这一层） | 红（3 failed / 8） | 有效：`expected '依据：原文未发现缺失' to contain '依据：平台原文'`，含"未加载"、"换商机"、"重载失败"三条否定式断言。 |
| 2026-12-13 | `apps/desktop/test/bid-writing-run-with-loading.test.ts` | 去掉 helper 里的 `catch`：`apps/desktop/agents/bid-writing/surface/run-with-loading.ts` 删掉整个 `catch (reason) { … }` 分支（`finally` 保留） | 红（3 failed / 9） | 有效：失败路径 `Error: EACCES: 权限不足` 直接 reject，`void runWithLoading(...)` 变成 unhandled rejection（`expected [ Error: EPERM ] to deeply equal []`），卸载守卫那条也跟着红。 |

**无效候选：无。** 五个探针全部变红，且恢复后全部回绿（见下）。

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
