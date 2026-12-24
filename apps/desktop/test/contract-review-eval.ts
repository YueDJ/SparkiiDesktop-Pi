/**
 * 可选真实模型金标评测（非 CI；不依赖 mock）。
 *
 * 用法（在 apps/desktop 下或通过 pnpm --filter）：
 *   SPARKII_SKIP_LLM=1 pnpm --filter @sparkii/desktop eval:contract   # 显式跳过
 *   SPARKII_EVAL_API_KEY=sk-... SPARKII_EVAL_BASE_URL=https://api.deepseek.com/v1 \
 *     SPARKII_EVAL_MODEL=deepseek-chat pnpm --filter @sparkii/desktop eval:contract
 *
 * 说明：
 * - 真实调用 OpenAI-compatible /chat/completions（也接受 DEEPSEEK_API_KEY / OPENAI_API_KEY）；
 * - 每份 golden 跑 `SPARKII_EVAL_REPEATS`（默认 2）次，经完整 W4 编排 + 后处理；
 * - 记录 requiredFindings 召回（门槛 >=85%，与 spec §6.1 一致）与 item 集稳定性（目标 >=90%，不阻断）；
 * - 不伪造结果：缺少凭证且未设置 SPARKII_SKIP_LLM=1 时直接失败并提示；
 * - 结果写 `docs/contract-review/2026-12-24-w7-real-model-results.json`（可用 SPARKII_EVAL_OUT 覆盖）。
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeTempTree } from './support/remove-temp-tree.js';
import {
  GOLDEN_IDS,
  businessLinesForContractType,
  goldenSnapshot,
  loadGoldenDocument,
  normalizeComparable,
  type LoadedGoldenDocument,
} from './contract-golden-helpers.js';
import { loadGoldenExpected } from './contract-fixture-helpers.js';
import { runContractOrchestrator } from '../electron/main/contract-review/orchestrator.js';
import { localContractUserKey } from '../electron/main/contract-review/review-store.js';
import { parseReviewPackage } from '../shared/contract-review/result/schema.js';
import { loadBundledLawSnapshot } from '../shared/contract-review/law/snapshot.js';
import { findLawEntryById } from '../shared/contract-review/law/lookup.js';
import type { ReviewItem, ReviewResultPackage } from '../shared/contract-review/domain.js';

const SKIP = process.env.SPARKII_SKIP_LLM === '1';
const BASE_URL = (process.env.SPARKII_EVAL_BASE_URL || process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
const API_KEY = process.env.SPARKII_EVAL_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || '';
const MODEL = process.env.SPARKII_EVAL_MODEL || 'deepseek-chat';
const REPEATS = Math.max(2, Number(process.env.SPARKII_EVAL_REPEATS || '2'));
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const OUT_PATH = process.env.SPARKII_EVAL_OUT
  || join(REPO_ROOT, 'docs', 'contract-review', '2026-12-24-w7-real-model-results.json');
const LAW_SNAPSHOT = loadBundledLawSnapshot();
const USER_KEY = localContractUserKey();

async function callRealModel(prompt: string): Promise<string> {
  const system = [
    '你是合同审查分组审核器。用户消息是 /skill:contract_review_group 的输入（前缀后的 JSON 含 rules/clauses/lawHits/outputSchema）。',
    '严格只输出合法 JSON：{"items":[{ruleId, checkpointRef, quote, rationale, lawRefIds?, knowledgeRefIds?, confidence?}]}；',
    'quote 必须是输入 clauses 原文的逐字连续子串；ruleId 必须来自输入 rules；不改级/档；不覆盖规则改法；',
    '法条只可从输入 lawHits 的 refId 选择；无法条依据输出 lawRefIds: []；禁止凭记忆编造法名/条号。',
  ].join('');
  const response = await fetch(`${BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(300_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`real model request failed (${response.status}): ${text.slice(0, 500)}`);
  }
  const body = JSON.parse(text);
  const content = body?.choices?.[0]?.message?.content ?? body?.output_text ?? body?.output?.[0]?.content?.[0]?.text;
  if (typeof content !== 'string') throw new Error(`real model response has no text content: ${text.slice(0, 300)}`);
  return content;
}

function matchesRequirement(item: ReviewItem, requirement: any): boolean {
  if (item.ruleId !== requirement.ruleId) return false;
  if (item.severity !== requirement.severity) return false;
  if (requirement.tier && item.negotiationTier !== requirement.tier) return false;
  const actual = normalizeComparable(item.quote);
  const target = normalizeComparable(requirement.quote);
  return actual.includes(target) || target.includes(actual);
}

function itemKey(item: ReviewItem): string {
  return `${item.ruleId ?? ''}|${item.checkPointId ?? ''}|${normalizeComparable(item.quote)}`;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const value of a) if (b.has(value)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

describe.skipIf(SKIP)('contract-review real-model golden evaluation (optional, not CI)', () => {
  const docs = new Map<string, LoadedGoldenDocument>();
  let dir = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-eval-real-'));
    for (const id of GOLDEN_IDS) docs.set(id, await loadGoldenDocument(id));
  });

  afterAll(async () => {
    if (dir) await removeTempTree(dir);
  });

  it('runs real model on 5 goldens and records recall/stability without fabricating results', async () => {
    if (!API_KEY) {
      throw new Error(
        '真实模型评测需要设置 SPARKII_EVAL_API_KEY（或 DEEPSEEK_API_KEY / OPENAI_API_KEY），'
        + '或显式设置 SPARKII_SKIP_LLM=1 跳过。不会用 mock 伪造结果。',
      );
    }
    const startedAt = new Date().toISOString();
    const cases: any[] = [];
    const requiredTotal: number[] = [];
    const requiredHit: number[] = [];
    for (const goldenId of GOLDEN_IDS) {
      const expected = loadGoldenExpected(goldenId);
      const document = docs.get(goldenId)!;
      const businessLines = businessLinesForContractType(expected.contractType);
      const runs: ReviewResultPackage[] = [];
      for (let repeat = 0; repeat < REPEATS; repeat++) {
        const reviewId = `rv_${String(900 + repeat).padStart(8, '0')}-2222-4222-8222-${String(GOLDEN_IDS.indexOf(goldenId) + 1).padStart(12, '0')}`;
        const dataDir = join(dir, `${goldenId}-${repeat}`);
        const result = await runContractOrchestrator({
          reviewId,
          sessionId: `${goldenId}-real-${repeat}`,
          userKey: USER_KEY,
          documentPath: document.fileName,
          input: { myRole: expected.myRole, businessLines },
          snapshot: goldenSnapshot({ goldenId, reviewId }),
          document: {
            structure: document.structure,
            fileName: document.fileName,
            kind: document.kind,
            parserVersion: document.parserVersion,
          },
        }, {
          dataDir,
          sendPrompt: async (prompt: string) => callRealModel(prompt),
          sleep: async (ms) => { await new Promise((resolve) => setTimeout(resolve, ms)); },
        });
        expect(result, `${goldenId} repeat ${repeat}`).not.toBeNull();
        expect(parseReviewPackage(result).kind).toBe('v2');
        runs.push(result!);
      }
      const required = expected.requiredFindings as any[];
      const matchedPerRun = runs.map((result) => required.filter((requirement) => result.items.some((item) => matchesRequirement(item, requirement))).length);
      const recallPerRun = matchedPerRun.map((matched) => required.length > 0 ? matched / required.length : 1);
      requiredTotal.push(required.length);
      requiredHit.push(Math.max(...matchedPerRun));
      const keySets = runs.map((result) => new Set(result.items.map(itemKey)));
      const stability = jaccard(keySets[0]!, keySets[1]!);
      const allRefs = runs.flatMap((result) => result.items.flatMap((item) => item.legalBasisRefs));
      const sourceable = allRefs.filter((ref) => {
        const entry = findLawEntryById(LAW_SNAPSHOT, ref.entryId);
        return Boolean(entry && entry.checksum === ref.checksum && ref.version === LAW_SNAPSHOT.version
          && normalizeComparable(entry.text).includes(normalizeComparable(ref.quote)));
      }).length;
      cases.push({
        goldenId,
        contractType: expected.contractType,
        myRole: expected.myRole,
        repeats: REPEATS,
        requiredCount: required.length,
        matchedPerRun,
        recallPerRun,
        itemCounts: runs.map((result) => result.items.length),
        stabilityJaccard: stability,
        citationSourceable: allRefs.length === 0 ? 1 : sourceable / allRefs.length,
        diagnosticsPerRun: runs.map((result) => result.diagnostics),
      });
      console.log(`[eval] ${goldenId}: recall=${recallPerRun.map((r) => (r * 100).toFixed(1) + '%').join('/')} stability=${(stability * 100).toFixed(1)}% items=${runs.map((r) => r.items.length).join('/')}`);
    }
    const totalRequired = requiredTotal.reduce((a, b) => a + b, 0);
    const totalHit = requiredHit.reduce((a, b) => a + b, 0);
    const overallRecall = totalRequired > 0 ? totalHit / totalRequired : 1;
    const report = {
      schemaVersion: 1,
      kind: 'contract-review-real-model-eval',
      generatedAt: new Date().toISOString(),
      model: MODEL,
      baseUrl: BASE_URL,
      syntheticGoldens: true,
      disclaimer: '合成金标未经法务签认，仅作引擎/召回记录，不构成对真实合同召回率的宣称。',
      overallRecall,
      recallThreshold: 0.85,
      stabilityTarget: 0.9,
      avgStability: cases.reduce((sum, item) => sum + item.stabilityJaccard, 0) / Math.max(1, cases.length),
      cases,
    };
    await writeFile(OUT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`[eval] overall required recall=${(overallRecall * 100).toFixed(1)}% (threshold 85%), avg stability=${(report.avgStability * 100).toFixed(1)}% (target 90%, non-blocking), startedAt=${startedAt}, report=${OUT_PATH}`);
    expect(overallRecall, 'real-model required recall >= 85%').toBeGreaterThanOrEqual(0.85);
  }, 30 * 60_000);
});
