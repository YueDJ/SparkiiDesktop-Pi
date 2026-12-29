/**
 * 证据回查、定级锁定、改法权威与去重合并（spec §4.5 / B4 / B9 / B16）。
 *
 * - quote 必须是原文连续子串（exact 或 similarity>=0.9 唯一 fuzzy）；
 * - 多处匹配/模糊 → verified=false/needsConfirm=true/escalation.required=true（绝不置 needsLegal）；
 * - 未命中 → LLM 项丢弃并计 droppedUnverified；
 * - 确定性项锁回规则 severity/negotiationTier/proposedText/fallbackTexts；
 * - LLM 改法仅当规则建议槽为空且长度合理时可补，合并不改 proposedText/级/档；
 * - 法条引用仅接受本次命中 LawHit（entryId+checksum+快照回查），否则丢弃；
 * - 知识引用仅接受本次检索 KnowledgeChunk（重写 documentName/quote 等）。
 */
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import {
  getOcrNoiseOptions,
  isOcrDocumentStructure,
  prepareOcrQuote,
  type OcrNoiseFilterOptions,
} from '../../../../../packages/connectors/src/document/ocr-noise.js';
import type {
  Anchor,
  DiagnosticsSummary,
  EvidenceRef,
  LegalBasisRef,
  NegotiationTier,
  ReviewItem,
  ReviewResultPackage,
  Severity,
} from '../domain.js';
import type { EffectiveRule, EffectiveRuleSet, RuleCheckPoint } from '../rules/schema.js';
import { splitClauses } from '../engine/clause-split.js';
import { fallbackTextsForTier, SLOT_FOR_TIER } from '../engine/review-item.js';
import type { LawHit } from '../law/lookup.js';
import type { ValidatedLawSnapshot } from '../law/snapshot.js';
import { validateCitations } from '../law/validate-citations.js';
import {
  findAllNormalizedMatches,
  mapNormalizedRangeToOriginal,
  normalizeForMatch,
  normalizeForMatchWithMap,
} from './normalize.js';

export interface RecheckKnowledgeChunk {
  refId: string;
  chunkId: string;
  documentId: string;
  documentName: string;
  datasetId: string;
  quote: string;
  score?: number;
}

export interface ReviewDraft {
  ruleId?: string;
  checkpointRef?: string | number;
  checkPointId?: string;
  quote?: string;
  rationale?: string;
  knowledgeRefIds?: string[];
  lawRefIds?: string[];
  legalBasisRefs?: unknown;
  proposedText?: string;
  confidence?: number;
  severity?: string;
  negotiationTier?: string;
  tier?: string;
  anchor?: {
    clauseNo?: string;
    page?: number;
    paragraph?: number;
    charStart?: number;
    charEnd?: number;
  };
  [key: string]: unknown;
}

export interface RecheckInput {
  structure: DocumentStructure;
  effectiveRules: EffectiveRuleSet | EffectiveRule[];
  deterministicFindings?: readonly ReviewItem[];
  llmDrafts?: readonly ReviewDraft[];
  lawHits?: readonly LawHit[];
  lawSnapshot?: ValidatedLawSnapshot | null;
  knowledgeChunks?: readonly RecheckKnowledgeChunk[];
  diagnostics?: Partial<DiagnosticsSummary>;
  maxLlmProposedTextRatio?: number;
  /** 可选：覆盖 structure 上注册的 OCR 噪声过滤配置（用于测试/持久化结构恢复后透传） */
  ocrNoiseOptions?: OcrNoiseFilterOptions;
}

export interface RecheckOutput {
  items: ReviewItem[];
  summary: ReviewResultPackage['summary'];
  diagnostics: DiagnosticsSummary;
  droppedUnknownRules: number;
}

