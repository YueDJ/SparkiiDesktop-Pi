import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildOcrStructure, isOcrNoiseQuote } from '@sparkii/connectors';
import { splitClauses } from '../shared/contract-review/engine/clause-split.js';
import { signatureTailAnchor } from '../shared/contract-review/engine/extract-elements.js';
import { evaluateContract } from '../shared/contract-review/engine/evaluate.js';
import { recheckReviewItems } from '../shared/contract-review/evidence/recheck.js';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import { FIXTURES_ROOT } from './contract-fixture-helpers.js';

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
    // 最后一页正文保留真实签署区，不把水印当正文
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

describe('missing-clause unlocated + quote blacklist guard', () => {
  it('returns null when only watermarks/headers exist and never fabricates a watermark quote', () => {
    const onlyNoise = '# 第 1 页\n扫描全能王\n3亿人都在用的扫描App\n第 1 页 共 1 页';
    const built = buildOcrStructure(onlyNoise);
    expect(built.structure.text).toBe(onlyNoise);
    expect(built.structure.blocks).toEqual([]);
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
      expect(finding.anchor.verified).toBe(false);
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
    expect(rechecked.items).toEqual([]);
    expect(rechecked.diagnostics.droppedUnverified).toBeGreaterThanOrEqual(2);
  });

  it('quote guard rejects watermarks, page headings and footers but allows real clause text', () => {
    expect(isOcrNoiseQuote('3亿人都在用的扫描App')).toBe(true);
    expect(isOcrNoiseQuote('扫描全能王')).toBe(true);
    expect(isOcrNoiseQuote('# 第 2 页')).toBe(true);
    expect(isOcrNoiseQuote('第 2 页 共 5 页')).toBe(true);
    expect(isOcrNoiseQuote('Page 2 of 5')).toBe(true);
    expect(isOcrNoiseQuote('合同总价为人民币壹佰贰拾万元整（¥1,200,000）。')).toBe(false);
  });
});
