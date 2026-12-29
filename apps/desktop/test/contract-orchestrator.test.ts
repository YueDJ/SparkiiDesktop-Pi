import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import { runContractOrchestrator, groupRules, MAX_GROUP_INPUT_CHARS, parseGroupModelOutput } from '../electron/main/contract-review/orchestrator.js';
import { localContractUserKey, readPartialGroup, readProgress, readResultPackage, readReviewMeta, reviewDirPath } from '../electron/main/contract-review/review-store.js';
import { baseKnowledgeStatus } from '../electron/main/contract-review/knowledge-retrieve.js';
import { adaptContractConfig, createBuiltinConfig } from '../shared/contract-review/config/platform-adapter.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import { loadSeed, getSeedVersion } from '../shared/contract-review/seed/load.js';
import { loadBundledLawSnapshot } from '../shared/contract-review/law/snapshot.js';
import { parseReviewPackage } from '../shared/contract-review/result/schema.js';
import { loadGoldenText, loadTemplateFixture, readFixtureJson, structureFromText } from './contract-fixture-helpers.js';
import type { PinnedConfigSnapshot, NormalizedReviewRule } from '../shared/contract-review/types-config.js';
import type { ContractOrchestratorDeps, OrchestratorKnowledgeInput } from '../electron/main/contract-review/orchestrator.js';
import type { RetrieveContractKnowledgeOutput } from '../electron/main/contract-review/knowledge-retrieve.js';
import type { DocumentStructure } from '../../packages/connectors/src/document/types.js';

const REVIEW_ID = 'rv_11111111-1111-4111-8111-111111111111';
const USER_KEY = localContractUserKey();
const PROMPT_PREFIX = '/skill:contract_review_group ';
const QUOTE = '甲方应在收到发票后三十日内支付全部款项。';

let dir = '';
afterEach(async () => {
  await removeTempTree(dir);
  dir = '';
});

function bundledPointer() {
  const snapshot = loadBundledLawSnapshot();
  return {
    id: snapshot.id,
    version: snapshot.version,
    updatedAt: snapshot.updatedAt ?? '',
    checksum: snapshot.checksum,
    entryCount: snapshot.entryCount,
  };
}

function builtinSnapshot(): PinnedConfigSnapshot {
  const pointer = bundledPointer();
  const config = createBuiltinConfig(pointer);
  return {
    schemaVersion: 1,
    reviewId: REVIEW_ID,
    userKey: USER_KEY,
    source: 'builtin',
    configVersion: null,
    config,
    seedVersion: getSeedVersion(),
    lawLibrary: { id: pointer.id, version: pointer.version, checksum: pointer.checksum },
    lawSnapshotSource: 'bundled',
    knowledge: config.knowledge,
  };
}