interface LocatedQuote {
  quote: string;
  anchor: Anchor;
  degraded: boolean;
  fuzzy: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function emptyDiagnostics(input?: Partial<DiagnosticsSummary>): DiagnosticsSummary {
  return {
    droppedUnverified: input?.droppedUnverified ?? 0,
    fuzzyAnchored: input?.fuzzyAnchored ?? 0,
    gradeOverridden: input?.gradeOverridden ?? 0,
    failedGroups: input?.failedGroups ?? 0,
    droppedCitations: input?.droppedCitations ?? 0,
    skippedRules: input?.skippedRules ?? 0,
    skippedCheckers: input?.skippedCheckers ?? 0,
    unknownSeedRuleIds: [...(input?.unknownSeedRuleIds ?? [])],
    templateChecksSkipped: input?.templateChecksSkipped ?? false,
    ...(input?.templateCheckSkipReason !== undefined
      ? { templateCheckSkipReason: input.templateCheckSkipReason }
      : {}),
    unboundFillableUnresolved: input?.unboundFillableUnresolved ?? 0,
  };
}

function rulesList(input: EffectiveRuleSet | EffectiveRule[]): EffectiveRule[] {
  const list = Array.isArray(input) ? input : input.rules;
  return list.filter((rule) => rule && rule.enabled !== false);
}

function blockAt(structure: DocumentStructure, offset: number) {
  return structure.blocks.find((block) => offset >= block.charStart && offset <= block.charEnd)
    ?? structure.blocks.find((block) => offset >= block.charStart && offset < block.charEnd);
}

interface ClauseRange {
  clauseNo?: string;
  charStart: number;
  charEnd: number;
}

function clauseAt(clauses: ClauseRange[], charStart: number, charEnd: number): ClauseRange | undefined {
  return clauses.find((clause) => charStart >= clause.charStart && charStart < clause.charEnd)
    ?? clauses.find((clause) => charStart < clause.charEnd && charEnd > clause.charStart);
}

function fillAnchorContext(
  structure: DocumentStructure,
  clauses: ClauseRange[],
  anchor: Anchor,
): Anchor {
  const next: Anchor = { ...anchor };
  const block = blockAt(structure, anchor.charStart);
  if (block?.page !== undefined) next.page = block.page;
  if (block?.paragraph !== undefined) next.paragraph = block.paragraph;
  const clause = clauseAt(clauses, anchor.charStart, anchor.charEnd);
  if (clause?.clauseNo) next.clauseNo = clause.clauseNo;
  return next;
}

function rangeHitsClause(
  structure: DocumentStructure,
  clauses: ClauseRange[],
  range: { charStart: number; charEnd: number },
  hint: { clauseNo?: string; page?: number },
): boolean {
  if (hint.clauseNo) {
    const clause = clauseAt(clauses, range.charStart, range.charEnd);
    if (!clause || (clause.clauseNo ?? '') !== hint.clauseNo) return false;
  }
  if (hint.page !== undefined) {
    const block = blockAt(structure, range.charStart);
    if (!block || block.page !== hint.page) return false;
  }
  return true;
}

function bigramCounts(text: string): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i + 1 < text.length; i++) {
    const gram = text.slice(i, i + 2);
    map.set(gram, (map.get(gram) ?? 0) + 1);
  }
  return map;
}

function diceWithCounts(window: string, needleCounts: Map<string, number>, needleBigrams: number): number {
  if (window.length < 2 || needleBigrams === 0) return 0;
  let intersection = 0;
  let windowBigrams = 0;
  const local = new Map<string, number>();
  for (let i = 0; i + 1 < window.length; i++) {
    windowBigrams++;
    const gram = window.slice(i, i + 2);
    const limit = needleCounts.get(gram) ?? 0;
    if (limit === 0) continue;
    const used = local.get(gram) ?? 0;
    if (used < limit) {
      local.set(gram, used + 1);
      intersection++;
    }
  }
  if (windowBigrams === 0) return 0;
  return (2 * intersection) / (needleBigrams + windowBigrams);
}

interface FuzzyMatch {
  start: number;
  end: number;
  similarity: number;
}

function findFuzzyMatch(haystackNormalized: string, needleNormalized: string): FuzzyMatch | null {
  const m = needleNormalized.length;
  const n = haystackNormalized.length;
  if (m < 3 || n < m) return null;
  const needleCounts = bigramCounts(needleNormalized);
  const needleBigrams = Math.max(1, m - 1);
  const matches: FuzzyMatch[] = [];
  const step = n > 80_000 ? Math.max(1, Math.floor(n / 40_000)) : 1;
  for (let start = 0; start + m <= n; start += step) {
    const window = haystackNormalized.slice(start, start + m);
    const sim = diceWithCounts(window, needleCounts, needleBigrams);
    if (sim >= 0.9) matches.push({ start, end: start + m, similarity: sim });
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => b.similarity - a.similarity || a.start - b.start);
  const best = matches[0]!;
  // 同一区域的相邻窗口（偏移 < m/2）视为同一处；不同区域也 >=0.9 则非唯一 → 放弃模糊匹配。
  const otherRegion = matches.find((candidate) => Math.abs(candidate.start - best.start) >= Math.max(2, Math.floor(m / 2))
    && candidate.similarity >= 0.9);
  if (otherRegion) return null;
  return best;
}

