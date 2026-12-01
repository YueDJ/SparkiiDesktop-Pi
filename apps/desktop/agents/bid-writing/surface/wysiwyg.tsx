/**
 * WYSIWYG manuscript editor (product §8.1 / I8, tech design T4).
 *
 * Markdown stays the authoritative underlying format. The rendered view is
 * read-only; clicking anywhere in the body switches the whole chapter to a
 * Markdown textarea. The checkmark in the top-right bar saves through the
 * caller (single-chapter saveChapter + version snapshot) and returns to the
 * rendered view. No per-block inline textarea and no mode tabs.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';
import { parseBlocks, type Block } from './block-merge.js';
import { stripRepeatedChapterHeading } from './chapter-heads.js';

function api(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

interface VisibleImageProps {
  src: string;
  alt: string;
  sessionId: string | null;
  onEdit: (src: string) => void;
  onEditStart: () => void;
}

/** Render a workspace image as a visible block by loading bytes via P1 read. */
function VisibleImage({ src, alt, sessionId, onEdit, onEditStart }: VisibleImageProps) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    if (!sessionId || !src || /^https?:/i.test(src)) { setUrl(null); return; }
    // Figure refs are stored as `figures/<name>.png` inside the manuscript MD;
    // the actual bytes live in `output/figures/` (same mapping used by the
    // compiler in ipc.ts). Resolve both shapes so the visible block loads.
    const clean = src.replace(/^\.\//, '');
    const workspacePath = clean.startsWith('figures/')
      ? `output/${clean}`
      : `output/manuscript/${clean}`;
    const readBytes = api().workspaceReadBytes;
    if (typeof readBytes !== 'function') return;
    // Figures live in the fixed workspace, so load bytes through the fenced P1
    // workspace IPC (workspace-relative path). `readDocumentBytes` requires an
    // absolute/granted path and would deny a relative path (architect review 2).
    void Promise.resolve(readBytes({ sessionId, path: workspacePath })).then((r: any) => {
      if (cancelled || !r?.ok || typeof r.bytesBase64 !== 'string') return;
      const bin = atob(r.bytesBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'image/png' });
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => {});
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [src, sessionId]);
  const startEdit = (event: { stopPropagation(): void }) => {
    event.stopPropagation(); // figure editing must not switch the chapter to source mode
    onEditStart();
    onEdit(src);
  };
  return (
    <span className="bw-fig" title="点击编辑图表源">
      {url ? <img src={url} alt={alt} className="bw-fig-img" onClick={startEdit} /> : <span className="bw-fig-ph" onClick={startEdit}>[图：{alt}]（点击编辑）</span>}
      <button className="bw-fig-edit" onClick={startEdit}>编辑图源</button>
    </span>
  );
}

/**
 * A chapter boundary inside one markdown file. Rendered as a read-only head —
 * DOM only, never written back to markdown and never part of the export.
 */
export interface ReadonlyChapterHead {
  chapterId: string;
  title: string;
  /** Block id where this chapter begins; undefined = the top of the file. */
  blockId?: string;
  /** 1 = 第一章/第二章, 2 = 2.1, 3 = 3.1.4 … */
  level: number;
}

/**
 * One markdown file of the read-only whole-manuscript view. Chapters that share
 * a file are rendered once with their heads in place — reading the same file
 * once per chapter used to print the whole chapter N times.
 */
export interface ReadonlyChapter {
  /** First chapter bound to this file; block clicks edit through it. */
  chapterId: string;
  markdown: string;
  /** Chapter starts inside this file, in outline order. */
  heads: ReadonlyChapterHead[];
}

export interface WysiwygScrollTarget {
  /** Landing point: that chapter's head (DOM-only, never written to markdown). */
  chapterId: string;
  nonce: number;
}

export interface WysiwygProps {
  /** Current single-chapter source (used while editing). */
  value: string;
  sessionId: string | null;
  /** True while the chapter source differs from the file on disk. */
  dirty?: boolean;
  onChange: (next: string) => void;
  /** Checkmark action: caller saves the single chapter and snapshots it. */
  onSave?: () => void | Promise<void>;
  onEditFigure: (src: string) => void;
  placeholder?: string;
  /** All chapter sources for the read-only view; editing stays single-chapter. */
  chapters?: ReadonlyChapter[];
  /** null = full read-only view; a chapter id = that chapter in source mode. */
  editingChapterId?: string | null;
  onEditChapter?: (chapterId: string) => void;
  /**
   * Chapter to edit when the click lands on the body's blank area (not on a
   * block): the focused/active chapter — never "whichever chapter renders first".
   */
  fallbackEditId?: string | null;
  scrollTarget?: WysiwygScrollTarget;
}

