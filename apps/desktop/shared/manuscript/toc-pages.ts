/**
 * 目录页码的**定位器**（P0-1：123 条 PAGEREF 全空的修法的纯函数部分）。
 *
 * 背景：WPS 12 不刷新 `PAGEREF` 域（本项目已踩过两次），所以目录页码不能是域，
 * 只能是**算出来的数字**。数字从哪来：导出期把这一份 docx 用 WPS 转成 PDF，按
 * 「标题/图题/表题各自落在第几页」量出来，再回填成静态数字。测量这一步在
 * `electron/main/security/docx-page-measure.ts`；判定哪一页才是这条目录项的那一页，
 * 是这里——纯函数，不读文件，单测直接喂「每页的行」。
 *
 * 三条判据（都是真机踩出来的）：
 *  1. **跳过目录页**：目录里也有同样的文字。目录页的特征是点线（`……` / `....`），
 *     正文页没有；最后一个含点线的页之后才是正文第一页。
 *  2. **按文档顺序向后找**：条目按正文出现顺序给（标题/图题/表题混排），每条只从
 *     上一条所在页往后找——同一条文字在一页里出现两次也不会把后面的条目拉回去。
 *  3. **整行匹配**：行首是条目文字（或整行相等）。正文里「见图 6-2」这种行内引用
 *     因此不会抢走图题的页码（那行不以「图 6-2」开头）；图题折行时首行是条目文字的
 *     前缀，也认（`LINE_PREFIX_MIN`）。
 */

/** 一条待定位的目录项：`key` 是 bookmark（回填时的键），`text` 是印在纸上那行字。 */
export interface TocPageTarget {
  key: string;
  text: string;
}

export interface TocPageMatch {
  /** key → 1-based 页码。 */
  pages: Map<string, number>;
  /** 一页里都没找到的条目（导出闸门要它们列清单）。 */
  missing: TocPageTarget[];
  /** 正文第一页（1-based）；没找到目录页时是 1。 */
  bodyStartPage: number;
}

/** 章节/图题/表题的文字归一：去掉所有空白与行内标记，统一连字符。 */
export function normalizeMatchText(text: string): string {
  return String(text ?? '')
    .replace(/[\s\u3000\u00a0]+/g, '')
    .replace(/[＊*`]/g, '')
    .replace(/[‐‑‒–—―─]/g, '-')
    .toLowerCase();
}

/**
 * 物理页（PDF 1-based，含封面/目录）→ 正文节里印出来的页码（P1-11：正文另起节从 1）。
 * 封面 + 目录共占 `bodyStartPage - 1` 页，所以正文第 1 页 = `physical = bodyStartPage`。
 */
export function bodyDisplayPage(physicalPage: number, bodyStartPage: number): number {
  return Math.max(1, physicalPage - Math.max(1, bodyStartPage) + 1);
}

/** 点线一行：4 个以上的「.」/「·」或 2 个以上的「…」（目录页的特征）。 */
const DOT_LEADER = /(?:\.{4,}|·{3,}|…{2,})/;

/** 折行的图题首行至少要这么长才认（太短会撞上正文里的「图 6-2 所示」）。 */
const LINE_PREFIX_MIN = 10;

function pageHasDotLeader(lines: string[]): boolean {
  return lines.some((line) => DOT_LEADER.test(line));
}

function pageMatches(lines: string[], normTarget: string): boolean {
  if (!normTarget) return false;
  for (const line of lines) {
    const norm = normalizeMatchText(line);
    if (!norm) continue;
    if (norm === normTarget) return true;
    if (norm.startsWith(normTarget)) return true;
    // 图题/表题折行：首行是条目文字的前缀。
    if (norm.length >= LINE_PREFIX_MIN && normTarget.startsWith(norm) && norm.length >= Math.min(LINE_PREFIX_MIN, normTarget.length)) {
      return true;
    }
  }
  return false;
}

/**
 * 逐页文字行 → 目录项的页码。
 *
 * `pages` 是 0-based 的页数组，每页是「这一页的若干行文字」（顺序不限）。
 * 返回值里的页码是 1-based（与页脚「第 X 页」一致）。
 */
export function findTocPages(targets: TocPageTarget[], pages: string[][]): TocPageMatch {
  const tocPages: number[] = [];
  for (const [index, lines] of pages.entries()) {
    if (pageHasDotLeader(lines)) tocPages.push(index);
  }
  const bodyStart = tocPages.length ? Math.max(...tocPages) + 1 : 0;
  const bodyStartPage = Math.min(pages.length, bodyStart) + 1;
  const match: TocPageMatch = { pages: new Map(), missing: [], bodyStartPage };
  let cursor = bodyStart;
  for (const target of targets) {
    const norm = normalizeMatchText(target.text);
    let found = -1;
    for (let page = cursor; page < pages.length; page += 1) {
      if (pageMatches(pages[page] ?? [], norm)) {
        found = page;
        break;
      }
    }
    if (found < 0) {
      match.missing.push(target);
      continue;
    }
    match.pages.set(target.key, found + 1);
    // 同一页可能有多条（图题 + 下一节标题），下一次从这一页继续找。
    cursor = found;
  }
  return match;
}
