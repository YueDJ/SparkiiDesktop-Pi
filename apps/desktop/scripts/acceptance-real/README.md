# 真机验收（acceptance:real）

一条命令跑整套：`pnpm --filter @sparkii/desktop acceptance:real`（或 `node apps/desktop/scripts/acceptance-real/run.mjs`）。
只跑某几条：`--only=3,4`。指向远端平台：`--target=remote`（默认 `http://1.94.55.61`，可用 `PLATFORM_URL` 覆盖）。
只验连通性（不需要构建、不需要账号）：`--target=remote --only=0`。

这套东西**不是单测**：它用 Playwright `_electron` 拉起真实的 Electron 主进程与渲染进程，连真实平台栈，
每一条都在真机上断言设计稿 D1–D17 里可观测的那一半。2026-12-11 那一轮，`knowledge.search` 的正文
整段落盘、单测全绿——只有真机 grep 能看见，所以这套脚本进仓常驻。

## 远端目标与账号

- `--target=remote`：跳过本地栈证书假设，健康检查改打远端 `/api/v1/system/healthz`；
  **local-only 场景（改 DB / 撤销设备 / 改接入开关 / 改最低版本）自动 SKIP**，绝不写远端配置。
- 远端会真实登录、读写业务数据：只用临时账号；`share`/`upload` 场景优先用无效 body 验 400，
  或跑完由平台侧清理（桌面端没有删除接口）。不要对远端执行删库/停服务/改配置。
- 口令只从文件/环境读，**不写进仓库、日志、报告或截图**：
  - `PLATFORM_ACCOUNTS_FILE=/path/accounts.json`，形如
    `{"default":{"email":"...","passwordFile":"..."},"b":{...},"sales":{...},"plain":{...}}`；
  - 或 `PLATFORM_EMAIL` / `PLATFORM_PASSWORD_FILE`，角色账号用 `PLATFORM_<ROLE>_EMAIL` / `_PASSWORD_FILE`。
- 登录配额满（平台返回 107）时等一分钟再跑，不要当成失败。

## 前置

1. 平台栈在跑，`https://127.0.0.1/api/v1/system/healthz` 返 200（起法见平台仓
   `docs/design/platform-unify/LOCAL-STACK-RADAR.md`；TLS 部署要挂 `docker/nginx/ragflow.https.conf`）。
2. 自签证书时把 CA 指给脚本：`ACCEPTANCE_CA=<ca.pem>`；脚本默认看 `.acceptance-out/certs/ca.pem`。
3. 应用先构建：`pnpm --filter @sparkii/desktop build:renderer && pnpm --filter @sparkii/desktop build:main`
   —— 脚本会拒绝在「源码比产物新」时运行，不会用旧包给你绿灯。
4. 账号：`PLATFORM_EMAIL` / `PLATFORM_PASSWORD`（缺省 `radar-verify@local.test` / `CredInt!2026`），
   数据集 `DATASET_ID`（缺省为企业规章制度库）。

## 场景

