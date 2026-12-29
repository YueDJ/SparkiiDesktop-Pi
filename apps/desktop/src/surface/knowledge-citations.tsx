import { useId, useState } from 'react';
import { ChatMessage, Markdown } from '@sparkii/ui';
import type { CustomSessionEntry } from './contract.js';

export const KNOWLEDGE_TURN = 'knowledge_turn';
export const RAG_REFUSE_TEXT = '知识库没有相关内容，我无法回答。';

/** 来源不超过 3 条时直接展示；长列表默认折叠，避免把回答正文挤出整屏。 */
const SOURCE_COLLAPSE_THRESHOLD = 3;

export type KnowledgeCitation = {
  index: number;
  documentId: string;
  documentName: string;
  datasetId: string;
  /** 落盘已剥离正文（设计 v1.2 §4.3）；历史 JSONL 里可能还有。 */
  snippet?: string;
  /** 出处归属的后端；缺省 = `sparkiirag`（历史 JSONL 没有这个字段）。 */
  backend?: 'sparkiirag' | 'sparkiionto';
};

export type KnowledgeTurnData = {
  refused?: boolean;
  text?: string;
  documents: Array<{ documentId: string; documentName: string; datasetId: string; backend?: 'sparkiirag' | 'sparkiionto' }>;
  citations: KnowledgeCitation[];
};

function backendTag(rec: Record<string, unknown>): { backend?: 'sparkiirag' | 'sparkiionto' } {
  return rec.backend === 'sparkiirag' || rec.backend === 'sparkiionto' ? { backend: rec.backend } : {};
}

function asDoc(item: unknown): KnowledgeTurnData['documents'][number] | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  return {
    documentId: String(rec.documentId ?? ''),
    documentName: String(rec.documentName ?? ''),
    datasetId: String(rec.datasetId ?? ''),
    ...backendTag(rec),
  };
}

function asCitation(item: unknown, fallbackIndex: number): KnowledgeCitation | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  const documentId = String(rec.documentId ?? '');
  const documentName = String(rec.documentName ?? '');
  if (!documentId && !documentName) return null;
  const index = typeof rec.index === 'number' && rec.index > 0 ? rec.index : fallbackIndex;
  return {
    index,
    documentId,
    documentName,
    datasetId: String(rec.datasetId ?? ''),
    ...(typeof rec.snippet === 'string' && rec.snippet ? { snippet: rec.snippet } : {}),
    ...backendTag(rec),
  };
}

export function parseKnowledgeTurn(entry: CustomSessionEntry): KnowledgeTurnData | null {
  if (entry.customType !== KNOWLEDGE_TURN) return null;
  const documents = Array.isArray(entry.data.documents)
    ? entry.data.documents.flatMap((item) => {
      const doc = asDoc(item);
      return doc ? [doc] : [];
    })
    : [];
  const citations = Array.isArray(entry.data.citations)
    ? entry.data.citations.flatMap((item, i) => {
      const citation = asCitation(item, i + 1);
      return citation ? [citation] : [];
    })
    : [];
  return {
    refused: entry.data.refused === true,
    text: typeof entry.data.text === 'string' ? entry.data.text : undefined,
    documents,
    citations,
  };
}

export function KnowledgeAnswerBubble(props: {
  text: string;
  thinking?: string;
  streaming?: boolean;
  documents: KnowledgeTurnData['documents'];
  citations?: KnowledgeCitation[];
  openState?: { docKey: string; status: 'loading' | 'ok' | 'error'; message?: string } | null;
  onOpenDocument?(doc: KnowledgeTurnData['documents'][number]): void;
}) {
  const { text, thinking, streaming, documents, citations, openState, onOpenDocument } = props;
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  // 会话已剥离正文：恢复时明说「命中 N 段、正文需在线重取」，不静默空白。
  const bodyMissing = Boolean(citations?.length) && citations!.every((citation) => !citation.snippet);
  const sources = citations && citations.length > 0
    ? citations.map((c) => ({
      key: `${c.index}:${c.datasetId}:${c.documentId}`,
      label: `[${c.index}] ${c.documentName}`,
      title: c.snippet || undefined,
      doc: {
        documentId: c.documentId,
        documentName: c.documentName,
        datasetId: c.datasetId,
        ...(c.backend ? { backend: c.backend } : {}),
      },
    }))
    : documents.map((doc) => ({
      key: `${doc.datasetId}:${doc.documentId}`,
      label: doc.documentName,
      title: undefined as string | undefined,
      doc: doc,
    }));
  const collapsible = sources.length > SOURCE_COLLAPSE_THRESHOLD;
  const listVisible = !collapsible || expanded;
  return (
    <ChatMessage role="assistant" text={text} thinking={thinking} streaming={streaming}>
      <Markdown text={text} />
      {sources.length > 0 ? (
        <>
          <hr className="knowledge-source-divider" />
          {bodyMissing && (
            <p className="knowledge-source-note" data-testid="knowledge-body-online">
              命中 {citations!.length} 段 · 正文需在线重取
            </p>
          )}
          {collapsible && (
            <button
              type="button"
              className="knowledge-sources-toggle"
              data-testid="knowledge-sources-toggle"
              aria-expanded={expanded}
              aria-controls={listId}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? '收起来源' : `查看全部 ${sources.length} 条来源`}
            </button>
          )}
          <div
            id={listId}
            className={`knowledge-sources${collapsible && expanded ? ' is-expanded' : ''}`}
            data-testid="knowledge-sources-list"
            role="group"
            aria-label="回答来源"
            hidden={!listVisible}
          >
            {listVisible && sources.map((source) => {
              const docKey = `${source.doc.backend ?? 'sparkiirag'}:${source.doc.datasetId}:${source.doc.documentId}`;
              const loading = openState?.status === 'loading' && openState.docKey === docKey;
              return (
                <button
                  key={source.key}
                  type="button"
                  className="knowledge-source-btn"
                  data-testid="knowledge-source"
                  title={source.title}
                  disabled={loading}
                  onClick={() => onOpenDocument?.(source.doc)}
                >
                  {source.label}{loading ? ' · 正在打开…' : ''}
                </button>
              );
            })}
          </div>
          {openState?.status === 'error' && (
            <p className="knowledge-source-error" role="alert" data-testid="knowledge-open-error">
              打开原文失败：{openState.message || '未知错误'}
            </p>
          )}
          {openState?.status === 'ok' && (
            <p className="knowledge-source-ok" role="status" data-testid="knowledge-open-ok">
              已打开原文
            </p>
          )}
        </>
      ) : null}
    </ChatMessage>
  );
}
