/**
 * 正文文字层的**导出期排版归一**（2026-12-15 P1/P2）。
 *
 * 为什么放在解析层而不是各渲染器：
 *  - 阅读态、导出、目录、图题/表题都吃 `parseManuscript()` 的块，改这一处四处同源；
 *  - 只改「印刷面的文字」，不动正文源文件（作者的稿子不被静默改写）。
 *
 * 规则（每条都有审计报告里的数值依据，单测钉住）：
 *  1. 半角双引号 `"` → 中文弯引号 `“”`（同段内成对交替；审计 P1-8：70 处半角）；
 *  2. 句末全角标点（。！？；：）到后面中文之间的半角空格删掉（P2-2：75 处「。 」+空格）；
 *     加粗小标题后的空格会隔着 `**`，所以正则把闭合标记一起吃掉；
 *  3. 破折号分级（P2-3）：时间区间 `8:00—18:00` → `8:00 至 18:00`（连接号）；
 *     流程链条 `A—B—C` → `A-B-C`（连接号用 `-`）；表格单元格里单独一个 `—`（无/不适用）
 *     → `无`。解释性破折号保留 `——`（本稿没有）。
 */
const CJK = /[\u4e00-\u9fff]/;

/** 中文排版归一的唯一入口（幂等：跑两遍结果一样）。 */
export function normalizeTypography(input: string): string {
  let text = String(input ?? '');
  if (!text) return text;

  // 1) 成对半角双引号 → 中文弯引号。按每个字符串段独立配对（同一段里出现奇数个时，
  //    最后一个保持开引号，不凭空造闭引号——宁可少改一处也不破坏语义）。
  let open = true;
  text = text.replace(/"/g, () => {
    const mark = open ? '“' : '”';
    open = !open;
    return mark;
  });

  // 2) 句末全角标点 + 可选粗体闭合符号 + 空白 + 中文：去掉空白。
  text = text.replace(
    /([。！？；：])(\*\*|\*)?[ \t\u3000]+(?=[\u4e00-\u9fff“”])/g,
    '$1$2',
  );

  // 3) 破折号/连接号分级。
  // 3a) 时间区间：8:00—18:00 → 8:00 至 18:00。
  text = text.replace(/(\d{1,2}:\d{2})\s*—\s*(\d{1,2}:\d{2})/g, '$1 至 $2');
  // 3b) 单元格里单独一个「—」（表示无/不适用）→ 「无」。
  if (text.trim() === '—') return '无';
  // 3c) 其余单破折号（链条连接号）→ `-`；真破折号 `——` 原样保留。
  text = text.replace(/——|—/g, (mark) => (mark === '——' ? '——' : '-'));

  return text;
}

/** 给测试/断言用：数一个字符串里还剩多少处类别的字符。 */
export function typographyCounts(text: string): {
  asciiQuotes: number;
  spaceAfterCjkStop: number;
  singleEmDash: number;
  doubleEmDash: number;
} {
  const source = String(text ?? '');
  return {
    asciiQuotes: (source.match(/"/g) ?? []).length,
    spaceAfterCjkStop: (source.match(/[。！？；：][ \t\u3000]+[\u4e00-\u9fff]/g) ?? []).length,
    singleEmDash: (source.replace(/——/g, '').match(/—/g) ?? []).length,
    doubleEmDash: (source.match(/——/g) ?? []).length,
  };
}

export { CJK as CJK_CHAR_CLASS };
