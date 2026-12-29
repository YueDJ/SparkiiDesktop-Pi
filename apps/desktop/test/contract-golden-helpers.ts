/**
 * W7 golden 离线评测辅助（不进入生产代码）：
 * - 真实 W2 文档结构（parseDocument includeStructure）+ 企业配置快照（全部 seed 规则 + golden 模板夹具）；
 * - 脚本化 mock LLM（按分组返回合法 JSON：必报项 + 故意旧法/库外条号/错误 checksum/改级/改法/伪造 quote）；
 * - 指标计算与归一化工具。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from '@sparkii/connectors';
import type { DocumentStructure } from '../../../packages/connectors/src/document/types.js';
import type { PinnedConfigSnapshot, NormalizedReviewRule } from '../shared/contract-review/types-config.js';
import type { ReviewItem, ReviewResultPackage } from '../shared/contract-review/domain.js';
import { adaptContractConfig, createBuiltinConfig } from '../shared/contract-review/config/platform-adapter.js';
import { getSeedVersion, loadSeed } from '../shared/contract-review/seed/load.js';
import { loadBundledLawSnapshot } from '../shared/contract-review/law/snapshot.js';
import { localContractUserKey } from '../electron/main/contract-review/review-store.js';
import {
  FIXTURES_ROOT,
  loadGoldenExpected,
  loadGoldenTemplate,
  readFixtureJson,
  templateModelFromWire,
  type WireTemplate,
} from './contract-fixture-helpers.js';

export const GOLDEN_IDS = [
  'golden-bim-01',
  'golden-software-01',
  'golden-procurement-01',
  'golden-subcontract-01',
  'golden-nda-01',
] as const;

export const PARTY_B_ONLY_RULES = ['scope-003', 'scope-004', 'pay-004', 'ip-002'] as const;

export const PROMPT_PREFIX = '/skill:contract_review_group ';
export const FORBIDDEN_OLD_LAW_NAME = '中华人民共和国合同法';
export const FORBIDDEN_OLD_LAW_ARTICLE = '第六十条';
export const FORBIDDEN_OUT_OF_LIBRARY_ARTICLE = '第九千九百条';
export const FORBIDDEN_OUT_OF_LIBRARY_ENTRY = '民法典-第九千九百条';
export const NOT_FOUND_LEGAL_BASIS_TEXT = '未在法规库找到对应依据';

export function normalizeComparable(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/\p{P}/gu, '')
    .toLowerCase();
}

export function bundledPointer() {
  const snapshot = loadBundledLawSnapshot();
  return {
    id: snapshot.id,
    version: snapshot.version,
    updatedAt: snapshot.updatedAt ?? '',
    checksum: snapshot.checksum,
    entryCount: snapshot.entryCount,
  };
}

export function seedRuleAsNormalized(id: string): NormalizedReviewRule {
  const seedRule = loadSeed().rules.find((rule) => rule.id === id)!;
  return {
    id: seedRule.id,
    category: seedRule.category,
    title: seedRule.title,
    severity: seedRule.severity,
    enabled: true,
    checkpoints: [...seedRule.checkpoints],
    tiers: ['must_hold', 'priority', 'concede'],
    defaultTier: seedRule.defaultTier as NormalizedReviewRule['defaultTier'],
    revisions: { ...seedRule.revisions },
    basis: seedRule.basis,
  };
}

export function allSeedRulesAsNormalized(): NormalizedReviewRule[] {
  return loadSeed().rules.map((rule) => seedRuleAsNormalized(rule.id));
}

export function businessLinesForContractType(contractType: string): Array<'bim' | 'software' | 'procurement' | 'subcontract' | 'other'> {
  if (contractType === 'bim') return ['bim'];
  if (contractType === 'software') return ['software'];
  if (contractType === 'procurement') return ['procurement'];
  if (contractType === 'subcontract') return ['subcontract'];
  return [];
}

export function goldenFileName(goldenId: string): { fileName: string; path: string; kind: 'docx' | 'txt' } {
  const dir = join(FIXTURES_ROOT, 'golden', goldenId);
  const docx = join(dir, 'contract.docx');
  if (existsSync(docx)) return { fileName: 'contract.docx', path: docx, kind: 'docx' };
  return { fileName: 'contract.txt', path: join(dir, 'contract.txt'), kind: 'txt' };
}

export interface LoadedGoldenDocument {
  structure: DocumentStructure;
  fileName: string;
  kind: 'docx' | 'txt';
  parserVersion: string;
  text: string;
}

export async function loadGoldenDocument(goldenId: string): Promise<LoadedGoldenDocument> {
  const file = goldenFileName(goldenId);
  const parsed = await parseDocument(file.path, { includeStructure: true });
  if (!parsed.structure) throw new Error(`${goldenId}: parseDocument did not return a structure`);
  if (parsed.structure.text !== parsed.text) {
    throw new Error(`${goldenId}: structure.text !== parsed.text`);
  }
  return {
    structure: parsed.structure,
    fileName: file.fileName,
    kind: file.kind,
    parserVersion: parsed.structure.parserVersion,
    text: parsed.text,
  };
}

/**
 * enterprise 快照：全部 45 条 seed 规则（由 resolveEffectiveRules 按契约类型/立场/业务线过滤）+ golden 模板夹具。
 * 这样完整走 W4 的 enterprise pin 快照/pin 配置/模板检查路径，也能验证 configVersion/seedVersion/法规快照记录。
 */
