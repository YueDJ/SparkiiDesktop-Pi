/**
 * OCR 噪声行识别：扫描 App 水印、页眉页脚、页级 markdown 标题。
 *
 * 设计目标：
 * - 规则可配置（watermarkBlacklist / watermarkPatterns / headerFooterPatterns），默认覆盖常见扫描 App；
 * - 短行品牌词 + 行级页眉页脚模式 + 页边重复行（跨页首尾重复）三类；不按“关键词全文替换”，
 *   避免误伤合同正文；
 * - 同一份判断同时服务于 structure 构建（过滤 blocks/clauses）、signatureTailAnchor 与
 *   evidence recheck（quote 黑名单兜底）。
 */

export interface OcrNoiseFilterOptions {
  /** 额外水印/页眉页脚黑名单词（NFKC + 去空白后做包含匹配） */
  watermarkBlacklist?: string[];
  /** 额外水印正则（逐行匹配） */
  watermarkPatterns?: RegExp[];
  /** 额外页眉页脚正则（逐行匹配） */
  headerFooterPatterns?: RegExp[];
  /** 内置短行水印判断的最大行长（默认 60；超长正文行不会被品牌词误杀） */
  maxWatermarkLineLength?: number;
  /** 是否启用跨页首尾重复行识别（默认开启） */
  detectRepeatedEdgeLines?: boolean;
}

export const DEFAULT_OCR_WATERMARK_BLACKLIST: ReadonlyArray<string> = [
  '扫描全能王',
  '全能扫描王',
  '夸克扫描王',
  '扫描王',
  '3亿人都在用的扫描App',
  'CamScanner',
  'Cam Scanner',
  'Adobe Scan',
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

export const DEFAULT_OCR_HEADER_FOOTER_PATTERNS: ReadonlyArray<RegExp> = [
  /^第\s*\d{1,4}\s*页(?:\s*[，,、/]?\s*共\s*\d{1,4}\s*页)?$/,
  /^第\s*\d{1,4}\s*页\s*[（(]?\s*共\s*\d{1,4}\s*页\s*[）)]?$/,
  /^共\s*\d{1,4}\s*页\s*第\s*\d{1,4}\s*页$/,
  /^(?:page|p\.?)\s*\d{1,4}(?:\s*(?:\/|of)\s*\d{1,4})?$/i,
  /^[-—–_~·•]\s*\d{1,4}\s*[-—–_~·•]$/,
  /^\d{1,4}\s*\/\s*\d{1,4}$/,
];

export function isOcrPageHeadingLine(line: string): boolean {
  return /^#\s*第\s*\d{1,4}\s*页\s*$/.test(line.trim());
}

export function normalizeOcrNoiseText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u200b-\u200d\ufeff]+/g, '');
}

function looksLikeContractBodyLine(line: string): boolean {
  if (/^第[一二三四五六七八九十百千零〇两0-9]+条/.test(line)) return true;
  if (/^\d+(?:\.\d+)*[.、]/.test(line)) return true;
  if (/^[一二三四五六七八九十]+[、.．]/.test(line)) return true;
  if (/^[（(][一二三四五六七八九十0-9]+[）)]/.test(line)) return true;
  if (/[。！？；;]$/.test(line) && line.length > 12) return true;
  return false;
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

/** 单行是否属于水印/页眉/页脚/页标题（quote 兜底也用此函数）。 */
export function isOcrNoiseLine(rawLine: string, options: OcrNoiseFilterOptions = {}): boolean {
  const line = rawLine.trim();
  if (!line) return false;
  if (isOcrPageHeadingLine(line)) return true;

  const normalized = normalizeOcrNoiseText(line);
  const maxBuiltinLength = options.maxWatermarkLineLength ?? 60;

  for (const pattern of DEFAULT_OCR_HEADER_FOOTER_PATTERNS) {
    if (matchesPattern(line, normalized, pattern)) return true;
  }
  for (const pattern of options.headerFooterPatterns ?? []) {
    if (matchesPattern(line, normalized, pattern)) return true;
  }

  if (!looksLikeContractBodyLine(line)) {
    for (const token of DEFAULT_OCR_WATERMARK_BLACKLIST) {
      const normToken = normalizeOcrNoiseText(token);
      if (!normToken) continue;
      if (normalized.includes(normToken) && normalized.length <= maxBuiltinLength) return true;
    }
    for (const pattern of DEFAULT_OCR_WATERMARK_PATTERNS) {
      if (normalized.length <= maxBuiltinLength && matchesPattern(line, normalized, pattern)) return true;
    }
  }

  // 用户配置黑名单：不做短行限制（由配置方负责精确性）。
  for (const token of options.watermarkBlacklist ?? []) {
    const normToken = normalizeOcrNoiseText(token);
    if (normToken && normalized.includes(normToken)) return true;
  }
  for (const pattern of options.watermarkPatterns ?? []) {
    if (matchesPattern(line, normalized, pattern)) return true;
  }

  return false;
}

/** 多行 quote 中任一非空行命中噪声黑名单即视为噪声引用（不写进审核结果/导出）。 */
export function isOcrNoiseQuote(quote: string, options: OcrNoiseFilterOptions = {}): boolean {
  const trimmed = quote.trim();
  if (!trimmed) return false;
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  return lines.some((line) => isOcrNoiseLine(line, options));
}

/** 跨页重复页眉/页脚候选：短行、非条款/金额/日期样式。 */
export function isRunningHeaderFooterCandidate(rawLine: string): boolean {
  const line = rawLine.trim();
  if (line.length < 2 || line.length > 50) return false;
  if (/^第[一二三四五六七八九十百千零〇两0-9]+条/.test(line)) return false;
  if (/^\d+(?:\.\d+)*[.、]/.test(line)) return false;
  if (/^[（(][一二三四五六七八九十0-9]+[）)]/.test(line)) return false;
  if (/^[一二三四五六七八九十]+[、.．]/.test(line)) return false;
  if (/[¥￥]\s*[\d,.]+/.test(line)) return false;
  if (/\d{4}\s*[年\-/.]\s*\d{1,2}/.test(line)) return false;
  if (/[。；;]/.test(line) && line.length > 20) return false;
  return true;
}

export interface RepeatedEdgeNoise {
  top: Set<string>;
  bottom: Set<string>;
}

/**
 * 跨页重复的页首/页尾行（未知扫描 App 水印、公司抬头/页脚等）。
 * pages 为每页已通过 isOcrNoiseLine 过滤后的行文本（按出现顺序）。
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
    const threshold = Math.max(2, Math.ceil(effectivePages.length / 2));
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
