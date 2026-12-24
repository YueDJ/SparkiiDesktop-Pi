/**
 * 本地确定性法规检索（无嵌入/无网络）。
 *
 * - seed `_desktop.checkpoints[].legal_basis_refs` 的 law_name + article_no 作为精确 hint；
 * - 规则标题/checkpoints/条款关键词做规范化子串匹配；
 * - 返回命中集合 `LawHit[]`（version = 所用快照 version，不冒充配置版本）。
 */
import type { ValidatedLawSnapshot, LawEntry } from './snapshot.js';

export interface LawHit {
  entryId: string;
  checksum: string;
  lawName: string;
  articleNo: string;
  version: string;
  quote: string;
}

export interface LawLookupHint {
  lawName?: string;
  articleNo?: string;
  law_name?: string;
  article_no?: string;
}

export interface LawLookupQuery {
  hints?: readonly LawLookupHint[];
  /** 规则标题/checkpoints/条款关键词（任意顺序） */
  keywords?: readonly string[];
  /** 合同相关条款文本（可选；会作为长关键词参与匹配） */
  text?: string;
  limit?: number;
}

const DEFAULT_LIMIT = 8;

function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\p{P}/gu, (ch) => (ch === '%' ? ch : ''));
}

function normalizeLawName(name: string): string {
  return name.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function normalizeArticleNo(articleNo: string): string {
  return articleNo.normalize('NFKC').replace(/\s+/g, '').trim();
}

export function lawHitFromEntry(snapshot: ValidatedLawSnapshot, entry: LawEntry): LawHit {
  return {
    entryId: entry.entry_id,
    checksum: entry.checksum,
    lawName: entry.law_name,
    articleNo: entry.article_no,
    version: snapshot.version,
    quote: entry.text,
  };
}

export function findLawEntryById(snapshot: ValidatedLawSnapshot, entryId: string): LawEntry | undefined {
  return snapshot.entries.find((entry) => entry.entry_id === entryId);
}

export function findLawEntryByArticle(
  snapshot: ValidatedLawSnapshot,
  lawName: string,
  articleNo: string,
): LawEntry | undefined {
  const targetLaw = normalizeLawName(lawName);
  const targetArticle = normalizeArticleNo(articleNo);
  return snapshot.entries.find(
    (entry) => normalizeLawName(entry.law_name) === targetLaw
      && normalizeArticleNo(entry.article_no) === targetArticle,
  );
}

export function lookupLaw(snapshot: ValidatedLawSnapshot, query: LawLookupQuery): LawHit[] {
  const limit = query.limit !== undefined && query.limit >= 0 ? query.limit : DEFAULT_LIMIT;
  const selected: LawEntry[] = [];
  const selectedIds = new Set<string>();

  // 1) 精确 hint 优先（law_name + article_no）
  for (const hint of query.hints ?? []) {
    const lawName = hint.lawName ?? hint.law_name;
    const articleNo = hint.articleNo ?? hint.article_no;
    if (!lawName || !articleNo) continue;
    const entry = findLawEntryByArticle(snapshot, lawName, articleNo);
    if (entry && !selectedIds.has(entry.entry_id)) {
      selected.push(entry);
      selectedIds.add(entry.entry_id);
    }
    if (selected.length >= limit) return selected.map((e) => lawHitFromEntry(snapshot, e));
  }

  // 2) 规范化子串匹配（标题/checkpoints/条款关键词）
  const keywords: string[] = [];
  for (const raw of query.keywords ?? []) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeText(raw);
    if (normalized.length >= 2 && !keywords.includes(normalized)) keywords.push(normalized);
  }
  if (query.text) {
    // 条款文本可能很长：按分句拆分后取长度适中的片段作为关键词，避免整段永远不命中。
    for (const piece of query.text.split(/[\n。；;！!？?]/)) {
      const normalized = normalizeText(piece);
      if (normalized.length >= 2 && normalized.length <= 120 && !keywords.includes(normalized)) {
        keywords.push(normalized);
      }
    }
  }
  if (keywords.length === 0) return selected.map((e) => lawHitFromEntry(snapshot, e));

  const scored: Array<{ entry: LawEntry; score: number; order: number }> = [];
  snapshot.entries.forEach((entry, order) => {
    if (selectedIds.has(entry.entry_id)) return;
    const haystack = normalizeText(`${entry.law_name}${entry.article_no}${entry.text}`);
    let score = 0;
    for (const keyword of keywords) {
      if (haystack.includes(keyword)) score += 1;
    }
    if (score > 0) scored.push({ entry, score, order });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  for (const item of scored) {
    if (selected.length >= limit) break;
    if (selectedIds.has(item.entry.entry_id)) continue;
    selected.push(item.entry);
    selectedIds.add(item.entry.entry_id);
  }
  return selected.map((entry) => lawHitFromEntry(snapshot, entry));
}
