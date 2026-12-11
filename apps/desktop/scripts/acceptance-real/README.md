# 真机验收（acceptance:real）

一条命令跑整套：`pnpm --filter @sparkii/desktop acceptance:real`（或 `node apps/desktop/scripts/acceptance-real/run.mjs`）。
只跑某几条：`--only=3,4`。

这套东西**不是单测**：它用 Playwright `_electron` 拉起真实的 Electron 主进程与渲染进程，连真实平台栈，
每一条都在真机上断言设计稿 D1–D17 里可观测的那一半。2026-12-11 那一轮，`knowledge.search` 的正文
整段落盘、单测全绿——只有真机 grep 能看见，所以这套脚本进仓常驻。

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
| 1 | `09-local-agent.mjs` | 跳过登录后 `settings.platform.skippedLoginAt` 是显式事实；本地 Agent 没有平台票也能答完一轮 |
| 2 | `01-gate-login.mjs` | 首启出登录门；`live` + 3 个数据集 + tenderRadar；`dataDir` 里 `spk_`/密码 0 命中 |
| 3 | `02-revoke-relogin.mjs` | 撤销后不 reload、网关零自动重试、文案是「该设备已被注销」、同设备重登有 `client_relogin_after_revoke` |
| 4 | `03-access-version-offline.mjs` | 接入关闭只说部署闸门（不混「无法连接平台」）；断网降级不清票；恢复后一次重试回 live |
| 5 | `04-access-page-version.mjs` | 关闭接入/版本过低都是整页阻断、0 输入框、无「登录」入口、有升级动作 |
| 6 | `06-knowledge-nocache.mjs` | 真工具调用拿到命中；5 条真实片段在 `dataDir` **0 命中**；界面给「命中 N 段 · 正文需在线重取」 |

产物：`.acceptance-out/log-*.txt` 与 `.acceptance-out/shots/*.png`（已 gitignore）。
