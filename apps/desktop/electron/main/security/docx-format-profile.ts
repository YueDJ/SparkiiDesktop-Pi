/**
 * 中文投标文件默认排版规格 + 招标要求的格式映射（P1a）。
 *
 * 默认值来自两次真机 spike（WPS 12 导 PDF + 解压 docx 读 XML + Word 16 读字体）：
 * A4 纵向、上下 2.54cm / 左 3.17cm（留装订线）、正文宋体小四 1.5 倍行距首行缩进 2 字符、
 * 一级黑体三号 / 二级四号 / 三级小四、图题表题宋体五号、页眉项目名 9pt 加下框线、
 * 页脚「第 X 页 / 共 Y 页」9pt。见 docs/superpowers/reports/2026-12-03-bid-docx-layout-spike.md。
 *
 * `resolveProfile()` 只消费 `input/requirements.json` 里 `kind:'format'` 的条目，把能
 * 识别的字体/字号/行距/页边距/编号形式/页眉文字映射进 profile；**识别不了的原样忽略并
 * 记进 `unresolved`，绝不猜**（招标文件的格式条款优先于我们的默认值，但读不懂的条款
 * 不能变成「看起来满足」）。
 */
import { TWIP_PER_CM } from '../../../shared/docx-metrics.js';

/** docx 的字体三元组：只写 ascii 中文会掉默认拉丁字体，只写 eastAsia 数字英文会变宋体西文。 */
export interface DocxFontTriple {
  ascii: string;
  eastAsia: string;
  hAnsi: string;
}

/** 页边距，单位 twip（1cm = 566.929 twip）。 */
export interface DocxPageMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
  header: number;
  footer: number;
  gutter: number;
}

/** 图/表编号形式：`1-1`（章-序）、`1.1`（章.序）、`图1`（连续编号）。 */
export type FigureNumbering = '1-1' | '1.1' | '图1';

/** 题注相对图/表的位置（默认图题在图下、表题在表上）。 */
export type CaptionPlacement = 'above' | 'below';

/**
 * 表格线型（《标书成品视觉规范》C1）：
 *  - `grid`（默认）：全框 + 分级黑线，外框/表头下线 1pt、内部 0.5pt；
 *  - `three-line`：三线表，顶/底 1.5pt、栏目线 0.75pt、无竖线（招标要求点名时切）。
 */
export type TableBorderStyle = 'grid' | 'three-line';

/**
 * 题注段落的段前/段后间距，单位 twip（1pt = 20 twip）。
 *
 * 图题在图**下**、表题在表**上**，所以两侧的呼吸不对称：图题要紧贴图（before 小）、
 * 与后面的内容拉开（after 大）；表题反过来（before 大、after 小——afters 才是与表格的距离）。
 * 图题后面紧跟表题时，两段间距 = 图题 after + 表题 before，这就是真机上「图 2-2 与
 * 表 2-1 贴在一起」的那处缺口。
 */
export interface DocxCaptionGap {
  /** 图题段前间距（图与图题之间）。 */
  figureBefore: number;
  /** 图题段后间距（图题与后续内容之间）。 */
  figureAfter: number;
  /** 表题段前间距（表题与上面的内容之间）。 */
  tableBefore: number;
  /** 表题段后间距（表题与表格之间）。 */
  tableAfter: number;
}

export interface DocxFormatProfile {
  /** 正文西文/中文/复杂文种字体。 */
  font: DocxFontTriple;
  /** 标题字体（默认黑体；招标文件规定标题字体时改这里）。 */
  headingFont: DocxFontTriple;
  /** 正文字号，half-point（小四 12pt → 24）。 */
  bodySizeHalfPt: number;
  /** 行距：1.5 倍 = line 360 + lineRule auto；固定 22 磅 = 440 + exact。 */
  line: number;
  lineRule: 'auto' | 'exact' | 'atLeast';
  /** 首行缩进，1/100 字符（200 = 2 字符）。 */
  firstLineChars: number;
  page: { width: number; height: number; orientation: 'portrait' | 'landscape' };
  margins: DocxPageMargins;
  /** 一/二/三级标题字号，half-point。 */
  headingSizesHalfPt: { h1: number; h2: number; h3: number };
  titleSizeHalfPt: number;
  /** 图题/表题字号，half-point（五号 10.5pt → 21）。 */
  captionSizeHalfPt: number;
  /** 图题/表题段落的段前段后间距（twip）。 */
  captionGap: DocxCaptionGap;
  /** 图/表之后紧接正文时，那个正文段落的段前间距（twip，12pt = 240）。 */
  blockGap: number;
  /** 表格单元格字号，half-point。 */
  tableTextSizeHalfPt: number;
  /** 表格线型：全框分级黑线（默认）或三线表。 */
  tableBorderStyle: TableBorderStyle;
  headerSizeHalfPt: number;
  footerSizeHalfPt: number;
  figureNumbering: FigureNumbering;
  /** 图题/表题相对图/表的位置（招标文件规定「表题在表上方」这类条款时改这里）。 */
  captionPlacement: { figure: CaptionPlacement; table: CaptionPlacement };
  /** 页脚页码：`countCover` = 封面是否计入「第 X 页」；false = 正文从第 1 页起。 */
  pageNumbering: { shown: boolean; countCover: boolean };
  /** 页眉文字；缺省 = 项目名（导出时的文档标题）。 */
  headerText?: string;
}

