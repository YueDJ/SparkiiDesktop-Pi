import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { WorkspacePathProbe } from '@sparkii/approval';
import type { DocumentStructure, DocumentTable } from '@sparkii/connectors';
import { parseDocument } from '@sparkii/connectors';
import {
  createWorkspaceFileFence,
  type WorkspaceFileFence,
} from '../electron/main/security/workspace-file-service.js';
import type {
  ContractElements,
  ReviewDecision,
  ReviewDecisionsFile,
  ReviewItem,
  ReviewResultPackage,
  TemplateCheckSummary,
} from '../shared/contract-review/domain.js';
import type { ContractExportKind, PinnedConfigSnapshot } from '../shared/contract-review/types-config.js';

export const TEST_REVIEW_ID = 'rv_11111111-1111-4111-8111-111111111111';
export const TEST_SESSION_ID = 'session-export-1';
export const TEST_USER_KEY = '0123456789abcdef';

export const FIXTURE_DOCX_DIR = join(__dirname, 'fixtures', 'contract-review', 'spike', 'docx');

export async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export function makeReviewItem(overrides: Partial<ReviewItem> = {}): ReviewItem {
  return {
    reviewPointId: 'rule:pay-001#cp1',
    ruleId: 'pay-001',
    checkPointId: 'cp-pay-001',
    category: 'payment',
    severity: 'high',
    negotiationTier: 'must_hold',
    anchor: { clauseNo: '第3条', paragraph: 1, charStart: 10, charEnd: 30, verified: true, confidence: 'exact' },
    quote: '合同总价为人民币壹佰万元整（¥1,200,000）',
    rationale: '大小写金额不一致，应以大写金额为准并更正',
    legalBasisStatus: 'found',
    legalBasisRefs: [
      {
        entryId: 'civil-577',
        checksum: 'a'.repeat(64),
        lawName: '中华人民共和国民法典',
        articleNo: '第五百七十七条',
        version: '2026.12',
        quote: '当事人一方不履行合同义务或者履行合同义务不符合约定的，应当承担继续履行、采取补救措施或者赔偿损失等违约责任。',
      },
    ],
    proposedText: '合同总价为人民币壹佰贰拾万元整（¥1,200,000）',
    fallbackTexts: [{ tier: 'concede', text: '合同总价为人民币壹佰贰拾万元整（¥1,200,000），双方另行确认。' }],
    confidence: 0.97,
    needsConfirm: false,
    legalConfirmDefault: false,
    escalation: { required: false },
    evidence: [
      { kind: 'rule', ruleId: 'pay-001', checkPointId: 'cp-pay-001', title: '付款金额大小写一致' },
      { kind: 'contract', quote: '合同总价为人民币壹佰万元整（¥1,200,000）', anchor: { charStart: 10, charEnd: 30 } },
    ],
    source: 'deterministic',
    ...overrides,
  };
}

export function makeDecision(overrides: Partial<ReviewDecision> & { reviewPointId: string }): ReviewDecision {
  return {
    status: 'pending',
    chosenTier: 'must_hold',
    finalText: '',
    edited: false,
    needsLegal: false,
    updatedAt: '2026-12-24T10:00:00.000Z',
    ...overrides,
  };
}

export function makeDecisionsFile(decisions: Record<string, ReviewDecision>, reviewId = TEST_REVIEW_ID): ReviewDecisionsFile {
  return {
    schemaVersion: 1,
    reviewId,
    decisions,
    updatedAt: '2026-12-24T10:00:00.000Z',
    digest: 'd'.repeat(64),
  };
}

export function makeTemplateCheck(overrides: Partial<TemplateCheckSummary> = {}): TemplateCheckSummary {
  return {
    template: { templateId: 'tpl-1', documentName: '采购合同标准模板', version: '1.0' },
    templateAccess: 'ok',
    comparisonEnabled: true,
    status: 'evaluated',
    lockedClauseCount: 3,
    fillableFieldCount: 2,
    usesCurrentTemplate: {
      verdict: 'yes',
      reason: 'declared_match',
      coverage: 0.9,
      threshold: 0.6,
      declaredName: '采购合同标准模板',
      declaredVersion: '1.0',
    },
    locked: { total: 3, passed: 2, changed: 1, missing: 0 },
    fillable: { total: 2, filled: 1, missing: 1 },
    ...overrides,
  };
}

