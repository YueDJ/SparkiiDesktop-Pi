import type { DocumentBlock, DocumentStructure, PdfTextItem } from '@sparkii/connectors';
import type { Anchor } from '../../../shared/contract-review/domain.js';

export interface PreviewFocusInput {
  /** 二选一：quote 文本匹配（所有类型支持）。 */
  quote?: string;
  /** 二选一：offset/anchor（charStart/charEnd 相对 structure.text）。 */
  anchor?: Anchor;
  charStart?: number;
  charEnd?: number;
  page?: number;
  paragraph?: number;
  clauseNo?: string;
  /** 高亮样式：默认琥珀（review），已采纳改法用绿色（accepted）。 */
  tone?: 'review' | 'accepted';
}

export type PreviewFocusStatus = 'located' | 'ambiguous' | 'not_found' | 'unsupported';

export interface PreviewFocusResult {
  status: PreviewFocusStatus;
  /** 多匹配/模糊/未命中时 true（上层可据此置 needsConfirm；不等于需法务）。 */
  uncertain: boolean;
  /** 与 uncertain 同值的显式标记，便于 W4/W6 直接消费。 */
  needsConfirm: boolean;
  highlighted: boolean;
  /** 只有页级锚点（无文本层/无 bbox）：已跳页但未伪造文本高亮。 */
  pageOnly: boolean;
  matchCount: number;
  page?: number;
  blockId?: string;
  charStart?: number;
  charEnd?: number;
  quote?: string;
  reason?: string;
}

export interface DocumentPreviewHandle {
  focusAnchor(target: PreviewFocusInput): PreviewFocusResult;
  clearFocus(): void;
}

interface ResolvedTarget {
  quote?: string;
  charStart?: number;
  charEnd?: number;
  page?: number;
  paragraph?: number;
  clauseNo?: string;
  tone: 'review' | 'accepted';
  hasTarget: boolean;
}

const HIGHLIGHT_TESTID = 'doc-highlight';
const WHITESPACE_RE = /[\s\u200b-\u200d\ufeff]/;

function resolveTarget(target: PreviewFocusInput, structure?: DocumentStructure): ResolvedTarget {
  const anchor = target.anchor;
  let charStart = target.charStart ?? anchor?.charStart;
  let charEnd = target.charEnd ?? anchor?.charEnd;
  let quote = typeof target.quote === 'string' ? target.quote : undefined;
  const page = target.page ?? anchor?.page;
  const paragraph = target.paragraph ?? anchor?.paragraph;
  const clauseNo = target.clauseNo ?? anchor?.clauseNo;
  if ((!quote || quote.length === 0) && structure && charStart !== undefined && charEnd !== undefined) {
    if (charStart >= 0 && charEnd >= charStart && charEnd <= structure.text.length) {
      quote = structure.text.slice(charStart, charEnd);
    }
  }
  if (charStart === undefined && quote && structure) {
    const mapped = mapQuoteInStructureText(structure.text, quote);
    if (mapped) {
      charStart = mapped.charStart;
      charEnd = mapped.charEnd;
    }
  }
  const hasTarget = Boolean((quote && quote.trim().length > 0) || (charStart !== undefined && charEnd !== undefined && charEnd > charStart) || page !== undefined);
  return {
    quote,
    charStart,
    charEnd,
    page,
    paragraph,
    clauseNo,
    tone: target.tone === 'accepted' ? 'accepted' : 'review',
    hasTarget,
  };
}

/**
 * NFKC + 去空白归一化；保留到原始字符串 UTF-16 offset 的映射，用于 DOM Range 高亮。
 */
