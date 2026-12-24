# PROVENANCE — golden-subcontract-01

- **Case ID**：`golden-subcontract-01`
- **合同类型**：`subcontract`（专业分包合同）
- **我方立场（myRole）**：`party_b`（分包方）
- **合同文件**：`contract.txt`（合成中文合同，约 1807 个汉字，含第1条–第15条及签署页）
- **依据**：P0 spec §6.1/§6.2/§4.3；seed `general-rules.json`（2026.12.0）；客户核对清单《合同注意事项》一、二、四、八、十类。

## 合成来源与脱敏声明

- **完全合成**：合同由内容 worker 虚构撰写，未使用任何真实客户资料、真实分包合同、真实工程资料或真实个人信息。
- **虚构主体与人员**：甲方“中建远航建设集团有限公司”、乙方“华筑数字工程有限公司”、统一社会信用代码、地址、人名、电话、邮箱（`example` 域名）均为虚构，如有雷同纯属巧合。
- **无真实数据**：无真实客户名称、真实工程项目、真实资质证书编号；`redacted: true`。
- **非法律意见**：未经法务审签前仅用于引擎确定性逻辑与陷阱回归。

## 覆盖的检查点 / 必报项

| 规则 ID | 规则标题（seed） | 条号 | 期望原文 quote（逐字可查） | 严重度 / 档位 | 说明 |
|---|---|---|---|---|---|
| `gen-002` | 公司名称与主体全称全文一致（含封面、附件、签章页） | 第15条 | `乙方（盖章）：华筑数字工程` | high / must_hold | 首部/正文乙方全称为“华筑数字工程有限公司”，签署页写成简称“华筑数字工程”（命中 aliases 黑名单语义） |
| `breach-003` | 解除条件、结算交接明确，分包转包需书面同意 | 第11条 | `乙方可将部分非核心工作交由合作单位完成，无需另行取得甲方书面同意。` | high / must_hold | 分包无需甲方书面同意，违反分包同意要求 |
| `pay-003` | 付款节点比例合计、触发条件与验收挂钩 | 第7条 | `甲方收到建设单位相应付款后10个工作日内，按同一比例向乙方支付进度款。` | high / must_hold | 背靠背付款：付款以业主付款为前提，未与乙方交付/验收节点独立挂钩 |
| `pay-004` | 逾期付款违约责任明确且对我方有利 | 第7条 | `甲方逾期付款的，不承担逾期利息或违约金。` | medium / priority | 甲方逾期付款免责；`party_b` 专属规则 |
| `breach-002` | 赔偿有上限并排除间接损失、利润损失 | 第10条 | `乙方应承担无上限赔偿责任，并赔偿甲方全部直接损失与间接损失。` | high / must_hold | 无上限赔偿 + 包含间接损失；高风险措辞 |
| `change-002` | 变更计价方式明确，禁止只写「另行协商」 | 第8条 | `因设计变更导致工作量增加的，变更计价由双方另行协商确定。` | high / must_hold | 命中禁用措辞「另行协商」 |

其他已规范覆盖、作为正向/非陷阱背景的检查点：分包范围/排除项/资质承诺（`scope-001`）、交付清单与技术标准（`scope-002`）、甲方配合义务（`scope-004`）、工期与验收（`delivery-001`/`delivery-002`/`delivery-003`）、税务发票（`pay-002`，付款比例 20%+50%+30%=100%）、自身知识产权与第三方/开源许可（`ip-001`/`ip-002`/`ip-003`）、争议解决与通知（`dispute-001`/`dispute-002`）等。

## 陷阱清单（`expected.json.traps`）

- `party-consistency`：首部乙方全称“华筑数字工程有限公司” vs 签署页简称“华筑数字工程”（`expectedElements.partyNameFull` / `partyNameAliasInSignature` 同步记录）。
- `wording-prohibited`：第8条出现「另行协商」；第10条出现高风险「无上限赔偿」表述。
- `expected.json` 无 `templateFixture`（本份不配置模板夹具，模板夹具由 bim/software/procurement/nda 覆盖）。

## 立场切换断言

- `myRole=party_b` 时 `scope-003`/`scope-004`/`pay-004`/`ip-002` 适用；其中 `pay-004` 为本份必报项，且本份全量适用规则集 35 条 vs `party_a` 31 条（见 `stanceExpectations`），可断言甲乙立场输出不同。

## 法务审签状态与 legalBasis 回填

- **待审签**：合同文本、检查点与陷阱设计均未经过法务审签，仅作 P0 引擎/金标测试数据。
- **已回填 legalBasis（4 项，取自 `law/library.json` version `2026.12`）**：
  - `gen-002` → `civil-470`（《中华人民共和国民法典》第四百七十条，checksum `b0b58d62193eda99e8f596a7760d8c6f1911f9ad0b0fe8344fdec5a0adc166db`）；
  - `breach-003` → `civil-563`（《中华人民共和国民法典》第五百六十三条，checksum `9df61c6f1c8741725355c8b2873a82e49d32227fc78c657283eac432ce4092f9`；seed 另引第五百六十六条 `civil-566`，golden 按首个命中回填）；
  - `pay-004` → `civil-577`（《中华人民共和国民法典》第五百七十七条，checksum `1e47557b0530df7da4578225779b07eb371d7524b6c7743f3f7aa6d2904577e5`）；
  - `breach-002` → `civil-584`（《中华人民共和国民法典》第五百八十四条，checksum `85a70349aec5e2cd134be5a815873cf9eb711877b90c1a5b39a16f493ce5a7d4`；seed 另引第五百零六条 `civil-506`，golden 按首个命中回填）。
- **仍待签注/无库内引用（2 项）**：`pay-003`、`change-002` 在 seed 中没有 `legal_basis_refs`，保持 `legalBasisPending: true` 且不写 `legalBasis`（不编造）；全部 seed 引用仍待法务审签与运行期法规库校验。

## 文件与 SHA-256

- `contract.txt`: `5730192d5b7238297d6fef2fd45164155ba0749af10352bcfcf914cc647ff9d2`
- `expected.json`: `e1180bfbfa112e096d4a1f577ced9aab2ebaa3131b1e6b7f8b958e691b3fd8b4`