/** 默认中文投标规格 —— 与 spike 样张逐项一致。 */
export const DEFAULT_BID_PROFILE: DocxFormatProfile = {
  font: { ascii: 'Times New Roman', eastAsia: '宋体', hAnsi: 'Times New Roman' },
  headingFont: { ascii: 'Times New Roman', eastAsia: '黑体', hAnsi: 'Times New Roman' },
  bodySizeHalfPt: 24,
  line: 360,
  lineRule: 'auto',
  firstLineChars: 200,
  // A4 纵向 11906 × 16838 twip。
  page: { width: 11906, height: 16838, orientation: 'portrait' },
  // Word 中文版「普通」页边距 + 左装订线：版心 8669 twip = 15.29cm。
  margins: { top: 1440, right: 1440, bottom: 1440, left: 1797, header: 851, footer: 992, gutter: 0 },
  headingSizesHalfPt: { h1: 32, h2: 28, h3: 24 },
  titleSizeHalfPt: 44,
  captionSizeHalfPt: 21,
  // 图题 6pt/12pt、表题 12pt/6pt（真机 p6：图题与紧随其后的表题之间要留呼吸）。
  captionGap: { figureBefore: 120, figureAfter: 240, tableBefore: 240, tableAfter: 120 },
  // 表格下沿与后续正文之间留 12pt，正文不顶着表格下框线开始。
  blockGap: 240,
  tableTextSizeHalfPt: 21,
  // 评审席上的投标文件以全框线为主；三线表是学术惯例，由招标条款点名切换。
  tableBorderStyle: 'grid',
  headerSizeHalfPt: 18,
  footerSizeHalfPt: 18,
  figureNumbering: '1-1',
  captionPlacement: { figure: 'below', table: 'above' },
  pageNumbering: { shown: true, countCover: true },
};

export type ResolvedDocxProfile = DocxFormatProfile & {
  /** 有 `kind:'format'` 但一条规则都没识别出来的条目正文（原样，供人工核对）。 */
  unresolved: string[];
};

interface FormatRequirement {
  text: string;
}

/** 接受 RequirementsFile / 原始 JSON 对象 / items 数组 / 原始 JSON 文本。 */
function formatRequirements(requirements: unknown): FormatRequirement[] {
  let root: unknown = requirements;
  if (typeof root === 'string') {
    try {
      root = JSON.parse(root);
    } catch {
      return [];
    }
  }
  if (!root || typeof root !== 'object') return [];
  const items = Array.isArray(root)
    ? root
    : Array.isArray((root as { items?: unknown }).items)
      ? (root as { items: unknown[] }).items
      : [];
  const out: FormatRequirement[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const kind = String(item.kind ?? '').toLowerCase();
    const isFormat = kind === 'format' || kind.includes('format') || kind.includes('格式');
    if (!isFormat) continue;
    const text = String(item.text ?? item.requirement ?? '').trim();
    if (text) out.push({ text });
  }
  return out;
}

const FONT_NAMES: Array<[RegExp, string]> = [
  [/仿宋(?:_GB2312)?/i, '仿宋'],
  [/楷体(?:_GB2312)?/i, '楷体'],
  [/黑体/i, '黑体'],
  [/宋体/i, '宋体'],
];

