# PROVENANCE — golden-bim-01

- **Case ID**：`golden-bim-01`
- **合同类型**：`bim`（BIM 咨询服务合同；内部 `ContractType` 闭集值，seed 旧标签 `bim_consulting` 按 W0 冻结映射）
- **我方立场（myRole）**：`party_b`（受托方）
- **合同文件**：`contract.txt`（合成中文合同，约 2067 个汉字，含第1条–第15条及签署页）
- **依据**：P0 spec §6.1/§6.2/§4.3/§4.11；seed `general-rules.json`（2026.12.0）；客户核对清单《合同注意事项》第三、四、五、六、七、八、十一类。

## 合成来源与脱敏声明

- **完全合成**：合同由内容 worker 虚构撰写，未使用任何真实客户资料、真实合同、真实项目文件或真实个人信息。
- **虚构主体与人员**：甲方“深圳市前海云湾置业有限公司”、乙方“华筑数字工程有限公司”、统一社会信用代码、地址、法定代表人、联系人、电话、邮箱（`example` 域名）均为虚构，如有雷同纯属巧合。
- **无真实数据**：无真实客户名称、真实项目、真实金额流水、真实邮箱/电话；`redacted: true`。
- **非法律意见**：未经法务审签前仅用于引擎确定性逻辑与陷阱回归，不得对外宣称真实审查召回率。

## 覆盖的检查点 / 必报项

| 规则 ID | 规则标题（seed） | 条号 | 期望原文 quote（逐字可查） | 严重度 / 档位 | 说明 |
|---|---|---|---|---|---|
| `bim-001` | BIM 模型精度等级、建模深度与审查要求明确 | 第3条 | `模型深度标准以甲方项目负责人书面通知为准，乙方应按通知执行。` | high / must_hold | 未约定 LOD/LOI/精度等级/建模深度，仅指向甲方通知 |
| `bim-004` | BIM 驻场/配合方式、人员与费用承担明确 | 第6条 | `本项目不安排现场驻场，乙方以远程方式配合甲方工作。` | medium / priority | 未约定驻场人员、差旅/驻场费用承担与超出配合计价 |
| `pay-003` | 付款节点比例合计、触发条件与验收挂钩 | 第8条 | `合同签订生效后支付预付款30%，模型初稿提交并经甲方确认后支付进度款40%，全部成果验收合格后支付尾款40%。` | high / must_hold | 付款比例 30%+40%+40%=110%，合计≠100% |
| `pay-004` | 逾期付款违约责任明确且对我方有利 | 第8条 | `甲方逾期付款的，不承担逾期利息或违约金。` | medium / priority | 甲方逾期付款免责；`party_b` 专属规则 |
| `change-002` | 变更计价方式明确，禁止只写「另行协商」 | 第11条 | `因甲方原因或设计变更导致工作量增加的，变更价款及工期调整由双方另行协商确定。` | high / must_hold | 命中禁用措辞「另行协商」 |
| `gen-001` | 使用公司最新模板且锁定条款不得擅改、可填字段填完整 | 第2条 | `乙方对提交的BIM模型成果承担质量保证责任，质保期为验收合格之日起6个月。` | medium / legal_confirm | 模板锁定条款由 12 个月改为 6 个月并删除分包限制句（`template.lock-changed`，kind=changed） |

其他已规范覆盖、作为正向/非陷阱背景的检查点：BIM 交付格式（IFC/RVT）、提交平台、文件命名与版本归档（`bim-002`）；交付清单与提交节点（`bim-003`）；验收标准与整改（`delivery-002`）；知识产权/原有技术/开源许可（`ip-001`/`ip-002`）；保密与数据（`ip-003`）；争议解决与通知（`dispute-001`/`dispute-002`）等。

## 陷阱清单（`expected.json.traps`）

- `payment-percent-sum`：第8条付款节点 30%+40%+40%=110%（`expectedElements.paymentNodes` 同步记录 30/40/40）。
- `wording-prohibited`：第11条出现「另行协商」。
- `template-lock-changed`：模板夹具锁定条款第2条被改（12个月→6个月、删句）。

## 模板夹具（`template-snapshot.json`）

- 形状：配置快照 `templates[0]`（`template_access: "ok"`、`comparison_enabled: true`、`version: "2026.12"`、`document_name: "2026 版BIM咨询服务合同模板.docx"`）。
- 条款：`clauses` 3 条（第1、2、4条），`locked_clauses` 3 条，`fillable_fields` 0 条。
- 期望：第2条锁定条款被改 → `template.lock-changed` fail（`kind=changed`），绑定规则 `gen-001`；第1、4条仅正常对齐、不应误报。
- 合同第1条声明模板名称/版本与配置一致，不触发 `template.mismatch`。

## 法务审签状态与 legalBasis 回填

- **待审签**：本合成合同文本、覆盖检查点与陷阱设计均未经过法务审签，仅作 P0 引擎/金标测试数据。
- **已回填 legalBasis（2 项，取自 `law/library.json` version `2026.12`）**：
  - `pay-004` → `civil-577`（《中华人民共和国民法典》第五百七十七条，checksum `1e47557b0530df7da4578225779b07eb371d7524b6c7743f3f7aa6d2904577e5`）；
  - `gen-001` → `civil-496`（《中华人民共和国民法典》第四百九十六条，checksum `ddcd5526aa927bfc82b1fa7ec9a043575ab369f302e756009ff3b16dccba706e`；seed 另引第四百九十七条 `civil-497`，golden 按首个命中回填）。
- **仍待签注/无库内引用（4 项）**：`bim-001`、`bim-004`、`pay-003`、`change-002` 在 seed 中没有 `legal_basis_refs`，保持 `legalBasisPending: true` 且不写 `legalBasis`（不编造）；全部 seed 引用仍待法务审签与运行期法规库校验。

## 文件与 SHA-256

- `contract.txt`: `34b743bece45170e2601ed2fdaa85c0fc0a6b13d5745ffb9fc3e725edd04e607`
- `expected.json`: `8cb10ba267873a41b2ea76e3ab420d339a6267631a2a279d8d70df0a73a84b1b`
- `template-snapshot.json`: `c2e066b12f23e37204eeb373277d9b2544b33774cdcb47ad4129fa402ebc6800`
