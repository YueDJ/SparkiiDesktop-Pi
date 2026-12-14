/**
 * 章标题的**唯一**写法（P0-3：章号没有单一真相）。
 *
 * 病灶：导出稿的 H1 只有「响应函及报价表」，正文却写「见第 3 章」、图号写「图 3-1」——
 * 页面上根本没有「第 3 章」这四个字，交叉引用指向不存在的编号；而界面预览的标题前
 * 又确实有一个「第 3 章」徽标（预览与导出不同源）。
 *
 * 口径（本文件即规范 B3 的落地）：**标题带章号**——「第 3 章 供应商资格与资信证明」。
 * 图号/表号本来就按章号编号，正文里的「见第 N 章」因此指向一个页面上真实存在的编号。
 * 预览的章头徽标与导出的 H1 文本都从这里取前缀，两处不可能各说各话。
 *
 * 幂等：作者手写的「第 3 章 …」「第一章 …」不再重复加前缀（重复导出/人工改稿都安全）。
 */

/** 章号前缀：`第 3 章`（阿拉伯数字，与图号/表号/交叉引用同一套数字）。 */
export function chapterHeadingPrefix(chapter: number): string {
  return `第 ${chapter} 章`;
}

/** 已经带章号前缀的标题（阿拉伯或中文数字都算）。 */
const HAS_CHAPTER_PREFIX = /^第\s*[0-9一二三四五六七八九十百千]+\s*[章节条]/;

/**
 * 一级标题的印刷文本：`第 {chapter} 章 {title}`。
 *
 * - `chapter` 不是正整数（没有章号的稿子）→ 原样返回标题；
 * - 标题已经带「第 N 章/节/条」→ 原样返回（不叠一层）；
 * - 标题为空 → 只印章号（空标题也不留一行空白）。
 */
export function chapterHeadingText(chapter: number, title: string): string {
  const clean = String(title ?? '').trim();
  if (!Number.isInteger(chapter) || chapter <= 0) return clean;
  if (!clean) return chapterHeadingPrefix(chapter);
  if (HAS_CHAPTER_PREFIX.test(clean)) return clean;
  return `${chapterHeadingPrefix(chapter)} ${clean}`;
}

/** 标题里的章号（`第 3 章 …` / `第三章 …` → 3）；没有就 null。 */
export function chapterNumberOf(headingText: string): number | null {
  const match = /^\s*第\s*([0-9]+|[一二三四五六七八九十百千]+)\s*[章节条]/.exec(String(headingText ?? ''));
  if (!match) return null;
  const raw = match[1];
  if (/^[0-9]+$/.test(raw)) return Number(raw);
  const digits: Record<string, number> = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  if (raw === '十') return 10;
  // 只覆盖标书里真会出现的「十」「十一」「二十」这类；更长的中文数字不猜。
  const tens = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/.exec(raw);
  if (tens) return (tens[1] ? digits[tens[1]] : 1) * 10 + (tens[2] ? digits[tens[2]] : 0);
  return digits[raw] ?? null;
}
