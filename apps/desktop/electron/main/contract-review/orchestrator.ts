/**
 * 合同审核专用编排器（spec §4.4；不改通用 LinearRunner 语义）。
 *
 * prepare → parse → deterministic → retrieve(law+knowledge) → review(LLM 分组串行/重试/超时/取消)
 * → verify(证据回查/去重/锁级/法条校验) → finalize(结果包 schema 校验 + 原子写 + 进度事件)
 *
 * - 新审核：使用 handler 预生成 reviewId + 已 pin 的 config-snapshot.json；
 * - resume：不 ensureFresh/不重 pin/不新建 reviewId，读取原快照/engine/partial 续跑；
 * - 取消：进度标 cancelled，已完成组/确定性结果保留（partial/groups + engine.json），不写坏结果。
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import type {
  ContractProgress,
  DiagnosticsSummary,
  KnowledgeStatus,
  LawLibraryStatus,
  ReviewItem,
  ReviewResultPackage,
  TemplateCheckSummary,
  TemplateModel,
} from '../../../shared/contract-review/domain.js';
import type {
  NormalizedContractConfig,
  NormalizedKnowledge,
  PinnedConfigSnapshot,
  ContractStartReviewInput,
} from '../../../shared/contract-review/types-config.js';
import type { EffectiveRule, EffectiveRuleSet } from '../../../shared/contract-review/rules/schema.js';
import { loadSeed, getSeedVersion } from '../../../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../../../shared/contract-review/rules/resolve.js';
import { normalizeBusinessLines, categoryLabel } from '../../../shared/contract-review/rules/categories.js';
import { RULE_CATEGORY_ORDER } from '../../../shared/contract-review/rules/categories.js';
import { evaluateContract, type ContractEvaluation } from '../../../shared/contract-review/engine/evaluate.js';
import { splitClauses } from '../../../shared/contract-review/engine/clause-split.js';
import { detectContractType } from '../../../shared/contract-review/engine/contract-type.js';
import { detectMyRoleFromElements } from '../../../shared/contract-review/engine/extract-elements.js';
import { runTemplateCheck } from '../../../shared/contract-review/template/check.js';
import { lookupLaw, type LawHit } from '../../../shared/contract-review/law/lookup.js';
import { loadBundledLawSnapshot, type ValidatedLawSnapshot } from '../../../shared/contract-review/law/snapshot.js';
import {
  recheckReviewItems,
  type RecheckKnowledgeChunk,
  type ReviewDraft,
} from '../../../shared/contract-review/evidence/recheck.js';
import { normalizeReviewPackage } from '../../../shared/contract-review/result/schema.js';
import { sha256Hex } from '../../../shared/manuscript/hash.js';
import {
  addProgressGroups,
  advanceProgressPhase,
  cloneProgress,
  createInitialProgress,
  markProgressStatus,
  updateProgressGroup,
} from './progress.js';
import {
  baseKnowledgeStatus,
  type KnowledgeChunk,
  type RetrieveContractKnowledgeOutput,
} from './knowledge-retrieve.js';
import {
  assertReviewId,
  createReviewMeta,
  readEffectiveRules,
  readEngineSnapshot,
  readPartialGroup,
  readPinnedSnapshot,
  readProgress,
  readReviewMeta,
  readResultPackage,
  updateReviewMeta,
  writeDocumentStructure,
  writeEffectiveRules,
  writeEngineSnapshot,
  writePartialGroup,
  writeProgress,
  writeResultPackage,
  writeReviewMeta,
} from './review-store.js';

export const MAX_RULES_PER_GROUP = 8;
export const MAX_GROUP_INPUT_CHARS = 24_000;
export const GROUP_TIMEOUT_MS = 330_000;
export const RETRY_DELAY_MS = 800;
export const MAX_LAW_QUOTE_CHARS = 400;
export const MAX_KNOWLEDGE_CHUNK_CHARS = 600;
export const MAX_KNOWLEDGE_CHUNKS_IN_PROMPT = 5;

export class ContractReviewError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ContractReviewError';
    this.code = code;
  }
}

export class ContractReviewCancelledError extends Error {
  constructor() {
    super('审核已取消');
    this.name = 'ContractReviewCancelledError';
  }
}

class GroupTimeoutError extends Error {
  constructor() {
    super('分组审查超时');
    this.name = 'GroupTimeoutError';
  }
}

class GroupOutputError extends Error {
  constructor() {
    super('模型输出格式无效');
    this.name = 'GroupOutputError';
  }
}

export interface OrchestratorDocument {
  structure: DocumentStructure;
  fileName: string;
  kind: 'pdf' | 'docx' | 'txt';
  pageCount?: number;
  sha256?: string;
  parserVersion?: string;
}

export interface OrchestratorLawOutcome {
  snapshot: ValidatedLawSnapshot | null;
  status: LawLibraryStatus;
  citationAllowed: boolean;
  versionAligned: boolean;
}

export interface OrchestratorKnowledgeInput {
  knowledge: NormalizedKnowledge;
  groups: Array<{ groupId: string; title: string; rules: Array<{ title: string; checkpoints: readonly string[] }> }>;
  contractText: string;
  clauses: Array<{ clauseNo?: string; text: string }>;
  contractType: string;
}

export interface ContractOrchestratorDeps {
  dataDir: string;
  readDocument?: (documentPath: string, sessionId: string) => Promise<OrchestratorDocument>;
  sendPrompt: (text: string, task: 'extract') => Promise<string>;
  law?: (args: {
    pointer: PinnedConfigSnapshot['lawLibrary'];
    snapshot: PinnedConfigSnapshot;
    userKey: string;
  }) => Promise<OrchestratorLawOutcome>;
  knowledge?: (args: OrchestratorKnowledgeInput) => Promise<RetrieveContractKnowledgeOutput>;
  now?: () => string;
  sleep?: (ms: number) => Promise<void>;
  emitProgress?: (progress: ContractProgress) => void;
  appendSessionEntry?: (customType: string, data: Record<string, unknown>) => Promise<void>;
  isCancelled?: () => boolean;
  assertOwned?: () => void;
  logger?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  groupTimeoutMs?: number;
  retryDelayMs?: number;
  maxGroupInputChars?: number;
  maxRulesPerGroup?: number;
}

export interface RunContractOrchestratorArgs {
  reviewId: string;
  sessionId: string;
  userKey: string;
  documentPath: string;
  input: ContractStartReviewInput;
  snapshot: PinnedConfigSnapshot;
  resume?: boolean;
  document?: OrchestratorDocument;
  runId?: string;
  scopeKey?: string;
}

export interface RuleGroup {
  id: string;
  title: string;
  category: EffectiveRule['category'];
  rules: EffectiveRule[];
}

/** 按 category 聚合 + 组内规则上限 MAX_RULES_PER_GROUP=8；组序稳定（分类常量序 + ruleId）。 */
export function groupRules(
  effectiveRules: EffectiveRuleSet | EffectiveRule[],
  opts: { maxRulesPerGroup?: number } = {},
): RuleGroup[] {
  const maxRules = Math.max(1, opts.maxRulesPerGroup ?? MAX_RULES_PER_GROUP);
  const rules = (Array.isArray(effectiveRules) ? effectiveRules : effectiveRules.rules)
    .filter((rule) => rule.enabled !== false);
  const byCategory = new Map<EffectiveRule['category'], EffectiveRule[]>();
  for (const rule of rules) {
    const list = byCategory.get(rule.category) ?? [];
    list.push(rule);
    byCategory.set(rule.category, list);
  }
  const groups: RuleGroup[] = [];
  const seenCategories = new Set<EffectiveRule['category']>();
  for (const category of [...RULE_CATEGORY_ORDER, ...byCategory.keys()]) {
    if (seenCategories.has(category)) continue;
    seenCategories.add(category);
    const list = byCategory.get(category);
    if (!list || list.length === 0) continue;
    const sorted = [...list].sort((a, b) => a.id.localeCompare(b.id));
    const chunks: EffectiveRule[][] = [];
    for (let i = 0; i < sorted.length; i += maxRules) chunks.push(sorted.slice(i, i + maxRules));
    chunks.forEach((chunk, index) => {
      groups.push({
        id: `g_${category}_${index + 1}`,
        title: index === 0 ? categoryLabel(category) : `${categoryLabel(category)}（${index + 1}）`,
        category,
        rules: chunk,
      });
    });
  }
  return groups;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultNow(): string {
  return new Date().toISOString();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

function isCancellation(error: unknown): boolean {
  return error instanceof ContractReviewCancelledError;
}

function isNoRetryError(error: unknown): boolean {
  if (error instanceof GroupTimeoutError) return true;
  if (error instanceof ContractReviewCancelledError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|abort|cancel|no longer bound|admission|not found|unauthorized|expired|revoked|permission|denied|登录已失效|会话已过期/i.test(message);
}

function humanErrorMessage(error: unknown, fallback = '审核执行失败，请稍后重试'): string {
  if (error instanceof ContractReviewError) return error.message;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const trimmed = message.trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || /\n\s+at\s/.test(trimmed) || /stack/i.test(trimmed)) {
    return fallback;
  }
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(onTimeout());
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function buildSkillPrompt(skill: string, payload: unknown): string {
  const json = JSON.stringify(payload);
  const head = skill.trimEnd();
  return head.startsWith('/skill:') ? `${head} ${json}` : `${head}\n\n${json}`;
}

function extractJsonValue(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch { /* continue */ }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch { /* continue */ }
  }
  const openIndex = (() => {
    const brace = trimmed.indexOf('{');
    const bracket = trimmed.indexOf('[');
    if (brace < 0) return bracket;
    if (bracket < 0) return brace;
    return Math.min(brace, bracket);
  })();
  if (openIndex < 0) return undefined;
  const open = trimmed[openIndex];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = openIndex; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(trimmed.slice(openIndex, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** 解析分组模型输出；不合法返回 null（触发 1 次重试）。 */
export function parseGroupModelOutput(raw: string): ReviewDraft[] | null {
  const parsed = extractJsonValue(raw);
  let entries: unknown[];
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (isRecord(parsed)) {
    if (Array.isArray(parsed.items)) entries = parsed.items;
    else if (Array.isArray(parsed.findings)) entries = parsed.findings;
    else if (Array.isArray(parsed.drafts)) entries = parsed.drafts;
    else if (typeof parsed.ruleId === 'string' && typeof parsed.quote === 'string') entries = [parsed];
    else return null;
  } else {
    return null;
  }
  const drafts: ReviewDraft[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) return null;
    if (typeof entry.ruleId !== 'string' || entry.ruleId.trim().length === 0) return null;
    if (typeof entry.quote !== 'string' || entry.quote.trim().length === 0) return null;
    if (entry.rationale !== undefined && typeof entry.rationale !== 'string') return null;
    if (entry.proposedText !== undefined && typeof entry.proposedText !== 'string') return null;
    if (entry.knowledgeRefIds !== undefined && (!Array.isArray(entry.knowledgeRefIds) || entry.knowledgeRefIds.some((id) => typeof id !== 'string'))) return null;
    if (entry.lawRefIds !== undefined && (!Array.isArray(entry.lawRefIds) || entry.lawRefIds.some((id) => typeof id !== 'string'))) return null;
    drafts.push({
      ...entry,
      rationale: typeof entry.rationale === 'string' ? entry.rationale : '',
    });
  }
  return drafts;
}

function defaultLawOutcome(snapshot: PinnedConfigSnapshot): OrchestratorLawOutcome {
  const pointer = snapshot.lawLibrary ?? { id: '', version: '', checksum: '' };
  try {
    const bundled = loadBundledLawSnapshot();
    const aligned = (!pointer.id || pointer.id === bundled.id)
      && (!pointer.version || pointer.version === bundled.version)
      && (!pointer.checksum || pointer.checksum === bundled.checksum);
    return {
      snapshot: bundled,
      citationAllowed: true,
      versionAligned: aligned,
      status: {
        versionAligned: aligned,
        snapshotValid: true,
        configVersion: pointer.version || null,
        ...(pointer.checksum ? { configChecksum: pointer.checksum } : {}),
        snapshotId: bundled.id,
        snapshotVersion: bundled.version,
        snapshotChecksum: bundled.checksum,
        snapshotSource: 'bundled',
      },
    };
  } catch {
    return {
      snapshot: null,
      citationAllowed: false,
      versionAligned: false,
      status: {
        versionAligned: false,
        snapshotValid: false,
        configVersion: pointer.version || null,
        ...(pointer.checksum ? { configChecksum: pointer.checksum } : {}),
        snapshotId: pointer.id ?? '',
        snapshotVersion: '',
        snapshotSource: 'none',
      },
    };
  }
}

function defaultKnowledgeStatus(knowledge: NormalizedKnowledge): KnowledgeStatus {
  const status = baseKnowledgeStatus(knowledge);
  if (status.datasetIds.length === 0) {
    status.degradedReason = status.missingDatasetCount > 0 ? 'no_accessible_dataset' : 'no_binding';
  } else {
    status.degradedReason = 'offline';
  }
  status.available = false;
  status.retrievedChunks = 0;
  return status;
}

function templateInputForResult(
  snapshot: PinnedConfigSnapshot,
): ReviewResultPackage['input']['template'] {
  const template = snapshot.source === 'enterprise' ? snapshot.config.templates?.[0] : undefined;
  if (!template) return null;
  if (template.templateAccess === 'ok') {
    return {
      templateAccess: 'ok',
      ...(template.templateId ? { templateId: template.templateId } : {}),
      ...(template.version ? { version: template.version } : {}),
      ...(template.documentName ? { documentName: template.documentName } : {}),
    };
  }
  return {
    templateAccess: template.templateAccess,
    ...(template.templateId ? { templateId: template.templateId } : {}),
  };
}

function buildClauseCandidates(
  evaluation: ContractEvaluation,
  group: RuleGroup,
): Array<{ text: string; clauseNo?: string; relevance: number; order: number }> {
  const keywords: string[] = [];
  for (const rule of group.rules) {
    if (rule.title.trim().length >= 2) keywords.push(rule.title.trim());
    const texts = [...rule.checkpoints, ...rule.checkPoints.map((cp) => cp.text)];
    for (const text of texts) {
      for (const piece of text.split(/[，。；：、,.;:\s]{1,}/u)) {
        const trimmed = piece.trim();
        if (trimmed.length >= 2 && trimmed.length <= 24 && !keywords.includes(trimmed)) keywords.push(trimmed);
      }
    }
  }
  const clauses = evaluation.clauses ?? [];
  const scored = clauses.map((clause, index) => {
    let relevance = 0;
    for (const keyword of keywords) {
      if (keyword && clause.text.includes(keyword)) relevance += 1;
    }
    return { text: clause.text, ...(clause.clauseNo ? { clauseNo: clause.clauseNo } : {}), relevance, order: index };
  });
  const matched = scored.filter((clause) => clause.relevance > 0);
  if (matched.length === 0) {
    // 无命中：只给合同首部（按文件顺序累积 ≤2000 字，不把远处大段/整份合同带进 prompt）
    const head: Array<{ text: string; clauseNo?: string; relevance: number; order: number }> = [];
    let headChars = 0;
    for (const clause of [...scored].sort((a, b) => a.order - b.order)) {
      if (head.length >= 2) break;
      if (headChars + clause.text.length > 2000) break;
      head.push(clause);
      headChars += clause.text.length;
    }
    if (head.length > 0) return head;
    return scored.slice(0, 1);
  }
  const selected = new Map<number, { text: string; clauseNo?: string; relevance: number; order: number }>();
  for (const hit of matched) {
    for (const index of [hit.order - 1, hit.order, hit.order + 1]) {
      if (index < 0 || index >= clauses.length) continue;
      if (selected.has(index)) continue;
      const candidate = scored[index]!;
      selected.set(index, candidate);
    }
  }
  return [...selected.values()]
    .sort((a, b) => b.relevance - a.relevance || a.order - b.order)
    .slice(0, 12);
}

function buildRuleView(group: RuleGroup) {
  return group.rules.map((rule) => ({
    ruleId: rule.id,
    title: rule.title,
    category: rule.category,
    severity: rule.severity,
    negotiationTier: rule.defaultTier,
    defaultTier: rule.defaultTier,
    checkpoints: rule.checkpoints,
    checkPoints: rule.checkPoints.map((cp) => ({
      checkpointId: cp.id,
      text: cp.text,
      legalBasisRefs: cp.legalBasisRefs,
    })),
    revisions: rule.revisions,
    basis: rule.basis,
  }));
}

function buildDeterministicView(evaluation: ContractEvaluation, ruleIds: Set<string>) {
  return evaluation.findings
    .filter((finding) => !finding.ruleId || ruleIds.has(finding.ruleId))
    .map((finding) => ({
      reviewPointId: finding.reviewPointId,
      ruleId: finding.ruleId,
      checkPointId: finding.checkPointId,
      severity: finding.severity,
      negotiationTier: finding.negotiationTier,
      quote: finding.quote,
      rationale: finding.rationale,
      anchor: {
        ...(finding.anchor.clauseNo ? { clauseNo: finding.anchor.clauseNo } : {}),
        ...(finding.anchor.page !== undefined ? { page: finding.anchor.page } : {}),
        charStart: finding.anchor.charStart,
        charEnd: finding.anchor.charEnd,
      },
    }));
}

function buildGroupPayload(args: {
  group: RuleGroup;
  snapshot: PinnedConfigSnapshot;
  evaluation: ContractEvaluation;
  input: { contractType: string; myRole: string };
  clauses: Array<{ text: string; clauseNo?: string; relevance: number; order: number }>;
  knowledgeChunks: KnowledgeChunk[];
  lawHits: LawHit[];
  maxChars: number;
}): { payload: Record<string, unknown>; overflow: boolean } {
  const { group, evaluation, input, lawHits } = args;
  const rulesView = buildRuleView(group);
  const deterministic = buildDeterministicView(evaluation, new Set(group.rules.map((rule) => rule.id)));
  const clippedLawHits = lawHits.map((hit) => ({
    refId: hit.entryId,
    entryId: hit.entryId,
    lawName: hit.lawName,
    articleNo: hit.articleNo,
    version: hit.version,
    checksum: hit.checksum,
    quote: hit.quote.length > MAX_LAW_QUOTE_CHARS ? hit.quote.slice(0, MAX_LAW_QUOTE_CHARS) : hit.quote,
  }));
  const knowledgeView = (limit: number) => args.knowledgeChunks.slice(0, limit).map((chunk) => ({
    refId: chunk.refId,
    datasetId: chunk.datasetId,
    documentId: chunk.documentId,
    documentName: chunk.documentName,
    ...(chunk.chunkId ? { chunkId: chunk.chunkId } : {}),
    quote: chunk.quote.length > MAX_KNOWLEDGE_CHUNK_CHARS ? chunk.quote.slice(0, MAX_KNOWLEDGE_CHUNK_CHARS) : chunk.quote,
    ...(chunk.score !== undefined ? { score: chunk.score } : {}),
  }));

  const build = (clauses: typeof args.clauses, knowledgeLimit: number): Record<string, unknown> => ({
    group: { groupId: group.id, title: group.title, category: group.category },
    contractType: input.contractType,
    myRole: input.myRole,
    rules: rulesView,
    clauses: clauses.map((clause) => ({
      ...(clause.clauseNo ? { clauseNo: clause.clauseNo } : {}),
      text: clause.text,
    })),
    deterministicFindings: deterministic,
    lawHits: clippedLawHits,
    knowledgeChunks: knowledgeView(knowledgeLimit),
    outputSchema: {
      items: [{
        ruleId: 'string，必须是输入 rules 中的 ruleId',
        checkpointRef: 'string，输入 rules[].checkPoints[].checkpointId（原样返回）',
        quote: 'string，合同原文连续子串（用于回查）',
        rationale: 'string，为什么（中文）',
        lawRefIds: 'string[]?，只能从输入 lawHits[].refId 选择；无依据输出 [] 并写 legalBasisStatus:"not_found"',
        knowledgeRefIds: 'string[]?，只能从输入 knowledgeChunks[].refId 选择',
        confidence: 'number? 0..1',
        proposedText: 'string?，仅当规则 revisions 建议槽为空时允许补充最小改动',
      }],
      notes: '只返回本组规则内的项；不要回写 severity/negotiationTier；禁止凭记忆编造法条/案例；无法条依据写「未在法规库找到对应依据」；模板只读。',
    },
    instructions: '严格输出 JSON（{"items":[...]}）；不改级/档；不覆盖规则 proposedText；只引用输入 lawHits/knowledgeChunks。',
  });

  const knowledgeLimits = [MAX_KNOWLEDGE_CHUNKS_IN_PROMPT, 3, 1];
  let clauses = [...args.clauses];
  for (const limit of knowledgeLimits) {
    const payload = build(clauses, limit);
    if (JSON.stringify(payload).length <= args.maxChars) {
      return { payload, overflow: false };
    }
  }
  // 预算仍超：按规则命中度降权整条移除条款片段（不截断条款/规则中段）
  const orderedDrop = [...clauses].sort((a, b) => a.relevance - b.relevance || b.order - a.order);
  for (const drop of orderedDrop) {
    clauses = clauses.filter((entry) => entry !== drop);
    const payload = build(clauses, 1);
    if (JSON.stringify(payload).length <= args.maxChars) {
      return { payload, overflow: false };
    }
  }
  return { payload: build(clauses, 1), overflow: true };
}

function serializeDiagnostics(d: DiagnosticsSummary): DiagnosticsSummary {
  return {
    droppedUnverified: d.droppedUnverified,
    fuzzyAnchored: d.fuzzyAnchored,
    gradeOverridden: d.gradeOverridden,
    failedGroups: d.failedGroups,
    droppedCitations: d.droppedCitations,
    skippedRules: d.skippedRules,
    skippedCheckers: d.skippedCheckers,
    unknownSeedRuleIds: [...d.unknownSeedRuleIds],
    templateChecksSkipped: d.templateChecksSkipped,
    ...(d.templateCheckSkipReason !== undefined ? { templateCheckSkipReason: d.templateCheckSkipReason } : {}),
    unboundFillableUnresolved: d.unboundFillableUnresolved,
  };
}

function evaluationFromStored(raw: NonNullable<Awaited<ReturnType<typeof readEngineSnapshot>>>): ContractEvaluation | null {
  try {
    const candidate = raw as unknown as ContractEvaluation;
    if (!candidate || typeof candidate !== 'object') return null;
    if (!Array.isArray(candidate.findings) || !Array.isArray(candidate.checks) || !Array.isArray(candidate.clauses)) return null;
    if (!candidate.elements || typeof candidate.elements !== 'object') return null;
    if (!candidate.stats || typeof candidate.stats !== 'object') return null;
    return candidate;
  } catch {
    return null;
  }
}

function effectiveRulesFromStored(raw: EffectiveRuleSet | null): EffectiveRuleSet | null {
  if (!raw) return null;
  if (!Array.isArray(raw.rules) || !Array.isArray(raw.allRules)) return null;
  if (!raw.diagnostics || !Array.isArray(raw.diagnostics.unknownSeedRuleIds)) return null;
  return raw;
}

export async function runContractOrchestrator(
  args: RunContractOrchestratorArgs,
  deps: ContractOrchestratorDeps,
): Promise<ReviewResultPackage | null> {
  assertReviewId(args.reviewId);
  const now = deps.now ?? defaultNow;
  const sleep = deps.sleep ?? defaultSleep;
  const dataDir = deps.dataDir;
  const { reviewId, sessionId, userKey, snapshot } = args;
  const resume = args.resume === true;
  const runId = args.runId ?? `run_${randomUUID()}`;
  const maxChars = deps.maxGroupInputChars ?? MAX_GROUP_INPUT_CHARS;
  const groupTimeoutMs = deps.groupTimeoutMs ?? GROUP_TIMEOUT_MS;
  const retryDelayMs = deps.retryDelayMs ?? RETRY_DELAY_MS;

  const assertActive = (): void => {
    if (deps.isCancelled?.()) throw new ContractReviewCancelledError();
    deps.assertOwned?.();
    if (deps.isCancelled?.()) throw new ContractReviewCancelledError();
  };

  let progress: ContractProgress | null = null;
  let progressPersisted = false;
  const writeProgressState = async (
    mutate: (current: ContractProgress) => ContractProgress,
    persist = true,
  ): Promise<ContractProgress> => {
    const current = progress ?? createInitialProgress({ reviewId, sessionId, runId, now: now() });
    const next = mutate(current);
    progress = next;
    if (persist) {
      progressPersisted = true;
      await writeProgress(dataDir, userKey, reviewId, next).catch((error) => {
        deps.logger?.('warn', 'write progress failed', { reviewId, error: humanErrorMessage(error) });
      });
      try { deps.emitProgress?.(cloneProgress(next)); } catch { /* ignore */ }
      try {
        await deps.appendSessionEntry?.('contract_progress', {
          reviewId,
          status: next.status,
          phase: next.phase,
          stages: next.stages,
          groups: next.groups,
          updatedAt: next.updatedAt,
          ...(next.error ? { error: next.error } : {}),
        });
      } catch { /* session entry best-effort */ }
    }
    return next;
  };

  const setPhase = async (phase: ContractProgress['phase']): Promise<void> => {
    await writeProgressState((current) => advanceProgressPhase(current, phase, now()));
  };

  try {
    // ── 0) resume 校验：不新建/不覆盖原快照 ─────────────────────────────
    const existingMeta = await readReviewMeta(dataDir, userKey, reviewId);
    if (resume) {
      if (!existingMeta.ok) {
        throw new ContractReviewError('RESUME_META_MISSING', '审核记录缺失或已损坏，无法继续审核，请重新发起审核');
      }
      if (existingMeta.meta.sessionId !== sessionId || existingMeta.meta.userKey !== userKey) {
        throw new ContractReviewError('RESUME_FORBIDDEN', '无权继续该审核，请使用原会话与原账号');
      }
      if (existingMeta.meta.scopeKey && args.scopeKey && existingMeta.meta.scopeKey !== args.scopeKey) {
        throw new ContractReviewError('RESUME_FORBIDDEN', '无权继续该审核，请使用原会话与原账号');
      }
    }
    const snapshotOnDisk = await readPinnedSnapshot(dataDir, userKey, reviewId);
    // resume 以原快照续跑：handler 已强制校验磁盘快照；orchestrator 直接调用时允许使用传入的原快照。
    if (resume && !snapshotOnDisk.ok && !snapshot) {
      throw new ContractReviewError('RESUME_SNAPSHOT_MISSING', snapshotOnDisk.message);
    }
    const effectiveSnapshot = snapshotOnDisk.ok ? snapshotOnDisk.snapshot : snapshot;
    const pinned = effectiveSnapshot ?? snapshot;
    if (!pinned) throw new ContractReviewError('CONFIG_SNAPSHOT_MISSING', '配置快照缺失，无法继续审核，请重新发起审核');

    const existingProgress = resume ? await readProgress(dataDir, userKey, reviewId) : null;
    progress = existingProgress
      ? { ...existingProgress, runId, status: 'running', error: undefined, updatedAt: now() }
      : createInitialProgress({ reviewId, sessionId, runId, now: now() });

    // ── 1) prepare + parse ──────────────────────────────────────────────
    // resume 在文档 sha 校验通过前不写 progress/meta（不覆盖既有进度/结果）。
    if (!resume) {
      await setPhase('prepare');
      await setPhase('parse');
    }
    let document: OrchestratorDocument;
    if (args.document) {
      document = args.document;
    } else {
      if (!deps.readDocument) {
        throw new ContractReviewError('DOCUMENT_READ_UNAVAILABLE', '文档解析服务暂不可用，请稍后重试');
      }
      const documentPath = args.documentPath || (existingMeta.ok ? existingMeta.meta.documentPath : '');
      try {
        assertActive();
        document = await deps.readDocument(documentPath, sessionId);
      } catch (error) {
        if (isCancellation(error) || deps.isCancelled?.()) throw new ContractReviewCancelledError();
        throw new ContractReviewError('DOCUMENT_PARSE_FAILED', humanErrorMessage(error, '合同文档解析失败，请确认文件可读后重试'));
      }
    }
    if (!document?.structure || typeof document.structure.text !== 'string') {
      throw new ContractReviewError('DOCUMENT_PARSE_FAILED', '合同文档解析失败（未生成结构化文本），请确认文件格式后重试');
    }
    const structure = document.structure;
    const documentSha = document.sha256 ?? sha256Hex(structure.text);
    const parserVersion = document.parserVersion ?? structure.parserVersion ?? 'unknown';
    const fileName = document.fileName || basename(args.documentPath || (existingMeta.ok ? existingMeta.meta.documentPath : '') || 'contract');
    const kind: 'pdf' | 'docx' | 'txt' = document.kind === 'pdf' || document.kind === 'docx' ? document.kind : 'txt';

    if (resume) {
      if (!existingMeta.ok) {
        throw new ContractReviewError('RESUME_META_MISSING', '审核记录缺失或已损坏，无法继续审核，请重新发起审核');
      }
      const previousSha = existingMeta.meta.document?.sha256;
      if (previousSha && previousSha !== documentSha) {
        throw new ContractReviewError('RESUME_DOCUMENT_CHANGED', '原文档内容已变化，无法继续审核，请重新发起审核');
      }
      await setPhase('prepare');
      await setPhase('parse');
    }

    const config: NormalizedContractConfig = pinned.config;
    const enterprise = pinned.source === 'enterprise';
    const company = enterprise
      ? { legalName: config.company?.legalName ?? '', aliases: [...(config.company?.aliases ?? [])] }
      : { legalName: '', aliases: [] };

    // 写入/更新 meta（提前持久化 document/input，供 resume 校验）
    const baseMeta = existingMeta.ok
      ? existingMeta.meta
      : createReviewMeta({
          reviewId,
          sessionId,
          userKey,
          ...(args.scopeKey ? { scopeKey: args.scopeKey } : {}),
          documentPath: args.documentPath,
          input: args.input ?? {},
          snapshot: pinned,
          now: now(),
          fileName,
          kind,
        });
    let meta = {
      ...baseMeta,
      documentPath: args.documentPath || baseMeta.documentPath,
      document: {
        fileName,
        path: args.documentPath || baseMeta.documentPath,
        kind,
        sha256: documentSha,
        ...(document.pageCount !== undefined ? { pageCount: document.pageCount } : {}),
        parserVersion,
      },
      seedVersion: pinned.seedVersion || getSeedVersion(),
      configSource: enterprise ? 'enterprise' as const : 'builtin' as const,
      configVersion: enterprise ? (pinned.configVersion ?? config.configVersion ?? null) : null,
      status: 'running' as const,
    };
    await writeReviewMeta(dataDir, userKey, meta);
    // 结构单一真相：把本次审核真实使用的 DocumentStructure（含 parserVersion/text sha）
    // 原子写入 reviewDir/structure.json，导出只读该文件，禁止导出时另起 pdfjs 重解析。
    await writeDocumentStructure(dataDir, userKey, reviewId, structure, { parserVersion, source: 'review' });

    await writeProgressState((current) => ({
      ...current,
      stages: current.stages.map((stage) => (stage.id === 'parse' ? { ...stage, state: 'done' as const } : stage)),
    }));

    // ── 2) deterministic ───────────────────────────────────────────────
    await setPhase('deterministic');
    assertActive();
    const clausesSplit = splitClauses(structure);
    const detection = detectContractType({ structure, fileName });
    const inputContractType = args.input?.contractType;
    const contractType = inputContractType ?? detection.contractType;
    // N2/B12：只有用户实际改了类型（与确定性识别结果不同）才记 source='user'；
    // 未改（含 UI 预览回传同一值）仍记录 detected/fallback。
    const userChangedContractType = inputContractType !== undefined
      && inputContractType !== detection.contractType;
    const contractTypeSource: ReviewResultPackage['input']['contractTypeSource'] = userChangedContractType
      ? 'user'
      : detection.source;
    const contractTypeConfidence = userChangedContractType ? 1 : detection.confidence;
    const detectedRole = detectMyRoleFromElements(structure, company, clausesSplit);
    const myRole = args.input?.myRole ?? detectedRole ?? config.role?.defaultOurRole ?? 'party_b';
    const businessLines = normalizeBusinessLines(
      args.input?.businessLines !== undefined ? args.input.businessLines : (config.businessLines ?? []),
    );
    const template: TemplateModel | null = enterprise ? (config.templates?.[0] ?? null) : null;

    let effectiveRules: EffectiveRuleSet | null = null;
    let evaluation: ContractEvaluation | null = null;
    if (resume) {
      effectiveRules = effectiveRulesFromStored(await readEffectiveRules(dataDir, userKey, reviewId));
      const storedEngine = await readEngineSnapshot(dataDir, userKey, reviewId);
      evaluation = storedEngine ? evaluationFromStored(storedEngine) : null;
    }
    if (!effectiveRules) {
      const seed = loadSeed();
      effectiveRules = resolveEffectiveRules(
        seed,
        enterprise
          ? {
              reviewRules: config.reviewRules ?? [],
              businessLines,
              checklistName: config.checklistName,
            }
          : null,
        { contractType, myRole, businessLines },
      );
      await writeEffectiveRules(dataDir, userKey, reviewId, effectiveRules);
    }
    if (!evaluation) {
      evaluation = evaluateContract({
        structure,
        effectiveRules,
        input: {
          contractType,
          myRole,
          businessLines,
          template,
        },
        company: enterprise ? company : null,
        template,
      });
      await writeEngineSnapshot(dataDir, userKey, reviewId, evaluation);
    }
    const templateCheck: TemplateCheckSummary = evaluation.templateCheck ?? (() => {
      const outcome = runTemplateCheck({
        structure,
        template,
        effectiveRules,
        clauses: clausesSplit,
      });
      evaluation!.templateCheck = outcome.summary;
      evaluation!.templateDiagnostics = outcome.diagnostics;
      return outcome.summary;
    })();
    const templateDiagnostics = evaluation.templateDiagnostics;

    meta = {
      ...meta,
      input: {
        ...(args.input ?? {}),
        contractType,
        myRole,
        businessLines,
      },
      engineVersion: evaluation.engineVersion,
      updatedAt: now(),
    };
    await writeReviewMeta(dataDir, userKey, meta);
    await writeProgressState((current) => ({
      ...current,
      stages: current.stages.map((stage) => (stage.id === 'checklist' ? { ...stage, state: 'active' as const } : stage)),
    }));

    // ── 3) retrieve（法规 + 企业知识）─────────────────────────────────
    await setPhase('retrieve');
    assertActive();
    const groups = groupRules(effectiveRules, {
      ...(deps.maxRulesPerGroup !== undefined ? { maxRulesPerGroup: deps.maxRulesPerGroup } : {}),
    });

    let lawOutcome: OrchestratorLawOutcome;
    if (deps.law) {
      try {
        lawOutcome = await deps.law({
          pointer: pinned.lawLibrary,
          snapshot: pinned,
          userKey,
        });
      } catch (error) {
        deps.logger?.('warn', 'law resolver failed; fallback bundled', { error: humanErrorMessage(error) });
        lawOutcome = defaultLawOutcome(pinned);
      }
    } else {
      lawOutcome = defaultLawOutcome(pinned);
    }
    const lawHitsByGroup = new Map<string, LawHit[]>();
    const allLawHits: LawHit[] = [];
    const seenHitIds = new Set<string>();
    for (const group of groups) {
      if (!lawOutcome.citationAllowed || !lawOutcome.snapshot) {
        lawHitsByGroup.set(group.id, []);
        continue;
      }
      const hints = group.rules.flatMap((rule) => rule.checkPoints.flatMap((cp) => cp.legalBasisRefs));
      const keywords = group.rules.flatMap((rule) => [rule.title, ...rule.checkpoints]);
      const hits = lookupLaw(lawOutcome.snapshot, {
        hints,
        keywords,
        limit: 8,
      });
      lawHitsByGroup.set(group.id, hits);
      for (const hit of hits) {
        if (seenHitIds.has(hit.entryId)) continue;
        seenHitIds.add(hit.entryId);
        allLawHits.push(hit);
      }
    }

    let knowledgeOutput: RetrieveContractKnowledgeOutput;
    if (deps.knowledge) {
      try {
        assertActive();
        knowledgeOutput = await deps.knowledge({
          knowledge: pinned.config.knowledge,
          groups: groups.map((group) => ({
            groupId: group.id,
            title: group.title,
            rules: group.rules.map((rule) => ({ title: rule.title, checkpoints: rule.checkpoints })),
          })),
          contractText: structure.text,
          clauses: clausesSplit.map((clause) => ({
            ...(clause.clauseNo ? { clauseNo: clause.clauseNo } : {}),
            text: clause.text,
          })),
          contractType,
        });
      } catch (error) {
        if (isCancellation(error) || deps.isCancelled?.()) throw new ContractReviewCancelledError();
        deps.logger?.('warn', 'knowledge retrieve failed; degrade', { error: humanErrorMessage(error) });
        const status = defaultKnowledgeStatus(pinned.config.knowledge);
        status.degradedReason = 'retrieval_failed';
        knowledgeOutput = {
          chunksByGroup: {},
          chunks: [],
          queries: [],
          status,
          degradedReason: 'retrieval_failed',
        };
      }
    } else {
      knowledgeOutput = {
        chunksByGroup: {},
        chunks: [],
        queries: [],
        status: defaultKnowledgeStatus(pinned.config.knowledge),
        degradedReason: defaultKnowledgeStatus(pinned.config.knowledge).degradedReason,
      };
    }
    const knowledgeChunksByGroup = knowledgeOutput.chunksByGroup ?? {};
    const allKnowledgeChunks: RecheckKnowledgeChunk[] = (knowledgeOutput.chunks ?? []).map((chunk) => ({ ...chunk }));
    const chunkIds = new Set(allKnowledgeChunks.map((chunk) => chunk.refId));
    if (chunkIds.size === 0) {
      for (const list of Object.values(knowledgeChunksByGroup)) {
        for (const chunk of list) {
          if (!chunkIds.has(chunk.refId)) {
            chunkIds.add(chunk.refId);
            allKnowledgeChunks.push({ ...chunk });
          }
        }
      }
    }

    // ── 4) review（LLM 分组串行；预算/重试/超时/取消/断点）────────────
    await setPhase('review');
    await writeProgressState((current) => addProgressGroups(current, groups.map((group) => ({ id: group.id, title: group.title })), now()));
    if (resume) {
      const existingProgress = progress!;
      await writeProgressState((current) => ({
        ...current,
        startedAt: existingProgress.startedAt,
      }), false);
    }

    const llmDrafts: ReviewDraft[] = [];
    let failedGroups = 0;
    let groupsSucceeded = 0;

    const callModelForSubgroup = async (group: RuleGroup, subRules: EffectiveRule[]): Promise<{ drafts: ReviewDraft[]; attempts: number }> => {
      const subGroup: RuleGroup = { ...group, rules: subRules };
      const lawHits = lawHitsByGroup.get(group.id) ?? [];
      const knowledgeChunks = (knowledgeChunksByGroup[group.id] ?? []).slice(0, MAX_KNOWLEDGE_CHUNKS_IN_PROMPT);
      const clauseCandidates = buildClauseCandidates(evaluation!, subGroup);
      const built = buildGroupPayload({
        group: subGroup,
        snapshot: pinned,
        evaluation: evaluation!,
        input: { contractType, myRole },
        clauses: clauseCandidates,
        knowledgeChunks,
        lawHits,
        maxChars,
      });
      if (built.overflow && subGroup.rules.length > 1) {
        const half = Math.ceil(subGroup.rules.length / 2);
        const left = await callModelForSubgroup({ ...subGroup, rules: subGroup.rules.slice(0, half) }, subGroup.rules.slice(0, half));
        assertActive();
        const right = await callModelForSubgroup({ ...subGroup, rules: subGroup.rules.slice(half) }, subGroup.rules.slice(half));
        return { drafts: [...left.drafts, ...right.drafts], attempts: left.attempts + right.attempts };
      }
      const payload = built.payload;
      const prompt = buildSkillPrompt('/skill:contract_review_group', payload);
      let lastError: unknown;
      let attempts = 0;
      for (let attempt = 0; attempt < 2; attempt++) {
        assertActive();
        attempts = attempt + 1;
        await writeProgressState((current) => updateProgressGroup(current, group.id, {
          state: 'running',
          attempts: current.groups.find((entry) => entry.id === group.id)?.attempts
            ? current.groups.find((entry) => entry.id === group.id)!.attempts + 1
            : attempts,
          error: undefined,
        }, now()));
        try {
          let promptPromise: Promise<string>;
          try {
            promptPromise = Promise.resolve(deps.sendPrompt(prompt, 'extract'));
          } catch (error) {
            promptPromise = Promise.reject(error);
          }
          // 避免超时后的迟到 rejection 形成未处理拒绝
          promptPromise.catch(() => undefined);
          const raw = await withTimeout(promptPromise, groupTimeoutMs, () => new GroupTimeoutError());
          assertActive();
          const drafts = parseGroupModelOutput(raw);
          if (!drafts) throw new GroupOutputError();
          return { drafts, attempts };
        } catch (error) {
          if (isCancellation(error) || deps.isCancelled?.()) throw new ContractReviewCancelledError();
          lastError = error;
          if (error instanceof GroupOutputError) {
            if (attempt === 0 && retryDelayMs > 0) await sleep(retryDelayMs);
            continue;
          }
          if (isNoRetryError(error)) break;
          if (attempt === 0 && retryDelayMs > 0) await sleep(retryDelayMs);
        }
      }
      throw lastError instanceof Error ? lastError : new Error('分组审查失败');
    };

    for (const group of groups) {
      assertActive();
      const partial = resume ? await readPartialGroup(dataDir, userKey, reviewId, group.id) : null;
      if (resume && partial && partial.status === 'completed') {
        const drafts = partial.drafts.filter((draft): draft is ReviewDraft => isRecord(draft));
        llmDrafts.push(...drafts);
        groupsSucceeded++;
        await writeProgressState((current) => updateProgressGroup(current, group.id, {
          state: 'done',
          attempts: partial.attempts,
          error: undefined,
        }, now()));
        continue;
      }
      const existingGroupProgress = progress!.groups.find((entry) => entry.id === group.id);
      await writeProgressState((current) => updateProgressGroup(current, group.id, {
        state: 'running',
        attempts: existingGroupProgress?.attempts ?? 0,
        error: undefined,
      }, now()));
      try {
        const result = await callModelForSubgroup(group, group.rules);
        const totalAttempts = (existingGroupProgress?.attempts ?? 0) + result.attempts;
        llmDrafts.push(...result.drafts);
        groupsSucceeded++;
        await writePartialGroup(dataDir, userKey, reviewId, {
          schemaVersion: 1,
          reviewId,
          groupId: group.id,
          status: 'completed',
          drafts: result.drafts,
          attempts: totalAttempts,
          updatedAt: now(),
        }).catch((error) => deps.logger?.('warn', 'write partial group failed', { groupId: group.id, error: humanErrorMessage(error) }));
        await writeProgressState((current) => updateProgressGroup(current, group.id, {
          state: 'done',
          attempts: totalAttempts,
          error: undefined,
        }, now()));
      } catch (error) {
        if (isCancellation(error) || deps.isCancelled?.()) throw new ContractReviewCancelledError();
        failedGroups++;
        const message = humanErrorMessage(error, '该分组审查失败');
        await writePartialGroup(dataDir, userKey, reviewId, {
          schemaVersion: 1,
          reviewId,
          groupId: group.id,
          status: 'failed',
          drafts: [],
          attempts: 2,
          error: message,
          updatedAt: now(),
        }).catch(() => undefined);
        await writeProgressState((current) => updateProgressGroup(current, group.id, {
          state: 'failed',
          error: message,
        }, now()));
      }
    }
    await writeProgressState((current) => ({
      ...current,
      stages: current.stages.map((stage) => (stage.id === 'verify' ? { ...stage, state: 'done' as const } : stage)),
    }));

    // ── 5) verify（证据回查/去重/锁级/引用校验）───────────────────────
    await setPhase('verify');
    assertActive();
    const initialDiagnostics: Partial<DiagnosticsSummary> = {
      failedGroups,
      skippedRules: effectiveRules.diagnostics?.skippedRules ?? 0,
      skippedCheckers: effectiveRules.diagnostics?.skippedCheckers ?? 0,
      unknownSeedRuleIds: [...(effectiveRules.diagnostics?.unknownSeedRuleIds ?? [])],
      templateChecksSkipped: templateDiagnostics?.templateChecksSkipped ?? templateCheck.status !== 'evaluated',
      ...(templateDiagnostics?.templateCheckSkipReason ?? templateCheck.reason
        ? { templateCheckSkipReason: templateDiagnostics?.templateCheckSkipReason ?? templateCheck.reason }
        : {}),
      unboundFillableUnresolved: templateDiagnostics?.unboundFillableUnresolved ?? templateCheck.fillable.unresolved ?? 0,
    };
    const rechecked = recheckReviewItems({
      structure,
      effectiveRules,
      deterministicFindings: evaluation.findings,
      llmDrafts,
      lawHits: allLawHits,
      lawSnapshot: lawOutcome.citationAllowed ? lawOutcome.snapshot : null,
      knowledgeChunks: allKnowledgeChunks,
      diagnostics: initialDiagnostics,
    });
    const items: ReviewItem[] = rechecked.items;
    const status: ReviewResultPackage['status'] = failedGroups === 0
      ? 'completed'
      : (groupsSucceeded > 0 || items.length > 0 ? 'partial' : 'failed');

    // ── 6) finalize ────────────────────────────────────────────────────
    await setPhase('finalize');
    assertActive();
    const baseKnowledge = knowledgeOutput.status ?? defaultKnowledgeStatus(pinned.config.knowledge);
    const finalKnowledgeStatus = {
      ...baseKnowledge,
      datasetIds: [...(pinned.config.knowledge.datasetIds ?? baseKnowledge.datasetIds ?? [])],
      datasets: (pinned.config.knowledge.datasets ?? baseKnowledge.datasets ?? []).map((d) => ({ ...d })),
      missingDatasetCount: pinned.config.knowledge.missingDatasetCount ?? baseKnowledge.missingDatasetCount ?? 0,
      datasetIdsEmptySemantics: 'none' as const,
      topK: pinned.config.knowledge.topK ?? baseKnowledge.topK,
      similarityThreshold: pinned.config.knowledge.similarityThreshold ?? baseKnowledge.similarityThreshold,
      retrievedChunks: allKnowledgeChunks.length,
      configured: baseKnowledge.configured,
      available: baseKnowledge.available,
      ...(baseKnowledge.degradedReason ? { degradedReason: baseKnowledge.degradedReason } : {}),
    };
    const resultInput: ReviewResultPackage['input'] = {
      contractType,
      contractTypeSource,
      contractTypeConfidence,
      myRole,
      myRoleLabel: myRole === 'party_a' ? '甲方' : '乙方',
      businessLines,
      template: templateInputForResult(pinned),
      checklistLabel: enterprise
        ? (config.checklistName?.trim() || '企业审查清单')
        : '通用内置清单',
    };
    const packageValue: ReviewResultPackage = {
      schemaVersion: 2,
      reviewId,
      sessionId,
      seedVersion: pinned.seedVersion || getSeedVersion(),
      configVersion: enterprise ? (pinned.configVersion ?? config.configVersion ?? null) : null,
      configSource: enterprise ? 'enterprise' : 'builtin',
      ...(enterprise && pinned.updatedAt ? { configUpdatedAt: pinned.updatedAt } : {}),
      ...(enterprise && pinned.publishedAt ? { configPublishedAt: pinned.publishedAt } : {}),
      ...(enterprise && pinned.publishedBy ? { configPublishedBy: { ...pinned.publishedBy } } : {}),
      lawLibraryVersion: lawOutcome.snapshot?.version ?? lawOutcome.status.snapshotVersion ?? '',
      generatedAt: now(),
      status,
      input: resultInput,
      document: {
        fileName,
        kind,
        ...(document.pageCount !== undefined ? { pageCount: document.pageCount } : {}),
        sha256: documentSha,
        parserVersion,
      },
      summary: rechecked.summary,
      elements: evaluation.elements,
      templateCheck,
      items,
      knowledgeStatus: finalKnowledgeStatus,
      lawLibraryStatus: lawOutcome.status,
      diagnostics: serializeDiagnostics(rechecked.diagnostics),
    };

    let normalized: ReviewResultPackage;
    try {
      normalized = normalizeReviewPackage(packageValue);
    } catch (error) {
      throw new ContractReviewError('RESULT_INVALID', `审查结果格式校验失败，未写入结果：${humanErrorMessage(error)}`);
    }
    await writeResultPackage(dataDir, userKey, reviewId, normalized);
    await updateReviewMeta(dataDir, userKey, reviewId, { status }, now());
    const finalProgress = markProgressStatus(
      advanceProgressPhase(progress!, 'finalize', now()),
      status,
      now(),
    );
    await writeProgressState(() => finalProgress);
    try {
      await deps.appendSessionEntry?.('contract_review', {
        reviewId,
        status,
        configVersion: normalized.configVersion,
        configSource: normalized.configSource,
        seedVersion: normalized.seedVersion,
        lawLibraryVersion: normalized.lawLibraryVersion,
        summary: normalized.summary,
      });
    } catch { /* best-effort */ }
    return normalized;
  } catch (error) {
    if (isCancellation(error) || deps.isCancelled?.()) {
      const cancelledProgress = progress
        ? markProgressStatus(progress, 'cancelled', now())
        : markProgressStatus(createInitialProgress({ reviewId, sessionId, runId, now: now() }), 'cancelled', now());
      await writeProgress(dataDir, userKey, reviewId, cancelledProgress).catch(() => undefined);
      try { deps.emitProgress?.(cloneProgress(cancelledProgress)); } catch { /* ignore */ }
      try {
        await deps.appendSessionEntry?.('contract_progress', {
          reviewId,
          status: 'cancelled',
          phase: cancelledProgress.phase,
          stages: cancelledProgress.stages,
          groups: cancelledProgress.groups,
          updatedAt: cancelledProgress.updatedAt,
        });
      } catch { /* ignore */ }
      await updateReviewMeta(dataDir, userKey, reviewId, { status: 'cancelled' }, now()).catch(() => null);
      return null;
    }
    // resume 在解析/文档指纹校验阶段即失败：不覆盖既有 progress/meta（原结果/进度保持不变）。
    if (resume && !progressPersisted) {
      if (error instanceof ContractReviewError) throw error;
      throw new ContractReviewError('RESUME_FAILED', humanErrorMessage(error, '无法继续审核，请重新发起审核'));
    }
    const message = humanErrorMessage(error, '审核执行失败，请稍后重试');
    const failedProgress = progress
      ? markProgressStatus(progress, 'failed', now(), { code: 'REVIEW_FAILED', message })
      : markProgressStatus(createInitialProgress({ reviewId, sessionId, runId, now: now() }), 'failed', now(), {
          code: 'REVIEW_FAILED',
          message,
        });
    await writeProgress(dataDir, userKey, reviewId, failedProgress).catch(() => undefined);
    try { deps.emitProgress?.(cloneProgress(failedProgress)); } catch { /* ignore */ }
    try {
      await deps.appendSessionEntry?.('contract_progress', {
        reviewId,
        status: 'failed',
        phase: failedProgress.phase,
        stages: failedProgress.stages,
        groups: failedProgress.groups,
        error: failedProgress.error,
        updatedAt: failedProgress.updatedAt,
      });
      await deps.appendSessionEntry?.('contract_review', {
        reviewId,
        status: 'failed',
        error: failedProgress.error,
      });
    } catch { /* ignore */ }
    await updateReviewMeta(dataDir, userKey, reviewId, { status: 'failed' }, now()).catch(() => null);
    if (error instanceof ContractReviewError) throw error;
    throw new ContractReviewError('REVIEW_FAILED', message);
  }
}

/** 供测试/上层读取已落盘结果（不暴露 store 细节）。 */
export async function loadStoredResult(
  dataDir: string,
  userKey: string,
  reviewId: string,
): Promise<ReviewResultPackage | null> {
  const read = await readResultPackage(dataDir, userKey, reviewId);
  return read.ok ? read.result : null;
}

export { readPinnedSnapshot, readProgress };