export default function WysiwygEditor({
  value, sessionId, dirty, onChange, onSave, onEditFigure, placeholder,
  chapters, editingChapterId, onEditChapter, fallbackEditId, scrollTarget,
}: WysiwygProps) {
  const [localEditing, setLocalEditing] = useState(false);
  // Chapter head the user just jumped to — highlighted briefly so the landing
  // point is recognisably a chapter start rather than "nothing happened".
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const controlled = editingChapterId !== undefined;
  const editing = controlled ? Boolean(editingChapterId) : localEditing;
  const blocks: Block[] = useMemo(() => {
    const parsed = parseBlocks(value);
    return parsed.length ? parsed : [{ id: 'blk-1', content: value }];
  }, [value]);

  const chapterBlocks = useMemo(
    () => (chapters ?? []).map((doc) => {
      const parsed = parseBlocks(doc.markdown);
      return { doc, blocks: parsed.length ? parsed : [{ id: 'blk-1', content: doc.markdown }] as Block[] };
    }),
    [chapters],
  );

  useEffect(() => {
    const root = bodyRef.current;
    if (!scrollTarget || editing || !root) return;
    // Land on the chapter head, not on "whichever block happens to be first":
    // that is what makes the jump read as "this is where the chapter opens".
    const head = Array.from(root.querySelectorAll('[data-chapter-head]')).find(
      (node) => node.getAttribute('data-chapter-head') === scrollTarget.chapterId,
    ) as HTMLElement | undefined;
    if (head && typeof head.scrollIntoView === 'function') head.scrollIntoView({ block: 'start' });
    setHighlightId(head ? scrollTarget.chapterId : null);
    const timer = setTimeout(() => setHighlightId(null), 1600);
    return () => clearTimeout(timer);
  }, [scrollTarget, editing, chapterBlocks]);

  const beginEdit = (chapterId?: string) => {
    if (controlled) onEditChapter?.(chapterId ?? fallbackEditId ?? '');
    else setLocalEditing(true);
  };

  const handleSave = async () => {
    try { await onSave?.(); } finally { if (!controlled) setLocalEditing(false); }
  };

  const renderBlock = (b: Block, chapterId?: string, head?: ReadonlyChapterHead | null) => {
    // The head already shows the chapter title; drop the markdown heading that
    // repeats it so "5.2 总体架构" is not printed twice in a row.
    const body = head ? stripRepeatedChapterHeading(b.content, head.title) : b.content;
    return (
      <div
        key={chapterId ? `${chapterId}::${b.id}` : b.id}
        className="bw-block"
        data-block-id={b.id}
        data-chapter-id={chapterId}
        data-anchor={chapterId ? `${chapterId}::${b.id}` : undefined}
        onClick={chapterId ? (event) => { event.stopPropagation(); beginEdit(chapterId); } : undefined}
      >
        <div className="bw-block-view">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              img: ({ src, alt }) => (
                <VisibleImage
                  src={String(src ?? '')}
                  alt={String(alt ?? '图')}
                  sessionId={sessionId}
                  onEditStart={() => beginEdit(chapterId)}
                  onEdit={onEditFigure}
                />
              ),
            }}
          >
            {body}
          </ReactMarkdown>
        </div>
      </div>
    );
  };

  const renderChapterHead = (head: ReadonlyChapterHead) => {
    const Heading = (head.level === 1 ? 'h2' : 'h3') as 'h2';
    const className = `bw-chapter-head${highlightId === head.chapterId ? ' bw-jump-flash' : ''}`;
    return (
      <div
        key={`head::${head.chapterId}`}
        className={className}
        data-chapter-head={head.chapterId}
        data-chapter-level={head.level}
        data-chapter-id={head.chapterId}
      >
        <div className="bw-chapter-rule" aria-hidden="true" />
        <div className="bw-chapter-headline">
          <span className="bw-chapter-index">{head.level === 1 ? `第 ${head.chapterId} 章` : head.chapterId}</span>
          <Heading className="bw-chapter-title">{head.title}</Heading>
        </div>
      </div>
    );
  };

  /**
   * One markdown file: heads anchored on their `blockId`, blocks rendered once.
   * Heads whose blockId no longer exists (stale project.json) fall back to the
   * top of the file so a chapter is never silently dropped from the view.
   */
  const renderDoc = (doc: ReadonlyChapter, blocks: Block[]) => {
    const blockIds = new Set(blocks.map((block) => block.id));
    const atTop: ReadonlyChapterHead[] = [];
    const byBlock = new Map<string, ReadonlyChapterHead[]>();
    for (const head of doc.heads) {
      if (head.blockId && blockIds.has(head.blockId)) {
        const list = byBlock.get(head.blockId) ?? [];
        list.push(head);
        byBlock.set(head.blockId, list);
      } else {
        atTop.push(head);
      }
    }
    const nodes: ReactNode[] = [];
    let freshHead: ReadonlyChapterHead | null = null;
    for (const head of atTop) {
      nodes.push(renderChapterHead(head));
      freshHead = head;
    }
    for (const block of blocks) {
      for (const head of byBlock.get(block.id) ?? []) {
        nodes.push(renderChapterHead(head));
        freshHead = head;
      }
      nodes.push(renderBlock(block, doc.chapterId, freshHead));
      freshHead = null;
    }
    return nodes;
  };

  return (
    <div className="bw-wysiwyg">
      <div className="bw-wysiwyg-bar">
        <span className="bw-wysiwyg-hint">{editing ? '编辑整章 Markdown' : '点击正文进入源码编辑'}</span>
        {editing && (
          <>
            {dirty && <span className="bw-dirty-chip">未保存</span>}
            <button type="button" className="bw-save-check" title="保存并返回渲染态" aria-label="保存并返回渲染态" onClick={() => void handleSave()}>✓</button>
          </>
        )}
      </div>
      {editing ? (
        <textarea
          className="bw-editor"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoFocus
        />
      ) : (
        <div
          className="bw-wysiwyg-body"
          ref={bodyRef}
          onClick={(event) => {
            const fromBlock = (event.target as HTMLElement).closest('[data-chapter-id]');
            // Blank area = the chapter the user is currently looking at.
            beginEdit(fromBlock?.getAttribute('data-chapter-id') ?? fallbackEditId ?? undefined);
          }}
        >
          {chapterBlocks.length > 0
            ? chapterBlocks.flatMap(({ doc, blocks: docBlocks }) => renderDoc(doc, docBlocks))
            : (value.trim() === '' ? <div className="bw-hint">{placeholder}</div> : blocks.map((b) => renderBlock(b)))}
        </div>
      )}
    </div>
  );
}