export function buildNormalizedText(raw: string): {
  normalized: string;
  rawStarts: number[];
  rawEnds: number[];
} {
  let normalized = '';
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];
  let rawIndex = 0;
  for (const ch of raw) {
    const len = ch.length;
    if (!WHITESPACE_RE.test(ch)) {
      const norm = ch.normalize('NFKC');
      for (const n of norm) {
        for (let i = 0; i < n.length; i += 1) {
          const unit = n[i]!;
          if (WHITESPACE_RE.test(unit)) continue;
          normalized += unit;
          rawStarts.push(rawIndex);
          rawEnds.push(rawIndex + len);
        }
      }
    }
    rawIndex += len;
  }
  return { normalized, rawStarts, rawEnds };
}

export function normalizeMatchText(raw: string): string {
  return buildNormalizedText(raw).normalized;
}

function occurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const out: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    out.push(at);
    from = at + Math.max(1, needle.length);
  }
  return out;
}

function mapQuoteInStructureText(
  text: string,
  quote: string,
): { charStart: number; charEnd: number; count: number } | null {
  const needle = normalizeMatchText(quote);
  if (!needle) return null;
  const built = buildNormalizedText(text);
  const hits = occurrences(built.normalized, needle);
  if (hits.length === 0) return null;
  const idx = hits[0]!;
  const start = built.rawStarts[idx] ?? 0;
  const end = built.rawEnds[idx + needle.length - 1] ?? start;
  return { charStart: start, charEnd: end, count: hits.length };
}

function toneStyle(tone: 'review' | 'accepted'): { background: string; borderBottom: string } {
  return tone === 'accepted'
    ? { background: '#BBF7D0', borderBottom: '2px solid #15803D' }
    : { background: '#FDE68A', borderBottom: '2px solid #B45309' };
}

function styleMark(mark: HTMLElement, tone: 'review' | 'accepted'): void {
  mark.setAttribute('data-testid', HIGHLIGHT_TESTID);
  mark.setAttribute('data-tone', tone);
  mark.className = `contract-doc-highlight contract-doc-highlight--${tone}`;
  const style = toneStyle(tone);
  mark.style.background = style.background;
  mark.style.borderBottom = style.borderBottom;
  mark.style.color = 'inherit';
  mark.style.padding = '0';
  mark.style.borderRadius = '2px';
  mark.style.mixBlendMode = 'multiply';
}

export function clearPreviewHighlights(root: ParentNode): void {
  const marks = Array.from(root.querySelectorAll(`[data-testid="${HIGHLIGHT_TESTID}"]`));
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize?.();
  }
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

interface CollectedText {
  raw: string;
  segments: TextSegment[];
  normalized: string;
  rawStarts: number[];
  rawEnds: number[];
}

const EXCLUDED_CLASS_RE = /(?:footnotereference|footnotetext|endnotereference|endnotetext|footnotes|endnotes)/i;

function collectTextSegments(
  root: Node,
  options: { stripFootnote?: boolean; stripDeleted?: boolean } = {},
): CollectedText {
  const stripFootnote = options.stripFootnote ?? true;
  const stripDeleted = options.stripDeleted ?? true;
  const segments: TextSegment[] = [];
  let raw = '';
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const textNode = node as Text;
      const value = textNode.data ?? '';
      if (!value) return;
      segments.push({ node: textNode, start: raw.length, end: raw.length + value.length });
      raw += value;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === 'style' || tag === 'script' || tag === 'noscript') return;
    if (stripFootnote && tag === 'sup') return;
    if (stripDeleted && tag === 'del') return;
    if (tag === 'header' || tag === 'footer') return;
    const className = typeof el.className === 'string' ? el.className : '';
    if (stripFootnote && className && EXCLUDED_CLASS_RE.test(className)) return;
    for (const child of Array.from(el.childNodes)) walk(child);
  };
  walk(root);
  const mapped = buildNormalizedText(raw);
  return { raw, segments, ...mapped };
}

function piecesForRawRange(segments: TextSegment[], rawStart: number, rawEnd: number): Array<{ node: Text; start: number; end: number }> {
  const pieces: Array<{ node: Text; start: number; end: number }> = [];
  for (const seg of segments) {
    const start = Math.max(rawStart, seg.start);
    const end = Math.min(rawEnd, seg.end);
    if (start >= end) continue;
    pieces.push({ node: seg.node, start: start - seg.start, end: end - seg.start });
  }
  return pieces;
}