function seedRuleAsNormalized(id: string): NormalizedReviewRule {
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

function enterpriseSnapshot(input: { ruleIds: string[]; template?: PinnedConfigSnapshot['config']['templates'][number] }): PinnedConfigSnapshot {
  const fixture = readFixtureJson('config/config-published-v3-ok.json');
  // 用 W1 adapter 归一化企业配置，再按测试需要替换规则/模板。
  const base = adaptContractConfig(fixture.response.body.data);
  const pointer = bundledPointer();
  const config = {
    ...base,
    reviewRules: input.ruleIds.map(seedRuleAsNormalized),
    templates: input.template ? [input.template] : [],
    businessLines: ['software' as const],
    lawLibrary: pointer,
  };
  return {
    schemaVersion: 1,
    reviewId: REVIEW_ID,
    userKey: USER_KEY,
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

function promptPayload(prompt: string): any {
  expect(prompt.startsWith(PROMPT_PREFIX)).toBe(true);
  return JSON.parse(prompt.slice(PROMPT_PREFIX.length));
}

function knowledgeMock(chunkText = '公司要求付款账期不得超过三十个工作日。'): (input: OrchestratorKnowledgeInput) => Promise<RetrieveContractKnowledgeOutput> {
  return async (input) => {
    const status = baseKnowledgeStatus(input.knowledge);
    const chunk = {
      refId: 'k1',
      chunkId: 'chunk-1',
      documentId: 'doc-1',
      documentName: '公司合同管理办法.pdf',
      datasetId: 'ds_contract_business',
      quote: chunkText,
      score: 0.9,
    };
    const chunksByGroup: Record<string, any[]> = {};
    for (const group of input.groups) chunksByGroup[group.groupId] = [chunk];
    status.available = true;
    status.retrievedChunks = 1;
    return {
      chunksByGroup,
      chunks: [chunk],
      queries: input.groups.map((group) => ({ groupId: group.groupId, query: `${group.title} 查询` })),
      status,
    };
  };
}

function docFromText(text: string, fileName = 'contract.txt'): { structure: DocumentStructure; fileName: string; kind: 'txt'; parserVersion: string } {
  const structure = structureFromText(text);
  return { structure, fileName, kind: 'txt', parserVersion: structure.parserVersion };
}

function baseDeps(overrides: Partial<ContractOrchestratorDeps> = {}): ContractOrchestratorDeps {
  return {
    dataDir: dir,
    sendPrompt: async () => '{"items":[]}',
    sleep: async () => undefined,
    retryDelayMs: 0,
    ...overrides,
  };
}

describe('contract orchestrator: full pipeline, budget, evidence, template, partial/resume/cancel', () => {
  it('runs full builtin pipeline with deterministic findings, grouped LLM review, law/knowledge evidence, and persists artifacts', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const text = loadGoldenText('golden-software-01');
    const doc = docFromText(text, 'golden-software-01.txt');
    const prompts: string[] = [];
    let sawLawHit = false;
    let sawKnowledgeChunk = false;
    const deps = baseDeps({
      knowledge: knowledgeMock(),
      sendPrompt: async (prompt) => {
        prompts.push(prompt);
        const payload = promptPayload(prompt);
        expect(payload.rules.every((rule: any) => typeof rule.ruleId === 'string')).toBe(true);
        expect(payload.rules.every((rule: any) => !('source' in rule))).toBe(true);
        expect(JSON.stringify(payload).length).toBeLessThanOrEqual(MAX_GROUP_INPUT_CHARS);
        if (payload.group.category === 'general') {
          const rule = payload.rules.find((r: any) => r.ruleId === 'gen-001');
          const cp = rule?.checkPoints?.[0];
          const clause = payload.clauses?.[0];
          if (rule && cp && clause) {
            sawLawHit = Array.isArray(payload.lawHits) && payload.lawHits.length > 0;
            sawKnowledgeChunk = Array.isArray(payload.knowledgeChunks) && payload.knowledgeChunks.length > 0;
            return JSON.stringify({
              items: [{
                ruleId: 'gen-001',
                checkpointRef: cp.checkpointId,
                quote: clause.text,
                rationale: '模型发现：总则条款需完善',
                confidence: 0.8,
                lawRefIds: [...(sawLawHit ? [payload.lawHits[0].refId] : []), 'fabricated-entry'],
                ...(sawKnowledgeChunk ? { knowledgeRefIds: ['k1', 'unknown-ref'] } : {}),
                proposedText: '模型不得覆盖规则槽',
              }],
            });
          }
        }
        return '{"items":[]}';
      },
    });
    const result = await runContractOrchestrator({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/golden-software-01.txt',
      input: { contractType: 'software', myRole: 'party_b', businessLines: ['software'] },
      snapshot: { ...builtinSnapshot(), reviewId: REVIEW_ID, userKey: USER_KEY },
      document: doc,
    }, deps);
    expect(result).not.toBeNull();
    const parsed = parseReviewPackage(result);
    expect(parsed.kind).toBe('v2');
    expect(result!.status).toBe('completed');
    expect(result!.configSource).toBe('builtin');
    expect(result!.configVersion).toBeNull();
    expect(result!.seedVersion).toBe(getSeedVersion());
    expect(result!.templateCheck.status).toBe('skipped');
    expect(result!.templateCheck.reason).toBe('no_template');
    expect(result!.input.contractType).toBe('software');
    // N2：UI 回传与确定性识别一致时不得记 user
    expect(result!.input.contractTypeSource).toBe('detected');
    expect(result!.input.myRole).toBe('party_b');
    expect(result!.input.businessLines).toEqual(['software']);
    expect(result!.input.checklistLabel).toBe('通用内置清单');
    expect(result!.document.fileName).toBe('golden-software-01.txt');
    expect(result!.document.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(prompts.length).toBeGreaterThan(1);
    expect(sawLawHit).toBe(true);
    expect(sawKnowledgeChunk).toBe(true);

    // 确定性发现保留且锁级；LLM 项通过回查并带法条/知识证据
    const deterministicItems = result!.items.filter((item) => item.source !== 'llm');
    expect(deterministicItems.length).toBeGreaterThan(0);
    expect(result!.items.some((item) => item.ruleId === 'pay-001' && item.source === 'deterministic' && item.severity === 'high')).toBe(true);
    const general = result!.items.find((item) => item.ruleId === 'gen-001' && item.rationale.includes('模型发现'));
    expect(general).toBeTruthy();
    expect(general!.legalBasisStatus).toBe('found');
    expect(general!.legalBasisRefs.length).toBeGreaterThan(0);
    expect(general!.legalBasisRefs[0]!.version).toBe(result!.lawLibraryVersion);
    expect(general!.legalBasisRefs[0]!.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(general!.evidence.some((e) => e.kind === 'knowledge' && e.documentName === '公司合同管理办法.pdf')).toBe(true);
    // B16: 模型 proposedText 不得覆盖规则槽（gen-001 legal_confirm → revisions.a）
    const genRule = loadSeed().rules.find((r) => r.id === 'gen-001')!;
    expect(general!.proposedText).toBe(genRule.revisions.a);
    expect(general!.proposedText).not.toBe('模型不得覆盖规则槽');
    expect(general!.legalConfirmDefault).toBe(true);
    expect(result!.summary.needsLegal).toBeGreaterThanOrEqual(1);
    expect(result!.summary.total).toBe(result!.items.length);
    expect(result!.knowledgeStatus.available).toBe(true);
    expect(result!.knowledgeStatus.retrievedChunks).toBe(1);
    expect(result!.lawLibraryStatus.snapshotValid).toBe(true);
    expect(result!.diagnostics.droppedCitations).toBeGreaterThanOrEqual(1); // 编造法条 ref 被丢弃并计数
    expect(result!.diagnostics.templateChecksSkipped).toBe(true);

    // 落盘物证
    const readResult = await readResultPackage(dir, USER_KEY, REVIEW_ID);
    expect(readResult.ok).toBe(true);
    const meta = await readReviewMeta(dir, USER_KEY, REVIEW_ID);
    expect(meta.ok).toBe(true);
    if (meta.ok) expect(meta.meta.status).toBe('completed');
    const progress = await readProgress(dir, USER_KEY, REVIEW_ID);
    expect(progress).toMatchObject({ status: 'completed', phase: 'finalize' });
    expect(progress!.stages.every((s) => s.state === 'done')).toBe(true);
    const files = await readFile(join(reviewDirPath(dir, USER_KEY, REVIEW_ID), 'engine.json'), 'utf8');
    expect(files).toContain('contract-engine-v1');
    const effective = await readFile(join(reviewDirPath(dir, USER_KEY, REVIEW_ID), 'effective-rules.json'), 'utf8');
    expect(effective).toContain('gen-001');
    const partialFiles = await readFile(join(reviewDirPath(dir, USER_KEY, REVIEW_ID), 'result.json'), 'utf8');
    expect(partialFiles).toContain('"schemaVersion":2');
  }, 30000);

  it('keeps template findings from gen-001 locked and templateCheck evaluated (B6=A)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const template = loadTemplateFixture('template-ok');
    const snapshot = enterpriseSnapshot({ ruleIds: ['gen-001'], template });
    const text = loadGoldenText('golden-software-01');
    const deps = baseDeps({
      sendPrompt: async () => '{"items":[]}',
    });
    const result = await runContractOrchestrator({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/software.txt',
      input: { contractType: 'software', myRole: 'party_b', businessLines: ['software'] },
      snapshot,
      document: docFromText(text, 'software.txt'),
    }, deps);
    expect(result).not.toBeNull();
    expect(result!.configSource).toBe('enterprise');
    expect(result!.configVersion).toBe(3);
    expect(result!.input.checklistLabel).toBeTruthy();
    expect(result!.templateCheck.status).toBe('evaluated');
    expect(result!.templateCheck.template).toMatchObject({ templateId: template.templateId, version: template.version, documentName: template.documentName });
    expect(result!.input.template).toMatchObject({ templateAccess: 'ok', templateId: template.templateId, version: template.version });
    const templateItems = result!.items.filter((item) => item.ruleId === 'gen-001' && item.source === 'deterministic');
    expect(templateItems.length).toBeGreaterThan(0);
    const rule = loadSeed().rules.find((r) => r.id === 'gen-001')!;
    for (const item of templateItems) {
      expect(item.severity).toBe(rule.severity);
      expect(item.negotiationTier).toBe(rule.defaultTier);
      expect(item.proposedText).toBe(rule.revisions.a);
      expect(item.reviewPointId.startsWith('rule:gen-001#')).toBe(true);
      expect(item.evidence.some((e) => e.kind === 'rule' && e.ruleId === 'gen-001')).toBe(true);
      expect(item.evidence.some((e) => e.kind === 'contract')).toBe(true);
    }
    expect(parseReviewPackage(result).kind).toBe('v2');
  }, 30000);

  it('excludes unrelated contract tail from group prompt and honors input budget (no full contract upload)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const bigTail = `第9条 其他\n${'无关背景描述文字。'.repeat(800)}\nUNIQUE_TAIL_SHOULD_NOT_APPEAR_IN_PROMPT`;
    const text = `第1条 付款\n${QUOTE}\n${bigTail}`;
    const snapshot = enterpriseSnapshot({ ruleIds: ['gen-001'] });
    let captured = '';
    const result = await runContractOrchestrator({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/a.txt',
      input: { contractType: 'other', myRole: 'party_b' },
      snapshot,
      document: docFromText(text, 'a.txt'),
    }, baseDeps({
      sendPrompt: async (prompt) => { captured = prompt; return '{"items":[]}'; },
    }));
    expect(result).not.toBeNull();
    expect(captured).toContain(PROMPT_PREFIX);
    const payload = promptPayload(captured);
    expect(JSON.stringify(payload).length).toBeLessThanOrEqual(MAX_GROUP_INPUT_CHARS);
    expect(captured).not.toContain('UNIQUE_TAIL_SHOULD_NOT_APPEAR_IN_PROMPT');
    expect(payload.clauses.length).toBeLessThan(3);
  }, 30000);

  it('cancellation preserves completed groups/partial files, marks progress cancelled, writes no result; resume skips completed groups and keeps same reviewId', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const text = `第1条 付款\n${QUOTE}`;
    const snapshot = enterpriseSnapshot({ ruleIds: ['gen-001', 'pay-001'] });
    const callLog: string[] = [];
    let cancelled = false;
    const first = await runContractOrchestrator({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/a.txt',
      input: { contractType: 'other', myRole: 'party_b' },
      snapshot,
      document: docFromText(text, 'a.txt'),
      runId: 'run-1',
    }, baseDeps({
      isCancelled: () => cancelled,
      sendPrompt: async (prompt) => {
        const payload = promptPayload(prompt);
        callLog.push(payload.group.category);
        if (payload.group.category === 'general') {
          const rule = payload.rules.find((r: any) => r.ruleId === 'gen-001');
          const cp = rule.checkPoints[0];
          return JSON.stringify({ items: [{ ruleId: 'gen-001', checkpointRef: cp.checkpointId, quote: QUOTE, rationale: '通用项' }] });
        }
        // 第二组：模拟取消在模型返回前发生
        cancelled = true;
        return '{"items":[]}';
      },
    }));
    const firstResult = first;
    expect(firstResult).toBeNull();
    const progress = await readProgress(dir, USER_KEY, REVIEW_ID);
    expect(progress?.status).toBe('cancelled');
    expect(progress?.groups.find((g) => g.id.includes('general'))?.state).toBe('done');
    expect(await readPartialGroup(dir, USER_KEY, REVIEW_ID, 'g_general_1')).toMatchObject({ status: 'completed' });
    const resultMissing = await readResultPackage(dir, USER_KEY, REVIEW_ID);
    expect(resultMissing.ok).toBe(false);
    if (!resultMissing.ok) expect(resultMissing.code).toBe('MISSING');

    // resume：不重跑已完成 general 组，只跑 payment 组
    cancelled = false;
    const resumeCalls: string[] = [];
    const resumed = await runContractOrchestrator({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/a.txt',
      input: { contractType: 'other', myRole: 'party_b' },
      snapshot,
      document: docFromText(text, 'a.txt'),
      resume: true,
      runId: 'run-2',
    }, baseDeps({
      sendPrompt: async (prompt) => {
        const payload = promptPayload(prompt);
        resumeCalls.push(payload.group.category);
        return '{"items":[]}';
      },
    }));
    expect(resumed).not.toBeNull();
    expect(resumeCalls).toEqual(['payment']);
    expect(resumed!.reviewId).toBe(REVIEW_ID);
    expect(resumed!.status).toBe('completed');
    expect(resumed!.items.some((item) => item.ruleId === 'gen-001' && item.rationale.includes('通用项'))).toBe(true);
    expect((await readProgress(dir, USER_KEY, REVIEW_ID))?.status).toBe('completed');
  }, 30000);

  it('resume rejects changed document content with human-readable error and does not write result', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const snapshot = enterpriseSnapshot({ ruleIds: ['gen-001'] });
    const text = `第1条 付款\n${QUOTE}`;
    await runContractOrchestrator({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/a.txt',
      input: { contractType: 'other', myRole: 'party_b' },
      snapshot,
      document: docFromText(text, 'a.txt'),
    }, baseDeps({ sendPrompt: async () => '{"items":[]}' }));
    // 修改文档内容再 resume
    const changed = `第1条 付款\n${QUOTE}\n新增一段内容。`;
    await expect(runContractOrchestrator({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/a.txt',
      input: { contractType: 'other', myRole: 'party_b' },
      snapshot,
      document: docFromText(changed, 'a.txt'),
      resume: true,
    }, baseDeps({ sendPrompt: async () => '{"items":[]}' }))).rejects.toThrow(/原文档内容已变化/);
    expect((await readReviewMeta(dir, USER_KEY, REVIEW_ID))).toMatchObject({ ok: true });
  }, 30000);

  it('retries group output once, then marks failed group partial/failed with diagnostics', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const text = `第1条 付款\n${QUOTE}`;
    const snapshotOne = enterpriseSnapshot({ ruleIds: ['gen-001'] });
    let calls = 0;
    const retried = await runContractOrchestrator({
      reviewId: REVIEW_ID,
      sessionId: 'session-1',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/a.txt',
      input: { contractType: 'other', myRole: 'party_b' },
      snapshot: snapshotOne,
      document: docFromText(text, 'a.txt'),
    }, baseDeps({
      sendPrompt: async (prompt) => {
        calls++;
        if (calls === 1) return 'not json at all';
        const payload = promptPayload(prompt);
        const rule = payload.rules.find((r: any) => r.ruleId === 'gen-001');
        const cp = rule.checkPoints[0];
        return JSON.stringify({ items: [{ ruleId: 'gen-001', checkpointRef: cp.checkpointId, quote: QUOTE, rationale: '重试成功' }] });
      },
    }));
    expect(calls).toBe(2);
    expect(retried!.status).toBe('completed');
    expect(retried!.items.some((item) => item.rationale.includes('重试成功'))).toBe(true);

    // 两次都非法 → 组失败；确定性发现仍在 → partial
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const REVIEW_ID_2 = 'rv_22222222-2222-4222-8222-222222222222';
    const snapshot2 = { ...enterpriseSnapshot({ ruleIds: ['pay-001'] }), reviewId: REVIEW_ID_2 };
    const amountText = `第3条 价款\n合同总价为人民币壹佰万元整（¥1,200,000）。\n第7条 付款\n${QUOTE}`;
    let failCalls = 0;
    const failed = await runContractOrchestrator({
      reviewId: REVIEW_ID_2,
      sessionId: 'session-2',
      userKey: USER_KEY,
      documentPath: 'C:/contracts/b.txt',
      input: { contractType: 'other', myRole: 'party_b', businessLines: [] },
      snapshot: snapshot2,
      document: docFromText(amountText, 'b.txt'),
    }, baseDeps({
      // 报告 §2 实证：组七两次输出同一处缺引号语法错误 `"legalBasisStatus:"not_found"`。
      sendPrompt: async () => {
        failCalls++;
        return '{"items":[{"ruleId":"ip-002","checkpointRef":"ip-002-cp1","quote":"x","legalBasisStatus:"not_found","knowledgeRefIds":[]}]}';
      },
    }));
    expect(failCalls).toBe(2);
    expect(failed).not.toBeNull();
    expect(failed!.status).toBe('partial');
    expect(failed!.diagnostics.failedGroups).toBe(1);
    expect(failed!.items.length).toBeGreaterThan(0);
    expect(failed!.items.every((item) => item.source === 'deterministic')).toBe(true);
    expect(failed!.diagnostics.gradeOverridden).toBe(0);
    const progress = await readProgress(dir, USER_KEY, REVIEW_ID_2);
    expect(progress?.groups.some((g) => g.state === 'failed' && g.error)).toBe(true);
  }, 20000);

  it('N2 contractTypeSource: unchanged input keeps detected/fallback; changed input records user', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const text = loadGoldenText('golden-software-01');
    const run = async (myInput: Record<string, unknown>, reviewId: string) => await runContractOrchestrator({
      reviewId,
      sessionId: 's',
      userKey: USER_KEY,
      documentPath: 'C:/c/golden-software-01.txt',
      input: { myRole: 'party_b', businessLines: ['software'], ...myInput },
      snapshot: { ...builtinSnapshot(), reviewId },
      document: docFromText(text, 'golden-software-01.txt'),
    }, baseDeps());
    // 未改类型（UI 回传 detection 结果）→ detected + 原置信度
    const unchanged = await run({ contractType: 'software' }, 'rv_aaaaaaaa-1111-4111-8111-111111111111');
    expect(unchanged!.input.contractType).toBe('software');
    expect(unchanged!.input.contractTypeSource).toBe('detected');
    expect(unchanged!.input.contractTypeConfidence).toBeLessThanOrEqual(1);
    // 用户改成不同类型 → user + confidence=1
    const changed = await run({ contractType: 'other' }, 'rv_bbbbbbbb-1111-4111-8111-111111111111');
    expect(changed!.input.contractType).toBe('other');
    expect(changed!.input.contractTypeSource).toBe('user');
    expect(changed!.input.contractTypeConfidence).toBe(1);
    // 无法识别的文档 + 回传 fallback 值 other → fallback（不是 user）
    const fallbackText = '第1条 总则\n双方友好合作。';
    const fallback = await runContractOrchestrator({
      reviewId: 'rv_cccccccc-1111-4111-8111-111111111111',
      sessionId: 's',
      userKey: USER_KEY,
      documentPath: 'C:/c/plain.txt',
      input: { contractType: 'other', myRole: 'party_b', businessLines: [] },
      snapshot: { ...builtinSnapshot(), reviewId: 'rv_cccccccc-1111-4111-8111-111111111111' },
      document: docFromText(fallbackText, 'plain.txt'),
    }, baseDeps());
    expect(fallback!.input.contractType).toBe('other');
    expect(fallback!.input.contractTypeSource).toBe('fallback');
  }, 30000);

  it('stance difference (party_a vs party_b) changes assembled rules and merged items in orchestration', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const text = loadGoldenText('golden-software-01');
    const draft = (payload: any) => {
      const rule = payload.rules.find((r: any) => r.ruleId === 'scope-003');
      if (!rule) return '{"items":[]}';
      const clause = payload.clauses?.[0];
      if (!clause) return '{"items":[]}';
      return JSON.stringify({
        items: [{ ruleId: 'scope-003', checkpointRef: rule.checkPoints[0].checkpointId, quote: clause.text, rationale: '范围外工作未书面确认' }],
      });
    };
    const run = async (myRole: 'party_a' | 'party_b', reviewId: string) => {
      const snapshot = { ...builtinSnapshot(), reviewId };
      return await runContractOrchestrator({
        reviewId, sessionId: 's', userKey: USER_KEY, documentPath: 'C:/c.txt',
        input: { contractType: 'software', myRole, businessLines: ['software'] },
        snapshot, document: docFromText(text, 'c.txt'),
      }, baseDeps({ sendPrompt: async (prompt) => draft(promptPayload(prompt)) }));
    };
    const asB = await run('party_b', 'rv_11111111-1111-4111-8111-111111111111');
    const effB = await readFile(join(reviewDirPath(dir, USER_KEY, 'rv_11111111-1111-4111-8111-111111111111'), 'effective-rules.json'), 'utf8');
    const asA = await run('party_a', 'rv_22222222-2222-4222-8222-222222222222');
    const effA = await readFile(join(reviewDirPath(dir, USER_KEY, 'rv_22222222-2222-4222-8222-222222222222'), 'effective-rules.json'), 'utf8');
    expect(asA!.input.myRole).toBe('party_a');
    expect(asB!.input.myRole).toBe('party_b');
    expect(effA).not.toBe(effB);
    const rulesA = (JSON.parse(effA) as any).rules.map((r: any) => r.id);
    const rulesB = (JSON.parse(effB) as any).rules.map((r: any) => r.id);
    expect(rulesB).toContain('scope-003');
    expect(rulesA).not.toContain('scope-003');
    expect(asB!.items.some((item) => item.ruleId === 'scope-003' && item.source === 'llm')).toBe(true);
    expect(asA!.items.some((item) => item.ruleId === 'scope-003' && item.source === 'llm')).toBe(false);
  }, 30000);

  it('template unavailable/skipped matrix never reports pass and keeps base review completed (B6=A)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const text = '第1条 总则\n双方本着平等自愿原则订立本合同。';
    const cases: Array<{ fixture: string; status: string; reason: string; ruleIds?: string[] }> = [
      { fixture: 'template-forbidden', status: 'unavailable', reason: 'template_forbidden' },
      { fixture: 'template-missing', status: 'unavailable', reason: 'template_missing' },
      { fixture: 'template-disabled', status: 'skipped', reason: 'comparison_disabled' },
      { fixture: 'template-invalid-missing-comparison-enabled', status: 'skipped', reason: 'template_invalid' },
      { fixture: 'template-invalid-missing-version', status: 'skipped', reason: 'template_invalid' },
      { fixture: 'template-ok-clauses-missing', status: 'skipped', reason: 'clauses_invalid' },
      { fixture: 'template-ok', status: 'skipped', reason: 'rule_missing', ruleIds: ['pay-001'] },
    ];
    let index = 0;
    for (const testCase of cases) {
      index++;
      const reviewId = `rv_${String(index).padStart(8, '0')}-1111-4111-8111-111111111111`;
      const template = loadTemplateFixture(testCase.fixture);
      const snapshot = { ...enterpriseSnapshot({ ruleIds: testCase.ruleIds ?? ['gen-001'], template }), reviewId };
      const result = await runContractOrchestrator({
        reviewId, sessionId: 's', userKey: USER_KEY, documentPath: 'C:/c.txt',
        input: { contractType: 'other', myRole: 'party_b' },
        snapshot, document: docFromText(text, 'c.txt'),
      }, baseDeps({ sendPrompt: async () => '{"items":[]}' }));
      expect(result, testCase.fixture).not.toBeNull();
      expect(result!.status).toBe('completed');
      expect(result!.templateCheck.status).toBe(testCase.status);
      expect(result!.templateCheck.reason).toBe(testCase.reason);
      expect(result!.diagnostics.templateChecksSkipped).toBe(true);
      expect(result!.diagnostics.templateCheckSkipReason).toBe(testCase.reason);
      // 不产生模板类 finding（无「通过/已用最新模板」类结论）
      expect(result!.items.filter((item) => item.ruleId === 'gen-001').length).toBe(0);
      expect(parseReviewPackage(result).kind).toBe('v2');
      if (testCase.status === 'unavailable') {
        expect(result!.templateCheck.templateAccess).not.toBe('ok');
        expect(result!.templateCheck.template?.version).toBeUndefined();
        expect(result!.templateCheck.template?.documentName).toBeUndefined();
        expect(result!.input.template?.version).toBeUndefined();
        expect(result!.input.template?.documentName).toBeUndefined();
        expect(result!.input.template?.templateAccess).toBe(testCase.fixture === 'template-forbidden' ? 'forbidden' : 'missing');
        expect(JSON.stringify(result)).not.toContain('2026 版软件委托开发合同模板.docx');
      }
      if (testCase.reason === 'comparison_disabled') {
        expect(result!.templateCheck.comparisonEnabled).toBe(false);
        expect(result!.templateCheck.usesCurrentTemplate.verdict).toBe('unknown');
      }
    }
  }, 30000);

  it('group timeout marks that group failed without retrying and partial result keeps deterministic items', async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-orch-'));
    const template = null;
    const snapshot = { ...enterpriseSnapshot({ ruleIds: ['pay-001'], ...(template ? { template } : {}) }), reviewId: REVIEW_ID };
    const text = `第3条 价款\n合同总价为人民币壹佰万元整（¥1,200,000）。\n第7条 付款\n${QUOTE}`;
    let calls = 0;
    const result = await runContractOrchestrator({
      reviewId: REVIEW_ID, sessionId: 's', userKey: USER_KEY, documentPath: 'C:/c.txt',
      input: { contractType: 'other', myRole: 'party_b' },
      snapshot, document: docFromText(text, 'c.txt'),
    }, baseDeps({
      groupTimeoutMs: 20,
      sleep: async () => undefined,
      sendPrompt: async () => { calls++; return await new Promise<string>(() => { /* never resolves */ }); },
    }));
    expect(calls).toBe(1); // 超时不重试
    expect(result).not.toBeNull();
    expect(result!.status).toBe('partial');
    expect(result!.diagnostics.failedGroups).toBe(1);
    expect(result!.items.some((item) => item.ruleId === 'pay-001' && item.source === 'deterministic')).toBe(true);
    const progress = await readProgress(dir, USER_KEY, REVIEW_ID);
    expect(progress?.groups.some((g) => g.state === 'failed' && g.error?.includes('超时'))).toBe(true);
  });

  it('groupRules groups by category in stable order with max 8 rules per group', () => {
    const seed = resolveEffectiveRules(loadSeed(), null, { contractType: 'software', myRole: 'party_b', businessLines: ['software'] });
    const groups = groupRules(seed, { maxRulesPerGroup: 2 });
    expect(groups.every((group) => group.rules.length <= 2)).toBe(true);
    const categories = groups.map((g) => g.category);
    const firstGeneral = categories.indexOf('general');
    const firstPayment = categories.indexOf('payment');
    expect(firstGeneral).toBeGreaterThanOrEqual(0);
    expect(firstPayment).toBeGreaterThan(firstGeneral);
    expect(groups.every((group) => group.id.startsWith('g_'))).toBe(true);
  });

  it('parseGroupModelOutput accepts fenced JSON and rejects malformed output', () => {
    expect(parseGroupModelOutput('```json\n{"items":[{"ruleId":"a","quote":"q","rationale":"r"}]}\n```')).toHaveLength(1);
    expect(parseGroupModelOutput('{"items":[{"ruleId":"a","quote":"q"}]}')).toHaveLength(1);
    expect(parseGroupModelOutput('[{"ruleId":"a","quote":"q","rationale":""}]')).toHaveLength(1);
    expect(parseGroupModelOutput('no json')).toBeNull();
    expect(parseGroupModelOutput('{"items":[{"quote":"q"}]}')).toBeNull();
    expect(parseGroupModelOutput('{"items":[{]')).toBeNull();
    // 缺引号 seam（生产组七失败原文）：严格 JSON.parse 整组判失败返回 null。
    expect(parseGroupModelOutput('{"items":[{"ruleId":"ip-002","quote":"x","legalBasisStatus:"not_found"}]}')).toBeNull();
  });
});
