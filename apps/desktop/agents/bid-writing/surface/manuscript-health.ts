/**
 * 导出前的**正文体检**（只报不删）——把「这段该不该写进标书」变成可检查的规则。
 *
 * 病灶来自真机，两轮端到端各撞了一次：
 *  - `12-建设方案-实施运维保障.md` 里躺着「正文约 1150 字…」+ 交付清单
 *    （`output/figures/fig-energy-devices.json — chart-bar…`）+「要不要我把没有
 *    正文的章节批量退回 todo？」，整段印进了 PDF；
 *  - `09-…md` 里「具体清单见表：主要设备清单」这种病句。
 * 排版管得住版面，管不住内容：所以这里把内容毛病拆成**一条规则一个纯函数**，
 * 每条命中都带 `code / severity / chapter / line / excerpt(≤40 字)`，界面按严重度
 * 分组展示，横幅只报高严重度的条数。
 *
 * 硬约束：
 *  1. **只报不改**。正文是作者的稿子，删错一句比留一句更糟；块归属校验
 *     （`block-ownership.ts`）管的是「以后别再写进去」，这里管的是「已经进去的」。
 *  2. **不为难用户**。可疑但可能正经的说法（「如需要，我方可在 7 日内到场」）
 *     一律不报——误报灌满界面，人就再也不看体检了。
 *  3. 纯函数、无 I/O：导出链路与单测用同一份口径。
 *
 * 严重度：`high` = 交出去会丢脸/被质疑（对话口气、裸路径、自我指涉、数字冲突）；
 * `medium` = 需要人工确认（数字无出处、空章、残留占位）；`low` = 只提示
 * （与图表重复的叙述、空话密度）。导出**不阻断**，四类例外（都是「交出去就是错的」）：
 *  - `PLACEHOLDER_LEAK`（`pending:` / 空 `{{fig:}}` 漏在散文里，语法泄漏）；
 *  - `EMPTY_CHAPTER`（有章标题、正文为空：交出去就是漏了一章）；
 *  - `FIGURE_UNRESOLVED`（图块没有可交付字节）——导出闸门用**同一个判据**
 *    （`unresolvedFigureBlocks`）拦并列清单，体检只是提前在界面上点名。
 * 目录页码（三类里的②）在主进程测量时判，不在正文体检里。
 */
import {
  unresolvedFigureBlocks,
  type ManuscriptStructure,
} from '../../../shared/manuscript/resolve.js';
import { isStructuralLine, matchHeadingLine } from '../../../shared/manuscript/parse.js';
import { scanMarkdownTables } from '../../../shared/manuscript/table.js';

export interface HealthChapter {
  /** 章节标题（导出体检里报给人的名字）。 */
  title: string;
  markdown: string;
}

export type HealthSeverity = 'high' | 'medium' | 'low';

/** 检查项代码（界面分组、报告统计、单测都用它）。 */
export type HealthCode =
  | 'DIALOGUE'
  | 'PATHS'
  | 'SELFREF'
  | 'NO_SOURCE'
  | 'FIG_DUP'
  | 'NUM_CONFLICT'
  | 'EMPTY_CHAPTER'
  | 'PLACEHOLDER_LEAK'
  | 'FIGURE_UNRESOLVED'
  | 'BOILERPLATE'
  | 'TABLE_CAPTION_MISSING'
  | 'TABLE_MALFORMED'
  | 'TABLE_RAW_PIPE'
  | 'TABLE_DEGRADED'
  | 'TERM_INCONSISTENT'
  | 'TYPOGRAPHY';

/** 一条命中。定位必须够人直接跳过去：章名 + 行号 + ≤40 字片段。 */
export interface ManuscriptFinding {
  code: HealthCode;
  severity: HealthSeverity;
  chapter: string;
  /** 1-based 行号；`EMPTY_CHAPTER` 没有可指的行，用 0。 */
  line: number;
  /** 命中处的正文片段（≤40 字）。 */
  excerpt: string;
  /** 一行话（横幅/明细里显示）：`【高】对话口气 ·《章》第 7 行「…」`。 */
  message: string;
  /** 建议怎么改（一句话）。 */
  suggestion: string;
  /** 阻断导出（`PLACEHOLDER_LEAK` / `EMPTY_CHAPTER` / `FIGURE_UNRESOLVED` 会置位）。 */
  blocking?: boolean;
}

export const CODE_LABEL: Record<HealthCode, string> = {
  DIALOGUE: '对话/元叙述口气',
  PATHS: '裸文件路径',
  SELFREF: '自我指涉/交付说明',
  NO_SOURCE: '数字无出处',
  FIG_DUP: '与图表重复的叙述',
  NUM_CONFLICT: '前后数字不一致',
  EMPTY_CHAPTER: '章还没有正文（只有标题）',
  PLACEHOLDER_LEAK: '残留占位语法',
  FIGURE_UNRESOLVED: '图表未出图',
  BOILERPLATE: '空话密度',
  TABLE_CAPTION_MISSING: '表题缺标题',
  TABLE_MALFORMED: '表格结构错误（已自动修复/降级）',
  TABLE_RAW_PIPE: '表格管道语法泄漏',
  TABLE_DEGRADED: '表格已降级为文字',
  TERM_INCONSISTENT: '术语不一致',
  TYPOGRAPHY: '文字层排版',
};