export function makeElements(overrides: Partial<ContractElements> = {}): ContractElements {
  return {
    parties: [
      { roleLabel: '甲方', name: '辰普森（上海）数字科技有限公司' },
      { roleLabel: '乙方', name: '供应商甲' },
    ],
    contractNo: 'HT-2026-001',
    signDate: '2026-12-01',
    effectiveDate: '2026-12-05',
    amount: { numeric: 1200000, currency: 'CNY', upperCase: '人民币壹佰贰拾万元整' },
    paymentNodes: [
      { index: 1, percent: 30, days: 5 },
      { index: 2, percent: 70, days: 30, condition: '验收合格' },
    ],
    delivery: { period: '2027-05-20' },
    acceptance: { period: '7 个工作日', standard: '书面确认' },
    breach: { rate: '0.5%/日', cap: '合同总价 10%' },
    jurisdiction: { text: '甲方所在地有管辖权的人民法院' },
    attachments: [{ name: '技术附件一' }],
    ...overrides,
  };
}

export function makeResult(overrides: Partial<ReviewResultPackage> = {}): ReviewResultPackage {
  const base: ReviewResultPackage = {
    schemaVersion: 2,
    reviewId: TEST_REVIEW_ID,
    sessionId: TEST_SESSION_ID,
    seedVersion: 'seed-2026.12',
    configVersion: 3,
    configSource: 'enterprise',
    configPublishedAt: '2026-12-20T08:00:00.000Z',
    configPublishedBy: { id: 'u-1', displayName: '平台管理员' },
    lawLibraryVersion: '2026.12',
    generatedAt: '2026-12-24T10:00:00.000Z',
    status: 'completed',
    input: {
      contractType: 'procurement',
      contractTypeSource: 'detected',
      contractTypeConfidence: 0.92,
      myRole: 'party_a',
      myRoleLabel: '甲方',
      businessLines: ['procurement'],
      template: { templateId: 'tpl-1', templateAccess: 'ok', version: '1.0', documentName: '采购合同标准模板' },
      checklistLabel: '企业审查清单',
    },
    document: { fileName: '采购合同.docx', kind: 'docx', parserVersion: 'doc-struct-v1', pageCount: 6 },
    summary: {
      total: 0,
      mustFix: 0,
      negotiate: 0,
      lowConfirm: 0,
      needsLegal: 0,
      byCategory: {},
    },
    elements: makeElements(),
    templateCheck: makeTemplateCheck(),
    items: [],
    knowledgeStatus: {
      configured: true,
      available: true,
      datasetIds: ['ds-1'],
      datasets: [{ id: 'ds-1', name: '合同商务库', docCount: 12 }],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
      retrievedChunks: 2,
    },
    lawLibraryStatus: {
      versionAligned: false,
      snapshotValid: true,
      configVersion: '2026.12',
      configChecksum: 'c'.repeat(64),
      snapshotId: 'prc-contract-law',
      snapshotVersion: '2026.12',
      snapshotChecksum: 'b'.repeat(64),
      snapshotSource: 'platform',
    },
    diagnostics: {
      droppedUnverified: 0,
      fuzzyAnchored: 0,
      gradeOverridden: 0,
      failedGroups: 0,
      droppedCitations: 0,
      skippedRules: 0,
      skippedCheckers: 0,
      unknownSeedRuleIds: [],
      templateChecksSkipped: false,
      unboundFillableUnresolved: 0,
    },
  };
  const merged: ReviewResultPackage = {
    ...base,
    ...overrides,
    input: { ...base.input, ...(overrides.input ?? {}) },
    document: { ...base.document, ...(overrides.document ?? {}) },
    summary: { ...base.summary, ...(overrides.summary ?? {}) },
    elements: overrides.elements ?? base.elements,
    templateCheck: overrides.templateCheck ?? base.templateCheck,
    items: overrides.items ?? base.items,
    knowledgeStatus: overrides.knowledgeStatus ?? base.knowledgeStatus,
    lawLibraryStatus: overrides.lawLibraryStatus ?? base.lawLibraryStatus,
    diagnostics: overrides.diagnostics ?? base.diagnostics,
  };
  if (overrides.items) {
    merged.summary = {
      ...merged.summary,
      total: merged.items.length,
      mustFix: merged.items.filter((item) => item.severity === 'high').length,
      negotiate: merged.items.filter((item) => item.severity === 'medium').length,
      lowConfirm: merged.items.filter((item) => item.severity === 'low').length,
      needsLegal: merged.items.filter((item) => item.legalConfirmDefault).length,
    };
  }
  return merged;
}

