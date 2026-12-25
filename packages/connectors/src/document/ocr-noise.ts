/**
 * OCR 噪声行识别：扫描 App 水印、页眉页脚、页级 markdown 标题。
 *
 * 设计原则（评审 BLOCK 3 修复后）：
 * - 水印判断基于“整行近似等于水印/品牌词 + 只允许品牌前后缀”，不做任意子串命中；
 *   折行正文（如“乙方不得使用扫描全能王处理涉密文件”）不会误删；
 * - 默认页眉页脚只在页面首尾 N 行生效；`1/2`、`- 3 -`、`Page 2 of 5` 等歧义模式
 *   还要求跨页同形重复，避免误删表格单元/正文；
 * - `isOcrNoiseQuote` 只在 quote 的非空行全部是噪声时拒绝，不再一行噪声否决整段；
 * - 仅用于 OCR 结构（parserVersion=OCR_STRUCTURE_PARSER_VERSION 或 block.locator.source=ocr）。
 */
import type { DocumentStructure } from './types.js';

// 保持与 DOC_STRUCTURE_PARSER_VERSION 相同（'doc-struct-v1'）以兼容既有结构消费方/重建校验；
// OCR 来源通过 block.locator.source='ocr' + 空 blocks/pages/页标题/噪声行特征识别。
export const OCR_STRUCTURE_PARSER_VERSION = 'doc-struct-v1';

export interface OcrNoiseFilterOptions {
  /** 额外水印/页眉页脚黑名单词（同样受“正文保护”约束，不允许误删包含词的长句） */
  watermarkBlacklist?: string[];
  /** 额外水印正则（逐行匹配；匹配片段被剥离后若仍有余下正文则不当水印） */
  watermarkPatterns?: RegExp[];
  /** 额外页眉页脚正则（在页面首尾 N 行内生效） */
  headerFooterPatterns?: RegExp[];
  /** 内置短行水印判断的最大行长（默认 60） */
  maxWatermarkLineLength?: number;
  /** 是否启用跨页首尾重复行识别（默认开启） */
  detectRepeatedEdgeLines?: boolean;
}

export const DEFAULT_OCR_WATERMARK_BLACKLIST: ReadonlyArray<string> = [
  '扫描全能王',
  '扫描全能王 3亿人都在用的扫描App',
  '全能扫描王',
  '夸克扫描王',
  '扫描王',
  '3亿人都在用的扫描App',
  'CS 扫描全能王',
  '由扫描全能王扫描生成',
  'CamScanner',
  'Cam Scanner',
  'Scanned by CamScanner',
  'Created with CamScanner',
  'Adobe Scan',
  'Created with Adobe Scan',
  'Microsoft Lens',
  'Office Lens',
  '坚果云扫描',
  '白描扫描',
  'WPS扫描',
];

export const DEFAULT_OCR_WATERMARK_PATTERNS: ReadonlyArray<RegExp> = [
  /扫描全能王/i,
  /全能扫描王/i,
  /夸克扫描王/i,
  /扫描王/,
  /扫描\s*app/i,
  /3\s*亿人.*扫描/i,
  /cam\s*scanner/i,
  /scanned\s+by/i,
  /adobe\s*scan/i,
  /microsoft\s*lens/i,
  /office\s*lens/i,
  /坚果云扫描/,
  /wps\s*扫描/i,
  /由.{0,12}扫描.{0,8}生成/,
];

/** 明确的中文页码页眉/页脚（任意页边均视为噪声） */
const STRONG_HEADER_FOOTER_PATTERNS: ReadonlyArray<RegExp> = [
  /^第\s*\d{1,4}\s*页(?:\s*[，,、/]?\s*共\s*\d{1,4}\s*页)?$/,
  /^第\s*\d{1,4}\s*页\s*[（(]?\s*共\s*\d{1,4}\s*页\s*[）)]?$/,
  /^第\s*\d{1,4}\s*页\s*\/\s*共\s*\d{1,4}\s*页$/,
  /^共\s*\d{1,4}\s*页\s*第\s*\d{1,4}\s*页$/,
];

