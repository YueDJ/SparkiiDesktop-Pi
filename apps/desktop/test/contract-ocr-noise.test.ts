import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildOcrStructure,
  isOcrNoiseQuote,
  OCR_STRUCTURE_PARSER_VERSION,
} from '@sparkii/connectors';
import { splitClauses } from '../shared/contract-review/engine/clause-split.js';
import { extractElements, signatureTailAnchor } from '../shared/contract-review/engine/extract-elements.js';
import { evaluateContract } from '../shared/contract-review/engine/evaluate.js';
import { recheckReviewItems } from '../shared/contract-review/evidence/recheck.js';
import { buildDeterministicReviewItem } from '../shared/contract-review/engine/review-item.js';
import { runTemplateCheck } from '../shared/contract-review/template/check.js';
import { alignTemplateClauses } from '../shared/contract-review/template/model.js';
import { parseReviewPackage } from '../shared/contract-review/result/schema.js';
import {
  editableModelFromStructure,
  planEditableDoc,
} from '../shared/contract-review/export/model.js';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import {
  FIXTURES_ROOT,
  structureFromText,
  templateModelFromWire,
} from './contract-fixture-helpers.js';
import { makeResult } from './contract-review-ui-helpers.js';

const seed = loadSeed();
const OCR_FIXTURE = join(FIXTURES_ROOT, 'ocr/camscanner-xr-invitation.md');
const WATERMARK_MARKERS = ['扫描全能王', '3亿人都在用的扫描App', '# 第'];
const PAGE_HEADING_RE = /#\s*第\s*\d+\s*页/;

function effectiveForProcurement() {
  return resolveEffectiveRules(seed, null, {
    contractType: 'procurement',
    myRole: 'party_b',
    businessLines: ['bim', 'software', 'procurement'],
  });
}

function hasWatermarkOrHeader(text: string): boolean {
  return WATERMARK_MARKERS.some((marker) => text.includes(marker));
}