export function makeSnapshot(overrides: Partial<PinnedConfigSnapshot> = {}): PinnedConfigSnapshot {
  const baseConfig = {
    configVersion: 3,
    updatedAt: '2026-12-20T08:00:00.000Z',
    publishedAt: '2026-12-20T08:00:00.000Z',
    publishedBy: { id: 'u-1', displayName: '平台管理员' },
    company: {
      legalName: '辰普森（上海）数字科技有限公司',
      aliases: [],
      unifiedSocialCreditCode: '',
      registeredAddress: '',
      legalRepresentative: '',
      contactName: '',
      contactTitle: '',
      contactEmail: '',
    },
    role: {
      defaultOurRole: 'party_a' as const,
      negotiationScale: 'balanced' as const,
      escalationTargets: [{ department: '法务部', name: '法务负责人' }],
    },
    businessLines: ['procurement' as const],
    templates: [],
    reviewRules: [],
    checklistName: '企业审查清单',
    knowledge: {
      datasetIds: ['ds-1'],
      datasets: [{ id: 'ds-1', name: '合同商务库', docCount: 12 }],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none' as const,
      topK: 8,
      similarityThreshold: 0.55,
    },
    lawLibrary: {
      id: 'prc-contract-law',
      version: '2026.12',
      updatedAt: '2026-12-24T18:10:00+08:00',
      checksum: 'b'.repeat(64),
      entryCount: 96,
    },
    warnings: [],
    templateForbiddenCount: 0,
    diagnostics: [],
  };
  return {
    schemaVersion: 1,
    reviewId: TEST_REVIEW_ID,
    userKey: TEST_USER_KEY,
    source: 'enterprise',
    configVersion: 3,
    updatedAt: '2026-12-20T08:00:00.000Z',
    publishedAt: '2026-12-20T08:00:00.000Z',
    publishedBy: { id: 'u-1', displayName: '平台管理员' },
    config: baseConfig,
    seedVersion: 'seed-2026.12',
    lawLibrary: { id: 'prc-contract-law', version: '2026.12', checksum: 'b'.repeat(64) },
    lawSnapshotSource: 'platform',
    knowledge: baseConfig.knowledge,
    ...overrides,
  };
}

export function makePlainStructure(text: string): DocumentStructure {
  const blocks = [];
  let cursor = 0;
  let paragraph = 0;
  for (const line of text.split('\n')) {
    const start = cursor;
    const end = start + line.length;
    if (line.trim()) {
      blocks.push({
        id: `b${paragraph}`,
        kind: 'paragraph' as const,
        paragraph,
        charStart: start,
        charEnd: end,
        text: line,
      });
    }
    paragraph += 1;
    cursor = end + 1;
  }
  return { parserVersion: 'doc-struct-v1', text, blocks, tables: [] };
}

export async function loadFixtureStructure(fileName: string): Promise<DocumentStructure> {
  const parsed = await parseDocument(join(FIXTURE_DOCX_DIR, fileName), { includeStructure: true });
  if (!parsed.structure) throw new Error(`fixture ${fileName} has no structure`);
  return parsed.structure;
}

export function findQuoteAnchor(structure: DocumentStructure, quote: string): { charStart: number; charEnd: number } {
  const fromBlocks = structure.blocks.find((block) => block.text.includes(quote));
  if (fromBlocks) {
    const offset = fromBlocks.text.indexOf(quote);
    return { charStart: fromBlocks.charStart + offset, charEnd: fromBlocks.charStart + offset + quote.length };
  }
  for (const table of structure.tables ?? []) {
    for (const row of table.rows) {
      for (const cell of row.cells) {
        if (cell.text.includes(quote)) {
          const offset = cell.text.indexOf(quote);
          return { charStart: cell.charStart + offset, charEnd: cell.charStart + offset + quote.length };
        }
      }
    }
  }
  const idx = structure.text.indexOf(quote);
  if (idx < 0) throw new Error(`quote not found in structure: ${quote}`);
  return { charStart: idx, charEnd: idx + quote.length };
}

