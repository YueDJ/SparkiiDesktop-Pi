/**
 * 结构图的 **HTML+CSS 渲染物**（owner 方向 B：不再手写 SVG 布局）。
 *
 * 分工：
 *  - `figure-converter.ts` 负责 schema（nodes / edges / group / type）与 `.drawio` 可编辑源；
 *  - 本模块只把同一份结构变成一张 HTML：节点宽度按内容权重分配（`flex-grow`），
 *    长中文标签交给浏览器折行（`white-space:normal` + `overflow-wrap:break-word`），
 *    连线用 CSS 形状画（矢量的 SVG 只负责 .drawio，不在这里排字）。
 *  - 出图仍走 `renderDiagram` → 离屏 Chromium（300ppi / `FIGURE_TARGET_WIDTH_PX`），这里只给布局盒。
 *
 * 为什么不用 `toSvg()`：SVG 里的 `<text>` 不折行，旧布局把标签固定居中在 240×70 的
 * 框里、按 16px 字号一把画出去——同一个 25 个汉字的标签必然溢出（见交付报告里的对照图）。
 *
 * 连接线的两条硬规则（P2C）：
 *  1. **每条边都画成一个箭头**，不再汇总成「关系：A → B」一行文字：层间的边落在层边界
 *     的通道里（`dir: down/up`，跨层时的标签补上目标层名），同层的边画在本层的对等链路条
 *     上（`dir: peer`，两端节点名写在图上）。
 *  2. 同一通道里**一条边一条 lane**：竖向依次排开、横向 offset 错开；标签占右侧一条
 *     竖列（LR 是线上方一条），因此线不压标签、标签不压相邻卡片。
 *
 * **已知取舍（别误读）**：箭头是「这两个相邻层之间有这样一条关系」，**不是点对点连接**——
 * 纯 HTML 流布局没有端口坐标，线不会接到具体节点的框上，多箭头之间也只按 lane 顺序
 * （上→下 / 左→右）对标签。真要读「谁连谁」看层内对等链路条（那里写了端点名）或 `.drawio` 源。
 *
 * 确定性（同一 spec → 同一像素）：
 *  - 无随机 id、无时间戳、无动画；class 名是常量；
 *  - 行高写成整数 px（13px/17px、12px/16px），所以浏览器给出的行盒高度是可数的；
 *  - 高度由本模块**算**出来（不靠运行时测量），渲染器按这个盒出图；渲染器自己会等
 *    `document.fonts.ready`，本文件也保留 `window.__figureReady` 供别的宿主复用。
 *  - 宽度按内容权重分配（权重由字符 advance 求和得到），所以长标签的节点更宽，
 *    估计出来的行数与浏览器实际折行一致；万一估少了，节点只会变高（CSS 自适应），
 *    不会截断文字（`overflow-wrap:break-word` 兜底）。
 */
import { isDataFigure, type DiagramSpec, type GraphEdge, type GraphNode } from './figure-converter.js';
import { FIGURE_BODY_WIDTH_PX, figurePrintScale } from '../../../shared/figure-print.js';
import { FIGURE_HEIGHT_CAP_PX } from '../../../shared/figure-size.js';
import { FOOT_BOX, FONT, LINE, PAD_BOTTOM, PAD_TOP, esc, figureShell, frameHeight, headOf, headerHeight, lineCount, textWidth, type Head } from '../../../shared/figures/figure-frame.js';
import { chartFigure, dataUnitOf } from './figure-chart-html.js';

/** 文字量算与折行是两套模板共用的（见 `figure-frame.ts`）；historically 从这里导出，保留。 */
export { lineCount };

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

/** 字号刻度与行高来自共用框（`figure-frame.ts`），这里不再重复定义。 */

const REL_GAP = 4;

const CHIP_W = 62;
const BAND_GAP = 8;
const COL_GAP = 24;

/**
 * 横向（LR）版的列间通道：**横向连接段最小 56px**（与竖向连接段同一口径）。
 * 通道两侧各内缩 2px，所以通道最小 60px 时线长恰好 56px。
 */
export const LR_MIN_CHANNEL = 60;
/** 通道里线的左右内缩（线长 = 通道宽 − 2 × 内缩）。 */
const LR_LINE_INSET = 2;
/** 一条通道最多加多宽（再宽列就装不下节点了）。 */
const LR_MAX_CHANNEL = 96;
/** 没有边的层边界只留一条缝，不白占 56px。 */
const LR_EMPTY_CHANNEL = 24;
/**
 * LR 的卡片最小宽度。**92px 太窄就会把中文拦腰断开**（「主窗口 / 工 作台」「标书编写界 面」），
 * 这不是折行策略能救的，是宽度不够，所以定成硬下限：
 * 2 层：2×200 + 56 = 456 ≤ 577 装得下；
 * 3 层：3×200 + 2×56 = 712 > 577 → 自动转 TB 并在页脚说明（宁可用纵向，也不用切碎的字换横向）。
 */
export const LR_MIN_COL = 200;
/** 卡片文字区的左右内缩（边框 3px + 内边距 18px，与 `.box` 的样式一致）。 */
const CARD_INSET = 21;

/** 同通道里多条边的横向错开步长（px）；边太多时收紧，保证线仍分得开。 */
const LANE_STEP = 8;
const LANE_STEP_DENSE = 4;
/** 通道内上下内边距、相邻 lane 之间的间距（TB 的线不走流，pad 只需喘口气）。 */
const LANE_PAD_TB = 4;
const LANE_PAD_LR = 4;
const LANE_GAP = 6;
/** 层内对等链路条的一行高度（节点名小方块 + 横向箭头）。 */
const PEER_ROW_H = 17;

