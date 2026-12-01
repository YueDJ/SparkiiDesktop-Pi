# 2026-12-02 Ctrl+K 命令面板提升为全局（X4 / P2-4）

日期：2026-12-02
基线：`main` HEAD `a2149fc`（`git fetch` 后 `origin/main` = `a2149fc`，`git merge-base --is-ancestor a2149fc HEAD` 通过）
实现 commit：`5337ab2 feat(ui): make the Ctrl+K command palette global in Shell`
被修条目：`docs/superpowers/reports/2026-12-02-audit-recheck.md` X4（P2-4「仍成立（仅首页）」），`DESIGN.md`「全局:…Ctrl+K 命令面板」。

## 1. 改了什么

- 监听与面板本体从 `HomeView.tsx` 上提到 `packages/ui/src/patterns/Shell.tsx`。
  所有表面都由 `Shell` 包着，因此首页、合同审核、标书写作、雷达、采购共用同一份面板。
- `Shell` 通过 `CommandPaletteContext` 暴露 `{ isOpen, open, close, toggle }`；
  新增导出 `useCommandPalette()`。首页头部搜索按钮改为「打开同一个面板」，
  不再自己挂 `window` 监听、也不再渲染第二份面板；`HomeViewProps.onOpenCommandPalette`
  只是没有 Shell 上下文时（单测）的退路。
- 搜索范围不变：3 条固定命令（审批中心 / 审计 / 系统设置）、已安装智能体、
  已加载会话标题（沿用 `Shell` 的 `agents` / `sessions`，跳过已归档、空会话与无标题项）。
  仍是 `label + hint` 子串匹配，没有引入全文检索、没有新增 IPC。
- 快捷键细节：
  - `Ctrl/Cmd+K` 打开（面板打开时再按一次关闭）；`Alt` 组合不拦截。
  - 普通按键全部放行；在任意输入框里按 `Ctrl+K` 也打开面板。
  - `Escape` 关闭；点击遮罩关闭。
  - 打开时焦点进搜索框（`↑/↓/Enter` 在结果间移动与执行）；关闭后焦点还给触发前元素。
- 窄窗：面板为 `position: fixed` 的居中遮罩，宽 `min(560px, 100%)`、高受
  遮罩内边距与 `max-height` 约束，结果列表独立滚动；1024 宽下不横向/纵向溢出。
- 样式只用现有 token（`--color-*`、`--spacing-*`、`--font-size-*`、`--radius-*`、
  `--shadow-overlay`、`--z-modal`），加在 `packages/ui/src/styles.css` 的 `.ui-palette*`
  命名空间下，没有改动首页其它区块，也没有动标书 / 雷达 / 采购 surface。

## 2. 验证

- `pnpm -r --if-present run typecheck`：9 个 workspace 全部 Done（`packages/ui`、`apps/desktop`）。
- `pnpm exec eslint` 改动文件：无输出。
- 测试（每次最多 2 个）：
  - `pnpm vitest run apps/desktop/test/home-view.test.tsx apps/desktop/test/home-selectors.test.ts`：2 文件 / 25 用例通过。
  - `pnpm vitest run apps/desktop/test/shell.test.tsx apps/desktop/test/ui-shell-patterns.test.tsx`：2 文件 / 35 用例通过。
  - `pnpm vitest run apps/desktop/test/app-general.test.tsx`：1 文件 / 37 用例通过。
  - 未启动 Electron / dev server。
- 新增/改写的用例：
  - `shell.test.tsx`：在智能体表面按 `Ctrl+K` 打开面板、输入过滤、点「打开审批中心」跳转并收起；
    搜到已加载会话标题后按 Enter 走 `onOpenSession`（不误触 `onNavigate`）；
    `Escape` 关闭并把焦点还给首页搜索按钮；普通 `k` 不打开面板。
  - `ui-shell-patterns.test.tsx`：`Shell` 自带面板（`Ctrl+K` 打开、`Escape` 关闭）；
    `.ui-palette` 宽度/高度规则在 1024 宽下不溢出（读 `styles.css` 断言）。
  - `home-view.test.tsx`：首页按钮把打开请求交给 Shell，首页自身不再渲染面板；
    `Ctrl+K` 在首页组件层面不再触发第二份面板。

## 3. 已知限制 / 后续

- 没启动真实 Electron 窗口，焦点归还与 1024 布局是按 jsdom + CSS 规则验证的；
  真机复核时值得手动过一遍窗口最小宽度与 IME 输入。
- 面板会话项取 `Shell` 已有的会话目录（跳过归档/空会话），与首页「最近会话」
  的候选集合一致，但项目型智能体没有按项目归并成单行（首页面板当时也没有）。
- 未改设计文档：`DESIGN.md` 原本就写「全局 · Ctrl+K 命令面板」，这次代码与之一致。