describe('OCR structure noise filtering + missing-clause anchors (real CamScanner OCR output)', () => {
  const markdown = readFileSync(OCR_FIXTURE, 'utf8');
  const structure = buildOcrStructure(markdown).structure;

  it('keeps canonical OCR text sha/JSON shape stable while removing watermarks and page headings from blocks', () => {
    expect(structure.parserVersion).toBe(OCR_STRUCTURE_PARSER_VERSION);
    expect(structure.text).toBe(markdown);
    expect(createHash('sha256').update(structure.text).digest('hex'))
      .toBe('155cb14d21b3ad8775bc346528438375a2166939c1933fd0599cc2e39654f22e');
    expect(structure.pages?.map((page) => page.page)).toEqual([1, 2, 3, 4, 5]);
    expect(structure.blocks.every((block) => !hasWatermarkOrHeader(block.text))).toBe(true);
    expect(structure.blocks.every((block) => structure.text.slice(block.charStart, block.charEnd) === block.text)).toBe(true);
    expect(Object.keys(structure).sort()).toEqual(['blocks', 'pages', 'parserVersion', 'text']);
  });

  it('produces clauses with zero watermark/page-heading text and exact anchors', () => {
    const clauses = splitClauses(structure);
    expect(clauses.length).toBeGreaterThan(20);
    for (const clause of clauses) {
      expect(clause.text, clause.id).not.toContain('# 第');
      expect(clause.text, clause.id).not.toContain('扫描全能王');
      expect(clause.text, clause.id).not.toContain('3亿人都在用的扫描App');
      expect(PAGE_HEADING_RE.test(clause.text), clause.id).toBe(false);
      expect(structure.text.slice(clause.charStart, clause.charEnd)).toBe(clause.text);
    }
    const tailClause = clauses[clauses.length - 1]!;
    expect(tailClause.text).toContain('供应商（公章）');
    expect(tailClause.text).toContain('年月日');
  });

  it('signatureTailAnchor locates the real signature area instead of the watermark tail line', () => {
    const clauses = splitClauses(structure);
    const tail = signatureTailAnchor(structure, clauses);
    expect(tail).not.toBeNull();
    expect(hasWatermarkOrHeader(tail!.quote)).toBe(false);
    expect(isOcrNoiseQuote(tail!.quote)).toBe(false);
    expect(tail!.quote).toContain('供应商（公章）');
    expect(tail!.quote).toContain('签订时间');
    expect(tail!.quote).toContain('年月日');
    expect(structure.text.slice(tail!.anchor.charStart, tail!.anchor.charEnd)).toBe(tail!.quote);
    expect(tail!.anchor.verified).toBe(true);
    expect(tail!.anchor.confidence).toBe('exact');
  });

  it('missing-clause deterministic findings are unlocated (never quote watermark/signature) and recheck keeps them unlocated', () => {
    const effective = effectiveForProcurement();
    const evaluation = evaluateContract({
      structure,
      effectiveRules: effective,
      input: { contractType: 'procurement', myRole: 'party_b', businessLines: ['bim', 'software', 'procurement'] },
      company: null,
    });
    const missingRules = new Set(['party-001', 'party-003', 'scope-002']);
    const missingFindings = evaluation.findings.filter((item) => item.ruleId && missingRules.has(item.ruleId) && item.rationale.includes('缺失条款主题'));
    expect(missingFindings.length).toBeGreaterThan(0);
    for (const finding of missingFindings) {
      // 不得把签署行/水印当原文证据：统一 unlocated。
      expect(finding.quote).toBe('');
      expect(finding.quote).not.toMatch(/供应商（公章）|授权代表（签字）|签署日期|甲方（盖章）|乙方（盖章）/);
      expect(hasWatermarkOrHeader(finding.quote)).toBe(false);
      expect(isOcrNoiseQuote(finding.quote)).toBe(false);
      expect(finding.unlocated).toBe(true);
      expect(finding.anchor.verified).toBe(false);
      expect(finding.details?.anchorStatus).toBe('unlocated');
    }
    for (const finding of evaluation.findings) {
      expect(hasWatermarkOrHeader(finding.quote), finding.reviewPointId).toBe(false);
    }

    const rechecked = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: evaluation.findings,
      lawHits: [],
    });
    expect(rechecked.items.length).toBeGreaterThan(0);
    for (const item of rechecked.items) {
      if (item.unlocated === true) {
        expect(item.quote, item.reviewPointId).toBe('');
        expect(item.anchor.verified, item.reviewPointId).toBe(false);
        expect(item.details?.anchorStatus, item.reviewPointId).toBe('unlocated');
        continue;
      }
      expect(item.quote.length, item.reviewPointId).toBeGreaterThan(0);
      expect(hasWatermarkOrHeader(item.quote), item.reviewPointId).toBe(false);
      expect(isOcrNoiseQuote(item.quote), item.reviewPointId).toBe(false);
      expect(structure.text.slice(item.anchor.charStart, item.anchor.charEnd)).toBe(item.quote);
    }
    expect(rechecked.items.some((item) => item.ruleId && missingRules.has(item.ruleId) && item.unlocated === true)).toBe(true);
  });
});

describe('BLOCK 2: signatureTailAnchor must not misidentify header declarations or body seal clauses as signature area', () => {
  it('falls back to last real body line when only header 甲方/乙方 declarations exist', () => {
    const text = '甲方：A公司\n乙方：B公司\n第一条 服务范围\n乙方应完成开发工作。';
    const structure = structureFromText(text);
    const tail = signatureTailAnchor(structure);
    expect(tail).not.toBeNull();
    expect(tail!.quote).toBe('乙方应完成开发工作。');
    expect(tail!.quote).not.toContain('甲方：A公司');
    expect(tail!.quote).not.toContain('乙方：B公司');
  });

  it('does not treat a body clause saying “盖章后生效” as signature marker', () => {
    const text = '第1条 生效\n本合同经双方盖章后生效。\n第2条 服务\n乙方应按期完成开发。';
    const structure = structureFromText(text);
    const tail = signatureTailAnchor(structure);
    expect(tail).not.toBeNull();
    expect(tail!.quote).not.toContain('盖章后生效');
    expect(tail!.quote).toBe('乙方应按期完成开发。');
  });

  it('does not treat a bare table cell 供应商 as signature marker', () => {
    const text = '第1条 采购清单\n供应商\n采购方\n第2条 交付\n乙方应按期交付。';
    const structure = structureFromText(text);
    const tail = signatureTailAnchor(structure);
    expect(tail).not.toBeNull();
    expect(tail!.quote).not.toBe('供应商');
    expect(tail!.quote).toBe('乙方应按期交付。');
  });

  it('still locates a real end-of-contract signature block', () => {
    const text = '第1条 总则\n双方友好合作。\n第2条 付款\n甲方应按期付款。\n甲方（盖章）：A公司\n乙方（盖章）：B公司';
    const structure = structureFromText(text);
    const tail = signatureTailAnchor(structure);
    expect(tail).not.toBeNull();
    expect(tail!.quote).toContain('盖章');
    expect(tail!.quote).not.toContain('双方友好合作');
  });

  it('finds signature block in 50%-75% region before a long appendix and accepts period-terminated signature line', () => {
    const body = Array.from({ length: 7 }, (_, index) => (
      `第${index + 1}条 条款${index + 1}\n乙方应按约定履行第${index + 1}项义务。`
    )).join('\n');
    const text = [
      body,
      '甲方（盖章）：A公司。',
      '乙方（盖章）：B公司。',
      '附件：报价清单',
      ...Array.from({ length: 10 }, (_, index) => `报价明细项目${index + 1}说明。`),
    ].join('\n');
    const structure = structureFromText(text);
    const tail = signatureTailAnchor(structure);
    expect(tail).not.toBeNull();
    expect(tail!.quote).toContain('盖章');
    expect(tail!.quote).not.toContain('报价明细项目');
  });
});

