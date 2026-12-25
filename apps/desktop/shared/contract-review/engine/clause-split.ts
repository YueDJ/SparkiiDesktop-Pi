/**
 * 条款切分（纯函数）：
 * - 中文条号 `第X条`、数字条号 `1.`/`1、`、中文枚举 `一、`、括号枚举 `（一）`；
 * - 子条号 `1.1` 不另起顶层条款；
 * - 无法识别时按段落兜底（clauseNo 可空）；稳定 id 由 offset 决定。
 */
import type { DocumentBlock, DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import { isOcrDocumentStructure } from '../../../../../packages/connectors/src/document/ocr-noise.js';
import type { EngineClause } from './types.js';

const ARTICLE_RE = /^第[一二三四五六七八九十百千零〇两0-9]+条(?:\s|$|[：:、.．])/;
const NUMERIC_RE = /^(\d+(?:\.\d+)*)[.、]\s*/;
const CN_ENUM_RE = /^[一二三四五六七八九十]+[、.．]\s*/;
const BRACKET_RE = /^[（(][一二三四五六七八九十0-9]+[）)]\s*/;

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function chineseNumber(text: string): number | null {
  if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
  let section = 0;
  let number = 0;
  let seen = false;
  for (const ch of text) {
    if (ch in CN_DIGITS) {
      number = CN_DIGITS[ch]!;
      seen = true;
    } else if (ch === '十') {
      section += (number || 1) * 10;
      number = 0;
      seen = true;
    } else if (ch === '百') {
      section += (number || 1) * 100;
      number = 0;
      seen = true;
    } else if (ch === '千') {
      section += (number || 1) * 1000;
      number = 0;
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? section + number : null;
}

/** 提取 clauseNo 的数字编号（模板 clause_no 对齐用）。 */
export function parseClauseNumber(clauseNo: string | undefined): number | null {
  if (!clauseNo) return null;
  const text = clauseNo.trim();
  const article = /^第([一二三四五六七八九十百千零〇两0-9]+)条/.exec(text);
  if (article) return chineseNumber(article[1]!);
  const numeric = /^(\d+)/.exec(text);
  if (numeric) return Number.parseInt(numeric[1]!, 10);
  const bracket = /^[（(]([一二三四五六七八九十百千零〇两0-9]+)[）)]/.exec(text);
  if (bracket) return chineseNumber(bracket[1]!);
  const cn = /^([一二三四五六七八九十百千零〇两]+)[、.．]/.exec(text);
  if (cn) return chineseNumber(cn[1]!);
  return null;
}

type ClauseKind = 'article' | 'numeric' | 'cn' | 'bracket' | 'fallback';

interface DraftClause {
  kind: ClauseKind;
  clauseNo?: string;
  heading?: string;
  start: number;
  end: number;
  blocks: DocumentBlock[];
}

function normalizeBlocks(structure: DocumentStructure): DocumentBlock[] {
  const blocks = Array.isArray(structure.blocks) ? structure.blocks : [];
  const usable = blocks
    .filter((b) => b.kind !== 'pageBreak' && typeof b.text === 'string' && b.text.trim().length > 0)
    .map((b) => ({
      ...b,
      charStart: Math.max(0, Math.min(structure.text.length, b.charStart)),
      charEnd: Math.max(0, Math.min(structure.text.length, b.charEnd)),
    }))
    .filter((b) => b.charEnd > b.charStart);
  if (usable.length > 0) return usable;
  // 结构化构建结果（OCR/PDF）显式声明了 pages 且 blocks 为空：
  // 表示正文行已被噪声/页眉页脚过滤掉，不得从 structure.text 重建并带回噪声。
  if (Array.isArray(structure.blocks) && structure.blocks.length === 0
    && Array.isArray(structure.pages) && structure.pages.length > 0
    && isOcrDocumentStructure(structure)) {
    return [];
  }

  // 兜底：structure.blocks 缺失/为空时从 text 按行切块。
  const out: DocumentBlock[] = [];
  const lines = structure.text.split('\n');
  let offset = 0;
  let paragraph = 0;
  for (const line of lines) {
    const start = offset;
    const end = start + line.length;
    if (line.trim().length > 0) {
      out.push({
        id: `text-block-${paragraph}`,
        kind: 'paragraph',
        paragraph,
        charStart: start,
        charEnd: end,
        text: line,
      });
      paragraph++;
    }
    offset = end + 1;
  }
  if (out.length > 0) return out;
  if (structure.text.length > 0) {
    return [{
      id: 'text-block-0',
      kind: 'paragraph',
      paragraph: 0,
      charStart: 0,
      charEnd: structure.text.length,
      text: structure.text,
    }];
  }
  return [];
}

function detectClauseStart(
  text: string,
  currentKind: ClauseKind | null,
): { kind: ClauseKind; clauseNo: string; heading: string } | null {
  const trimmed = text.trimStart();
  const lead = text.length - trimmed.length;
  const heading = trimmed.split(/\r?\n/)[0]!.trim();
  if (ARTICLE_RE.test(trimmed)) {
    const match = ARTICLE_RE.exec(trimmed)!;
    return { kind: 'article', clauseNo: match[0].trim(), heading };
  }
  if (currentKind === 'article') return null;
  if (NUMERIC_RE.test(trimmed)) {
    const match = NUMERIC_RE.exec(trimmed)!;
    return { kind: 'numeric', clauseNo: match[1]!.trim(), heading };
  }
  if (CN_ENUM_RE.test(trimmed)) {
    const match = CN_ENUM_RE.exec(trimmed)!;
    return { kind: 'cn', clauseNo: match[0].trim(), heading };
  }
  if (BRACKET_RE.test(trimmed)) {
    const match = BRACKET_RE.exec(trimmed)!;
    // lead offset only used to avoid unused warning in future
    void lead;
    return { kind: 'bracket', clauseNo: match[0].trim(), heading };
  }
  return null;
}

export function splitClauses(structure: DocumentStructure): EngineClause[] {
  const blocks = normalizeBlocks(structure);
  if (blocks.length === 0) return [];
  const drafts: DraftClause[] = [];
  let current: DraftClause | null = null;
  let sawStructuredClause = false;

  let carry: DraftClause | null = null;
  for (const block of blocks) {
    // blocks 之间若有被过滤掉的非空白内容（OCR 页眉 `# 第 N 页`、水印/页脚等），
    // 条款不能在跳过的噪声上连续切片，否则 clause.text 会重新带入噪声；此处断条但保留原条款号，
    // 让跨页续条仍能被模板按 clauseNo 对齐（alignTemplateClauses 合并同号续条文本）。
    if (current && block.charStart > current.end) {
      const gap = structure.text.slice(current.end, block.charStart);
      if (gap.trim().length > 0) {
        carry = current;
        drafts.push(current);
        current = null;
      }
    }
    let detected = detectClauseStart(block.text, current?.kind ?? carry?.kind ?? null);
    if (!current && carry && detected && detected.kind !== 'article') {
      // 跨页/噪声 gap 后的续条：1.2 /（二）等续条编号并入 carry，保留原 clauseNo，
      // 避免“（二）”被 parseClauseNumber 误并入第 2 条或丢失第 1 条归属。
      const subContinuation = carry.kind === 'article'
        || (detected.kind === 'numeric' && detected.clauseNo.includes('.'))
        || ((carry.kind === 'numeric' || carry.kind === 'fallback')
          && (detected.kind === 'bracket' || detected.kind === 'cn'));
      if (subContinuation) detected = null;
    }
    if (detected) {
      sawStructuredClause = true;
      if (current) drafts.push(current);
      current = {
        kind: detected.kind,
        clauseNo: detected.clauseNo,
        heading: detected.heading,
        start: block.charStart,
        end: block.charEnd,
        blocks: [block],
      };
      carry = null;
      continue;
    }
    if (!current) {
      current = {
        kind: carry?.kind ?? 'fallback',
        ...(carry?.clauseNo ? { clauseNo: carry.clauseNo } : {}),
        ...(carry?.heading ? { heading: carry.heading } : {}),
        start: block.charStart,
        end: block.charEnd,
        blocks: [block],
      };
      carry = null;
    } else {
      current.end = block.charEnd;
      current.blocks.push(block);
      if (!current.heading) current.heading = block.text.trim().split(/\r?\n/)[0]?.trim();
    }
  }
  if (current) drafts.push(current);

  // 若无任何结构化条号，按段落兜底：每个 block 一个 clause（clauseNo 可空）。
  const sourceDrafts: DraftClause[] = sawStructuredClause
    ? drafts
    : blocks.map((block) => ({
        kind: 'fallback' as ClauseKind,
        start: block.charStart,
        end: block.charEnd,
        blocks: [block],
      }));

  return sourceDrafts.map((draft, index) => {
    const start = Math.max(0, Math.min(structure.text.length, draft.start));
    const end = Math.max(start, Math.min(structure.text.length, draft.end));
    const slice = structure.text.slice(start, end);
    const text = slice.trim().length > 0 ? slice : draft.blocks.map((b) => b.text).join('\n');
    return {
      id: `clause-${start}-${index}`,
      ...(draft.clauseNo ? { clauseNo: draft.clauseNo } : {}),
      ...(draft.heading ? { heading: draft.heading } : {}),
      charStart: start,
      charEnd: end,
      text,
    };
  });
}
