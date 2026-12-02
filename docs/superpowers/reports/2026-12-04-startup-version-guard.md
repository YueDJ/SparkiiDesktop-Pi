# 2026-12-04 发送键「还是一块灰」：不是 CSS，是用户跑的是旧构建

结论先说：**A**。`main`（`db44eaa`）里的发送键是好的，本报告用真实 Electron 构建
在 1280×800 的招标雷达聊天面板里验证过（浅/深 × 状态共 6 张截图 + 计算样式 + 图标像素数）。
用户看到的那颗灰块来自**他那份落后 5 个提交的 checkout**（HEAD `e0b56bf`）：`start.cmd`
照常 build + launch，PR #87 的 CSS 根本没进 bundle。所以这次真正要补的不是颜色，
而是「启动日志必须自报构建出处」——已加在 `start.cmd`，并加了测试锁住。

- 基线：`main` `db44eaa`（= `origin/main`，包含 #87/#88/#89）
- 用户侧：`C:/Users/YDJ/Desktop/SparkiiDesktop-Pi`，HEAD `e0b56bf`，落后 5 个提交
- 真应用证据：`docs/memory-evidence/startup-version-guard-2026-12-04/`
  （`electron-app-probe.mjs` + `app-probe.json` + 6 张 1280×800 PNG）
- 改动：
  - `start.cmd`：构建前打印 `Checkout` / `Source: <branch> @ <sha>`，落后上游就 `[WARN]`（**不自动 pull**）
  - `apps/desktop/test/startup-build-provenance.test.ts`：锁住日志内容、比较来源、禁止自动 pull、顺序、纯 ASCII
  - `README.md` / `README.en.md`：怎么从启动日志确认版本；`设置 → 关于` 的 0.1.7 不能区分构建

## 1. 判定 A 的证据

### 1.1 旧 checkout 的源码规则就是事故本身

```css
/* e0b56bf packages/ui/src/styles.css —— (0,1,0) */
.ui-composer-send { background: var(--color-primary); color: var(--color-onPrimary); }
.ui-composer-send:disabled { opacity: .35; }

/* e0b56bf apps/desktop/agents/tender-radar/surface/radar.css —— (0,1,1) / (0,2,1) 胜出 */
.tender-radar button, .tender-radar input, … { color: inherit; }
.tender-radar button:disabled { opacity: .48; }
```

- `color: inherit` 把图标从 `onPrimary` 换成正文色（浅 `#14161A` / 深 `#EDEFF2`），
  与 `primary` 底（浅 `#16181C` / 深 `#E8EAEE`）同明度 → 圆底里看不见箭头。
- `opacity: .48` 再把整颗键（底 + 图标）一起减光 → 字面意义上的「一块灰/一块白」。
- 这正是用户描述：**浅色一块灰、深色一块白，看不到上方图标**。

旧构建产物里确实带着这两条（协调者在用户 checkout 被更新前读到的
`apps/desktop/dist/assets/index-Bo3bq9P0.css`：`.ui-composer-send:disabled{opacity:.35}`、
无 `:where(:not([class*=ui-]))` 的 `.tender-radar button{color:inherit}`）。
该 checkout 后来已被更新并重新构建，旧 asset 不复存在；上面 `git show e0b56bf:…`
是可复跑的源码证据。

### 1.2 当前 main 在真实应用里是好的

`db44eaa` 的产物 `apps/desktop/dist/assets/index-DJeKsOjG.css`：

```css
.ui-composer-send:disabled{background:var(--color-disabledBg);color:var(--color-textMuted);cursor:not-allowed}
.tender-radar button:where(:not([class*=ui-])),…{color:inherit}
```

本次探针启动的是真实构建（`dist-electron/main/index.js` + `dist/assets`，与 `start.cmd`
启动同一条路径），不是组件级挂载。1280×800、`html.dark` 走应用自己的 `theme.ts`。

| 主题 | 状态 | background | color（= SVG stroke） | opacity | filter | 图标像素 | 对比度 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 浅色 | 空输入（disabled） | `rgb(233,235,238)` | `rgb(100,106,114)` | 1 | none | 52 | 4.25:1 |
| 浅色 | 有字（本机未配置服务，仍 disabled） | `rgb(233,235,238)` | `rgb(100,106,114)` | 1 | none | 52 | 4.25:1 |
| 浅色 | 启用态 CSS 探针（DOM `disabled=false`） | `rgb(22,24,28)` | `rgb(255,255,255)` | 1 | none | 55 | 16.59:1 |
| 深色 | 空输入（disabled） | `rgb(33,34,38)` | `rgb(140,143,148)` | 1 | none | 52 | 4.65:1 |
| 深色 | 有字（仍 disabled） | `rgb(33,34,38)` | `rgb(140,143,148)` | 1 | none | 52 | 4.65:1 |
| 深色 | 启用态 CSS 探针 | `rgb(232,234,238)` | `rgb(10,11,13)` | 1 | none | 55 | 15.44:1 |