function wrapRawRange(
  segments: TextSegment[],
  rawStart: number,
  rawEnd: number,
  tone: 'review' | 'accepted',
): HTMLElement[] {
  const pieces = piecesForRawRange(segments, rawStart, rawEnd);
  const marks: HTMLElement[] = [];
  for (const piece of pieces) {
    upwrapPiece(piece, tone, marks);
  }
  return marks;
}

function upwrapPiece(
  piece: { node: Text; start: number; end: number },
  tone: 'review' | 'accepted',
  marks: HTMLElement[],
): void {
  const doc = piece.node.ownerDocument;
  if (!doc) return;
  const parent = piece.node.parentNode;
  if (!parent) return;
  let target = piece.node;
  if (piece.start > 0) target = target.splitText(piece.start);
  const length = piece.end - piece.start;
  if (length < target.length) target.splitText(length);
  const mark = doc.createElement('mark');
  styleMark(mark, tone);
  parent.insertBefore(mark, target);
  mark.appendChild(target);
  marks.push(mark);
}

function scrollIntoViewIfPossible(el: Element | null | undefined): void {
  const target = el as (Element & { scrollIntoView?: (opts?: ScrollIntoViewOptions) => void }) | null;
  if (target && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: 'center' });
  }
}

function makeResult(partial: Partial<PreviewFocusResult> & { status: PreviewFocusStatus }): PreviewFocusResult {
  const uncertain = partial.uncertain ?? partial.status !== 'located';
  return {
    highlighted: false,
    pageOnly: false,
    matchCount: 0,
    ...partial,
    uncertain,
    needsConfirm: uncertain,
  };
}

