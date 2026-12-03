/**
 * 导出体检里的**正文健康检查**（P0 的标：聊天话进了交件）。
 *
 * 真机第二轮：`12-建设方案-实施运维保障.md` 里被合并进一段对话总结
 * （「正文约 1150 字…」「要不要我把没有正文的章节批量退回 todo？」）
 * 加一串交付说明清单（`output/figures/fig-energy-devices.json — chart-bar…`），
 * 整段印进 PDF 第 18 页。归属校验（`block-ownership.ts`）挡住的是**以后**再写进去；
 * 已经躺在盘上的脏字得让人看见才能删——所以这里只报不改：
 * **绝不自动删正文**（删错一句比留一句更糟，正文是作者的稿子）。
 *
 * 判据（三类，任一命中即一条）：
 *  1. 对话/操作口气：`要不要我`、`如需我…`、`已为你`、`我已…`、`本轮`、`TODO`、`已生成`、`以下是`…
 *  2. 裸文件路径：散文里的 `output/figures/x.json`、`*.drawio`、`figures/x.png`——
 *     图片块 `![…](…)` 与图/表引用 `{{fig:…}}` 里的路径是正当写法，先剔掉再查；
 *  3. 交付说明清单：`- output/figures/… — chart-bar，11 个类目…` 这类「清单体」。
 * 告警要带**章名 + 行号 + 片段（≤40 字）**，够人直接跳过去删。
 *
 * 纯函数、无 I/O；不读盘、不改正文。
 */

export interface HealthChapter {
  /** 章节标题（导出体检里报给人的名字）。 */
  title: string;
  markdown: string;
}

/** 命中类别：报错文案里要区分「聊天口气」和「工作区路径」。 */
export type HealthReason = 'dialog' | 'path' | 'delivery-list';

export interface HealthHit {
  chapter: string;
  /** 1-based 行号（人在编辑器里能直接跳）。 */
  line: number;
  /** 段落片段，≤40 字。 */
  snippet: string;
  reason: HealthReason;
}

/**
 * 对话/操作口气。故意只收**只有聊天里才会出现**的说法：
 * `如需` 单独出现是正经标书话（「如需现场勘察，应提前报备」），所以要求它带
 * 第一/第二人称或「请告知」——不然导出体检会被误报灌满，用户就不看了。
 */
const DIALOGUE_PATTERNS: RegExp[] = [
  /要不要我/,
  /(?:需要|让)我(?:帮|来|把|再|直接)/,
  /我可以(?:帮|为|直接|再|先)/,
  /已为你/,
  /我已(?:经)?(?:按|把|改|写|生成|补|核对|更新)/,
  /本轮(?:已|的|共|对话|改动)/,
  /** 模型的自我汇报（「正文约 1150 字」「共写了 3 个块」）也是聊天话，不属于标书。 */
  /正文约\s*\d+\s*字/,
  /(?:共|已)(?:写|补|改|生成)(?:了)?\s*\d+\s*(?:字|块|个块|小节)/,
  /\bTODO\b/,
  /待办/,
  /已生成/,
  /以下是/,
  /如需(?:我|你|进一步|更多|调整|补充)/,
  /如需.{0,16}(?:请告知|告诉我|随时)/,
  /(?:请|麻烦)你?(?:确认|告诉我)(?:后|一下)/,
];

/** 图片块 / 图引用：正文里唯一允许出现文件路径的位置。 */
const ALLOWED_PATH_REF = /!\[[^\]]*\]\([^)]*\)|\{\{(?:fig|tab):[^}]*\}\}/g;

/** 工作区路径：`output/...`、`figures/...`、任意 `*.json|drawio|png|jpe?g|svg` 文件名。 */
const PATH_PATTERNS: RegExp[] = [
  /(?:^|[\s（(【「、，,:：])output[\\/][^\s）)】」]*/,
  /(?:^|[\s（(【「、，,:：])figures[\\/][^\s）)】」]*/,
  /[A-Za-z0-9_.\-\\/]*\.(?:json|drawio|png|jpe?g|svg|bmp)\b/,
];

/** 清单体：`- **图表约定**`、`- output/figures/x.json — chart-bar，11 个类目`。 */
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;

const SNIPPET_MAX = 40;

function snippetOf(text: string): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length <= SNIPPET_MAX ? flat : `${chars.slice(0, SNIPPET_MAX - 1).join('')}…`;
}

function pathHitIn(line: string): boolean {
  const prose = line.replace(ALLOWED_PATH_REF, ' ').replace(/\|/g, ' ');
  return PATH_PATTERNS.some((pattern) => pattern.test(prose));
}

/** 单行判据（导出体检与测试共用同一份口径）。 */
export function healthReasonOf(line: string): HealthReason | null {
  const text = String(line ?? '').replace(/\r/g, '');
  const trimmed = text.trim();
  if (!trimmed) return null;
  // 块锚点注释、空注释行不是正文。
  if (/^<!--.*-->$/.test(trimmed)) return null;
  if (DIALOGUE_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'dialog';
  // 清单体先判：它同时带路径，但病因是「交付说明清单」。
  if (BULLET.test(trimmed) && pathHitIn(trimmed)) return 'delivery-list';
  if (pathHitIn(trimmed)) return 'path';
  return null;
}

/** 逐行体检一份正文，返回命中（行号 + 片段 + 类别）。 */
export function manuscriptHealthHits(chapter: HealthChapter): HealthHit[] {
  const title = String(chapter.title ?? '').trim();
  const hits: HealthHit[] = [];
  const lines = String(chapter.markdown ?? '').replace(/\r/g, '').split('\n');
  for (const [index, line] of lines.entries()) {
    const reason = healthReasonOf(line);
    if (reason) hits.push({ chapter: title, line: index + 1, snippet: snippetOf(line), reason });
  }
  return hits;
}

const REASON_LABEL: Record<HealthReason, string> = {
  dialog: '对话/操作口气',
  path: '工作区文件路径',
  'delivery-list': '交付说明清单',
};

/**
 * 导出体检行：一章一条，带章名、行号、片段。没命中就一条都不给。
 * 每类病各取**首条**做样例（最多 3 条）：同一章里十条清单体不该把「对话口气」
 * 那条样本挤掉——三类病因都要让人一眼看到。
 * 例：`正文体检：《实施计划与项目管理》疑似非标书语言 4 处（对话/操作口气、交付说明清单），
 * 请人工核对后删除：第 7 行「，正文约 1150 字，五个小节…」；第 8 行「- `output/figures/…」…`
 */
export function manuscriptHealthWarnings(chapters: HealthChapter[]): string[] {
  const warnings: string[] = [];
  for (const chapter of chapters) {
    const hits = manuscriptHealthHits(chapter);
    if (!hits.length) continue;
    const label = hits[0].chapter || '（无题章节）';
    const reasons = [...new Set(hits.map((hit) => REASON_LABEL[hit.reason]))].join('、');
    const seen = new Set<HealthReason>();
    const samples: HealthHit[] = [];
    for (const hit of hits) {
      if (seen.has(hit.reason)) continue;
      seen.add(hit.reason);
      samples.push(hit);
      if (samples.length === 3) break;
    }
    const shown = samples.map((hit) => `第 ${hit.line} 行「${hit.snippet}」`).join('；');
    const more = hits.length > samples.length ? ` 等 ${hits.length} 处` : '';
    warnings.push(`正文体检：《${label}》疑似非标书语言 ${hits.length} 处（${reasons}），请人工核对后删除：${shown}${more}`);
  }
  return warnings;
}