| # | 脚本 | 断言 |
|---|---|---|
| 0 | `00-target-probe.mjs` | 目标可达：healthz 200、`public_key` 带 PEM、无凭据 bootstrap 回平台 401 信封（不启动应用、不需账号） |
| 1 | `09-local-agent.mjs` | 跳过登录后 `settings.platform.skippedLoginAt` 是显式事实；本地 Agent 没有平台票也能答完一轮 |
| 2 | `01-gate-login.mjs` | 首启出登录门；`live` + 3 个数据集 + tenderRadar；`dataDir` 里 `spk_`/密码 0 命中 |
| 3 | `02-revoke-relogin.mjs` | 撤销后不 reload、网关零自动重试、文案是「该设备已被注销」、同设备重登有 `client_relogin_after_revoke` |
| 4 | `03-access-version-offline.mjs` | 接入关闭只说部署闸门（不混「无法连接平台」）；断网降级不清票；恢复后一次重试回 live |
| 5 | `04-access-page-version.mjs` | 关闭接入/版本过低都是整页阻断、0 输入框、无「登录」入口、有升级动作 |
| 6 | `06-knowledge-nocache.mjs` | 真工具调用拿到命中；5 条真实片段在 `dataDir` **0 命中**；界面给「命中 N 段 · 正文需在线重取」 |
| 7 | `10-identity-and-address.mjs` | 抽屉显示平台身份/邮箱/平台 origin；整页无 `127.0.0.1:9380`、无 API Key 徽标 |
| 8 | `11-dataset-parity.mjs` | 问答面 `listRagDatasets` 的 id 集合 === `platformStatus().datasets` |
| 9 | `12-radar-origin.mjs` | 把 `tender-radar.json` 的 `baseUrl` 改成 `http://127.0.0.1:8000` 后重启，审计里雷达请求 origin 仍是平台 host，`127.0.0.1:8000` 0 命中（验收 4 + 15） |
| 10 | `13-managed-invisible.mjs` | 托管态（含登出后仍托管）知识与数据页无地址/Key 输入框、无 mock/live、无 9380；显式 `clearManaged` 才回到未托管（验收 5/6/8/11） |
| 11 | `14-switch-account.mjs` | A 登出清托管、B 登录后身份与数据集跟着换（需 `PLATFORM_ACCOUNTS_FILE` 的 `b` 角色；未设则 SKIP） |
| 12 | `15-rollback-managed.mjs` | 删掉 keyring 里的平台票后重启：`managed` 仍在、界面说「登录已失效」、旧 Key 取不出来（验收 11/16；等价态复现，不是原 `rollbackLogin` 触发路径） |
| 13 | `16-supersede.mjs` | 登录后写 `legacy.supersededAt`、旧雷达文件变 `disabled`；重启不重写（验收 9） |
| 14 | `17-permissions.mjs` | 两种账号的真实授权矩阵：无成员行账号 `/v1/tenders` 与 `tenant.update` 都 403 `FORBIDDEN`；销售读 200、`tenant.update` 403；share/upload 用无效 body 回 400（不写数据，也永不是 403）——验收 13/14 的服务端一半 |
| —（单独跑） | `19-account-drawer-logout.mjs` | 托管态（`legacy.managedSince`，无票）账号抽屉里有带文字的「退出登录」与代价说明；一次点击后**抽屉不关**、就地换成未登录视图（平台身份/服务地址消失、本机身份 + 平台连接未登录 + 登录），`settings.json` 的 `legacy.managedSince` 真被清掉；不需要平台栈（`node scripts/acceptance-real/19-account-drawer-logout.mjs`） |

## 需要华为云真实数据才能判的两项

- **验收 3（问到只有平台库才有的答案）**：远端现网只有演示库 `Test`（1 份文档），且它的内容不是企业规章制度语料；
  `06-knowledge-nocache.mjs` 会拿到 0 命中并如实拒绝，因此无法断言“带出处”。等平台侧把真实语料库授权给验收账号后，
  用 `DATASET_ID=<库 id>` 重跑该场景即可；检索链路本身（平台 origin + 平台票 + 命中 0 也如实返回）已验证。
- **验收 14 的 share/upload 真 200**：为避免写 `radar_tender`（无删除接口），套件用无效 body 只验 400，
  证明客户端没有角色预拦、服务端也没回 403；真 200 需 owner 在临时账号下手动点一次并接受会有记录残留。

## 权限矩阵（自动）

验收 13/14 的服务端语义由 `17-permissions.mjs` 用两个账号直接验：无 `radar_member` 的非管理员 → `/v1/*` 全是
403 `FORBIDDEN`；有 `radar_member` 的销售 → 读 200、`tenant.update` 403、share/upload 不 403。
客户端只有一条权限支路：403 → 「无权限」，不写角色名（单测 `tender-radar-polish.test.tsx` 锁住）。

产物：`.acceptance-out/log-*.txt` 与 `.acceptance-out/shots/*.png`（已 gitignore）。
