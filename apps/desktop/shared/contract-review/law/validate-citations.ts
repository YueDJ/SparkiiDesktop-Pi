/**
 * 法规引用后处理强校验（B4 / spec §3.5.2）。
 *
 * 模型输出视为不可信：
 * - 只接受本次命中 `LawHit[]` 中的 entryId；
 * - 回查已验证快照条目，校验 entry.checksum === hit.checksum === ref.checksum 与 version；
 * - quote 规范化空白/全半角后必须是 entry.text 的连续子串且长度 >= 10；
 * - 用快照条目重写元数据；任何不一致丢弃并计 droppedCitations；
 * - 最终为空 → legalBasisStatus='not_found'，UI 文案「未在法规库找到对应依据」。
 */
import type { LegalBasisRef } from '../domain.js';
import type { LawHit } from './lookup.js';
import { findLawEntryById } from './lookup.js';
import type { ValidatedLawSnapshot } from './snapshot.js';

export const NOT_FOUND_LEGAL_BASIS_TEXT = '未在法规库找到对应依据';

export interface ValidateCitationsInput {
  /** 模型输出（数组或 { legalBasisRefs: [] }；元素可含 entryId/entry_id/refId） */
  rawCitations: unknown;
  /** 本次检索命中集合（不得引未命中条目） */
  hits: readonly LawHit[];
  /** 本次实际使用的已验证快照（version 为快照版本） */
  snapshot: ValidatedLawSnapshot;
}

export interface ValidateCitationsResult {
  legalBasisStatus: 'found' | 'not_found';
  legalBasisRefs: LegalBasisRef[];
  droppedCitations: number;
  /** UI 展示值：found 为《法名》条号（vYYYY.MM）；not_found 为精确文案 */
  displayText: string;
  uiLabel: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface NormalizedWithMap {
  normalized: string;
  /** map[i] = normalized 第 i 个 code unit 对应的原文 code unit 起始下标 */
  map: number[];
}

function normalizeCitationTextWithMap(text: string): NormalizedWithMap {
  let normalized = '';
  const map: number[] = [];
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const code = ch.charCodeAt(0);
    if (code === 0x200b || code === 0x200c || code === 0x200d || code === 0xfeff) continue;
    if (/\s/.test(ch)) {
      pendingSpace = normalized.length > 0 && !normalized.endsWith(' ');
      continue;
    }
    const nfkc = ch.normalize('NFKC').toLowerCase();
    if (!nfkc) continue;
    if (pendingSpace) {
      normalized += ' ';
      map.push(i);
      pendingSpace = false;
    }
    // NFKC 可能把单个字符扩成多个 code unit；全部映射回同一个原文字符。
    const expanded = ch.normalize('NFKC').toLowerCase();
    for (let k = 0; k < expanded.length; k++) {
      normalized += expanded[k]!;
      map.push(i);
    }
  }
  if (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1);
    map.pop();
  }
  return { normalized, map };
}

export function normalizeCitationText(text: string): string {
  return normalizeCitationTextWithMap(text).normalized;
}

interface MatchedQuote {
  matched: boolean;
  quote: string;
}

function matchQuoteInEntry(rawQuote: string, entryText: string): MatchedQuote {
  const needleNorm = normalizeCitationTextWithMap(rawQuote).normalized;
  if (needleNorm.length < 10) return { matched: false, quote: '' };
  const hayNorm = normalizeCitationTextWithMap(entryText);
  const found = hayNorm.normalized.indexOf(needleNorm);
  if (found < 0) return { matched: false, quote: '' };
  const startOrig = hayNorm.map[found]!;
  const endOrig = hayNorm.map[found + needleNorm.length - 1]! + 1;
  return { matched: true, quote: entryText.slice(startOrig, endOrig) };
}

function extractRawList(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (isRecord(raw)) {
    if (Array.isArray(raw.legalBasisRefs)) return raw.legalBasisRefs;
    if (Array.isArray(raw.citations)) return raw.citations;
    if ('entryId' in raw || 'entry_id' in raw || 'refId' in raw) return [raw];
  }
  return null;
}

export function formatLegalBasisRefs(refs: readonly LegalBasisRef[]): string {
  if (refs.length === 0) return NOT_FOUND_LEGAL_BASIS_TEXT;
  return refs
    .map((ref) => `《${ref.lawName}》${ref.articleNo}（v${ref.version}）`)
    .join('；');
}

export function validateCitations(input: ValidateCitationsInput): ValidateCitationsResult {
  const { snapshot, hits } = input;
  const rawList = extractRawList(input.rawCitations);
  const refs: LegalBasisRef[] = [];
  const seen = new Set<string>();
  let droppedCitations = 0;

  const rawItems = rawList ?? (input.rawCitations === null || input.rawCitations === undefined ? [] : [input.rawCitations]);
  if (rawList === null && rawItems.length > 0) droppedCitations++;

  for (const raw of rawItems) {
    if (rawList === null) break;
    if (!isRecord(raw)) {
      droppedCitations++;
      continue;
    }
    const rawId = raw.entryId ?? raw.entry_id ?? raw.refId ?? raw.ref_id;
    if (typeof rawId !== 'string' || rawId.length === 0) {
      droppedCitations++;
      continue;
    }
    const hit = hits.find((candidate) => candidate.entryId === rawId);
    if (!hit) {
      droppedCitations++;
      continue;
    }
    if (hit.version !== snapshot.version) {
      droppedCitations++;
      continue;
    }
    const entry = findLawEntryById(snapshot, rawId);
    if (!entry) {
      droppedCitations++;
      continue;
    }
    if (hit.checksum !== entry.checksum) {
      droppedCitations++;
      continue;
    }
    if (raw.checksum !== undefined) {
      if (typeof raw.checksum !== 'string' || raw.checksum !== entry.checksum) {
        droppedCitations++;
        continue;
      }
    }
    if (raw.version !== undefined) {
      if (typeof raw.version !== 'string' || raw.version !== snapshot.version) {
        droppedCitations++;
        continue;
      }
    }
    let quote = entry.text;
    if (raw.quote !== undefined) {
      if (typeof raw.quote !== 'string') {
        droppedCitations++;
        continue;
      }
      const matched = matchQuoteInEntry(raw.quote, entry.text);
      if (!matched.matched) {
        droppedCitations++;
        continue;
      }
      quote = matched.quote;
    } else {
      const matched = matchQuoteInEntry(entry.text, entry.text);
      if (!matched.matched) {
        droppedCitations++;
        continue;
      }
      quote = matched.quote;
    }
    if (seen.has(entry.entry_id)) {
      droppedCitations++;
      continue;
    }
    seen.add(entry.entry_id);
    refs.push({
      entryId: entry.entry_id,
      checksum: entry.checksum,
      lawName: entry.law_name,
      articleNo: entry.article_no,
      version: snapshot.version,
      quote,
    });
  }

  const legalBasisStatus = refs.length > 0 ? 'found' : 'not_found';
  const displayText = formatLegalBasisRefs(refs);
  return {
    legalBasisStatus,
    legalBasisRefs: refs,
    droppedCitations,
    displayText,
    uiLabel: displayText,
  };
}
