import { describe, expect, it, vi } from 'vitest';
import {
  MAX_KNOWLEDGE_QUERY_CHARS,
  MAX_KNOWLEDGE_QUOTE_CHARS,
  buildGroupKnowledgeQueries,
  retrieveContractKnowledge,
  type KnowledgeRetrieveClient,
} from '../electron/main/contract-review/knowledge-retrieve.js';
import type { NormalizedKnowledge } from '../shared/contract-review/types-config.js';
import type { RetrievalResult } from '@sparkii/connectors';

function knowledge(overrides: Partial<NormalizedKnowledge> = {}): NormalizedKnowledge {
  return {
    datasetIds: ['ds_contract_business', 'ds_policies'],
    datasets: [
      { id: 'ds_contract_business', name: '合同商务', docCount: 608 },
      { id: 'ds_policies', name: '制度', docCount: 3 },
    ],
    missingDatasetCount: 1,
    datasetIdsEmptySemantics: 'none',
    topK: 8,
    similarityThreshold: 0.55,
    ...overrides,
  };
}

const platformManaged = {
  managedByPlatform: () => true,
  knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_ticket' }),
  ticket: () => 'spk_ticket',
};

const groups = [
  {
    groupId: 'g_payment_1',
    title: '付款',
    rules: [{ title: '大小写金额不一致', checkpoints: ['合同总价大小写金额应当一致', '付款节点比例合计为100%'] }],
  },
  {
    groupId: 'g_delivery_1',
    title: '交付',
    rules: [{ title: '验收标准明确', checkpoints: ['验收标准应当客观可验证'] }],
  },
];

const longContract = `第1条 付款\n${'合同总价为人民币壹佰万元整，付款节点与发票要求详见附件。'.repeat(8)}\n尾部唯一标记：TAIL_MARKER_SHOULD_NOT_BE_UPLOADED`;

function okResult(chunks: Array<{ id: string; content: string; score: number; docName?: string }>): RetrievalResult {
  return {
    chunks: chunks.map((chunk, index) => ({
      id: chunk.id,
      content: chunk.content,
      documentId: 'doc-1',
      documentName: chunk.docName ?? '公司合同管理办法.pdf',
      datasetId: 'ds_contract_business',
      similarity: chunk.score,
    })),
    documents: [],
  };
}