/** 歧义页码样式：只在页面首尾 N 行且跨页同形重复时才当页眉页脚 */
const WEAK_HEADER_FOOTER_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:page|p\.?)\s*\d{1,4}(?:\s*(?:\/|of)\s*\d{1,4})?$/i,
  /^[-—–_~·•]\s*\d{1,4}\s*[-—–_~·•]$/,
  /^\d{1,4}\s*\/\s*\d{1,4}$/,
];

export const DEFAULT_OCR_HEADER_FOOTER_PATTERNS: ReadonlyArray<RegExp> = [
  ...STRONG_HEADER_FOOTER_PATTERNS,
  ...WEAK_HEADER_FOOTER_PATTERNS,
];

const STRUCTURE_NOISE_OPTIONS = new WeakMap<object, OcrNoiseFilterOptions>();

/** 把 buildOcrStructure 使用的过滤配置挂到内存 structure 对象（不改变 JSON 形状）。 */
export function registerOcrNoiseOptions(structure: object, options: OcrNoiseFilterOptions): void {
  STRUCTURE_NOISE_OPTIONS.set(structure, {
    ...options,
    ...(options.watermarkBlacklist ? { watermarkBlacklist: [...options.watermarkBlacklist] } : {}),
    ...(options.watermarkPatterns ? { watermarkPatterns: [...options.watermarkPatterns] } : {}),
    ...(options.headerFooterPatterns ? { headerFooterPatterns: [...options.headerFooterPatterns] } : {}),
  });
}

export function getOcrNoiseOptions(structure: object | null | undefined): OcrNoiseFilterOptions {
  if (!structure) return {};
  return STRUCTURE_NOISE_OPTIONS.get(structure) ?? {};
}

export function isOcrDocumentStructure(
  structure: Pick<DocumentStructure, 'parserVersion' | 'blocks' | 'text' | 'pages'>,
): boolean {
  const blocks = structure.blocks ?? [];
  if (blocks.some((block) => block.locator?.source === 'ocr')) return true;
  if (blocks.length === 0 && Array.isArray(structure.pages) && structure.pages.length > 0) {
    // 兼容已持久化/手工构造的 OCR 空结构：带页标题，或正文全为 OCR 噪声行
    if (/^#\s*第\s*\d{1,4}\s*页(?:(?:\s*[（(]?(?:\/\s*)?共\s*\d{1,4}\s*页\s*[）)]?)|\s*$)/m.test(structure.text)) return true;
    const lines = structure.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 0 && lines.every((line) => isOcrNoiseLine(line))) return true;
  }
  return false;
}

/** `# 第 N 页`（可带 `（共 M 页）` / `/ 共 M 页` 后缀）→ 页号；不是页标题返回 null。 */
export function parseOcrPageHeadingLine(line: string): number | null {
  const match = /^#\s*第\s*(\d{1,4})\s*页(?:\s*[（(]?\s*(?:\/\s*)?共\s*\d{1,4}\s*页\s*[）)]?)?\s*$/.exec(line.trim());
  if (!match) return null;
  const page = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(page) && page > 0 ? page : null;
}

export function isOcrPageHeadingLine(line: string): boolean {
  return parseOcrPageHeadingLine(line) !== null;
}

export function normalizeOcrNoiseText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u200b-\u200d\ufeff]+/g, '');
}

/** 去空白与标点后的紧凑文本（用于水印整行近似判断）。 */
export function compactOcrNoiseText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function matchesPattern(line: string, normalized: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  const hitRaw = pattern.test(line);
  pattern.lastIndex = 0;
  if (hitRaw) return true;
  pattern.lastIndex = 0;
  const hitNorm = pattern.test(normalized);
  pattern.lastIndex = 0;
  return hitNorm;
}

