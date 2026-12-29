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
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { PipelineFigureSnapshot } from '../../../shared/artifacts/pipeline-events.js';
import { parseBlocks, type Block } from './block-merge.js';
import { stripRepeatedChapterHeading } from '../../../shared/manuscript/parse.js';
import { isPendingRef, parsePendingRef, pendingFigureFile } from '../../../shared/figures/figure-placeholder.js';
import { useArtifactVersions } from './use-artifact-versions.js';
import { usePipelineState, failedFigures } from './use-pipeline-state.js';
import { useFigureBytes } from './use-figure-bytes.js';
import { FigureView } from './figure-state-view.js';
import { collectFigureRefs, parseFigureRef, uniqueFigurePaths } from './figure-refs.js';
import {
  applyReferenceLabels,
  createReferenceLookup,
  resolveStructure,
} from '../../../shared/manuscript/resolve.js';
import { topLevelChapterNumber } from '../../../shared/manuscript/parse.js';
import {
  mergeCells,
  mergeSplitTableBlocks,
  splitTableSegments,
  type TableBlock,
} from '../../../shared/manuscript/table.js';

/**
 * `pending:` 素材占位在编辑器里的样子（P2b）。
 *
 * 真实的占位 PNG 是**导出时**才由主进程渲染进 `output/figures/pending-*.png` 的，
 * 写作阶段盘上根本没有那个文件。以前这里按普通图去 `workspaceReadBytes`，读不到就
 * 在正文里留一个断图图标——用户会以为稿子坏了。所以占位引用一律**不去请求字节**，
 * 就地画成块：
 *   - 虚线框 + 浅灰底 + A4 纵向比例（宽:高 ≈ 1:1.414），但高度封顶（不撑满编辑区）；
 *   - 三行字：素材名称 / 「素材待插入」/ 「导出后可在 Word 里双击替换」；
 *   - 右上角一个 warning 语义的小徽标「待插入」——这不是错误，不能用红色。
 *
 * 只出现在渲染态；源码态下的 `pending:` 引用一字不改（正文也不该被这里改写）。
 */
/**
 * react-markdown 会把链接目标里的非 ASCII 字符百分号转义（`pending:营业执照` →
 * `pending:%E8%90%A5…`）。展示前先还原，解不开就原样用（不抛错）。
 */
function readableRef(ref: string): string {
  try { return decodeURIComponent(ref); } catch { return ref; }
}

function PendingFigure({ src, alt }: { src: string; alt: string }) {
  // 名称为空是常见输入（`![](pending:营业执照)` / `![ ](pending:)`）：一律静默兜底成
  // 「未命名素材」，不抛错、不打 console —— 空白 alt 不该让整章预览报警。
  // 引用里如果带了名称，就放进 tooltip，不在正文里自作主张改掉它。
  const parsed = parsePendingRef(readableRef(src));
  const name = alt.trim() || '未命名素材';
  // P1b：占位也是图节点。它没有 `{{fig:}}`/字节可读，但 DOM 上必须有二维状态属性
  // （否则 `bw-fig-ph` 这类灰虚线框就是“无状态即缺陷”的反例）。
  return (
    <div
      className="bw-fig bw-fig-pending"
      role="figure"
      aria-label={`素材待插入：${name}`}
      data-pending-figure={name}
      data-figure-state="placeholder"
      data-figure-ref="resolved"
      data-figure-name={pendingFigureFile(parsed?.name ?? name).replace(/\.png$/, '')}
      data-figure-version=""
      data-figure-bytes="ready"
      title={parsed ? `素材待插入：${parsed.name}（建议：${parsed.hint}）` : '素材待插入（引用里没有写素材名称）'}
    >
      <span className="bw-fig-pending-badge">待插入</span>
      <span className="bw-fig-pending-name">{name}</span>
      <span className="bw-fig-pending-tag">素材待插入</span>
      <span className="bw-fig-pending-note">导出后可在 Word 里双击替换</span>
    </div>
  );
}

/**
 * Anchor parsing stores text before the first block anchor in `lead` (it is
 * not part of any anchor block's content). Merge it back into the first block
 * BEFORE table-fragment merging and rendering so:
 *  - the first block keeps its id (chapter heads still render first and
 *    `stripRepeatedChapterHeading` sees the leading title);
 *  - a table/caption split by the first anchor is parsed as one table.
 */
function withLeadingContent(blocks: Block[]): Block[] {
  if (blocks.length === 0) return blocks;
  const lead = blocks[0]?.lead;
  if (!lead || !lead.trim()) return blocks;
  const first = { ...blocks[0], content: `${lead}${blocks[0].content}` };
  delete first.lead;
  return [first, ...blocks.slice(1)];
}