export interface Metrics {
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

/**
 * 卡片文字区的宽度（= 卡片宽 − 边框 3 − 内边距 18）。
 *
 * 标题要不要 `nowrap`（一行不许折）就看它：只当**整行标签能装进最窄的卡片**时才锁行，
 * 否则宁可让浏览器正常折行——锁行又装不下会变成溢出，那是更严重的错。
 */
function titleFits(label: string, inner: number): boolean {
  return inner > 0 && textWidth(label, FONT.node) + 8 <= inner;
}

const NORMAL: Metrics = { padY: 8, gap: 10, minNodeH: 52, connMin: 34, compact: false };
const COMPACT: Metrics = { padY: 6, gap: 8, minNodeH: 44, connMin: 22, compact: true };
/**
 * 第三档（第 3 批）：**只压间距，不压字**。
 *
 * 结构图的类型上限是 375px（0.46 版心高），而图 8-1 这种多层图实测天然 508px。
 * 以前只有 NORMAL/COMPACT 两档，且“装得进 4000px 就收”，根本轮不到压——于是编译器
 * 只能把整图缩到 375（字从 9pt 缩到 6.6pt）。这一档把层内边距、层间距、连接件高度
 * 一起收紧（字号刻度不动）：`padY 8→4`、`gap 10→6`、`minNodeH 52→38`、`connMin 34→16`。
 */
const TIGHT: Metrics = { padY: 4, gap: 6, minNodeH: 38, connMin: 16, compact: true };


const KIND: Record<DiagramSpec['type'], string> = {
  architecture: '架构图',
  topology: '网络拓扑',
  flowchart: '流程图',
  sequence: '时序图',
  'chart-bar': '柱状图',
  'chart-line': '折线图',
  'chart-pie': '饼图',
  'chart-radar': '雷达图',
  gantt: '甘特图',
};

/** 行首禁则与字符量算已移到 `figure-frame.ts`（两套模板共用）。 */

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
  /** 本行里最窄那张卡片的文字宽（px）：决定标题能不能锁成一行。 */
  inner: number;
}

interface BandPlan {
  band: Band;
  rows: RowPlan[];
  /** 本层内的对等链路（同层两端的边）：画在 rows 下面，仍然是箭头，不是文字行。 */
  peers: Route[];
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
    return { nodes, weights, height: nodeHeight(nodes[0], width - 1, m), inner: width - CARD_INSET };
  }
  const widths = nodes.map((_, index) => Math.max(40, Math.floor((free * weights[index]) / total) - 1));
  const height = Math.max(
    ...nodes.map((node, index) => {
      // 与浏览器同口径：宽度 = free × weight / Σweight；估高时再压 1px 保守一点。
      return nodeHeight(node, widths[index], m);
    }),
  );
  return { nodes, weights, height, inner: Math.min(...widths) - CARD_INSET };
}

/**
 * 单个节点在「只有它一行」时的自然宽度（边框盒）：文字最宽一行的宽度 + 内边距/边框
 * + 10px 余量（拉丁字宽估算偏低时不会把单行挤成两行）。150px 是视觉下限，不是布局宽。
 */
function naturalWidth(node: GraphNode): number {
  const content = Math.max(textWidth(node.label, FONT.node), textWidth(itemsText(node), FONT.sub));
  return Math.max(150, Math.ceil(content) + 3 + 18 + 10);
}

function planBand(band: Band, contentW: number, m: Metrics, hasChips: boolean, peers: Route[]): BandPlan {
  const perRow = hasChips ? 4 : 3;
  const rows = chunk(band.nodes, perRow).map((row) => planRow(row, contentW, m));
  const body = rows.reduce((sum, row) => sum + row.height, 0) + (rows.length - 1) * m.gap;
  const height = body + (peers.length ? m.gap + peersHeight(peers, contentW) : 0);
  return { band, rows, peers, height };
}

/** 对等链路条里一行多高：端点小方块 17px，标签折行时按行数长。 */
function peerRowHeight(route: Route, width: number): number {
  if (!route.label) return PEER_ROW_H;
  const inner = Math.max(48, Math.floor(width * 0.28) - 12);
  return Math.max(PEER_ROW_H, lineCount(route.label, inner, FONT.sub) * LINE.sub + 2);
}

function peersHeight(peers: Route[], width: number): number {
  if (!peers.length) return 0;
  return peers.reduce((sum, route) => sum + peerRowHeight(route, width), 0) + (peers.length - 1) * 4;
}

/* ─────────────────── 边的走线：每条边都画成箭头，不再有「关系：」文字行 ─────────────────── */

/** 一条边在图上的画法：箭头方向 + 标签文字（空串 = 只画线不标字）。 */
export interface Route {
  edge: GraphEdge;
  /** `down`/`up` = 层间通道里的竖箭头；`peer` = 层内对等链路（横向小箭头）。 */
  dir: 'down' | 'up' | 'peer';
  /** 标注文字；空串 = 这条边没有 label，只画线。 */
  label: string;
  /** 两端节点的显示名：层内对等链路必须在图上写出来，否则不知道这条线连的是谁。 */
  fromLabel: string;
  toLabel: string;
}

/** 通道里的一条 lane：一条边一个位置，线与标签都不和邻居叠。 */
export interface Lane extends Route {
  /** 标签折行数（0 = 没有标签）。 */
  lines: number;
  /** lane 高度（CSS px）。 */
  height: number;
  /** 竖直起点（相对通道内容顶）；同通道内严格递增、互不重叠。 */
  top: number;
  /** 线的横向偏移（相对通道中线，px，整数）：同通道多条边因此错开。 */
  offset: number;
}

