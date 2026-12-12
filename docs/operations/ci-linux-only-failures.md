# CI 红：哪些是 Linux-only 的测试/环境问题，哪些是真缺陷

main 长期 19 个测试文件在 GitHub Actions（ubuntu-latest）上失败，本机（Windows 11 + Asia/Shanghai）
只红 4 个。这份文档记录**逐条的判定与理由**，避免下次有人把同一个坑再"修"一遍，
也避免有人用"已知不稳定"把它们盖过去。

判定基线：main@`0588ed4c`，run `48965019447`（`gh run view --log-failed`）。
复现方式：把工作树 rsync 进 WSL Ubuntu 26.04（`pnpm install --frozen-lockfile` 后
`vitest run <files>`），即与 CI 同一条 POSIX 路径。

| 文件 | CI 错误串 | 本机(Windows) | 判定 |
| --- | --- | --- | --- |
| `packages/agent-host/test/tool-registry.test.ts` | `Error: Failed to run ripgrep: spawn rg ENOENT` / `spawn fd ENOENT` | 绿（rg/fd 在 PATH） | **CI 镜像缺件**，不是代码缺陷 |
| `apps/desktop/test/platform-session.test.ts` | `Error: ENOTEMPTY: directory not empty, rmdir '/tmp/platform-session-*'` | 绿 | **测试 teardown 与产品后台写入的竞态** |
| `apps/desktop/test/tender-radar-model.test.ts` | `expected '今天 01:30' to be '今天 09:30'` | 绿（TZ=+08:00） | **断言绑了时区**，产品按本机时区显示是对的 |
| `apps/desktop/test/figure-inner-title.test.ts` | `expected +0 to be 37` | 红（同样） | **断言写错了产品不变量**（见下） |
| `apps/desktop/test/surface-token-drift.test.ts` | `expected [ Array(8) ] to deeply equal []` / `expected [ '--ticker-duration', …(2) ] to deeply equal []` | 红（同样） | 混判：`--ticker-*` 是真缺口，mask 的 `#000` 不是调色板 |
| `apps/desktop/test/bid-writing-polish-styles.test.ts` | `expected '…styles.css…' not to match /#[0-9a-fA-F]{3,8}\b/` | 红（同样） | 真有硬编码回落色 + 注释里的旧色值 |
| `apps/desktop/test/{action-normalizer,document-access,runtime-action-router,task-grant-factory,workspace-file-service.integration,workspace-relocation}.test.ts` | `identity: "object:/home/runner/work/…/c:/ws/c:/ws/src/a.ts"`、`scope: 'external'`、`expected false to be true` | 绿 | **win32 路径语义在 POSIX 上不成立**（一条共享根因） |
| `apps/desktop/test/update/{install-transaction,power-cut,service,snapshot}.test.ts` | `expected { ok: false, … } to deeply equal { ok: true, … }`、`EXEC_PATH_UNAVAILABLE` vs `INSTALL_DIR_TOO_BROAD` | 绿 | **平台门禁没有注入点**（产品只跑 Windows，单测在 Linux 上跑的是「非 win32 分支」） |
| `apps/desktop/test/update-watchdog.test.ts` | `expected '+CioxG5nl+q2ra3S+…' to be 'SHA-FIRST-WINS'` | 绿 | 用例前提是 "读句柄占用 ⇒ rename 失败"，POSIX 上 rename 不需要独占 |
| `apps/desktop/test/memory-truth-batch.test.ts` | `expected [Function] to throw an error` | 绿 | 用例的「重复目标」现场在 POSIX 上是空的（`path.join` 自己折掉了 `..`） |

## 逐条理由

### 1. `rg` / `fd` 不在镜像里（环境）

`packages/agent-host/src/workspace-search-tools.ts` 直接 `spawn('rg')` / `spawn('fd')`。
`recursive path fence` 那 6 条用例的前提是这两个二进制存在。ubuntu-latest 镜像不带它们，
于是失败信息是 `spawn rg ENOENT`——这是**环境缺件**，不是代码缺陷，更不该 skip 用例
（skip 掉的是产品搜索路径的围栏回归）。

修法：`.github/workflows/ci.yml` 里装 `ripgrep`、`fd-find`，并把 `fdfind` 链成 `fd`
（Debian/Ubuntu 的包名与可执行文件名不同）。装完打印 `rg --version` / `fd --version` 作为证据。

同一修复在 WSL 里用用户目录安装的同版本二进制验证过：`tool-registry.test.ts` 32 条全绿。

### 2. `/tmp` teardown 的 `ENOTEMPTY`（测试竞态）

`PlatformSession.init()` 之后**故意**留了一条后台迁移（`void this.supersedeLegacyIfNeeded('startup')`、
`ensureManagedSince`），它会异步写回 `settings.json`。用例结束与这次写入撞在一起时，
POSIX 的递归删除（逐个 unlink 再 rmdir）就会看到"目录里又出现了文件"：`ENOTEMPTY`。

产品行为是对的（fire-and-forget 的迁移不该卡住启动）。测试的 teardown 用了
`rm(dir, { recursive: true, force: true })` 一把梭，没有"删完再看一眼"。