function looksLikeContractBodyLine(line: string): boolean {
  if (/^第[一二三四五六七八九十百千零〇两0-9]+条/.test(line)) return true;
  if (/^\d+(?:\.\d+)*[.、]/.test(line)) return true;
  if (/^[一二三四五六七八九十]+[、.．]/.test(line)) return true;
  if (/^[（(][一二三四五六七八九十0-9]+[）)]/.test(line)) return true;
  if (/[。！？；;]$/.test(line)) return true;
  if (/^[甲乙丙丁双方].{0,4}(?:不得|应当|应|须|可|有权|负责|保证)/.test(line)) return true;
  if (line.length > 80) return true;
  return false;
}

function watermarkRemainder(line: string, options: OcrNoiseFilterOptions): { matched: boolean; remainder: string } {
  const compactLine = compactOcrNoiseText(line);
  const chunks: string[] = [];
  const tokens = [
    ...DEFAULT_OCR_WATERMARK_BLACKLIST,
    ...(options.watermarkBlacklist ?? []),
  ]
    .map((token) => compactOcrNoiseText(token))
    .filter((token) => token.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const token of tokens) {
    if (compactLine.includes(token)) chunks.push(token);
  }
  // 先在原始文本上收集 pattern 命中片段，再统一从 work 剥离（避免先删 token 破坏 pattern 范围）
  const normalized = normalizeOcrNoiseText(line);
  for (const pattern of [...DEFAULT_OCR_WATERMARK_PATTERNS, ...(options.watermarkPatterns ?? [])]) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    for (const candidate of [line, normalized]) {
      const re = new RegExp(pattern.source, flags);
      let match: RegExpExecArray | null;
      while ((match = re.exec(candidate)) !== null) {
        const chunk = compactOcrNoiseText(match[0]);
        if (chunk && compactLine.includes(chunk)) chunks.push(chunk);
        if (match[0].length === 0) re.lastIndex += 1;
      }
    }
  }
  let work = compactLine;
  let matched = false;
  for (const chunk of [...new Set(chunks)].sort((a, b) => b.length - a.length)) {
    if (work.includes(chunk)) {
      work = work.split(chunk).join('');
      matched = true;
    }
  }
  if (!matched) return { matched: false, remainder: work };
  // 去除常见品牌/扫描工具前后缀（仅 ASCII 品牌缩写或已知水印词缀；任意中文正文会保留下来）
  let remainder = work
    .replace(/(?:createdwith|app|scan|scanner|camscanner|adobe|microsoft|office|lens|pdf|pro|hd)/g, '')
    .replace(/(?:由|扫描|生成|提供|技术支持|导出|分享|下载|官网|软件|出品|水印|专业版|免费版|cs)/g, '');
  // 允许 1-4 位纯 ASCII/数字品牌标识（如 CS、V1）
  if (/^[a-z0-9]{1,4}$/.test(remainder)) remainder = '';
  return { matched: true, remainder };
}

/** 单行是否属于扫描 App 水印（整行近似，不误伤包含品牌词的正文/折行）。 */
export function isOcrWatermarkLine(rawLine: string, options: OcrNoiseFilterOptions = {}): boolean {
  // 候选检查前去掉尾部标点，避免“扫描全能王。”因句号保护漏滤；正文长句仍由 remainder 保护。
  const line = rawLine.trim().replace(/[。．.!！?？;；]+$/u, '').trim();
  if (!line) return false;
  if (looksLikeContractBodyLine(line)) return false;
  const maxLen = options.maxWatermarkLineLength ?? 60;
  const normalized = normalizeOcrNoiseText(line);
  if (normalized.length > maxLen) return false;
  const { matched, remainder } = watermarkRemainder(line, options);
  return matched && remainder.length === 0;
}

/**
 * 页眉页脚行判断。
 * - mode='strong'：明确页码样式 + 用户配置 headerFooterPatterns（调用方负责只用于页边）；
 * - mode='weak'：`Page N of M` / `- N -` / `N/M` 等歧义样式（需调用方配合页边+跨页同形）；
 * - mode='all'：两者都匹配（仅用于兼容旧 API / quote 判断，不用于正文中间行过滤）。
 */
