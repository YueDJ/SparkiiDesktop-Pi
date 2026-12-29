/**
 * 最小 HTML → Markdown 转换器，只为 docx 服务。
 *
 * mammoth 的 convertToHtml 会输出一小撮结构良好的标签（p/h1-h6/ul/ol/li/table/
 * tr/td/th/strong/em/a/br/img），不保证是合法 XML，但一定闭合。这里用栈式解析
 * 建一棵轻量树再渲染，避免引入额外依赖。
 *
 * 表格渲染为 GFM：首行当表头 + `---` 分隔行 + 数据行。colspan / rowspan 在
 * GFM 里没有对应语法，按网格占位降级：文字留在起始单元格，被覆盖的格子留空，
 * 其余单元格不位移（不重复文字、不丢字）。
 */

export interface HtmlElement {
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
}

export interface HtmlText {
  tag: '#text';
  text: string;
}

export type HtmlNode = HtmlElement | HtmlText;

function isText(node: HtmlNode): node is HtmlText {
  return node.tag === '#text';
}

const VOID_TAGS = new Set(['br', 'img', 'hr', 'meta', 'link', 'input']);

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(raw: string): string {
  return raw.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

const TAG_RE = /<(\/?)([a-zA-Z][\w:-]*)([^>]*?)(\/?)>/g;
const ATTR_RE = /([a-zA-Z_:][-\w:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(ATTR_RE)) {
    const value = m[3] ?? m[4] ?? m[5] ?? '';
    attrs[m[1].toLowerCase()] = decodeEntities(value);
  }
  return attrs;
}

export function parseHtml(html: string): HtmlElement {
  const root: HtmlElement = { tag: '#root', attrs: {}, children: [] };
  const stack: HtmlElement[] = [root];
  const pushText = (raw: string) => {
    if (raw.length === 0) return;
    stack[stack.length - 1].children.push({ tag: '#text', text: decodeEntities(raw) });
  };
  let cursor = 0;
  for (const m of html.matchAll(TAG_RE)) {
    const index = m.index ?? 0;
    pushText(html.slice(cursor, index));
    cursor = index + m[0].length;
    const [, closing, rawName, attrText, selfClose] = m;
    const name = rawName.toLowerCase();
    if (closing === '/') {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const element: HtmlElement = { tag: name, attrs: parseAttrs(attrText), children: [] };
    stack[stack.length - 1].children.push(element);
    if (selfClose !== '/' && !VOID_TAGS.has(name)) stack.push(element);
  }
  pushText(html.slice(cursor));
  return root;
}

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

function normalizeInline(raw: string): string {
  return raw.replace(/[ \t\r\n]+/g, ' ');
}

function renderInline(nodes: HtmlNode[], inCell: boolean): string {
  let out = '';
  for (const node of nodes) {
    if (isText(node)) {
      out += normalizeInline(node.text);
      continue;
    }
    const inner = renderInline(node.children, inCell);
    switch (node.tag) {
      case 'br':
        out += inCell ? '<br>' : '\n';
        break;
      case 'strong':
      case 'b':
        out += inner.trim() ? `**${inner.trim()}**` : '';
        break;
      case 'em':
      case 'i':
        out += inner.trim() ? `*${inner.trim()}*` : '';
        break;
      case 'code':
        out += inner.trim() ? `\`${inner.trim()}\`` : '';
        break;
      case 'a':
        out += node.attrs.href ? `[${inner.trim()}](${node.attrs.href})` : inner;
        break;
      case 'img':
        // 图片不落 Markdown（与 extractRawText 一致），避免把 base64 塞进正文。
        break;
      case 'sup':
      case 'sub':
        out += inner;
        break;
      default:
        out += inner;
    }
  }
  return out;
}

function isBlock(node: HtmlNode): node is HtmlElement {
  if (isText(node)) return false;
  return (
    node.tag === 'p' ||
    node.tag === 'div' ||
    node.tag === 'pre' ||
    node.tag === 'blockquote' ||
    node.tag === 'ul' ||
    node.tag === 'ol' ||
    node.tag === 'li' ||
    node.tag === 'table' ||
    HEADING_TAGS.has(node.tag)
  );
}

/** 单元格里的多段落用 <br> 连接，避免 GFM 表格被换行截断。 */
function renderCellText(cell: HtmlElement): string {
  return renderBlocks(cell.children, true).join('<br>');
}

function escapeCell(text: string): string {
  return text.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|').trim();
}

function renderTable(table: HtmlElement, inCell: boolean): string {
  const rows: HtmlElement[] = [];
  for (const child of table.children) {
    if (isText(child)) continue;
    if (child.tag === 'tr') rows.push(child);
    else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
      for (const grand of child.children) if (grand.tag === 'tr') rows.push(grand);
    }
  }
  const grid: string[][] = [];
  const occupied: boolean[][] = [];
  rows.forEach((tr, r) => {
    grid[r] ??= [];
    occupied[r] ??= [];
    let col = 0;
    for (const cell of tr.children) {
      if (cell.tag !== 'td' && cell.tag !== 'th') continue;
      while (occupied[r][col]) col++;
      const colspan = Math.max(1, Number.parseInt(cell.attrs.colspan ?? '1', 10) || 1);
      const rawRowspan = Math.max(1, Number.parseInt(cell.attrs.rowspan ?? '1', 10) || 1);
      const rowspan = Math.min(rawRowspan, rows.length - r);
      grid[r][col] = renderCellText(cell);
      for (let rr = r; rr < r + rowspan; rr++) {
        occupied[rr] ??= [];
        grid[rr] ??= [];
        for (let cc = col; cc < col + colspan; cc++) {
          occupied[rr][cc] = true;
          if (rr === r && cc === col) continue;
          // Preserve merge semantics in canonical GFM: `<` joins the cell on the
          // left (horizontal span), `^` joins the cell above (vertical span).
          if (rr === r) grid[rr][cc] = '<';
          else grid[rr][cc] = '^';
        }
      }
      col += colspan;
    }
  });
  const width = grid.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) return '';
  const captionNode = table.children.find(
    (child): child is HtmlElement => !isText(child) && child.tag === 'caption',
  );
  const rawCaption = captionNode ? renderInline(captionNode.children, inCell).trim() : '';
  const caption = rawCaption
    ? (/^表\s*[：:]/.test(rawCaption) ? rawCaption : `表：${rawCaption}`)
    : '';
  if (inCell) {
    // 嵌套表格：GFM 不支持表里套表，降级为逐行文本（单元格用 / 分隔），文字不丢。
    const lines = grid
      .map((row) =>
        row
          .map((text) => (text ?? '').replace(/\s+/g, ' ').trim())
          .filter((text) => text !== '')
          .join(' / '),
      )
      .filter((text) => text !== '');
    return [caption, ...lines].filter((text) => text !== '').join('<br>');
  }
  const line = (row: string[]) => {
    const cells: string[] = [];
    for (let i = 0; i < width; i++) cells.push(escapeCell(row[i] ?? ''));
    return `| ${cells.join(' | ')} |`;
  };
  const [header = [], ...body] = grid;
  const out = [line(header), `| ${new Array(width).fill('---').join(' | ')} |`];
  for (const row of body) out.push(line(row));
  return caption ? `${caption}\n\n${out.join('\n')}` : out.join('\n');
}