describe('BLOCK 1: unlocated missing-clause findings stay visible instead of silently dropping', () => {
  it('returns null when only watermarks/headers exist; recheck preserves explicit unlocated items with schema/export/UI semantics', () => {
    const onlyNoise = '# 第 1 页\n扫描全能王\n3亿人都在用的扫描App\n第 1 页 共 1 页';
    const built = buildOcrStructure(onlyNoise);
    expect(built.structure.text).toBe(onlyNoise);
    expect(built.structure.blocks).toEqual([]);
    expect(built.warnings.some((warning) => warning.includes('OCR 正文'))).toBe(true);
    expect(splitClauses(built.structure)).toEqual([]);
    expect(signatureTailAnchor(built.structure, [])).toBeNull();

    const effective = effectiveForProcurement();
    const evaluation = evaluateContract({
      structure: built.structure,
      effectiveRules: effective,
      input: { contractType: 'procurement', myRole: 'party_b', businessLines: ['procurement'] },
      company: null,
    });
    const missingFindings = evaluation.findings.filter((item) => item.ruleId === 'party-001' || item.ruleId === 'party-003' || item.ruleId === 'scope-002');
    expect(missingFindings.length).toBeGreaterThan(0);
    for (const finding of missingFindings) {
      expect(finding.quote).toBe('');
      expect(finding.unlocated).toBe(true);
      expect(finding.anchor.verified).toBe(false);
      expect(finding.needsConfirm).toBe(true);
      expect(finding.escalation.required).toBe(true);
      expect(finding.details?.anchorStatus).toBe('unlocated');
      expect((finding.evidence.find((entry) => entry.kind === 'contract') as { quote?: string } | undefined)?.quote ?? '').toBe('');
      expect(hasWatermarkOrHeader(finding.quote)).toBe(false);
    }

    const rechecked = recheckReviewItems({
      structure: built.structure,
      effectiveRules: effective,
      deterministicFindings: evaluation.findings,
      llmDrafts: [
        { ruleId: 'party-001', quote: '3亿人都在用的扫描App', rationale: '水印不能当引用' },
        { ruleId: 'party-003', quote: '扫描全能王', rationale: '水印不能当引用' },
      ],
      lawHits: [],
    });
    // 确定性 unlocated fail 项必须保留（不得静默变成 0 发现）
    expect(rechecked.items.length).toBeGreaterThan(0);
    for (const item of rechecked.items) {
      expect(item.unlocated).toBe(true);
      expect(item.quote).toBe('');
      expect(item.anchor.verified).toBe(false);
      expect(item.anchor.confidence).toBeUndefined();
      expect(item.needsConfirm).toBe(true);
      expect(item.escalation.required).toBe(true);
      expect(item.details?.anchorStatus).toBe('unlocated');
      expect(hasWatermarkOrHeader(item.quote)).toBe(false);
    }
    expect(rechecked.items.some((item) => item.ruleId === 'party-001')).toBe(true);
    // LLM 水印草稿仍被丢弃
    expect(rechecked.diagnostics.droppedUnverified).toBeGreaterThanOrEqual(2);

    // 结果包 schema 接受明确 unlocated 项（空 quote 仅允许 unlocated=true）
    const pkg = makeResult({ items: rechecked.items });
    const parsed = parseReviewPackage(pkg);
    expect(parsed.kind).toBe('v2');
    if (parsed.kind === 'v2') {
      for (const item of parsed.package.items) {
        expect(item.unlocated).toBe(true);
        expect(item.quote).toBe('');
      }
    }
    const baseUnlocated = rechecked.items.find((item) => item.ruleId === 'party-001')!;
    const badUnlocated = makeResult({
      items: [{ ...baseUnlocated, quote: '甲方应按期付款。' }],
    });
    expect(parseReviewPackage(badUnlocated).kind).toBe('invalid');
    const whitespaceUnlocated = makeResult({
      items: [{ ...baseUnlocated, quote: '   ' }],
    });
    expect(parseReviewPackage(whitespaceUnlocated).kind).toBe('invalid');
    const notNeedsConfirm = makeResult({
      items: [{ ...baseUnlocated, needsConfirm: false }],
    });
    expect(parseReviewPackage(notNeedsConfirm).kind).toBe('invalid');
    const noEscalation = makeResult({
      items: [{ ...baseUnlocated, escalation: { required: false } }],
    });
    expect(parseReviewPackage(noEscalation).kind).toBe('invalid');
    const nonEmptyEvidence = makeResult({
      items: [{
        ...baseUnlocated,
        evidence: baseUnlocated.evidence.map((entry) => (
          entry.kind === 'contract' ? { ...entry, quote: '甲方应按期付款。' } : entry
        )),
      }],
    });
    expect(parseReviewPackage(nonEmptyEvidence).kind).toBe('invalid');
    // 导出计划不会把 unlocated 当可替换原文
    const cleanStructure = structureFromText('第1条 付款\n甲方应按期付款。\n第2条 交付\n乙方应按期交付。');
    const model = editableModelFromStructure(cleanStructure);
    const unlocatedItem = rechecked.items.find((item) => item.ruleId === 'party-001')!;
    const decision = {
      reviewPointId: unlocatedItem.reviewPointId,
      status: 'accepted' as const,
      chosenTier: unlocatedItem.negotiationTier,
      finalText: unlocatedItem.proposedText,
      edited: false,
      needsLegal: false,
      updatedAt: '2026-12-25T00:00:00.000Z',
    };
    const plan = planEditableDoc(model, [unlocatedItem], {
      schemaVersion: 1,
      reviewId: 'rv_test',
      decisions: { [unlocatedItem.reviewPointId]: decision },
      updatedAt: '2026-12-25T00:00:00.000Z',
      digest: '0'.repeat(64),
    });
    expect(Object.values(plan.unitEdits).every((unit) => unit.replacements.length === 0)).toBe(true);
    expect(plan.unapplied.some((entry) => entry.item.reviewPointId === unlocatedItem.reviewPointId && entry.reason === 'unlocated')).toBe(true);
  });

  it('quote guard rejects deterministic noise and pure weak footers, while body+weak can be stripped', () => {
    expect(isOcrNoiseQuote('3亿人都在用的扫描App')).toBe(true);
    expect(isOcrNoiseQuote('扫描全能王')).toBe(true);
    expect(isOcrNoiseQuote('# 第 2 页')).toBe(true);
    expect(isOcrNoiseQuote('第 2 页 共 5 页')).toBe(true);
    expect(isOcrNoiseQuote('Page 2 of 5')).toBe(true);
    expect(isOcrNoiseQuote('- 3 -')).toBe(true);
    expect(isOcrNoiseQuote('1/2')).toBe(true);
    expect(isOcrNoiseQuote('供应商（公章）：\n扫描全能王')).toBe(true);
    expect(isOcrNoiseQuote('合同总价为人民币壹佰贰拾万元整（¥1,200,000）。')).toBe(false);
    expect(isOcrNoiseQuote('第一条 内容\n1/2')).toBe(false);
  });

  it('recheck drops weak-footer/watermark quotes; body+weak weak line is stripped and not written into quote', () => {
    const effective = effectiveForProcurement();
    const markdown = [
      '# 第 1 页',
      '第一条 内容',
      '1/2',
      '正文内容。',
      '扫描全能王',
    ].join('\n');
    const structure = buildOcrStructure(markdown).structure;
    const rechecked = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: [],
      llmDrafts: [
        { ruleId: 'party-001', quote: '1/2', rationale: 'pure weak footer' },
        { ruleId: 'party-003', quote: '- 3 -', rationale: 'pure weak footer' },
        { ruleId: 'scope-002', quote: 'Page 2 of 5', rationale: 'pure weak footer' },
        { ruleId: 'party-001', quote: '第一条 内容\n1/2', rationale: 'body + weak line' },
      ],
      lawHits: [],
    });
    expect(rechecked.diagnostics.droppedUnverified).toBe(3);
    expect(rechecked.items.length).toBe(1);
    expect(rechecked.items[0]!.quote).toBe('第一条 内容');
    expect(rechecked.items[0]!.quote).not.toContain('1/2');
    expect(structure.text.slice(rechecked.items[0]!.anchor.charStart, rechecked.items[0]!.anchor.charEnd)).toBe('第一条 内容');

    // 真实 OCR 结构中含水印的混合多行 quote 不得被接受
    const fixtureStructure = buildOcrStructure(readFileSync(OCR_FIXTURE, 'utf8')).structure;
    const mixed = recheckReviewItems({
      structure: fixtureStructure,
      effectiveRules: effective,
      deterministicFindings: [],
      llmDrafts: [
        { ruleId: 'party-001', quote: '供应商（公章）：\n扫描全能王', rationale: 'contaminated' },
        { ruleId: 'party-003', quote: '3亿人都在用的扫描App', rationale: 'watermark' },
      ],
      lawHits: [],
    });
    expect(mixed.items).toEqual([]);
    expect(mixed.diagnostics.droppedUnverified).toBe(2);
  });

  it('single-page OCR trailing weak footer is not used as missing-clause quote', () => {
    const structure = buildOcrStructure('# 第 1 页\n第一条 比例\n正文内容。\n1/2').structure;
    const tail = signatureTailAnchor(structure);
    expect(tail).not.toBeNull();
    expect(tail!.quote).toBe('正文内容。');
    expect(tail!.quote).not.toBe('1/2');
    const onlyWeak = buildOcrStructure('# 第 1 页\n1/2').structure;
    expect(signatureTailAnchor(onlyWeak)).toBeNull();
  });

  it('merges LLM real quote into deterministic unlocated item without duplicate finding', () => {
    const effective = effectiveForProcurement();
    const markdown = [
      '# 第 1 页',
      '第一条 付款',
      '甲方应按期付款。',
      '扫描全能王',
    ].join('\n');
    const structure = buildOcrStructure(markdown).structure;
    const rule = effective.rules.find((item) => item.id === 'party-001')!;
    const checkPointId = rule.checkPoints[0]!.id;
    const deterministic = buildDeterministicReviewItem({
      rule,
      checkPointId,
      quote: '',
      anchor: { charStart: 0, charEnd: 0, verified: false },
      rationale: '原文未定位',
      details: { anchorStatus: 'unlocated' },
    });
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: [deterministic],
      llmDrafts: [{ ruleId: 'party-001', quote: '甲方应按期付款。', rationale: '模型定位到付款句' }],
      lawHits: [],
    });
    expect(out.items.length).toBe(1);
    const item = out.items[0]!;
    expect(item.unlocated).toBeUndefined();
    expect(item.quote).toBe('甲方应按期付款。');
    expect(item.source).toBe('deterministic+llm');
    expect(item.details?.anchorStatus).toBe('located');
    // 同规则 LLM 噪声 quote 被拒绝时只保留 unlocated 一项，不重复
    const noisy = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: [deterministic],
      llmDrafts: [{ ruleId: 'party-001', quote: '扫描全能王', rationale: 'noise' }],
      lawHits: [],
    });
    expect(noisy.items.length).toBe(1);
    expect(noisy.items[0]!.unlocated).toBe(true);
  });

  it('propagates ocrNoiseFilter options to recheck quote blacklist and signatureTailAnchor', () => {
    const markdown = '# 第 1 页\n第一条 内容\n正文内容。\n某某专属水印ABC';
    const structure = buildOcrStructure(markdown, { watermarkBlacklist: ['某某专属水印ABC'] }).structure;
    expect(structure.text).toContain('某某专属水印ABC');
    expect(structure.blocks.every((block) => block.text !== '某某专属水印ABC')).toBe(true);
    const tail = signatureTailAnchor(structure);
    expect(tail?.quote).toBe('正文内容。');
    const out = recheckReviewItems({
      structure,
      effectiveRules: effectiveForProcurement(),
      deterministicFindings: [],
      llmDrafts: [{ ruleId: 'party-001', quote: '某某专属水印ABC', rationale: 'custom watermark' }],
      lawHits: [],
    });
    expect(out.items).toEqual([]);
    expect(out.diagnostics.droppedUnverified).toBe(1);
    // 持久化/克隆后的结构（无 WeakMap 选项）可通过 recheck input 显式透传 options
    const cloned = { ...structure };
    const outCloned = recheckReviewItems({
      structure: cloned,
      effectiveRules: effectiveForProcurement(),
      deterministicFindings: [],
      llmDrafts: [{ ruleId: 'party-001', quote: '某某专属水印ABC', rationale: 'custom watermark' }],
      lawHits: [],
      ocrNoiseOptions: { watermarkBlacklist: ['某某专属水印ABC'] },
    });
    expect(outCloned.items).toEqual([]);
    expect(outCloned.diagnostics.droppedUnverified).toBe(1);
  });
});