/** 走线表：每条边要么落在某个层边界的通道里，要么落在某个层内的对等链路条上。 */
export interface RouteTable {
  /** key = 上侧层（band 下标）；value = 落在这个层边界上的边（保持 spec 顺序）。 */
  channels: Map<number, Route[]>;
  /** key = band 下标；value = 层内对等链路。 */
  peers: Map<number, Route[]>;
}

function bandIndexOf(bands: Band[]): Map<string, number> {
  const index = new Map<string, number>();
  bands.forEach((band, position) => band.nodes.forEach((node) => index.set(node.id, position)));
  return index;
}

/**
 * 标签文字：有 label 就照写；**隔层**的边在前面补上目标层名——
 * 画在第 1 层边界上的箭头如果不写目标层，读者会以为它只到第 2 层。
 * 没有 label 的边一律不写字（只画线）。
 */
function routeLabelOf(spec: DiagramSpec, bands: Band[], edge: GraphEdge, from: number, to: number): string {
  const raw = edge.label?.trim() ?? '';
  if (!raw) return '';
  if (to <= from + 1 && to >= from - 1) return raw;
  const layer = bands[to]?.label ?? spec.nodes.find((node) => node.id === edge.to)?.label ?? '';
  return layer ? `${layer}：${raw}` : raw;
}

/**
 * 每条边都拿到一个画法（绝不再汇总成「关系：A → B」一行文字）。
 *
 * `below` / `above` 回答“这一层的下面/上面还有没有相邻层可落”：单栏 TB 恒为真；
 * 分栏时同一栏里不相邻的层没有通道可落，那条边退回本层的对等链路条（仍然是箭头）。
 */
function routeEdges(
  spec: DiagramSpec,
  bands: Band[],
  edges: GraphEdge[],
  below: (band: number) => boolean,
  above: (band: number) => boolean,
): RouteTable {
  const index = bandIndexOf(bands);
  const channels = new Map<number, Route[]>();
  const peers = new Map<number, Route[]>();
  const push = (map: Map<number, Route[]>, key: number, route: Route) => {
    const list = map.get(key);
    if (list) list.push(route);
    else map.set(key, [route]);
  };
  const nameOf = (id: string) => spec.nodes.find((node) => node.id === id)?.label ?? id;
  for (const edge of edges) {
    const from = index.get(edge.from);
    const to = index.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const route: Route = {
      edge,
      dir: 'down',
      label: routeLabelOf(spec, bands, edge, from, to),
      fromLabel: nameOf(edge.from),
      toLabel: nameOf(edge.to),
    };
    if (from === to) push(peers, from, { ...route, dir: 'peer' });
    else if (to > from) push(below(from) ? channels : peers, from, route);
    else if (above(from)) push(channels, from - 1, { ...route, dir: 'up' });
    else push(peers, from, { ...route, dir: 'peer' });
  }
  return { channels, peers };
}

/** lane 高度：TB 的竖线是独立绝对定位的（只占标签行），LR 的横线在流里（多占 4px）。 */
function laneHeightOf(lines: number, mode: 'tb' | 'lr'): number {
  if (!lines) return 2;
  return lines * LINE.sub + (mode === 'lr' ? 4 : 0);
}

/**
 * 一个层间通道的 lane 规划：
 *  - 每条边一条 lane，竖直方向依次往下排（`top` 严格递增、互不重叠）；
 *  - 横向 offset 以通道中线为中心错开（整数 px），同通道多条线不重合；
 *  - 标签排在通道右半侧一条竖列里，因此标签永远压不到线上。
 */
function planLane(
  routes: Route[],
  capWidth: (spread: number) => number,
  connMin: number,
  mode: 'tb' | 'lr',
): { lanes: Lane[]; height: number; spread: number } {
  const step = routes.length > 8 ? LANE_STEP_DENSE : LANE_STEP;
  const spread = ((routes.length - 1) * step) / 2;
  const width = Math.max(40, capWidth(spread));
  const pad = mode === 'lr' ? LANE_PAD_LR : LANE_PAD_TB;
  let top = pad;
  const lanes = routes.map((route, position) => {
    const lines = route.label ? lineCount(route.label, width, FONT.sub) : 0;
    const height = laneHeightOf(lines, mode);
    const lane: Lane = { ...route, lines, height, top, offset: (2 * position - (routes.length - 1)) * (step / 2) };
    top += height + LANE_GAP;
    return lane;
  });
  const content = lanes.length ? top - LANE_GAP + pad : pad * 2;
  return { lanes, height: Math.max(connMin, content), spread };
}

/** 中线左右的 px 偏移写成 CSS（负数写成 `calc(50% - 8px)`，不写 `+ -8px`）。 */
function offCenter(offset: number): string {
  if (!offset) return '50%';
  return offset > 0 ? `calc(50% + ${offset}px)` : `calc(50% - ${-offset}px)`;
}

/** TB：层从上往下堆；层数太多（估计高度超上限）时把层分成多栏并排。 */
interface TbChannel {
  lanes: Lane[];
  height: number;
  spread: number;
}

interface TbLayout {
  columns: number;
  stacks: Array<{ bands: BandPlan[]; height: number }>;
  /** key = 上侧层的 band 下标。 */
  channels: Map<number, TbChannel>;
  peers: Map<number, Route[]>;
  height: number;
}

