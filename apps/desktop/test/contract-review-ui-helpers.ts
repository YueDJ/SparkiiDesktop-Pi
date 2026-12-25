import { vi } from 'vitest';
import type { AgentSurfaceActions, AgentSession } from '../src/surface/contract.js';
import type {
  ContractProgress,
  ContractElements,
  ReviewDecision,
  ReviewItem,
  ReviewResultPackage,
} from '../shared/contract-review/domain.js';
import type {
  ContractConfigViewState,
  ContractPreflightResult,
} from '../shared/contract-review/types-config.js';

export const REVIEW_ID = 'rv_11111111-1111-4111-8111-111111111111';
export const REVIEW_ID_2 = 'rv_22222222-2222-4222-8222-222222222222';
export const DOCUMENT_NAME = '软件委托开发合同（2026-03）.docx';
export const DOCUMENT_PATH = 'C:/tmp/软件委托开发合同（2026-03）.docx';
export const DOCUMENT_TEXT = [
  '软件委托开发合同',
  '第四条 付款方式',
  '4.1 合同签订后 5 个工作日内支付 40%，剩余款项于项目上线后支付。',
  '4.2 甲方逾期付款仅按同期贷款利率计息。',
  '第七条 知识产权',
  '7.1 乙方应将本项目全部源代码交付甲方，并不得保留任何权利。',
  '第八条 违约责任',
  '8.1 因乙方原因造成甲方损失的，乙方承担全部赔偿责任。',
  '第九条 验收',
  '9.1 甲方应在项目上线后 15 日内完成验收。',
].join('\n');

export function enterpriseConfig(over: Partial<ContractConfigViewState> = {}): ContractConfigViewState {
  const base: ContractConfigViewState = {
    phase: 'ready',
    source: 'enterprise',
    userKey: 'user-a',
    active: {
      configVersion: 3,
      updatedAt: '2026-12-22T08:40:00Z',
      publishedAt: '2026-12-22T08:40:00Z',
      publishedBy: { id: 'u-legal', displayName: '李静（法务管理员）' },
      fetchedAt: '2026-12-23T02:24:00Z',
      stale: false,
      etagMatched: true,
    },
    knowledge: {
      datasetIds: ['kb-contract', 'kb-software', 'kb-policy'],
      datasets: [
        { id: 'kb-contract', name: '合同商务', docCount: 608 },
        { id: 'kb-software', name: '软研', docCount: 103 },
        { id: 'kb-policy', name: '制度', docCount: 3 },
      ],
      missingDatasetCount: 1,
      datasetIdsEmptySemantics: 'none',
      topK: 5,
      similarityThreshold: 0.7,
    },
    lawLibrary: {
      configuredId: 'prc-contract-law',
      configuredVersion: '2026.12',
      configuredChecksum: 'a'.repeat(64),
      snapshotId: 'prc-contract-law',
      snapshotVersion: '2026.12',
      snapshotChecksum: 'b'.repeat(64),
      snapshotSource: 'platform',
      versionAligned: true,
      snapshotValid: true,
    },
    configSummary: {
      source: 'enterprise',
      configVersion: 3,
      checklistLabel: '辰普森标准清单 v3',
      company: { legalName: '辰普森（上海）数字科技有限公司' },
      role: { defaultOurRole: 'party_b', negotiationScale: 'balanced' },
      businessLines: ['software', 'bim'],
      template: {
        templateId: 'tpl-2026',
        templateAccess: 'ok',
        version: '2026',
        documentName: '2026 版模板',
        lockedCount: 12,
        fillableCount: 18,
      },
    },
    lastCheckedAt: '2026-12-23T02:24:00Z',
  };
  return {
    ...base,
    ...over,
    knowledge: { ...base.knowledge, ...(over.knowledge ?? {}) },
    lawLibrary: { ...base.lawLibrary, ...(over.lawLibrary ?? {}) },
    configSummary: {
      ...base.configSummary,
      ...(over.configSummary ?? {}),
      company: { ...(base.configSummary.company ?? {}), ...(over.configSummary?.company ?? {}) },
      role: { ...base.configSummary.role, ...(over.configSummary?.role ?? {}) } as any,
    },
  };
}