const CODE_SEVERITY: Record<HealthCode, HealthSeverity> = {
  DIALOGUE: 'high',
  PATHS: 'high',
  SELFREF: 'high',
  NO_SOURCE: 'medium',
  FIG_DUP: 'low',
  NUM_CONFLICT: 'high',
  EMPTY_CHAPTER: 'medium',
  PLACEHOLDER_LEAK: 'medium',
  FIGURE_UNRESOLVED: 'high',
  BOILERPLATE: 'low',
  TABLE_CAPTION_MISSING: 'medium',
  TABLE_MALFORMED: 'high',
  TABLE_RAW_PIPE: 'high',
  TABLE_DEGRADED: 'medium',
  TERM_INCONSISTENT: 'medium',
  TYPOGRAPHY: 'low',
};

const CODE_SUGGESTION: Record<HealthCode, string> = {
  DIALOGUE: '删掉这句聊天话，正文只留标书语言',
  PATHS: '换成「依据：招标文件第 X 章」这类可对外引述的说法，路径只留在工作区里',
  SELFREF: '删掉字数/小节数/改动说明，它是给人的汇报，不是标书内容',
  NO_SOURCE: '补「依据：…」或改引图/表，让每个数字都有出处',
  FIG_DUP: '改成「如图 X-Y 所示」/「见上表」，不要逐条复述已有数据',
  NUM_CONFLICT: '人工核定同一个指标的准数，全篇统一（本规则只报候选）',
  EMPTY_CHAPTER: '先写正文，或把该章退回 todo，免得导出留一张空页',
  PLACEHOLDER_LEAK: '把 pending:/空引用换成真实图块或删掉整句占位',
  FIGURE_UNRESOLVED: '补回图源让管线重编，或删掉这条图引用后再导出',
  BOILERPLATE: '把空话换成本项目的具体做法、指标和责任人',
  TABLE_CAPTION_MISSING: '在表格上方补一行「表：标题」，导出时表题不能只有编号',
  TABLE_MALFORMED: '按表头补齐/修正这张表的列数与分隔行（导出时也会自动修复并告警）',
  TABLE_RAW_PIPE: '这张管道表缺分隔行/表头，预览与导出会降级成文字——按标准 GFM 表格重写',
  TABLE_DEGRADED: '表格语法不完整，已降级为可读文本——检查并用标准表格重写',
  TERM_INCONSISTENT: '同一份文件统一称呼（封面/正文/公告用同一个：如「采购编号」）',
  TYPOGRAPHY: '中文用全角弯引号、句末标点后不加空格、连接号用 - 或「至」、破折号用 ——',
};

const SEVERITY_RANK: Record<HealthSeverity, number> = { high: 0, medium: 1, low: 2 };

const SNIPPET_MAX = 40;

