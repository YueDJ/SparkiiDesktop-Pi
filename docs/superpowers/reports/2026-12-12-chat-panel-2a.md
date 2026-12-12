# 招标雷达 · 聊天面板 2a：默认收起 + 浮动卡片

item 201 的第一个提交。只做面板行为与样式：不做上下文切换、不做历史 / 新对话（2b、2c）。

- base：`main` @ `bf663def`（`fix(tender-radar): Esc during IME composition must not close dialogs`，PR #100）。
  开工时 main 是 `0588ed4c`，本分支 rebase 到 `bf663def` 后改用 `@sparkii/ui` 的 `isComposing`。
- 分支：`YueDJ/chat-panel-2a`，PR #101。

## 改了什么

| 文件 | 改动 |
| --- | --- |
| `apps/desktop/agents/tender-radar/surface/index.tsx` | `chatOpen` 默认收起并落 `localStorage['radar:chatOpen']`；展开/收起两个方向的焦点收口（`chatWasOpenRef` 守卫）；Escape（`isComposing` 守卫）/ 点外部 / × 三条关闭路径；面板收起态 `inert`、FAB 展开时 `inert`；未读圆点；toast 挪进 `.radar-workspace`（与 FAB 同一基准） |
| `apps/desktop/agents/tender-radar/surface/radar.css` | `.chat-panel` 从「flex 兄弟 / 断点里 display:none」改成「任何宽度都是浮动卡片」；`--fab-clearance:76px` 一个数字管列表底部 / 报告底部 / toast；删掉 `.chat-open + .chat-fab`；`.chat-fab` 常驻 + `[inert]` 视觉退场；未读圆点样式 |
| `apps/desktop/test/tender-radar-chat-panel.test.tsx` | 新增 15 条（行为 + 样式契约） |
| `apps/desktop/test/tender-radar-surface.test.tsx` | `renderSurface` 默认先点开面板（`{ closed: true }` 给收起态用例）；容器查询断言改成新契约；toast 与 FAB 同一基准的结构断言 |
| `apps/desktop/test/tender-radar-detail-level.test.tsx` | 用例先展开面板（收起态里点点是假交互） |
| `apps/desktop/test/tender-radar-design-contract.test.ts` | 「列表最后一行让位」改成基础规则 + `--fab-clearance` |
| `docs/superpowers/reports/shots/2026-12-05-chat-panel/` | 真机证据：`evidence.mjs`、`evidence.json`、六张截图 |

## 顺带修掉的无障碍错误

1. **≥1440 时面板常开可见，但 `aria-expanded="false"`**：读屏认为面板不存在。现在收起是真收起，状态与可见性始终一致。
2. **`.chat-panel.chat-open + .chat-fab { display:none }` 让 `focus()` 空转**：展开时 FAB 是 `display:none`，关闭后那句 `focus()` 从来没生效过。改成 FAB 常驻渲染、展开时 `inert`（CSS 只做视觉退场），两个方向都实测过。

## 真机三档（Electron + CDP，playwright `_electron`，mock 连接器）

| 档位 | `.radar-content` scrollWidth 收起 → 展开 | 首行 x | 标题 x | 卡片盒 (x, y, w, h) | 卡片底 = 工作区底 − 16 | `.chat-list` scrollHeight 收起 → 展开 |
| --- | --- | --- | --- | --- | --- | --- |
| 900×820 | 656 → 656 | 221 → 221 | 320 → 320 | 434, 129, 420, 623 | 752 / 768 | 444 → 444 |
| 1440×900 | 1140 → 1140 | 277 → 277 | 431 → 431 | 974, 148, 420, 684 | 832 / 848 | 505 → 505 |
| 1920×1080 | 1620 → 1620 | 351 → 351 | 547 → 547 | 1454, 191, 420, 821 | 1012 / 1028 | 642 → 642 |

- 计算值三档一致：`width: 420px`、`max-width: 96%`、`max-height: 623.2 / 684 / 820.8px`（76vh）、`border-radius: 14px`、`border: 1px`、`box-shadow` 有值；收起 `visibility: hidden` + `inert="true"`，展开 `visible` + 不 inert。
- 收起态连按 60 次 Tab：焦点从未进入面板（三档 `enteredPanel: false`）。
- 收起态 `elementFromPoint` 命中「加载更多」按钮本体（三档），FAB 不再压住列表底部。
- toast：`position: absolute`、`bottom: 88px`（`--fab-clearance` + 12）、`z-index: 80`，与 FAB 不相交，长文案下命中 toast 本体。
- 焦点：展开后 `activeElement` 是 `composer-input`；关闭后是 `.chat-fab`（三档）。

## 测试

`apps/desktop/test/tender-radar-chat-panel.test.tsx`：

1. 首次进页面只有 FAB：没有卡片、`aria-expanded=false`、面板 `inert`、无未读点、首屏焦点不在 FAB
2. 点 FAB 出卡片，焦点进输入框；× 收起，焦点回 FAB
3. Escape 收起并归还焦点；`isComposing: true` / `keyCode: 229` 两种组字标记都不关面板
4. 点面板外收起；面板内、对话框里不算外部
5. 收起态面板整棵子树 `inert`
6. 关掉面板后 `activeElement` 是 FAB
7. 持久化：展开 / 收起都记住，重新进页面保持
8. 未读：铺底快照不点亮；收起期间新条目点亮；展开即清；不显示数字
9. 样式契约：卡片几何、`visibility` 而非 `display:none`、没有兄弟选择器、只有一个 `76px`、容器查询里没有面板显隐

## 没做到 / 已知取舍

- 展开时列表右下角的「加载更多」落在卡片下面（真机 `elementFromPoint` 命中 composer）。要它展开时仍可点只能给正文加右侧内边距，那会违反「展开前后正文宽度不变」，所以不做；收起态（默认）实测命中按钮本体。这与「卡片遮住正文右侧 420px」是同一条已知取舍，写在 `radar.css` 的注释里。
- 未读圆点用「条目数 + 最后一条 id」的签名判定：同一条流式回复继续增长不算新消息（这正是想要的），压缩重建这类整体替换会误亮一次。
- 真机证据的聊天内容停在「未配置模型」的空状态（临时数据目录里没有模型 Key），所以 `.chat-list` 的 scrollHeight 量的是空态；宽度 418 与 scrollHeight 非 0 已经证明收起态布局一直活着，但「有很长聊天记录时的 scrollHeight」没有在真机里覆盖到。
- CI 红：本分支的失败集合与 main `bf663def` 完全一致（76 failed / 18 files，`pnpm test`），全部是先于本 PR 存在的失败（`packages/agent-host` 路径围栏、`action-normalizer`、`document-access`、`platform-session`、`memory-truth-batch`、`surface-token-drift`、`bid-writing-polish-styles`、`figure-inner-title`、`tender-radar-model` 的时区用例等），本 PR 新增用例全部通过。
