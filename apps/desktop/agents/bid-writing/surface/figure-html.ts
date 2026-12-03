/**
 * 结构图的 **HTML+CSS 渲染物**（owner 方向 B：不再手写 SVG 布局）。
 *
 * 分工：
 *  - `figure-converter.ts` 负责 schema（nodes / edges / group / type）与 `.drawio` 可编辑源；
 *  - 本模块只把同一份结构变成一张 HTML：节点宽度按内容权重分配（`flex-grow`），
 *    长中文标签交给浏览器折行（`white-space:normal` + `overflow-wrap:anywhere`），
 *    连线用 CSS 形状画（矢量的 SVG 只负责 .drawio，不在这里排字）。
 *  - 出图仍走 `renderDiagram` → 离屏 Chromium（300ppi / `FIGURE_TARGET_WIDTH_PX`），这里只给布局盒。
 *
 * 为什么不用 `toSvg()`：SVG 里的 `<text>` 不折行，旧布局把标签固定居中在 240×70 的
 * 框里、按 16px 字号一把画出去——25 个汉字的中文标签必然溢出（见交付报告里的对照图）。
 *
 * 确定性（同一 spec → 同一像素）：
 *  - 无随机 id、无时间戳、无动画；class 名是常量；
 *  - 行高写成整数 px（13px/17px、11.5px/15px），所以浏览器给出的行盒高度是可数的；
 *  - 高度由本模块**算**出来（不靠运行时测量），渲染器按这个盒出图；渲染器自己会等
 *    `document.fonts.ready`，本文件也保留 `window.__figureReady` 供别的宿主复用。
 *  - 宽度按内容权重分配（权重由字符 advance 求和得到），所以长标签的节点更宽，
 *    估计出来的行数与浏览器实际折行一致；万一估少了，节点只会变高（CSS 自适应），
 *    不会截断文字（`overflow-wrap:anywhere` 兜底）。
 */
import { EXPORT_PALETTE, type DiagramSpec, type GraphEdge, type GraphNode } from './figure-converter.js';
import { FIGURE_BODY_WIDTH_PX, figurePrintScale } from '../../../shared/figure-print.js';

export interface HtmlFigure {
  /** 完整 HTML 文档（自带样式，`shellDocument` 不需要再包）。 */
  html: string;
  /** 布局盒宽（逻辑 px @96dpi）：A4 版心 `FIGURE_BODY_WIDTH_PX`。 */
  width: number;
  /** 布局盒高：由内容算出来，封顶 `FIGURE_HTML_MAX_HEIGHT`。 */
  height: number;
}

/** 版心宽：与 `shared/figure-print.ts` 同一个来源，不在别处再写一个数字。 */
export const FIGURE_HTML_WIDTH = FIGURE_BODY_WIDTH_PX;

/**
 * 布局盒高度上限。
 *
 * 超过就先分栏（TB 的层并排成 2/3/4 栏），还不够再切**紧凑模式**（连接件 34→22px、
 * 节点内边距 8→6px），再不够就夹在这里——渲染器单张图的上限是 16384px，但一张
 * A4 图超过 4000px 打印出来已经是一米多长，产品上不可用，夹住比悄悄出一张畸形图好。
 * 正常 spec（≤20 层）永远碰不到这条线。
 */
export const FIGURE_HTML_MAX_HEIGHT = 4000;

/** 字号刻度来自 `packages/theme`（font.size-*），导出物固定浅色，不跟 UI 主题。 */
const FONT = { title: 14, kind: 11.5, node: 13, sub: 11.5, band: 12 } as const;
/** 整数行高：浏览器算出来的行盒高度是整数，布局盒高度才可推算。 */
const LINE = { title: 18, kind: 15, node: 17, sub: 15, band: 16 } as const;

const PAD_TOP = 2;
const PAD_BOTTOM = 6;
/** 标题区：padding-bottom 8 + 1px 分隔线，再留 12 的下边距。 */
const HEAD_BOX = 8 + 1 + 12;
/** 页脚：12 上边距 + 8 内边距 + 1px 分隔线。 */
const FOOT_BOX = 12 + 8 + 1;
const REL_GAP = 4;

const CHIP_W = 62;
const BAND_GAP = 8;
const COL_GAP = 24;
const LR_CONN_W = 46;

interface Metrics {
  /** 节点内边距（上下）。 */
  padY: number;
  /** 同层节点间距。 */
  gap: number;
  minNodeH: number;
  /** 连接件最小高度（正常 34；紧凑 22）。 */
  connMin: number;
  /** 紧凑模式：窄栏时把字距/行距一起收紧。 */
  compact: boolean;
}