describe('BLOCK 3 + cross-page clause continuation', () => {
  it('keeps wrapped body lines with brand words and table cells through structure and clause splitting', () => {
    const markdown = [
      '# 第 1 页',
      '第一条 保密义务',
      '乙方不得使用扫描全能王处理涉密文件',
      '比例 1/2',
      '- 3 -',
      'Page 2 of 5',
      '# 第 2 页',
      '第二条 其他',
      '正文第二页。',
    ].join('\n');
    const built = buildOcrStructure(markdown).structure;
    const texts = built.blocks.map((block) => block.text);
    expect(texts).toContain('乙方不得使用扫描全能王处理涉密文件');
    expect(texts).toContain('比例 1/2');
    expect(texts).toContain('- 3 -');
    expect(texts).toContain('Page 2 of 5');
    const clauses = splitClauses(built);
    expect(clauses.some((clause) => clause.text.includes('乙方不得使用扫描全能王处理涉密文件'))).toBe(true);
    expect(clauses.some((clause) => clause.text.includes('比例 1/2'))).toBe(true);
  });

  it('does not apply OCR noise filtering to DOCX/PDF/text sources', () => {
    const structure = structureFromText('第1条 交付\n交付时间：合同签订后使用扫描全能王扫描件归档。\n');
    expect(structure.parserVersion).not.toBe(OCR_STRUCTURE_PARSER_VERSION);
    const elements = extractElements(structure);
    expect(elements.delivery?.period).toContain('扫描全能王');
  });

  it('preserves clauseNo on cross-page continuation so template alignment sees both halves', () => {
    const markdown = [
      '# 第 1 页',
      '第1条 付款',
      '1.1 甲方应按本合同约定支付',
      '扫描全能王',
      '# 第 2 页',
      '服务费用。',
    ].join('\n');
    const structure = buildOcrStructure(markdown).structure;
    const clauses = splitClauses(structure);
    expect(clauses.filter((clause) => clause.clauseNo === '第1条').length).toBeGreaterThanOrEqual(2);
    const template = templateModelFromWire({
      template_id: 'tpl_cross_page',
      template_access: 'ok',
      version: '2026.12',
      comparison_enabled: true,
      document_name: '跨页测试模板',
      clauses: [
        { clause_no: 1, text: '1.1 甲方应按本合同约定支付服务费用。', locked: true, fillable: false, fillable_fields: [] },
      ],
      locked_clauses: [{ clause_no: 1, title: '付款' }],
      fillable_fields: [],
    });
    const outcome = runTemplateCheck({
      structure,
      template,
      effectiveRules: effectiveForProcurement(),
      clauses,
    });
    expect(outcome.summary.locked).toEqual({ total: 1, passed: 1, changed: 0, missing: 0 });
    expect(outcome.findings.filter((item) => item.checkPointId === 'cp-template-lock-changed')).toEqual([]);
  });

  it('keeps carried clauseNo when continuation starts with 1.2 or （二）, without merging into clause 2', () => {
    const markdown = [
      '# 第 1 页',
      '第1条 付款',
      '1.1 甲方应支付合同款',
      '扫描全能王',
      '# 第 2 页',
      '1.2 付款期限为____个工作日。',
      '（二）乙方应配合提供资料。',
      '第2条 期限',
      '2.1 本合同期限为30日。',
    ].join('\n');
    const structure = buildOcrStructure(markdown).structure;
    const clauses = splitClauses(structure);
    expect(clauses.some((clause) => clause.clauseNo === '1.2')).toBe(false);
    expect(clauses.some((clause) => clause.clauseNo === '（二）')).toBe(false);
    const article1 = clauses.filter((clause) => clause.clauseNo === '第1条');
    expect(article1.length).toBeGreaterThanOrEqual(2);
    expect(article1.some((clause) => clause.text.includes('1.2 付款期限为____个工作日。'))).toBe(true);
    expect(article1.some((clause) => clause.text.includes('（二）乙方应配合提供资料。'))).toBe(true);
    const article2 = clauses.filter((clause) => clause.clauseNo === '第2条');
    expect(article2).toHaveLength(1);
    expect(article2[0]!.text).toContain('2.1 本合同期限为30日。');
    expect(article2[0]!.text).not.toContain('（二）');
    // 模板可填空白位于续页续条时，anchor/quote 必须精确切片续条位置
    const template = templateModelFromWire({
      template_id: 'tpl_cont_anchor',
      template_access: 'ok',
      version: '2026.12',
      comparison_enabled: true,
      document_name: '续页锚点测试模板',
      clauses: [
        {
          clause_no: 1,
          text: '1.1 甲方应支付合同款1.2 付款期限为____个工作日。',
          locked: true,
          fillable: true,
          fillable_fields: ['payment_days'],
        },
        { clause_no: 2, text: '2.1 本合同期限为30日。', locked: true, fillable: false, fillable_fields: [] },
      ],
      locked_clauses: [{ clause_no: 1, title: '付款' }, { clause_no: 2, title: '期限' }],
      fillable_fields: [{ key: 'payment_days', label: '付款期限', clause_no: 1, required: true }],
    });
    const outcome = runTemplateCheck({
      structure,
      template,
      effectiveRules: effectiveForProcurement(),
      clauses,
    });
    const fillFinding = outcome.findings.find((item) => item.checkPointId === 'cp-template-fillable-missing');
    expect(fillFinding).toBeDefined();
    expect(fillFinding!.quote).toContain('1.2 付款期限为____个工作日。');
    expect(structure.text.slice(fillFinding!.anchor.charStart, fillFinding!.anchor.charEnd)).toBe(fillFinding!.quote);
    expect(fillFinding!.anchor.charStart).toBeGreaterThan(structure.text.indexOf('第 2 页'));
    expect(outcome.summary.locked).toEqual({ total: 2, passed: 2, changed: 0, missing: 0 });
  });

  it('does not rebuild noise clauses from legacy persisted OCR structure', () => {
    const legacy = {
      parserVersion: 'doc-struct-v1',
      text: '# 第 1 页\n扫描全能王\n3亿人都在用的扫描App',
      blocks: [],
      pages: [{ page: 1, charStart: 0, charEnd: 30 }],
    };
    expect(splitClauses(legacy)).toEqual([]);
  });
});