/**
 * Shared Table IR → real HTML table. Merges render as rowSpan/colSpan (no
 * literal `<`/`^`), cell `<br>` renders as a real line break, and the wrapper
 * owns horizontal scrolling so wide tables never blow out the editor.
 */
function InlineTableCell({ text, components }: { text: string; components?: Record<string, unknown> }) {
  if (!text) return <>{''}</>;
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }: { children?: ReactNode }) => <>{children}</>,
        ...(components ?? {}),
      } as any}
    >
      {text}
    </ReactMarkdown>
  );
}

function TableView({ table, components }: { table: TableBlock; components?: Record<string, unknown> }) {
  const merged = mergeCells(table.header, table.rows);
  const [headerRow = [], ...bodyRows] = merged.rows;
  const renderRow = (row: typeof merged.rows[number], isHeader: boolean, rowKey: number): ReactNode => {
    let col = 0;
    const cells: ReactNode[] = [];
    for (const cell of row) {
      const startCol = col;
      col += cell.colSpan;
      if (!isHeader && cell.vMerge === 'continue') continue;
      const Tag = isHeader ? 'th' : 'td';
      const rowSpan = cell.vMerge === 'restart' && cell.rowSpan > 1 ? cell.rowSpan : undefined;
      const align = table.align[startCol] ?? 'left';
      const lines = cell.text.split('\n');
      cells.push(
        <Tag
          key={startCol}
          colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}
          rowSpan={rowSpan}
          style={{ textAlign: align }}
        >
          {lines.map((line, index) => (
            <span key={index}>
              {index > 0 ? <br /> : null}
              <InlineTableCell text={line} components={components} />
            </span>
          ))}
        </Tag>,
      );
    }
    // All cells covered by a rowSpan from above: keep the row slot so
    // following rows are not pulled up into the rowSpan.
    if (cells.length === 0) return <tr key={rowKey} data-merged-row="true" />;
    return <tr key={rowKey}>{cells}</tr>;
  };
  return (
    <div className="bw-table-wrap" data-testid="bw-table-wrap">
      {table.caption ? (
        <div className="bw-table-caption">表：{table.caption}</div>
      ) : null}
      <div className="bw-table-scroll" tabIndex={0}>
        <table>
          <thead>{renderRow(headerRow, true, 0)}</thead>
          {bodyRows.length > 0 ? (
            <tbody>
              {bodyRows.map((row, index) => renderRow(row, false, index + 1))}
            </tbody>
          ) : null}
        </table>
      </div>
    </div>
  );
}

/** 图节点从顶层一次订阅里拿到的全部状态（不在每张图上各开一条订阅）。 */
export interface FigureViewContext {
  tasks: Map<string, PipelineFigureSnapshot>;
  versions: Map<string, string>;
  versionsReady: boolean;
  total: number;
  onRetry?(name: string): void;
  onRemove?(src: string): void;
  onKeepManual?(name: string): void;
  onRedrawManual?(name: string): void;
}

interface FigureNodeProps {
  src: string;
  alt: string;
  sessionId: string | null;
  onEdit: (src: string) => void;
  ctx: FigureViewContext;
}

/**
 * 一张图 = 一条引用 + 一个状态快照 + 按 `(path, version)` 读的字节。
 * 版本来自 pipeline 快照的 `pngVersion`，或 `useArtifactVersions` 的版本表；
 * 两者都由事件驱动，`[src, sessionId]` 不再参与“要不要重读”的判断。
 */
