# 合同审核 P0 · W7 金标离线评测结果（合成金标，逻辑门槛）

- **日期**：2026-12-24
- **测试入口**：`apps/desktop/test/contract-golden.test.ts`（辅助：`apps/desktop/test/contract-golden-helpers.ts`）
- **运行命令**：
  ```bash
  pnpm exec vitest run apps/desktop/test/contract-golden.test.ts
  ```
- **金标夹具**：`apps/desktop/test/fixtures/contract-review/golden/**`（5 份合成合同 + `expected.json` + `template-snapshot.json`；未改动合同/expected/seed/law 内容）。
- **口径声明**：5 份金标均为**虚构合成**且**未经法务签认**；本结果只作为 W3/W4 引擎、陷阱与后处理逻辑的离线回归门槛，**不构成真实合同召回率/法律意见的宣称**。真实模型评测见文末可选脚本，不伪造结果。

## 1. 评测链路（离线、不依赖网络/真实模型）

每份 golden 走真实产品链路：

1. **W2 文档结构**：`parseDocument(path, { includeStructure: true })`（txt 走 `buildTextStructure`，`golden-procurement-01` 走真实 docx 解析与 `DocumentTable`，断言 `structure.text === ParsedDocument.text`、表格 5×6）。
2. **企业配置快照**：`goldenSnapshot` 用 `adaptContractConfig(config-published-v3-ok)` 构造 enterprise v3 快照，`reviewRules` 为全部 45 条 seed 规则（由 `resolveEffectiveRules` 按 contractType/myRole/businessLines 过滤），`templates[0]` 取各 golden 的 `template-snapshot.json`；`lawLibrary` 指向内置已验证快照 `prc-contract-law@2026.12`（checksum `3bc33714…`）。
3. **W3 引擎/模板/法规**：真实 `evaluateContract`（确定性检查 + 模板三 checker）、`lookupLaw`、`validateCitations`。
4. **W4 编排**：真实 `runContractOrchestrator`（prepare → parse → deterministic → retrieve(law) → review(分组) → verify(回查/去重/锁级/引用校验) → finalize；落盘 `engine.json`/`result.json`/`effective-rules.json`/`progress.json`/`partial/groups/*`）。
5. **脚本化 mock LLM**：按分组输入返回合法 JSON（`{items:[...]}`）：
   - 确定性层未覆盖的 `requiredFindings` 按 expected quote 返回 draft；确定性已覆盖的带 legalBasis 项用同 anchor/cp 合并 draft 注入合法引用；
   - 故意注入：旧法《中华人民共和国合同法》第六十条 + 库外条号「民法典第九千九百条」、坏 checksum（`0×64`）、改级（`low`/`concede`）、覆盖 `proposedText`、伪造 quote；
   - 后处理断言：坏引用/旧法/库外条号全部丢弃并计 `droppedCitations=3`，伪造 quote 被丢弃并计 `droppedUnverified=1`，改级被锁回并计 `gradeOverridden=1`，模型 `proposedText` 不生效。

## 2. 指标表（5 份）

| Case | 合同类型 / 角色 | 必报项数 | 必报召回 | 误报（mock 未配平项，上限 maxFalsePositives=2） | 确定性额外命中（记录项） | 定位准确率（anchor 切片=quote） | 引用可回源率 | 旧法/库外条号残留 | 陷阱触发 | 重复运行一致 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `golden-bim-01` | `bim` / `party_b` | 6 | **100% (6/6)** | **0** | 4 | **100%** | **100% (6 refs)** | 0 | 3/3 | engine 字节一致；result 稳定 |
| `golden-software-01` | `software` / `party_b` | 6 | **100% (6/6)** | **0** | 1 | **100%** | **100% (2 refs)** | 0 | 3/3 | engine 字节一致；result 稳定 |
| `golden-procurement-01` | `procurement` / `party_a` | 5 | **100% (5/5)** | **0** | 2 | **100%** | **100% (1 ref)** | 0 | 2/2 | engine 字节一致；result 稳定 |
| `golden-subcontract-01` | `subcontract` / `party_b` | 6 | **100% (6/6)** | **0** | 3 | **100%** | **100% (9 refs)** | 0 | 2/2 | engine 字节一致；result 稳定 |
| `golden-nda-01` | `nda` / `party_b` | 5 | **100% (5/5)** | **0** | 13 | **100%** | **100% (11 refs)** | 0 | 2/2 | engine 字节一致；result 稳定 |

口径说明：