/** 数字+单位：只收这些单位（`周/天/米` 太常见于正经行文，收了就是误报灌水）。 */
const UNIT = '(?:台|套|个|只|路|对|万元|%)';
const UNIT_VALUE = new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s*${UNIT}`, 'g');
/** 「名称 + 数字 + 单位」——图/表重复与跨章数字冲突都靠它抽候选。 */
const NAMED_VALUE = new RegExp(
  `([\\u4e00-\\u9fa5A-Za-z][\\u4e00-\\u9fa5A-Za-z0-9\\-]{0,11})[\\s　]*[（(]?\\s*(\\d[\\d,]*(?:\\.\\d+)?)\\s*${UNIT}`,
  'g',
);

// ── 行/块切分 ───────────────────────────────────────────────────────────────

interface Block {
  /** 块首行号（1-based）。 */
  startLine: number;
  lines: string[];
  kind: 'prose' | 'list' | 'table';
}

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;
const TABLE_ROW = /^\s*\|/;

function cleanLines(markdown: string): string[] {
  return String(markdown ?? '').replace(/\r/g, '').split('\n');
}

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

/**
 * 正文切成块：空行分隔；表行、列表、散文各成一类（行号保留）。
 *
 * 表格感知：表题 + 表格（哪怕中间有空行/块锚点、引用块 > |）归为同一个
 * table 块，不再因为首行是「表：」就误判成散文（NO_SOURCE 误报的来源）。
 */
export function blocksOf(markdown: string): Block[] {
  const blocks: Block[] = [];
  const scan = scanMarkdownTables(markdown);
  const lines = scan.lines;
  const tableRanges = scan.tables
    .map((entry) => ({
      start: entry.captionLine ?? entry.startLine,
      end: entry.endLine,
      entry,
    }))
    .sort((a, b) => a.start - b.start);
  const degradedRanges = scan.degraded
    .map((entry) => ({ start: entry.startLine, end: entry.endLine }))
    .sort((a, b) => a.start - b.start);
  let buffer: { no: number; text: string }[] = [];
  const flush = () => {
    if (!buffer.length) return;
    const first = buffer[0].text.trim();
    const kind: Block['kind'] = TABLE_ROW.test(first)
      ? 'table'
      : BULLET.test(first)
        ? 'list'
        : 'prose';
    blocks.push({ startLine: buffer[0].no, lines: buffer.map((entry) => entry.text), kind });
    buffer = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index];
    const trimmed = text.trim();
    const tableRange = tableRanges.find((range) => range.start === index);
    if (tableRange) {
      flush();
      blocks.push({
        startLine: index + 1,
        lines: lines.slice(tableRange.start, tableRange.end),
        kind: 'table',
      });
      index = tableRange.end - 1;
      continue;
    }
    const degradedRange = degradedRanges.find((range) => range.start === index);
    if (degradedRange) {
      flush();
      blocks.push({
        startLine: index + 1,
        lines: lines.slice(degradedRange.start, degradedRange.end),
        kind: 'table',
      });
      index = degradedRange.end - 1;
      continue;
    }
    if (isBlank(text) || isStructuralLine(trimmed)) {
      flush();
      continue;
    }
    if (matchHeadingLine(trimmed)) {
      flush();
      blocks.push({ startLine: index + 1, lines: [text], kind: 'prose' });
      continue;
    }
    buffer.push({ no: index + 1, text });
  }
  flush();
  return blocks;
}

/** 正文里有没有可导出的内容（空行、块锚点、光秃的标题都不算正文）。 */
function hasBody(markdown: string): boolean {
  return cleanLines(markdown).some((line) => {
    const text = line.trim();
    return text.length > 0 && !isStructuralLine(text) && !matchHeadingLine(text);
  });
}

// ── 片段 ────────────────────────────────────────────────────────────────────

/** 命中处周围 ≤40 字的片段（整行太长时以命中点为心，别让人对着行首发呆）。 */
function snippetAround(text: string, at: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  if (chars.length <= SNIPPET_MAX) return flat;
  const start = Math.max(0, Math.min(at - 8, chars.length - SNIPPET_MAX + 1));
  const head = start > 0 ? '…' : '';
  const tail = start + SNIPPET_MAX - 1 < chars.length ? '…' : '';
  const width = SNIPPET_MAX - head.length - tail.length;
  const slice = chars.slice(start, start + width).join('');
  return `${head}${slice}${tail}`;
}

function snippetOf(text: string): string {
  return snippetAround(text, 0);
}

/** 命中点在第几个字符（多字节安全）。 */
function charIndexAt(text: string, codeUnitIndex: number): number {
  return [...text.slice(0, codeUnitIndex)].length;
}

function finding(
  chapter: HealthChapter,
  code: HealthCode,
  line: number,
  excerpt: string,
  overrides: Partial<Pick<ManuscriptFinding, 'severity' | 'suggestion' | 'blocking' | 'chapter'>> = {},
): ManuscriptFinding {
  const title = String(overrides.chapter ?? chapter.title ?? '').trim() || '（无题章节）';
  const severity = overrides.severity ?? CODE_SEVERITY[code];
  const label = CODE_LABEL[code];
  const where = line > 0 ? `第 ${line} 行` : '整章';
  return {
    code,
    severity,
    chapter: title,
    line,
    excerpt,
    message: `【${{ high: '高', medium: '中', low: '低' }[severity]}】${label} ·《${title}》${where}「${excerpt}」`,
    suggestion: overrides.suggestion ?? CODE_SUGGESTION[code],
    ...(overrides.blocking ? { blocking: true } : {}),
  };
}

// ── DIALOGUE ────────────────────────────────────────────────────────────────

/**
 * 只有聊天里才会出现的说法——命中即报，不用看上下文。
 * `如需` 不在这里：它是正经标书话（「如需现场勘察，应提前 3 个工作日报备」）。
 */
const DIALOGUE_STRONG: RegExp[] = [
  /要不要我/,
  /(?:让|需要)我(?:帮|来|把|再|直接|先)/,
  /我可以(?:帮|为|直接|再|先)/,
  /已为你/,
  /我已(?:经)?(?:按|把)(?:你|您)/,
  /我已(?:经)?(?:改|写|生成|补|核对|更新|完成)(?:了)?/,
  /本轮(?:已|的|共|对话|改动)/,
  /\bTODO\b/,
  /待办(?:事项|清单)\s*[:：]/,
  /已生成/,
  /按你说的/,
  /(?:你|您)给的(?:原文|资料|数字|要求|内容)/,
  /(?:请|麻烦)(?:你|您)?(?:确认|告诉我)(?:后|一下)/,
  /正文约\s*\d+\s*字/,
];

/**
 * 需要看位置的口气：`以下是`、`如需我…` 出现在**句首**才是元叙述；
 * 「如需进一步细化接口点表，请在开工前给出确认意见」是正经要求，不报。
 */
const DIALOGUE_POSITIONAL: RegExp[] = [
  /以下是/,
  /如需(?:我|你|您)/,
  /如需.{0,16}(?:请告知|告知我|告诉我|随时)/,
  /(?:需要|希望)(?:你|您)(?:确认|补充|告诉我)/,
];

/** 句首（行首或 。！？；： 之后，允许前导 markdown 标记）命中。 */
function matchesAtSentenceStart(line: string, pattern: RegExp): RegExpExecArray | null {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  for (let match = global.exec(line); match; match = global.exec(line)) {
    const prefix = line.slice(0, match.index).replace(/[#>*\-+\s　「『（(【[]*\d*[.、)）】」』]*$/u, '');
    if (prefix.length === 0 || /[。！？；;：:、]$/.test(prefix)) return match;
    if (global.lastIndex === match.index) global.lastIndex += 1;
  }
  return null;
}

export function dialogueFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  for (const [index, raw] of cleanLines(chapter.markdown).entries()) {
    const line = raw.trim();
    if (!line || isStructuralLine(line)) continue;
    const strong = DIALOGUE_STRONG.map((pattern) => pattern.exec(line)).find(Boolean);
    const positional = strong ? null : DIALOGUE_POSITIONAL.map((p) => matchesAtSentenceStart(line, p)).find(Boolean);
    const hit = strong ?? positional;
    if (!hit) continue;
    out.push(finding(chapter, 'DIALOGUE', index + 1, snippetAround(line, charIndexAt(line, hit.index))));
  }
  return out;
}

// ── PATHS ───────────────────────────────────────────────────────────────────

/** 图片块 / 图引用 / 表引用：正文里唯一允许出现文件路径的位置。 */
const ALLOWED_PATH_REF = /!\[[^\]]*\]\([^)]*\)|\{\{(?:fig|tab):[^}]*\}\}/g;

/** 工作区路径：`output/…`、`input/…`、`figures/…`，以及任意 `*.json|drawio|md|…` 文件名。 */
const PATH_PATTERN =
  /(?:output|input|figures)[\\/][^\s）)】」、，；;]*|[A-Za-z0-9_.\-\\/]+\.(?:json|drawio|md|txt|docx|doc|pdf|xlsx|png|jpe?g|svg|bmp)\b/;

/** 去掉行内的图块/图引用后再查（`见 {{fig:fig-arch.png}}` 是正当写法）。 */
function proseOfLine(line: string): string {
  return line.replace(ALLOWED_PATH_REF, ' ');
}

export function pathFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  for (const [index, raw] of cleanLines(chapter.markdown).entries()) {
    const line = raw.trim();
    if (!line || isStructuralLine(line)) continue;
    const prose = proseOfLine(line);
    const hit = PATH_PATTERN.exec(prose);
    if (!hit) continue;
    out.push(finding(chapter, 'PATHS', index + 1, snippetAround(line, charIndexAt(line, hit.index))));
  }
  return out;
}

// ── SELFREF ─────────────────────────────────────────────────────────────────

const SELFREF_PATTERNS: RegExp[] = [
  /本章(?:约)?\s*\d+\s*字/,
  /正文约\s*\d+\s*字/,
  /共\s*\d+\s*(?:个)?小节/,
  /(?:共|已)(?:写|补|改|生成)(?:了)?\s*\d+\s*(?:字|块|个块|小节)/,
  /已写入(?:[^。]{0,20})?(?:\.md|正文|章节|文件)/,
  /未改动(?:他人)?(?:字段|内容)/,
  /未修改其他(?:章节|字段)/,
];

export function selfRefFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  for (const [index, raw] of cleanLines(chapter.markdown).entries()) {
    const line = raw.trim();
    if (!line || isStructuralLine(line)) continue;
    const hit = SELFREF_PATTERNS.map((pattern) => pattern.exec(line)).find(Boolean);
    if (!hit) continue;
    out.push(finding(chapter, 'SELFREF', index + 1, snippetAround(line, charIndexAt(line, hit.index))));
  }
  return out;
}

// ── PLACEHOLDER_LEAK ────────────────────────────────────────────────────────

/** 漏在散文里的占位语法：`pending:`、空 `{{fig:}}`/`{{tab:}}`、未替换的 `{{变量}}`。 */
const PENDING_IN_PROSE = /pending:/;
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /\{\{\s*(?:fig|tab)\s*:\s*\}\}/,
  /\{\{(?!\s*(?:fig|tab)\s*:)[^}]{0,40}\}\}/,
];

export function placeholderLeakFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  for (const [index, raw] of cleanLines(chapter.markdown).entries()) {
    const line = raw.trim();
    if (!line || isStructuralLine(line)) continue;
    // 图片块里的 `pending:名称` 是 P2b 的正当占位语法（导出前换成占位图），不算漏；
    // 空的 `{{fig:}}` 则在图片块里也换不出图，照样要报（所以只对 pending: 去图块）。
    const hit = PENDING_IN_PROSE.exec(proseOfLine(line)) ?? PLACEHOLDER_PATTERNS.map((p) => p.exec(line)).find(Boolean);
    if (!hit) continue;
    out.push(
      finding(chapter, 'PLACEHOLDER_LEAK', index + 1, snippetAround(line, charIndexAt(line, hit.index)), {
        blocking: true,
      }),
    );
  }
  return out;
}

// ── FIGURE_UNRESOLVED ─────────────────────────────────────────────────────

/**
 * 图块没有可交付字节（和导出闸门同一判据）。
 *
 * `hasBytes` 由调用方给（管线快照里的 `reference`）：不传就不下结论——
 * 「不知道」不能当成「缺图」把导出拦住（那会让没接管线的老项目永远导不出）。
 */
export function figureUnresolvedFindings(
  structure: ManuscriptStructure,
  hasBytes: ((name: string) => boolean) | undefined,
): ManuscriptFinding[] {
  if (!hasBytes) return [];
  const out: ManuscriptFinding[] = [];
  const titleOfChapter = new Map<number, string>();
  for (const block of structure.blocks) {
    if (block.kind === 'heading' && block.level === 1 && !titleOfChapter.has(block.chapter)) {
      titleOfChapter.set(block.chapter, block.text.trim());
    }
  }
  for (const figure of unresolvedFigureBlocks(
    structure.blocks,
    structure.numbering,
    (entry) => Boolean(hasBytes(entry.name)),
  )) {
    const chapter = titleOfChapter.get(figure.chapter) ?? `第 ${figure.chapter} 章`;
    out.push(
      finding(
        { title: chapter, markdown: '' },
        'FIGURE_UNRESOLVED',
        0,
        `${figure.label} ${figure.name}：${figure.reason}`,
        { chapter, blocking: true },
      ),
    );
  }
  return out;
}

// ── NO_SOURCE ───────────────────────────────────────────────────────────────

const SOURCE_MARK = /依据\s*[:：]|\bsource\b|出处\s*[:：]|资料来源/i;
const FIG_TAB_REF = /!\[[^\]]*\]\([^)]*\)|\{\{(?:fig|tab):/;
const NO_SOURCE_MIN = 2;

function unitValues(text: string): string[] {
  return [...text.matchAll(UNIT_VALUE)].map((match) => normalizeNumber(match[1]));
}

function normalizeNumber(raw: string): string {
  return String(raw ?? '').replace(/,/g, '').replace(/^0+(?=\d)/, '');
}

/**
 * 数字无出处：**散文段落**里 ≥2 个带单位的数字，既没有「依据：」、也没引图/表。
 * 只查散文块——层级说明那种 bullet 列表天然在讲设计，逐条要出处没意义。
 */
export function noSourceFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const blocks = blocksOf(chapter.markdown);
  const out: ManuscriptFinding[] = [];
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'prose') continue;
    const text = block.lines.join('\n');
    if (matchHeadingLine(block.lines[0].trim())) continue;
    if (SOURCE_MARK.test(text) || FIG_TAB_REF.test(text)) continue;
    const values = unitValues(text);
    if (values.length < NO_SOURCE_MIN) continue;
    // 前一块给了图/表引用（「……见 {{fig:x}}」下一段讲细节）就算有出处。
    const previous = blocks[index - 1];
    if (previous && FIG_TAB_REF.test(previous.lines.join('\n'))) continue;
    out.push(
      finding(chapter, 'NO_SOURCE', block.startLine, snippetOf(block.lines[0]), {
        suggestion: `${CODE_SUGGESTION.NO_SOURCE}（本段 ${values.length} 个带单位的数字）`,
      }),
    );
  }
  return out;
}

// ── FIG_DUP ─────────────────────────────────────────────────────────────────

const FIG_DUP_MIN_ITEMS = 5;
const FIG_DUP_MIN_SHARE = 0.6;

interface NamedValue {
  name: string;
  value: string;
  unit: string;
  tableKey: string;
}

function namedValues(text: string): NamedValue[] {
  const out: NamedValue[] = [];
  for (const match of text.matchAll(NAMED_VALUE)) {
    const name = match[1];
    if (!/[\u4e00-\u9fa5]/.test(name)) continue;
    const unit = match[0].slice(-1) === '%' ? '%' : match[0].trim().slice(-1);
    out.push({ name, value: normalizeNumber(match[2]), unit, tableKey: `${normalizeNumber(match[2])}|${unit}` });
  }
  return out;
}

const UNIT_ONLY = new RegExp(`^${UNIT}$`);

/** 表格里的「数值|单位」语料（| 1 | 智能电表 | … | 419 | 台 |），吃共享 Table IR。 */
function tableValueKeys(markdown: string): Set<string> {
  const keys = new Set<string>();
  const scan = scanMarkdownTables(markdown);
  for (const entry of scan.tables) {
    for (const row of entry.table.rows) {
      for (let col = 0; col + 1 < row.length; col += 1) {
        const value = (row[col] ?? '').trim();
        const unit = (row[col + 1] ?? '').trim();
        if (!/^\d[\d,]*(?:\.\d+)?$/.test(value) || !UNIT_ONLY.test(unit)) continue;
        keys.add(`${normalizeNumber(value)}|${unit}`);
      }
    }
  }
  return keys;
}

/**
 * 与图表重复的叙述：正文把图/表里已有的类目与数值又逐条罗列一遍（≥5 项，且其中
 * ≥60% 的「数值+单位」在图/表语料里出现过）。低严重度，只提示改成「如图 X-Y 所示」。
 * 语料**跨章**收集：8.3 复述 8.5 的表也算重复。
 */
export function figureDupFindings(chapter: HealthChapter, context: HealthChapter[] = []): ManuscriptFinding[] {
  const corpus = new Set<string>();
  for (const source of [chapter, ...context]) {
    for (const value of tableValueKeys(source.markdown)) corpus.add(value);
  }
  return figureDupFindingsWithCorpus(chapter, corpus);
}

/** 全稿汇总时语料只建一次（不然每章都把全稿的表重新扫一遍）。 */
function figureDupFindingsWithCorpus(chapter: HealthChapter, corpus: Set<string>): ManuscriptFinding[] {
  if (!corpus.size) return [];
  const out: ManuscriptFinding[] = [];
  for (const block of blocksOf(chapter.markdown)) {
    if (block.kind !== 'prose') continue;
    const text = block.lines.join('\n');
    const items = namedValues(text).filter((item) => item.unit);
    if (items.length < FIG_DUP_MIN_ITEMS) continue;
    const repeated = items.filter((item) => corpus.has(item.tableKey)).length;
    if (repeated / items.length < FIG_DUP_MIN_SHARE) continue;
    out.push(
      finding(chapter, 'FIG_DUP', block.startLine, snippetOf(block.lines[0]), {
        suggestion: `${CODE_SUGGESTION.FIG_DUP}（本段 ${items.length} 项，其中 ${repeated} 项与图/表数值重复）`,
      }),
    );
  }
  return out;
}

// ── NUM_CONFLICT ────────────────────────────────────────────────────────────

/** 名称归一键：去掉装饰性前缀后取末 4 字（`智能温控面板`→`温控面板`）。 */
function nameKey(name: string): string {
  const cleaned = name
    .replace(/[\s　]/g, '')
    .replace(/^(?:本项目|项目|智能|全院|院内|主要)+/, '')
    .replace(/[（(].*?[)）]/g, '');
  const chars = [...cleaned];
  return chars.length > 4 ? chars.slice(-4).join('') : cleaned;
}

/** 表格行里的「名称 + 数值 + 单位」（跳过序号列与合并单元格 ^），吃共享 Table IR。 */
function tableNamedValues(markdown: string): Array<{ name: string; value: string; unit: string; line: number }> {
  const out: Array<{ name: string; value: string; unit: string; line: number }> = [];
  const scan = scanMarkdownTables(markdown);
  for (const entry of scan.tables) {
    for (const [rowIndex, cells] of entry.table.rows.entries()) {
      const valueIndex = cells.findIndex((cell) => /^\d[\d,]*(?:\.\d+)?$/.test((cell ?? '').trim()));
      if (valueIndex < 0) continue;
      const unit = cells.slice(valueIndex + 1).map((cell) => (cell ?? '').trim()).find((cell) => UNIT_ONLY.test(cell));
      if (!unit) continue;
      const name = cells
        .slice(0, valueIndex)
        .map((cell) => (cell ?? '').trim())
        .find((cell) => /[\u4e00-\u9fa5]/.test(cell) && cell !== '^');
      if (!name) continue;
      out.push({
        name,
        value: normalizeNumber((cells[valueIndex] ?? '').trim()),
        unit,
        line: entry.startLine + 3 + rowIndex,
      });
    }
  }
  return out;
}

/**
 * 前后数字不一致：同一指标（同名词）在不同位置的数值不同。
 * **只报候选，不改正文**——粗粒度比对，准数得人来定。
 */
export function numberConflictFindings(chapters: HealthChapter[]): ManuscriptFinding[] {
  interface Occurrence {
    chapter: HealthChapter;
    line: number;
    value: string;
    unit: string;
    name: string;
  }
  const byKey = new Map<string, Occurrence[]>();
  const push = (occurrence: Occurrence) => {
    const key = nameKey(occurrence.name);
    if ([...key].length < 2) return;
    const found = byKey.get(key);
    if (found) found.push(occurrence);
    else byKey.set(key, [occurrence]);
  };
  for (const chapter of chapters) {
    const scan = scanMarkdownTables(chapter.markdown);
    const tableLines = new Set<number>();
    for (const entry of scan.tables) {
      for (let line = entry.startLine; line < entry.endLine; line += 1) tableLines.add(line);
    }
    for (const entry of scan.degraded) {
      for (let line = entry.startLine; line < entry.endLine; line += 1) tableLines.add(line);
    }
    for (const [index, raw] of cleanLines(chapter.markdown).entries()) {
      const line = raw.trim();
      if (!line || isStructuralLine(line) || TABLE_ROW.test(line) || tableLines.has(index)) continue;
      for (const item of namedValues(proseOfLine(line))) {
        push({ chapter, line: index + 1, value: item.value, unit: item.unit, name: item.name });
      }
    }
    for (const row of tableNamedValues(chapter.markdown)) {
      push({ chapter, line: row.line, value: row.value, unit: row.unit, name: row.name });
    }
  }
  const out: ManuscriptFinding[] = [];
  for (const occurrences of byKey.values()) {
    const values = [...new Set(occurrences.map((occurrence) => occurrence.value))];
    if (values.length < 2) continue;
    const first = occurrences[0];
    const shown = occurrences
      .slice(0, 3)
      .map((occurrence) => `${occurrence.value} ${occurrence.unit}`)
      .join(' ≠ ');
    const excerpt = snippetOf(`${first.name} ${shown}`);
    out.push(
      finding(first.chapter, 'NUM_CONFLICT', first.line, excerpt, {
        suggestion: `${CODE_SUGGESTION.NUM_CONFLICT}（${occurrences.length} 处：${occurrences
          .slice(0, 3)
          .map((occurrence) => `${occurrence.chapter}第 ${occurrence.line} 行`)
          .join('、')}）`,
      }),
    );
  }
  return out;
}

// ── EMPTY_CHAPTER ───────────────────────────────────────────────────────────

/** 章有标题无正文：导出侧本来就跳过空章，这里只提醒（中，行号 0）。
 * 比导出侧严一点：只有标题没有正文的章也算「该写没写」（导出时会印出一张空页）。
 */
export function emptyChapterFindings(chapters: HealthChapter[]): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  for (const chapter of chapters) {
    if (hasBody(chapter.markdown)) continue;
    // 阻断：有章标题、正文为空 = 「交出去就是漏了一章」（owner P0-4 裁定 ③）。
    out.push(finding(chapter, 'EMPTY_CHAPTER', 0, snippetOf(chapter.title), { blocking: true }));
  }
  return out;
}

// ── BOILERPLATE ─────────────────────────────────────────────────────────────

const BOILERPLATE_WORDS = [
  '高度重视',
  '全力以赴',
  '力争',
  '切实',
  '扎实',
  '全面',
  '深入',
  '严格',
  '认真',
  '积极',
  '有效',
  '确保',
  '强化',
  '提升',
  '打造',
  '赋能',
  '狠抓',
  '层层',
  '高质量',
  '高水平',
];
const BOILERPLATE_MIN = 4;

/** 空话密度：一段里空话 ≥4 次（只提示，不判错）。 */
export function boilerplateFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  for (const block of blocksOf(chapter.markdown)) {
    if (block.kind === 'table') continue;
    const text = block.lines.join('');
    let count = 0;
    for (const word of BOILERPLATE_WORDS) {
      count += text.split(word).length - 1;
    }
    if (count < BOILERPLATE_MIN) continue;
    out.push(
      finding(chapter, 'BOILERPLATE', block.startLine, snippetOf(block.lines[0]), {
        suggestion: `${CODE_SUGGESTION.BOILERPLATE}（本段空话 ${count} 次）`,
      }),
    );
  }
  return out;
}

// ── TABLE_CAPTION_MISSING ───────────────────────────────────────────────────

/** P1-2：表格上方没有「表：标题」行（导出兜底用节标题，但仍要提醒作者补准确标题）。 */
export function tableCaptionFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  const scan = scanMarkdownTables(chapter.markdown);
  for (const entry of scan.tables) {
    if (entry.caption) continue;
    out.push(
      finding(
        chapter,
        'TABLE_CAPTION_MISSING',
        entry.startLine + 1,
        snippetOf((scan.lines[entry.startLine] ?? '').trim()),
      ),
    );
  }
  return out;
}

const TABLE_STRUCTURE_CODES = new Set([
  'RAGGED_ROW',
  'SEPARATOR_REPAIRED',
  'UNESCAPED_PIPE',
  'ANCHOR_SPLIT',
  'BLANK_LINE_SPLIT',
  'SINGLE_LINE',
  'MALFORMED',
]);

/**
 * 真正的表格结构告警（坏表不再隐形）：
 *  - 被自动修复过的坏表（列数不齐/分隔行不齐/锚点切表/单行压缩）→ TABLE_MALFORMED；
 *  - 完全无法成表的裸管道块 → TABLE_RAW_PIPE / TABLE_DEGRADED。
 * 引用块表、单列、br 标签换行都不算错（它们已被共享解析器正常支持）。
 */
export function tableStructureFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  const scan = scanMarkdownTables(chapter.markdown);
  for (const entry of scan.tables) {
    const severe = entry.diagnostics.filter((item) => TABLE_STRUCTURE_CODES.has(item.code));
    if (!severe.length) continue;
    const first = severe[0];
    const line = Math.min(...severe.map((item) => item.line ?? entry.startLine + 1));
    out.push(
      finding(
        chapter,
        'TABLE_MALFORMED',
        line,
        snippetOf((scan.lines[entry.startLine] ?? '').trim()),
        {
          suggestion: `${CODE_SUGGESTION.TABLE_MALFORMED}（${first.message}）`,
        },
      ),
    );
  }
  for (const group of scan.degraded) {
    const code = group.hasSeparator || group.lines.length >= 2 ? 'TABLE_DEGRADED' : 'TABLE_RAW_PIPE';
    out.push(
      finding(
        chapter,
        code,
        group.startLine + 1,
        snippetOf(group.lines[0]?.trim() ?? ''),
        {
          suggestion: `${CODE_SUGGESTION[code]}（${group.diagnostics[0]?.message ?? '已降级为可读文本'}）`,
        },
      ),
    );
  }
  return out;
}

// ── TERM_INCONSISTENT ───────────────────────────────────────────────────────

const TERM_GROUPS: readonly (readonly string[])[] = [
  ['招标编号', '采购编号'],
];

/** P2-8：同一份稿里混用同义术语（至少「招标编号 / 采购编号」）。 */
export function termConsistencyFindings(chapters: HealthChapter[]): ManuscriptFinding[] {
  const out: ManuscriptFinding[] = [];
  for (const group of TERM_GROUPS) {
    const seen = new Map<string, { chapter: HealthChapter; line: number; excerpt: string }>();
    for (const chapter of chapters) {
      for (const [index, raw] of cleanLines(chapter.markdown).entries()) {
        for (const term of group) {
          if (seen.has(term) || !raw.includes(term)) continue;
          seen.set(term, { chapter, line: index + 1, excerpt: snippetOf(raw) });
        }
      }
    }
    if (seen.size < 2) continue;
    const terms = [...seen.keys()];
    const first = seen.get(terms[0])!;
    const second = seen.get(terms[1])!;
    out.push(finding(second.chapter, 'TERM_INCONSISTENT', second.line, second.excerpt, {
      suggestion: `${CODE_SUGGESTION.TERM_INCONSISTENT}（本文同时出现：${terms.join(' / ')}；首处《${first.chapter.title}》第 ${first.line} 行）`,
    }));
  }
  return out;
}

// ── TYPOGRAPHY ──────────────────────────────────────────────────────────────

const ASCII_QUOTE = /"/;
const SPACE_AFTER_STOP = /[。！？；：][ \t\u3000]+[\u4e00-\u9fff]/;
const SINGLE_EM_DASH = /(?<!—)—(?!—)/;

/** P1-8 / P2-2 / P2-3：引号、句末空格、单破折号（导出期会归一，这里提醒源稿统一）。 */
export function typographyFindings(chapter: HealthChapter): ManuscriptFinding[] {
  const lines = cleanLines(chapter.markdown);
  const hit = (pattern: RegExp): number => lines.findIndex((line) => pattern.test(line));
  const problems: string[] = [];
  let at = -1;
  const quoteLine = hit(ASCII_QUOTE);
  if (quoteLine >= 0) { problems.push('半角双引号'); at = quoteLine; }
  const spaceLine = hit(SPACE_AFTER_STOP);
  if (spaceLine >= 0) { problems.push('句末标点后空格'); if (at < 0) at = spaceLine; }
  const dashLine = hit(SINGLE_EM_DASH);
  if (dashLine >= 0) { problems.push('单破折号/连接号未分级'); if (at < 0) at = dashLine; }
  if (at < 0) return [];
  return [finding(chapter, 'TYPOGRAPHY', at + 1, snippetOf(lines[at].trim()), {
    suggestion: `${CODE_SUGGESTION.TYPOGRAPHY}（本章：${problems.join('、')}）`,
  })];
}

// ── 汇总 ────────────────────────────────────────────────────────────────────

/**
 * 全稿体检：9 条规则跑一遍，按 严重度 → 章节顺序 → 行号 → 规则 排序。
 * 导出链路（`export-sections.ts`）与单测共用这一个入口。
 *
 * `context.structure` = 正文解析结果（P2：体检吃解析结果，不再自己数图块）；
 * `context.hasBytes` = 管线状态里的“图有没有可交付字节”（不给就不判 FIGURE_UNRESOLVED）。
 */
export function manuscriptHealthFindings(
  chapters: HealthChapter[],
  context: {
    structure?: ManuscriptStructure;
    hasBytes?: (name: string) => boolean;
  } = {},
): ManuscriptFinding[] {
  const chapterOrder = new Map<HealthChapter, number>();
  chapters.forEach((chapter, index) => chapterOrder.set(chapter, index));
  // 图/表数值语料全稿只建一次（FIG_DUP 跨章比对用）。
  const tableCorpus = new Set<string>();
  for (const chapter of chapters) {
    for (const value of tableValueKeys(chapter.markdown)) tableCorpus.add(value);
  }
  const findings: ManuscriptFinding[] = [];
  for (const chapter of chapters) {
    findings.push(...dialogueFindings(chapter));
    findings.push(...pathFindings(chapter));
    findings.push(...selfRefFindings(chapter));
    findings.push(...noSourceFindings(chapter));
    findings.push(...figureDupFindingsWithCorpus(chapter, tableCorpus));
    findings.push(...placeholderLeakFindings(chapter));
    findings.push(...boilerplateFindings(chapter));
    findings.push(...tableCaptionFindings(chapter));
    findings.push(...tableStructureFindings(chapter));
    findings.push(...typographyFindings(chapter));
  }
  findings.push(...numberConflictFindings(chapters));
  findings.push(...emptyChapterFindings(chapters));
  findings.push(...termConsistencyFindings(chapters));
  if (context.structure) {
    findings.push(...figureUnresolvedFindings(context.structure, context.hasBytes));
  }
  return findings.sort((left, right) => {
    const bySeverity = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
    if (bySeverity !== 0) return bySeverity;
    const leftOrder = orderOf(left);
    const rightOrder = orderOf(right);
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    if (left.line !== right.line) return left.line - right.line;
    return left.code.localeCompare(right.code);
  });

  function orderOf(item: ManuscriptFinding): number {
    const match = chapters.find((chapter) => (chapter.title || '（无题章节）') === item.chapter);
    return match ? (chapterOrder.get(match) ?? 0) : 0;
  }
}

/** 按严重度分档计数（横幅用：高 N / 中 N / 低 N）。 */
export function severityCounts(findings: ManuscriptFinding[]): Record<HealthSeverity, number> {
  const counts: Record<HealthSeverity, number> = { high: 0, medium: 0, low: 0 };
  for (const item of findings) counts[item.severity] += 1;
  return counts;
}

/** 阻断导出的命中（残留占位语法 + 缺字节的图）。 */
export function blockingFindings(findings: ManuscriptFinding[]): ManuscriptFinding[] {
  return findings.filter((item) => item.blocking);
}

/** 按严重度分组（界面明细用，顺序固定为 高/中/低）。 */
export function groupBySeverity(
  findings: ManuscriptFinding[],
): Array<{ severity: HealthSeverity; label: string; findings: ManuscriptFinding[] }> {
  const labels: Record<HealthSeverity, string> = { high: '高', medium: '中', low: '低' };
  return (['high', 'medium', 'low'] as HealthSeverity[])
    .map((severity) => ({
      severity,
      label: labels[severity],
      findings: findings.filter((item) => item.severity === severity),
    }))
    .filter((group) => group.findings.length > 0);
}

/**
 * 兼容旧界面：命中 → 一行行文本（`message` + 建议）。
 * 新界面用 `manuscriptHealthFindings()` 的结构化结果分组展示。
 */
export function manuscriptHealthWarnings(chapters: HealthChapter[]): string[] {
  return manuscriptHealthFindings(chapters).map((item) => `${item.message}。建议：${item.suggestion}`);
}
