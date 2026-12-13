# 缺口样本 `0244e58a`：两次 `/document` 的不同结果（同一路径、同一 token）

| 时刻（UTC） | requestId | 回包形状 |
| --- | --- | --- |
| 2026-12-13T10:50:06 | `2e73bbd4e058493db91b5ca58a0e5852` | `status=ok`，5 条 chunk，`contentGaps` 两条（`announcement` ord 3 无 paragraph；`attachment_text` ord 2 带 `paragraph:1`） |
| 2026-12-13T10:59:28 | `cfc29d1a4d7d4ed7add772641625d80e` | `status=missing`，`pages: []`，`contentGaps: []` |

`document-0244e58a-1059-missing.body.json` 是 10:59 那次的原样响应体（已无 chunk）。
10:50 那次只留了转写（下面），没有存原始 body——脚本把整包写到了临时输出又被下一次调用覆盖。

10:50 回包的 `pages` 与 `contentGaps` 转写（逐字，text 完整；这批文本都以「【内部验证·非真实原文】」开头）：

```json
{
  "status": "ok",
  "pages": [
    { "ord": 1, "source": "announcement",    "paragraph": 1, "page": 0, "text": "【内部验证·非真实原文】第 1 块，用于验证 contentGaps 渲染。" },
    { "ord": 2, "source": "announcement",    "paragraph": 1, "page": 0, "text": "【内部验证·非真实原文】第 2 块，用于验证 contentGaps 渲染。" },
    { "ord": 4, "source": "announcement",    "paragraph": 2, "page": 0, "text": "【内部验证·非真实原文】第 4 块，用于验证 contentGaps 渲染。" },
    { "ord": 1, "source": "attachment_text",                 "page": 0, "text": "【内部验证·非真实原文】附件文本第 1 块。" },
    { "ord": 3, "source": "attachment_text",                 "page": 0, "text": "【内部验证·非真实原文】附件文本第 3 块。" }
  ],
  "contentGaps": [
    { "ord": 3, "source": "announcement" },
    { "ord": 2, "paragraph": 1, "source": "attachment_text" }
  ]
}
```

结论：这条样本的验证 chunk 在 10:50 与 10:59 之间被平台侧撤掉/重算了（数据变化，不是客户端缓存，
两次都是 200）。因此就算它进了可见列表，现在也没有可渲染的缺口；缺口渲染要用新样本 `b16cb1ac` 验。