describe('contract knowledge retrieve (spec §4.8 / A5)', () => {
  it('builds per-group queries <=400 chars and never uploads full contract', () => {
    const queries = buildGroupKnowledgeQueries({
      groups,
      contractText: longContract,
      contractType: 'software',
      clauses: [{ clauseNo: '第1条', text: '合同总价为人民币壹佰万元整，付款节点与发票要求详见附件。' }],
    });
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.length).toBeLessThanOrEqual(groups.length * 2);
    for (const q of queries) {
      expect(q.query.length).toBeLessThanOrEqual(MAX_KNOWLEDGE_QUERY_CHARS);
      expect(q.query).not.toContain('TAIL_MARKER_SHOULD_NOT_BE_UPLOADED');
      expect(q.query).toContain(q.groupId.startsWith('g_payment') ? '大小写金额' : '验收标准');
    }
  });

  it('empty binding (dataset_ids=[] missing=0) -> no_binding, no retrieval call, never all datasets', async () => {
    const retrieve = vi.fn();
    const output = await retrieveContractKnowledge({
      knowledge: knowledge({ datasetIds: [], datasets: [], missingDatasetCount: 0 }),
      groups,
      contractText: longContract,
      platform: platformManaged,
      client: { retrieve },
    });
    expect(retrieve).not.toHaveBeenCalled();
    expect(output.status.available).toBe(false);
    expect(output.degradedReason).toBe('no_binding');
    expect(output.status.datasetIds).toEqual([]);
    expect(output.status.datasetIdsEmptySemantics).toBe('none');
    expect(output.chunks).toEqual([]);
  });

  it('empty datasetIds with missing>0 -> no_accessible_dataset without retrieval', async () => {
    const retrieve = vi.fn();
    const output = await retrieveContractKnowledge({
      knowledge: knowledge({ datasetIds: [], datasets: [], missingDatasetCount: 2 }),
      groups,
      contractText: longContract,
      platform: platformManaged,
      client: { retrieve },
    });
    expect(retrieve).not.toHaveBeenCalled();
    expect(output.degradedReason).toBe('no_accessible_dataset');
    expect(output.status.missingDatasetCount).toBe(2);
  });

  it('non-managed/offline -> offline; managed without connection -> auth_required; gate off -> not_configured', async () => {
    const retrieve = vi.fn();
    const offline = await retrieveContractKnowledge({
      knowledge: knowledge(),
      groups,
      contractText: longContract,
      platform: { managedByPlatform: () => false, knowledgeConnection: () => null },
      client: { retrieve },
    });
    expect(offline.degradedReason).toBe('offline');
    expect(retrieve).not.toHaveBeenCalled();

    const auth = await retrieveContractKnowledge({
      knowledge: knowledge(),
      groups,
      contractText: longContract,
      platform: { managedByPlatform: () => true, knowledgeConnection: () => null, ticket: () => null },
      client: { retrieve },
    });
    expect(auth.degradedReason).toBe('auth_required');

    const gateOff = await retrieveContractKnowledge({
      knowledge: knowledge(),
      groups,
      contractText: longContract,
      platform: platformManaged,
      client: { retrieve },
      enabled: false,
    });
    expect(gateOff.degradedReason).toBe('not_configured');
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('retrieves with ACL datasetIds/topK/threshold, maps chunks with documentName/quote<=600, dedupes and limits per group', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client: KnowledgeRetrieveClient = {
      retrieve: async (input) => {
        calls.push(input as unknown as Record<string, unknown>);
        expect(input.datasetIds).toEqual(['ds_contract_business', 'ds_policies']);
        expect(input.topK).toBe(8);
        expect(input.similarityThreshold).toBe(0.55);
        expect(input.question.length).toBeLessThanOrEqual(MAX_KNOWLEDGE_QUERY_CHARS);
        return okResult([
          { id: 'c1', content: '付款账期不得超过三十个工作日。', score: 0.9 },
          { id: 'c2', content: 'x'.repeat(800), score: 0.8 },
          { id: 'c3', content: '低于阈值不应出现', score: 0.3 },
          { id: 'c4', content: '付款账期不得超过三十个工作日。', score: 0.9 }, // 同文档片段去重（同 key）
          { id: 'c5', content: '其他片段', score: 0.7 },
          { id: 'c6', content: '片段6', score: 0.7 },
          { id: 'c7', content: '片段7', score: 0.7 },
          { id: 'c8', content: '片段8', score: 0.7 },
          { id: 'c9', content: '片段9', score: 0.7 },
        ]);
      },
    };
    const output = await retrieveContractKnowledge({
      knowledge: knowledge(),
      groups,
      contractText: longContract,
      platform: platformManaged,
      client,
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(output.status.available).toBe(true);
    expect(output.status.retrievedChunks).toBe(output.chunks.length);
    expect(output.chunks.length).toBeGreaterThan(0);
    for (const chunk of output.chunks) {
      expect(chunk.quote.length).toBeLessThanOrEqual(MAX_KNOWLEDGE_QUOTE_CHARS);
      expect(chunk.documentName).toBe('公司合同管理办法.pdf');
      expect(chunk.datasetId).toBe('ds_contract_business');
      expect(chunk.quote).not.toContain('低于阈值');
    }
    for (const list of Object.values(output.chunksByGroup)) {
      expect(list.length).toBeLessThanOrEqual(5);
    }
    expect(output.status.datasets.map((d) => d.name)).toEqual(['合同商务', '制度']);
    expect(output.status.missingDatasetCount).toBe(1);
    expect(output.status.datasetIdsEmptySemantics).toBe('none');
  });

  it('retries once on transient failure; auth failures do not retry and degrade to auth_required; all fail -> retrieval_failed', async () => {
    let attempts = 0;
    const flaky: KnowledgeRetrieveClient = {
      retrieve: async () => {
        attempts++;
        if (attempts === 1) {
          const error = Object.assign(new Error('HTTP 500'), { status: 500 });
          throw error;
        }
        return okResult([{ id: 'c1', content: '重试成功片段', score: 0.9 }]);
      },
    };
    const retried = await retrieveContractKnowledge({
      knowledge: knowledge(),
      groups: [groups[0]!],
      contractText: longContract,
      platform: platformManaged,
      client: flaky,
      retryDelayMs: 0,
      sleep: async () => undefined,
    });
    expect(attempts).toBe(2);
    expect(retried.status.available).toBe(true);
    expect(retried.chunks.some((chunk) => chunk.quote.includes('重试成功片段'))).toBe(true);

    let authCalls = 0;
    const denied: KnowledgeRetrieveClient = {
      retrieve: async () => {
        authCalls++;
        throw Object.assign(new Error('unauthorized'), { status: 401 });
      },
    };
    const authOut = await retrieveContractKnowledge({
      knowledge: knowledge(),
      groups: [groups[0]!],
      contractText: longContract,
      platform: platformManaged,
      client: denied,
      retryDelayMs: 0,
      sleep: async () => undefined,
    });
    expect(authCalls).toBe(1);
    expect(authOut.degradedReason).toBe('auth_required');
    expect(authOut.chunks).toEqual([]);

    const failing: KnowledgeRetrieveClient = {
      retrieve: async () => { throw Object.assign(new Error('HTTP 500'), { status: 500 }); },
    };
    const failed = await retrieveContractKnowledge({
      knowledge: knowledge(),
      groups: [groups[0]!],
      contractText: longContract,
      platform: platformManaged,
      client: failing,
      retryDelayMs: 0,
      sleep: async () => undefined,
    });
    expect(failed.degradedReason).toBe('retrieval_failed');
    expect(failed.status.available).toBe(false);
    expect(failed.chunks).toEqual([]);
  });
});