修法分两步：

1. **完成点可等待**：`PlatformSession.whenIdle()` 持有所有 fire-and-forget 任务的 promise
   （启动探测、旧连接迁移、托管标记写入），用例与 teardown 直接 `await` 它，
   先后关系确定——不是"再手工排一次队"，也不是等固定时间。
2. `test/support/remove-temp-tree.ts`——**删后校验 + 有界重试**，现在只兜底文件系统本身
   （POSIX 递归删 与 Windows 句柄释放），目录确实不存在才算完；超限直接抛错。

明确**没有**加大 sleep 来掩盖竞态。

### 3. `formatWhen` 的 +08:00 断言（时区）

`formatWhen()` 印的是**本机时区**的墙上时间（`date.getHours()`），这是产品要求：
用户看到的是他自己那块的钟。断言里写死 `+08:00` 的输入并期望 `09:30`，
在 UTC 的 runner 上就变成 `01:30`。

修法：输入改成不带偏移量的本地时间字符串（`'2026-11-30T09:30:00'`），
今天/昨天/跨月的判定逻辑一条没放宽，另补一条跨年日期必须带年份的断言。

### 4. `figure-inner-title`：数据图总高不随图头变化，是设计

这条不是字体度量问题。原断言是
`bar.height - barNoHead.height === LINE.kind + 21`（期望"印了单位就高 37px"）。
数据图的绘图区是按"整图落在类型上限内"**反向预算**的
（`figure-chart-html.ts` 的 `bodyBudgetOf()`：`cap - margin - frameHeight - fixed`），
印了图头，绘图区就矮一个图头，**整图高度不变**。这是刻意设计：藏掉单位标签，
多出来的 37px 给图本身，而不是让图变矮。

所以"总高 +37"从来不是产品不变量；真的不变量是
**图头确实进了预算**。断言改成：标签真的印出来 / 不印标签时 svg 主体正好高出一个图头 /
总高不变且不超过类型上限。这比原断言更强（原断言只要总高差对上，图头照样可能被裁）。
顺带把标题里过期的"标签行 15"改成 `LINE.kind` 的实际值 16。

### 5. `surface-token-drift`：三种情况要分开判

- `--ticker-duration` / `--ticker-delay` / `--ticker-distance`：**真缺口**。
  三个值由 `radar-ticker.tsx` 在量完宽度后写到行内样式上，CSS 里从未声明。
  未声明的自定义属性在 computed-value time 会让整条 `animation` 静默失效，
  JS 还没跑完（或这段 HTML 被单独打印）时就露出来了。修法是在 `.ticker-track` 里
  声明兜底值（`0px` / `0s` / `0s`），JS 照旧覆盖。**这是代码修复。**
- `#b42318` 作为 `var(--bw-risk, …)` 的回落值：**真漂移**。`--bw-risk` 就在同一文件的
  令牌块里声明（`var(--color-risk)`），回落值是第二份调色板。三处全部删掉回落。
- 同一文件注释里还留着旧色值 `#14161A` / `#16181C`：守卫扫的是整份 CSS（注释也算），
  把注释改写成"浅色正文色压在深底上"即可，语义没丢。
- `mask-image` 里的 `#000`：**不是调色板漂移**。mask 的 `#000` 是**不透明度档位**
  （alpha stencil），不画到屏幕上，也不该跟着主题走（暗色下换色反而是错的）。
  修法：这条扫描先剥掉 `mask-image` 声明再找 hex；**其余所有上色声明**
  （`background` / `color` / `border` …）仍然逐字扫描，allowlist 之外一个 hex 都不放过。

### 6. 平台门禁没有注入点（C 类）

产品只跑 Windows（NSIS 安装事务、注册表、watchdog 都是 win32 语义），单测跑在 Linux 上：
`process.platform !== 'win32'` 的分支直接返回 `null`，于是"全部依赖都是假成功"的用例
拿到 `ok: false`。`installer.ts` 里 `resolveInstallDirectoryWith()` 已经接受
`platform?: NodeJS.Platform` 注入，但 `runInstallTransaction()` 没有把它透出来。

判定：**测试描述的是期望行为**（Windows 现场），缺的是注入点，不是行为。
修法是给依赖面加 `platform`（缺省 `process.platform`，生产行为一字不变），
用例显式传 `'win32'`。

同一族还有三处「路径/生命周期假设」：

- `installer.ts` 的 `assertInstallDirAnchored` / `isPathInside` / `isDirectChildOf` /
  `deployedWatchdogPath` 仍然用宿主平台的 `dirname`/`resolve`：POSIX 上
  `dirname('D:\\software\\SparkiiPi\\Sparkii.exe')` = `'.'` ⇒ 每条用例都拿到
  `EXEC_PATH_UNAVAILABLE`。判定：**同一个根因的余波**，一并改走平台中立路径层。