function renderList(list: HtmlElement, ordered: boolean): string {
  const lines: string[] = [];
  let index = 0;
  for (const item of list.children) {
    if (item.tag !== 'li') continue;
    index += 1;
    const blocks = renderBlocks(item.children, false);
    const [head = '', ...rest] = blocks;
    lines.push(`${ordered ? `${index}.` : '-'} ${head.replace(/\n/g, ' ').trim()}`.trimEnd());
    for (const block of rest) {
      for (const chunk of block.split('\n')) {
        if (chunk.trim()) lines.push(`  ${chunk.trim()}`);
      }
    }
  }
  return lines.join('\n');
}

function renderBlock(node: HtmlElement, inCell: boolean): string {
  if (HEADING_TAGS.has(node.tag)) {
    const level = Number(node.tag.slice(1));
    return `${'#'.repeat(level)} ${renderInline(node.children, inCell).trim()}`.trimEnd();
  }
  switch (node.tag) {
    case 'p':
    case 'div':
      return renderInline(node.children, inCell).trim();
    case 'pre':
      return `\`\`\`\n${renderInline(node.children, true)}\n\`\`\``;
    case 'blockquote':
      return renderBlocks(node.children, inCell)
        .join('\n')
        .split('\n')
        .map((l) => `> ${l}`.trimEnd())
        .join('\n');
    case 'ul':
      return renderList(node, false);
    case 'ol':
      return renderList(node, true);
    case 'li':
      return renderBlocks(node.children, inCell).join('\n');
    case 'table':
      return renderTable(node, inCell);
    default:
      return renderInline(node.children, inCell).trim();
  }
}

/** 渲染一组兄弟节点，返回非空块，块之间由调用方决定分隔方式。 */
function renderBlocks(nodes: HtmlNode[], inCell: boolean): string[] {
  const blocks: string[] = [];
  let inline = '';
  const flush = () => {
    const text = normalizeInline(inline).trim();
    if (text) blocks.push(text);
    inline = '';
  };
  for (const node of nodes) {
    if (!isBlock(node)) {
      inline += renderInline([node], inCell);
      continue;
    }
    flush();
    const block = renderBlock(node, inCell);
    if (block) blocks.push(block);
  }
  flush();
  return blocks;
}

export interface HtmlMarkdownChunk {
  rendered: string;
  /** 顶层块对应的 HTML 节点（纯行内文本聚合块没有对应节点）。 */
  node?: HtmlElement;
}

/** 与 htmlToMarkdown 同一管线，额外返回每个顶层块对应的 HTML 节点（供 structure 构建同源映射）。 */
export function htmlToMarkdownChunks(html: string): HtmlMarkdownChunk[] {
  const root = parseHtml(html);
  const chunks: HtmlMarkdownChunk[] = [];
  let inline = '';
  const flush = () => {
    const text = normalizeInline(inline).trim();
    if (text) chunks.push({ rendered: text });
    inline = '';
  };
  for (const node of root.children) {
    if (!isBlock(node)) {
      inline += renderInline([node], false);
      continue;
    }
    flush();
    const rendered = renderBlock(node, false);
    if (rendered) chunks.push({ rendered, node });
  }
  flush();
  return chunks;
}

/** 把 mammoth 的 HTML 转成 Markdown；块之间空一行，表头为原表首行。 */
export function htmlToMarkdown(html: string): string {
  const blocks = htmlToMarkdownChunks(html).map((chunk) => chunk.rendered);
  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
