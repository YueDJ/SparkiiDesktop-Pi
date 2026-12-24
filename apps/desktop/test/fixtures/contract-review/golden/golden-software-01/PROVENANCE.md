# PROVENANCE — golden-software-01

- **Case ID**：`golden-software-01`
- **合同类型**：`software`（软件委托开发合同；内部 `ContractType` 闭集值，seed 旧标签 `software_development` 按 W0 冻结映射）
- **我方立场（myRole）**：`party_b`（受托开发方）
- **合同文件**：`contract.txt`（合成中文合同，约 2479 个汉字，含第1条–第15条及签署页）
- **依据**：P0 spec §6.1/§6.2/§4.3/§4.11；seed `general-rules.json`（2026.12.0）；客户核对清单《合同注意事项》第三、四、五、七类。

## 合成来源与脱敏声明

- **完全合成**：合同由内容 worker 虚构撰写，未使用任何真实客户资料、真实合同、真实软件项目或真实个人信息。
- **虚构主体与人员**：甲方“广州润泽医疗科技有限公司”、乙方“启明智造软件有限公司”、统一社会信用代码、地址、人名、电话、邮箱（`example` 域名）均为虚构，如有雷同纯属巧合。
- **无真实数据**：无真实客户名称、真实项目、真实代码/数据；`redacted: true`。
- **非法律意见**：未经法务审签前仅用于引擎确定性逻辑与陷阱回归。

## 覆盖的检查点 / 必报项

| 规则 ID | 规则标题（seed） | 条号 | 期望原文 quote（逐字可查） | 严重度 / 档位 | 说明 |
|---|---|---|---|---|---|
| `pay-001` | 合同金额大小写一致且币种明确 | 第7条 | `合同总价为人民币壹佰贰拾万元整（¥1,000,000）。` | high / must_hold | 中文大写 1,200,000 与阿拉伯数字 1,000,000 相差 20 万元 |
| `software-001` | 软件功能清单、需求规格与功能边界明确 | 第2条 | `乙方应按甲方要求开发全部功能，并按甲方要求调整开发范围。` | high / must_hold | 命中禁用措辞「按甲方要求开发全部」；同条另有「甲方可随时增加功能」 |
| `software-002` | 软件性能要求与上线时间/里程碑明确 | 第4条 | `系统上线后应满足甲方日常业务使用需要。` | medium / priority | 性能指标（并发/响应时间/可用性等）缺失，仅模糊业务描述 |
| `delivery-002` | 验收标准客观明确、整改次数期限受限、禁用「甲方满意」 | 第6条 | `最终验收标准以甲方满意为准。` | high / must_hold | 命中禁用措辞「甲方满意」「以甲方满意为准」 |
| `ip-002` | 我方原有技术与通用组件保留权利、开源及第三方许可合规 | 第10条 | `乙方在本项目中使用的通用组件、工具库及原有技术全部无条件转让给甲方所有。` | high / must_hold | 通用组件/工具库/原有技术被要求无条件转让；`party_b` 专属规则 |
| `gen-001` | 使用公司最新模板且锁定条款不得擅改、可填字段填完整 | 第6条 | `甲方应在收到乙方书面验收申请后____个工作日内组织验收。` | medium / legal_confirm | 模板 fillable 字段 `acceptance_days` 留空占位 `____`（`template.fillable-missing`） |

其他已规范覆盖、作为正向/非陷阱背景的检查点：功能边界与排除项、甲方配合义务（`scope-001`/`scope-004`）、上线时间与里程碑（`software-002` cp1）、培训/运维期限与响应（`software-003`）、验收测试/缺陷整改/试运行/初验终验（`software-004`）、变更书面与计价（`change-001`/`change-003`）、保密与数据（`ip-003`）、违约金与赔偿上限（`breach-001`/`breach-002`）、解除结算与分包（`breach-003`）等。

## 陷阱清单（`expected.json.traps`）

- `amount-case-mismatch`：第7条中文大写壹佰贰拾万元整 vs 阿拉伯数字 ¥1,000,000（差 20 万元）。
- `wording-prohibited`：第2条「按甲方要求开发全部」「甲方可随时增加功能」、第6条「以甲方满意为准」。
- `template-fillable-missing`：模板第6条 `fillable:true` / `fillable_fields:["acceptance_days"]` 在合同中仍为空白占位 `____`。

## 模板夹具（`template-snapshot.json`）

- 形状：配置快照 `templates[0]`（`template_access: "ok"`、`comparison_enabled: true`、`version: "2026.12"`、`document_name: "2026 版软件委托开发合同模板.docx"`）。
- 条款：`clauses` 3 条（第1、6、15条），其中第6条 `locked:true, fillable:true, fillable_fields:["acceptance_days"]`；`locked_clauses` 3 条；`fillable_fields` 1 条（`required:true`）。
- 期望：第6条锁定条款占位符按 `placeholder_mode: segments` 对齐（未改锁条），但 `acceptance_days` 仍为空白占位 → `template.fillable-missing` fail，绑定规则 `gen-001`；第1、15条不误报；声明模板名/版本与配置一致，不触发 `template.mismatch`。

## 法务审签状态与 legalBasis 回填

- **待审签**：合同文本、检查点与陷阱设计均未经过法务审签，仅作 P0 引擎/金标测试数据。
- **已回填 legalBasis（1 项，取自 `law/library.json` version `2026.12`）**：
  - `gen-001` → `civil-496`（《中华人民共和国民法典》第四百九十六条，checksum `ddcd5526aa927bfc82b1fa7ec9a043575ab369f302e756009ff3b16dccba706e`；seed 另引第四百九十七条 `civil-497`，golden 按首个命中回填）。
- **仍待签注/无库内引用（5 项）**：`pay-001`、`software-001`、`software-002`、`delivery-002`、`ip-002` 在 seed 中没有 `legal_basis_refs`，保持 `legalBasisPending: true` 且不写 `legalBasis`（不编造）；全部 seed 引用仍待法务审签与运行期法规库校验。

## 文件与 SHA-256

- `contract.txt`: `8c81536c32d9afd12da2114a706725de29a60ac2d95d823a1d9d31055a9bd5b6`
- `expected.json`: `9da8b275920fcb1b881c8edf54149aca46a9c4215e93de08089dc7ef0a273721`
- `template-snapshot.json`: `ad6e04dfc8252d9013d17e44d4deb591d805ef9f70025aebcd01c5b5093f7e32`