/** 中文号数 / 磅值 → half-point。查找顺序：先具体号数，再磅值。 */
const SIZE_LABELS: Array<[RegExp, number]> = [
  [/小四/, 24],
  [/四号/, 28],
  [/小三/, 30],
  [/三号/, 32],
  [/小二/, 36],
  [/二号/, 44],
  [/小五/, 18],
  [/五号/, 21],
  [/(?:10\.5)\s*(?:磅|pt)/i, 21],
  [/(?:11)\s*(?:磅|pt)/i, 22],
  [/(?:12)\s*(?:磅|pt)/i, 24],
  [/(?:14)\s*(?:磅|pt)/i, 28],
  [/(?:16)\s*(?:磅|pt)/i, 32],
];

function sizeOf(text: string): number | undefined {
  for (const [pattern, halfPt] of SIZE_LABELS) if (pattern.test(text)) return halfPt;
  return undefined;
}

/** 「正文/字号/字体」语境下的正文字号；图题表题页眉页脚的单条要求不改正文。 */
function bodySizeOf(text: string): number | undefined {
  if (/(?:图题|表题|图注|表注|页眉|页脚)/.test(text) && !/正文/.test(text)) return undefined;
  if (!/(?:正文|全文|字号|字体|文字)/.test(text)) return undefined;
  return sizeOf(text);
}

function fontNameOf(text: string): string | undefined {
  for (const [pattern, name] of FONT_NAMES) if (pattern.test(text)) return name;
  return undefined;
}

/** 「正文/全文」体例下的字体；只规定标题/图题/页眉的条目不 hack 正文。 */
function bodyFontOf(text: string): string | undefined {
  if (!/(?:正文|全文|所有文字|字体|字型)/.test(text)) return undefined;
  const scoped = /标题|图题|表题|图注|表注|页眉|页脚/.test(text);
  if (scoped && !/(?:正文|全文|所有文字)/.test(text)) return undefined;
  return fontNameOf(text);
}

function headingFontOf(text: string): string | undefined {
  if (!/标题/.test(text)) return undefined;
  if (/(?:图题|表题|图注|表注|图表标题|页眉|页脚)/.test(text) && !/(?:正文|全文)/.test(text)) return undefined;
  return fontNameOf(text);
}

/** 1.5 倍 / 1.25 倍 / 单倍 / 固定 22 磅 / 行距 28 磅（不带「固定」也是固定值）。 */
function lineSpacingOf(text: string): { line: number; lineRule: 'auto' | 'exact' } | undefined {
  if (!/(?:行距|行间距)/.test(text)) return undefined;
  const multiple = /(\d+(?:\.\d+)?)\s*倍/.exec(text);
  if (multiple) return { line: Math.round(Number(multiple[1]) * 240), lineRule: 'auto' };
  if (/单倍/.test(text)) return { line: 240, lineRule: 'auto' };
  // 「固定值 22 磅」与「行距 28 磅」同义：都是固定行高（exact）。
  const fixed = /(?:固定值?\s*)?(\d+(?:\.\d+)?)\s*(?:磅|pt)/i.exec(text);
  if (fixed) return { line: Math.round(Number(fixed[1]) * 20), lineRule: 'exact' };
  return undefined;
}

function toTwip(value: string, unit: string): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  const u = unit.toLowerCase();
  if (u === 'cm' || u === '厘米') return Math.round(n * TWIP_PER_CM);
  if (u === 'mm' || u === '毫米') return Math.round((n * TWIP_PER_CM) / 10);
  if (u === 'inch' || u === 'in' || u === '英寸') return Math.round(n * 1440);
  return undefined;
}

type MarginKey = 'top' | 'right' | 'bottom' | 'left';

/** 页边距 / 装订线；返回识别到的字段数（0 = 没识别）。 */
function applyMargins(profile: DocxFormatProfile, text: string): number {
  if (!/(?:边距|装订线|gutter)/i.test(text)) return 0;
  let applied = 0;
  const pattern = /(上下|左右|上|下|左|右)(?:边距)?\s*[:：为]?\s*(\d+(?:\.\d+)?)\s*(cm|厘米|mm|毫米|inch|in|英寸)/gi;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    const twip = toTwip(m[2], m[3]);
    if (twip === undefined) continue;
    const key = m[1];
    if (key === '上下') {
      profile.margins.top = twip;
      profile.margins.bottom = twip;
    } else if (key === '左右') {
      profile.margins.left = twip;
      profile.margins.right = twip;
    } else {
      const typed: Record<string, MarginKey> = { 上: 'top', 下: 'bottom', 左: 'left', 右: 'right' };
      profile.margins[typed[key]] = twip;
    }
    applied++;
  }
  const gutter = /(?:装订线|gutter)[^0-9]{0,8}(\d+(?:\.\d+)?)\s*(cm|厘米|mm|毫米|inch|in|英寸)/i.exec(text);
  if (gutter) {
    const twip = toTwip(gutter[1], gutter[2]);
    if (twip !== undefined) {
      profile.margins.gutter = twip;
      applied++;
    }
  }
  return applied;
}