export function keyOf(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function makeProbe(reparse = new Set<string>(), existingOverride?: (abs: string) => boolean): WorkspacePathProbe {
  return {
    inspect: async (target) => {
      const abs = resolve(target);
      const exists = existingOverride ? existingOverride(abs) : existsSync(abs);
      return {
        displayPath: target,
        canonicalPath: abs,
        identity: `mock:${keyOf(abs)}`,
        nearestExistingAncestor: abs,
        isDirectory: exists ? statSync(abs).isDirectory() : false,
        isReparsePoint: reparse.has(keyOf(abs)),
        exists,
      };
    },
    isSameOrDescendant: async (root, target) => {
      const r = keyOf(root);
      const t = keyOf(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left, right) => keyOf(left) === keyOf(right),
  };
}

export function makeFence(probe: WorkspacePathProbe = makeProbe()): WorkspaceFileFence {
  return createWorkspaceFileFence({
    pathProbe: probe,
    protectedRoots: [],
  } as never);
}

export interface ReviewFilesOptions {
  dataDir: string;
  userKey?: string;
  reviewId?: string;
  sessionId?: string;
  result?: ReviewResultPackage;
  decisions?: ReviewDecisionsFile | null;
  snapshot?: PinnedConfigSnapshot | null;
  meta?: Record<string, unknown>;
  structure?: DocumentStructure | null;
}

export function reviewDirOf(dataDir: string, userKey = TEST_USER_KEY, reviewId = TEST_REVIEW_ID): string {
  return join(dataDir, 'contract-review', 'users', userKey, 'reviews', reviewId);
}

export async function writeReviewFiles(opts: ReviewFilesOptions): Promise<string> {
  const userKey = opts.userKey ?? TEST_USER_KEY;
  const reviewId = opts.reviewId ?? TEST_REVIEW_ID;
  const sessionId = opts.sessionId ?? TEST_SESSION_ID;
  const dir = reviewDirOf(opts.dataDir, userKey, reviewId);
  await mkdir(dir, { recursive: true });
  const meta = {
    reviewId,
    userKey,
    sessionId,
    createdAt: '2026-12-24T10:00:00.000Z',
    updatedAt: '2026-12-24T10:00:00.000Z',
    status: 'completed',
    document: { fileName: '采购合同.docx', path: 'C:/old/workspace/input/采购合同.docx', kind: 'docx', parserVersion: 'doc-struct-v1' },
    ...(opts.meta ?? {}),
  };
  await writeFile(join(dir, 'meta.json'), JSON.stringify(meta), 'utf8');
  const result = opts.result ?? makeResult({ reviewId, sessionId });
  await writeFile(join(dir, 'result.json'), JSON.stringify(result), 'utf8');
  if (opts.decisions !== null) {
    const decisions = opts.decisions ?? makeDecisionsFile({});
    await writeFile(join(dir, 'decisions.json'), JSON.stringify(decisions), 'utf8');
  }
  if (opts.snapshot !== null) {
    const snapshot = opts.snapshot ?? makeSnapshot({ reviewId, userKey });
    await writeFile(join(dir, 'config-snapshot.json'), JSON.stringify(snapshot), 'utf8');
  }
  if (opts.structure) {
    await writeFile(join(dir, 'structure.json'), JSON.stringify(opts.structure), 'utf8');
  }
  return dir;
}

export async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

export function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function extractWtTexts(xml: string): string[] {
  const out: string[] = [];
  for (const match of xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
    out.push(decodeXmlText(match[1] ?? ''));
  }
  return out;
}

export function extractDelTexts(xml: string): string[] {
  const out: string[] = [];
  for (const match of xml.matchAll(/<w:delText(?:\s[^>]*)?>([\s\S]*?)<\/w:delText>/g)) {
    out.push(decodeXmlText(match[1] ?? ''));
  }
  return out;
}

export function visibleText(xml: string): string {
  return extractWtTexts(xml).join('');
}

/** 模拟 Word「接受全部修订」：移除 w:del 子树，保留 w:t（含 w:ins 内）。 */
export function acceptAllText(documentXml: string): string {
  const withoutDeletes = documentXml.replace(/<w:del(?:\s[^>]*)?>[\s\S]*?<\/w:del>/g, '');
  return visibleText(withoutDeletes);
}

export function extractInsTexts(xml: string): string[] {
  const out: string[] = [];
  for (const ins of xml.matchAll(/<w:ins(?:\s[^>]*)?>([\s\S]*?)<\/w:ins>/g)) {
    out.push(...extractWtTexts(ins[1] ?? ''));
  }
  return out;
}

export function extractCommentTexts(commentsXml: string): string[] {
  const out: string[] = [];
  for (const comment of commentsXml.matchAll(/<w:comment\b[\s\S]*?<\/w:comment>/g)) {
    out.push(extractWtTexts(comment[0]).join(''));
  }
  return out;
}

export function extractTables(documentXml: string): Array<{ rows: string[][] }> {
  const tables: Array<{ rows: string[][] }> = [];
  for (const tableMatch of documentXml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)) {
    const tableXml = tableMatch[0];
    const rows: string[][] = [];
    for (const rowMatch of tableXml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
      const rowXml = rowMatch[0];
      const cells: string[] = [];
      for (const cellMatch of rowXml.matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)) {
        cells.push(visibleText(cellMatch[0]));
      }
      rows.push(cells);
    }
    tables.push({ rows });
  }
  return tables;
}

