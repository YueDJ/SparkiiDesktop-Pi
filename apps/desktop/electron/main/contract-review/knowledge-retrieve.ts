/**
 * 企业知识检索（SparkiiRAG；spec §4.8 / A5 / 冻结 6）。
 *
 * - 只使用 pin 配置 knowledge.datasetIds / datasets / missingDatasetCount / topK /
 *   similarityThreshold；dataset_ids=[] 不检索、绝不退化为全部库；
 * - query 由规则标题+checkpoints（≤200 字）+合同类型+相关条款节选构造，每次请求
 *   **≤400 字**，不上传整份合同；
 * - 只经平台票/同源 SparkiiRAG 连接；非托管/离线/无票/空绑定/missing 跳过并标状态，
 *   不伪造引用；不阻断其它审查步骤；
 * - 可配置 gate（enabled=false 或 env SPARKII_CONTRACT_KNOWLEDGE_DISABLED=1 → local-only）；
 * - manifest knowledge.backend 保持 bm25 不改（仅 legacy 用）。
 */
import { SparkiiRagClient, type RetrievalResult, type SparkiiRagRetrieveInput } from '@sparkii/connectors';
import type { KnowledgeStatus } from '../../../shared/contract-review/domain.js';
import type { NormalizedKnowledge } from '../../../shared/contract-review/types-config.js';

export const MAX_KNOWLEDGE_QUERY_CHARS = 400;
export const MAX_KNOWLEDGE_QUOTE_CHARS = 600;
export const MAX_KNOWLEDGE_RULES_CHARS = 200;
export const DEFAULT_KNOWLEDGE_TOP_K = 8;
export const DEFAULT_KNOWLEDGE_CONCURRENCY = 4;
export const DEFAULT_KNOWLEDGE_GROUP_TIMEOUT_MS = 20_000;
export const DEFAULT_CHUNKS_PER_GROUP = 5;

export interface KnowledgeChunk {
  refId: string;
  chunkId: string;
  documentId: string;
  documentName: string;
  datasetId: string;
  quote: string;
  score?: number;
}

export interface KnowledgeRuleQueryInput {
  title: string;
  checkpoints: readonly string[];
}

export interface KnowledgeGroupInput {
  groupId: string;
  title: string;
  rules: readonly KnowledgeRuleQueryInput[];
}

export interface BuildKnowledgeQueriesArgs {
  groups: readonly KnowledgeGroupInput[];
  contractText: string;
  contractType?: string;
  clauses?: readonly { clauseNo?: string; text: string }[];
  maxQueriesPerGroup?: number;
}

export interface GroupKnowledgeQuery {
  groupId: string;
  query: string;
}

function clipChars(text: string, max: number): string {
  if (max <= 0) return '';
  return text.length <= max ? text : text.slice(0, max);
}

function collectKeywords(rules: readonly KnowledgeRuleQueryInput[]): string[] {
  const keywords: string[] = [];
  for (const rule of rules) {
    const title = rule.title.trim();
    if (title.length >= 2) keywords.push(title);
    for (const cp of rule.checkpoints) {
      for (const piece of cp.split(/[，。；：、,.;:\s]{1,}/u)) {
        const trimmed = piece.trim();
        if (trimmed.length >= 2 && trimmed.length <= 24 && !keywords.includes(trimmed)) keywords.push(trimmed);
      }
    }
  }
  return keywords;
}

function selectClauseExcerpt(
  groups: readonly KnowledgeGroupInput[],
  contractText: string,
  clauses: readonly { clauseNo?: string; text: string }[] | undefined,
  maxChars: number,
): string {
  if (maxChars <= 0) return '';
  const keywords = collectKeywords(groups.flatMap((group) => group.rules));
  const candidates = clauses && clauses.length > 0
    ? clauses.map((clause) => clause.text)
    : contractText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const scored = candidates.map((text) => {
    let score = 0;
    for (const keyword of keywords) {
      if (keyword && text.includes(keyword)) score += 1;
    }
    return { text, score };
  });
  const relevant = scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score);
  let excerpt = '';
  const pool = relevant.length > 0 ? relevant.map((item) => item.text) : candidates.slice(0, 3);
  for (const text of pool) {
    if (excerpt.length >= maxChars) break;
    const remaining = maxChars - excerpt.length;
    const piece = clipChars(text.replace(/\s+/g, ' ').trim(), remaining);
    if (!piece) continue;
    excerpt = excerpt ? `${excerpt} ${piece}` : piece;
  }
  if (!excerpt) excerpt = clipChars(contractText.replace(/\s+/g, ' ').trim(), Math.min(maxChars, 120));
  return clipChars(excerpt, maxChars);
}

