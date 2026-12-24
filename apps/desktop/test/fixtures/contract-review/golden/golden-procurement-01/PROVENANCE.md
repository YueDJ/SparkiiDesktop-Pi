# PROVENANCE — golden-procurement-01

- **Case ID**：`golden-procurement-01`
- **合同类型**：`procurement`（设备采购合同）
- **我方立场（myRole）**：`party_a`（采购方）
- **合同文件**：`contract.docx`（合成中文合同，约 1757 个汉字，含第1条–第14条、5×6 采购清单表格及签署页）
- **依据**：P0 spec §6.1/§6.2/§4.3/§4.11；seed `general-rules.json`（2026.12.0）；客户核对清单《合同注意事项》第二、四、五、八、十类。

## 合成来源与脱敏声明

- **完全合成**：合同由内容 worker 虚构撰写，未使用任何真实客户资料、真实采购合同、真实供应商报价或真实个人信息。
- **虚构主体与人员**：甲方“深圳市锐达供应链管理有限公司”、乙方“东莞精工电子有限公司”、统一社会信用代码、地址、人名、电话、邮箱（`example` 域名）、设备型号及价格均为虚构，如有雷同纯属巧合。
- **无真实数据**：无真实客户名称、真实订单/报价流水、真实设备序列号；`redacted: true`。
- **非法律意见**：未经法务审签前仅用于引擎确定性逻辑与陷阱回归。

## DOCX 生成说明

- `contract.docx` 由仓库内无第三方依赖的 Node 脚本 `docs/contract-review/scripts/build-golden-procurement-docx.mjs` 生成（Node 内置 `zlib` 写入最小 OOXML + ZIP），**未使用真实客户文档**。
- 含 1 张 `w:tbl` 表格：**5 行 × 6 列**（表头 1 行 + 3 条明细 + 合计 1 行；列为序号/设备名称/规格型号/数量/单价/合价），对应 `expected.json.tables`。
- 已由 `docs/contract-review/scripts/validate-golden.mjs` 解包 `word/document.xml` 校验：表格行列数一致、必报项 quote 均可在 docx 提取文本中逐字命中。

## 覆盖的检查点 / 必报项

| 规则 ID | 规则标题（seed） | 条号 | 期望原文 quote（逐字可查） | 严重度 / 档位 | 说明 |
|---|---|---|---|---|---|
| `delivery-001` | 工期与里程碑明确且日期先后不矛盾 | 第5条 | `本合同自2027年3月1日起生效。` | high / must_hold | 签订日期 2027年3月15日晚于生效日期 2027年3月1日（签署晚于生效） |
| `delivery-001` | 工期与里程碑明确且日期先后不矛盾 | 第4条 | `交货时间为2027年5月20日前，验收时间为2027年5月10日前。` | high / must_hold | 交付日期晚于验收日期（交付晚于验收） |
| `change-002` | 变更计价方式明确，禁止只写「另行协商」 | 第8条 | `合同履行中如需变更采购数量或规格的，价款及交期调整由双方另行协商确定。` | high / must_hold | 命中禁用措辞「另行协商」 |
| `attach-003` | 正文与附件金额、范围、工期一致性核对 | 第2条 | `合同总价为人民币伍拾陆万捌仟元整（¥568,000）。` | high / must_hold | 正文总价 568,000 元与采购清单表合计 580,000 元不一致（差 12,000 元，大写/数字自身一致） |
| `breach-001` | 违约金合理且双方违约责任对等 | 第11条 | `乙方逾期交货的，每逾期一日按合同总价的1%支付违约金；甲方逾期付款的，不承担违约责任。` | high / must_hold | 乙方日违约金 1% 明显偏高且甲方逾期付款免责，责任不对等 |

其他已规范覆盖、作为正向/非陷阱背景的检查点：采购标的/规格型号/数量/质量标准/包装运输（`procure-001`）、交货地点/风险转移/到货检验/质保售后备件（`procure-002`）、含税价/税率/发票（`pay-002`）、付款节点 30%+40%+20%+10%=100%（`pay-003`）、验收流程/整改（`delivery-002`）、知识产权/保密（`ip-001`/`ip-003`）、赔偿上限与间接损失排除（`breach-002`）、解除结算/分包书面同意（`breach-003`）等。
注：本合同 `myRole=party_a`，`seed` 中 `roles=["party_b"]` 的 4 条规则不适用，因此 `pay-004` 等不在本份必报项内。

## 陷阱清单（`expected.json.traps`）

- `date-order`：签订 2027-03-15 晚于生效 2027-03-01；交货 2027-05-20 晚于验收 2027-05-10。
- `wording-prohibited`：第8条出现「另行协商」。
- 另埋正文/附件金额不一致（568,000 vs 表格合计 580,000，由 `attach-003` 覆盖，不标为 spec 陷阱名）。

## 模板夹具（`template-snapshot.json`，否定断言用）

- 形状：受限 ACL 响应 `template_access: "forbidden"`、`comparison_enabled: true`、`version: "2026.12"`，仅含 `{template_id, template_access, version, comparison_enabled, locked_clause_count: 4, fillable_field_count: 3}`。
- **不得包含**：`locked_clauses`/`fillable_fields` 数组、`clauses`、`dataset_id`/`document_id`/`document_name` 及任何 excerpt/title/label。
- 期望：`templateCheck.status = "unavailable"`、`diagnostics.templateChecksSkipped = true`，无任何模板 finding，不出现模板名/版本/「已通过/已用最新模板」类结论；基础审查与导出仍完整完成。本份 `expected.json` 不含 `gen-001` 必报项。

## 法务审签状态与 legalBasis 回填

- **待审签**：合同文本、检查点与陷阱设计均未经过法务审签，仅作 P0 引擎/金标测试数据。
- **已回填 legalBasis（1 项，取自 `law/library.json` version `2026.12`）**：
  - `breach-001` → `civil-585`（《中华人民共和国民法典》第五百八十五条，checksum `fd7b5d2a8384d3725dca66fb8ebdc267e5ec1de5e30a60345e8d408e25a8e302`）。
- **仍待签注/无库内引用（4 项）**：`delivery-001`（两处）、`change-002`、`attach-003` 在 seed 中没有 `legal_basis_refs`，保持 `legalBasisPending: true` 且不写 `legalBasis`（不编造）；全部 seed 引用仍待法务审签与运行期法规库校验。

## 文件与 SHA-256

- `contract.docx`: `9c5ef01ea8440281b4916532359ee8f0d6311e1c3f8ec2b4b5fb3e610c8fa74b`
- `expected.json`: `c6bfc060b7406d5c80ce77ec5f93ba1b30dea326a5e70b1eadd96a0116c8dd96`
- `template-snapshot.json`: `2fdf05b240fd7403d8011e91e400ddcccf23238dcf35f1ef10126db9962629ac`
