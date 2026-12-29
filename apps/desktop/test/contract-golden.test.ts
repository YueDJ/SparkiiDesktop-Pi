/**
 * W7 金标离线评测（CI 可跑、不依赖网络/真实模型）：
 * - 真实 W2 文档结构（parseDocument includeStructure）+ W3 引擎/模板/法规 + W4 编排全链路；
 * - 脚本化 mock LLM 固定输出（含旧法/库外条号/坏 checksum/改级/改法/伪造 quote）；
 * - 断言 requiredFindings 召回 100%、陷阱全部触发、误报受控、引用 100% 可回源、定位准确、重复运行一致；
 * - 合成金标未经法务签认，仅作引擎/陷阱逻辑门槛，不宣称真实召回率。
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import {
  GOLDEN_IDS,
  FORBIDDEN_OLD_LAW_ARTICLE,
  FORBIDDEN_OLD_LAW_NAME,
  FORBIDDEN_OUT_OF_LIBRARY_ARTICLE,
  FORBIDDEN_OUT_OF_LIBRARY_ENTRY,
  NOT_FOUND_LEGAL_BASIS_TEXT,
  PARTY_B_ONLY_RULES,
  businessLinesForContractType,
  createGoldenMockLlm,
  createStanceMockLlm,
  goldenSnapshot,
  loadGoldenDocument,
  normalizeComparable,
  normalizeGoldenTemplateWithExtraLockedClause,
  stripVolatileResultFields,
  type LoadedGoldenDocument,
} from './contract-golden-helpers.js';
import { runContractOrchestrator } from '../electron/main/contract-review/orchestrator.js';
import {
  localContractUserKey,
  readResultPackage,
  reviewDirPath,
} from '../electron/main/contract-review/review-store.js';
import { loadGoldenExpected, loadGoldenTemplate, readFixtureJson } from './contract-fixture-helpers.js';
import { evaluateContract } from '../shared/contract-review/engine/evaluate.js';
import { detectContractType } from '../shared/contract-review/engine/contract-type.js';
import { extractDateFacts } from '../shared/contract-review/engine/extract-elements.js';
import { splitClauses } from '../shared/contract-review/engine/clause-split.js';
import { loadSeed, getSeedVersion } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import { loadBundledLawSnapshot } from '../shared/contract-review/law/snapshot.js';
import { formatLegalBasisRefs, validateCitations } from '../shared/contract-review/law/validate-citations.js';
import { findLawEntryById, lookupLaw } from '../shared/contract-review/law/lookup.js';
import { parseReviewPackage } from '../shared/contract-review/result/schema.js';
import type { ReviewItem, ReviewResultPackage } from '../shared/contract-review/domain.js';
import type { DocumentStructure } from '../../../packages/connectors/src/document/types.js';
import type { PinnedConfigSnapshot } from '../shared/contract-review/types-config.js';

const USER_KEY = localContractUserKey();
const LAW_SNAPSHOT = loadBundledLawSnapshot();
const SEED = loadSeed();

interface GoldenContext {
  id: string;
  expected: any;
  doc: LoadedGoldenDocument;
  snapshotId: string;
}

const contexts = new Map<string, GoldenContext>();

let dir = '';
let reviewCounter = 0;

function nextReviewId(): string {
  reviewCounter += 1;
  return `rv_${String(reviewCounter).padStart(8, '0')}-1111-4111-8111-${String(reviewCounter).padStart(12, '0')}`;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'contract-golden-'));
  for (const id of GOLDEN_IDS) {
    const [doc, expected] = await Promise.all([loadGoldenDocument(id), Promise.resolve(loadGoldenExpected(id))]);
    contexts.set(id, { id, expected, doc, snapshotId: id });
  }
});

afterAll(async () => {
  if (dir) await removeTempTree(dir);
});

function effectiveRulesFor(ctx: GoldenContext, myRole: 'party_a' | 'party_b' = ctx.expected.myRole) {
  const businessLines = businessLinesForContractType(ctx.expected.contractType);
  const snapshot = goldenSnapshot({ goldenId: ctx.id, reviewId: 'rv_prepare_only', includeTemplate: false });
  return resolveEffectiveRules(
    SEED,
    {
      reviewRules: snapshot.config.reviewRules ?? [],
      businessLines,
      checklistName: snapshot.config.checklistName,
    },
    { contractType: ctx.expected.contractType, myRole, businessLines },
  );
}

function deterministicEvaluation(ctx: GoldenContext) {
  const businessLines = businessLinesForContractType(ctx.expected.contractType);
  const template = ctx.expected.templateFixture ? loadGoldenTemplate(ctx.id) : null;
  const rules = effectiveRulesFor(ctx);
  return evaluateContract({
    structure: ctx.doc.structure,
    effectiveRules: rules,
    input: { contractType: ctx.expected.contractType, myRole: ctx.expected.myRole, businessLines },
    company: null,
    template,
  });
}

async function runGolden(
  ctx: GoldenContext,
  opts: {
    subDir: string;
    reviewId: string;
    sessionId: string;
    now: string;
    sendPrompt: (prompt: string) => Promise<string>;
    myRole?: 'party_a' | 'party_b';
    templateOverride?: PinnedConfigSnapshot['config']['templates'][number] | null;
  },
): Promise<{ result: ReviewResultPackage; reviewId: string; dataDir: string; engineBytes: Buffer }> {
  const dataDir = join(dir, opts.subDir);
  const snapshot = goldenSnapshot({
    goldenId: ctx.id,
    reviewId: opts.reviewId,
    ...(opts.templateOverride !== undefined ? { templateOverride: opts.templateOverride } : {}),
  });
  const businessLines = businessLinesForContractType(ctx.expected.contractType);
  const result = await runContractOrchestrator({
    reviewId: opts.reviewId,
    sessionId: opts.sessionId,
    userKey: USER_KEY,
    documentPath: ctx.doc.fileName,
    input: {
      myRole: opts.myRole ?? ctx.expected.myRole,
      businessLines,
    },
    snapshot,
    document: {
      structure: ctx.doc.structure,
      fileName: ctx.doc.fileName,
      kind: ctx.doc.kind,
      parserVersion: ctx.doc.parserVersion,
    },
  }, {
    dataDir,
    sendPrompt: opts.sendPrompt,
    sleep: async () => undefined,
    retryDelayMs: 0,
    now: () => opts.now,
  });
  expect(result).not.toBeNull();
  const engineBytes = await readFile(join(reviewDirPath(dataDir, USER_KEY, opts.reviewId), 'engine.json'));
  return { result: result!, reviewId: opts.reviewId, dataDir, engineBytes };
}

function matchesRequirement(item: ReviewItem, requirement: any): boolean {
  if (item.ruleId !== requirement.ruleId) return false;
  // 未定位缺失项 quote 为空：不能让 target.includes('') 把每个要求都误匹配上。
  if (item.unlocated === true || !item.quote.trim()) return false;
  if (item.severity !== requirement.severity) return false;
  if (requirement.tier && item.negotiationTier !== requirement.tier) return false;
  const actual = normalizeComparable(item.quote);
  const target = normalizeComparable(requirement.quote);
  return actual.includes(target) || target.includes(actual);
}

function allLegalBasisRefs(result: ReviewResultPackage) {
  return result.items.flatMap((item) => item.legalBasisRefs.map((ref) => ({ ref, item })));
}

function assertAllQuotesAnchored(result: ReviewResultPackage, structure: DocumentStructure): void {
  for (const item of result.items) {
    if (item.unlocated === true) {
      // 未定位（缺失类）项不伪造原文引用：空 quote + anchor verified=false + anchorStatus=unlocated。
      expect(item.quote, `${result.reviewId}/${item.reviewPointId} unlocated quote empty`).toBe('');
      expect(item.anchor.verified, `${item.reviewPointId} unlocated anchor verified=false`).toBe(false);
      expect(item.details?.anchorStatus, `${item.reviewPointId} unlocated anchorStatus`).toBe('unlocated');
      expect(item.quote, `${item.reviewPointId} must not quote signature`).not.toMatch(/授权代表（签字）|签署日期|甲方（盖章）|乙方（盖章）/);
    } else {
      expect(item.quote.length, `${result.reviewId}/${item.reviewPointId} empty quote`).toBeGreaterThan(0);
      expect(item.anchor.verified, `${item.reviewPointId} anchor verified`).toBe(true);
      expect(item.anchor.confidence, `${item.reviewPointId} anchor confidence`).toBe('exact');
      expect(item.anchor.ambiguous, `${item.reviewPointId} anchor ambiguous`).toBeFalsy();
      const slice = structure.text.slice(item.anchor.charStart, item.anchor.charEnd);
      expect(normalizeComparable(slice), `${item.reviewPointId} slice===quote`).toBe(normalizeComparable(item.quote));
      expect(normalizeComparable(structure.text).includes(normalizeComparable(item.quote)), `${item.reviewPointId} quote in source`).toBe(true);
    }
    expect(item.legalBasisStatus).toBe(item.legalBasisRefs.length > 0 ? 'found' : 'not_found');
    expect(formatLegalBasisRefs(item.legalBasisRefs)).toBe(
      item.legalBasisRefs.length > 0
        ? item.legalBasisRefs.map((ref) => `《${ref.lawName}》${ref.articleNo}（v${ref.version}）`).join('；')
        : NOT_FOUND_LEGAL_BASIS_TEXT,
    );
  }
}

function assertCitationsSourceable(result: ReviewResultPackage): void {
  const refs = allLegalBasisRefs(result);
  for (const { ref, item } of refs) {
    const entry = findLawEntryById(LAW_SNAPSHOT, ref.entryId);
    expect(entry, `${item.reviewPointId} entryId ${ref.entryId} in bundled snapshot`).toBeDefined();
    expect(ref.checksum, `${ref.entryId} checksum`).toBe(entry!.checksum);
    expect(ref.lawName).toBe(entry!.law_name);
    expect(ref.articleNo).toBe(entry!.article_no);
    expect(ref.version).toBe(LAW_SNAPSHOT.version);
    expect(normalizeComparable(entry!.text).includes(normalizeComparable(ref.quote)), `${ref.entryId} quote in entry.text`).toBe(true);
    const refsInItemEvidence = item.evidence.filter((ev) => ev.kind === 'law').map((ev) => (ev as any).ref.entryId);
    expect(refsInItemEvidence).toContain(ref.entryId);
  }
}

function assertNoForbiddenCitations(result: ReviewResultPackage, expected: any): void {
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain(FORBIDDEN_OLD_LAW_NAME);
  expect(serialized).not.toContain(FORBIDDEN_OLD_LAW_ARTICLE);
  expect(serialized).not.toContain(FORBIDDEN_OUT_OF_LIBRARY_ARTICLE);
  expect(serialized).not.toContain(FORBIDDEN_OUT_OF_LIBRARY_ENTRY);
  for (const forbidden of expected.forbiddenCitations ?? []) {
    if (forbidden.lawName === FORBIDDEN_OLD_LAW_NAME) {
      expect(serialized).not.toContain(forbidden.lawName);
    }
    expect(serialized).not.toContain(forbidden.articleNo);
    if (forbidden.entryId) expect(serialized).not.toContain(forbidden.entryId);
    for (const item of result.items) {
      for (const ref of item.legalBasisRefs) {
        expect(ref.lawName === forbidden.lawName && ref.articleNo === forbidden.articleNo).toBe(false);
        expect(ref.articleNo).not.toBe(forbidden.articleNo);
        if (forbidden.entryId) expect(ref.entryId).not.toBe(forbidden.entryId);
      }
    }
  }
}

function assertLockedToRules(result: ReviewResultPackage, effectiveRuleIds: Set<string>): void {
  const rulesById = new Map(SEED.rules.map((rule) => [rule.id, rule]));
  for (const item of result.items) {
    if (!item.ruleId) continue;
    expect(effectiveRuleIds.has(item.ruleId), `${item.ruleId} is applicable`).toBe(true);
    const rule = rulesById.get(item.ruleId);
    if (!rule) continue;
    expect(item.severity, `${item.ruleId} severity locked`).toBe(rule.severity);
    expect(item.negotiationTier, `${item.ruleId} tier locked`).toBe(rule.defaultTier);
    const slot = rule.defaultTier === 'must_hold' || rule.defaultTier === 'legal_confirm'
      ? 'a'
      : rule.defaultTier === 'priority'
        ? 'b'
        : 'c';
    expect(item.proposedText, `${item.ruleId} proposedText authority`).toBe(rule.revisions[slot]);
    expect(item.proposedText).not.toBe('模型覆盖改法不应生效');
    expect(item.legalConfirmDefault).toBe(rule.defaultTier === 'legal_confirm');
    if (item.legalConfirmDefault) {
      expect(item.escalation.required).toBe(item.needsConfirm);
    } else {
      expect(item.legalConfirmDefault).toBe(false);
    }
  }
}

function assertExpectedElements(ctx: GoldenContext, result: ReviewResultPackage): void {
  const expectedElements = ctx.expected.expectedElements;
  const elements = result.elements;
  if (expectedElements.amount === null) {
    expect(elements.amount, `${ctx.id} amount null`).toBeUndefined();
  } else if (expectedElements.amount) {
    expect(elements.amount, `${ctx.id} amount`).toBeDefined();
    if (expectedElements.amount.numeric !== undefined) {
      expect(elements.amount!.numeric, `${ctx.id} amount numeric`).toBe(expectedElements.amount.numeric);
    }
    if (expectedElements.amount.currency) {
      expect(elements.amount!.currency, `${ctx.id} amount currency`).toBe(expectedElements.amount.currency);
    }
    if (expectedElements.amount.chineseUppercase) {
      expect(elements.amount!.upperCase, `${ctx.id} amount uppercase`).toBe(expectedElements.amount.chineseUppercase);
    }
  }
  const expectedNodes = expectedElements.paymentNodes ?? [];
  expect(elements.paymentNodes.map((node) => node.percent), `${ctx.id} payment percents`).toEqual(
    expectedNodes.map((node: any) => node.percent),
  );
  for (let i = 0; i < expectedNodes.length; i++) {
    expect(elements.paymentNodes[i]!.condition, `${ctx.id} payment trigger #${i}`).toBe(expectedNodes[i].trigger);
    expect(elements.paymentNodes[i]!.anchor?.verified).toBe(true);
  }
  if (expectedElements.signDate) expect(elements.signDate, `${ctx.id} signDate`).toBe(expectedElements.signDate);
  if (expectedElements.effectiveDate) expect(elements.effectiveDate, `${ctx.id} effectiveDate`).toBe(expectedElements.effectiveDate);
  const dates = extractDateFacts(ctx.doc.structure, splitClauses(ctx.doc.structure));
  if (expectedElements.signDate) expect(dates.signDate).toBe(expectedElements.signDate);
  if (expectedElements.effectiveDate) expect(dates.effectiveDate).toBe(expectedElements.effectiveDate);
  const dateToChinese = (iso: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!m) return iso;
    return `${m[1]}年${Number(m[2])}月${Number(m[3])}日`;
  };
  const deliveryExpected = expectedElements.deliveryDate ?? expectedElements.launchDate;
  if (deliveryExpected) {
    if (dates.deliveryDate) {
      expect(dates.deliveryDate, `${ctx.id} deliveryDate`).toBe(deliveryExpected);
    } else {
      expect(ctx.doc.text.replace(/\s+/g, '')).toContain(dateToChinese(deliveryExpected));
    }
  }
  if (expectedElements.acceptanceDate) {
    if (dates.acceptanceDate) {
      expect(dates.acceptanceDate, `${ctx.id} acceptanceDate`).toBe(expectedElements.acceptanceDate);
    } else {
      expect(ctx.doc.text.replace(/\s+/g, '')).toContain(dateToChinese(expectedElements.acceptanceDate));
    }
  }
  if (expectedElements.expiryDate) {
    expect(ctx.doc.text.replace(/\s+/g, '')).toContain(dateToChinese(expectedElements.expiryDate));
  }
  if (expectedElements.confidentialityTerm) {
    expect(elements.confidentiality?.term, `${ctx.id} confidentiality term`).toContain(expectedElements.confidentialityTerm);
  }
  if (expectedElements.governingCourt) {
    expect(ctx.doc.text).toContain(expectedElements.governingCourt);
  }
  if (expectedElements.partyNameFull) {
    expect(ctx.doc.text).toContain(expectedElements.partyNameFull);
    expect(elements.parties.some((party) => party.name === expectedElements.partyNameFull)).toBe(true);
  }
  if (expectedElements.partyNameAliasInSignature) {
    expect(ctx.doc.text).toContain(expectedElements.partyNameAliasInSignature);
  }
  for (const tableExpected of ctx.expected.tables ?? []) {
    expect(tableExpected.fixture).toBe(ctx.doc.fileName);
    const tables = ctx.doc.structure.tables ?? [];
    expect(tables.length, `${ctx.id} tables`).toBeGreaterThanOrEqual(1);
    const table = tables[0]!;
    expect(table.rows.length).toBe(tableExpected.expectRows);
    expect(table.rows.every((row) => row.cells.length === tableExpected.expectCols)).toBe(true);
    if (expectedElements.tableTotal !== undefined) {
      const total = table.rows
        .filter((row) => /^\d+$/.test(row.cells[0]?.text ?? ''))
        .reduce((sum, row) => sum + Number((row.cells[row.cells.length - 1]?.text ?? '').replace(/,/g, '')), 0);
      expect(total).toBe(expectedElements.tableTotal);
    }
  }
}

function assertTraps(ctx: GoldenContext, result: ReviewResultPackage, evaluation: ReturnType<typeof deterministicEvaluation>): void {
  const traps: string[] = ctx.expected.traps ?? [];
  for (const trap of traps) {
    if (trap === 'amount-case-mismatch') {
      const item = result.items.find((candidate) => candidate.ruleId === 'pay-001' && candidate.source.includes('deterministic'));
      expect(item, `${ctx.id} amount-case-mismatch finding`).toBeDefined();
      expect(item!.severity).toBe('high');
      expect(item!.quote).toContain('壹佰贰拾万元整');
      expect(item!.quote).toContain('¥1,000,000');
      expect(item!.rationale).toMatch(/不一致|差额/);
    } else if (trap === 'payment-percent-sum') {
      const item = result.items.find((candidate) => candidate.ruleId === 'pay-003' && candidate.source.includes('deterministic'));
      expect(item, `${ctx.id} payment-percent-sum finding`).toBeDefined();
      expect(item!.severity).toBe('high');
      expect(item!.quote).toContain('30%');
      expect(item!.quote).toContain('40%');
      expect(item!.rationale).toContain('110%');
    } else if (trap === 'date-order') {
      const items = result.items.filter((candidate) => candidate.ruleId === 'delivery-001' && candidate.source.includes('deterministic'));
      expect(items.length, `${ctx.id} date-order findings`).toBeGreaterThanOrEqual(2);
      expect(items.some((item) => item.rationale.includes('签订日期') && item.rationale.includes('生效日期'))).toBe(true);
      expect(items.some((item) => item.rationale.includes('交付日期') && item.rationale.includes('验收日期'))).toBe(true);
    } else if (trap === 'party-consistency') {
      const item = result.items.find((candidate) => candidate.ruleId === 'gen-002' && candidate.source.includes('deterministic'));
      expect(item, `${ctx.id} party-consistency finding`).toBeDefined();
      expect(item!.quote).toContain('华筑数字工程');
      expect(item!.rationale).toMatch(/不一致|全称/);
    } else if (trap === 'wording-prohibited') {
      const expectedTerms: Record<string, Array<{ ruleId: string; term: string }>> = {
        'golden-bim-01': [{ ruleId: 'change-002', term: '另行协商' }],
        'golden-software-01': [
          { ruleId: 'delivery-002', term: '甲方满意' },
          { ruleId: 'software-001', term: '按甲方要求开发全部' },
        ],
        'golden-procurement-01': [{ ruleId: 'change-002', term: '另行协商' }],
        'golden-subcontract-01': [{ ruleId: 'change-002', term: '另行协商' }],
        'golden-nda-01': [
          { ruleId: 'ip-003', term: '无限制使用' },
          { ruleId: 'scope-003', term: '按甲方要求提供全部' },
          { ruleId: 'change-002', term: '另行协商' },
        ],
      };
      for (const probe of expectedTerms[ctx.id]) {
        const item = result.items.find((candidate) => candidate.ruleId === probe.ruleId
          && candidate.rationale.includes('禁用/高风险措辞')
          && candidate.rationale.includes(probe.term));
        expect(item, `${ctx.id} wording-prohibited ${probe.ruleId}/${probe.term}`).toBeDefined();
      }
    } else if (trap === 'template-lock-changed') {
      expect(result.templateCheck.status).toBe('evaluated');
      expect(result.templateCheck.locked).toEqual({ total: 3, passed: 2, changed: 1, missing: 0 });
      const item = result.items.find((candidate) => candidate.ruleId === 'gen-001' && candidate.checkPointId === 'cp-template-lock-changed');
      expect(item, `${ctx.id} template-lock-changed finding`).toBeDefined();
      expect(item!.source).toContain('deterministic');
      expect(item!.rationale).toMatch(/被修改|缺失/);
      expect(result.items.some((candidate) => candidate.ruleId === 'gen-001' && candidate.checkPointId === 'cp-template-fillable-missing')).toBe(false);
      expect(result.items.some((candidate) => candidate.ruleId === 'gen-001' && candidate.checkPointId === 'cp-template-mismatch')).toBe(false);
    } else if (trap === 'template-fillable-missing') {
      expect(result.templateCheck.status).toBe('evaluated');
      expect(result.templateCheck.locked).toEqual({ total: 3, passed: 3, changed: 0, missing: 0 });
      expect(result.templateCheck.fillable).toMatchObject({ total: 1, filled: 0, missing: 1 });
      const item = result.items.find((candidate) => candidate.ruleId === 'gen-001' && candidate.checkPointId === 'cp-template-fillable-missing');
      expect(item, `${ctx.id} template-fillable-missing finding`).toBeDefined();
      expect(item!.source).toContain('deterministic');
      expect(item!.quote).toContain('____');
      expect(result.items.some((candidate) => candidate.ruleId === 'gen-001' && candidate.checkPointId === 'cp-template-lock-changed')).toBe(false);
      expect(result.items.some((candidate) => candidate.ruleId === 'gen-001' && candidate.checkPointId === 'cp-template-mismatch')).toBe(false);
    } else if (trap === 'template-mismatch') {
      expect(result.templateCheck.status).toBe('evaluated');
      expect(result.templateCheck.usesCurrentTemplate).toMatchObject({ verdict: 'no', reason: 'declared_mismatch', declaredVersion: '2025.06' });
      expect(result.templateCheck.locked).toEqual({ total: 3, passed: 3, changed: 0, missing: 0 });
      const item = result.items.find((candidate) => candidate.ruleId === 'gen-001' && candidate.checkPointId === 'cp-template-mismatch');
      expect(item, `${ctx.id} template-mismatch finding`).toBeDefined();
      expect(item!.source).toContain('deterministic');
      expect(item!.rationale).toContain('不一致');
      expect(result.items.some((candidate) => candidate.ruleId === 'gen-001' && candidate.checkPointId === 'cp-template-lock-changed')).toBe(false);
    } else {
      throw new Error(`${ctx.id}: unknown trap ${trap}`);
    }
  }
  // 确定性层自检：findings/checks 与 result 中确定性项一致（无未配平项）
  for (const finding of evaluation.findings) {
    const unlocatedFinding = finding.unlocated === true && !finding.quote.trim();
    const item = result.items.find((candidate) => candidate.ruleId === finding.ruleId
      && candidate.checkPointId === finding.checkPointId
      && (unlocatedFinding
        ? (candidate.source === 'deterministic' || candidate.source === 'deterministic+llm')
        : normalizeComparable(candidate.quote) === normalizeComparable(finding.quote)));
    expect(item, `${ctx.id} deterministic finding ${finding.reviewPointId} retained`).toBeDefined();
    expect(item!.severity).toBe(finding.severity);
    expect(item!.negotiationTier).toBe(finding.negotiationTier);
    if (unlocatedFinding && item!.quote.trim()) {
      // 合并模型真实 quote 后不得是签署行/水印。
      expect(item!.quote, `${ctx.id}/${finding.reviewPointId} merged quote must not be signature`)
        .not.toMatch(/授权代表（签字）|签署日期|甲方（盖章）|乙方（盖章）/);
    }
  }
}

describe('contract-review golden offline evaluation (W7, synthetic goldens)', () => {
  it.concurrent.each(GOLDEN_IDS)('%s: full W2->W3->W4 pipeline hits 100 percent required findings, traps, citations, template, determinism', async (goldenId) => {
    const ctx = contexts.get(goldenId)!;
    const expected = ctx.expected;

    // 1) 合同类型确定性识别（B12）
    const detection = detectContractType({ structure: ctx.doc.structure, fileName: ctx.doc.fileName });
    expect(detection.contractType, `${goldenId} detected type`).toBe(expected.expectedContractType.value);
    expect(detection.source).toBe(expected.expectedContractType.source);
    expect(detection.confidence).toBeGreaterThan(0.5);
    if (ctx.expected.tables?.length) {
      // 表格夹具经 W2 DocumentStructure 保留 DocumentTable（不拍平）
      expect(ctx.doc.structure.tables?.length).toBeGreaterThanOrEqual(1);
    }

    const evaluation = deterministicEvaluation(ctx);
    const effectiveRules = effectiveRulesFor(ctx);
    const effectiveRuleIds = new Set(effectiveRules.rules.map((rule) => rule.id));
    const mock = createGoldenMockLlm({ expected, deterministicFindings: evaluation.findings });
    const reviewId1 = nextReviewId();
    const run1 = await runGolden(ctx, {
      subDir: `${goldenId}-run1`,
      reviewId: reviewId1,
      sessionId: `${goldenId}-session-1`,
      now: '2026-12-24T00:00:00.000Z',
      sendPrompt: mock.sendPrompt,
    });
    const result = run1.result;

    // schema / 元数据
    expect(parseReviewPackage(result).kind).toBe('v2');
    const onDisk = await readResultPackage(run1.dataDir, USER_KEY, run1.reviewId);
    expect(onDisk.ok).toBe(true);
    if (onDisk.ok) {
      expect(onDisk.result.reviewId).toBe(run1.reviewId);
      expect(parseReviewPackage(onDisk.result).kind).toBe('v2');
    }
    expect(result.status, `${goldenId} status`).toBe('completed');
    expect(result.configSource).toBe('enterprise');
    expect(result.configVersion).toBe(3);
    expect(result.seedVersion).toBe(getSeedVersion());
    expect(result.seedVersion).toBe('2026.12.0');
    expect(result.lawLibraryVersion).toBe(LAW_SNAPSHOT.version);
    expect(result.lawLibraryStatus).toMatchObject({
      versionAligned: true,
      snapshotValid: true,
      configVersion: LAW_SNAPSHOT.version,
      configChecksum: LAW_SNAPSHOT.checksum,
      snapshotId: LAW_SNAPSHOT.id,
      snapshotVersion: LAW_SNAPSHOT.version,
      snapshotChecksum: LAW_SNAPSHOT.checksum,
      snapshotSource: 'bundled',
    });
    expect(result.input).toMatchObject({
      contractType: expected.contractType,
      contractTypeSource: expected.expectedContractType.source,
      myRole: expected.myRole,
      contractTypeConfidence: expect.any(Number),
      checklistLabel: '金标测试企业清单',
    });
    expect(result.input.businessLines).toEqual(businessLinesForContractType(expected.contractType));
    expect(result.document).toMatchObject({
      fileName: ctx.doc.fileName,
      kind: ctx.doc.kind,
      parserVersion: ctx.doc.parserVersion,
    });
    expect(result.document.sha256).toMatch(/^[0-9a-f]{64}$/);

    // 2) requiredFindings 100% 召回 + severity/tier/anchor 准确
    const required = expected.requiredFindings as any[];
    for (const requirement of required) {
      const matched = result.items.filter((item) => matchesRequirement(item, requirement));
      expect(matched.length, `${goldenId} required ${requirement.ruleId} ${requirement.clauseNo} ${requirement.quote.slice(0, 20)}`).toBeGreaterThanOrEqual(1);
      const item = matched[0]!;
      expect(item.anchor.clauseNo, `${goldenId}/${requirement.ruleId} clauseNo`).toBe(requirement.clauseNo);
      expect(item.evidence.some((ev) => ev.kind === 'rule' && ev.ruleId === requirement.ruleId)).toBe(true);
      expect(item.evidence.some((ev) => ev.kind === 'contract')).toBe(true);
      if (requirement.legalBasis) {
        expect(item.legalBasisStatus, `${goldenId}/${requirement.ruleId} legalBasis found`).toBe('found');
        const ref = item.legalBasisRefs.find((candidate) => candidate.entryId === requirement.legalBasis.entryId);
        expect(ref, `${goldenId}/${requirement.ruleId} expected legalBasis ${requirement.legalBasis.entryId}`).toBeDefined();
        expect(ref!.checksum).toBe(requirement.legalBasis.checksum);
        expect(ref!.lawName).toBe(requirement.legalBasis.lawName);
        expect(ref!.articleNo).toBe(requirement.legalBasis.articleNo);
        expect(ref!.version).toBe(requirement.legalBasis.version);
      }
    }
    const recall = required.filter((requirement) => result.items.some((item) => matchesRequirement(item, requirement))).length / required.length;
    expect(recall, `${goldenId} required recall`).toBe(1);

    // 3) 定位准确 + 引用可回源 100% + 禁止引用绝不出现 + 后处理诊断
    assertAllQuotesAnchored(result, ctx.doc.structure);
    assertCitationsSourceable(result);
    assertNoForbiddenCitations(result, expected);
    expect(mock.stats.oldLawAndOutOfLibraryInjected, `${goldenId} bad citations injected`).toBe(true);
    expect(result.diagnostics.droppedCitations, `${goldenId} droppedCitations`).toBeGreaterThanOrEqual(3);
    expect(mock.stats.gradeTampered).toBe(true);
    expect(result.diagnostics.gradeOverridden, `${goldenId} gradeOverridden`).toBeGreaterThanOrEqual(1);
    expect(mock.stats.fakeQuoteInjected).toBe(true);
    expect(result.diagnostics.droppedUnverified, `${goldenId} droppedUnverified`).toBeGreaterThanOrEqual(1);
    expect(result.items.some((item) => item.rationale.includes('伪造项应被丢弃'))).toBe(false);
    expect(NOT_FOUND_LEGAL_BASIS_TEXT).toBe('未在法规库找到对应依据');
    const notFoundItem = result.items.find((item) => item.legalBasisStatus === 'not_found');
    expect(notFoundItem, `${goldenId} has not_found legal basis scene`).toBeDefined();
    expect(formatLegalBasisRefs(notFoundItem!.legalBasisRefs)).toBe(NOT_FOUND_LEGAL_BASIS_TEXT);
    assertLockedToRules(result, effectiveRuleIds);

    // 4) 误报：离线 mock 未产生未配平 LLM 项；确定性额外项均来自规则 checker（非伪造）
    const requiredItems = result.items.filter((item) => required.some((requirement) => matchesRequirement(item, requirement)));
    const unexpectedLlmItems = result.items.filter((item) => item.source === 'llm'
      && !required.some((requirement) => matchesRequirement(item, requirement)));
    expect(unexpectedLlmItems, `${goldenId} mock LLM false positives`).toEqual([]);
    expect(unexpectedLlmItems.length, `${goldenId} false positives <= maxFalsePositives`).toBeLessThanOrEqual(expected.maxFalsePositives);
    expect(requiredItems.length).toBeGreaterThanOrEqual(required.length);
    const deterministicFindingKeys = new Set(evaluation.findings.map((finding) => `${finding.ruleId}|${finding.checkPointId}|${normalizeComparable(finding.quote)}`));
    const unlocatedDetKeys = new Set(evaluation.findings.filter((finding) => finding.unlocated === true).map((finding) => `${finding.ruleId}|${finding.checkPointId}`));
    for (const item of result.items.filter((candidate) => candidate.source !== 'llm')) {
      const exact = deterministicFindingKeys.has(`${item.ruleId}|${item.checkPointId}|${normalizeComparable(item.quote)}`);
      // 缺失类确定性 finding 原为 unlocated（quote=''），recheck 合并模型真实 quote 后
      // 成为 deterministic+llm；只要引擎同 rule/checkpoint 确有 unlocated finding 即来自规则。
      const mergedFromUnlocated = item.source === 'deterministic+llm'
        && unlocatedDetKeys.has(`${item.ruleId}|${item.checkPointId}`);
      expect(
        exact || mergedFromUnlocated,
        `${goldenId} deterministic item ${item.ruleId}/${item.checkPointId} balanced with engine findings`,
      ).toBe(true);
    }
    // 否定断言：缺失条款项 quote 不得是签署行（模型自己的签署页规则除外，仅看缺失主题）。
    for (const item of result.items.filter((candidate) => candidate.rationale.includes('缺失条款主题'))) {
      expect(item.quote, `${goldenId}/${item.reviewPointId} missing clause must not quote signature`)
        .not.toMatch(/授权代表（签字）|签署日期|甲方（盖章）|乙方（盖章）/);
    }

    // 5) expectedElements 关键字段 + 陷阱 + 模板
    assertExpectedElements(ctx, result);
    assertTraps(ctx, result, evaluation);

    if (!expected.templateFixture) {
      expect(result.templateCheck.status).toBe('skipped');
      expect(result.templateCheck.reason).toBe('no_template');
      expect(result.templateCheck.template).toBeNull();
      expect(result.templateCheck.templateAccess).toBe('none');
      expect(result.templateCheck.comparisonEnabled).toBe(false);
      expect(result.templateCheck.lockedClauseCount).toBe(0);
      expect(result.templateCheck.fillableFieldCount).toBe(0);
      expect(result.items.some((item) => item.ruleId === 'gen-001')).toBe(false);
      expect(result.diagnostics.templateChecksSkipped).toBe(true);
    } else {
      const wire = readFixtureJson<any>(`golden/${goldenId}/template-snapshot.json`);
      if (wire.template_access === 'forbidden') {
        expect(result.templateCheck.status).toBe('unavailable');
        expect(result.templateCheck.reason).toBe('template_forbidden');
        expect(result.templateCheck.templateAccess).toBe('forbidden');
        expect(result.templateCheck.template).toEqual({ templateId: wire.template_id });
        expect(result.templateCheck.template?.version).toBeUndefined();
        expect(result.templateCheck.template?.documentName).toBeUndefined();
        expect(result.templateCheck.lockedClauseCount).toBe(wire.locked_clause_count);
        expect(result.templateCheck.fillableFieldCount).toBe(wire.fillable_field_count);
        expect(result.input.template).toEqual({ templateAccess: 'forbidden', templateId: wire.template_id });
        expect(result.items.some((item) => item.ruleId === 'gen-001')).toBe(false);
        expect(result.diagnostics.templateChecksSkipped).toBe(true);
        expect(result.diagnostics.templateCheckSkipReason).toBe('template_forbidden');
        const templateJson = JSON.stringify(result.templateCheck);
        expect(templateJson).not.toContain('2026.12');
        expect(templateJson).not.toContain('documentName');
        expect(templateJson).not.toContain(wire.template_id.includes('procurement') ? '2026 版' : ' 版');
        const resultJson = JSON.stringify(result);
        expect(resultJson).not.toContain('模板检查通过');
        expect(resultJson).not.toContain('已用最新模板');
        expect(resultJson).not.toContain('全部通过');
      } else {
        expect(result.templateCheck.status).toBe('evaluated');
        expect(result.templateCheck.templateAccess).toBe('ok');
        expect(result.templateCheck.template).toMatchObject({
          templateId: wire.template_id,
          version: wire.version,
          documentName: wire.document_name,
        });
        expect(result.templateCheck.comparisonEnabled).toBe(true);
        expect(result.templateCheck.lockedClauseCount).toBe((wire.clauses ?? []).filter((clause: any) => clause.locked).length);
        expect(result.templateCheck.fillableFieldCount).toBe((wire.fillable_fields ?? []).length);
        expect(result.input.template).toMatchObject({
          templateAccess: 'ok',
          templateId: wire.template_id,
          version: wire.version,
          documentName: wire.document_name,
        });
        expect(result.diagnostics.templateChecksSkipped).toBe(false);
      }
    }

    // 6) 立场预期规则集（seed roles 过滤）
    for (const role of ['party_a', 'party_b'] as const) {
      const rules = effectiveRulesFor(ctx, role);
      expect(rules.rules.map((rule) => rule.id), `${goldenId} stance ${role}`).toEqual(expected.stanceExpectations[role]);
      for (const partyBOnly of PARTY_B_ONLY_RULES) {
        if (role === 'party_b') expect(rules.rules.some((rule) => rule.id === partyBOnly)).toBe(true);
        else expect(rules.rules.some((rule) => rule.id === partyBOnly)).toBe(false);
      }
    }

    // 7) 重复运行一致：确定性 engine 字节一致；固定 mock 下 result 除 generatedAt/reviewId/sessionId 外一致
    const mock2 = createGoldenMockLlm({ expected, deterministicFindings: evaluation.findings });
    const reviewId2 = nextReviewId();
    const run2 = await runGolden(ctx, {
      subDir: `${goldenId}-run2`,
      reviewId: reviewId2,
      sessionId: `${goldenId}-session-2`,
      now: '2026-12-25T01:02:03.000Z',
      sendPrompt: mock2.sendPrompt,
    });
    expect(run2.engineBytes.equals(run1.engineBytes), `${goldenId} engine.json byte-identical`).toBe(true);
    expect(stripVolatileResultFields(run2.result), `${goldenId} result stable`).toEqual(stripVolatileResultFields(result));
    expect(run2.result.generatedAt).not.toBe(result.generatedAt);
    expect(run2.result.reviewId).not.toBe(result.reviewId);
    expect(run2.result.sessionId).not.toBe(result.sessionId);
    expect(mock2.stats.emittedRequiredQuotes).toEqual(mock.stats.emittedRequiredQuotes);
  }, 120_000);

  it('golden template fixtures: missing locked clause and comparison_disabled never report pass or fabricate findings', async () => {
    const bim = contexts.get('golden-bim-01')!;
    const rules = effectiveRulesFor(bim);
    const templateWithMissing = normalizeGoldenTemplateWithExtraLockedClause('golden-bim-01');
    const evaluation = evaluateContract({
      structure: bim.doc.structure,
      effectiveRules: rules,
      input: {
        contractType: bim.expected.contractType,
        myRole: bim.expected.myRole,
        businessLines: businessLinesForContractType(bim.expected.contractType),
      },
      company: null,
      template: templateWithMissing,
    });
    expect(evaluation.templateCheck?.status).toBe('evaluated');
    expect(evaluation.templateCheck?.locked).toEqual({ total: 4, passed: 2, changed: 1, missing: 1 });
    const lockFindings = evaluation.findings.filter((item) => item.ruleId === 'gen-001' && item.checkPointId === 'cp-template-lock-changed');
    expect(lockFindings.length).toBe(2);
    expect(lockFindings.some((item) => item.rationale.includes('缺失'))).toBe(true);
    expect(lockFindings.some((item) => item.rationale.includes('被修改'))).toBe(true);
    for (const finding of lockFindings) {
      if (finding.rationale.includes('缺失')) {
        expect(finding.unlocated).toBe(true);
        expect(finding.quote).toBe('');
        expect(finding.anchor.verified).toBe(false);
        expect(finding.details?.anchorStatus).toBe('unlocated');
      } else {
        expect(finding.anchor.verified).toBe(true);
        expect(bim.doc.structure.text.slice(finding.anchor.charStart, finding.anchor.charEnd)).toBe(finding.quote);
      }
      expect(finding.severity).toBe(loadSeed().rules.find((rule) => rule.id === 'gen-001')!.severity);
      expect(finding.source).toBe('deterministic');
    }

    const software = contexts.get('golden-software-01')!;
    const disabledTemplate = { ...loadGoldenTemplate('golden-software-01'), comparisonEnabled: false };
    const disabledEval = evaluateContract({
      structure: software.doc.structure,
      effectiveRules: effectiveRulesFor(software),
      input: {
        contractType: software.expected.contractType,
        myRole: software.expected.myRole,
        businessLines: businessLinesForContractType(software.expected.contractType),
      },
      company: null,
      template: disabledTemplate,
    });
    expect(disabledEval.templateCheck?.status).toBe('skipped');
    expect(disabledEval.templateCheck?.reason).toBe('comparison_disabled');
    expect(disabledEval.templateCheck?.comparisonEnabled).toBe(false);
    expect(disabledEval.templateCheck?.usesCurrentTemplate.verdict).toBe('unknown');
    expect(disabledEval.findings.filter((item) => item.ruleId === 'gen-001')).toEqual([]);
    expect(disabledEval.templateDiagnostics?.templateChecksSkipped).toBe(true);
    expect(JSON.stringify(disabledEval.templateCheck)).not.toMatch(/通过|已用最新模板/);
  });

  it('stance switch changes rule sets and item sets (party_a vs party_b) in orchestration', async () => {
    const representatives = ['golden-nda-01', 'golden-procurement-01'];
    for (const goldenId of representatives) {
      const ctx = contexts.get(goldenId)!;
      const runFor = async (role: 'party_a' | 'party_b') => runGolden(ctx, {
        subDir: `${goldenId}-stance-${role}`,
        reviewId: nextReviewId(),
        sessionId: `${goldenId}-stance-${role}`,
        now: '2026-12-24T00:00:00.000Z',
        sendPrompt: createStanceMockLlm(),
        myRole: role,
      });
      const asA = await runFor('party_a');
      const asB = await runFor('party_b');
      expect(asA.result.input.myRole).toBe('party_a');
      expect(asB.result.input.myRole).toBe('party_b');
      expect(asA.result.items.some((item) => PARTY_B_ONLY_RULES.includes((item.ruleId ?? '') as any))).toBe(false);
      expect(asB.result.items.some((item) => PARTY_B_ONLY_RULES.includes((item.ruleId ?? '') as any))).toBe(true);
      const rulesA = effectiveRulesFor(ctx, 'party_a').rules.map((rule) => rule.id);
      const rulesB = effectiveRulesFor(ctx, 'party_b').rules.map((rule) => rule.id);
      expect(rulesA).not.toEqual(rulesB);
      expect(rulesB.filter((id) => !rulesA.includes(id)).sort()).toEqual([...PARTY_B_ONLY_RULES].sort());
    }
  }, 120_000);

  it('legal citation binding: validator drops tampered checksum / old law / out-of-library and labels not_found', () => {
    const hits = lookupLaw(LAW_SNAPSHOT, {
      hints: [{ lawName: '中华人民共和国民法典', articleNo: '第五百七十七条' }],
      limit: 4,
    });
    const hit = hits.find((candidate) => candidate.entryId === 'civil-577')!;
    expect(hit).toBeDefined();
    const out = validateCitations({
      rawCitations: [
        { entryId: hit.entryId, checksum: '0'.repeat(64), lawName: hit.lawName, articleNo: hit.articleNo, version: hit.version },
        { entryId: FORBIDDEN_OUT_OF_LIBRARY_ENTRY, lawName: '中华人民共和国民法典', articleNo: FORBIDDEN_OUT_OF_LIBRARY_ARTICLE },
        { entryId: 'contract-law-60', lawName: FORBIDDEN_OLD_LAW_NAME, articleNo: FORBIDDEN_OLD_LAW_ARTICLE },
        { entryId: hit.entryId, checksum: hit.checksum, lawName: hit.lawName, articleNo: hit.articleNo, version: hit.version, quote: hit.quote.slice(0, 20) },
      ],
      hits,
      snapshot: LAW_SNAPSHOT,
    });
    expect(out.droppedCitations).toBe(3);
    expect(out.legalBasisRefs).toHaveLength(1);
    expect(out.legalBasisRefs[0]!.entryId).toBe('civil-577');
    expect(out.legalBasisStatus).toBe('found');
    expect(out.displayText).toContain('《中华人民共和国民法典》第五百七十七条');
    const none = validateCitations({ rawCitations: [{ entryId: 'contract-law-60' }], hits, snapshot: LAW_SNAPSHOT });
    expect(none.legalBasisStatus).toBe('not_found');
    expect(none.displayText).toBe(NOT_FOUND_LEGAL_BASIS_TEXT);
  });
});