export function tbPlan(spec: DiagramSpec, bands: Band[], edges: GraphEdge[], columns: number, m: Metrics = NORMAL): TbLayout {
  const hasChips = bands.some((band) => band.label !== null);
  const colW = (FIGURE_HTML_WIDTH - (columns - 1) * COL_GAP) / columns;
  const contentW = colW - (hasChips ? CHIP_W + BAND_GAP : 0);

  // 1) 先按“还没有对等链路条”的高度分栏：分栏是几何问题，不该被走线反推。
  const bare = bands.map((band) => planBand(band, contentW, m, hasChips, []));
  const stacks: Array<{ bands: BandPlan[]; height: number }> = Array.from({ length: columns }, () => ({ bands: [], height: 0 }));
  const slotOf = new Map<number, { stack: number; position: number }>();
  bare.forEach((plan, index) => {
    // 均高分配：每次把下一层放进当前最矮的一栏（同高取左），确定性且不抖。
    let target = 0;
    for (let i = 1; i < stacks.length; i += 1) if (stacks[i].height < stacks[target].height) target = i;
    slotOf.set(index, { stack: target, position: stacks[target].bands.length });
    stacks[target].bands.push(plan);
    stacks[target].height += plan.height;
  });

  // 2) 走线：同一栏里下面还有层才有通道，否则退回本层的对等链路条。
  const table = routeEdges(
    spec,
    bands,
    edges,
    (band) => {
      const slot = slotOf.get(band);
      if (!slot) return false;
      return slot.position < stacks[slot.stack].bands.length - 1;
    },
    (band) => (slotOf.get(band)?.position ?? 0) > 0,
  );

  // 3) 把对等链路条算进层高（挂在该层 rows 下面）。
  bands.forEach((band, index) => {
    const slot = slotOf.get(index);
    if (!slot) return;
    stacks[slot.stack].bands[slot.position] = planBand(band, contentW, m, hasChips, table.peers.get(index) ?? []);
  });

  // 4) 每条层边界一个通道：lane 规划 + 通道高度。
  const channels = new Map<number, TbChannel>();
  for (const stack of stacks) {
    stack.bands.forEach((plan, position) => {
      if (!stack.bands[position + 1]) return;
      const global = bands.indexOf(plan.band);
      channels.set(
        global,
        planLane(table.channels.get(global) ?? [], (spread) => contentW / 2 - spread - 14, m.connMin, 'tb'),
      );
    });
  }

  let height = 0;
  for (const stack of stacks) {
    let stackHeight = 0;
    stack.bands.forEach((plan, position) => {
      stackHeight += plan.height;
      if (!stack.bands[position + 1]) return;
      const global = bands.indexOf(plan.band);
      stackHeight += channels.get(global)?.height ?? m.connMin;
    });
    stack.height = stackHeight;
    height = Math.max(height, stackHeight);
  }

  return { columns, stacks, channels, peers: table.peers, height };
}

/** LR：层从左往右排成列；列间通道里是横向箭头 + 折行标签。 */
interface LrColumn {
  band: Band;
  width: number;
  nodes: Array<{ node: GraphNode; height: number }>;
  peers: Route[];
  height: number;
}

export interface LrChannel {
  boundary: number;
  width: number;
  height: number;
  lanes: Lane[];
}

export interface LrLayout {
  columns: LrColumn[];
  channels: LrChannel[];
  peers: Map<number, Route[]>;
  /** 列宽装不下（层太多）时为 false：调用方显式降级到 TB，不许把列挤扁。 */
  fits: boolean;
  height: number;
}

/**
 * 通道宽度：先看标签要多宽（最长标签打算两行折完），再夹在
 * `[LR_MIN_CHANNEL, LR_MAX_CHANNEL]`——**横向连接段至少 56px** 是硬下限。
 */
function channelWidthOf(routes: Route[]): number {
  if (!routes.length) return LR_EMPTY_CHANNEL;
  const widest = routes.reduce((max, route) => Math.max(max, route.label ? textWidth(route.label, FONT.sub) : 0), 0);
  return Math.max(LR_MIN_CHANNEL, Math.min(LR_MAX_CHANNEL, Math.ceil(widest / 2) + 8));
}