- `snapshot` 的 `mtimeMs`：`copyFile()` 在 POSIX 上不搬 mtime（Windows 的 CopyFile 会），
  manifest 又取拷贝后 dst 的 mtime，于是同一字段在两边含义不同。判定：**真缺陷**
  （快照是备份介质，时间戳跟着备份时刻跑是错的），改成记录走目录时读到的**源 mtime**；
  哈希/字节仍取 dst（那两个才是「快照实际持有的内容」）。
- `service.test` 的「状态写不回」现场：Windows 靠读句柄让 rename EPERM；POSIX 没这回事。
  判定：**产品行为对，现场不可移植**。修法：非 win32 改成把状态文件所在目录
  （`<dataDir>/updates/`，chmod 不递归，盯错层等于没挡）改成不可写，断言一字未改。

### 7. win32 路径语义在 POSIX 上不成立（D 类共享根因，六个文件同一条原因）

失败长这样（action-normalizer）：

```
- "identity": "object:c:/ws/src/a.ts",  "scope": "workspace"
+ "identity": "object:/home/runner/work/…/c:/ws/c:/ws/src/a.ts",  "scope": "external"
```

`node:path` 的 `isAbsolute` / `resolve` / `dirname` / `join` / `relative` 是**按宿主平台**
选实现的。POSIX 上 `isAbsolute('C:/ws/src/a.ts')` 为 false，`resolve('C:/ws', 'C:/ws/src/a.ts')`
于是拼成 `/home/runner/…/C:/ws/C:/ws/src/a.ts`：工作区内的写被判成 `scope: 'external'`，
策略层给 `workspace.write-outside`（deny）。runtime-action-router 的 `status: 'denied'`、
task-grant-factory 的 scratch 根、workspace-relocation 的每个失败码，都是这一条的余波。

判定：**不是六个 bug，是一条**。产品在 Windows 上永远走不到这条偏差（两种语义等价），
而围栏的判别对象本来就是 win32 形态的路径。

修法（一次性，不逐文件打补丁）：`packages/approval/src/security/platform-path.ts`，
按**路径形态**（盘符 / UNC / `\\?\`）选语义，其余走宿主平台，提供
`isAbsolutePath` / `resolvePath` / `resolveSinglePath` / `joinPath` / `dirnamePath` /
`relativePath` / `pathComparisonKey` / `isSameOrDescendantPath`；六个模块统一改用。
`isSameOrDescendantPath` 按**路径段**比较，不用字符串前缀（`C:/ws` 不吃 `C:/ws2`）。

同一轮还修了真探针 `windows-platform.ts`：它原先把任何输入都当 win32 路径，
`validateWindowsPath('/tmp/x')` 直接抛错，于是 `workspace-file-service.integration`
那组「真探针 + 真符号链接/硬链接」在 Linux 上一条产品路径都走不到（绿只是因为
它期待拒绝）。现在形态感知：win32 形态照旧，POSIX 宿主上的真实临时目录走 POSIX 语义——
Windows 行为一字不变，Linux 上的覆盖反而变成真的。

### 8. `update-watchdog`：用例前提是 Windows 独占语义

用例要造「目标被占用 ⇒ rename 失败」。Windows 上别的进程持有读句柄且不带
`FILE_SHARE_DELETE` 时 rename 会 `EPERM`；POSIX 的 rename 是 unlink 语义，读句柄
根本挡不住，于是「确定性地让位」这个分支永远走不到。

判定：**被验的代码路径是对的**（rename 抛错 ⇒ 让位、删掉自己的 `.tmp`、不改判、
留可读说明），缺的只是一个能确定性触发它的现场。
修法：premise 按平台选——win32 保持读句柄；POSIX 把 `install-result.json` 位置放成
**非空目录**（rename(file → dir) 必然 EISDIR/ENOTEMPTY），断言逐条保留（退出码透传 /
占据者一字未动 / 无 `.tmp` 残留 / stderr 有让位说明）。

### 9. `memory-truth-batch`：现场构造本身在 POSIX 上是空的

用例要造「两个写法不同、但指向同一份真相文件」的重复目标。原来的第二个键是
`join(dir, 'agents', '..', 'user.json')` —— `path.join` 自己就把 `..` 折掉了，
于是 `Map` 里只有一条，重复检测根本没被走到（win32 上靠第三条大小写别名才红）。

判定：**断言是对的**（同一真相目标的不同写法必须在创建 journal 之前被拒），
假的只是现场。修法：用字符串拼出来的等价写法（`<dir>/./user.json`，键不同、
resolve/canonicalize 后相同）；符号链接/硬链接不适合做这个现场——路径守卫会在
更早的地方以「真相路径包含链接」拒掉，验到的就不是「重复目标」那条判据。

## 附：另外两条本机（Node 26）的已知红，不在本文范围

`pi-runtime-pool-skill-isolation` / `pi-sdk-host-tools` 在本机 Node 26 上红（skills/tools
装配与 pi SDK 版本漂移），以及一批直接摸裸全局 `localStorage` 的 `*.test.tsx`
（`localStorage is not available because --localstorage-file was not provided`）。
两类都在 main 上就红，与本轮改动无关，由单独的「纯测试装配」PR 统一处理。