export function builtinConfig(over: Partial<ContractConfigViewState> = {}): ContractConfigViewState {
  const base: ContractConfigViewState = {
    phase: 'auth-required',
    source: 'builtin',
    userKey: 'local',
    knowledge: {
      datasetIds: [],
      datasets: [],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none',
      topK: 0,
      similarityThreshold: 0,
    },
    lawLibrary: {
      configuredId: null,
      configuredVersion: null,
      configuredChecksum: null,
      snapshotId: null,
      snapshotVersion: null,
      snapshotChecksum: null,
      snapshotSource: 'none',
      versionAligned: true,
      snapshotValid: false,
    },
    configSummary: {
      source: 'builtin',
      configVersion: null,
      checklistLabel: '通用内置清单',
      company: {},
      role: { defaultOurRole: 'party_b' },
      businessLines: [],
      template: null,
    },
  };
  return {
    ...base,
    ...over,
    knowledge: { ...base.knowledge, ...(over.knowledge ?? {}) },
    lawLibrary: { ...base.lawLibrary, ...(over.lawLibrary ?? {}) },
    configSummary: { ...base.configSummary, ...(over.configSummary ?? {}) } as any,
  };
}

export function makeItems(): ReviewItem[] {
  const anchor = (clauseNo: string, quote: string): ReviewItem['anchor'] => ({
    clauseNo,
    paragraph: 0,
    charStart: 0,
    charEnd: quote.length,
    verified: true,
    confidence: 'exact',
  });
  const quoteA = '合同签订后 5 个工作日内支付 40%，剩余款项于项目上线后支付。';
  const quoteB = '甲方逾期付款仅按同期贷款利率计息。';
  const quoteC = '因乙方原因造成甲方损失的，乙方承担全部赔偿责任。';
  const quoteD = '乙方应将本项目全部源代码交付甲方，并不得保留任何权利。';
  const quoteE = '甲方应在项目上线后 15 日内完成验收。';
  const lawRef = {
    entryId: 'civil-509',
    checksum: 'c'.repeat(64),
    lawName: '中华人民共和国民法典',
    articleNo: '第五百零九条',
    version: '2026.12',
    quote: '当事人应当按照约定全面履行自己的义务。',
  };
  return [
    {
      reviewPointId: 'rule:pay-01#cp1',
      ruleId: 'pay-01',
      checkPointId: 'cp1',
      category: 'payment',
      severity: 'high',
      negotiationTier: 'must_hold',
      anchor: anchor('第4条 4.1', quoteA),
      quote: quoteA,
      rationale: '付款节点未与验收挂钩：上线即需付清 60%，验收不通过会失去付款主动权。',
      legalBasisStatus: 'found',
      legalBasisRefs: [lawRef],
      proposedText: '合同签订后 5 个工作日内支付 30%；最终验收后 10 个工作日内支付 60%；质保期满后 10 个工作日内支付 10%。',
      fallbackTexts: [
        { tier: 'priority', text: '合同签订后支付 30%，上线后支付 40%，验收后支付 30%。' },
        { tier: 'concede', text: '预付款 30%，上线后支付 30%，最终验收后支付 30%，质保金 10%。' },
      ],
      confidence: 0.92,
      needsConfirm: false,
      legalConfirmDefault: false,
      escalation: { required: false },
      evidence: [
        { kind: 'rule', ruleId: 'pay-01', checkPointId: 'cp1', title: '付款节点与验收挂钩' },
        { kind: 'contract', quote: quoteA, anchor: anchor('第4条 4.1', quoteA) },
        { kind: 'law', ref: lawRef },
        { kind: 'knowledge', datasetId: 'kb-contract', documentId: 'doc-pay', documentName: '软件项目付款管理办法', quote: '付款节点应与验收结果挂钩' },
      ],
      source: 'deterministic',
    },
    {
      reviewPointId: 'rule:pay-02#cp1',
      ruleId: 'pay-02',
      category: 'payment',
      severity: 'medium',
      negotiationTier: 'priority',
      anchor: anchor('第4条 4.2', quoteB),
      quote: quoteB,
      rationale: '逾期付款责任不对等：未约定逾期超过 30 日的暂停权。',
      legalBasisStatus: 'not_found',
      legalBasisRefs: [],
      proposedText: '甲方逾期付款超过 30 日的，乙方有权暂停履行并要求支付违约金。',
      fallbackTexts: [{ tier: 'concede', text: '甲方逾期付款超过 30 日的，乙方可书面催告。' }],
      confidence: 0.8,
      needsConfirm: false,
      legalConfirmDefault: false,
      escalation: { required: false },
      evidence: [
        { kind: 'rule', ruleId: 'pay-02', title: '逾期付款责任不对等' },
        { kind: 'contract', quote: quoteB, anchor: anchor('第4条 4.2', quoteB) },
      ],
      source: 'deterministic',
    },
    {
      reviewPointId: 'rule:breach-01#cp1',
      ruleId: 'breach-01',
      category: 'breach',
      severity: 'low',
      negotiationTier: 'priority',
      anchor: anchor('第8条 8.1', quoteC),
      quote: quoteC,
      rationale: '违约金无上限，需人工确认损失范围（low 不等于需法务）。',
      legalBasisStatus: 'not_found',
      legalBasisRefs: [],
      proposedText: '乙方赔偿总额以合同总价为上限，且不超过直接损失。',
      fallbackTexts: [],
      confidence: 0.7,
      needsConfirm: true,
      legalConfirmDefault: false,
      escalation: { required: true },
      evidence: [
        { kind: 'rule', ruleId: 'breach-01', title: '违约金无上限' },
        { kind: 'contract', quote: quoteC, anchor: anchor('第8条 8.1', quoteC) },
      ],
      source: 'deterministic',
    },
    {
      reviewPointId: 'rule:ip-01#cp1',
      ruleId: 'ip-01',
      category: 'ip_confidentiality',
      severity: 'high',
      negotiationTier: 'legal_confirm',
      anchor: anchor('第7条 7.1', quoteD),
      quote: quoteD,
      rationale: '源代码范围与通用组件、开源许可政策冲突，需法务确认。',
      legalBasisStatus: 'found',
      legalBasisRefs: [{
        entryId: 'copyright-19',
        checksum: 'd'.repeat(64),
        lawName: '中华人民共和国著作权法',
        articleNo: '第十九条',
        version: '2026.12',
        quote: '受委托创作的作品，著作权的归属由委托人和受托人通过合同约定。',
      }],
      proposedText: '乙方交付定制开发部分的源代码；通用组件、工具库及第三方组件仍归乙方或原权利人所有，并授予甲方永久使用许可。',
      fallbackTexts: [{ tier: 'concede', text: '定制部分源代码 + 部署文档；通用组件保留权利，提供 2 年维护。' }],
      confidence: 0.85,
      needsConfirm: false,
      legalConfirmDefault: true,
      escalation: { required: false, targets: [{ department: '法务', name: '李静' }] },
      evidence: [
        { kind: 'rule', ruleId: 'ip-01', title: '源代码交付范围未限定' },
        { kind: 'contract', quote: quoteD, anchor: anchor('第7条 7.1', quoteD) },
        { kind: 'knowledge', datasetId: 'kb-software', documentId: 'doc-ip', documentName: '软件交付知识产权指引', quote: '通用组件权利应保留' },
      ],
      source: 'deterministic',
    },
    {
      reviewPointId: 'rule:delivery-01#cp1',
      ruleId: 'delivery-01',
      category: 'delivery',
      severity: 'low',
      negotiationTier: 'must_hold',
      anchor: anchor('第9条 9.1', quoteE),
      quote: quoteE,
      rationale: '验收标准与启动条件不明确，需人工确认（low 不等于需法务）。',
      legalBasisStatus: 'not_found',
      legalBasisRefs: [],
      proposedText: '甲方应在收到完整交付物后 15 个工作日内完成验收，逾期未提出书面异议视为验收通过。',
      fallbackTexts: [{ tier: 'concede', text: '验收期为 20 个工作日。' }],
      confidence: 0.72,
      needsConfirm: true,
      legalConfirmDefault: false,
      escalation: { required: true },
      evidence: [
        { kind: 'rule', ruleId: 'delivery-01', title: '验收标准不明确' },
        { kind: 'contract', quote: quoteE, anchor: anchor('第9条 9.1', quoteE) },
      ],
      source: 'deterministic',
    },
  ];
}