/**
 * 构造每组最多 2 条 query；每条最终严格 ≤400 字；
 * 规则部分 ≤200 字，条款节选受总上限约束。
 */
export function buildGroupKnowledgeQueries(args: BuildKnowledgeQueriesArgs): GroupKnowledgeQuery[] {
  const maxPerGroup = Math.max(1, Math.min(2, args.maxQueriesPerGroup ?? 2));
  const out: GroupKnowledgeQuery[] = [];
  for (const group of args.groups) {
    const ruleCount = Math.max(1, group.rules.length);
    const chunks: KnowledgeRuleQueryInput[][] = [];
    if (maxPerGroup === 1 || ruleCount === 1) {
      chunks.push([...group.rules]);
    } else {
      const half = Math.ceil(ruleCount / 2);
      chunks.push(group.rules.slice(0, half));
      chunks.push(group.rules.slice(half));
    }
    const seen = new Set<string>();
    for (const rules of chunks) {
      if (rules.length === 0) continue;
      const title = clipChars(rules.map((rule) => rule.title.trim()).filter(Boolean).join(' '), 120);
      const checkpointsText = clipChars(
        rules.flatMap((rule) => rule.checkpoints).map((cp) => cp.trim()).filter(Boolean).join(' '),
        MAX_KNOWLEDGE_RULES_CHARS,
      );
      const fixedHead = [title, checkpointsText, args.contractType ?? ''].filter(Boolean).join(' ');
      const remainingForExcerpt = Math.max(0, MAX_KNOWLEDGE_QUERY_CHARS - fixedHead.length - 1);
      const excerpt = selectClauseExcerpt(
        [{ groupId: group.groupId, title: group.title, rules }],
        args.contractText,
        args.clauses,
        remainingForExcerpt,
      );
      const query = clipChars([fixedHead, excerpt].filter(Boolean).join(' '), MAX_KNOWLEDGE_QUERY_CHARS);
      if (!query || seen.has(query)) continue;
      seen.add(query);
      out.push({ groupId: group.groupId, query });
    }
  }
  return out;
}

export interface KnowledgePlatformConnector {
  managedByPlatform(): boolean;
  knowledgeConnection(): { baseUrl: string; credential: string } | null;
  ticket?(): string | null;
}

export interface KnowledgeRetrieveClient {
  retrieve(input: SparkiiRagRetrieveInput): Promise<RetrievalResult>;
}

export interface RetrieveContractKnowledgeArgs {
  knowledge: NormalizedKnowledge;
  groups: readonly KnowledgeGroupInput[];
  contractText: string;
  clauses?: readonly { clauseNo?: string; text: string }[];
  contractType?: string;
  platform: KnowledgePlatformConnector;
  clientVersion?: string;
  /** 可配置 gate：false → local-only（不调 retrieval）；默认读 env SPARKII_CONTRACT_KNOWLEDGE_DISABLED */
  enabled?: boolean;
  /** 测试注入 mock 客户端（跳过平台连接与真实网络） */
  client?: KnowledgeRetrieveClient;
  fetchImpl?: typeof fetch;
  concurrency?: number;
  groupTimeoutMs?: number;
  perQueryTimeoutMs?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  maxQueriesPerGroup?: number;
  maxChunksPerGroup?: number;
  now?: () => number;
}

export interface RetrieveContractKnowledgeOutput {
  chunksByGroup: Record<string, KnowledgeChunk[]>;
  chunks: KnowledgeChunk[];
  queries: GroupKnowledgeQuery[];
  status: KnowledgeStatus;
  degradedReason?: KnowledgeStatus['degradedReason'];
}