export function extractGridCols(documentXml: string): number {
  const tableMatch = documentXml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/);
  if (!tableMatch) return 0;
  return [...tableMatch[0].matchAll(/<w:gridCol\b/g)].length;
}

export function allDocxTextEntries(buffer: Buffer): string {
  return visibleText(String(buffer));
}

export function sectionBetween(text: string, startMarker: string, endMarker?: string): string {
  const start = text.indexOf(startMarker);
  if (start < 0) return '';
  const from = start + startMarker.length;
  const end = endMarker ? text.indexOf(endMarker, from) : -1;
  return end >= 0 ? text.slice(from, end) : text.slice(from);
}

export function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export const DEFAULT_OPINION_ITEMS: ReviewItem[] = [
  makeReviewItem({
    reviewPointId: 'rule:pay-001#cp1',
    ruleId: 'pay-001',
    severity: 'high',
    negotiationTier: 'must_hold',
    quote: '合同总价为人民币壹佰万元整（¥1,200,000）',
    rationale: '大小写金额不一致，应以大写金额为准并更正',
    proposedText: '合同总价为人民币壹佰贰拾万元整（¥1,200,000）',
    evidence: [
      { kind: 'rule', ruleId: 'pay-001', checkPointId: 'cp-pay-001', title: '付款金额大小写一致' },
      { kind: 'contract', quote: '合同总价为人民币壹佰万元整（¥1,200,000）', anchor: { charStart: 10, charEnd: 30 } },
    ],
  }),
  makeReviewItem({
    reviewPointId: 'rule:delivery-002#cp1',
    ruleId: 'delivery-002',
    category: 'delivery',
    severity: 'medium',
    negotiationTier: 'priority',
    quote: '验收后 60 日内付款',
    rationale: '账期过长，超过公司管理办法 30 日上限',
    proposedText: '验收后 30 日内付款',
    fallbackTexts: [{ tier: 'concede', text: '验收后 45 日内付款' }],
    legalBasisStatus: 'not_found',
    legalBasisRefs: [],
    needsConfirm: false,
    legalConfirmDefault: false,
    anchor: { clauseNo: '第5条', paragraph: 2, charStart: 40, charEnd: 50, verified: true, confidence: 'exact' },
    evidence: [
      { kind: 'rule', ruleId: 'delivery-002', checkPointId: 'cp-delivery-002', title: '付款账期上限' },
      {
        kind: 'knowledge',
        datasetId: 'ds-1',
        documentId: 'doc-9',
        documentName: '公司采购管理办法.pdf',
        chunkId: 'chunk-1',
        quote: '账期原则上不超过30日',
      },
    ],
  }),
  makeReviewItem({
    reviewPointId: 'rule:accept-003#cp1',
    ruleId: 'accept-003',
    category: 'delivery',
    severity: 'low',
    negotiationTier: 'priority',
    quote: '甲方满意后验收',
    rationale: '验收标准过于主观，需人工确认是否可执行',
    proposedText: '验收标准以双方书面确认的技术标准为准',
    legalBasisStatus: 'not_found',
    legalBasisRefs: [],
    needsConfirm: true,
    legalConfirmDefault: false,
    anchor: { clauseNo: '第6条', paragraph: 3, charStart: 60, charEnd: 70, verified: false, confidence: 'fuzzy', ambiguous: true },
    escalation: { required: true, reason: 'anchor 降级需人工确认' },
    evidence: [{ kind: 'rule', ruleId: 'accept-003', checkPointId: 'cp-accept-003', title: '验收标准明确' }],
  }),
  makeReviewItem({
    reviewPointId: 'rule:breach-004#cp1',
    ruleId: 'breach-004',
    category: 'breach',
    severity: 'medium',
    negotiationTier: 'legal_confirm',
    quote: '乙方承担全部赔偿责任',
    rationale: '赔偿责任无上限，需法务确认是否可接受',
    proposedText: '乙方赔偿以合同总价为上限',
    legalBasisStatus: 'found',
    legalBasisRefs: [
      {
        entryId: 'civil-584',
        checksum: 'e'.repeat(64),
        lawName: '中华人民共和国民法典',
        articleNo: '第五百八十四条',
        version: '2026.12',
        quote: '损失赔偿额应当相当于因违约所造成的损失。',
      },
    ],
    needsConfirm: false,
    legalConfirmDefault: true,
    anchor: { clauseNo: '第8条', paragraph: 4, charStart: 80, charEnd: 95, verified: true, confidence: 'exact' },
    evidence: [
      { kind: 'rule', ruleId: 'breach-004', checkPointId: 'cp-breach-004', title: '赔偿责任上限' },
      {
        kind: 'law',
        ref: {
          entryId: 'civil-584',
          checksum: 'e'.repeat(64),
          lawName: '中华人民共和国民法典',
          articleNo: '第五百八十四条',
          version: '2026.12',
          quote: '损失赔偿额应当相当于因违约所造成的损失。',
        },
      },
    ],
  }),
  makeReviewItem({
    reviewPointId: 'rule:dispute-005#cp1',
    ruleId: 'dispute-005',
    category: 'dispute',
    severity: 'low',
    negotiationTier: 'priority',
    quote: '争议由乙方所在地法院管辖',
    rationale: '管辖约定对我方不利但可接受，已忽略',
    proposedText: '争议由甲方所在地法院管辖',
    legalBasisStatus: 'not_found',
    legalBasisRefs: [],
    needsConfirm: true,
    legalConfirmDefault: false,
    anchor: { clauseNo: '第9条', paragraph: 5, charStart: 100, charEnd: 115, verified: true, confidence: 'exact' },
    evidence: [{ kind: 'rule', ruleId: 'dispute-005', checkPointId: 'cp-dispute-005', title: '争议管辖地点' }],
  }),
];

