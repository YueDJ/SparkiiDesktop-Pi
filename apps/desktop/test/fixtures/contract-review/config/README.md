# 合同审核配置消费 fixtures（W0 / 契约终版 SparkiiRAG `e7829b79`）

本目录 fixture 供 W1/W3/W4/W5/W6 的 fetch stub、adapter、模板与设置页测试直接读取。
- **不改现有运行代码**；W0 只落 fixture + 索引。
- 依据：`docs/superpowers/specs/2026-12-24-contract-review-p0-design.md` §3.1/§3.2/§4.1/§4.11/§6.3；SparkiiRAG `docs/design/contract-review/config-contract-v1.md` @ `e7829b79` §2/§4/§5/§6/§8（该 commit 文件抬头仍写 `v1.2 修订`，内容已含 spec 所述 v1.3 补丁；见冻结文档差异记录）。
- 所有响应示例的 `law_library.checksum` 使用本仓库 `shared/contract-review/law/library.json` 的真实 manifest checksum（契约示例中的全 0 是占位值），便于同版/错版对齐测试；`entry_count=96` 与内置库一致。

## 统一格式

HTTP / bootstrap / 管理端 fixture 采用统一包装，便于 W1 测试映射为 `Response`：

```json
{
  "fixtureVersion": 1,
  "name": "<文件名 stem>",
  "description": "人类可读说明",
  "source": "契约/spec 章节",
  "request": { "method": "GET", "path": "...", "headers": { } },
  "response": {
    "status": 200,
    "headers": { "content-type": "...", "etag": "\"cr-3-...\"", "cache-control": "private, no-store", "vary": "Authorization" },
    "body": { "code": 0, "data": {}, "message": "success" }
  },
  "expect": { "classify": "...", "phase": "...", "retry": false }
}
```

- `response.body` 为 `null` = 空体（304）；字符串 = 非 JSON 原始体；对象 = JSON 体。
- `request` 仅描述触发条件（条件头等）；`expect` 是 spec §3.1.5/§3.1.3/§4.11 的断言提示，不是运行时逻辑。
- 模板 fixture 使用 `kind: "template-wire"` + `payload`（`templates[0]` wire 对象），可直接嵌入配置或喂给 adapter。

## HTTP 配置端点 fixtures

| 文件 | 场景 | 期望（spec §3.1.5 / 契约 §4.3） |
|---|---|---|
| `config-published-v3-ok.json` | 已发布 v3，模板 `ok`，知识库 2 授权 + 1 missing | 200 + 强 ETag `"cr-3-1a2b3c4d5e6f7081"` → `ready` / enterprise v3 / 原子写缓存 |
| `config-304-empty-body.json` | 带 `If-None-Match` 收到 304 空体 | 缓存命中：不解析 body、不写缓存、`etagMatched=true`、不调 `handleAuthFailure` |
| `config-404-json-envelope.json` | HTTP 404 JSON 信封（`body.code=404`） | `platform-unsupported` 回退内置；不清票/不写缓存/不重试；10 分钟 TTL |
| `config-404-html.json` | HTTP 404 HTML（非 JSON） | 同 404 JSON：404 判定先于非 JSON → `platform-unsupported`，不重试 |
| `config-502-non-json.json` | HTTP 502 HTML（网关错误） | `network` 失败：`stale` + 保留缓存 v3，错误条常驻，自动退避 2s/10s/30s×3 + 手动；不清票/不清缓存 |
| `config-200-non-json.json` | HTTP 200 HTML（代理/登录页） | 非 JSON → 网络失败（同 502），不得当成功/不得清票/不得按 304/404 处理 |
| `config-200-same-version-new-etag-acl-changed.json` | 同 `config_version=3`、ETag 变（ACL 变化），新 `datasets`/`missing_dataset_count=2` | 200 刷新 ACL + etag；**不产生 `newVersion`/不弹更新提示**；内容版本仍 3 |
| `config-200-data-null-unconfigured.json` | HTTP 200 `code:0 data:null`（无 ETag） | `unconfigured` 回退通用内置清单；清除/失效 active 企业缓存；进行中 pin 不受影响 |
| `config-200-403-acl-not-ready.json` | HTTP 200 `code:403 data.reason=acl_not_ready` | 回退内置并标「权限未就绪」；**保留票、不重试、不调 `handleAuthFailure`** |
| `config-datasets-missing-count.json` | ACL 过滤后 `datasets` 仅授权库、`missing_dataset_count=2` | 库名来自 `datasets`（不读 bootstrap）；提示「部分知识库你无权访问（2 个）」 |
| `config-knowledge-empty-binding.json` | `dataset_ids=[]`, `datasets=[]`, `missing_dataset_count=0` | `datasetIdsEmptySemantics='none'` → `degradedReason='no_binding'`，不调 retrieval，绝不退化为全部库 |
| `config-knowledge-no-accessible.json` | `dataset_ids=[]`, `missing_dataset_count=2` | `degradedReason='no_accessible_dataset'`，不调 retrieval，只提示无权数量 |