const NORMAL: Metrics = { padY: 8, gap: 10, minNodeH: 52, connMin: 34, compact: false };
const COMPACT: Metrics = { padY: 6, gap: 8, minNodeH: 44, connMin: 22, compact: true };

const KIND: Record<DiagramSpec['type'], string> = {
  architecture: '架构图',
  topology: '网络拓扑',
  flowchart: '流程图',
  sequence: '时序图',
};

/** 行首禁则：这些标点不单独起行（与浏览器的中文折行习惯对齐）。 */
const CJK = /[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF\uAC00-\uD7AF]/;
const NO_LINE_START = /[，。、；：！？）》」』】％%.,;:!?)\]}]/;

function esc(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 单个字符的宽度（em）。CJK/全角恒为 1em（与字体无关）；拉丁按字面宽度分档，
 * 只用于**高度估算**与节点宽度权重，不影响浏览器真正的折行（那由 CSS 决定）。
 */
function charEm(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (CJK.test(ch)) return 1;
  if (code > 0xffff) return 1;
  if (ch === ' ') return 0.3;
  if ("iljtfrI.,:;!|'`()[]".includes(ch)) return 0.32;
  if ('MW@%m'.includes(ch)) return 0.9;
  if (ch >= 'A' && ch <= 'Z') return 0.68;
  if (ch >= '0' && ch <= '9') return 0.58;
  return 0.56;
}

function textWidth(text: string, fontPx: number): number {
  let width = 0;
  for (const ch of text) width += charEm(ch) * fontPx;
  return width;
}

/** 折行 token：CJK 单字、拉丁单词、空格；行首禁则标点粘在前一个 token 上。 */
function tokensOf(text: string): string[] {
  const out: string[] = [];
  let word = '';
  const flush = () => {
    if (word) out.push(word);
    word = '';
  };
  for (const ch of text) {
    if (ch === ' ') {
      flush();
      out.push(' ');
      continue;
    }
    if (CJK.test(ch)) {
      flush();
      out.push(ch);
      continue;
    }
    if (NO_LINE_START.test(ch)) {
      flush();
      if (out.length && out[out.length - 1] !== ' ') out[out.length - 1] += ch;
      else out.push(ch);
      continue;
    }
    word += ch;
  }
  flush();
  return out;
}

/**
 * 一段文字在 `maxWidth` 内折成几行。与 CSS 的 `overflow-wrap:anywhere` 对齐：
 * 超长拉丁单词在任意位置断开（宁可断词，也不许溢出节点框）。
 */
export function lineCount(text: string, maxWidth: number, fontPx: number): number {
  const width = Math.max(8, maxWidth);
  let lines = 1;
  let line = 0;
  for (const token of tokensOf(text)) {
    if (token === ' ') {
      if (line > 0) line += charEm(' ') * fontPx;
      continue;
    }
    const tokenWidth = textWidth(token, fontPx);
    if (line > 0 && line + tokenWidth > width) {
      lines += 1;
      line = 0;
    }
    if (tokenWidth > width) {
      const extra = Math.ceil(tokenWidth / width) - 1;
      lines += extra;
      line = tokenWidth - extra * width;
      continue;
    }
    line += tokenWidth;
  }
  return lines;
}

function itemsText(node: GraphNode): string {
  return node.items?.length ? node.items.join(' · ') : '';
}

/** 节点内容的自然宽度（单行）：用来分配 flex 权重，长标签自然拿到更宽的格子。 */
function nodeWeight(node: GraphNode): number {
  const label = textWidth(node.label, FONT.node);
  const items = textWidth(itemsText(node), FONT.sub);
  return Math.round(Math.min(360, Math.max(80, Math.max(label, items))));
}

function nodeHeight(node: GraphNode, width: number, m: Metrics): number {
  const inner = Math.max(32, width - 3 - 18); // 边框两边 + 内边距左右
  let height = 2 * m.padY + 3;
  height += lineCount(node.label, inner, FONT.node) * LINE.node;
  const items = itemsText(node);
  if (items) height += 3 + lineCount(items, inner, FONT.sub) * LINE.sub;
  return Math.max(m.minNodeH, height);
}

interface Band {
  /** 分组键（`''` = 未分组）。 */
  key: string;
  /** 分组名；null 表示这一层不画标签（流程图 / 未分组）。 */
  label: string | null;
  nodes: GraphNode[];
}

/**
 * 分层：`group` 相同的节点同层（保留现有语义）；没有 group 时：
 *  - `flowchart` 按边的层级（最长路径分层）排出步骤顺序；
 *  - 其它类型退回"全部同层"（一行/一列），与旧 `layout()` 的语义一致。
 */
export function bandsOf(spec: DiagramSpec): Band[] {
  const grouped = new Map<string, GraphNode[]>();
  for (const node of spec.nodes) {
    const key = node.group ?? '';
    const list = grouped.get(key);
    if (list) list.push(node);
    else grouped.set(key, [node]);
  }
  const anyGroup = [...grouped.keys()].some((key) => key !== '');
  if (!anyGroup && spec.type === 'flowchart') return flowBands(spec);
  return [...grouped.entries()].map(([key, nodes]) => ({ key, label: key || null, nodes }));
}

/** 流程图：按有向边分层（最长路径），同层节点保持 spec 里的顺序。 */
function flowBands(spec: DiagramSpec): Band[] {
  const level = new Map<string, number>(spec.nodes.map((node) => [node.id, 0]));
  const cap = Math.max(1, spec.nodes.length - 1);
  // 上限层数 = 节点数-1；环也不会让层数飞出去（多轮松弛 + 夹取）。
  for (let pass = 0; pass < spec.nodes.length; pass += 1) {
    let changed = false;
    for (const edge of spec.edges) {
      const from = level.get(edge.from);
      const to = level.get(edge.to);
      if (from === undefined || to === undefined) continue;
      if (to <= from && from < cap) {
        level.set(edge.to, Math.min(cap, from + 1));
        changed = true;
      }
    }
    if (!changed) break;
  }
  const bands: Band[] = [];
  for (let depth = 0; depth <= cap; depth += 1) {
    const nodes = spec.nodes.filter((node) => level.get(node.id) === depth);
    if (nodes.length) bands.push({ key: `#${depth}`, label: null, nodes });
  }
  return bands;
}

interface RowPlan {
  nodes: GraphNode[];
  weights: number[];
  height: number;
}

interface BandPlan {
  band: Band;
  rows: RowPlan[];
  height: number;
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function planRow(nodes: GraphNode[], avail: number, m: Metrics): RowPlan {
  const weights = nodes.map(nodeWeight);
  const total = weights.reduce((sum, weight) => sum + weight, 0) || nodes.length;
  const free = avail - (nodes.length - 1) * m.gap;
  if (nodes.length === 1) {
    // 单节点行：宽度跟内容走（封顶 avail），不把整行铺满；长标签才会真折行。
    const width = Math.min(avail, naturalWidth(nodes[0]));
    return { nodes, weights, height: nodeHeight(nodes[0], width - 1, m) };
  }
  const height = Math.max(
    ...nodes.map((node, index) => {
      // 与浏览器同口径：宽度 = free × weight / Σweight；估高时再压 1px 保守一点。
      const width = Math.max(40, Math.floor((free * weights[index]) / total) - 1);
      return nodeHeight(node, width, m);
    }),
  );
  return { nodes, weights, height };
}

/**
 * 单个节点在「只有它一行」时的自然宽度（边框盒）：文字最宽一行的宽度 + 内边距/边框
 * + 10px 余量（拉丁字宽估算偏低时不会把单行挤成两行）。150px 是视觉下限，不是布局宽。
 */
function naturalWidth(node: GraphNode): number {
  const content = Math.max(textWidth(node.label, FONT.node), textWidth(itemsText(node), FONT.sub));
  return Math.max(150, Math.ceil(content) + 3 + 18 + 10);
}

function planBand(band: Band, contentW: number, m: Metrics, hasChips: boolean): BandPlan {
  const perRow = hasChips ? 4 : 3;
  const rows = chunk(band.nodes, perRow).map((row) => planRow(row, contentW, m));
  const height = rows.reduce((sum, row) => sum + row.height, 0) + (rows.length - 1) * m.gap;
  return { band, rows, height };
}

/** 边落在哪一层边界上（层 i 与 i+1 之间）；同层 / 自环返回 null。 */
function boundaryOf(fromBand: number, toBand: number): number | null {
  if (fromBand === toBand) return null;
  return Math.min(fromBand, toBand);
}

interface EdgeIndex {
  /** 边界 → 折进连接件的边标签（保持 spec 顺序）。 */
  boundary: Map<number, string[]>;
  /** 同层 / 自环 / 被分栏拆开的边：页脚用一条紧凑关系串表达。 */
  relations: string[];
}

function indexEdges(spec: DiagramSpec, bands: Band[], edges: GraphEdge[], keepBoundary: (boundary: number) => boolean): EdgeIndex {
  const bandOf = new Map<string, number>();
  bands.forEach((band, index) => band.nodes.forEach((node) => bandOf.set(node.id, index)));
  const boundary = new Map<number, string[]>();
  const relations: string[] = [];
  for (const edge of edges) {
    const from = bandOf.get(edge.from);
    const to = bandOf.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const index = boundaryOf(from, to);
    const label = edge.label?.trim();
    if (index !== null && keepBoundary(index)) {
      const list = boundary.get(index);
      if (list) {
        if (label && !list.includes(label)) list.push(label);
      } else boundary.set(index, label ? [label] : []);
      continue;
    }
    relations.push(`${edgeLabelOf(spec, edge)}${label ? `（${label}）` : ''}`);
  }
  return { boundary, relations };
}

function edgeLabelOf(spec: DiagramSpec, edge: GraphEdge): string {
  const name = (id: string) => spec.nodes.find((node) => node.id === id)?.label ?? id;
  return `${name(edge.from)} → ${name(edge.to)}`;
}

function connectorHeight(labels: string[], capWidth: number, m: Metrics): number {
  if (!labels.length) return m.connMin;
  const text = labels.join(' / ');
  const lines = lineCount(text, capWidth, FONT.sub);
  return Math.max(m.connMin, 4 + lines * LINE.sub + 4);
}

function capWidthOf(connWidth: number): number {
  return Math.max(40, Math.floor(connWidth / 2) - 14);
}

/** TB：层从上往下堆；层数太多（估计高度超上限）时把层分成多栏并排。 */
interface TbLayout {
  columns: number;
  stacks: Array<{ bands: BandPlan[]; height: number }>;
  labels: Map<number, string[]>;
  relations: string[];
  height: number;
}

function planTb(spec: DiagramSpec, bands: Band[], edges: GraphEdge[], columns: number, m: Metrics): TbLayout {
  const hasChips = bands.some((band) => band.label !== null);
  const colW = (FIGURE_HTML_WIDTH - (columns - 1) * COL_GAP) / columns;
  const contentW = colW - (hasChips ? CHIP_W + BAND_GAP : 0);
  // `.conn` 在 stack 里带 70px 左外边距（让开分层标签），所以说明文字可用宽度是右半侧。
  const capW = capWidthOf(contentW);

  const bandPlans = bands.map((band) => planBand(band, contentW, m, hasChips));
  // 分栏后跨栏的边没有连接件可落，退回页脚关系串。
  const stackOf = new Map<number, number>();
  const stacks: Array<{ bands: BandPlan[]; height: number }> = Array.from({ length: columns }, () => ({ bands: [], height: 0 }));
  if (columns === 1) {
    bandPlans.forEach((plan, index) => {
      stacks[0].bands.push(plan);
      stackOf.set(index, 0);
    });
  } else {
    // 均高分配：每次把下一层放进当前最矮的一栏（同高取左），确定性且不抖。
    bandPlans.forEach((plan, index) => {
      let target = 0;
      for (let i = 1; i < stacks.length; i += 1) if (stacks[i].height < stacks[target].height) target = i;
      stacks[target].bands.push(plan);
      stacks[target].height += plan.height;
      stackOf.set(index, target);
    });
  }

  const labels = new Map<number, string[]>();
  // 只有「栏内真正相邻」的层边界才有连接件，其余边退回页脚关系串。
  const edgeIndex = indexEdges(spec, bands, edges, (boundary) => {
    const plan = bandPlans[boundary];
    if (!plan) return false;
    const stack = stacks[stackOf.get(boundary) ?? 0];
    const position = stack.bands.indexOf(plan);
    const next = stack.bands[position + 1];
    return Boolean(next) && bands.indexOf(next.band) === boundary + 1;
  });
  for (const [boundary, list] of edgeIndex.boundary) labels.set(boundary, list);

  let height = 0;
  for (const stack of stacks) {
    let stackHeight = 0;
    stack.bands.forEach((plan, position) => {
      stackHeight += plan.height;
      const global = bands.indexOf(plan.band);
      const next = stack.bands[position + 1];
      if (next) stackHeight += connectorHeight(labels.get(global) ?? [], capW, m);
    });
    stack.height = stackHeight;
    height = Math.max(height, stackHeight);
  }

  return { columns, stacks, labels, relations: edgeIndex.relations, height };
}

/** LR：层从左往右排成列；连接件是横向箭头（标签竖排，免得挤成一条）。 */
interface LrColumn {
  band: Band;
  nodes: Array<{ node: GraphNode; height: number }>;
  height: number;
}

interface LrLayout {
  columns: LrColumn[];
  labels: string[][];
  relations: string[];
  height: number;
}

function planLr(spec: DiagramSpec, bands: Band[], edges: GraphEdge[], m: Metrics): LrLayout {
  const colW = (FIGURE_HTML_WIDTH - (bands.length - 1) * LR_CONN_W) / bands.length;
  const plans = bands.map((band) => {
    const inner = Math.max(48, Math.floor(colW) - 3 - 18);
    const nodes = band.nodes.map((node) => ({ node, height: nodeHeight(node, inner, m) }));
    const chip = band.label ? lineCount(band.label, colW - 8, FONT.band) * LINE.band + 8 + 8 : 0;
    const height = chip + nodes.reduce((sum, item) => sum + item.height, 0) + Math.max(0, nodes.length - 1) * m.gap;
    return { band, nodes, height };
  });

  const index = indexEdges(spec, bands, edges, (boundary) => boundary < bands.length - 1);
  const labels = bands.slice(0, -1).map((_, position) => index.boundary.get(position) ?? []);
  let height = Math.max(...plans.map((plan) => plan.height), 0);
  for (const list of labels) {
    if (!list.length) continue;
    // 竖排标签的高度 ≈ 单行文字的自然宽度。
    height = Math.max(height, Math.round(textWidth(list.join(' / '), FONT.sub)) + 16);
  }
  return { columns: plans, labels, relations: index.relations, height };
}

/** 时序图：参与者成列、消息成行；行高按每条消息的标签折行算。 */
interface SeqLayout {
  lanes: number;
  heads: Array<{ node: GraphNode; lines: { title: number; items: number } }>;
  headHeight: number;
  messages: Array<{ edge: GraphEdge; from: number; to: number; lines: number; height: number }>;
  height: number;
}

function planSequence(spec: DiagramSpec): SeqLayout {
  const lanes = Math.max(1, spec.nodes.length);
  const laneW = FIGURE_HTML_WIDTH / lanes;
  const headInner = Math.max(40, laneW - 12 - 3 - 16);
  const heads = spec.nodes.map((node) => ({
    node,
    lines: {
      title: lineCount(node.label, headInner, FONT.node),
      items: itemsText(node) ? lineCount(itemsText(node), headInner, FONT.sub) : 0,
    },
  }));
  const headHeight = Math.max(
    42,
    ...heads.map((head) => 2 * 6 + 3 + head.lines.title * LINE.node + (head.lines.items ? 3 + head.lines.items * LINE.sub : 0)),
  );
  const index = new Map(spec.nodes.map((node, position) => [node.id, position]));
  const messages = spec.edges.map((edge) => {
    const from = index.get(edge.from) ?? 0;
    const to = index.get(edge.to) ?? 0;
    const span = Math.abs(from - to) + 1;
    const inner = Math.max(40, span * laneW - 12);
    const lines = edge.label ? lineCount(edge.label, inner, FONT.sub) : 0;
    const height = Math.max(24, lines * LINE.sub + 4);
    return { edge, from, to, lines, height };
  });
  const height = headHeight + messages.reduce((sum, message) => sum + 14 + message.height, 0);
  return { lanes, heads, headHeight, messages, height };
}

function footerSummary(spec: DiagramSpec): string {
  return `${spec.nodes.length} 个节点 · ${spec.edges.length} 条关系`;
}

function footerHeight(relations: string[]): number {
  const relLines = relations.length ? lineCount(relations.join(' · '), FIGURE_HTML_WIDTH - 2, FONT.sub) : 0;
  return FOOT_BOX + LINE.sub + (relLines ? REL_GAP + relLines * LINE.sub : 0);
}

function heightOf(spec: DiagramSpec, body: number, relations: string[]): number {
  const titleLines = lineCount(spec.title, FIGURE_HTML_WIDTH - 90, FONT.title);
  return (
    PAD_TOP +
    titleLines * LINE.title +
    HEAD_BOX +
    Math.ceil(body) +
    footerHeight(relations) +
    PAD_BOTTOM
  );
}

function styleVars(m: Metrics): string {
  return `--pad-y:${m.padY}px;--gap:${m.gap}px;--min-node-h:${m.minNodeH}px;--conn-min:${m.connMin}px`;
}

function boxHtml(node: GraphNode, weight: number, lr: boolean, solo: boolean): string {
  const items = itemsText(node);
  // 单节点行：宽度 = min(100%, 自然宽度)——内容自适应，不是固定 px 框。
  const flex = lr ? '0 0 auto' : solo ? `0 0 auto;width:min(100%,${naturalWidth(node)}px)` : `${weight} 1 0`;
  return `<div class="box" style="flex:${flex}"><div class="t">${esc(node.label)}</div>${
    items ? `<div class="s">${esc(items)}</div>` : ''
  }</div>`;
}

function chipHtml(label: string | null): string {
  return label === null || label === ''
    ? '<div class="chip blank"></div>'
    : `<div class="chip">${esc(label)}</div>`;
}

function stackHtml(plans: Array<{ plan: BandPlan; connector: string | null }>, hasChips: boolean): string {
  return plans
    .map(({ plan, connector }) => {
      const rows = plan.rows
        .map((row) => `<div class="row${row.nodes.length === 1 ? ' solo' : ''}">${row.nodes.map((node, i) => boxHtml(node, row.weights[i], false, row.nodes.length === 1)).join('')}</div>`)
        .join('');
      const band = `<div class="band">${hasChips ? chipHtml(plan.band.label) : ''}<div class="rows">${rows}</div></div>`;
      return band + (connector ?? '');
    })
    .join('');
}

function connectorHtml(labels: string[], hasChips: boolean, colWidth: number, m: Metrics): string {
  const connWidth = colWidth - (hasChips ? CHIP_W + BAND_GAP : 0);
  const height = connectorHeight(labels, capWidthOf(connWidth), m);
  const cap = labels.length ? `<div class="cap">${esc(labels.join(' / '))}</div>` : '';
  return `<div class="conn${hasChips ? '' : ' wide'}" style="min-height:${height}px"><div class="stem"></div>${cap}</div>`;
}

function htmlDocument(spec: DiagramSpec, height: number, body: string, footer: string, m: Metrics): string {
  const palette = (EXPORT_PALETTE.canvas as Record<string, { fill: string; stroke: string; text: string }>)[
    spec.style?.palette ?? 'blue'
  ] ?? EXPORT_PALETTE.canvas.blue;
  const neutral = EXPORT_PALETTE.neutral;
  const css = `
:root{--fill:${palette.fill};--stroke:${palette.stroke};--ink:${palette.text};--ink2:${EXPORT_PALETTE.textSecondary};--line:${neutral.line};--rule:${neutral.rule};--lane:${neutral.lifeline}}
html,body{margin:0;padding:0;background:${EXPORT_PALETTE.background}}
body{width:${FIGURE_HTML_WIDTH}px;color:var(--ink);font-family:"Microsoft YaHei","微软雅黑","PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",sans-serif;-webkit-font-smoothing:antialiased}
.fig{width:${FIGURE_HTML_WIDTH}px;height:${height}px;box-sizing:border-box;padding:${PAD_TOP}px 0 ${PAD_BOTTOM}px;display:flex;flex-direction:column;align-items:stretch}
.hd{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:0 0 8px;border-bottom:1px solid var(--rule);margin-bottom:12px}
.ttl{font-size:${FONT.title}px;line-height:${LINE.title}px;font-weight:700;color:var(--ink);overflow-wrap:anywhere;white-space:normal}
.kind{flex:0 0 auto;font-size:${FONT.kind}px;line-height:${LINE.kind}px;color:var(--ink2);white-space:nowrap}
.body{flex:1 1 auto;display:flex;gap:${COL_GAP}px;align-items:stretch;min-height:0}
.body.lr{gap:0}
.body.seq{flex-direction:column}
.stack{flex:1 1 0;min-width:0;display:flex;flex-direction:column}
.band{display:flex;align-items:stretch;gap:${BAND_GAP}px;flex:0 0 auto}
.chip,.chipcol{box-sizing:border-box;border-radius:8px;background:var(--stroke);color:#fff;font-size:${FONT.band}px;line-height:${LINE.band}px;font-weight:700;text-align:center;overflow-wrap:anywhere;white-space:normal}
.chip{flex:0 0 ${CHIP_W}px;display:flex;align-items:center;justify-content:center;padding:2px}
.chip.blank{background:transparent}
.chipcol{padding:4px 3px;margin-bottom:8px}
.rows{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:var(--gap)}
.row{display:flex;align-items:stretch;gap:var(--gap)}
.row.solo{justify-content:center}
.box{flex:1 1 0;min-width:0;max-width:100%;box-sizing:border-box;border:1.5px solid var(--stroke);background:var(--fill);border-radius:8px;padding:var(--pad-y) 9px;display:flex;flex-direction:column;justify-content:center;gap:3px;min-height:var(--min-node-h)}
.box .t{font-size:${FONT.node}px;line-height:${LINE.node}px;font-weight:700;color:var(--ink);overflow-wrap:anywhere;white-space:normal}
.box .s{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:anywhere;white-space:normal}
.conn{position:relative;flex:1 1 auto;min-height:var(--conn-min);margin-left:${CHIP_W + BAND_GAP}px}
.conn.wide{margin-left:0}
.conn .stem{position:absolute;left:50%;top:0;bottom:0}
.conn .stem::before{content:"";position:absolute;left:-0.75px;top:0;bottom:8px;border-left:1.5px solid var(--line)}
.conn .stem::after{content:"";position:absolute;left:-5.75px;bottom:0;border-left:5px solid transparent;border-right:5px solid transparent;border-top:7px solid var(--line)}
.conn .cap{position:absolute;left:calc(50% + 10px);top:4px;max-width:calc(50% - 14px);font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:anywhere;white-space:normal}
.colstack{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:var(--gap)}
.colstack .box{flex:0 0 auto}
.connlr{position:relative;flex:0 0 ${LR_CONN_W}px}
.connlr .stem{position:absolute;left:0;right:0;top:50%}
.connlr .stem::before{content:"";position:absolute;left:0;right:8px;top:-0.75px;border-top:1.5px solid var(--line)}
.connlr .stem::after{content:"";position:absolute;right:0;top:-4.25px;border-top:5px solid transparent;border-bottom:5px solid transparent;border-left:7px solid var(--line)}
.connlr .cap{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);writing-mode:vertical-rl;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);white-space:nowrap}
.seqgrid{flex:1 1 auto;position:relative;display:grid;grid-template-columns:repeat(var(--lanes),minmax(0,1fr));row-gap:14px;padding-bottom:2px}
.lifeline{position:absolute;top:0;bottom:0;width:1px;background:var(--lane);left:calc((var(--i) + 0.5) * 100% / var(--lanes))}
.phead{position:relative;z-index:1;margin:0 6px;box-sizing:border-box;border:1.5px solid var(--stroke);background:var(--fill);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;justify-content:center;gap:3px;min-height:42px;text-align:center}
.phead .t{font-size:${FONT.node}px;line-height:${LINE.node}px;font-weight:700;overflow-wrap:anywhere;white-space:normal}
.phead .s{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:anywhere;white-space:normal}
.msg{position:relative;z-index:1;display:flex;flex-direction:column;justify-content:center;gap:2px;min-width:0}
.msg .mlabel{align-self:center;max-width:100%;box-sizing:border-box;padding:0 4px;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);text-align:center;overflow-wrap:anywhere;white-space:normal}
.msg .mline{position:relative;height:0;border-top:1.5px solid var(--line);margin:0 8px}
.msg .mline::after{content:"";position:absolute;right:0;top:-5px;border-top:5px solid transparent;border-bottom:5px solid transparent;border-left:7px solid var(--line)}
.msg[data-dir="rtl"] .mline::after{right:auto;left:0;border-left:0;border-right:7px solid var(--line)}
.ftr{margin-top:12px;padding-top:8px;border-top:1px solid var(--rule);display:flex;flex-direction:column;gap:${REL_GAP}px;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2)}
.ftr .rel{overflow-wrap:anywhere;white-space:normal}
`;
  const title = `<div class="hd"><div class="ttl">${esc(spec.title)}</div><div class="kind">${KIND[spec.type]}</div></div>`;
  const layoutClass = spec.type === 'sequence' ? 'seq' : spec.layout === 'LR' ? 'lr' : 'tb';
  const classes = ['fig', layoutClass, ...(m.compact ? ['compact'] : [])].join(' ');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(spec.title)}</title><style>${css}</style></head><body><div class="${classes}" style="${styleVars(m)}">${title}${body}${footer}</div><script>window.__figureReady=(async()=>{if(document.fonts)await document.fonts.ready;await new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)))})();window.__figureReady.then(()=>{window.__figureReadyState=true},(e)=>{window.__figureError=String(e)});</script></body></html>`;
}

function footerHtml(spec: DiagramSpec, relations: string[]): string {
  const summary = footerSummary(spec);
  const rel = relations.length ? `<div class="rel">关系：${esc(relations.join(' · '))}</div>` : '';
  return `<div class="ftr"><div>${esc(summary)}</div>${rel}</div>`;
}

function bodyHtmlFor(spec: DiagramSpec, bands: Band[], metrics: Metrics, columns: number): { body: string; relations: string[]; height: number } {
  if (spec.type === 'sequence') {
    const seq = planSequence(spec);
    const heads = seq.heads
      .map((head, position) => {
        const items = itemsText(head.node);
        return `<div class="phead" style="grid-column:${position + 1};grid-row:1"><div class="t">${esc(head.node.label)}</div>${
          items ? `<div class="s">${esc(items)}</div>` : ''
        }</div>`;
      })
      .join('');
    const lifelines = seq.heads
      .map((_, position) => `<div class="lifeline" style="--i:${position}"></div>`)
      .join('');
    const messages = seq.messages
      .map((message, position) => {
        const low = Math.min(message.from, message.to);
        const high = Math.max(message.from, message.to);
        const dir = message.from > message.to ? ' data-dir="rtl"' : '';
        const label = message.edge.label ? `<div class="mlabel">${esc(message.edge.label)}</div>` : '';
        return `<div class="msg"${dir} style="grid-column:${low + 1} / ${high + 2};grid-row:${position + 2}">${label}<div class="mline"></div></div>`;
      })
      .join('');
    const rows = [seq.headHeight, ...seq.messages.map((message) => Math.max(24, message.height))];
    const grid =
      `<div class="seqgrid" style="--lanes:${seq.lanes};grid-template-rows:${rows
        .map((row, position) => (position === 0 ? `${row}px` : `minmax(${row}px, 1fr)`))
        .join(' ')}">${lifelines}${heads}${messages}</div>`;
    return { body: `<div class="body seq">${grid}</div>`, relations: [], height: seq.height };
  }

  if (spec.layout === 'LR') {
    const lr = planLr(spec, bands, spec.edges, metrics);
    const parts: string[] = [];
    lr.columns.forEach((column, position) => {
      const chip = column.band.label ? `<div class="chipcol">${esc(column.band.label)}</div>` : '';
      const boxes = column.nodes
        .map((item) => boxHtml(item.node, nodeWeight(item.node), true, false))
        .join('');
      parts.push(`<div class="colstack">${chip}${boxes}</div>`);
      const labels = lr.labels[position];
      if (position < lr.columns.length - 1) {
        const cap = labels?.length ? `<div class="cap">${esc(labels.join(' / '))}</div>` : '';
        parts.push(`<div class="connlr"><div class="stem"></div>${cap}</div>`);
      }
    });
    return { body: `<div class="body lr">${parts.join('')}</div>`, relations: lr.relations, height: lr.height };
  }

  const tb = planTb(spec, bands, spec.edges, columns, metrics);
  const hasChips = bands.some((band) => band.label !== null);
  const colWidth = (FIGURE_HTML_WIDTH - (columns - 1) * COL_GAP) / columns;
  const stacks = tb.stacks.map((stack) => {
    const plans = stack.bands.map((plan, position) => {
      const next = stack.bands[position + 1];
      if (!next) return { plan, connector: null };
      const global = bands.indexOf(plan.band);
      return { plan, connector: connectorHtml(tb.labels.get(global) ?? [], hasChips, colWidth, metrics) };
    });
    return `<div class="stack">${stackHtml(plans, hasChips)}</div>`;
  });
  return { body: `<div class="body tb">${stacks.join('')}</div>`, relations: tb.relations, height: tb.height };
}