export function makeElements(): ContractElements {
  return {
    parties: [
      { roleLabel: '甲方', name: '上海锐思网络科技有限公司' },
      { roleLabel: '乙方', name: '辰普森（上海）数字科技有限公司' },
    ],
    contractNo: 'CPS-2026-0312',
    signDate: '2026-03-12',
    amount: { numeric: 860000, currency: '¥', upperCase: '捌拾陆万元整' },
    taxRate: { value: '6%' },
    paymentNodes: [
      { index: 1, percent: 40, condition: '签约后 5 个工作日' },
      { index: 2, percent: 60, condition: '项目上线后' },
    ],
    delivery: { period: '120 个自然日' },
    acceptance: { period: '上线后 15 日', standard: '最终验收' },
    breach: { rate: '日万分之五', cap: '无上限' },
    jurisdiction: { text: '上海仲裁委员会' },
    ip: { ownership: '定制成果归甲方' },
    confidentiality: { term: '3 年' },
    attachments: [{ name: '附件一 需求说明书' }],
    signature: { anchor: { charStart: 0, charEnd: 10 } },
  };
}

export function makeResult(over: Partial<ReviewResultPackage> = {}): ReviewResultPackage {
  const items = over.items ?? makeItems();
  const base: ReviewResultPackage = {
    schemaVersion: 2,
    reviewId: REVIEW_ID,
    sessionId: 's-review',
    seedVersion: 'seed-2026.12',
    configVersion: 3,
    configSource: 'enterprise',
    configPublishedAt: '2026-12-22T08:40:00Z',
    configPublishedBy: { id: 'u-legal', displayName: '李静（法务管理员）' },
    lawLibraryVersion: '2026.12',
    generatedAt: '2026-12-23T02:28:00Z',
    status: 'completed',
    input: {
      contractType: 'software',
      contractTypeSource: 'detected',
      contractTypeConfidence: 0.88,
      myRole: 'party_b',
      myRoleLabel: '乙方（受托方）',
      businessLines: ['software'],
      template: {
        templateId: 'tpl-2026',
        version: '2026',
        documentName: '2026 版模板',
        templateAccess: 'ok',
      },
      checklistLabel: '辰普森标准清单 v3',
    },
    document: {
      fileName: DOCUMENT_NAME,
      kind: 'docx',
      pageCount: 24,
      sha256: 'e'.repeat(64),
      parserVersion: 'doc-struct-v1',
    },
    summary: {
      total: items.length,
      mustFix: items.filter((i) => i.severity === 'high').length,
      negotiate: items.filter((i) => i.severity === 'medium').length,
      lowConfirm: items.filter((i) => i.severity === 'low').length,
      needsLegal: items.filter((i) => i.legalConfirmDefault).length,
      byCategory: { payment: 2, breach: 1, ip_confidentiality: 1, delivery: 1 },
    },
    elements: makeElements(),
    templateCheck: {
      template: { templateId: 'tpl-2026', documentName: '2026 版模板', version: '2026' },
      templateAccess: 'ok',
      comparisonEnabled: true,
      status: 'evaluated',
      lockedClauseCount: 12,
      fillableFieldCount: 18,
      usesCurrentTemplate: { verdict: 'yes', reason: 'declared_match', coverage: 0.92, threshold: 0.6 },
      locked: { total: 12, passed: 10, changed: 1, missing: 1 },
      fillable: { total: 18, filled: 15, missing: 2, optionalMissing: 1, unresolved: 1 },
    },
    items,
    knowledgeStatus: {
      configured: true,
      available: true,
      datasetIds: ['kb-contract', 'kb-software', 'kb-policy'],
      datasets: [
        { id: 'kb-contract', name: '合同商务', docCount: 608 },
        { id: 'kb-software', name: '软研', docCount: 103 },
        { id: 'kb-policy', name: '制度', docCount: 3 },
      ],
      missingDatasetCount: 1,
      datasetIdsEmptySemantics: 'none',
      topK: 5,
      similarityThreshold: 0.7,
      retrievedChunks: 4,
    },
    lawLibraryStatus: {
      versionAligned: true,
      snapshotValid: true,
      configVersion: '2026.12',
      configChecksum: 'a'.repeat(64),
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
  return {
    ...base,
    ...over,
    summary: over.summary ?? { ...base.summary, total: items.length },
    input: { ...base.input, ...(over.input ?? {}) },
    document: { ...base.document, ...(over.document ?? {}) },
  };
}

export function makeReviewRecord(over: Partial<{
  meta: Record<string, unknown>;
  result: ReviewResultPackage;
  progress: ContractProgress;
  decisions: Record<string, ReviewDecision>;
}> = {}) {
  const result = over.result ?? makeResult();
  const decisionMap = over.decisions ?? {};
  return {
    reviewId: result.reviewId,
    meta: {
      reviewId: result.reviewId,
      sessionId: 's-review',
      userKey: 'user-a',
      status: result.status,
      updatedAt: result.generatedAt,
      configSource: result.configSource,
      configVersion: result.configVersion,
      checklistLabel: result.input.checklistLabel,
      document: {
        fileName: result.document.fileName,
        path: DOCUMENT_PATH,
        kind: 'docx',
      },
      ...(over.meta ?? {}),
    },
    result,
    decisions: {
      schemaVersion: 1,
      reviewId: result.reviewId,
      decisions: decisionMap,
      updatedAt: result.generatedAt,
      digest: 'f'.repeat(64),
    },
    progress: over.progress ?? {
      reviewId: result.reviewId,
      sessionId: 's-review',
      runId: 'run-1',
      status: 'completed',
      phase: 'finalize',
      stages: [
        { id: 'parse', label: '解析合同', state: 'done' },
        { id: 'checklist', label: '对照清单', state: 'done' },
        { id: 'verify', label: '核对原文', state: 'done' },
        { id: 'suggest', label: '生成建议', state: 'done' },
      ],
      groups: [],
      startedAt: '2026-12-23T02:24:00Z',
      updatedAt: '2026-12-23T02:28:00Z',
    },
  };
}

export function makeRunningProgress(over: Partial<ContractProgress> = {}): ContractProgress {
  return {
    reviewId: REVIEW_ID,
    sessionId: 's-review',
    runId: 'run-1',
    status: 'running',
    phase: 'review',
    stages: [
      { id: 'parse', label: '解析合同', state: 'done' },
      { id: 'checklist', label: '对照清单', state: 'done' },
      { id: 'verify', label: '核对原文', state: 'active' },
      { id: 'suggest', label: '生成建议', state: 'pending' },
    ],
    groups: [{ id: 'payment', title: '金额、税费与付款', state: 'running', attempts: 1 }],
    startedAt: '2026-12-23T02:24:00Z',
    updatedAt: '2026-12-23T02:26:00Z',
    ...over,
  };
}

export function makePreflight(over: Partial<ContractPreflightResult> & Record<string, unknown> = {}) {
  return {
    contractType: 'software',
    contractTypeSource: 'detected',
    contractTypeConfidence: 0.88,
    myRole: 'party_b',
    myRoleLabel: '乙方（受托方）',
    businessLines: ['software', 'bim'],
    checklistPreview: {
      checklistLabel: '辰普森标准清单 v3',
      effectiveRuleIds: ['pay-01', 'pay-02'],
      enabledCount: 38,
      byCategory: { payment: 6, delivery: 5 },
    },
    templateSummary: {
      templateId: 'tpl-2026',
      templateAccess: 'ok',
      version: '2026',
      documentName: '2026 版模板',
      lockedCount: 12,
      fillableCount: 18,
    },
    ...over,
  } as any;
}

export function installSparkii(over: Record<string, unknown> = {}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (event: string, payload: unknown) => {
    for (const cb of [...(listeners.get(event) ?? [])]) cb(payload);
  };
  const api: Record<string, any> = {
    on: vi.fn((event: string, cb: (payload: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(cb);
      listeners.set(event, set);
      return () => { set.delete(cb); };
    }),
    contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig()),
    contractConfigRefresh: vi.fn().mockResolvedValue(enterpriseConfig()),
    contractConfigUpdateNow: vi.fn().mockResolvedValue(enterpriseConfig({ newVersion: undefined })),
    openPlatformContractSettings: vi.fn().mockResolvedValue({ ok: true }),
    contractPreflight: vi.fn().mockImplementation(async (req: any) => {
      const base = makePreflight();
      const input = req?.draftInput;
      if (!input) return base;
      const lines = Array.isArray(input.businessLines) ? input.businessLines : base.businessLines;
      const extra = lines.includes('bim') ? 4 : 0;
      return {
        ...base,
        contractType: input.contractType ?? base.contractType,
        myRole: input.myRole ?? base.myRole,
        businessLines: lines,
        checklistPreview: {
          ...base.checklistPreview,
          enabledCount: 34 + extra + (input.contractType === 'software' ? 4 : 0),
          checklistLabel: input.contractType === 'bim' ? '辰普森标准清单 v3' : base.checklistPreview.checklistLabel,
        },
      };
    }),
    contractStartReview: vi.fn().mockResolvedValue({ ok: true, reviewId: REVIEW_ID, sessionId: 's-1', resumed: false }),
    contractCancelReview: vi.fn().mockResolvedValue({ ok: true }),
    contractGetReview: vi.fn().mockResolvedValue(makeReviewRecord()),
    contractListReviews: vi.fn().mockResolvedValue({ reviews: [] }),
    contractSaveDecision: vi.fn().mockResolvedValue({ ok: true }),
    contractExport: vi.fn().mockResolvedValue({ ok: true, kind: 'opinion', fileName: '软件委托开发合同（2026-03）_审查意见书.docx', targetPath: 'C:/ws/output/contract-review/软件委托开发合同（2026-03）_审查意见书.docx' }),
    getLocalSubject: vi.fn().mockResolvedValue({ userId: 'user-a', roles: ['sales'] }),
    platformStatus: vi.fn().mockResolvedValue({
      state: 'live',
      baseUrl: 'https://rag.example.com',
      source: 'platform',
      features: { tenderRadar: false },
      datasets: [],
      firstRun: false,
      remembered: false,
      managed: true,
      roles: ['sales'],
    }),
    listChatSessions: vi.fn().mockResolvedValue([]),
    createSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's-created', workspacePath: 'C:/ws/created' }),
    workspaceMkdir: vi.fn().mockResolvedValue({ ok: true, op: 'mkdir', path: 'output/contract-review' }),
    openWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    grantDroppedDocument: vi.fn(async (file: any) => ({
      ok: true,
      path: typeof file?.path === 'string' && file.path ? file.path : 'C:/tmp/dropped.pdf',
    })),
    parseDocumentPreview: vi.fn().mockResolvedValue({
      ok: true,
      text: DOCUMENT_TEXT,
      engine: 'txt',
      structure: { parserVersion: 'doc-struct-v1', text: DOCUMENT_TEXT, blocks: [], pages: [] },
    }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    ...over,
  };
  (window as any).sparkii = api;
  return { api, emit, listeners };
}

export function clearSparkii() {
  delete (window as any).sparkii;
}

export function makeActions(over: Partial<AgentSurfaceActions> & { text?: string; path?: string; fileName?: string } = {}) {
  const text = over.text ?? DOCUMENT_TEXT;
  const path = over.path ?? DOCUMENT_PATH;
  const fileName = over.fileName ?? DOCUMENT_NAME;
  const encoded = new TextEncoder().encode(text);
  const actions: AgentSurfaceActions & Record<string, any> = {
    newSession: vi.fn(),
    openSession: vi.fn(),
    focusSession: vi.fn(),
    startWorkflow: vi.fn(),
    review: vi.fn(),
    requestExport: vi.fn(),
    chooseDocument: vi.fn().mockResolvedValue({ path }),
    readDocumentBytes: vi.fn().mockResolvedValue({
      kind: 'txt',
      fileName,
      fileSize: encoded.byteLength,
      bytes: encoded.buffer as ArrayBuffer,
    }),
    openPlatformLogin: vi.fn(),
    ...over,
  };
  return actions;
}

export function makeSession(over: Partial<AgentSession> = {}): AgentSession {
  return {
    entries: [],
    streaming: false,
    status: 'idle',
    ...over,
    meta: { currentStep: null, ...(over.meta ?? {}) },
  } as AgentSession;
}
