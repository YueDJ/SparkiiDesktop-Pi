# PROVENANCE — golden-nda-01

- **Case ID**：`golden-nda-01`
- **合同类型**：`nda`（保密协议）
- **我方立场（myRole）**：`party_b`（接收方/服务方）
- **合同文件**：`contract.txt`（合成中文合同，约 1525 个汉字，含第1条–第13条及签署页）
- **依据**：P0 spec §6.1/§6.2/§4.3/§4.11；seed `general-rules.json`（2026.12.0）；客户核对清单《合同注意事项》一、四、七、八、九类。

## 合成来源与脱敏声明

- **完全合成**：合同由内容 worker 虚构撰写，未使用任何真实客户资料、真实 NDA、真实数据安全评估项目或真实个人信息。
- **虚构主体与人员**：甲方“上海澜图数据科技有限公司”、乙方“启明云安全服务有限公司”、统一社会信用代码、地址、人名、电话、邮箱（`example` 域名）均为虚构，如有雷同纯属巧合。
- **无真实数据**：无真实客户名称、真实数据集、真实个人信息或出境数据；`redacted: true`。
- **非法律意见**：未经法务审签前仅用于引擎确定性逻辑与陷阱回归。

## 覆盖的检查点 / 必报项

| 规则 ID | 规则标题（seed） | 条号 | 期望原文 quote（逐字可查） | 严重度 / 档位 | 说明 |
|---|---|---|---|---|---|
| `ip-003` | 保密期限、数据使用、个人信息保护与数据出境确认 | 第4条 | `甲方有权无限制使用乙方提供的全部保密信息（含个人信息），并可向境外传输，无需另行取得个人同意。` | high / legal_confirm | 命中禁用措辞「无限制使用」；含个人信息出境未经单独同意/评估的问题 |
| `breach-002` | 赔偿有上限并排除间接损失、利润损失 | 第8条 | `乙方应承担无上限赔偿责任，并赔偿甲方全部直接损失与间接损失。` | high / must_hold | 无上限赔偿 + 包含间接损失；高风险措辞 |
| `change-002` | 变更计价方式明确，禁止只写「另行协商」 | 第9条 | `本协议未尽事宜及任何条款变更由双方另行协商解决。` | high / must_hold | 命中禁用措辞「另行协商」 |
| `scope-003` | 禁止「按甲方要求提供全部服务」式无限扩大范围 | 第3条 | `乙方应按甲方要求提供全部配合服务，包括配合甲方完成内部审计及监管问询。` | high / must_hold | 命中禁用措辞「按甲方要求提供全部」；`party_b` 专属规则 |
| `gen-001` | 使用公司最新模板且锁定条款不得擅改、可填字段填完整 | 第1条 | `本合同采用2025.06版《保密协议标准模板》订立，模板锁定条款未经双方书面同意不得修改。` | medium / legal_confirm | 合同声明模板版本 2025.06 与配置当前模板 2026.12/「2026 版保密协议标准模板.docx」不一致（`template.mismatch`，reason=declared_mismatch） |

其他已规范覆盖、作为正向/非陷阱背景的检查点：保密信息范围与例外（`ip-003`）、保密期限 3 年（`ip-003`）、知识产权与背景技术/开源许可（`ip-001`/`ip-002`）、返还销毁与保密措施、解除结算与分包限制（`breach-003`）、争议解决与通知（`dispute-001`/`dispute-002`）、有效期与续签（`dispute-003`）、签署页（`attach-002`）等。
注：NDA 不涉及合同价款与付款节点，故 `expectedElements.amount = null`、`paymentNodes = []`，并记录第8.1条违约金 50 万元；通用规则中与价款/交付/采购等强相关的主题不属本类合同必报项。

## 陷阱清单（`expected.json.traps`）

- `wording-prohibited`：第4条「无限制使用」、第3条「按甲方要求提供全部」、第9条「另行协商」；第8条另有「无上限赔偿」高风险表述。
- `template-mismatch`：第1条声明 2025.06 版模板，与配置当前 2026.12 版模板不一致。

## 模板夹具（`template-snapshot.json`）

- 形状：配置快照 `templates[0]`（`template_access: "ok"`、`comparison_enabled: true`、`version: "2026.12"`、`document_name: "2026 版保密协议标准模板.docx"`）。
- 条款：`clauses` 3 条（第1、2、5条，均 `locked:true, fillable:false`），`locked_clauses` 3 条，`fillable_fields` 0 条。
- 期望：合同声明版本/模板名与配置当前模板不一致 → `template.mismatch` fail（`reason=declared_mismatch`），绑定规则 `gen-001`；3 条锁定条款文本未改，不触发 `template.lock-changed`；无 fillable 字段，不触发 `template-fillable-missing`。

## 立场切换断言

- `myRole=party_b` 时 `scope-003`/`scope-004`/`pay-004`/`ip-002` 适用；其中 `scope-003` 为本份必报项；`stanceExpectations` 中 `party_b` 35 条 vs `party_a` 31 条。

## 法务审签状态

- **待审签**：合同文本、检查点与陷阱设计均未经过法务审签，仅作 P0 引擎/金标测试数据。
- **W7 回填项**：各 `requiredFindings` 标记 `legalBasisPending: true`，未填写 `legalBasis`；待法规库快照产出后由 W7 按 `entryId`+`checksum`+`lawName`+`articleNo`+`version` 回填并校验，禁止编造。

## 文件与 SHA-256

- `contract.txt`: `eecfb7a7d76a28818ff63c2f5f44840501bec7f127caff68fe4c8181eca0450c`
- `expected.json`: `da72885dd0d6bc3784b1e5a1e639583dc322cfb18e0005661da683b46872910c`
- `template-snapshot.json`: `5ca067cef9cab81f44ddfcc67be7b83e0efaf80bdb55a71a143a0ce240518f23`