export function lrPlan(spec: DiagramSpec, bands: Band[], edges: GraphEdge[], m: Metrics = NORMAL): LrLayout {
  const table = routeEdges(spec, bands, edges, () => true, () => true);
  const widths = bands.slice(1).map((_, position) => channelWidthOf(table.channels.get(position) ?? []));
  const width = Math.max(48, Math.floor((FIGURE_HTML_WIDTH - widths.reduce((sum, w) => sum + w, 0)) / Math.max(1, bands.length)));
  const inner = Math.max(40, width - CARD_INSET);

  const columns = bands.map((band, position) => {
    const nodes = band.nodes.map((node) => ({ node, height: nodeHeight(node, inner, m) }));
    const peers = table.peers.get(position) ?? [];
    // 列内是垂直堆叠（`.colstack{gap:var(--gap)}`）：分层标签、节点堆、对等链路条
    // 每块之间都隔一个 gap——这就是浏览器真正的高度，不能少算（少算就是裁切）。
    const chip = band.label ? lineCount(band.label, width - 10, FONT.band) * LINE.band + 8 : 0;
    const blocks = [
      chip,
      nodes.reduce((sum, item) => sum + item.height, 0) + Math.max(0, nodes.length - 1) * m.gap,
      peers.length ? peersHeight(peers, width) : 0,
    ].filter((value) => value > 0);
    const height = blocks.reduce((sum, value) => sum + value, 0) + Math.max(0, blocks.length - 1) * m.gap;
    return { band, width, nodes, peers, height };
  });

  const channels: LrChannel[] = widths.map((channelWidth, position) => {
    const planned = planLane(
      table.channels.get(position) ?? [],
      () => channelWidth - 2 * LR_LINE_INSET - 4,
      m.connMin,
      'lr',
    );
    return { boundary: position, width: channelWidth, height: planned.height, lanes: planned.lanes };
  });

  const height = Math.max(0, ...columns.map((column) => column.height), ...channels.map((channel) => channel.height));
  return { columns, channels, peers: table.peers, fits: width >= LR_MIN_COL, height };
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

/**
 * 页脚：结构图**默认什么都不印**——图内不解释任何渲染/统计信息。
 *
 * 两条都属于「我方引擎的行话」，不是图的内容：
 *  - 「6 个节点 · 6 条关系」是开发视角的统计元信息；
 *  - 「4 个分层横向放不下，已自动改为纵向（TB）排版」是布局引擎的决策过程。
 * 投标文件里读者（评审专家）宁可看到一张安静的图，也不需要知道我们是怎么排的。
 * 数据图那边同口径（见 `figure-chart-html.ts` 的 `CHART_FOOTER_SUMMARY`）。
 *
 * 要调试（看统计行 + 转版说明）就把下面这个开关打开（默认关），生产输出保持空白。
 */
export const STRUCTURE_FOOTER_SUMMARY = false;

function footerSummary(spec: DiagramSpec): string {
  return `${spec.nodes.length} 个节点 · ${spec.edges.length} 条关系`;
}

/**
 * 页脚要印的行：默认一行也不印（连 `.ftr` 整块都不出）。
 * 开关打开时把统计行与排版说明（`notes`）一起印出来，方便对照图看引擎做了什么。
 */
function footerLines(spec: DiagramSpec, notes: string[]): string[] {
  if (!STRUCTURE_FOOTER_SUMMARY) return [];
  return [footerSummary(spec), ...notes];
}

function footerHeight(spec: DiagramSpec, notes: string[]): number {
  const lines = footerLines(spec, notes);
  if (!lines.length) return 0;
  return FOOT_BOX + lineCount(lines.join(' · '), FIGURE_HTML_WIDTH - 2, FONT.sub) * LINE.sub;
}

function heightOf(spec: DiagramSpec, body: number, notes: string[], head: Head): number {
  return (
    PAD_TOP +
    headerHeight(spec.title, FIGURE_HTML_WIDTH, head) +
    Math.ceil(body) +
    footerHeight(spec, notes) +
    PAD_BOTTOM
  );
}

function styleVars(m: Metrics): string {
  return `--pad-y:${m.padY}px;--gap:${m.gap}px;--min-node-h:${m.minNodeH}px;--conn-min:${m.connMin}px`;
}

/**
 * 一张卡片。`inner` = 这张卡片（同一行里最窄那张）的文字宽：标题能整行装下就
 * 给它 `nowrap`（避免「主窗口 / 工 作台」这种为了凑行把词拆开），装不下就正常折行。
 */
function boxHtml(node: GraphNode, weight: number, lr: boolean, solo: boolean, inner: number): string {
  const items = itemsText(node);
  // 单节点行：宽度 = min(100%, 自然宽度)——内容自适应，不是固定 px 框。
  const flex = lr ? '0 0 auto' : solo ? `0 0 auto;width:min(100%,${naturalWidth(node)}px)` : `${weight} 1 0`;
  const title = titleFits(node.label, inner) ? 't nowrap' : 't';
  return `<div class="box" style="flex:${flex}"><div class="${title}">${esc(node.label)}</div>${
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
        .map((row) => `<div class="row${row.nodes.length === 1 ? ' solo' : ''}">${row.nodes.map((node, i) => boxHtml(node, row.weights[i], false, row.nodes.length === 1, row.inner)).join('')}</div>`)
        .join('');
      const band = `<div class="band">${hasChips ? chipHtml(plan.band.label) : ''}<div class="rows">${rows}${peersHtml(plan.peers)}</div></div>`;
      return band + (connector ?? '');
    })
    .join('');
}

/** 层内对等链路：`[源] ——箭头——> [目标]`，标签写在线上面，不压线。 */
function peersHtml(routes: Route[]): string {
  if (!routes.length) return '';
  const rows = routes.map((route) => {
    const cap = route.label ? `<div class="pt">${esc(route.label)}</div>` : '';
    return `<div class="peer"><span class="pn">${esc(route.fromLabel)}</span><span class="pa">${cap}<div class="pl"></div></span><span class="pn">${esc(route.toLabel)}</span></div>`;
  });
  return `<div class="peers">${rows.join('')}</div>`;
}

/** TB 层间通道：每条边一根竖箭头（各自 offset）+ 右侧一条标签列（每标签一个 lane）。 */
/** TB 层间通道：每条边一根竖箭头（各自 offset）+ 右侧一条标签列（每标签一个 lane）。 */
function tbChannelHtml(channel: TbChannel, hasChips: boolean): string {
  const buses = channel.lanes.length
    ? channel.lanes
        .map((lane) => `<div class="bus${lane.dir === 'up' ? ' up' : ''}" style="left:${offCenter(lane.offset)}"></div>`)
        .join('')
    : `<div class="bus" style="left:50%"></div>`;
  const caps = channel.lanes
    .filter((lane) => lane.label)
    .map(
      (lane) =>
        `<div class="cap" style="left:calc(50% + ${channel.spread + 10}px);top:${lane.top}px;max-width:calc(50% - ${channel.spread + 14}px)">${esc(lane.label)}</div>`,
    )
    .join('');
  return `<div class="conn${hasChips ? '' : ' wide'}" style="min-height:${channel.height}px">${buses}${caps}</div>`;
}

/** LR 列间通道：每条边一条 lane（自己的 y），标签在线上方折行，箭头在右端（回流朝左）。 */
function lrChannelHtml(channel: LrChannel): string {
  const lanes = channel.lanes
    .map(
      (lane) =>
        `<div class="lane">${lane.label ? `<div class="cap">${esc(lane.label)}</div>` : ''}<div class="ln${lane.dir === 'up' ? ' up' : ''}"></div></div>`,
    )
    .join('');
  return `<div class="connlr" style="flex:0 0 ${channel.width}px">${lanes}</div>`;
}

/**
 * 结构图各版式自己的布局类。**共用框**（底色/字体/标题区/页脚）在
 * `figure-frame.ts` 的 `baseCss()` 里，与数据图同一份。
 */
function structureCss(): string {
  return `
.body{flex:1 1 auto;display:flex;gap:${COL_GAP}px;align-items:stretch;min-height:0}
.body.lr{gap:0}
.body.seq{flex-direction:column}
.stack{flex:1 1 0;min-width:0;display:flex;flex-direction:column}
.band{display:flex;align-items:stretch;gap:${BAND_GAP}px;flex:0 0 auto}
.chip,.chipcol{box-sizing:border-box;border-radius:8px;background:var(--stroke);color:#fff;font-size:${FONT.band}px;line-height:${LINE.band}px;font-weight:700;text-align:center;overflow-wrap:break-word;word-break:normal;white-space:normal}
.chip{flex:0 0 ${CHIP_W}px;display:flex;align-items:center;justify-content:center;padding:2px}
.chip.blank{background:transparent}
.chipcol{padding:4px 3px}
.rows{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:var(--gap)}
.row{display:flex;align-items:stretch;gap:var(--gap)}
.row.solo{justify-content:center}
.box{flex:1 1 0;min-width:0;max-width:100%;box-sizing:border-box;border:1.5px solid var(--stroke);background:var(--fill);border-radius:8px;padding:var(--pad-y) 9px;display:flex;flex-direction:column;justify-content:center;gap:3px;min-height:var(--min-node-h)}
.box .t{font-size:${FONT.node}px;line-height:${LINE.node}px;font-weight:700;color:var(--ink);overflow-wrap:break-word;word-break:normal;white-space:normal}
.box .t.nowrap{white-space:nowrap}
.box .s{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:break-word;word-break:normal;white-space:normal}
.conn{position:relative;flex:1 1 auto;min-height:var(--conn-min);margin-left:${CHIP_W + BAND_GAP}px}
.conn.wide{margin-left:0}
.conn .bus{position:absolute;top:0;bottom:0;width:0}
.conn .bus::before{content:"";position:absolute;left:-0.75px;top:0;bottom:8px;border-left:1.5px solid var(--line)}
.conn .bus::after{content:"";position:absolute;left:-5.75px;bottom:0;border-left:5px solid transparent;border-right:5px solid transparent;border-top:7px solid var(--line)}
.conn .bus.up::before{top:8px;bottom:0}
.conn .bus.up::after{top:0;bottom:auto;border-top:0;border-bottom:7px solid var(--line)}
.conn .cap{position:absolute;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:break-word;word-break:normal;white-space:normal}
.peers{display:flex;flex-direction:column;gap:4px}
.peer{display:flex;align-items:stretch;gap:6px;min-width:0}
.peer .pn{flex:0 1 auto;max-width:36%;box-sizing:border-box;display:flex;align-items:center;padding:0 5px;border:1px solid var(--rule);border-radius:4px;background:#fff;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:break-word;word-break:normal;white-space:normal}
.peer .pa{flex:1 1 auto;min-width:26px;display:flex;flex-direction:column;justify-content:center;gap:1px}
.peer .pa .pt{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);text-align:center;overflow-wrap:break-word;word-break:normal;white-space:normal}
.peer .pa .pl{position:relative;height:0;border-top:1.5px solid var(--line);margin:0 2px}
.peer .pa .pl::after{content:"";position:absolute;right:0;top:-5.75px;border-top:5px solid transparent;border-bottom:5px solid transparent;border-left:7px solid var(--line)}
.colstack{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:var(--gap)}
.colstack .box{flex:0 0 auto}
.connlr{flex:0 0 auto;display:flex;flex-direction:column;justify-content:space-evenly;gap:${LANE_GAP}px;padding:4px 0}
.connlr .lane{display:flex;flex-direction:column;gap:2px;min-width:0}
.connlr .cap{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);text-align:center;overflow-wrap:break-word;word-break:normal;white-space:normal;padding:0 2px}
.connlr .ln{position:relative;height:0;border-top:1.5px solid var(--line);margin:0 ${LR_LINE_INSET}px}
.connlr .ln::after{content:"";position:absolute;right:0;top:-5.75px;border-top:5px solid transparent;border-bottom:5px solid transparent;border-left:7px solid var(--line)}
.connlr .ln.up::after{right:auto;left:0;border-left:0;border-right:7px solid var(--line)}
.seqgrid{flex:1 1 auto;position:relative;display:grid;grid-template-columns:repeat(var(--lanes),minmax(0,1fr));row-gap:14px;padding-bottom:2px}
.lifeline{position:absolute;top:0;bottom:0;width:1px;background:var(--lane);left:calc((var(--i) + 0.5) * 100% / var(--lanes))}
.phead{position:relative;z-index:1;margin:0 6px;box-sizing:border-box;border:1.5px solid var(--stroke);background:var(--fill);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;justify-content:center;gap:3px;min-height:42px;text-align:center}
.phead .t{font-size:${FONT.node}px;line-height:${LINE.node}px;font-weight:700;overflow-wrap:break-word;word-break:normal;white-space:normal}
.phead .s{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:break-word;word-break:normal;white-space:normal}
.msg{position:relative;z-index:1;display:flex;flex-direction:column;justify-content:center;gap:2px;min-width:0}
.msg .mlabel{align-self:center;max-width:100%;box-sizing:border-box;padding:0 4px;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);text-align:center;overflow-wrap:break-word;word-break:normal;white-space:normal}
.msg .mline{position:relative;height:0;border-top:1.5px solid var(--line);margin:0 8px}
.msg .mline::after{content:"";position:absolute;right:0;top:-5px;border-top:5px solid transparent;border-bottom:5px solid transparent;border-left:7px solid var(--line)}
.msg[data-dir="rtl"] .mline::after{right:auto;left:0;border-left:0;border-right:7px solid var(--line)}
.ftr{gap:${REL_GAP}px}
.ftr .rel{overflow-wrap:break-word;word-break:normal;white-space:normal}
`;
}

function htmlDocument(spec: DiagramSpec, height: number, body: string, footer: string, m: Metrics, layout: 'TB' | 'LR'): string {
  const layoutClass = spec.type === 'sequence' ? 'seq' : layout === 'LR' ? 'lr' : 'tb';
  return figureShell({
    spec,
    // 结构图没有「单位」这个概念：Unit 段传 undefined，不为统一硬塞。
    head: headOf(spec, undefined, KIND[spec.type]),
    height,
    body,
    footer,
    figClass: [layoutClass, ...(m.compact ? ['compact'] : [])].join(' '),
    styleVars: styleVars(m),
    extraCss: structureCss(),
    width: FIGURE_HTML_WIDTH,
  });
}

/**
 * LR 降级提示：层太多时列宽会低于 `LR_MIN_COL`（或总高超上限），
 * 这时**显式**改成纵向排版并把原因写在页脚——不许隐式把列挤扁。
 */
function degradeNote(bands: Band[]): string {
  return `本图 ${bands.length} 个分层在横向（LR）下放不下（列宽不足 ${LR_MIN_COL}px 或超出图高上限），已自动改为纵向（TB）排版`;
}

function footerHtml(spec: DiagramSpec, notes: string[]): string {
  const lines = footerLines(spec, notes);
  // 没有要印的内容就整块不出页脚：不留空横线，也不占高度。
  if (!lines.length) return '';
  return `<div class="ftr"><div class="rel">${esc(lines.join(' · '))}</div></div>`;
}

function bodyHtmlFor(
  spec: DiagramSpec,
  bands: Band[],
  metrics: Metrics,
  columns: number,
  layout: 'TB' | 'LR',
): { body: string; height: number } {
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
    return { body: `<div class="body seq">${grid}</div>`, height: seq.height };
  }

  if (layout === 'LR') {
    const lr = lrPlan(spec, bands, spec.edges, metrics);
    const parts: string[] = [];
    lr.columns.forEach((column, position) => {
      const chip = column.band.label ? `<div class="chipcol">${esc(column.band.label)}</div>` : '';
      const boxes = column.nodes
        .map((item) => boxHtml(item.node, nodeWeight(item.node), true, false, column.width - CARD_INSET))
        .join('');
      parts.push(`<div class="colstack">${chip}${boxes}${peersHtml(column.peers)}</div>`);
      const channel = lr.channels[position];
      if (channel) parts.push(lrChannelHtml(channel));
    });
    return { body: `<div class="body lr">${parts.join('')}</div>`, height: lr.height };
  }

  const tb = tbPlan(spec, bands, spec.edges, columns, metrics);
  const hasChips = bands.some((band) => band.label !== null);
  const stacks = tb.stacks.map((stack) => {
    const plans = stack.bands.map((plan, position) => {
      const next = stack.bands[position + 1];
      if (!next) return { plan, connector: null };
      const global = bands.indexOf(plan.band);
      const channel = tb.channels.get(global);
      return {
        plan,
        connector: tbChannelHtml(channel ?? { lanes: [], height: metrics.connMin, spread: 0 }, hasChips),
      };
    });
    return `<div class="stack">${stackHtml(plans, hasChips)}</div>`;
  });
  return { body: `<div class="body tb">${stacks.join('')}</div>`, height: tb.height };
}

/**
 * 结构 → HTML 渲染物。宽度固定为版心宽（`FIGURE_HTML_WIDTH`），高度按内容算。
 * 高度超过上限时先分栏、再紧凑、最后夹住（见 `FIGURE_HTML_MAX_HEIGHT`）。
 */
export function toHtml(spec: DiagramSpec): HtmlFigure {
  // 数据图/甘特图：svg 画数据，外层还是同一套图头/页脚共用框。
  if (isDataFigure(spec.type)) {
    const chart = chartFigure(spec);
    const head = headOf(spec, dataUnitOf(spec), KIND[spec.type]);
    // 主体高度 + 共用框（图头/页脚）：少算这一步会让 .fig 内容溢出、footer 被裁。
    const height = Math.min(
      FIGURE_HTML_MAX_HEIGHT,
      Math.max(120, Math.ceil(frameHeight(spec.title, FIGURE_HTML_WIDTH, 1, head) + chart.height)),
    );
    const html = figureShell({
      spec,
      head,
      height,
      body: `<div class="body chart">${chart.svg}</div>`,
      footer: chart.footer,
      figClass: 'chart',
      extraCss: chart.css,
      width: FIGURE_HTML_WIDTH,
    });
    return { html, width: FIGURE_HTML_WIDTH, height };
  }
  const bands = bandsOf(spec);
  // 版式先定：LR 放不下（列宽 < LR_MIN_COL）就显式降级到 TB，并在页脚写明白。
  const wantsLr =
    spec.layout === 'LR' && spec.type !== 'sequence' && lrPlan(spec, bands, spec.edges, NORMAL).fits;
  let layout: 'TB' | 'LR' = wantsLr ? 'LR' : 'TB';
  let notes = wantsLr || spec.layout !== 'LR' || spec.type === 'sequence' ? [] : [degradeNote(bands)];

  let result = attempt(spec, bands, layout, notes);
  if (layout === 'LR' && result.total > FIGURE_HTML_MAX_HEIGHT) {
    // 列宽够了但总高超上限（节点太多）：同样显式降级，不夹平。
    layout = 'TB';
    notes = [degradeNote(bands)];
    result = attempt(spec, bands, layout, notes);
  }

  const height = Math.min(FIGURE_HTML_MAX_HEIGHT, Math.max(120, Math.ceil(result.total)));
  const html = htmlDocument(spec, height, result.body, footerHtml(spec, notes), result.metrics, layout);
  return { html, width: FIGURE_HTML_WIDTH, height };
}

/**
 * 一次完整布局尝试：**先少栏、再紧档**，返回“装得进**类型上限**的最优解”。
 *
 * 顺序是产品决定：层数/栏数是版面结构（一变读者就认不出这是同一张图），
 * 间距/内边距只是疏密。所以 1 栏先试 NORMAL → COMPACT → TIGHT 三档，
 * 三档都装不下 375px 才分 2 栏（再不行 3、4 栏）。
 *
 * `FIGURE_HTML_MAX_HEIGHT`（4000）只当兜底：超过它是渲染/印刷层面的畸形图，不是排版的输。
 */
function attempt(
  spec: DiagramSpec,
  bands: Band[],
  layout: 'TB' | 'LR',
  notes: string[],
  target: number = FIGURE_HEIGHT_CAP_PX.structure,
): { body: string; total: number; metrics: Metrics } {
  const passes: Metrics[] = [NORMAL, COMPACT, TIGHT];
  const head = headOf(spec, undefined, KIND[spec.type]);
  const columnsOf = () => (spec.type === 'sequence' || layout === 'LR' ? 1 : 4);
  let best: { body: string; total: number; metrics: Metrics } | null = null;

  for (let columns = 1; columns <= columnsOf(); columns += 1) {
    let bestHere: { body: string; total: number; metrics: Metrics } | null = null;
    for (const metrics of passes) {
      const plan = bodyHtmlFor(spec, bands, metrics, columns, layout);
      const total = heightOf(spec, plan.height, notes, head);
      if (!bestHere || total < bestHere.total) bestHere = { body: plan.body, total, metrics };
      // 命中类型上限就收（同栏数下 NORMAL → COMPACT → TIGHT 已从松到紧试过）。
      if (total <= target) break;
    }
    const hit = bestHere && bestHere.total <= target;
    if (bestHere && (!best || bestHere.total < best.total)) best = bestHere;
    if (hit) break;
  }

  return best ?? { ...bodyHtmlFor(spec, bands, NORMAL, 1, layout), metrics: NORMAL, total: 0 };
}

/**
 * 渲染请求的布局盒 + 倍率：与 `toSvg()` 时代的 `figureRenderTarget()` 同一口径
 * （目标像素宽仍是 `FIGURE_TARGET_WIDTH_PX`，渲染器自己分片）。
 */export function htmlRenderTarget(figure: { width: number; height: number }): { width: number; height: number; scale: number } {
  return { width: figure.width, height: figure.height, scale: figurePrintScale(figure.width) };
}

/**
 * 数据图体检 —— 导出体检（`{ok,docx,warnings}`）里那几条「图」的提示就来自这里。
 *
 * 只查**能查清的事实**（不猜数据对不对）：
 *  1. 没有 `source`：数据图必须写明出处（表 2-1 / input/requirements.json / 我方业绩统计）；
 *  2. 一个数都没有：图还是要画（画成空图），但必须告诉用户这张图是空的；
 *  3. 系列数据点少于类目：缺的类目不画（不插值、不补 0），也要说一句。
 *
 * 结构图（架构/拓扑/流程/时序）不体检：它们画的是关系，没有「数据来源」这回事。
 */
export function figureWarnings(spec: DiagramSpec): string[] {
  if (!isDataFigure(spec.type)) return [];
  const out: string[] = [];
  const title = spec.title;
  if (!String(spec.source ?? '').trim()) out.push(`数据图「${title}」未注明数据来源`);

  const hasValue = (values: Array<number | null> | undefined) =>
    Boolean(values?.some((value) => typeof value === 'number'));

  if (spec.type === 'chart-bar' || spec.type === 'chart-line') {
    const categories = spec.categories ?? [];
    const series = spec.series ?? [];
    if (!categories.length || !series.some((s) => hasValue(s.values))) {
      out.push(`数据图「${title}」没有任何数据`);
      return out;
    }
    series.forEach((s, index) => {
      if (s.values.length < categories.length) {
        out.push(
          `数据图「${title}」第 ${index + 1} 个系列（${s.name}）只有 ${s.values.length} 个数据点，少于 ${categories.length} 个类目，缺的类目不画`,
        );
      }
    });
  } else if (spec.type === 'chart-pie') {
    if (!(spec.items ?? []).some((item) => typeof item.value === 'number')) {
      out.push(`数据图「${title}」没有任何数据`);
    }
  } else if (spec.type === 'chart-radar') {
    if (!(spec.indicators ?? []).length || !(spec.series ?? []).some((s) => hasValue(s.values))) {
      out.push(`数据图「${title}」没有任何数据`);
    }
  } else if (!(spec.tasks ?? []).length) {
    out.push(`数据图「${title}」没有任何数据`);
  }
  return out;
}
