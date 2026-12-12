# 招标原文 `GET /v1/tenders/:id/document` 回包 fixture

## 这份文件是**非真实回包**

`contract-sample.body` 是**按契约字段手写的示例**，**不是**平台真实回包，也不是从某份契约文档
逐字复制的示例响应。抄录日期 **2026-12-12**。它的来源是三处：

1. **字段表与语义**：Wave 3 ③ 冻结的 `pages[]` 任务契约，与
   `packages/connectors/src/tender-radar/types.ts` 里 `DocumentPage` / `TenderDocument` /
   `TenderContentGap` 的注释同源（Wave 3 ① 按平台契约写的）。
2. **附件元数据**：`docs/design/radar-detail-decision/NOTES.md` §0 「同批修掉的两处」——
   附件统一渲染成 `附件 N（M 页）`、平台识别到时追加 `displayName`、`attachmentName` 已从契约砍掉。
3. **`ord` 语义**：平台侧 `34da030f` 实测——按来源组从 1 开始、组内跨段落连续
   （公告组 `ord` 1–4，某个 PDF 组 1–37）。所以本 fixture 里公告组是 1,2,**4**,5（第 3 块被丢），
   `contentGaps` 指向 `ord: 3`，附件组各自从 1 开始。

**为什么不是「摘自契约示例」**：`SparkiiRAG` 仓库的 `docs/design/desktop-login/contract-v1.md`
（2026-12-12 核对）只有登录/配置包/版本协商/票据/错误码这些小节，**没有 `/document` 小节，
也没有这段示例响应**。与其把「手写示例」写成「摘自契约」，不如把真实来源写清楚——否则契约一改，
这份 fixture 就会变成「对着过期契约绿」的假证据。

## TODO（部署后必须做的一步）

抓一份真实的 `GET /v1/tenders/:id/document` 回包（脱敏：`tenderId` 换成演示值、
采购人与电话过 `redactContactData`、`contentHash` 保留形状即可），替换 `contract-sample.body`，
并把上面这段来源改成真实回包的**时间 + tenderId + 平台 commit**。在那之前，这份 fixture 只能证明
「客户端认识的键没有漂移」，不能证明「平台真的这么发」。

引用它的测试：`packages/connectors/test/tender-radar-document-contract.test.ts`
（该文件里还有一张显式的 `CLIENT_IGNORES` 清单：收到但不打算用的键必须写「该不该用」）。