function locateQuote(
  structure: DocumentStructure,
  clauses: ClauseRange[],
  rawQuote: string,
  hint?: { clauseNo?: string; page?: number; paragraph?: number },
  noiseOptionsOverride?: OcrNoiseFilterOptions,
): LocatedQuote | null {
  const noiseOptions = noiseOptionsOverride ?? getOcrNoiseOptions(structure);
  let quote = typeof rawQuote === 'string' ? rawQuote : '';
  // 仅 OCR 结构应用水印/页眉页脚 quote 黑名单；非 OCR（DOCX/PDF/txt）合法表格/正文引用不受影响。
  if (isOcrDocumentStructure(structure)) {
    const prepared = prepareOcrQuote(quote, noiseOptions);
    if (prepared.rejected) return null;
    quote = prepared.quote;
  }
  const needle = normalizeForMatch(quote);
  if (!needle) return null;
  const hay = normalizeForMatchWithMap(structure.text);

  const findExact = (needleNorm: string): Array<{ charStart: number; charEnd: number }> => {
    const starts = findAllNormalizedMatches(hay.normalized, needleNorm);
    return starts.map((start) => ({
      ...mapNormalizedRangeToOriginal(hay, start, start + needleNorm.length, structure.text.length),
    }));
  };

  let ranges = findExact(needle);
  if (ranges.length === 0) {
    const trimmed = quote.replace(/^[\s\p{P}]+/u, '').replace(/[\s\p{P}]+$/u, '');
    const trimmedNorm = normalizeForMatch(trimmed);
    if (trimmedNorm && trimmedNorm !== needle) ranges = findExact(trimmedNorm);
  }

  if (ranges.length === 1) {
    const range = ranges[0]!;
    const anchor = fillAnchorContext(structure, clauses, {
      charStart: range.charStart,
      charEnd: range.charEnd,
      verified: true,
      confidence: 'exact',
    });
    return {
      quote: structure.text.slice(range.charStart, range.charEnd),
      anchor,
      degraded: false,
      fuzzy: false,
    };
  }

  if (ranges.length > 1) {
    if (hint && (hint.clauseNo || hint.page !== undefined)) {
      const scoped = ranges.filter((range) => rangeHitsClause(structure, clauses, range, {
        ...(hint.clauseNo ? { clauseNo: hint.clauseNo } : {}),
        ...(hint.page !== undefined ? { page: hint.page } : {}),
      }));
      if (scoped.length === 1) {
        const range = scoped[0]!;
        const anchor = fillAnchorContext(structure, clauses, {
          charStart: range.charStart,
          charEnd: range.charEnd,
          verified: true,
          confidence: 'exact',
        });
        return {
          quote: structure.text.slice(range.charStart, range.charEnd),
          anchor,
          degraded: false,
          fuzzy: false,
        };
      }
    }
    const range = ranges[0]!;
    const anchor = fillAnchorContext(structure, clauses, {
      charStart: range.charStart,
      charEnd: range.charEnd,
      verified: false,
      confidence: 'exact',
      ambiguous: true,
    });
    return {
      quote: structure.text.slice(range.charStart, range.charEnd),
      anchor,
      degraded: true,
      fuzzy: false,
    };
  }

  // 模糊匹配（相似度 >=0.9 且唯一区域）
  const fuzzy = findFuzzyMatch(hay.normalized, needle);
  if (!fuzzy) return null;
  const range = mapNormalizedRangeToOriginal(hay, fuzzy.start, fuzzy.end, structure.text.length);
  if (range.charEnd <= range.charStart) return null;
  const anchor = fillAnchorContext(structure, clauses, {
    charStart: range.charStart,
    charEnd: range.charEnd,
    verified: false,
    confidence: 'fuzzy',
  });
  return {
    quote: structure.text.slice(range.charStart, range.charEnd),
    anchor,
    degraded: true,
    fuzzy: true,
  };
}