export const DEFAULT_OPINION_DECISIONS = makeDecisionsFile({
  'rule:pay-001#cp1': makeDecision({
    reviewPointId: 'rule:pay-001#cp1',
    status: 'accepted',
    chosenTier: 'must_hold',
    finalText: '合同总价为人民币壹佰贰拾万元整（¥1,200,000）',
    edited: false,
    needsLegal: false,
  }),
  'rule:delivery-002#cp1': makeDecision({
    reviewPointId: 'rule:delivery-002#cp1',
    status: 'pending',
    chosenTier: 'priority',
    finalText: '验收后 30 日内付款',
    edited: false,
    needsLegal: false,
  }),
  'rule:accept-003#cp1': makeDecision({
    reviewPointId: 'rule:accept-003#cp1',
    status: 'pending',
    chosenTier: 'priority',
    finalText: '验收标准以双方书面确认的技术标准为准',
    edited: false,
    needsLegal: false,
  }),
  'rule:breach-004#cp1': makeDecision({
    reviewPointId: 'rule:breach-004#cp1',
    status: 'pending',
    chosenTier: 'legal_confirm',
    finalText: '乙方赔偿以合同总价为上限',
    edited: false,
    needsLegal: true,
  }),
  'rule:dispute-005#cp1': makeDecision({
    reviewPointId: 'rule:dispute-005#cp1',
    status: 'ignored',
    chosenTier: 'priority',
    finalText: '争议由甲方所在地法院管辖',
    edited: false,
    needsLegal: false,
  }),
});

export type ExportKind = ContractExportKind;

export function extractAllDocxVisibleTextFromBuffer(buffer: Buffer, zipText: (bytes: Buffer, name: string) => string): string {
  return visibleText(zipText(buffer, 'word/document.xml'));
}

export function tableRowsText(table: DocumentTable): string[][] {
  return table.rows.map((row) => row.cells.map((cell) => cell.text));
}