function figureNumberingOf(text: string): FigureNumbering | undefined {
  if (!/(?:编号|图号|表号|序号)/.test(text)) return undefined;
  if (/1\s*[-－]\s*1/.test(text)) return '1-1';
  if (/1\.1/.test(text)) return '1.1';
  if (/(?:^|[^\d])图\s*1(?![\d\-－.])/.test(text)) return '图1';
  return undefined;
}

/**
 * 题注位置：`表题在表格上方` / `图题置于图下方`。返回 undefined = 这条没规定位置。
 *
 * 只在同一句里出现「图题/表题」时才看方位词：`表格下方的正文` 这种别的句子不许改题注。
 */
function captionPlacementOf(
  text: string,
): { figure?: CaptionPlacement; table?: CaptionPlacement } | undefined {
  const out: { figure?: CaptionPlacement; table?: CaptionPlacement } = {};
  const side = (segment: string): CaptionPlacement | undefined => {
    // 先判「下方/之下」（含「下」字的地方更多），再判上方；同句两边都写 = 没规定。
    const below = /(?:下方|之下|下面|下边|在下)/.test(segment);
    const above = /(?:上方|之上|上面|上边|在上)/.test(segment);
    if (below === above) return undefined;
    return below ? 'below' : 'above';
  };
  const table = /表\s*题[^。；;]{0,12}?(?:[在置放于]{1,2}\s*)?(?:表格?|表)?\s*(下方|之下|下面|下边|在上|上方|之上|上面|上边|在下)/.exec(text);
  if (table) {
    const placement = side(table[1]);
    if (placement) out.table = placement;
  }
  const figure = /图\s*题[^。；;]{0,12}?(?:[在置放于]{1,2}\s*)?(?:图)?\s*(下方|之下|下面|下边|在上|上方|之上|上面|上边|在下)/.exec(text);
  if (figure) {
    const placement = side(figure[1]);
    if (placement) out.figure = placement;
  }
  return out.figure || out.table ? out : undefined;
}

/**
 * 表格线型：条款点名「三线表」→ three-line；点名「全框线」→ grid。
 * 只在出现表格语境时认，避免「框架图的框线」这类句子把表格线型改走。
 */
function tableBorderStyleOf(text: string): TableBorderStyle | undefined {
  if (!/(?:表格|表体|三线表|框线|表线)/.test(text)) return undefined;
  if (/三线表|三线式/.test(text)) return 'three-line';
  if (/(?:全框|全线|封闭框|网格(?:线|框))/.test(text)) return 'grid';
  return undefined;
}

/**
 * 页码：`封面不计数` / `正文从第 1 页开始` → 封面不计；`封面计入页码` → 封面计入。
 * 返回 undefined = 这条没规定页码。
 */
function pageNumberingOf(text: string): { shown: boolean; countCover: boolean } | undefined {
  if (!/(?:页码|页脚编号|第\s*\d+\s*页)/.test(text)) return undefined;
  if (/封面[^。；;]{0,10}(?:不|勿|免)(?:计入|计|计页|编|标|显示|编号|计算)/.test(text)) {
    return { shown: true, countCover: false };
  }
  if (/(?:正文|第\s*1\s*页)[^。；;]{0,12}(?:开始|起)(?:编|标)?(?:页码|页|号)?/.test(text)) {
    return { shown: true, countCover: false };
  }
  if (/封面[^。；;]{0,10}(?:计入|计算|开始|起|编号)/.test(text)) {
    return { shown: true, countCover: true };
  }
  // 「全文不编页码」：封面的判断在上面，这里剩下的才是真的不要页码。
  if (/(?:不|无|免)[^。；;]{0,4}(?:编|标|设|显示|加)?[^。；;]{0,4}(?:页码|页脚)/.test(text)) {
    return { shown: false, countCover: true };
  }
  return undefined;
}

/**
 * 页眉文字：返回 undefined = 识别为「用项目名」（导出时的文档标题）；null = 没识别。
 */