describe('final review BLOCKs: half-tail body seal wording + non-OCR source isolation', () => {
  it('does not treat body seal obligations in second half as signature markers', () => {
    const preamble = Array.from({ length: 8 }, (_, index) => (
      `第${index + 1}条 条款${index + 1}\n乙方应按合同约定履行第${index + 1}项义务。`
    )).join('\n');
    const text = [
      preamble,
      '乙方应加盖公章',
      '双方应在报价文件上加盖公章',
      '甲方（盖章）后生效。',
      '双方确认其他事项继续有效。',
    ].join('\n');
    const structure = structureFromText(text);
    const tail = signatureTailAnchor(structure);
    expect(tail).not.toBeNull();
    expect(tail!.quote).toBe('双方确认其他事项继续有效。');
    expect(tail!.quote).not.toContain('加盖公章');
    expect(tail!.quote).not.toContain('后生效');
  });

  it('keeps non-OCR DOCX/PDF/txt weak footer-like table quotes and signature fallback intact', () => {
    const effective = effectiveForProcurement();
    const rule = effective.rules.find((item) => item.id === 'party-001')!;
    const checkPointId = rule.checkPoints[0]!.id;
    for (const quote of ['1/2', '- 3 -', 'Page 2 of 5']) {
      const structure = structureFromText(`第1条 内容\n${quote}\n正文。`);
      const llm = recheckReviewItems({
        structure,
        effectiveRules: effective,
        deterministicFindings: [],
        llmDrafts: [{ ruleId: 'party-001', quote, rationale: 'non-OCR table quote' }],
        lawHits: [],
      });
      expect(llm.items, quote).toHaveLength(1);
      expect(llm.items[0]!.quote).toBe(quote);
      expect(llm.items[0]!.anchor.verified).toBe(true);

      const start = structure.text.indexOf(quote);
      const det = buildDeterministicReviewItem({
        rule,
        checkPointId,
        quote,
        anchor: { charStart: start, charEnd: start + quote.length, verified: true, confidence: 'exact' },
        rationale: 'non-OCR deterministic quote',
      });
      const deterministic = recheckReviewItems({
        structure,
        effectiveRules: effective,
        deterministicFindings: [det],
        lawHits: [],
      });
      expect(deterministic.items, quote).toHaveLength(1);
      expect(deterministic.items[0]!.quote).toBe(quote);

      const trailing = structureFromText(`第1条 内容\n正文。\n${quote}`);
      const tail = signatureTailAnchor(trailing);
      expect(tail, quote).not.toBeNull();
      expect(tail!.quote, quote).toBe(quote);
    }

    const multi = structureFromText('第1条 内容\n1/2\n正文。');
    const out = recheckReviewItems({
      structure: multi,
      effectiveRules: effective,
      deterministicFindings: [],
      llmDrafts: [{ ruleId: 'party-001', quote: '第1条 内容\n1/2', rationale: 'non-OCR multiline' }],
      lawHits: [],
    });
    expect(out.items).toHaveLength(1);
    expect(out.items[0]!.quote).toContain('1/2');
  });

  it('requires multiple same-rule unlocated items to match draft clause identity before merging', () => {
    const effective = effectiveForProcurement();
    const rule = effective.rules.find((item) => item.id === 'party-001')!;
    const checkPointId = rule.checkPoints[0]!.id;
    const structure = structureFromText('第1条 内容\n甲方应按期付款。\n第2条 其他\n正文。');
    const det1 = buildDeterministicReviewItem({
      rule,
      checkPointId,
      quote: '',
      anchor: { charStart: 0, charEnd: 0, verified: false },
      rationale: '缺项1',
      details: { anchorStatus: 'unlocated', clauseNo: 1 },
    });
    const det2 = buildDeterministicReviewItem({
      rule,
      checkPointId,
      quote: '',
      anchor: { charStart: 0, charEnd: 0, verified: false },
      rationale: '缺项2',
      details: { anchorStatus: 'unlocated', clauseNo: 2 },
    });
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: [det1, det2],
      llmDrafts: [{
        ruleId: 'party-001',
        checkpointRef: checkPointId,
        quote: '甲方应按期付款。',
        anchor: { clauseNo: '2' },
        rationale: '定位第2项',
      }],
      lawHits: [],
    });
    expect(out.items).toHaveLength(2);
    const stillUnlocated = out.items.filter((item) => item.unlocated === true);
    expect(stillUnlocated).toHaveLength(1);
    expect(stillUnlocated[0]!.details?.clauseNo).toBe(1);
    const located = out.items.find((item) => item.unlocated !== true)!;
    expect(located.quote).toBe('甲方应按期付款。');
    expect(located.details?.clauseNo).toBe(2);
    expect(located.source).toBe('deterministic+llm');
  });
});

describe('template alignment numbering alias preference', () => {
  it('prefers 第N条 over independent bracket （N） when both parse to the same number', () => {
    const structure = structureFromText('（一）第一项\n（二）第二项\n第2条 第二条内容');
    const clauses = splitClauses(structure);
    const template = templateModelFromWire({
      template_id: 'tpl_rank',
      template_access: 'ok',
      version: '2026.12',
      comparison_enabled: true,
      document_name: '编号别名测试模板',
      clauses: [{ clause_no: 2, text: '第二条内容', locked: true, fillable: false, fillable_fields: [] }],
      locked_clauses: [{ clause_no: 2, title: '第二条' }],
      fillable_fields: [],
    });
    const alignment = alignTemplateClauses(structure, template, clauses);
    expect(alignment[0]!.contractClause?.clauseNo).toBe('第2条');
  });
});
