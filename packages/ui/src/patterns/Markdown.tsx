import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  mergeCells,
  normalizeTableMarkdown,
  splitTableSegments,
  type TableBlock,
} from '@sparkii/table-model';

const LANG_HINTS: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TSX', js: 'JavaScript', jsx: 'JSX', json: 'JSON',
  html: 'HTML', css: 'CSS', sh: 'Shell', bash: 'Bash', python: 'Python',
  py: 'Python', yaml: 'YAML', yml: 'YAML', md: 'Markdown', sql: 'SQL', go: 'Go',
  rust: 'Rust', rs: 'Rust', java: 'Java', c: 'C', cpp: 'C++', diff: 'Diff',
};

/**
 * Compatibility export: normalize tables through the shared Table IR parser
 * (no second regex implementation lives in packages/ui any more).
 */
export function normalizeMarkdownTables(text: string): string {
  return normalizeTableMarkdown(text);
}

function InlineMarkdown({ text, components }: { text: string; components?: Record<string, unknown> }) {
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

/** Render the shared Table IR as a real HTML table (alignment, merges, <br>). */
function MarkdownTableView({ table }: { table: TableBlock }) {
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
              <InlineMarkdown text={line} />
            </span>
          ))}
        </Tag>,
      );
    }
    // A row whose cells are all covered by a rowSpan from above still needs
    // a row slot so following rows are not pulled into the rowSpan.
    if (cells.length === 0) return <tr key={rowKey} data-merged-row="true" />;
    return <tr key={rowKey}>{cells}</tr>;
  };
  return (
    <div className="md-table-wrap" data-testid="md-table-wrap" tabIndex={0}>
      {table.caption ? <div className="md-table-caption">表：{table.caption}</div> : null}
      <table>
        <thead>{renderRow(headerRow, true, 0)}</thead>
        {bodyRows.length > 0 ? (
          <tbody>
            {bodyRows.map((row, index) => renderRow(row, false, index + 1))}
          </tbody>
        ) : null}
      </table>
    </div>
  );
}

/** Render literal `<br>` inside residual table cells as real line breaks. */
function withBreaks(children: ReactNode): ReactNode {
  if (typeof children === 'string') {
    const parts = children.split(/<br\s*\/?>/i);
    if (parts.length === 1) return children;
    return parts.map((part, index) => (
      <Fragment key={index}>{index > 0 ? <br /> : null}{part}</Fragment>
    ));
  }
  if (Array.isArray(children)) {
    return children.map((child, index) => <Fragment key={index}>{withBreaks(child)}</Fragment>);
  }
  return children;
}

function CodeBlock(props: { className?: string; children?: ReactNode }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const text = String(props.children ?? '').replace(/\n$/, '');
  const lang = /language-([\w+-]+)/.exec(props.className ?? '')?.[1] ?? '';
  const langLabel = (LANG_HINTS[lang.toLowerCase()] ?? lang) || '代码';
  useEffect(() => () => { if (resetTimer.current) clearTimeout(resetTimer.current); }, []);
  const resetLater = (ms: number) => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopyState('idle'), ms);
  };
  const copy = async () => {
    try {
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
      if (!clipboard?.writeText) throw new Error('剪贴板不可用');
      await clipboard.writeText(text);
      setCopyState('copied');
      resetLater(1500);
    } catch {
      setCopyState('failed');
      resetLater(2000);
    }
  };
  const label = copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制';
  return (
    <div className="code-block" data-testid="code-block">
      <div className="code-block-head">
        <span className="code-block-lang">{langLabel}</span>
        <button type="button" className="copy-btn" data-testid="copy-btn" aria-live="polite" onClick={() => void copy()}>
          {label}
        </button>
      </div>
      <pre><code className={props.className}>{props.children}</code></pre>
    </div>
  );
}

const markdownComponents = {
  pre: (p: { children?: ReactNode }) => <>{p.children}</>,
  a: ({ href, children }: { href?: string; children?: ReactNode }) => (
    // 外链一律新窗口打开：由主进程 setWindowOpenHandler 拦截后交给系统浏览器，避免主窗口被导航走
    <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  ),
  code: (p: any) => {
    const { className = '', children } = p as { className?: string; children?: ReactNode };
    const raw = String(children ?? '');
    const isBlock = /language-/.test(className) || raw.includes('\n');
    if (isBlock) return <CodeBlock className={className}>{children}</CodeBlock>;
    return <code className={className}>{children}</code>;
  },
  // Fallback only (splitTableSegments handles all parsed tables first): forward
  // ReactMarkdown props so residual table cells keep GFM alignment/style.
  table: ({ children }: { children?: ReactNode }) => (
    <div className="md-table-wrap" data-testid="md-table-wrap" tabIndex={0}><table>{children}</table></div>
  ),
  td: ({ children, node: _node, ...rest }: any) => <td {...rest}>{withBreaks(children)}</td>,
  th: ({ children, node: _node, ...rest }: any) => <th {...rest}>{withBreaks(children)}</th>,
};

export function Markdown({ text }: { text: string }) {
  const segments = splitTableSegments(text);
  return (
    <div className="md">
      {segments.map((segment, index) => {
        if (segment.kind === 'table') {
          return <MarkdownTableView key={`table-${index}`} table={segment.table} />;
        }
        if (segment.kind === 'degraded') {
          return (
            <p key={`degraded-${index}`} className="md-table-degraded">
              {segment.text.split('\n').map((line, lineIndex) => (
                <span key={lineIndex}>
                  {lineIndex > 0 ? <br /> : null}
                  {line}
                </span>
              ))}
            </p>
          );
        }
        return (
          <ReactMarkdown
            key={`md-${index}`}
            remarkPlugins={[remarkGfm]}
            components={markdownComponents as any}
          >
            {segment.text}
          </ReactMarkdown>
        );
      })}
    </div>
  );
}
