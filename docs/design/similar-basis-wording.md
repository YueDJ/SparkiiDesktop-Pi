# 中标同行：`basis.band` 的客户端措辞（客户端契约的一半）

平台接口 `GET /v1/tenders/:id/similar?kind=award` 的 `basis[]` 给出"这一维度为什么算同类"的分档名 `band`。
**语义在服务端，措辞在客户端**——所以这张表是契约的一半：平台新增 band 时必须同步这里。

来源：`SparkiiRAG` 的 `docs/design/desktop-login/contract-v1.md` §13.1（`basis` 的 band 闭集）
+ `docs/design/desktop-login/contract-v1-detail-delivery.md` §6（`items[].basis` 为**纯新增**字段，老客户端忽略）。

## 闭集 → 措辞（查表，不做阈值、不读 `fit`）

| key | band | 措辞 |
|---|---|---|
| category | `same_family` | 同品类 |
| category | `overlap` | 品类相近 |
| region | `same_city` | 同城 |
| region | `same_province` | 同省 |
| amount | `close` | 金额接近 |
| amount | `near` | 金额档接近 |
| amount | `far` | 金额差距较大 |
| 已知 key + **未约定的 band** | — | **该维度相近**（中性词） |
| **未知 key** | — | **不显示该维度**（不发明维度名） |

`fit` 只在类型里保留为可选（诊断用）：客户端**不读**、不做阈值、不做浮点比较，界面永不显示。

## 三条约定

1. **只做 band → 措辞查表**：不从 `fit` 反推档位。`fit` 与 band 的对应关系在服务端，
   客户端推一次就多一个会说错的来源。
2. **不显示 `fit` 数字、不显示百分比、不给"相关度"评分**：依据行说的是"哪几维像"，
   不是"整体有多像"——后者是服务端的排序，不是给用户读的结论。
3. **未知 key 不发明维度名；已知 key + 未知 band 走中性词**：新 band 上线时宁可不精确，也不能说错。

## 已知代价

- **未知 band → 中性词**（「该维度相近」）：说得少，但不说错。将来用户在一条记录上只看到
  中性词，可能是"客户端还没跟上平台新增的 band"，而不是"这条不匹配"。
- **新增 band 是契约变更**：平台加 band 时必须同时更新本表与 `describeBasis` 的映射，
  否则那条维度会静默降级成中性词——不报错、只是信息变少。

---

"契约在仓库里"的价值，是让变更成本停在**类型 + 一张表**这种可接受的范围，而不是流程好看。
2026-12-13 这一天里 `/similar` 的 `basis` 变了三次形状（`string[]` → `{key,fit}[]` → `{key,band,fit}[]`），
三次都还停在"类型 + 一张表"——这就是收据。