export function isContractKnowledgeEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const raw = process.env.SPARKII_CONTRACT_KNOWLEDGE_DISABLED;
  return !(raw === '1' || raw === 'true');
}

export function baseKnowledgeStatus(knowledge: NormalizedKnowledge): KnowledgeStatus {
  const datasetIds = Array.isArray(knowledge.datasetIds) ? [...knowledge.datasetIds] : [];
  const datasets = Array.isArray(knowledge.datasets)
    ? knowledge.datasets.map((dataset) => ({ ...dataset }))
    : [];
  const missingDatasetCount = typeof knowledge.missingDatasetCount === 'number' ? knowledge.missingDatasetCount : 0;
  const topK = Number.isFinite(knowledge.topK) ? Math.max(1, Math.min(20, Math.floor(knowledge.topK))) : DEFAULT_KNOWLEDGE_TOP_K;
  const threshold = Number.isFinite(knowledge.similarityThreshold)
    ? Math.max(0.4, Math.min(0.75, knowledge.similarityThreshold))
    : 0.55;
  return {
    configured: datasetIds.length > 0 || datasets.length > 0 || missingDatasetCount > 0,
    available: false,
    datasetIds,
    datasets,
    missingDatasetCount,
    datasetIdsEmptySemantics: 'none',
    topK,
    similarityThreshold: threshold,
    retrievedChunks: 0,
  };
}

function mapChunks(
  result: RetrievalResult,
  threshold: number,
  refs: Map<string, KnowledgeChunk>,
): KnowledgeChunk[] {
  const out: KnowledgeChunk[] = [];
  for (const chunk of result.chunks ?? []) {
    if (typeof chunk.similarity === 'number' && chunk.similarity < threshold) continue;
    const quote = clipChars(String(chunk.content ?? '').trim(), MAX_KNOWLEDGE_QUOTE_CHARS);
    const key = `${chunk.datasetId}|${chunk.documentId}|${quote}`;
    let mapped = refs.get(key);
    if (!mapped) {
      mapped = {
        refId: `k${refs.size + 1}`,
        chunkId: chunk.id,
        documentId: chunk.documentId,
        documentName: chunk.documentName,
        datasetId: chunk.datasetId,
        quote,
        ...(typeof chunk.similarity === 'number' ? { score: chunk.similarity } : {}),
      };
      refs.set(key, mapped);
    }
    out.push(mapped);
  }
  return out;
}

function isAuthError(error: unknown): boolean {
  const rec = error as { status?: number; remoteCode?: number; code?: string } | null;
  if (!rec) return false;
  if (rec.status === 401 || rec.status === 403) return true;
  if (rec.remoteCode === 401 || rec.remoteCode === 112 || rec.remoteCode === 403) return true;
  return rec.code === 'CONNECTOR_DENIED';
}