- **误报**：离线 mock 断言 `unexpectedLlmItems = 0`（脚本化模型只输出 expected 必报项 + 将被后处理丢弃的坏样例），满足每份 `≤ maxFalsePositives=2`；同时 `requiredItems` 误报率 0%。
- **确定性额外命中**：上表「确定性额外命中」是通用 45 条 seed 在合成合同上按规则 checker/缺失主题触发的**确定性层**发现（例如 NDA 不涉及价款/验收条款而被通用规则报缺失、`breach-001` 对逾期付款免责措辞命中），均带真实原文 anchor 且与规则锁级，**不属于 mock LLM 误报**。这些额外项若按严格 `requiredFindings` 集合口径计算会超过 `maxFalsePositives=2`，属于「通用内置清单是否应对 NDA/非买卖类合同抑制不相关主题」的产品/内容口径问题（W7 不改 seed/产品逻辑），记录为待法务/产品确认项。
- **定位准确**：所有 result items 均 `anchor.verified=true`、`confidence='exact'`、无 `ambiguous`；`structure.text.slice(charStart,charEnd)` 归一化后等于 `item.quote`，且 quote 是原文子串。
- **引用可回源**：所有 `legalBasisRefs` 的 `entryId` 在 `law/library.json` 可查、`checksum/lawName/articleNo/version` 与条目一致、`quote` 是 `entry.text` 子串；旧法《合同法》、库外条号「第九千九百条」/`entryId=民法典-第九千九百条` 在 `result` JSON 中 0 出现；`not_found` 项 `formatLegalBasisRefs([]) === 「未在法规库找到对应依据」`。
- **重复运行一致**：同一 fixture + 固定 mock 输出运行两次（不同 `reviewId/sessionId/generatedAt`）：`engine.json` 字节完全一致；`result.json` 除 `generatedAt/reviewId/sessionId` 外深度相等；`diagnostics`/锁级/引用一致。
- **元数据记录**：enterprise 结果 `configVersion=3`、`configSource='enterprise'`；`seedVersion='2026.12.0'`；`lawLibraryVersion='2026.12'`、`lawLibraryStatus.snapshotVersion='2026.12'`、`snapshotChecksum=3bc33714…`、`versionAligned=true`、`snapshotValid=true`、`snapshotSource='bundled'`。builtin 路径的 `seedVersion` 追溯由 `contract-orchestrator.test.ts` 覆盖。

## 3. 陷阱触发明细（5 份全部通过）

| 陷阱 | Case | 断言结果 |
|---|---|---|
| `amount-case-mismatch` | `golden-software-01` | `pay-001` 确定性 high：大写 1,200,000 vs `¥1,000,000`，quote/anchor 命中第7条 |
| `payment-percent-sum` | `golden-bim-01` | `pay-003` 确定性 high：30%+40%+40%=110%，quote 命中第8条 |
| `date-order` | `golden-procurement-01` | `delivery-001` 确定性 2 项：签署 2027-03-15 > 生效 2027-03-01；交货 2027-05-20 > 验收 2027-05-10 |
| `party-consistency` | `golden-subcontract-01` | `gen-002` 确定性 high：首部全称 vs 第15条签署页「华筑数字工程」 |
| `wording-prohibited` | 全部 5 份 | bim `change-002`「另行协商」；software `delivery-002`「甲方满意」+`software-001`「按甲方要求开发全部」；procurement `change-002`「另行协商」；subcontract `change-002`「另行协商」；nda `ip-003`「无限制使用」+`scope-003`「按甲方要求提供全部」+`change-002`「另行协商」 |
| `template-lock-changed` | `golden-bim-01` | `templateCheck=evaluated`；locked `{total:3,passed:2,changed:1,missing:0}`；`gen-001`/`cp-template-lock-changed` 确定性 finding；第1/4条不误报 |
| `template-fillable-missing` | `golden-software-01` | `evaluated`；locked changed=0（占位符 segments 对齐不误报）；fillable `{total:1,filled:0,missing:1}`；`gen-001`/`cp-template-fillable-missing` |
| `template-mismatch` | `golden-nda-01` | `evaluated`；`usesCurrentTemplate={verdict:'no',reason:'declared_mismatch',declaredVersion:'2025.06'}`；locked changed=0；`gen-001`/`cp-template-mismatch` |
| 模板不可用（否定） | `golden-procurement-01` | `templateCheck={status:'unavailable',reason:'template_forbidden',templateAccess:'forbidden',template:{templateId:'tpl_2026_procurement'},lockedClauseCount:4,fillableFieldCount:3}`；无 `gen-001` finding；`templateCheck/input.template` 不含 `version/documentName`；不含「通过/已用最新模板/全部通过」；基础审查与结果 schema 完成 |
| 无模板（否定） | `golden-subcontract-01` | `status='skipped'`, `reason='no_template'`, `template=null`, counts 0；无模板 finding |

附加模板夹具用例：`golden template fixtures: missing locked clause and comparison_disabled never report pass or fabricate findings`：
- 在 bim 模板上追加一条合同不存在的锁定条款 → `locked={total:4,passed:2,changed:1,missing:1}`，同时产出 `changed` 与 `missing` 两条 `cp-template-lock-changed` finding，anchor 真实回查；
- software 模板 `comparison_enabled=false` → `skipped/comparison_disabled`、无模板 finding、`usesCurrentTemplate.verdict='unknown'`、无通过文案。

