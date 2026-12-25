import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashPayload } from '@sparkii/approval';
import { executeDocumentRead } from '../electron/main/document-read.js';
import {
  ContractExportService,
  type ContractExportSessionLike,
  type ExportProposeInput,
} from '../electron/main/contract-review/export-service.js';
import { runContractOrchestrator } from '../electron/main/contract-review/orchestrator.js';
import { readReviewMeta, reviewDirPath } from '../electron/main/contract-review/review-store.js';
import { buildBusinessAction, toMainAdmissionToken } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import { adaptContractConfig } from '../shared/contract-review/config/platform-adapter.js';
import { getSeedVersion } from '../shared/contract-review/seed/load.js';
import { loadBundledLawSnapshot } from '../shared/contract-review/law/snapshot.js';
import type { PinnedConfigSnapshot } from '../shared/contract-review/types-config.js';
import type { DocumentStructure } from '@sparkii/connectors';
import { sha256Hex } from '../shared/manuscript/hash.js';
import {
  TEST_REVIEW_ID,
  TEST_SESSION_ID,
  TEST_USER_KEY,
  findQuoteAnchor,
  makeDecisionsFile,
  makeDecision,
  makeFence,
  makePlainStructure,
  makeResult,
  makeReviewItem,
  readJson,
  reviewDirOf,
  writeReviewFiles,
} from './contract-export-helpers.js';
import { zipNames, zipText } from './zip-entry.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const BODY_TEXT = '第一条 付款\n甲方应于验收后 60 日内付款。\n第二条 赔偿\n乙方承担全部赔偿责任。';

function bodyStructure(): DocumentStructure {
  return makePlainStructure(BODY_TEXT);
}

function makeItems(structure: DocumentStructure) {
  const quotePay = '验收后 60 日内付款';
  const quoteLegal = '乙方承担全部赔偿责任';
  const pay = makeReviewItem({
    reviewPointId: 'rule:pay-term#cp1',
    ruleId: 'pay-term',
    quote: quotePay,
    anchor: findQuoteAnchor(structure, quotePay),
    rationale: '账期过长，超过公司 30 日上限',
    proposedText: '验收后 30 日内付款',
    evidence: [{ kind: 'rule', ruleId: 'pay-term', title: '付款账期上限' }],
  });
  const legal = makeReviewItem({
    reviewPointId: 'rule:legal-cap#cp1',
    ruleId: 'legal-cap',
    category: 'breach',
    severity: 'medium',
    negotiationTier: 'legal_confirm',
    quote: quoteLegal,
    anchor: findQuoteAnchor(structure, quoteLegal),
    rationale: '赔偿责任无上限，需法务确认',
    proposedText: '乙方赔偿以合同总价为上限',
    legalBasisStatus: 'found',
    legalBasisRefs: [{
      entryId: 'civil-584',
      checksum: 'e'.repeat(64),
      lawName: '中华人民共和国民法典',
      articleNo: '第五百八十四条',
      version: '2026.12',
      quote: '损失赔偿额应当相当于因违约所造成的损失。',
    }],
    legalConfirmDefault: true,
    needsConfirm: false,
    evidence: [{ kind: 'rule', ruleId: 'legal-cap', title: '赔偿责任上限' }],
  });
  return { pay, legal };
}