function FigureNode({ src, alt, sessionId, onEdit, ctx }: FigureNodeProps) {
  const ref = useMemo(() => parseFigureRef(src), [src]);
  const path = ref?.kind === 'figure' || ref?.kind === 'asset' ? ref.path : null;
  const task = ref?.kind === 'figure' ? ctx.tasks.get(ref.name) ?? null : null;
  const version = task?.pngVersion ?? (path ? ctx.versions.get(path) ?? null : null);
  const bytes = useFigureBytes({
    sessionId,
    path,
    version,
    versionReady: ctx.versionsReady,
    enabled: Boolean(path),
  });
  return (
    <FigureView
      src={src}
      alt={alt}
      name={ref?.name ?? src}
      version={version}
      task={task}
      total={ctx.total}
      bytes={bytes}
      onEdit={onEdit}
      onRetry={ctx.onRetry}
      onRemove={ctx.onRemove}
      onKeepManual={ctx.onKeepManual}
      onRedrawManual={ctx.onRedrawManual}
    />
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
  /** P1b 红卡出口：重试该图的编译（主进程管线补出来）。 */
  onRetryFigure?(name: string): void;
  /** P1b：从正文里删掉这条图引用（图源文件不动）。 */
  onRemoveFigure?(src: string): void;
  /** 人工图 + 源已变：保留当前人工图。 */
  onKeepManualFigure?(name: string): void;
  /** 人工图 + 源已变：带 userConfirmed 令牌用新源重绘。 */
  onRedrawManualFigure?(name: string): void;
  /** 打开失败清单弹窗（正文里只留一行摘要 + 详情入口）。 */
  onOpenFigureFailures?(): void;
}

export default function WysiwygEditor({
  value, sessionId, dirty, onChange, onSave, onEditFigure, placeholder,
  chapters, editingChapterId, onEditChapter, fallbackEditId, scrollTarget,
  onRetryFigure, onRemoveFigure, onKeepManualFigure, onRedrawManualFigure, onOpenFigureFailures,
}: WysiwygProps) {
  const [localEditing, setLocalEditing] = useState(false);
  // Chapter head the user just jumped to — highlighted briefly so the landing
  // point is recognisably a chapter start rather than "nothing happened".
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // ── P1b：状态与版本的唯一订阅面 ─────────────────────────────────────────
  // 顶层一次 `usePipelineState` + 一次 `useArtifactVersions`（同一个 artifact
  // 事件通道），图片节点只吃结果；不在每张图上各开一条订阅。
  const markdownSources = useMemo(
    () => (chapters && chapters.length > 0 ? chapters.map((doc) => doc.markdown) : [value]),
    [chapters, value],
  );
  const figureRefs = useMemo(() => collectFigureRefs(markdownSources), [markdownSources]);
  const figurePaths = useMemo(() => uniqueFigurePaths(figureRefs), [figureRefs]);
  const pipeline = usePipelineState(sessionId);
  const { versions: figureVersions, ready: figureVersionsReady } = useArtifactVersions(sessionId, figurePaths);
  const figureContext = useMemo<FigureViewContext>(() => ({
    tasks: pipeline.tasks,
    versions: figureVersions,
    versionsReady: figureVersionsReady,
    total: pipeline.tasks.size,
    onRetry: onRetryFigure,
    onRemove: onRemoveFigure,
    onKeepManual: onKeepManualFigure,
    onRedrawManual: onRedrawManualFigure,
  }), [pipeline.tasks, figureVersions, figureVersionsReady, onRetryFigure, onRemoveFigure, onKeepManualFigure, onRedrawManualFigure]);
  // 组件身份必须稳定（否则 react-markdown 会把图块卸载重建、焦点掉回 body）。
  // 最新状态走 ref，依赖只留 sessionId 与回调。
  const figureContextRef = useRef(figureContext);
  figureContextRef.current = figureContext;
  const failures = failedFigures(pipeline.tasks);

  /**
   * 阅读态的**结构**：同一批正文 → 同一张图号/表号表（P2 / I3）。
   * 每个文件一章（`number` = 该文件条目的第一个一级章号，与导出同口径），
   * 章号缺失就是老口径「章节下标 + 1」——阅读态与导出用的是同一个函数。
   */
  const readingStructure = useMemo(() => {
    const source = chapters && chapters.length > 0
      ? chapters.map((doc) => ({
        file: doc.chapterId,
        title: doc.heads[0]?.title ?? '',
        number: doc.heads
          .map((head) => topLevelChapterNumber(head.chapterId))
          .find((value): value is number => value !== null),
        markdown: doc.markdown,
      }))
      : [{ title: '', number: undefined, markdown: value }];
    return resolveStructure(source);
  }, [chapters, value]);
  const readingLookup = useMemo(
    () => createReferenceLookup(readingStructure.numbering),
    [readingStructure],
  );
  /**
   * 还没出图的图名：图号照旧占着，label 后面标「（未出图）」并由图位徽标提示。
   * 判据只看「有没有可交付字节」：管线快照说 `unresolved`，或版本表里没有那张 PNG。
   * 素材占位（`pending:`）不走这条：它的占位块本身就是正常态。
   */
  const unresolvedFigures = useMemo(() => {
    const names = new Set<string>();
    for (const figure of readingStructure.figures) {
      if (!figure.name || isPendingRef(figure.ref) || figure.name.startsWith('pending')) continue;
      const task = pipeline.tasks.get(figure.name);
      if (task) {
        if (task.reference === 'unresolved') names.add(figure.name);
        continue;
      }
      // 没有任务快照时只看版本表；版本表还没就绪就不下结论（不许误标「未出图」）。
      if (figureVersionsReady && !figureVersions.has(`output/figures/${figure.name}.png`)) {
        names.add(figure.name);
      }
    }
    return names;
  }, [readingStructure, pipeline.tasks, figureVersions, figureVersionsReady]);

  const controlled = editingChapterId !== undefined;
  const editing = controlled ? Boolean(editingChapterId) : localEditing;
  const blocks: Block[] = useMemo(() => {
    const parsed = parseBlocks(value);
    if (!parsed.length) return [{ id: 'blk-1', content: value }];
    return mergeSplitTableBlocks(withLeadingContent(parsed));
  }, [value]);

  const chapterBlocks = useMemo(
    () => (chapters ?? []).map((doc) => {
      const parsed = parseBlocks(doc.markdown);
      const raw = parsed.length
        ? mergeSplitTableBlocks(withLeadingContent(parsed))
        : [{ id: 'blk-1', content: doc.markdown }] as Block[];
      return { doc, blocks: raw };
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

  /**
   * markdown 的 `img` 组件身份必须稳定：每次 render 新建一个组件函数，react-markdown
   * 会当成新类型把 img（连带图块里的「编辑图源」按钮）卸载重建 —— 卸载重建会把焦点
   * 扔回 body，图源弹窗关掉后焦点就没有“原按钮”可回。依赖只有 sessionId 与回调。 */
  const markdownComponents = useMemo(() => ({
    img: ({ src, alt }: { src?: string; alt?: string }) => {
      const source = String(src ?? '');
      const altText = String(alt ?? '');
      // 素材占位不读字节（盘上还没有这张 PNG），就地画占位块。
      if (isPendingRef(source)) return <PendingFigure src={source} alt={altText} />;
      return (
        <FigureNode
          src={source}
          alt={altText || '图'}
          sessionId={sessionId}
          onEdit={onEditFigure}
          ctx={figureContextRef.current}
        />
      );
    },
  }), [sessionId, onEditFigure]);

  const handleSave = async () => {
    try { await onSave?.(); } finally { if (!controlled) setLocalEditing(false); }
  };

  const renderBlock = (b: Block, chapterId?: string, head?: ReadonlyChapterHead | null) => {
    // The head already shows the chapter title; drop the markdown heading that
    // repeats it so "5.2 总体架构" is not printed twice in a row.
    const body = head ? stripRepeatedChapterHeading(b.content, head.title) : b.content;
    // P2：阅读态也解析 `{{fig:x}}` / `{{tab:x}}` —— 与导出**同一张表**（resolveStructure），
    // 未出图的图仍占号，只多一个「（未出图）」后缀（导出时会在闸门处被拦）。
    const rendered = applyReferenceLabels(body, readingLookup, { unresolved: unresolvedFigures });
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
          {splitTableSegments(rendered).map((segment, segmentIndex) => {
            if (segment.kind === 'table') {
              return <TableView key={`table-${segmentIndex}`} table={segment.table} components={markdownComponents} />;
            }
            if (segment.kind === 'degraded') {
              // Unparseable pipe text degrades to readable prose — never raw pipes.
              return (
                <p key={`degraded-${segmentIndex}`} className="bw-table-degraded">
                  {segment.text.split('\n').map((line, index) => (
                    <span key={index}>
                      {index > 0 ? <br /> : null}
                      {line}
                    </span>
                  ))}
                </p>
              );
            }
            return (
              <ReactMarkdown
                key={`md-${segmentIndex}`}
                remarkPlugins={[remarkGfm]}
                // react-markdown 的默认 URL 白名单会把 `pending:…` 这种自定义协议**清空**，
                // 占位引用就变成一张 src="" 的图。这里只给 `pending:` 开一个口，其余 URL 仍走默认符白名单。
                urlTransform={(url) => (isPendingRef(url) ? url : defaultUrlTransform(url))}
                components={markdownComponents}
              >
                {segment.text}
              </ReactMarkdown>
            );
          })}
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
        <span className="bw-wysiwyg-hint">{editing ? '编辑整章 Markdown' : '点击正文或点「编辑正文」进入源码编辑'}</span>
        {!editing && (
          <button
            type="button"
            className="bw-btn bw-btn-small"
            data-testid="wysiwyg-edit-body"
            onClick={() => beginEdit(fallbackEditId ?? undefined)}
          >编辑正文</button>
        )}
        {/* 渠道 2 之外的固定一行摘要：明细进弹窗（失败清单 JSON + 复制）。 */}
        {!editing && failures.length > 0 && onOpenFigureFailures && (
          <button
            type="button"
            className="bw-fig-fail-entry"
            data-testid="figure-failures-open"
            onClick={(event) => { event.stopPropagation(); onOpenFigureFailures(); }}
          >
            {failures.length} 张图需要处理 · 详情
          </button>
        )}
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
