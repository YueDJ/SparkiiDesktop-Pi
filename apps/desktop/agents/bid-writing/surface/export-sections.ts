/**
 * 导出前的「一章 = 一个正文文件」归并（P0：同一份正文被导出 N 次）。
 *
 * 病灶在**读什么、读几次**这一层，不在排版：
 * `project.json` 的 `chapters[]` 是**大纲条目**，不是章。一节一个条目，
 * 多个条目常常指向同一个 `output/manuscript/*.md`（8.3/8.4 同住
 * `09-建设方案-架构与孪生基座.md`，8.13~8.16 同住 `12-…md`）。导出原来按条目
 * 遍历、每条目 `readChapter(条目的 file)` 读整个文件，于是同一个文件被整篇塞进
 * 文档好几次（真机验收：29 页里约 20 页是重复正文）。
 *
 * 所以这里先按 `file` 归并，**一个文件只读一次**，一个文件只产出一个章节：
 *  - 章节标题：多条条目共用文件时优先「父条目」（id 是纯章号，如 `8`）的标题，
 *    其次用文件自己开头的 `#`/`##` 标题（作者写在正文里的章标题——8.14 的正文
 *    躺在 8.13 的文件里，只有它说得准），最后才回落到第一个非空条目标题；
 *    空标题不产出（空串标题渲染出来就是一行黑体空行）。
 *  - 章号：取大纲里的**一级章号**（`8.3` → 8），不再用导出列表下标——图号因此是
 *    `图 8-1` 而不是 `图 11-1`。id 不带编号（或不是 `8.3` 这种形状）时回落到该
 *    文件在导出序列里的位置。
 *  - 正文为空（只有空行/块锚点）的文件跳过并进 warnings：不要导出一张只印着标题
 *    的空章。
 *  - 正文体检（`manuscript-health.ts`）：9 条规则（对话口气/裸路径/自我指涉/数字无
 *    出处/图表重复/数字冲突/空章/占位残留/空话）逐章跑一遍，命中进 `findings`
 *    （带 code/severity/章名/行号/片段），**不自动删**——正文是作者的稿子。
 *    `warnings` 是这些命中的一行话版本（旧界面/通知照旧用）。
 *
 * 文件内的 `## 8.3.1 …` 小标题照旧由 docx 编译器按正文标题渲染；不在这里改写正文。
 */
import type { Chapter } from './project-store.js';
import { manuscriptHealthFindings, type ManuscriptFinding } from './manuscript-health.js';

/** 交给 `compileDocx()` 的一章：标题 + 正文（+ 章号，图号用）。 */
export interface ExportChapter {
  title: string;
  markdown: string;
  /**
   * 一级章号（`8.3` → 8）。不给就让编译器按「导出序位 + 1」算（旧行为）。
   */
  number?: number;
}

export interface BuildExportChaptersResult {
  chapters: ExportChapter[];
  /** 正文里引用到的图片（首次出现顺序，已去重）。 */
  imageRefs: string[];
  /** 导出体检行（`findings` 的一行话版本，界面横幅/通知用）。 */
  warnings: string[];
  /** 结构化正文体检命中（含空章提醒），界面按严重度分组展示。 */
  findings: ManuscriptFinding[];
}

/** 同一个 `file` 的条目归成一组（组的顺序 = 该文件第一次出现在大纲里的位置）。 */
export function groupChaptersByFile(chapters: Chapter[]): Array<{ file: string; entries: Chapter[] }> {
  const byFile = new Map<string, Chapter[]>();
  for (const chapter of chapters) {
    const file = String(chapter.file ?? '').trim();
    if (!file) continue;
    const found = byFile.get(file);
    if (found) found.push(chapter);
    else byFile.set(file, [chapter]);
  }
  return [...byFile.entries()].map(([file, entries]) => ({ file, entries }));
}

/**
 * 大纲条目 id → 一级章号：`8.3`/`8` → 8；`8.3.1` → 8；`A`/`blk-8`/空 → null。
 * 章号必须是纯数字（可带 `.x` 分段）才认，否则宁可回落到导出序位，也不瞎猜。
 */