## 4. 立场切换与 expectedElements

- 5 份均断言 `resolveEffectiveRules` 得到的 `party_a`/`party_b` 规则 id 列表逐字等于 `expected.json.stanceExpectations`，`party_b` 专属 4 条（`scope-003`/`scope-004`/`pay-004`/`ip-002`）只出现在 `party_b`。
- 编排层 `stance switch changes rule sets and item sets` 用 NDA 与采购两份真实跑 `party_a` vs `party_b`：`party_a` 输出无 party_b 专属规则项，`party_b` 输出含 party_b 专属项，item 集不同。
- `expectedElements` 断言：金额（numeric/大写/currency，NDA `amount=null`）、付款节点比例与触发条件（5 份全部逐项匹配）、签署/生效/交付/上线/验收日期（`extractDateFacts` + 文档日期兜底）、保密期限/管辖/主体全称与签署简称、`golden-procurement-01` 表格 5×6 与表合计 580000。

## 5. W7 测试暴露并修复的最小产品 bug

- **位置**：`apps/desktop/shared/contract-review/engine/extract-elements.ts` · `cleanPaymentCondition`
- **现象**：付款条件在首个 `付` 字处截断，导致「预付款」被截成「预」、「需求规格确认并交付原型」被截成「需求规格确认并交」、「地下室深化成果交付并验收合格」被截成「地下室深化成果交」，与 golden `expectedElements.paymentNodes[].trigger` 不符（段内 `交付` 中的「付」被当作付款动词）。
- **最小修复**：付款动词匹配改为 `/支付|(?<![交预首])付款|(?<![交预首])付/`，仅排除「交付/预付款/首付款」等复合词中的「付」；不动其它逻辑。修复后 5 份 payment trigger 与 expected 逐项一致，既有引擎/编排/导出/UI 测试全绿。

## 6. 可选真实模型评测脚本（不进 CI、不伪造结果）

- **文件**：`apps/desktop/test/contract-review-eval.ts`
- **配置/命令**：`apps/desktop/vitest.contract-eval.config.ts`；`apps/desktop/package.json` 脚本 `eval:contract`。
  ```bash
  # 显式跳过（与 e2e/pilot.spec.ts 一致）
  SPARKII_SKIP_LLM=1 pnpm --filter @sparkii/desktop eval:contract

  # 真实模型（OpenAI-compatible /chat/completions；也接受 DEEPSEEK_API_KEY / OPENAI_API_KEY）
  SPARKII_EVAL_API_KEY=sk-... SPARKII_EVAL_BASE_URL=https://api.deepseek.com/v1 \
    SPARKII_EVAL_MODEL=deepseek-chat pnpm --filter @sparkii/desktop eval:contract
  ```
- **行为**：对 5 份 golden 每份运行 `SPARKII_EVAL_REPEATS`（默认 2）次完整 W4 编排（真实模型 `sendPrompt`）；记录每份 `requiredFindings` 召回（逐 run + 合并）、总必报召回（门槛 ≥85%，与 spec §6.1 一致）、item 集 Jaccard 稳定性（目标 ≥90%，不阻断）、引用可回源率、诊断计数；结果写 `docs/contract-review/2026-12-24-w7-real-model-results.json`（可用 `SPARKII_EVAL_OUT` 覆盖）。缺少凭证且未设置 `SPARKII_SKIP_LLM=1` 时直接失败提示，**不会用 mock 伪造结果**。
- **本次未运行真实模型**：工作区无真实模型凭证；真实模型召回/稳定性记录与合法签认待交付前在配置好 provider 的环境执行。

## 7. 剩余待真机 / 真模型 / 联调项

1. 真实模型评测（上述脚本）与 5 份合成金标的法务签认；签认前只作逻辑门槛。
2. `apps/desktop/e2e/pilot.spec.ts`：选择器/流程已按 W6 工作台更新（`agent-card-contract-review` → `contract-workbench` → `confirm-contract-type` → `start-review` → `contract-progress` → `open-result` → `result-summary` → `open-export` → `export-panel` → 审批「允许」→ `export-success`），旧的 Ask/Auto review/Host Git Bash/顶层审计按钮断言已不在该文件；依赖真实模型 + Electron + 审批 UI，无法在 CI 验证，保留 `SPARKII_SKIP_LLM=1` skip 与 360s 超时。
3. 平台联调（真实 6 库/ACL 账号/发布配置/法规快照端点）与 W0 记录的平台侧路由/模板发布警告确认。
4. 通用清单对 NDA 等非买卖类合同产生较多「缺失主题」确定性发现的口径问题（见 §2 说明），待产品/内容确认是否按合同类型收敛规则，不在 W7 修改 seed。