- 令牌实测：浅色 `--color-primary #16181C` / `--color-onPrimary #FFFFFF` /
  `--color-disabledBg #E9EBEE` / `--color-textMuted #646A72`；
  深色 `#E8EAEE` / `#0A0B0D` / `#212226` / `#8C8F94`——与 `packages/theme/src/sparkii.ts` 一致。
- 按钮 `getBoundingClientRect()`：34×34 @ (1191, 666)；内部 `<svg>` 16×16，
  `stroke: currentColor`、`fill: none`——颜色只由按钮的 `color` 决定。
- 到 `.tender-radar` 的祖先链（`.ui-composer-toolbar-right` → `.ui-composer-toolbar` →
  `.ui-composer-card` → `.ui-composer` → `.chat-surface` → `.chat-panel-body` →
  `#radar-chat-panel` → `.radar-workspace` → `.tender-radar`）每个节点 `opacity` 都是 1、
  `filter` 都是 none；按钮自己的 `color` 就是图标色，**没有任何祖先覆盖**。
- 图标像素在禁用态也是 52 个（旧构建是 0），所以「圆圈里有箭头」这一点有两个独立证据：
  计算样式 + 截图像素差分。

本机没有配置招标雷达服务，`disableSendReason = 招标雷达尚未配置，暂不能对话…`，
因此「有字」也不会启用；启用态那一行是**一次性 CSS 探针**（只把 DOM 的 `disabled`
摘掉再量，不改 React 状态），用来证明 `primary/onPrimary` 这对令牌在真实 DOM 上生效。
真实启用态还有 #87 之前的 4 张组件级截图与量尺（`docs/memory-evidence/sendbtn-2026-12-04/`）。

截图（1280×800，1 倍像素）：

- `app-radar-chat-light-empty-1280x800.png` / `app-radar-chat-light-typed-1280x800.png`
- `app-radar-chat-dark-empty-1280x800.png` / `app-radar-chat-dark-typed-1280x800.png`
- `app-radar-chat-light-enabled-probe-1280x800.png` / `app-radar-chat-dark-enabled-probe-1280x800.png`

## 2. 为什么上一轮没抓到

上一轮的证据（`docs/memory-evidence/sendbtn-2026-12-04/`）是**组件级探针**：把
`TenderRadarSurface` 用 esbuild 挂进普通 Chrome + mock transport。它正确地证明了
「`radar.css` 的重置盖掉共用件」这个根因，也证明了改完之后渲染是对的；但它没有回答
**「用户启动的那份 checkout 里有没有这段代码」**。

用户用的是另一份 clone（`C:/Users/YDJ/Desktop/SparkiiDesktop-Pi`），不是本工作区。
PR 合并不会更新那份 clone；`start.cmd` 又会在启动时 build，把旧代码原样编进去。
于是「代码修好了」和「用户看到的没变」同时成立。缺的是一层**构建出处可见性**：
界面上（`设置 → 关于` 只显示 `package.json` 的 0.1.7，多个提交共用同一个版本号）
和启动日志里都没有任何东西能说明「我现在跑的是哪个提交」。

## 3. 改动

### 3.1 `start.cmd`：构建前打印出处，落后就警告

放在 `APP_DIR` 定义之后、安装/构建/启动之前，所以 `start.cmd --no-build` 也会打印：

```
[INFO] Checkout: C:\Users\YDJ\Desktop\SparkiiDesktop-Pi
[INFO] Source: main @ e0b56bf

[WARN] This checkout is 5 commit(s) behind origin/main.
[WARN] Run "git pull" and start again, otherwise you are looking at old code.
[WARN] (Symptom on builds before #87: the tender-radar send button is a
[WARN]  blank grey disc with no arrow in light and dark mode.)
```

- 比较基准：`git rev-list --count HEAD..@{u}`；没有 upstream 时退回
  `git rev-list --count HEAD..origin/main`（用户那份 `main` 两种情况都命中）。