/**
 * 结构 → HTML 渲染物。宽度固定为版心宽（`FIGURE_HTML_WIDTH`），高度按内容算。
 * 高度超过上限时先分栏、再紧凑、最后夹住（见 `FIGURE_HTML_MAX_HEIGHT`）。
 */
export function toHtml(spec: DiagramSpec): HtmlFigure {
  const bands = bandsOf(spec);
  const passes: Metrics[] = [NORMAL, COMPACT];
  let chosen: { body: string; relations: string[]; total: number; metrics: Metrics } | null = null;

  for (const metrics of passes) {
    const maxColumns = spec.type === 'sequence' ? 1 : 4;
    for (let columns = 1; columns <= maxColumns; columns += 1) {
      const plan = bodyHtmlFor(spec, bands, metrics, columns);
      const total = heightOf(spec, plan.height, plan.relations);
      if (!chosen || total < chosen.total) chosen = { ...plan, total, metrics };
      if (total <= FIGURE_HTML_MAX_HEIGHT) {
        chosen = { ...plan, total, metrics };
        break;
      }
    }
    if (chosen && chosen.total <= FIGURE_HTML_MAX_HEIGHT) break;
  }

  const result = chosen ?? { ...bodyHtmlFor(spec, bands, NORMAL, 1), metrics: NORMAL, total: 0 };
  const height = Math.min(FIGURE_HTML_MAX_HEIGHT, Math.max(120, Math.ceil(result.total)));
  const html = htmlDocument(spec, height, result.body, footerHtml(spec, result.relations), result.metrics);
  return { html, width: FIGURE_HTML_WIDTH, height };
}

/**
 * 渲染请求的布局盒 + 倍率：与 `toSvg()` 时代的 `figureRenderTarget()` 同一口径
 * （目标像素宽仍是 `FIGURE_TARGET_WIDTH_PX`，渲染器自己分片）。
 */
export function htmlRenderTarget(figure: { width: number; height: number }): { width: number; height: number; scale: number } {
  return { width: figure.width, height: figure.height, scale: figurePrintScale(figure.width) };
}