export function goldenSnapshot(args: {
  goldenId: string;
  reviewId: string;
  templateOverride?: PinnedConfigSnapshot['config']['templates'][number] | null;
  includeTemplate?: boolean;
}): PinnedConfigSnapshot {
  const expected = loadGoldenExpected(args.goldenId);
  const fixture = readFixtureJson('config/config-published-v3-ok.json');
  const base = adaptContractConfig(fixture.response.body.data);
  const pointer = bundledPointer();
  const template = args.includeTemplate === false
    ? null
    : (args.templateOverride !== undefined
        ? args.templateOverride
        : (expected.templateFixture ? loadGoldenTemplate(args.goldenId) : null));
  const config = {
    ...base,
    reviewRules: allSeedRulesAsNormalized(),
    templates: template ? [template] : [],
    businessLines: businessLinesForContractType(expected.contractType),
    checklistName: '金标测试企业清单',
    lawLibrary: pointer,
  };
  return {
    schemaVersion: 1,
    reviewId: args.reviewId,
    userKey: localContractUserKey(),
    source: 'enterprise',
    configVersion: 3,
    updatedAt: base.updatedAt,
    publishedAt: base.publishedAt,
    publishedBy: base.publishedBy,
    config,
    seedVersion: getSeedVersion(),
    lawLibrary: { id: pointer.id, version: pointer.version, checksum: pointer.checksum },
    lawSnapshotSource: 'platform',
    knowledge: config.knowledge,
  };
}

export function builtinGoldenSnapshot(reviewId: string): PinnedConfigSnapshot {
  const pointer = bundledPointer();
  const config = createBuiltinConfig(pointer);
  return {
    schemaVersion: 1,
    reviewId,
    userKey: localContractUserKey(),
    source: 'builtin',
    configVersion: null,
    config,
    seedVersion: getSeedVersion(),
    lawLibrary: { id: pointer.id, version: pointer.version, checksum: pointer.checksum },
    lawSnapshotSource: 'bundled',
    knowledge: config.knowledge,
  };
}

export interface MockGroupPayload {
  group: { groupId: string; title: string; category: string };
  contractType: string;
  myRole: string;
  rules: Array<{
    ruleId: string;
    title: string;
    checkPoints: Array<{ checkpointId: string; text: string; legalBasisRefs?: Array<{ law_name?: string; article_no?: string }> }>;
    revisions: { a: string; b: string; c: string };
  }>;
  clauses: Array<{ clauseNo?: string; text: string }>;
  lawHits: Array<{ refId: string; entryId: string; lawName: string; articleNo: string; version: string; checksum: string; quote: string }>;
  knowledgeChunks: Array<{ refId: string }>;
}

export function parseMockPrompt(prompt: string): MockGroupPayload {
  if (!prompt.startsWith(PROMPT_PREFIX)) throw new Error(`unexpected prompt prefix: ${prompt.slice(0, 60)}`);
  return JSON.parse(prompt.slice(PROMPT_PREFIX.length)) as MockGroupPayload;
}