- **只提示，不自动 pull**——不会动用户工作区；这也是测试锁住的一条。
- 不是 git 仓库时打印 `[INFO] Not a git checkout; build provenance is unavailable.`，
  不阻断启动。
- 纯 ASCII（`file start.cmd`：`DOS batch file, ASCII text, with CRLF line terminators`）：
  cmd.exe 的控制台代码页不一定是 UTF-8，中文提示可能变乱码，这条日志就失去意义了。

在本机用从 `start.cmd` 原样抽出的代码块跑了四种场景（见 §5）：

| 场景 | 输出 |
| --- | --- |
| 当前工作区（0 behind） | `Source: YueDJ/sendbtn-repro @ db44eaa`，无 WARN |
| 落后 1 个提交、有 upstream | `[WARN] This checkout is 1 commit(s) behind origin/main.` |
| 落后 1 个提交、无 upstream | 退回 `origin/main`，同样 WARN |
| 非 git 目录 | `[INFO] Not a git checkout; build provenance is unavailable.` |

### 3.2 测试：`apps/desktop/test/startup-build-provenance.test.ts`

锁六件事：打印分支 + 短哈希；用 upstream 计数并退回 `origin/main`；落后时输出
`[WARN] … behind …`；**没有任何真正执行的 `git pull`**（只允许出现在 echo 提示里）；
provenance 在 install / build / `goto :launch` / `electron` 之前；整份脚本保持 ASCII。

### 3.3 README

中英文都补了一段：看启动日志的 `Source: <branch> @ <sha>`；`[WARN] … behind …`
出现就先 pull；`设置 → 关于` 的 0.1.7 不区分构建。

## 4. 用户怎么自证（3 秒）

1. **看启动日志前几行**（`start.cmd` 现在一定会打）：

   ```
   [INFO] Source: main @ db44eaa
   ```

   如果同时出现 `[WARN] This checkout is N commit(s) behind origin/main.`，说明还在旧代码上。

2. **直接查正在加载的构建产物**（PowerShell，不用开 DevTools；应用的菜单被
   `Menu.setApplicationMenu(null)` 去掉了，没有默认的开发者工具入口）：

   ```powershell
   cd C:\Users\YDJ\Desktop\SparkiiDesktop-Pi
   git rev-parse --short HEAD      # 期望 db44eaa 或更新
   Select-String -Path apps\desktop\dist\assets\*.css -Pattern 'ui-composer-send:disabled\{[^}]*\}'
   ```

   - 旧构建：`…:disabled{opacity:.35}` → 就是那块灰。
   - 当前构建：`…:disabled{background:var(--color-disabledBg);color:var(--color-textMuted)…}`。

3. 重新构建只需一条（仓库根目录）：

   ```powershell
   git pull
   .\start.cmd
   ```

   启动后进 招标雷达 → 点右下「聊天」：输入框空时发送键是浅灰圆底 + 深灰箭头
   （深色是深灰圆底 + 浅灰箭头），不是没有图标的色块。

## 5. 验证

- `pnpm typecheck`：通过（`packages/ui`、`apps/desktop`）。
- `pnpm lint`：0 error（仓库原有 37 条 warning；本次新增文件 0 warning）。
- `pnpm --filter @sparkii/desktop exec vitest run test/startup-build-provenance.test.ts test/composer-send-contrast.test.ts`：
  2 文件 / 13 测试通过。
- `pnpm test`（全仓）：336 文件，331 通过、3 skipped、**2 失败**，均为
  `packages/agent-host` 的 Pi 运行时环境测试，与本次改动无关：
  - `pi-runtime-pool-skill-isolation.test.ts`：期望 `[skill-alpha]`，本机读到
    `['orca-cli', …]`（宿主 agent 的全局技能目录串进来了）。
  - `pi-sdk-host-tools.test.ts`：期望空工具集，本机读到 `['web_fetch','web_search']`。
  这两条在未改动的 `packages/agent-host` 上，且失败内容是本机 Pi harness 的
  技能/工具注入，不是仓库代码路径。
- 真应用探针：`app-probe.json` 记录 6 个状态的计算样式、祖先链、令牌与图标像素；
  `console` 为空（无 pageerror）。

## 6. 边界

- 未改视觉设计、未新增/改写 token；「启用=primary/onPrimary、禁用=disabledBg/textMuted」规则不变。
- `start.cmd` 不自动 pull、不 stash、不 checkout，只读 `git` 信息并打印。
- PR 不合并，等待评审。
