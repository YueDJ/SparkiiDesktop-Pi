import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const LANG_HINTS: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TSX', js: 'JavaScript', jsx: 'JSX', json: 'JSON',
  html: 'HTML', css: 'CSS', sh: 'Shell', bash: 'Bash', python: 'Python',
  py: 'Python', yaml: 'YAML', yml: 'YAML', md: 'Markdown', sql: 'SQL', go: 'Go',
  rust: 'Rust', rs: 'Rust', java: 'Java', c: 'C', cpp: 'C++', diff: 'Diff',
};

/** GFM 分隔行的一格：`-` / `:---` / `---:` / `:---:`（1 个及以上短横，与导出共用口径）。 */
const DELIMITER_CELL = /^:?-+:?$/;
/** 一行的“像表格”判据：行首是管道符（允许引用块 `> |`）。不是的话（正文里的 `a | b`）一律不碰。 */
const TABLE_LINE = /^\s*(?:>\s?)*\|/;

/** Strip blockquote prefix so quoted tables can be repaired too. */
function splitQuotePrefix(line: string): { prefix: string; body: string } {
  const match = /^(\s*(?:>\s?)+)(.*)$/.exec(line);
  return match ? { prefix: match[1], body: match[2] } : { prefix: '', body: line };
}

/**
 * 按未转义的 `|` 切格；`\|` 属于单元格内容，不切且**保留反斜杠**
 * （旧实现把 `\|` 还原成裸 `|`，再拼回时会把一个单元格拆成两列）。
 */
function splitCells(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\' && line[index + 1] === '|') { current += '\\|'; index += 1; continue; }
    if (char === '|') { cells.push(current); current = ''; continue; }
    current += char;
  }
  cells.push(current);
  // 行首/行尾的管道符只包边，不是额外的空格。
  if (line.trimStart().startsWith('|')) cells.shift();
  if (cells.length && line.trimEnd().endsWith('|')) cells.pop();
  return cells.map((cell) => cell.trim());
}

const row = (cells: string[]): string => `| ${cells.join(' | ')} |`;
const prefixed = (prefix: string, line: string): string => (prefix ? `${prefix}${line}` : line);

/**
 * 平台回包里的表格有时被压成一行（`| 项 | 要求 |---|---|`），有时分隔行的格数与表头不一致。
 * GFM 对这两种形状都不认，`remark-gfm` 原样当正文输出，用户看到的就是字面 `|---`。
 * 这里只做“把能确定的表格还原成 GFM”这一件事：认不出分隔行就一个字都不改。
 */
function repairSingleLineTable(cells: string[]): string[] | null {
  const first = cells.findIndex((cell) => DELIMITER_CELL.test(cell));
  if (first < 0) return null;
  let end = first;
  while (end < cells.length && DELIMITER_CELL.test(cells[end])) end += 1;
  const header = cells.slice(0, first);
  const delimiters = cells.slice(first, end);
  const rest = cells.slice(end);
  // 分隔行后面又跟了表头/正文的格：只把第一段非空内容当成一行正文（其余留给下一行）。
  const body = rest.filter((cell, index) => cell || rest.slice(index + 1).some(Boolean));
  const columns = Math.max(header.length, delimiters.length, body.length);
  const pad = (list: string[], fill: string) => [...list, ...Array.from({ length: Math.max(0, columns - list.length) }, () => fill)];
  const lines = [row(pad(header, '')), row(pad(delimiters, '---'))];
  if (body.length) lines.push(row(pad(body, '')));
  return lines;
}

export function normalizeMarkdownTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1];
      else if (line.trimStart().startsWith(fence)) fence = null;
      out.push(line);
      continue;
    }
    if (fence || !TABLE_LINE.test(line)) { out.push(line); continue; }

    const { prefix, body } = splitQuotePrefix(line);
    const cells = splitCells(body);
    const hasDelimiter = cells.some((cell) => DELIMITER_CELL.test(cell));
    if (hasDelimiter) {
      // 表头与分隔行被压在同一行：拆成两行（可能还有一行正文）。
      const repaired = repairSingleLineTable(cells);
      if (repaired) { out.push(...repaired.map((entry) => prefixed(prefix, entry))); continue; }
    }
    // 正常的两行形状：表头下面就是分隔行，只是格数可能对不上。
    const next = lines[index + 1];
    if (next !== undefined && TABLE_LINE.test(next) && !fence) {
      const nextParts = splitQuotePrefix(next);
      const delimiterCells = splitCells(nextParts.body);
      if (delimiterCells.length && delimiterCells.every((cell) => DELIMITER_CELL.test(cell))) {
        const columns = Math.max(cells.length, delimiterCells.length);
        out.push(prefixed(prefix, row([...cells, ...Array.from({ length: columns - cells.length }, () => '')])));
        out.push(prefixed(nextParts.prefix, row([...delimiterCells, ...Array.from({ length: columns - delimiterCells.length }, () => '---')])));
        index += 1;
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

/** Render literal `<br>` inside table cells as real line breaks (no rehype-raw needed). */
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

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: (p) => <>{p.children}</>,
          a: ({ href, children }) => (
            // 外链一律新窗口打开：由主进程 setWindowOpenHandler 拦截后交给系统浏览器，避免主窗口被导航走
            <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
          ),
          code: (p) => {
            const { className = '', children } = p as unknown as { className?: string; children?: ReactNode };
            const raw = String(children ?? '');
            const isBlock = /language-/.test(className) || raw.includes('\n');
            if (isBlock) return <CodeBlock className={className}>{children}</CodeBlock>;
            return <code className={className}>{children}</code>;
          },
          // 表格外面套一层横向滚动容器：列多时在表格内部滚，不把整页/整个报告区撑宽。
          table: ({ children }) => <div className="md-table-wrap" data-testid="md-table-wrap" tabIndex={0}><table>{children}</table></div>,
          td: ({ children }) => <td>{withBreaks(children)}</td>,
          th: ({ children }) => <th>{withBreaks(children)}</th>,
        }}
      >
        {normalizeMarkdownTables(text)}
      </ReactMarkdown>
    </div>
  );
}