function builtinSnapshot(reviewId: string, userKey: string): PinnedConfigSnapshot {
  const fixture = readFixtureConfig();
  const base = adaptContractConfig(fixture.response.body.data);
  const pointer = loadBundledLawSnapshot();
  const config = {
    ...base,
    reviewRules: [],
    templates: [],
    lawLibrary: pointer,
  };
  return {
    schemaVersion: 1,
    reviewId,
    userKey,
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

function readFixtureConfig(): any {
  // 读取与其它合同测试相同的已发布企业配置夹具，避免依赖实时平台。
  const file = join(__dirname, 'fixtures', 'contract-review', 'config', 'config-published-v3-ok.json');
  return JSON.parse(readFileSync(file, 'utf8'));
}

interface HarnessOptions {
  dataDir: string;
  workspace: string;
  reviewId?: string;
  sessionId?: string;
  userKey?: string;
  loadStructure?: (meta: any) => Promise<DocumentStructure | null>;
}

async function makeService(opts: HarnessOptions) {
  const reviewId = opts.reviewId ?? TEST_REVIEW_ID;
  const sessionId = opts.sessionId ?? TEST_SESSION_ID;
  const userKey = opts.userKey ?? TEST_USER_KEY;
  const sessionRef: ContractExportSessionLike = { id: sessionId, profileId: 'contract-review', workspacePath: opts.workspace };
  const events: string[] = [];
  const loadStructure = vi.fn(opts.loadStructure ?? (async () => null));
  const service = new ContractExportService({
    dataDir: opts.dataDir,
    resolveUserKey: () => userKey,
    readSession: (id) => (id === sessionId ? sessionRef : undefined),
    fence: makeFence(),
    propose: async (input: ExportProposeInput) => {
      events.push('propose');
      const payload = input.request.payload as Record<string, unknown>;
      const proposal = {
        id: 'proposal-1',
        requestId: input.request.requestId,
        profileId: input.profileId,
        sessionId: input.sessionId,
        taskId: 'task-1',
        toolName: 'report.export',
        targetSystem: 'report',
        summary: '导出',
        payload,
        payloadHash: hashPayload(payload),
        risk: 'write',
        executionMode: 'proposal',
        auditMode: 'business-proposal',
        status: 'approved',
        createdAt: Date.now(),
      } as any;
      const grant = {
        taskId: 'task-1',
        sessionId: input.sessionId,
        agentId: 'contract-review',
        profileId: input.profileId,
        actorId: 'admin',
        workspaceRoot: input.workspaceRoot,
        scratchRoot: '/tmp',
        inputRoots: [],
        networkDomains: [],
        externalCapabilities: [],
        planMode: 'execute',
        permissionMode: 'ask',
        unattended: false,
        createdAt: 1,
        expiresAt: 9_999_999_999_999,
        workspaceIdentity: 'ws',
      } as any;
      return {
        decision: { approved: true, status: 'approved', proposalId: proposal.id },
        proposal,
        action: buildBusinessAction(proposal, grant),
        grant,
        state: { assertExecutable: () => true, completeExecution: async () => proposal, failExecution: async () => proposal },
        assertOwner: () => {},
        admission: toMainAdmissionToken({ sessionId: input.sessionId, generation: 1 }),
        release: vi.fn(async () => {}),
      };
    },
    connectorExecutor: {
      executeApprovedExport: async (req) => {
        const payload = req.proposal.payload as Record<string, unknown>;
        const target = String(payload.path ?? '');
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(String(payload.content ?? ''), 'base64'));
        events.push('write');
        return { ok: true, path: target, canonicalProposalId: req.proposal.id };
      },
    },
    audit: createConnectorExportAudit({ audit: { append: async () => ({}) }, actor: () => 'admin', containsValue: () => false }),
    bindSavePath: vi.fn(async () => ({ ok: false as const, error: { code: 'EXPORT_PATH_CANCELED' as const, message: 'unused', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel' as const, audited: false })),
    loadStructure,
  });
  return { service, loadStructure, events, reviewId, sessionId, userKey };
}

async function baseDirs() {
  const base = await mkdtemp(join(tmpdir(), 'contract-export-integrity-'));
  dirs.push(base);
  const dataDir = join(base, 'data');
  const workspace = join(base, 'workspace');
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  return { base, dataDir, workspace };
}

async function docText(buffer: Buffer): Promise<string> {
  const xml = zipText(buffer, 'word/document.xml');
  const out: string[] = [];
  for (const match of xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
    out.push((match[1] ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
  }
  return out.join('');
}

describe('contract export — structure single source of truth', () => {
  it('scanned PDF OCR structure is persisted atomically at review time and export loads it without native parse/rebuild', async () => {
    const { dataDir, workspace } = await baseDirs();
    const pdfPath = join(workspace, 'input', 'scan.pdf');
    await mkdir(join(workspace, 'input'), { recursive: true });
    await writeFile(pdfPath, Buffer.from('%PDF-1.4 fake scan'));
    const markdown = '# 第 1 页\n第一条 付款\n甲方应于验收后 60 日内付款。\n# 第 2 页\n第二条 赔偿\n乙方承担全部赔偿责任。';
    const docRead = await executeDocumentRead(
      { documents: [pdfPath], includeStructure: true },
      { profileId: 'contract-review', sessionId: TEST_SESSION_ID, actor: 'tester', agentDisplayName: '合同审核', supportsVision: false },
      {
        probePdf: async () => ({ textLayer: '', pageCount: 2, pages: ['', ''] }),
        enqueueParse: vi.fn(async () => ({ markdown, pages: [{ page: 1, score: 0.95 }, { page: 2, score: 0.95 }] })),
        needsDocumentParse: () => false,
        ensureDocumentParse: async () => {},
        diskFreeBytes: async () => 10 * 1024 ** 3,
      },
    );
    expect(docRead.ok).toBe(true);
    const structure = (docRead.data as { structure?: DocumentStructure }).structure!;
    expect(structure.blocks.length).toBeGreaterThan(0);
    expect(structure.text).toBe(markdown);

    const reviewId = TEST_REVIEW_ID;
    const userKey = TEST_USER_KEY;
    const snapshot = builtinSnapshot(reviewId, userKey);
    const result = await runContractOrchestrator({
      reviewId,
      sessionId: TEST_SESSION_ID,
      userKey,
      documentPath: pdfPath,
      input: { contractType: 'procurement', myRole: 'party_a' },
      snapshot,
      document: {
        structure,
        fileName: 'scan.pdf',
        kind: 'pdf',
        pageCount: 2,
        parserVersion: structure.parserVersion,
      },
    }, {
      dataDir,
      sendPrompt: async () => '{"items":[]}',
      sleep: async () => undefined,
      retryDelayMs: 0,
    });
    expect(result?.document.sha256).toBe(sha256Hex(structure.text));

    const dir = reviewDirPath(dataDir, userKey, reviewId);
    const stored = await readJson<any>(join(dir, 'structure.json'));
    expect(stored.parserVersion).toBe(structure.parserVersion);
    expect(stored.textSha256).toBe(sha256Hex(structure.text));
    expect(stored.blocks.length).toBeGreaterThan(0);
    expect(stored.text).toBe(markdown);
    const metaRead = await readReviewMeta(dataDir, userKey, reviewId);
    expect(metaRead.ok).toBe(true);
    if (metaRead.ok) expect(metaRead.meta.document.sha256).toBe(stored.textSha256);

    const h = await makeService({
      dataDir,
      workspace,
      reviewId,
      userKey,
      loadStructure: async () => { throw new Error('native parse / rebuild must not be called'); },
    });
    for (const kind of ['opinion', 'revised', 'clean'] as const) {
      const res = await h.service.export({
        sessionId: TEST_SESSION_ID,
        reviewId,
        kind,
        fileName: `scan_${kind}.docx`,
      });
      expect(res.ok).toBe(true);
      const bytes = await readFile(res.targetPath!);
      const text = await docText(bytes);
      if (kind === 'opinion') {
        expect(text).toContain('合同审查意见书');
      } else {
        expect(text).toContain('甲方应于验收后 60 日内付款。');
        expect(text).toContain('乙方承担全部赔偿责任。');
      }
    }
    expect(h.loadStructure).not.toHaveBeenCalled();
    expect(h.events.filter((e) => e === 'propose')).toHaveLength(3);
  });

  it('historical review without structure.json rebuilds via injected executeDocumentRead chain, persists it and records source', async () => {
    const { dataDir, workspace } = await baseDirs();
    const structure = bodyStructure();
    const { pay, legal } = makeItems(structure);
    const result = makeResult({ items: [pay, legal] });
    await writeReviewFiles({
      dataDir,
      result,
      decisions: makeDecisionsFile({}),
      meta: {
        document: {
          fileName: 'old.pdf',
          path: join(workspace, 'input', 'old.pdf'),
          kind: 'pdf',
          parserVersion: structure.parserVersion,
          sha256: sha256Hex(structure.text),
        },
      },
    });
    const reviewDir = reviewDirOf(dataDir);
    expect(existsSync(join(reviewDir, 'structure.json'))).toBe(false);

    const rebuild = vi.fn(async () => structure);
    const h = await makeService({ dataDir, workspace, loadStructure: rebuild });
    const first = await h.service.export({
      sessionId: TEST_SESSION_ID,
      reviewId: TEST_REVIEW_ID,
      kind: 'revised',
      fileName: 'old_revised.docx',
    });
    expect(first.ok).toBe(true);
    expect(rebuild).toHaveBeenCalledTimes(1);
    const stored = await readJson<any>(join(reviewDir, 'structure.json'));
    expect(stored.textSha256).toBe(sha256Hex(structure.text));
    expect(stored.source).toBe('rebuilt');
    const log = await readJson<{ entries: Array<Record<string, unknown>> }>(join(reviewDir, 'export-log.json'));
    expect(log.entries.at(-1)).toMatchObject({ status: 'succeeded', structureSource: 'rebuilt', structureRebuilt: true, structureParserVersion: structure.parserVersion });

    const second = await h.service.export({
      sessionId: TEST_SESSION_ID,
      reviewId: TEST_REVIEW_ID,
      kind: 'clean',
      fileName: 'old_clean.docx',
    });
    expect(second.ok).toBe(true);
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it('rejects structure/meta sha mismatch and empty structure with readable errors (no proposal/no file)', async () => {
    const { dataDir, workspace } = await baseDirs();
    const structure = bodyStructure();
    const { pay, legal } = makeItems(structure);
    const result = makeResult({ items: [pay, legal] });
    await writeReviewFiles({
      dataDir,
      result,
      decisions: makeDecisionsFile({}),
      structure,
      meta: {
        document: {
          fileName: '合同.docx',
          path: join(workspace, 'input', '合同.docx'),
          kind: 'docx',
          parserVersion: structure.parserVersion,
          sha256: 'f'.repeat(64),
        },
      },
    });
    const mismatchService = await makeService({ dataDir, workspace });
    const mismatch = await mismatchService.service.export({
      sessionId: TEST_SESSION_ID,
      reviewId: TEST_REVIEW_ID,
      kind: 'clean',
      fileName: 'mismatch.docx',
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error?.code).toBe('STRUCTURE_MISMATCH');
    expect(mismatch.error?.message).toContain('不一致');
    expect(mismatchService.events).toEqual([]);
    expect(existsSync(join(workspace, 'output'))).toBe(false);

    const empty = makePlainStructure('');
    empty.blocks = [];
    await writeReviewFiles({
      dataDir,
      result,
      decisions: makeDecisionsFile({}),
      structure: empty,
      meta: {
        document: {
          fileName: 'empty.docx',
          path: join(workspace, 'input', 'empty.docx'),
          kind: 'docx',
          parserVersion: empty.parserVersion,
          sha256: sha256Hex(empty.text),
        },
      },
    });
    const emptyService = await makeService({ dataDir, workspace });
    const emptyRes = await emptyService.service.export({
      sessionId: TEST_SESSION_ID,
      reviewId: TEST_REVIEW_ID,
      kind: 'revised',
      fileName: 'empty.docx',
    });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error?.code).toBe('STRUCTURE_EMPTY');
    expect(emptyRes.error?.message).toContain('合同正文结构为空');
    expect(emptyService.events).toEqual([]);
  });
});

describe('contract export — three kinds semantics, de-internalization and DOCX styles', () => {
  it('zero accepted / all accepted / needsLegal-only all render full original body with distinguishable content', async () => {
    const scenarios = [
      {
        name: 'zero-accepted',
        decisions: makeDecisionsFile({
          'rule:pay-term#cp1': makeDecision({ reviewPointId: 'rule:pay-term#cp1', status: 'pending', chosenTier: 'must_hold', finalText: '验收后 30 日内付款', needsLegal: false }),
          'rule:legal-cap#cp1': makeDecision({ reviewPointId: 'rule:legal-cap#cp1', status: 'pending', chosenTier: 'legal_confirm', finalText: '乙方赔偿以合同总价为上限', needsLegal: true }),
        }),
        expectAccepted: false,
      },
      {
        name: 'all-accepted',
        decisions: makeDecisionsFile({
          'rule:pay-term#cp1': makeDecision({ reviewPointId: 'rule:pay-term#cp1', status: 'accepted', chosenTier: 'must_hold', finalText: '验收合格后 20 日内付款', needsLegal: false }),
          'rule:legal-cap#cp1': makeDecision({ reviewPointId: 'rule:legal-cap#cp1', status: 'accepted', chosenTier: 'legal_confirm', finalText: '乙方赔偿以合同总价为上限', needsLegal: false }),
        }),
        expectAccepted: true,
      },
      {
        name: 'needs-legal-only',
        decisions: makeDecisionsFile({
          'rule:pay-term#cp1': makeDecision({ reviewPointId: 'rule:pay-term#cp1', status: 'pending', chosenTier: 'must_hold', finalText: '验收后 30 日内付款', needsLegal: false }),
          'rule:legal-cap#cp1': makeDecision({ reviewPointId: 'rule:legal-cap#cp1', status: 'pending', chosenTier: 'legal_confirm', finalText: '乙方赔偿以合同总价为上限', needsLegal: true }),
        }),
        expectAccepted: false,
      },
    ];

    for (const scenario of scenarios) {
      const { dataDir, workspace } = await baseDirs();
      const structure = bodyStructure();
      const { pay, legal } = makeItems(structure);
      const result = makeResult({ items: [pay, legal] });
      await writeReviewFiles({
        dataDir,
        result,
        decisions: scenario.decisions,
        structure,
        meta: {
          document: {
            fileName: '合同.docx',
            path: join(workspace, 'input', '合同.docx'),
            kind: 'docx',
            parserVersion: structure.parserVersion,
            sha256: sha256Hex(structure.text),
          },
        },
      });
      const h = await makeService({ dataDir, workspace });
      const docs: Record<string, { bytes: Buffer; xml: string; text: string; warnings: string[] }> = {};
      for (const kind of ['opinion', 'revised', 'clean'] as const) {
        const res = await h.service.export({
          sessionId: TEST_SESSION_ID,
          reviewId: TEST_REVIEW_ID,
          kind,
          fileName: `${scenario.name}_${kind}.docx`,
        });
        expect(res.ok).toBe(true);
        const bytes = await readFile(res.targetPath!);
        const xml = zipText(bytes, 'word/document.xml');
        const text = await docText(bytes);
        docs[kind] = { bytes, xml, text, warnings: res.warnings ?? [] };
        expect(text).not.toMatch(/[0-9a-f]{64}/);
        expect(text).not.toContain('checksum');
        expect(text).not.toContain('entryId');
        expect(text).not.toContain('rule:');
        expect(text).not.toContain('seed-2026');
        // all three kinds have real, content-distinct bodies; revised/clean always include original contract body
        if (kind === 'opinion') {
          expect(text).toContain('合同审查意见书');
          expect(text).toContain('《中华人民共和国民法典》第五百八十四条');
        } else {
          expect(text).toContain('第一条 付款');
          expect(text).toContain('第二条 赔偿');
          if (scenario.expectAccepted) {
            expect(text).toContain('验收合格后 20 日内付款');
            expect(text).toContain('乙方赔偿以合同总价为上限');
          } else {
            expect(text).toContain('甲方应于验收后 60 日内付款。');
            expect(text).toContain('乙方承担全部赔偿责任。');
          }
        }
      }
      // 三版内容真实可区分
      expect(docs.opinion.text).not.toBe(docs.revised.text);
      expect(docs.opinion.text).not.toBe(docs.clean.text);
      expect(docs.revised.xml).toMatch(/<w:(?:ins|del|commentRangeStart)\b/);
      expect(docs.clean.xml).not.toMatch(/<w:(?:ins|del|commentRangeStart)\b/);
      if (scenario.expectAccepted) {
        expect(docs.revised.xml).toContain('<w:ins');
        expect(docs.revised.xml).toContain('<w:del');
        expect(docs.clean.text).toContain('验收合格后 20 日内付款');
        expect(docs.clean.text).not.toContain('验收后 60 日内付款');
      } else {
        expect(docs.revised.xml).not.toContain('<w:ins');
        expect(docs.revised.xml).not.toContain('<w:del');
        expect(docs.clean.text).toContain('验收后 60 日内付款');
      }
      // 零 accepted / needsLegal-only 时修订版通过批注与清洁版区分（正文都必须是完整原合同）
      expect(docs.revised.xml).not.toBe(docs.clean.xml);
      if (!scenario.expectAccepted) {
        expect(zipNames(docs.revised.bytes)).toContain('word/comments.xml');
        expect(zipNames(docs.clean.bytes)).not.toContain('word/comments.xml');
        expect(zipText(docs.revised.bytes, 'word/comments.xml')).toContain('需法务确认');
        expect(docs.revised.warnings.some((w) => w.includes('没有已采纳'))).toBe(true);
        expect(docs.clean.warnings.some((w) => w.includes('没有已采纳'))).toBe(true);
      }
    }
  });

  it('DOCX style system: eastAsia font, 1.5 line spacing, paragraph spacing, explicit table column widths and readable layout', async () => {
    const { dataDir, workspace } = await baseDirs();
    const structure = bodyStructure();
    const { pay, legal } = makeItems(structure);
    const result = makeResult({ items: [pay, legal] });
    await writeReviewFiles({
      dataDir,
      result,
      decisions: makeDecisionsFile({}),
      structure,
      meta: {
        document: {
          fileName: '合同.docx',
          path: join(workspace, 'input', '合同.docx'),
          kind: 'docx',
          parserVersion: structure.parserVersion,
          sha256: sha256Hex(structure.text),
        },
      },
    });
    const h = await makeService({ dataDir, workspace });
    for (const kind of ['opinion', 'revised', 'clean'] as const) {
      const res = await h.service.export({
        sessionId: TEST_SESSION_ID,
        reviewId: TEST_REVIEW_ID,
        kind,
        fileName: `style_${kind}.docx`,
      });
      expect(res.ok).toBe(true);
      const bytes = await readFile(res.targetPath!);
      const xml = zipText(bytes, 'word/document.xml');
      const styles = zipText(bytes, 'word/styles.xml');
      expect(xml).toContain('w:eastAsia="微软雅黑"');
      expect(styles).toContain('w:eastAsia="微软雅黑"');
      // 1.5 倍行距（line>240）与段后间距（after>0）
      const lines = [...xml.matchAll(/w:line="(\d+)"/g)].map((m) => Number(m[1]));
      expect(lines.length).toBeGreaterThan(0);
      expect(Math.max(...lines)).toBeGreaterThan(240);
      expect(lines.some((line) => line >= 300)).toBe(true);
      const afters = [...xml.matchAll(/w:after="(\d+)"/g)].map((m) => Number(m[1]));
      expect(afters.length).toBeGreaterThan(0);
      expect(Math.min(...afters)).toBeGreaterThan(0);
      // 页边距
      expect(xml).toMatch(/<w:pgMar\b[^>]*w:left="1134"/);
      // 表格显式列宽（不能是默认 100 twips）
      const gridCols = [...xml.matchAll(/<w:gridCol\b[^>]*w:w="(\d+)"/g)].map((m) => Number(m[1]));
      if (gridCols.length > 0) {
        expect(gridCols.every((w) => w >= 1000)).toBe(true);
        expect(gridCols.some((w) => w >= 2000)).toBe(true);
        expect(gridCols.every((w) => w !== 100)).toBe(true);
      } else {
        // 修订/清洁版无表格时至少应保证正文样式存在
        expect(xml).toContain('w:spacing');
      }
      if (kind === 'opinion') {
        expect(gridCols.length).toBeGreaterThan(0);
        expect(xml).toContain('<w:tblBorders>');
        expect(xml).toContain('<w:tblCellMar>');
      }
    }
  });
});