export function isOcrHeaderFooterLine(
  rawLine: string,
  options: OcrNoiseFilterOptions = {},
  mode: 'strong' | 'weak' | 'all' = 'strong',
): boolean {
  const line = rawLine.trim();
  if (!line) return false;
  const normalized = normalizeOcrNoiseText(line);
  const check = (patterns: ReadonlyArray<RegExp>) => patterns.some((pattern) => matchesPattern(line, normalized, pattern));
  if (mode === 'strong' || mode === 'all') {
    if (check(STRONG_HEADER_FOOTER_PATTERNS)) return true;
    if (check(options.headerFooterPatterns ?? [])) return true;
  }
  if (mode === 'weak' || mode === 'all') {
    if (check(WEAK_HEADER_FOOTER_PATTERNS)) return true;
  }
  return false;
}

/** 无位置上下文的噪声行判断：OCR 页标题、水印、明确中文页码。 */
export function isOcrNoiseLine(rawLine: string, options: OcrNoiseFilterOptions = {}): boolean {
  const line = rawLine.trim();
  if (!line) return false;
  if (isOcrPageHeadingLine(line)) return true;
  if (isOcrWatermarkLine(line, options)) return true;
  return isOcrHeaderFooterLine(line, options, 'strong');
}

/** 确定性噪声行：页标题、水印、强页脚；quote 含任一行即视为受污染。 */
export function isOcrDeterministicNoiseLine(rawLine: string, options: OcrNoiseFilterOptions = {}): boolean {
  return isOcrNoiseLine(rawLine, options);
}

/** 歧义弱页脚行：Page N of M / - N - / N/M。 */
export function isOcrWeakHeaderFooterLine(rawLine: string, options: OcrNoiseFilterOptions = {}): boolean {
  return isOcrHeaderFooterLine(rawLine, options, 'weak');
}

export interface PreparedOcrQuote {
  quote: string;
  rejected: boolean;
  stripped: boolean;
}

/**
 * quote 黑名单/清洗：
 * - 含任一确定性噪声行（水印/# 第 N 页/强页脚）：整条拒绝（不得把水印带入结果/导出）；
 * - 纯弱页脚 quote（所有非空行都是 weak 页脚）：拒绝；
 * - 正文行 + 弱页脚行：剥离弱页脚行后再定位；无正文则拒绝。
 */
export function prepareOcrQuote(rawQuote: string, options: OcrNoiseFilterOptions = {}): PreparedOcrQuote {
  const trimmed = rawQuote.trim();
  if (!trimmed) return { quote: '', rejected: false, stripped: false };
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) return { quote: '', rejected: false, stripped: false };
  if (lines.some((line) => isOcrDeterministicNoiseLine(line, options))) {
    return { quote: '', rejected: true, stripped: true };
  }
  const weakLines = lines.filter((line) => isOcrWeakHeaderFooterLine(line, options));
  if (weakLines.length > 0) {
    const bodyLines = lines.filter((line) => !isOcrWeakHeaderFooterLine(line, options));
    if (bodyLines.length === 0) return { quote: '', rejected: true, stripped: true };
    return { quote: bodyLines.join('\n'), rejected: false, stripped: true };
  }
  return { quote: trimmed, rejected: false, stripped: false };
}

/** quote 黑名单：含确定性噪声行或整体为弱页脚噪声时拒绝。 */
export function isOcrNoiseQuote(quote: string, options: OcrNoiseFilterOptions = {}): boolean {
  return prepareOcrQuote(quote, options).rejected;
}

/** 歧义页脚跨页同形 key（数字归一为 #）。 */
export function weakHeaderFooterShape(rawLine: string): string {
  return normalizeOcrNoiseText(rawLine).replace(/\d+/g, '#');
}