function markPlainText(block: DocumentBlock): string {
  return block.text
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

function findStructureBlockForText(
  structure: DocumentStructure | undefined,
  normalizedQuote: string,
  normalizedCandidate: string,
  clauseNo?: string,
): DocumentBlock | undefined {
  if (!structure) return undefined;
  const blocks = structure.blocks.filter((block) => block.kind !== 'table');
  const withClause = clauseNo ? blocks.filter((block) => block.clauseNo === clauseNo) : blocks;
  const pool = withClause.length > 0 ? withClause : blocks;
  const exact = pool.find((block) => normalizeMatchText(markPlainText(block)) === normalizedCandidate);
  if (exact) return exact;
  return pool.find((block) => normalizeMatchText(markPlainText(block)).includes(normalizedQuote));
}

interface DocxCandidate {
  el: Element;
  norm: string;
  collected: CollectedText;
}

function isExcludedCandidate(el: Element, article: Element): boolean {
  let cur: Element | null = el;
  while (cur && cur !== article.parentElement) {
    const tag = cur.tagName.toLowerCase();
    if (tag === 'header' || tag === 'footer') return true;
    const className = typeof cur.className === 'string' ? cur.className : '';
    if (className && EXCLUDED_CLASS_RE.test(className)) return true;
    if (cur === article) break;
    cur = cur.parentElement;
  }
  return false;
}

function docxCandidates(article: Element): DocxCandidate[] {
  const els = Array.from(article.querySelectorAll('p, li, table tr'));
  const candidates: DocxCandidate[] = [];
  for (const el of els) {
    if (isExcludedCandidate(el, article)) continue;
    const collected = collectTextSegments(el);
    if (!collected.normalized) continue;
    candidates.push({ el, norm: collected.normalized, collected });
  }
  return candidates;
}

function quoteResultFromCandidate(
  candidate: DocxCandidate,
  quoteNorm: string,
  resolved: ResolvedTarget,
  structure: DocumentStructure | undefined,
  normalizedCandidate: string,
  matchCount: number,
): PreviewFocusResult {
  const collected = collectTextSegments(candidate.el);
  const hits = occurrences(collected.normalized, quoteNorm);
  if (hits.length !== 1) {
    return makeResult({
      status: 'ambiguous',
      uncertain: true,
      matchCount: hits.length || matchCount,
      quote: resolved.quote,
      reason: 'multiple_matches',
      blockId: undefined,
    });
  }
  const idx = hits[0]!;
  const rawStart = collected.rawStarts[idx] ?? 0;
  const rawEnd = collected.rawEnds[idx + quoteNorm.length - 1] ?? rawStart;
  const marks = wrapRawRange(collected.segments, rawStart, rawEnd, resolved.tone);
  scrollIntoViewIfPossible(marks[0] ?? candidate.el);
  const block = findStructureBlockForText(structure, quoteNorm, normalizedCandidate, resolved.clauseNo);
  return makeResult({
    status: 'located',
    uncertain: false,
    highlighted: marks.length > 0,
    matchCount: 1,
    page: resolved.page ?? 1,
    blockId: block?.id,
    charStart: resolved.charStart ?? block?.charStart,
    charEnd: resolved.charEnd ?? block?.charEnd,
    quote: resolved.quote,
  });
}

/** docx-preview DOM 定位：正文 article 内按规范化文本唯一匹配（非序号）；排除页眉/页脚/脚注/sup/del。 */
export function focusDocxDom(
  root: HTMLElement,
  target: PreviewFocusInput,
  structure?: DocumentStructure,
): PreviewFocusResult {
  clearPreviewHighlights(root);
  const resolved = resolveTarget(target, structure);
  if (!resolved.hasTarget) {
    return makeResult({ status: 'not_found', uncertain: true, reason: 'no_anchor' });
  }
  const article = root.querySelector('article');
  if (!article) {
    return makeResult({ status: 'not_found', uncertain: true, reason: 'no_article', page: resolved.page });
  }
  const quoteNorm = normalizeMatchText(resolved.quote ?? '');
  if (!quoteNorm) {
    return makeResult({ status: 'not_found', uncertain: true, reason: 'empty_quote', page: resolved.page ?? 1 });
  }

  const candidates = docxCandidates(article);
  const exact = candidates.filter((candidate) => candidate.norm === quoteNorm);
  const matches = exact.length > 0 ? exact : candidates.filter((candidate) => candidate.norm.includes(quoteNorm));
  // 表格 tr 与 td p 同时命中时，优先最内层（单元格内 p）候选。
  let leaf = matches.filter(
    (candidate) => !matches.some((other) => other !== candidate && candidate.el.contains(other.el)),
  );
  if (leaf.length > 1 && resolved.clauseNo) {
    const clauseNorm = normalizeMatchText(resolved.clauseNo);
    const narrowed = leaf.filter((candidate) => candidate.norm.includes(clauseNorm));
    if (narrowed.length > 0) leaf = narrowed;
  }
  if (leaf.length > 1 && structure) {
    const blockIds = new Set<string>();
    for (const candidate of leaf) {
      const block = findStructureBlockForText(structure, quoteNorm, candidate.norm, resolved.clauseNo);
      if (block) blockIds.add(block.id);
    }
    if (blockIds.size === 1) {
      const only = [...blockIds][0]!;
      const narrowed = leaf.filter((candidate) => {
        const block = findStructureBlockForText(structure, quoteNorm, candidate.norm, resolved.clauseNo);
        return block?.id === only;
      });
      if (narrowed.length > 0) leaf = narrowed;
    }
  }

  if (leaf.length === 1) {
    return quoteResultFromCandidate(leaf[0]!, quoteNorm, resolved, structure, leaf[0]!.norm, 1);
  }
  if (leaf.length > 1) {
    scrollIntoViewIfPossible(leaf[0]?.el);
    return makeResult({
      status: 'ambiguous',
      uncertain: true,
      matchCount: leaf.length,
      page: resolved.page ?? 1,
      quote: resolved.quote,
      reason: 'multiple_matches',
    });
  }

  // 块匹配失败：退化为正文全局文本节点唯一匹配（仍排除 header/footer/sup/del）。
  const articleText = collectTextSegments(article);
  const hits = occurrences(articleText.normalized, quoteNorm);
  if (hits.length === 1) {
    const idx = hits[0]!;
    const rawStart = articleText.rawStarts[idx] ?? 0;
    const rawEnd = articleText.rawEnds[idx + quoteNorm.length - 1] ?? rawStart;
    const marks = wrapRawRange(articleText.segments, rawStart, rawEnd, resolved.tone);
    scrollIntoViewIfPossible(marks[0] ?? article);
    const block = findStructureBlockForText(structure, quoteNorm, quoteNorm, resolved.clauseNo);
    return makeResult({
      status: 'located',
      uncertain: false,
      highlighted: marks.length > 0,
      matchCount: 1,
      page: resolved.page ?? 1,
      blockId: block?.id,
      charStart: resolved.charStart ?? block?.charStart,
      charEnd: resolved.charEnd ?? block?.charEnd,
      quote: resolved.quote,
    });
  }
  if (hits.length > 1) {
    return makeResult({
      status: 'ambiguous',
      uncertain: true,
      matchCount: hits.length,
      page: resolved.page ?? 1,
      quote: resolved.quote,
      reason: 'multiple_matches',
    });
  }
  return makeResult({
    status: 'not_found',
    uncertain: true,
    matchCount: 0,
    page: resolved.page,
    quote: resolved.quote,
    reason: 'no_match',
  });
}

/** txt/md：按渲染文本（优先 structure.text）匹配/offset 高亮。 */
export function focusTxtDom(
  root: HTMLElement,
  target: PreviewFocusInput,
  structure?: DocumentStructure,
): PreviewFocusResult {
  clearPreviewHighlights(root);
  const resolved = resolveTarget(target, structure);
  if (!resolved.hasTarget) {
    return makeResult({ status: 'not_found', uncertain: true, reason: 'no_anchor' });
  }
  const collected = collectTextSegments(root, { stripFootnote: false, stripDeleted: false });
  if (!collected.raw && !collected.normalized) {
    return makeResult({ status: 'not_found', uncertain: true, reason: 'empty_text' });
  }
  const explicitOffset = resolved.charStart !== undefined
    && resolved.charEnd !== undefined
    && resolved.charEnd > resolved.charStart
    && resolved.charEnd <= collected.raw.length
    && !target.quote;
  if (explicitOffset) {
    const start = resolved.charStart!;
    const end = resolved.charEnd!;
    const marks = wrapRawRange(collected.segments, start, end, resolved.tone);
    scrollIntoViewIfPossible(marks[0] ?? root);
    return makeResult({
      status: 'located',
      uncertain: false,
      highlighted: marks.length > 0,
      matchCount: 1,
      page: resolved.page ?? 1,
      charStart: start,
      charEnd: end,
      quote: resolved.quote ?? collected.raw.slice(start, end),
    });
  }
  const quoteNorm = normalizeMatchText(resolved.quote ?? '');
  if (!quoteNorm) {
    return makeResult({ status: 'not_found', uncertain: true, reason: 'empty_quote', page: resolved.page ?? 1 });
  }
  const hits = occurrences(collected.normalized, quoteNorm);
  if (hits.length === 1) {
    const idx = hits[0]!;
    const rawStart = collected.rawStarts[idx] ?? 0;
    const rawEnd = collected.rawEnds[idx + quoteNorm.length - 1] ?? rawStart;
    const marks = wrapRawRange(collected.segments, rawStart, rawEnd, resolved.tone);
    scrollIntoViewIfPossible(marks[0] ?? root);
    return makeResult({
      status: 'located',
      uncertain: false,
      highlighted: marks.length > 0,
      matchCount: 1,
      page: resolved.page ?? 1,
      charStart: resolved.charStart ?? rawStart,
      charEnd: resolved.charEnd ?? rawEnd,
      quote: resolved.quote,
    });
  }
  if (hits.length > 1) {
    return makeResult({
      status: 'ambiguous',
      uncertain: true,
      matchCount: hits.length,
      page: resolved.page ?? 1,
      quote: resolved.quote,
      reason: 'multiple_matches',
    });
  }
  return makeResult({
    status: 'not_found',
    uncertain: true,
    matchCount: 0,
    page: resolved.page,
    quote: resolved.quote,
    reason: 'no_match',
  });
}

function pageForOffset(structure: DocumentStructure | undefined, charStart: number | undefined): number | undefined {
  if (!structure || charStart === undefined) return undefined;
  const page = structure.pages?.find((item) => charStart >= item.charStart && charStart < item.charEnd);
  if (page) return page.page;
  const block = structure.blocks.find((item) => charStart >= item.charStart && charStart < item.charEnd);
  return block?.page;
}

function pdfTextItemsWithin(_root: HTMLElement, pageWrappers: Element[]): Array<{ page: number; wrapper: Element; collected: CollectedText }> {
  return pageWrappers.map((wrapper) => ({
    page: Number(wrapper.getAttribute('data-pdf-page-wrap') ?? wrapper.getAttribute('data-pdf-page') ?? '0'),
    wrapper,
    collected: collectTextSegments(wrapper),
  }));
}

/** PDF 文本层/页级定位：按页锚点跳页；quote 唯一命中 span 范围高亮；无文本层只跳页（不伪造 bbox）。 */
export function focusPdfDom(
  root: HTMLElement,
  target: PreviewFocusInput,
  structure?: DocumentStructure,
): PreviewFocusResult {
  clearPreviewHighlights(root);
  const resolved = resolveTarget(target, structure);
  if (!resolved.hasTarget) {
    return makeResult({ status: 'not_found', uncertain: true, reason: 'no_anchor' });
  }
  let page = resolved.page ?? pageForOffset(structure, resolved.charStart);
  const allWrappers = Array.from(root.querySelectorAll('[data-pdf-page-wrap]'));
  if (allWrappers.length === 0) {
    return makeResult({ status: 'not_found', uncertain: true, reason: 'no_pdf_pages', page });
  }
  const quoteNorm = normalizeMatchText(resolved.quote ?? '');

  if (page === undefined && quoteNorm && structure) {
    // 用 structure.blocks/pages 的文本范围推断唯一页。
    const pagesWithQuote = new Set<number>();
    for (const item of structure.pages ?? []) {
      const text = structure.text.slice(item.charStart, item.charEnd);
      if (normalizeMatchText(text).includes(quoteNorm)) pagesWithQuote.add(item.page);
    }
    if (pagesWithQuote.size === 1) page = [...pagesWithQuote][0];
  }

  const wrappers = page !== undefined
    ? allWrappers.filter((w) => Number(w.getAttribute('data-pdf-page-wrap') ?? w.getAttribute('data-pdf-page')) === page)
    : allWrappers;
  if (wrappers.length === 0 && page !== undefined) {
    return makeResult({ status: 'not_found', uncertain: true, page, quote: resolved.quote, reason: 'page_not_rendered' });
  }

  if (!quoteNorm) {
    if (page !== undefined && wrappers.length === 1) {
      scrollIntoViewIfPossible(wrappers[0]!);
      return makeResult({
        status: 'located',
        uncertain: false,
        highlighted: false,
        pageOnly: true,
        matchCount: 1,
        page,
        charStart: resolved.charStart,
        charEnd: resolved.charEnd,
        reason: 'page_anchor',
      });
    }
    return makeResult({ status: 'not_found', uncertain: true, page, reason: 'no_quote' });
  }

  const pageTexts = pdfTextItemsWithin(root, wrappers);
  const allHits: Array<{ page: number; wrapper: Element; collected: CollectedText; index: number }> = [];
  for (const item of pageTexts) {
    for (const hit of occurrences(item.collected.normalized, quoteNorm)) {
      allHits.push({ ...item, index: hit });
    }
  }

  if (allHits.length === 1) {
    const hit = allHits[0]!;
    const rawStart = hit.collected.rawStarts[hit.index] ?? 0;
    const rawEnd = hit.collected.rawEnds[hit.index + quoteNorm.length - 1] ?? rawStart;
    const marks = wrapRawRange(hit.collected.segments, rawStart, rawEnd, resolved.tone);
    scrollIntoViewIfPossible(hit.wrapper);
    return makeResult({
      status: 'located',
      uncertain: false,
      highlighted: marks.length > 0,
      pageOnly: false,
      matchCount: 1,
      page: hit.page,
      charStart: resolved.charStart,
      charEnd: resolved.charEnd,
      quote: resolved.quote,
    });
  }
  if (allHits.length > 1) {
    if (page !== undefined) scrollIntoViewIfPossible(allHits[0]?.wrapper);
    return makeResult({
      status: 'ambiguous',
      uncertain: true,
      matchCount: allHits.length,
      page: page ?? allHits[0]?.page,
      quote: resolved.quote,
      reason: 'multiple_matches',
    });
  }

  const hasTextLayer = pageTexts.some((item) => item.collected.normalized.length > 0);
  if (page !== undefined && !hasTextLayer && wrappers.length === 1) {
    scrollIntoViewIfPossible(wrappers[0]!);
    return makeResult({
      status: 'located',
      uncertain: false,
      highlighted: false,
      pageOnly: true,
      matchCount: 1,
      page,
      charStart: resolved.charStart,
      charEnd: resolved.charEnd,
      quote: resolved.quote,
      reason: 'no_text_layer',
    });
  }
  if (page !== undefined && wrappers.length === 1) {
    scrollIntoViewIfPossible(wrappers[0]!);
  }
  return makeResult({
    status: 'not_found',
    uncertain: true,
    matchCount: 0,
    page,
    quote: resolved.quote,
    reason: 'no_match',
  });
}

export function unsupportedFocusResult(kindLabel: string): PreviewFocusResult {
  return makeResult({
    status: 'unsupported',
    uncertain: true,
    matchCount: 0,
    reason: `preview_${kindLabel}_unsupported`,
  });
}

// ---------------------------------------------------------------------------
// PDF text layer geometry（与 pdf.js Util.transform 同一矩阵语义）
// ---------------------------------------------------------------------------

export interface PdfViewportLike {
  width: number;
  height: number;
  scale: number;
  transform: number[];
}

export interface PdfTextLayerSpan {
  page: number;
  itemIndex: number;
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  fontSize: number;
  angle: number;
}

function multiplyTransform(m1: number[], m2: number[]): number[] {
  return [
    m1[0]! * m2[0]! + m1[2]! * m2[1]!,
    m1[1]! * m2[0]! + m1[3]! * m2[1]!,
    m1[0]! * m2[2]! + m1[2]! * m2[3]!,
    m1[1]! * m2[2]! + m1[3]! * m2[3]!,
    m1[0]! * m2[4]! + m1[2]! * m2[5]! + m1[4]!,
    m1[1]! * m2[4]! + m1[3]! * m2[5]! + m1[5]!,
  ];
}

export function computePdfTextLayerSpan(
  item: PdfTextItem,
  viewport: PdfViewportLike,
  page: number,
): PdfTextLayerSpan {
  const tx = multiplyTransform(viewport.transform, item.transform);
  const fontSize = Math.hypot(tx[2]!, tx[3]!) || item.height * viewport.scale || 12 * viewport.scale;
  const left = tx[4]!;
  const top = tx[5]! - fontSize;
  const width = Math.max(item.width * viewport.scale, 0);
  const angle = Math.atan2(tx[1]!, tx[0]!);
  return {
    page,
    itemIndex: item.itemIndex,
    text: item.str,
    left,
    top,
    width,
    height: fontSize,
    fontSize,
    angle,
  };
}