function headerTextOf(text: string): string | undefined | null {
  const m = /页眉[^。；;]{0,10}?(?:[:：为是]\s*)?[「“"']?([^，。；;」”"'\n]{2,40})/.exec(text);
  if (!m) return null;
  const value = m[1].trim();
  if (!value) return null;
  // 「页眉注明项目名称」这类条款没有给出字面文字，交给导出时的项目名。
  if (/项目名|项目名称|工程名称|招标项目|文件名称|标书名称/.test(value)) return undefined;
  return value;
}

/**
 * 算出导出用的 profile：默认中文投标规格 + `kind:'format'` 条目里能识别的覆盖项。
 * 识别不出来的条目进 `unresolved`（不改 profile，不猜）。
 */
export function resolveProfile(requirements: unknown): ResolvedDocxProfile {
  const profile: DocxFormatProfile = {
    ...DEFAULT_BID_PROFILE,
    font: { ...DEFAULT_BID_PROFILE.font },
    headingFont: { ...DEFAULT_BID_PROFILE.headingFont },
    page: { ...DEFAULT_BID_PROFILE.page },
    margins: { ...DEFAULT_BID_PROFILE.margins },
    headingSizesHalfPt: { ...DEFAULT_BID_PROFILE.headingSizesHalfPt },
    captionGap: { ...DEFAULT_BID_PROFILE.captionGap },
    captionPlacement: { ...DEFAULT_BID_PROFILE.captionPlacement },
    pageNumbering: { ...DEFAULT_BID_PROFILE.pageNumbering },
  };
  const unresolved: string[] = [];
  for (const requirement of formatRequirements(requirements)) {
    const text = requirement.text;
    let matched = 0;

    const bodySize = bodySizeOf(text);
    if (bodySize !== undefined) {
      profile.bodySizeHalfPt = bodySize;
      matched++;
    }
    const bodyFont = bodyFontOf(text);
    if (bodyFont) {
      profile.font.eastAsia = bodyFont;
      // 「全文/所有文字」也管标题；只写「正文」的条款不动标题字体。
      if (/(?:全文|所有文字)/.test(text)) profile.headingFont.eastAsia = bodyFont;
      matched++;
    }
    const headingFont = headingFontOf(text);
    if (headingFont) {
      profile.headingFont.eastAsia = headingFont;
      matched++;
    }
    const spacing = lineSpacingOf(text);
    if (spacing) {
      profile.line = spacing.line;
      profile.lineRule = spacing.lineRule;
      matched++;
    }
    const margins = applyMargins(profile, text);
    if (margins > 0) matched += margins;
    if (/(?:图题|表题|图注|表注|图表?标题)/.test(text)) {
      const captionSize = sizeOf(text);
      if (captionSize !== undefined) {
        profile.captionSizeHalfPt = captionSize;
        matched++;
      }
    }
    const numbering = figureNumberingOf(text);
    if (numbering) {
      profile.figureNumbering = numbering;
      matched++;
    }
    const placement = captionPlacementOf(text);
    if (placement) {
      if (placement.figure) profile.captionPlacement.figure = placement.figure;
      if (placement.table) profile.captionPlacement.table = placement.table;
      matched++;
    }
    const tableBorderStyle = tableBorderStyleOf(text);
    if (tableBorderStyle) {
      profile.tableBorderStyle = tableBorderStyle;
      matched++;
    }
    const pageNumbering = pageNumberingOf(text);
    if (pageNumbering) {
      profile.pageNumbering = pageNumbering;
      matched++;
    }
    const headerText = headerTextOf(text);
    if (headerText !== null) {
      if (headerText !== undefined) profile.headerText = headerText;
      matched++;
    }

    if (matched === 0) unresolved.push(text);
  }
  return { ...profile, unresolved };
}

/**
 * 版心宽（twip）= 页宽 − 左边距 − 右边距 − 装订线。
 *
 * 默认值算出来必须等于 `shared/docx-metrics.ts` 的 `BODY_WIDTH_TWIP`（11906 − 1797 −
 * 1440 = 8669）：表格框线与图宽都从这条式子取，改了页边距而表宽不动就是「表压右页边距」。
 */
export function bodyWidthTwipOf(profile: DocxFormatProfile): number {
  const { left, right, gutter } = profile.margins;
  return Math.max(1, Math.round(profile.page.width - left - right - gutter));
}

/** 在 profile 里识别出来的格式条目正文（含识别不了的：它们也算「招标要求」）。 */
export function formatRequirementTexts(requirements: unknown): string[] {
  return formatRequirements(requirements).map((requirement) => requirement.text);
}