## bootstrap 增量 fixtures（契约 §5）

| 文件 | 场景 | 期望（spec §3.1.3 / §3.1.5 第 3 行） |
|---|---|---|
| `bootstrap-published-v3.json` | 读取成功且已发布：`features.contractReview=true`、`status:"published",config_version:3` | 指针版本 > active 时可先提示 `newVersion` 并拉 §4；以 §4 为准 |
| `bootstrap-none.json` | 读取成功从未发布：`features.contractReview=false`、`app_configs.contract_review.status="none"` | 立即 `unconfigured`/通用内置清单，清除/失效 active 企业缓存；仍会在触发点调 §4；草稿绝不暗示生效 |
| `bootstrap-partial-missing-app-config.json` | 读取失败态：键不出现 + `tenant.partial=true` + `features.contractReview=false` | `phase='stale'` + `lastError.kind='bootstrap-partial'`，保留缓存/错误条；**禁止标未配置/禁止清缓存**；仍尝试 §4 |

## 模板 wire fixtures（B6=A，契约 §2.5/§4.2；spec §4.11）

| 文件 | 形状 | 期望 |
|---|---|---|
| `template-ok.json` | `template_access="ok"` 完整字段（含 `version`/`comparison_enabled`/`clauses`/`locked_clauses`/`fillable_fields`） | 校验通过且 `comparison_enabled===true` 才执行 3 个 template checkers；counts = 2/2；arrays 保持输入顺序不重排 |
| `template-forbidden.json` | **精确 6 字段**：`template_id/template_access/version/comparison_enabled/locked_clause_count/fillable_field_count` | `unavailable/template_forbidden`；无模板 finding；configSummary/UI/结果/导出只留 templateId/access/counts，**不得出现 name/version/arrays** |
| `template-missing.json` | 同上 6 字段，`template_access="missing"` | `unavailable/template_missing`；同禁止泄露/不写通过 |
| `template-disabled.json` | `ok` 但 `comparison_enabled=false`（仍带 clauses） | `skipped/comparison_disabled`；关闭全部模板检查；不得输出「模板已一致/通过」 |
| `template-invalid-missing-comparison-enabled.json` | `ok` 缺 `comparison_enabled` | `skipped/template_invalid`；**不 coercion 为 false、不记 comparison_disabled/unknown** |
| `template-invalid-missing-version.json` | `ok` 缺 `version` | `skipped/template_invalid` |
| `template-ok-clauses-missing.json` | 必填齐且 `comparison_enabled=true`，但缺 `clauses` | `skipped/clauses_invalid`；不崩、不伪报 |
| `template-forbidden-missing-counts.json` | `forbidden` 缺两个 count | 不崩；`lockedClauseCount=0`/`fillableFieldCount=0`（缺省 0）；仍 `unavailable/template_forbidden` |

判定优先级（B2）：`no_template` → `forbidden/missing`（unavailable 优先，不依赖开关）→ `ok` 缺/非法必填 → `comparison_disabled` → `clauses_invalid` → `rule_missing`。

## 管理端只读/形状核对 fixtures（桌面不调用 admin；供契约回归/只读字段依据）

| 文件 | 场景 | 期望（契约 §6/§7/§8） |
|---|---|---|
| `admin-history-single-version-v3.json` | `GET /api/v1/contract-review/admin/history/3` | 固定字段 `{config_version,previous_version,published_at,published_by,changelog,changed_fields,config_hash,snapshot}`；**无 `updated_at`/无 `rollback_of`**；`previous_version=config_version-1`（v1=0） |
| `admin-rollback-success-v5.json` | `POST .../rollback/3` 成功 | 同 publish 响应 `{config_version,etag,updated_at,published_at,published_by}`；`etag="cr-5"` 逻辑值无内层引号；**无 `rollback_of`**；`config_version` 为新号 |
| `admin-409-conflict-data-three-keys.json` | 409 冲突（`draft_conflict` 示例） | `data` 统一三键 `{current_published_version,current_draft_etag,current_draft_base_version}`（无草稿后两者 null）；`draft_conflict`/`publish_conflict`/`nothing_to_publish` 共用；`etag` 为逻辑值 `draft-7` |

## 相关 fixtures（不在本目录）

- Seed 同步：`../seed/platform-seed-ids.json`（45 个升序 id，spec §3.4.2 写死）。
- 法规库 checksum：`../law/expected-checksums.json`（manifest + 96 条 entry checksum 期望值）。
- T2/T3 spike：`../spike/docx/REPORT.md`、`../spike/t3-workspace.md`。
- 金标：`../golden/**`（已合入，W0 仅核对格式，见冻结文档 §6）。
