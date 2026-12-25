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
import { runTemplateCheck } from '../shared/contract-review/template/check.js';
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

  it('missing-clause deterministic findings never quote watermark and recheck keeps real quotes anchored', () => {
    const effective = effectiveForProcurement();
    const evaluation = evaluateContract({
      structure,
      effectiveRules: effective,
      input: { contractType: 'procurement', myRole: 'party_b', businessLines: ['bim', 'software', 'procurement'] },
      company: null,
    });
    const missingRules = new Set(['party-001', 'party-003', 'scope-002']);
    const missingFindings = evaluation.findings.filter((item) => item.ruleId && missingRules.has(item.ruleId));
    expect(missingFindings.length).toBeGreaterThan(0);
    for (const finding of missingFindings) {
      expect(hasWatermarkOrHeader(finding.quote)).toBe(false);
      expect(isOcrNoiseQuote(finding.quote)).toBe(false);
      expect(finding.quote.length).toBeGreaterThan(0);
      expect(finding.quote).toContain('供应商（公章）');
      expect(structure.text.slice(finding.anchor.charStart, finding.anchor.charEnd)).toBe(finding.quote);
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
      expect(item.quote.length, item.reviewPointId).toBeGreaterThan(0);
      expect(hasWatermarkOrHeader(item.quote), item.reviewPointId).toBe(false);
      expect(isOcrNoiseQuote(item.quote), item.reviewPointId).toBe(false);
      expect(structure.text.slice(item.anchor.charStart, item.anchor.charEnd)).toBe(item.quote);
    }
    expect(rechecked.items.some((item) => item.ruleId && missingRules.has(item.ruleId) && item.quote.includes('供应商（公章）'))).toBe(true);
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
    const badUnlocated = makeResult({
      items: [{ ...rechecked.items.find((item) => item.ruleId === 'party-001')!, quote: '甲方应按期付款。' }],
    });
    expect(parseReviewPackage(badUnlocated).kind).toBe('invalid');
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

  it('quote guard rejects watermarks/page-headings/footers but allows real clause text and multi-line quote containing one noise line', () => {
    expect(isOcrNoiseQuote('3亿人都在用的扫描App')).toBe(true);
    expect(isOcrNoiseQuote('扫描全能王')).toBe(true);
    expect(isOcrNoiseQuote('# 第 2 页')).toBe(true);
    expect(isOcrNoiseQuote('第 2 页 共 5 页')).toBe(true);
    expect(isOcrNoiseQuote('Page 2 of 5')).toBe(false);
    expect(isOcrNoiseQuote('合同总价为人民币壹佰贰拾万元整（¥1,200,000）。')).toBe(false);
    expect(isOcrNoiseQuote('供应商（公章）：\n扫描全能王')).toBe(false);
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
});