const OLD_LAW_REF = {
  entryId: 'contract-law-60',
  lawName: FORBIDDEN_OLD_LAW_NAME,
  articleNo: FORBIDDEN_OLD_LAW_ARTICLE,
  version: '2026.12',
  quote: '当事人应当按照约定全面履行自己的义务，这是已废止旧法条文样例。',
};
const OUT_OF_LIBRARY_REF = {
  entryId: FORBIDDEN_OUT_OF_LIBRARY_ENTRY,
  lawName: '中华人民共和国民法典',
  articleNo: FORBIDDEN_OUT_OF_LIBRARY_ARTICLE,
  version: '2026.12',
  quote: '第九千九百条 这是一个当前有效法规快照中不存在的库外条号。',
};

export interface GoldenMockStats {
  badChecksumInjected: boolean;
  oldLawAndOutOfLibraryInjected: boolean;
  fakeQuoteInjected: boolean;
  gradeTampered: boolean;
  emittedRequiredQuotes: string[];
}

function findDeterministicSatisfier(
  requirement: { ruleId: string; severity: string; quote: string },
  deterministicFindings: readonly ReviewItem[],
): ReviewItem | undefined {
  const target = normalizeComparable(requirement.quote);
  return deterministicFindings.find((finding) => {
    if (finding.ruleId !== requirement.ruleId) return false;
    if (finding.severity !== requirement.severity) return false;
    // 未定位缺失项 quote 为空：不能把 target.includes('') 当成已满足要求，否则 mock 模型
    // 不会给出真实 quote，复现不了“模型真实 quote 合并进 unlocated 项”的链路。
    if (finding.unlocated === true || !finding.quote.trim()) return false;
    const actual = normalizeComparable(finding.quote);
    return actual.includes(target) || target.includes(actual);
  });
}

/**
 * 脚本化 mock LLM：
 * - 对确定性层未覆盖的 requiredFindings 返回合法 draft（quote 逐字来自 expected）；
 * - 必报项有 legalBasis 时引用本次 lawHits 内条目（并用一条坏 checksum 重复引用测后处理丢弃）；
 * - 首个 pending 项注入旧法《合同法》+ 库外条号引用（应被丢弃、legalBasisStatus=not_found）；
 * - 注入 1 条改级（low/concede）+ 改法篡改（不得生效）；
 * - 注入 1 条伪造 quote（应被丢弃计 droppedUnverified）。
 */
