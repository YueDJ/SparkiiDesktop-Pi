# 招标原文 `GET /v1/tenders/{id}/document` 契约示例回包

## 来源

取自 **`main`** 的 `docs/design/desktop-login/contract-v1-detail-delivery.md`
（`SparkiiRAG` 仓库）——§1（正文取回）、§1.1（顺序与分组）、§1.2（`displayName` 不是文件名）、
§1.3（`contentGaps` 与标记落位）、§1.4（`status`）；抄录日期 **2026-12-12**。

`contract-sample.body` 就是 §1 那段示例回包，只把示例里的 `…` 占位换成了演示值
（`tenderId` / `contentHash` / `attachmentId`），**字段与形状一字未改**。

> 早先这个仓库里写着「`/document` 没有书面契约、本文件是手写示例」——那是拿一份**没有 fetch 的
> 本地 `SparkiiRAG` 检出**（落后 `origin/main` 46 个提交）当证据得出的错误结论，已作废。
> 契约在 main 上是有的。

## 这份文件**不是生产抓包**

它是契约里的示例响应，不是部署后从真实环境抓的回包。示例覆盖了三种 page
（`announcement` / `attachment` / `attachment_text`）与两条 `contentGaps`（一条带 `paragraph`、
一条不带），足以对照字段形状；但「平台今天真的这么发」只有真实回包能证明。

## 与客户端实现对齐的几条契约规则

- 一条 `pages` = 一个落库 chunk（上一版是「一条 = 一页」，这是本批唯一的破坏性变更）。
- `ord`：**每个来源组各自从 1 开始**，不跨组连续，不能当全局序号用。
- `attachmentId` / `pageCount` 只在 `source=attachment` 时给，且**每一条都带**；示例里
  `attachment_text` 那条**不带** `attachmentId`、**不带** `pageCount`（它没有附件行）。
- `displayName` 是识别出来的词（`招标文件` / `评分办法` / `合同条款` / `工程量清单` / `技术规范`），
  **不是文件名**；现网大概率没有这个字段，缺失是正确结果，客户端不许拿 `fileName` 兜底。
- `contentGaps` **一定存在，可以是 `[]`**；缺口 ≠ 解析失败（整组没抓到走 `status`）。
  标记落位：同一 `(source, attachmentId)` 组内，插在第一个 `ord` 大于 `contentGaps[].ord` 的 chunk 之前，
  `ord` 是被丢块**自己**的序号，**不跨组比较**。
- `status`: `ok`（当前版本有 chunk）/ `missing`（任何版本都没有，`pages: []`）/ `outdated`
  （当前版本没有、旧版本有，`pages: []`，不回旧版本内容）。只返回当前版本。
- 契约**没有** `document.source`（`archived` / `evidence` 溯源）：那是 `types.ts` Wave 3 ① 里的既有形状，
  客户端今天不渲染它，等平台确认真会发再说。

## TODO（部署后必须做的一步）

抓一份真实的 `GET /v1/tenders/{id}/document` 回包（脱敏：`tenderId` 换演示值、采购人与联系方式过
`redactContactData`、`contentHash` 保留形状即可），替换 `contract-sample.body`，并把上面「来源」那段
改成真实回包的时间 + `tenderId` + 平台 commit。

引用它的测试：`packages/connectors/test/tender-radar-document-contract.test.ts`
（该文件里还有一张显式的 `CLIENT_IGNORES` 清单：收到但不打算用的键必须写「该不该用」）。
