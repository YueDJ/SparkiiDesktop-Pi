# 会话显示名抽成独立模块（消掉 App ↔ surface 的环）

1. **新模块**：`apps/desktop/src/session-display-name.ts` —— `sessionDisplayName()`、私有的 `relativeTimeLabel()`、`NO_MESSAGES_FIRST_MESSAGE` 占位常量，外加导出的 `SessionDisplayNameInput` 类型；逻辑逐字搬迁，行为零变化。
2. **改了哪些 import**
   - `apps/desktop/src/App.tsx:30-37`：删掉上述定义，改成 `import { sessionDisplayName } from './session-display-name.js'` + `export { sessionDisplayName }` + `export type { SessionDisplayNameInput }`，`App.js` 的老调用点（`main.tsx`、`app-general.test.tsx`、App 内部 `refreshSessions`）全部原样可用。
   - `apps/desktop/agents/bid-writing/surface/index.tsx:34`：`'../../../src/App.js'` → `'../../../src/session-display-name.js'`，并留注释说明为什么不再引 App。
3. **grep 自查**
   - `grep -rn "src/App" apps/desktop/agents` → 无输出（exit=1），surface 反向 import 清零。
   - `grep -rn "from '.*App\.js'" apps/desktop` → 只剩 `src/main.tsx` 与 4 个 app-* 测试（都用 `App` 或 `orderSessions`/`mapRuntimePool`/`mapUpdateSummary`；`app-general.test.tsx` 继续从 `App.js` 拿 `sessionDisplayName`，正好把再导出当调用点验着，未改断言）。
   - 新模块没有任何 import，链路不会再回到 App。
4. **校验实际输出**
   - `pnpm vitest run apps/desktop/test/bid-writing apps/desktop/test/app-general.test.tsx` → `Test Files 10 passed (10)` / `Tests 115 passed (115)`（未改任何断言）。
   - `pnpm -r typecheck` → `packages/ui typecheck: Done` / `apps/desktop typecheck: Done` / `EXIT=0`。
   - 触及文件 `npx eslint …` 无输出；`pnpm --dir apps/desktop build:renderer` → `✓ built in 1.22s`，无循环依赖警告。

5. **没做 / 不确定**：`sessionDisplayName` 的重导出刻意留着（任务要求），所以 `App.js` 仍能拿到它——这是兼容层，不是第二份实现；`app-general.test.tsx` 的 import 路径没动（动它只是噪音，还会失去"再导出仍可用"的覆盖）。新模块暂未单独加测试文件：现有 app-general 的 3 条用例已经覆盖同一实现。