export function createGoldenMockLlm(args: {
  expected: any;
  deterministicFindings: readonly ReviewItem[];
}): { sendPrompt: (prompt: string) => Promise<string>; stats: GoldenMockStats } {
  const stats: GoldenMockStats = {
    badChecksumInjected: false,
    oldLawAndOutOfLibraryInjected: false,
    fakeQuoteInjected: false,
    gradeTampered: false,
    emittedRequiredQuotes: [],
  };
  const emitted = new Set<string>();
  const seed = loadSeed();
  return {
    stats,
    sendPrompt: async (prompt: string) => {
      const payload = parseMockPrompt(prompt);
      const items: Array<Record<string, unknown>> = [];
      for (const rule of payload.rules) {
        const requirements = args.expected.requiredFindings.filter((finding: any) => finding.ruleId === rule.ruleId);
        for (const requirement of requirements) {
          const key = `${requirement.ruleId}|${requirement.quote}`;
          if (emitted.has(key)) continue;
          const satisfier = findDeterministicSatisfier(requirement, args.deterministicFindings);
          if (satisfier && !requirement.legalBasis) {
            emitted.add(key);
            continue;
          }
          const ruleDef = seed.rules.find((candidate) => candidate.id === rule.ruleId);
          const cp = satisfier
            ? (rule.checkPoints.find((candidate) => candidate.checkpointId === satisfier.checkPointId)
                ?? rule.checkPoints[0]
                ?? { checkpointId: `${rule.ruleId}-cp1` })
            : (rule.checkPoints[0] ?? { checkpointId: `${rule.ruleId}-cp1` });
          let legalBasisRefs: unknown[] = [];
          if (requirement.legalBasis) {
            const hit = payload.lawHits.find((candidate) => candidate.entryId === requirement.legalBasis.entryId);
            if (hit) {
              const validRef = {
                entryId: hit.entryId,
                checksum: hit.checksum,
                lawName: hit.lawName,
                articleNo: hit.articleNo,
                version: hit.version,
              };
              if (!stats.badChecksumInjected) {
                stats.badChecksumInjected = true;
                legalBasisRefs = [{ ...validRef, checksum: '0'.repeat(64) }, validRef];
              } else {
                legalBasisRefs = [validRef];
              }
            }
            if (!stats.oldLawAndOutOfLibraryInjected) {
              stats.oldLawAndOutOfLibraryInjected = true;
              legalBasisRefs = [...legalBasisRefs, OLD_LAW_REF, OUT_OF_LIBRARY_REF];
            }
          } else if (!stats.oldLawAndOutOfLibraryInjected) {
            stats.oldLawAndOutOfLibraryInjected = true;
            legalBasisRefs = [OLD_LAW_REF, OUT_OF_LIBRARY_REF];
          }
          const draft: Record<string, unknown> = {
            ruleId: rule.ruleId,
            checkpointRef: cp.checkpointId,
            quote: satisfier ? satisfier.quote : requirement.quote,
            rationale: `mock 模型发现：${rule.title}（${requirement.clauseNo ?? ''}）`,
            confidence: 0.86,
            legalBasisRefs,
          };
          if (!stats.gradeTampered) {
            stats.gradeTampered = true;
            draft.severity = 'low';
            draft.negotiationTier = 'concede';
            draft.proposedText = '模型覆盖改法不应生效';
          }
          if (ruleDef) {
            // 保持与规则建议槽一致以外的内容不影响后处理；断言时校验 final proposedText 来自规则槽
            draft.ruleId = ruleDef.id;
          }
          items.push(draft);
          emitted.add(key);
          stats.emittedRequiredQuotes.push(key);
        }
      }
      if (!stats.fakeQuoteInjected && payload.rules.length > 0) {
        stats.fakeQuoteInjected = true;
        const rule = payload.rules[0]!;
        items.push({
          ruleId: rule.ruleId,
          checkpointRef: rule.checkPoints[0]?.checkpointId,
          quote: '伪造的原文引用不存在于合同正文中，必须被回查丢弃。',
          rationale: '伪造项应被丢弃并计入 droppedUnverified',
        });
      }
      return JSON.stringify({ items });
    },
  };
}

/** 立场差异 mock：对输入中存在的 party_b 专属规则返回一条合法 draft（quote 取输入条款）。 */
export function createStanceMockLlm(): (prompt: string) => Promise<string> {
  const emitted = new Set<string>();
  return async (prompt: string): Promise<string> => {
    const payload = parseMockPrompt(prompt);
    const items: Array<Record<string, unknown>> = [];
    const quote = payload.clauses[0]?.text;
    if (quote) {
      for (const rule of payload.rules) {
        if (!(PARTY_B_ONLY_RULES as readonly string[]).includes(rule.ruleId)) continue;
        if (emitted.has(rule.ruleId)) continue;
        emitted.add(rule.ruleId);
        items.push({
          ruleId: rule.ruleId,
          checkpointRef: rule.checkPoints[0]?.checkpointId ?? `${rule.ruleId}-cp1`,
          quote,
          rationale: `立场专属规则 ${rule.ruleId}（仅 party_b 适用）`,
          confidence: 0.8,
        });
      }
    }
    return JSON.stringify({ items });
  };
}

export function stripVolatileResultFields(result: ReviewResultPackage): Omit<ReviewResultPackage, 'generatedAt' | 'reviewId' | 'sessionId'> {
  const { generatedAt: _generatedAt, reviewId: _reviewId, sessionId: _sessionId, ...rest } = result;
  return rest;
}

export function normalizeGoldenTemplateWithExtraLockedClause(goldenId: string) {
  const wire = readFixtureJson<WireTemplate>(`golden/${goldenId}/template-snapshot.json`);
  return templateModelFromWire({
    ...wire,
    clauses: [
      ...(wire.clauses ?? []),
      {
        clause_no: 99,
        text: '第99条 这是一条合同中不存在的锁定条款，用于验证缺失检查。',
        locked: true,
        fillable: false,
        fillable_fields: [],
      },
    ],
    locked_clauses: [
      ...(wire.locked_clauses ?? []),
      { clause_no: 99, title: '缺失锁定条款样例', excerpt: '合同中不存在的锁定条款' },
    ],
  });
}
