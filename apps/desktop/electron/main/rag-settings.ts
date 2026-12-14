import { loadSettings, updateSettings, type AppSettings } from './settings.js';

export const DEFAULT_RAG_BASE_URL = 'http://127.0.0.1:9380';

export type AgentKnowledgeBinding = {
  agentId: string;
  defaultDatasetId: string;
};

export type RagSettings = {
  baseUrl: string;
  similarityThreshold: number;
  vectorSimilarityWeight: number;
  bindings: AgentKnowledgeBinding[];
};

export type KnowledgeSelection =
  | { mode: 'ids'; datasetIds: string[] }
  | { mode: 'all' };

export type ProfileKnowledge = {
  enabled: boolean;
  backend: 'bm25' | 'sparkiirag';
  picker: 'hidden' | 'session';
};

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asBindings(value: unknown): AgentKnowledgeBinding[] {
  if (!Array.isArray(value)) return [];
  const out: AgentKnowledgeBinding[] = [];
  for (const item of value) {
    const rec = (item ?? {}) as Record<string, unknown>;
    if (typeof rec.agentId !== 'string' || typeof rec.defaultDatasetId !== 'string') continue;
    if (!rec.agentId || !rec.defaultDatasetId) continue;
    out.push({ agentId: rec.agentId, defaultDatasetId: rec.defaultDatasetId });
  }
  return out;
}

export function ragFromSettings(s: AppSettings): RagSettings {
  const rag = s.rag ?? {};
  const baseUrl = typeof rag.baseUrl === 'string' && rag.baseUrl.trim()
    ? rag.baseUrl.replace(/\/+$/, '')
    : DEFAULT_RAG_BASE_URL;
  return {
    baseUrl,
    similarityThreshold: asNumber(rag.similarityThreshold, 0.2),
    vectorSimilarityWeight: asNumber(rag.vectorSimilarityWeight, 0.3),
    bindings: asBindings(rag.bindings),
  };
}

export function knowledgeFromManifest(manifest: unknown): ProfileKnowledge {
  const knowledge = (manifest as { knowledge?: Record<string, unknown> } | undefined)?.knowledge;
  // 两分支：`bm25`（本地语料）与 `sparkiirag`（远端）；`sparkiionto` 已移出 `knowledge.search`。
  const backend = knowledge?.backend;
  return {
    enabled: knowledge?.enabled === true,
    backend: backend === 'sparkiirag' ? 'sparkiirag' : 'bm25',
    picker: knowledge?.picker === 'session' ? 'session' : 'hidden',
  };
}

/**
 * P07：默认库 id 不在平台当前下发列表里时清掉该绑定，合法绑定原样保留。
 * 读-改-写走 settings 串行队列，所以清理不会覆盖并发刚保存的合法新绑定。
 */
export async function pruneStaleRagBindings(
  dataDir: string,
  datasetIds: readonly string[],
): Promise<AgentKnowledgeBinding[]> {
  const allowed = new Set(datasetIds);
  const before = ragFromSettings(await loadSettings(dataDir)).bindings;
  if (before.every((binding) => allowed.has(binding.defaultDatasetId))) return before;
  let kept = before;
  await updateSettings(dataDir, (prev) => {
    const latest = ragFromSettings(prev).bindings;
    kept = latest.filter((binding) => allowed.has(binding.defaultDatasetId));
    if (kept.length === latest.length) return prev;
    return { ...prev, rag: { ...(prev.rag ?? {}), bindings: kept } };
  });
  return kept;
}

export async function patchRagSettings(
  dataDir: string,
  partial: Partial<RagSettings>,
): Promise<RagSettings> {
  let next: RagSettings | undefined;
  await updateSettings(dataDir, (prev) => {
    const current = ragFromSettings(prev);
    next = {
      baseUrl: typeof partial.baseUrl === 'string' && partial.baseUrl.trim()
        ? partial.baseUrl.replace(/\/+$/, '')
        : current.baseUrl,
      similarityThreshold: partial.similarityThreshold ?? current.similarityThreshold,
      vectorSimilarityWeight: partial.vectorSimilarityWeight ?? current.vectorSimilarityWeight,
      bindings: partial.bindings ?? current.bindings,
    };
    return { ...prev, rag: next };
  });
  return next!;
}