/** 跨页重复页眉/页脚候选：短行、非条款/金额/日期/句子样式。 */
export function isRunningHeaderFooterCandidate(rawLine: string): boolean {
  const line = rawLine.trim();
  if (line.length < 2 || line.length > 50) return false;
  if (/^第[一二三四五六七八九十百千零〇两0-9]+条/.test(line)) return false;
  if (/^\d+(?:\.\d+)*[.、]/.test(line)) return false;
  if (/^[（(][一二三四五六七八九十0-9]+[）)]/.test(line)) return false;
  if (/^[一二三四五六七八九十]+[、.．]/.test(line)) return false;
  if (/[¥￥]\s*[\d,.]+/.test(line)) return false;
  if (/\d{4}\s*[年\-/.]\s*\d{1,2}/.test(line)) return false;
  // 带句子标点的行默认不当可重复页边行（避免误删跨页重复正文/说明句）
  if (/[。；;]/.test(line)) return false;
  // 签署/日期/金额/表单字段行即使跨页重复也可能是合法表单项，不当页眉页脚删除。
  if (/^(?:签字|签名|日期|签订日期|签署日期|金额|合计|项目名称|甲方|乙方|供应商|采购方|联系人|电话)\s*[:：]/.test(line)) return false;
  if (/(?:序号|采购内容|采购类型|采购预算|金额|数量|单价|备注|合计|税率|含税总价|不含税总价|规格型号)/.test(line)) return false;
  return true;
}

export interface RepeatedEdgeNoise {
  top: Set<string>;
  bottom: Set<string>;
}

/**
 * 跨页重复的页首/页尾行（未知扫描 App 水印、公司抬头/页脚等）。
 * 阈值要求覆盖至少 75% 有内容的页面（2 页 → 两页都要命中），降低 2 页合同误删。
 */
export function detectRepeatedEdgeNoise(
  pages: string[][],
  options: OcrNoiseFilterOptions = {},
): RepeatedEdgeNoise {
  const empty: RepeatedEdgeNoise = { top: new Set(), bottom: new Set() };
  if (options.detectRepeatedEdgeLines === false) return empty;
  const effectivePages = pages.filter((lines) => lines.length > 0);
  if (effectivePages.length < 2) return empty;

  const edgeWindow = 2;
  const threshold = Math.max(2, Math.ceil(effectivePages.length * 0.75));
  const countEdge = (edge: 'top' | 'bottom') => {
    const counts = new Map<string, { pages: number; lastPage: number }>();
    effectivePages.forEach((lines, pageIndex) => {
      const slice = edge === 'top'
        ? lines.slice(0, edgeWindow)
        : lines.slice(Math.max(0, lines.length - edgeWindow));
      const seenOnPage = new Set<string>();
      for (const raw of slice) {
        if (!isRunningHeaderFooterCandidate(raw)) continue;
        const norm = normalizeOcrNoiseText(raw);
        if (!norm || seenOnPage.has(norm)) continue;
        seenOnPage.add(norm);
        const prev = counts.get(norm);
        counts.set(norm, {
          pages: (prev?.pages ?? 0) + 1,
          lastPage: pageIndex,
        });
      }
    });
    const out = new Set<string>();
    for (const [norm, entry] of counts) {
      if (entry.pages >= threshold) out.add(norm);
    }
    return out;
  };

  return { top: countEdge('top'), bottom: countEdge('bottom') };
}

/** 判断某行在页内位置是否命中重复页眉/页脚集合。 */
export function isRepeatedEdgeLine(
  rawLine: string,
  indexInFilteredPage: number,
  filteredPageLineCount: number,
  repeated: RepeatedEdgeNoise,
): boolean {
  const norm = normalizeOcrNoiseText(rawLine);
  if (!norm) return false;
  if (indexInFilteredPage < 2 && repeated.top.has(norm)) return true;
  if (indexInFilteredPage >= Math.max(0, filteredPageLineCount - 2) && repeated.bottom.has(norm)) return true;
  return false;
}