function clampConfidence(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function evidenceKey(evidence: EvidenceRef): string {
  switch (evidence.kind) {
    case 'contract':
      return `contract|${evidence.anchor.charStart}|${evidence.anchor.charEnd}|${evidence.quote}`;
    case 'rule':
      return `rule|${evidence.ruleId}|${evidence.checkPointId ?? ''}|${evidence.title}`;
    case 'law':
      return `law|${evidence.ref.entryId}|${evidence.ref.checksum}`;
    case 'knowledge':
      return `knowledge|${evidence.datasetId}|${evidence.documentId}|${evidence.chunkId ?? ''}|${evidence.quote}`;
  }
}

function mergeEvidence(base: readonly EvidenceRef[], extra: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Set<string>();
  const out: EvidenceRef[] = [];
  for (const entry of [...base, ...extra]) {
    const key = evidenceKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function withLawEvidence(item: ReviewItem): ReviewItem {
  const nonLaw = item.evidence.filter((entry) => entry.kind !== 'law');
  const lawEvidence: EvidenceRef[] = item.legalBasisRefs.map((ref) => ({ kind: 'law' as const, ref }));
  return { ...item, evidence: mergeEvidence(nonLaw, lawEvidence) };
}

function needsConfirmFor(severity: Severity, anchor: Anchor): boolean {
  const degraded = anchor.verified === false || anchor.ambiguous === true || anchor.confidence === 'fuzzy';
  return severity === 'low' || degraded;
}

function escalationFor(needsConfirm: boolean, severity: Severity, anchor: Anchor, existing?: ReviewItem['escalation']): ReviewItem['escalation'] {
  if (!needsConfirm) return { required: false };
  let reason = existing?.reason;
  if (!reason) {
    if (severity === 'low') reason = '规则严重度为「需确认」';
    else if (anchor.ambiguous) reason = '原文多处匹配，需人工确认';
    else if (anchor.confidence === 'fuzzy') reason = '原文定位为近似匹配，需人工确认';
    else reason = '原文锚点需人工确认';
  }
  return {
    required: true,
    reason,
    ...(existing?.targets ? { targets: existing.targets } : {}),
  };
}

function resolveCheckpoint(rule: EffectiveRule, draft: ReviewDraft): RuleCheckPoint | undefined {
  const ref = draft.checkpointRef ?? draft.checkPointId;
  if (typeof ref === 'string' && ref.trim()) {
    const byId = rule.checkPoints.find((cp) => cp.id === ref.trim());
    if (byId) return byId;
    if (/^cp\d+$/.test(ref.trim())) {
      const index = Number(ref.trim().slice(2)) - 1;
      if (index >= 0 && index < rule.checkPoints.length) return rule.checkPoints[index];
    }
  }
  if (typeof ref === 'number' && Number.isInteger(ref) && ref >= 0 && ref < rule.checkPoints.length) {
    return rule.checkPoints[ref];
  }
  return rule.checkPoints[0];
}

function proposalFromRule(
  rule: EffectiveRule,
  llmProposedText: string | undefined,
  quoteLength: number,
  maxRatio: number,
): string {
  const slot = SLOT_FOR_TIER[rule.defaultTier];
  const ruleText = rule.revisions?.[slot] ?? '';
  if (ruleText.trim().length > 0) return ruleText;
  const candidate = typeof llmProposedText === 'string' ? llmProposedText.trim() : '';
  if (!candidate) return '';
  const maxLen = Math.max(1, quoteLength) * maxRatio;
  if (candidate.length > maxLen) return '';
  return llmProposedText ?? '';
}

function validateLawRefs(
  rawCitations: unknown,
  hits: readonly LawHit[],
  snapshot: ValidatedLawSnapshot | null | undefined,
): { refs: LegalBasisRef[]; dropped: number } {
  const rawList = Array.isArray(rawCitations)
    ? rawCitations
    : rawCitations && typeof rawCitations === 'object' && Array.isArray((rawCitations as { legalBasisRefs?: unknown }).legalBasisRefs)
      ? ((rawCitations as { legalBasisRefs: unknown[] }).legalBasisRefs)
      : rawCitations === undefined || rawCitations === null
        ? []
        : [rawCitations];
  if (!snapshot || hits.length === 0) {
    const count = rawList.length;
    return { refs: [], dropped: count };
  }
  const result = validateCitations({ rawCitations, hits, snapshot });
  return { refs: result.legalBasisRefs, dropped: result.droppedCitations };
}

function legalRawForItem(
  rule: EffectiveRule | undefined,
  checkPoint: RuleCheckPoint | undefined,
  item: ReviewItem,
  hits: readonly LawHit[],
): unknown {
  if (Array.isArray(item.legalBasisRefs) && item.legalBasisRefs.length > 0) {
    return item.legalBasisRefs.map((ref) => ({
      entryId: ref.entryId,
      checksum: ref.checksum,
      version: ref.version,
      quote: ref.quote,
    }));
  }
  if (!rule || !checkPoint) return [];
  const hints = checkPoint.legalBasisRefs ?? [];
  if (hints.length === 0) return [];
  const raw: unknown[] = [];
  for (const hint of hints) {
    const hit = hits.find((candidate) => candidate.lawName === hint.lawName && candidate.articleNo === hint.articleNo);
    if (!hit) continue;
    raw.push({
      entryId: hit.entryId,
      checksum: hit.checksum,
      version: hit.version,
      quote: hit.quote,
    });
  }
  return raw;
}

function knowledgeEvidenceFromIds(
  draft: ReviewDraft,
  chunks: readonly RecheckKnowledgeChunk[],
): EvidenceRef[] {
  const ids = Array.isArray(draft.knowledgeRefIds)
    ? draft.knowledgeRefIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (ids.length === 0) return [];
  const byRef = new Map(chunks.map((chunk) => [chunk.refId, chunk]));
  const out: EvidenceRef[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const chunk = byRef.get(id);
    if (!chunk) continue;
    if (seen.has(chunk.refId)) continue;
    seen.add(chunk.refId);
    out.push({
      kind: 'knowledge',
      datasetId: chunk.datasetId,
      documentId: chunk.documentId,
      documentName: chunk.documentName,
      ...(chunk.chunkId ? { chunkId: chunk.chunkId } : {}),
      quote: chunk.quote,
      ...(chunk.score !== undefined ? { score: chunk.score } : {}),
    });
  }
  return out;
}

export function summarizeReviewItems(items: readonly ReviewItem[]): ReviewResultPackage['summary'] {
  const byCategory: Record<string, number> = {};
  for (const item of items) {
    byCategory[item.category] = (byCategory[item.category] ?? 0) + 1;
  }
  return {
    total: items.length,
    mustFix: items.filter((item) => item.severity === 'high').length,
    negotiate: items.filter((item) => item.severity === 'medium').length,
    lowConfirm: items.filter((item) => item.severity === 'low').length,
    needsLegal: items.filter((item) => item.legalConfirmDefault === true).length,
    byCategory,
  };
}

function samePosition(a: Anchor, b: Anchor): boolean {
  if (a.charStart === b.charStart && a.charEnd === b.charEnd) return true;
  const overlap = Math.min(a.charEnd, b.charEnd) - Math.max(a.charStart, b.charStart);
  const minLen = Math.min(a.charEnd - a.charStart, b.charEnd - b.charStart);
  return minLen > 0 && overlap >= Math.floor(minLen * 0.6);
}

export function recheckReviewItems(input: RecheckInput): RecheckOutput {
  const { structure } = input;
  const clauses = splitClauses(structure).map((clause) => ({
    clauseNo: clause.clauseNo,
    charStart: clause.charStart,
    charEnd: clause.charEnd,
  }));
  const rules = rulesList(input.effectiveRules);
  const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
  const hits = input.lawHits ?? [];
  const chunks = input.knowledgeChunks ?? [];
  const diagnostics = emptyDiagnostics(input.diagnostics);
  const maxRatio = input.maxLlmProposedTextRatio ?? 3;

  const items: ReviewItem[] = [];
  const seenIds = new Set<string>();
  const lockByRule = new Map<string, { severity: Severity; negotiationTier: NegotiationTier }>();

  const allocateId = (base: string): string => {
    if (!seenIds.has(base)) {
      seenIds.add(base);
      return base;
    }
    let n = 2;
    while (seenIds.has(`${base}#${n}`)) n++;
    const id = `${base}#${n}`;
    seenIds.add(id);
    return id;
  };

  const noiseOptions = input.ocrNoiseOptions ?? getOcrNoiseOptions(structure);
  const ocrSource = isOcrDocumentStructure(structure);

  // ---- 1) 确定性发现：锁规则值 + 回查原文 + 规则/法条证据 ----
  for (const rawItem of input.deterministicFindings ?? []) {
    const rule = rawItem.ruleId ? ruleById.get(rawItem.ruleId) : undefined;
    if (rawItem.ruleId && !rule) {
      // 确定性发现引用了未知规则：丢弃并记录（不伪造级/档）。
      diagnostics.droppedUnverified += 1;
      continue;
    }
    const checkPoint = rule?.checkPoints.find((cp) => cp.id === rawItem.checkPointId);
    const rawDetailsRecord = asRecord(rawItem.details) ?? {};
    const missingClauseKind = /^缺失条款主题/.test(rawItem.rationale ?? '')
      || rawDetailsRecord.kind === 'missing'
      || rawDetailsRecord.kind === 'clause_missing';
    const declaredUnlocated = rawItem.unlocated === true && !(rawItem.quote ?? '').trim();
    // 防御校验：缺失类 finding 不得以签署区/日期行作为原文证据（即使上游 checker 误回退）。
    const signatureQuote = /授权代表（签字）|授权代表\(签字\)|签署日期|甲方（盖章）|乙方（盖章）|供应商（公章）|签订时间/
      .test(rawItem.quote ?? '');
    const explicitUnlocated = declaredUnlocated
      || (missingClauseKind && (!(rawItem.quote ?? '').trim() || signatureQuote));
    let expectedQuote = explicitUnlocated ? '' : (rawItem.quote ?? '');
    if (!explicitUnlocated) {
      if (ocrSource) {
        const prepared = prepareOcrQuote(expectedQuote, noiseOptions);
        if (prepared.rejected) {
          diagnostics.droppedUnverified += 1;
          continue;
        }
        expectedQuote = prepared.quote;
      }
      if (!normalizeForMatch(expectedQuote)) {
        diagnostics.droppedUnverified += 1;
        continue;
      }
    }
    // 确定性项优先采信引擎已有 anchor（若其 slice 与 quote 归一化一致），避免同文多处误判。
    let located: LocatedQuote | null = null;
    if (explicitUnlocated) {
      // BLOCK 1：未定位的确定性缺失条款 finding 必须保留为明确 unlocated 结果项，不能静默丢弃。
      located = {
        quote: '',
        anchor: { charStart: 0, charEnd: 0, verified: false },
        degraded: true,
        fuzzy: false,
      };
    }
    if (!located && rawItem.anchor && Number.isFinite(rawItem.anchor.charStart) && Number.isFinite(rawItem.anchor.charEnd)) {
      const start = Math.max(0, Math.min(structure.text.length, rawItem.anchor.charStart));
      const end = Math.max(start, Math.min(structure.text.length, rawItem.anchor.charEnd));
      const slice = structure.text.slice(start, end);
      if (normalizeForMatch(slice) === normalizeForMatch(expectedQuote)) {
        const anchor = fillAnchorContext(structure, clauses, {
          ...rawItem.anchor,
          charStart: start,
          charEnd: end,
          verified: rawItem.anchor.verified !== false,
          confidence: rawItem.anchor.confidence ?? 'exact',
        });
        located = { quote: slice, anchor, degraded: false, fuzzy: false };
      }
    }
    if (!located) {
      located = locateQuote(structure, clauses, expectedQuote, rawItem.anchor, noiseOptions);
    }
    if (!located) {
      // 确定性异常：丢弃并计数（测试覆盖不应发生）。
      diagnostics.droppedUnverified += 1;
      continue;
    }
    const ruleSeverity: Severity = rule ? rule.severity : rawItem.severity;
    const ruleTier: NegotiationTier = rule ? rule.defaultTier : rawItem.negotiationTier;
    if (rule) lockByRule.set(rule.id, { severity: ruleSeverity, negotiationTier: ruleTier });
    const proposedText = rule
      ? proposalFromRule(rule, rawItem.proposedText, located.quote.length, maxRatio)
      : rawItem.proposedText;
    const fallbackTexts = rule
      ? fallbackTextsForTier(rule.revisions, rule.defaultTier)
      : rawItem.fallbackTexts.map((entry) => ({ ...entry }));
    const legal = validateLawRefs(
      legalRawForItem(rule, checkPoint, rawItem, hits),
      hits,
      input.lawSnapshot ?? null,
    );
    diagnostics.droppedCitations += legal.dropped;
    const legalConfirmDefault = rule ? rule.defaultTier === 'legal_confirm' : rawItem.legalConfirmDefault;
    const legalBasisRefs = legal.refs;
    const contractEvidence: EvidenceRef = { kind: 'contract', quote: located.quote, anchor: located.anchor };
    const ruleEvidence: EvidenceRef | null = rule
      ? {
          kind: 'rule',
          ruleId: rule.id,
          ...(rawItem.checkPointId ? { checkPointId: rawItem.checkPointId } : {}),
          title: rule.title,
        }
      : null;
    const evidence = mergeEvidence(
      [contractEvidence, ...(ruleEvidence ? [ruleEvidence] : [])],
      rawItem.evidence.filter((entry) => entry.kind !== 'contract' && entry.kind !== 'rule' && entry.kind !== 'law'),
    );
    const itemId = allocateId(rawItem.reviewPointId);
    const needsConfirm = explicitUnlocated || needsConfirmFor(ruleSeverity, located.anchor);
    const escalation = explicitUnlocated
      ? {
          required: true,
          reason: rawItem.escalation?.reason || '原文未定位（无可用签署区/正文上下文），需人工核对合同原文',
          ...(rawItem.escalation?.targets ? { targets: rawItem.escalation.targets } : {}),
        }
      : escalationFor(needsConfirm, ruleSeverity, located.anchor, rawItem.escalation);
    const details = rawItem.details !== undefined
      ? { ...rawItem.details, ...(explicitUnlocated ? { anchorStatus: 'unlocated' } : {}) }
      : (explicitUnlocated ? { anchorStatus: 'unlocated' } : undefined);
    const item: ReviewItem = {
      reviewPointId: itemId,
      ...(rawItem.ruleId ? { ruleId: rawItem.ruleId } : {}),
      ...(rawItem.checkPointId ? { checkPointId: rawItem.checkPointId } : {}),
      category: rule ? rule.category : rawItem.category,
      severity: ruleSeverity,
      negotiationTier: ruleTier,
      anchor: located.anchor,
      quote: located.quote,
      ...(explicitUnlocated ? { unlocated: true } : {}),
      ...(details !== undefined ? { details } : {}),
      rationale: rawItem.rationale ?? '',
      legalBasisStatus: legalBasisRefs.length > 0 ? 'found' : 'not_found',
      legalBasisRefs,
      proposedText: proposedText ?? '',
      fallbackTexts,
      confidence: clampConfidence(rawItem.confidence, 0.95),
      needsConfirm,
      legalConfirmDefault,
      escalation,
      evidence,
      source: 'deterministic',
    };
    items.push(withLawEvidence(item));
    if (located.fuzzy) diagnostics.fuzzyAnchored += 1;
  }

  const deterministicItems = [...items];

  // ---- 2) LLM drafts：回查/证据/锁级/改法/合并 ----
  const draftKeySeen = new Map<string, number>();
  let droppedUnknownRules = 0;
  for (const draftRaw of input.llmDrafts ?? []) {
    const draft = draftRaw && typeof draftRaw === 'object' ? draftRaw : null;
    if (!draft) {
      diagnostics.droppedUnverified += 1;
      continue;
    }
    const ruleId = typeof draft.ruleId === 'string' ? draft.ruleId.trim() : '';
    const rule = ruleId ? ruleById.get(ruleId) : undefined;
    if (!rule) {
      droppedUnknownRules += 1;
      continue;
    }
    const checkPoint = resolveCheckpoint(rule, draft);
    const checkPointId = checkPoint?.id ?? 'cp1';
    const quoteRaw = typeof draft.quote === 'string' ? draft.quote : '';
    const hintAnchor = asRecord(draft.anchor) ?? undefined;
    const hint = hintAnchor
      ? {
          ...(typeof hintAnchor.clauseNo === 'string' ? { clauseNo: hintAnchor.clauseNo } : {}),
          ...(typeof hintAnchor.page === 'number' ? { page: hintAnchor.page } : {}),
          ...(typeof hintAnchor.paragraph === 'number' ? { paragraph: hintAnchor.paragraph } : {}),
        }
      : undefined;
    const located = locateQuote(structure, clauses, quoteRaw, hint, noiseOptions);
    if (!located) {
      diagnostics.droppedUnverified += 1;
      continue;
    }
    if (located.fuzzy) diagnostics.fuzzyAnchored += 1;
    // 模型改级/改档一律忽略并计数，最终锁回规则值。
    const draftSeverity = typeof draft.severity === 'string' ? draft.severity : undefined;
    const draftTier = typeof draft.negotiationTier === 'string'
      ? draft.negotiationTier
      : typeof draft.tier === 'string'
        ? draft.tier
        : undefined;
    if ((draftSeverity !== undefined && draftSeverity !== rule.severity)
      || (draftTier !== undefined && draftTier !== rule.defaultTier)) {
      diagnostics.gradeOverridden += 1;
    }
    const proposedText = proposalFromRule(rule, typeof draft.proposedText === 'string' ? draft.proposedText : undefined, located.quote.length, maxRatio);
    const rawCitations = draft.legalBasisRefs !== undefined
      ? draft.legalBasisRefs
      : Array.isArray(draft.lawRefIds)
        ? draft.lawRefIds.filter((id): id is string => typeof id === 'string' && id.length > 0).map((id) => ({ entryId: id }))
        : [];
    const legal = validateLawRefs(rawCitations, hits, input.lawSnapshot ?? null);
    diagnostics.droppedCitations += legal.dropped;
    const evidence: EvidenceRef[] = [
      { kind: 'contract', quote: located.quote, anchor: located.anchor },
      { kind: 'rule', ruleId: rule.id, checkPointId, title: rule.title },
      ...knowledgeEvidenceFromIds(draft, chunks),
    ];
    const rationale = typeof draft.rationale === 'string' ? draft.rationale : '';
    const itemBaseId = `rule:${rule.id}#${checkPointId}`;
    const needsConfirm = needsConfirmFor(rule.severity, located.anchor);
    const legalConfirmDefault = rule.defaultTier === 'legal_confirm';
    const draftItem: ReviewItem = {
      reviewPointId: itemBaseId,
      ruleId: rule.id,
      checkPointId,
      category: rule.category,
      severity: rule.severity,
      negotiationTier: rule.defaultTier,
      anchor: located.anchor,
      quote: located.quote,
      rationale,
      legalBasisStatus: legal.refs.length > 0 ? 'found' : 'not_found',
      legalBasisRefs: legal.refs,
      proposedText: proposedText ?? '',
      fallbackTexts: fallbackTextsForTier(rule.revisions, rule.defaultTier),
      confidence: clampConfidence(draft.confidence, 0.7),
      needsConfirm,
      legalConfirmDefault,
      escalation: escalationFor(needsConfirm, rule.severity, located.anchor),
      evidence,
      source: 'llm',
    };
    const withLaw = withLawEvidence(draftItem);

    // 2a) 与确定性发现同规则同 anchor（或同 quote / 位置重叠）→ 合并为 deterministic+llm，
    //     保留确定性级/档/proposedText/fallback/anchor，仅补 rationale/证据/法条。
    const sameRuleCheckpoint = (det: ReviewItem): boolean => det.ruleId === rule.id
      && (det.checkPointId === checkPointId || !det.checkPointId);
    let mergeTarget = deterministicItems.find((det) => sameRuleCheckpoint(det)
      && det.unlocated !== true
      && (normalizeForMatch(det.quote) === normalizeForMatch(located.quote)
        || samePosition(det.anchor, located.anchor)));
    if (!mergeTarget) {
      const unlocatedCandidates = deterministicItems.filter((det) => sameRuleCheckpoint(det) && det.unlocated === true);
      if (unlocatedCandidates.length === 1) {
        mergeTarget = unlocatedCandidates[0];
      } else if (unlocatedCandidates.length > 1) {
        // 多个同 rule/checkpoint 的未定位缺项（如模板多锁定条款缺失）：按缺项标识匹配，
        // 匹配不到时保留独立 LLM 项，不把 A 条款 quote 误挂到首个 B 条款 unlocated 项。
        const draftRecord = draft as Record<string, unknown>;
        const draftDetails = asRecord(draftRecord.details) ?? {};
        const draftAnchor = asRecord(draft.anchor) ?? {};
        const draftClauseNo = typeof draftAnchor.clauseNo === 'string' ? draftAnchor.clauseNo : undefined;
        const draftKey = typeof draftRecord.key === 'string'
          ? draftRecord.key
          : (typeof draftDetails.key === 'string' ? draftDetails.key : undefined);
        mergeTarget = unlocatedCandidates.find((det) => {
          const details = det.details ?? {};
          if (draftClauseNo && String(details.clauseNo ?? '') === draftClauseNo) return true;
          if (draftKey && String(details.key ?? '') === draftKey) return true;
          return false;
        });
      }
    }
    if (mergeTarget) {
      const targetIndex = items.indexOf(mergeTarget);
      if (targetIndex >= 0) {
        const mergingUnlocated = mergeTarget.unlocated === true;
        const mergedRationale = (() => {
          const base = mergeTarget.rationale.trim();
          const extra = rationale.trim();
          if (!extra) return mergeTarget.rationale;
          if (!base) return rationale;
          if (base.includes(extra)) return mergeTarget.rationale;
          return `${mergeTarget.rationale}；${rationale}`;
        })();
        const refMap = new Map<string, LegalBasisRef>();
        for (const ref of [...mergeTarget.legalBasisRefs, ...withLaw.legalBasisRefs]) {
          if (!refMap.has(ref.entryId)) refMap.set(ref.entryId, ref);
        }
        const mergedRefs = [...refMap.values()];
        const mergedText = mergeTarget.proposedText.trim().length > 0
          ? mergeTarget.proposedText
          : proposalFromRule(rule, typeof draft.proposedText === 'string' ? draft.proposedText : undefined, (mergingUnlocated ? located.quote.length : mergeTarget.quote.length), maxRatio);
        const mergedAnchor = mergingUnlocated ? located.anchor : mergeTarget.anchor;
        const mergedQuote = mergingUnlocated ? located.quote : mergeTarget.quote;
        const mergedNeedsConfirm = mergingUnlocated
          ? needsConfirmFor(rule.severity, mergedAnchor)
          : needsConfirmFor(rule.severity, mergeTarget.anchor);
        const mergedBase: ReviewItem = { ...mergeTarget };
        if (mergingUnlocated) delete mergedBase.unlocated;
        const merged: ReviewItem = {
          ...mergedBase,
          anchor: mergedAnchor,
          quote: mergedQuote,
          ...(mergingUnlocated ? { details: { ...(mergeTarget.details ?? {}), anchorStatus: 'located' } } : {}),
          rationale: mergedRationale,
          proposedText: mergedText,
          fallbackTexts: mergeTarget.fallbackTexts,
          severity: rule.severity,
          negotiationTier: rule.defaultTier,
          legalBasisStatus: mergedRefs.length > 0 ? 'found' : 'not_found',
          legalBasisRefs: mergedRefs,
          confidence: Math.max(mergeTarget.confidence, withLaw.confidence),
          needsConfirm: mergedNeedsConfirm,
          escalation: mergingUnlocated
            ? escalationFor(mergedNeedsConfirm, rule.severity, mergedAnchor)
            : escalationFor(mergedNeedsConfirm, rule.severity, mergeTarget.anchor, mergeTarget.escalation),
          evidence: mergeEvidence(
            mergingUnlocated
              ? mergeTarget.evidence.filter((entry) => !(entry.kind === 'contract' && !entry.quote.trim()))
              : mergeTarget.evidence,
            withLaw.evidence,
          ),
          source: 'deterministic+llm',
        };
        const mergedWithLaw = withLawEvidence(merged);
        items[targetIndex] = mergedWithLaw;
        // update deterministic reference as well so later duplicates merge into same item
        const detIndex = deterministicItems.indexOf(mergeTarget);
        if (detIndex >= 0) deterministicItems[detIndex] = mergedWithLaw;
      }
      continue;
    }

    // 2b) LLM 之间按 (ruleId, checkPointId, 归一化 quote) 去重；保留证据更全者，合并证据。
    const dedupeKey = `${rule.id}|${checkPointId}|${normalizeForMatch(located.quote)}`;
    const existingIndex = draftKeySeen.get(dedupeKey);
    if (existingIndex !== undefined) {
      const existing = items[existingIndex];
      if (existing) {
        const merged = {
          ...existing,
          rationale: existing.rationale.trim().length >= rationale.trim().length ? existing.rationale : rationale,
          evidence: mergeEvidence(existing.evidence, withLaw.evidence),
          legalBasisRefs: (() => {
            const map = new Map<string, LegalBasisRef>();
            for (const ref of [...existing.legalBasisRefs, ...withLaw.legalBasisRefs]) {
              if (!map.has(ref.entryId)) map.set(ref.entryId, ref);
            }
            return [...map.values()];
          })(),
          confidence: Math.max(existing.confidence, withLaw.confidence),
          proposedText: existing.proposedText.trim().length > 0 ? existing.proposedText : withLaw.proposedText,
        };
        items[existingIndex] = withLawEvidence({
          ...merged,
          legalBasisStatus: merged.legalBasisRefs.length > 0 ? 'found' : 'not_found',
        });
      }
      continue;
    }
    const id = allocateId(itemBaseId);
    draftKeySeen.set(dedupeKey, items.length);
    items.push(withLawEvidence({ ...withLaw, reviewPointId: id }));
  }

  // ---- 3) 确定性锁级兜底：存在确定性发现的 ruleId，最终项 severity/tier 强制 = 锁值 ----
  const finalItems = items.map((item) => {
    const lock = item.ruleId ? lockByRule.get(item.ruleId) : undefined;
    if (!lock) return item;
    const severity = lock.severity;
    const negotiationTier = lock.negotiationTier;
    if (item.severity === severity && item.negotiationTier === negotiationTier) return item;
    const needsConfirm = needsConfirmFor(severity, item.anchor);
    return {
      ...item,
      severity,
      negotiationTier,
      needsConfirm,
      escalation: escalationFor(needsConfirm, severity, item.anchor, item.escalation),
    };
  });

  return {
    items: finalItems,
    summary: summarizeReviewItems(finalItems),
    diagnostics,
    droppedUnknownRules,
  };
}