export function topLevelChapterNumber(id: string | undefined | null): number | null {
  const match = /^\s*(\d+)(?:\s*[.．]\s*\d+)*\s*$/.exec(String(id ?? ''));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/** 父条目：id 就是章号本身（`8`，而不是 `8.3`）——它管的是整章。 */
function isParentEntry(id: string | undefined | null): boolean {
  return /^\s*\d+\s*$/.test(String(id ?? ''));
}

/** 文件开头的第一个 `#`/`##` 标题（作者写在正文里的章标题），去掉行内标记。 */
export function firstManuscriptHeading(markdown: string): string {
  for (const raw of String(markdown ?? '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const heading = /^(#{1,2})\s+(.+)$/.exec(line);
    if (heading) return heading[2].replace(/\*\*|`/g, '').trim();
  }
  return '';
}

/** 这份正文里有没有可导出的内容（空行与 `<!-- block:* -->` 锚点不算）。 */
export function hasExportableContent(markdown: string): boolean {
  return String(markdown ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .some((line) => {
      const text = line.trim();
      return text.length > 0 && !/^<!--.*-->$/.test(text);
    });
}

/** 一组共用文件的条目 → 一个章节标题（空串 = 没有可用的标题）。 */
export function pickChapterTitle(entries: Chapter[], markdown: string): string {
  const titled = entries
    .map((entry) => String(entry.title ?? '').trim())
    .filter((title) => title.length > 0);
  // ① 只有一个条目：大纲标题就是它，老行为一字不动。
  if (entries.length === 1) return titled[0] ?? '';
  // ② 多条条目共用同一个文件：父条目（`8`）管整章，它是最有层级意义的那个名字。
  const parent = entries.find((entry) => isParentEntry(entry.id) && String(entry.title ?? '').trim());
  if (parent) return String(parent.title).trim();
  // ③ 没有父条目：用文件自己开头的标题（它才是这份正文的真名）。
  const heading = firstManuscriptHeading(markdown);
  if (heading) return heading;
  // ④ 都没有：第一个非空条目标题。
  return titled[0] ?? '';
}

/**
 * 导出章节构造：`chapters[]`（大纲条目）+ 读正文的函数 → docx 编译需要的章节。
 *
 * 关键约束：**每个文件只读一次**。`read` 由调用方给（工作台/列表页各自按自己的
 * 会话读 `output/manuscript/<file>`），这里只负责分组与去重，不碰 IPC。
 */
export async function buildExportChapters(
  chapters: Chapter[],
  read: (file: string) => Promise<string>,
): Promise<BuildExportChaptersResult> {
  const groups = groupChaptersByFile(chapters);
  const texts = await Promise.all(groups.map((group) => read(group.file)));
  const out: ExportChapter[] = [];
  const imageRefs = new Set<string>();
  /** 被跳过的空章（`EMPTY_CHAPTER` 体检要它们的名字与文件）。 */
  const emptyChapters: Array<{ title: string; markdown: string }> = [];
  for (const [index, group] of groups.entries()) {
    const markdown = String(texts[index] ?? '');
    if (!hasExportableContent(markdown)) {
      // 还没写正文的章：一张只印着标题的空页对客户没有意义，跳过并说清楚。
      const label = String(group.entries[0]?.title ?? '').trim() || group.file;
      emptyChapters.push({ title: label, markdown: '' });
      continue;
    }
    const title = pickChapterTitle(group.entries, markdown);
    const number = group.entries
      .map((entry) => topLevelChapterNumber(entry.id))
      .find((value): value is number => value !== null);
    out.push({
      title,
      markdown,
      // 编号缺失 → 该文件在导出序列里的位置（编译器旧口径）。
      number: number ?? out.length + 1,
    });
    for (const match of markdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) imageRefs.add(match[1]);
  }
  // 正文体检：不阻断导出（稿子照出），但内容毛病必须点名；空章也只报不删。
  const findings = manuscriptHealthFindings([
    ...out.map(({ title, markdown }) => ({ title, markdown })),
    ...emptyChapters,
  ]);
  const warnings = findings.map((item) => `${item.message}。建议：${item.suggestion}`);
  return { chapters: out, imageRefs: [...imageRefs], warnings, findings };
}