function isRetryable(error: unknown): boolean {
  if (isAuthError(error)) return false;
  return true;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      await worker(items[index]!);
    }
  });
  await Promise.all(runners);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error('knowledge retrieval timeout')), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolvePromise(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function retrieveContractKnowledge(
  args: RetrieveContractKnowledgeArgs,
): Promise<RetrieveContractKnowledgeOutput> {
  const status = baseKnowledgeStatus(args.knowledge);
  const chunksByGroup: Record<string, KnowledgeChunk[]> = {};
  for (const group of args.groups) chunksByGroup[group.groupId] = [];
  const empty = (degradedReason: KnowledgeStatus['degradedReason']): RetrieveContractKnowledgeOutput => {
    status.available = false;
    status.retrievedChunks = 0;
    status.degradedReason = degradedReason;
    return {
      chunksByGroup,
      chunks: [],
      queries: [],
      status,
      ...(degradedReason ? { degradedReason } : {}),
    };
  };

  if (!isContractKnowledgeEnabled(args.enabled)) {
    return empty('not_configured');
  }
  if (status.datasetIds.length === 0) {
    return empty(status.missingDatasetCount > 0 ? 'no_accessible_dataset' : 'no_binding');
  }

  // 平台连接/离线优先于测试注入客户端：非托管/无票一律 local-only 降级，不伪造检索。
  if (!args.platform.managedByPlatform()) {
    return empty('offline');
  }
  const connection = args.platform.knowledgeConnection();
  if (!connection || !connection.credential) {
    return empty('auth_required');
  }
  const client: KnowledgeRetrieveClient = args.client ?? (new SparkiiRagClient({
    baseUrl: connection.baseUrl,
    apiKey: connection.credential,
    ...(args.fetchImpl ? { fetch: args.fetchImpl } : {}),
    ...(args.perQueryTimeoutMs ? { timeoutMs: args.perQueryTimeoutMs } : {}),
    ...(args.clientVersion ? { clientVersion: args.clientVersion } : {}),
  }) as unknown as KnowledgeRetrieveClient);

  const queries = buildGroupKnowledgeQueries({
    groups: args.groups,
    contractText: args.contractText,
    ...(args.clauses ? { clauses: args.clauses } : {}),
    ...(args.contractType ? { contractType: args.contractType } : {}),
    ...(args.maxQueriesPerGroup !== undefined ? { maxQueriesPerGroup: args.maxQueriesPerGroup } : {}),
  });
  if (queries.length === 0) {
    status.available = true;
    return { chunksByGroup, chunks: [], queries, status };
  }

  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const retryDelayMs = args.retryDelayMs ?? 100;
  const refs = new Map<string, KnowledgeChunk>();
  const uniqueQueries = new Map<string, GroupKnowledgeQuery[]>();
  for (const query of queries) {
    const list = uniqueQueries.get(query.query) ?? [];
    list.push(query);
    uniqueQueries.set(query.query, list);
  }

  let authFailed = false;
  let anySuccess = false;
  let anyFailed = false;
  const datasetIds = status.datasetIds;
  const threshold = status.similarityThreshold;
  const topK = status.topK;

  const executeOne = async (entry: { query: string; groups: GroupKnowledgeQuery[] }): Promise<void> => {
    let result: RetrievalResult | null = null;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const call = client!.retrieve({
          question: entry.query,
          datasetIds,
          similarityThreshold: threshold,
          vectorSimilarityWeight: 0.3,
          topK,
        });
        const timeoutMs = args.groupTimeoutMs ?? DEFAULT_KNOWLEDGE_GROUP_TIMEOUT_MS;
        result = await withTimeout(call, timeoutMs);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (!isRetryable(error)) {
          if (isAuthError(error)) authFailed = true;
          break;
        }
        if (attempt === 0 && retryDelayMs > 0) await sleep(retryDelayMs);
      }
    }
    if (!result) {
      anyFailed = true;
      void lastError;
      return;
    }
    anySuccess = true;
    const mapped = mapChunks(result, threshold, refs);
    for (const group of entry.groups) {
      const list = chunksByGroup[group.groupId] ?? [];
      for (const chunk of mapped) {
        if (list.length >= (args.maxChunksPerGroup ?? DEFAULT_CHUNKS_PER_GROUP)) break;
        if (!list.some((item) => item.refId === chunk.refId)) list.push(chunk);
      }
      chunksByGroup[group.groupId] = list;
    }
  };

  const queryEntries = [...uniqueQueries.entries()].map(([query, groups]) => ({ query, groups }));
  await runWithConcurrency(queryEntries, args.concurrency ?? DEFAULT_KNOWLEDGE_CONCURRENCY, async (entry) => {
    if (authFailed) return;
    if (anyFailed && !anySuccess && authFailed) return;
    await executeOne(entry);
  });

  const chunks = [...refs.values()];
  status.retrievedChunks = chunks.length;
  if (anySuccess) {
    status.available = true;
    return { chunksByGroup, chunks, queries, status };
  }
  const degradedReason: KnowledgeStatus['degradedReason'] = authFailed ? 'auth_required' : 'retrieval_failed';
  status.available = false;
  status.degradedReason = degradedReason;
  return { chunksByGroup, chunks, queries, status, degradedReason };
}
