/**
 * 分层架构图（`architecture` / `topology`）的**等宽分层带**模板。
 *
 * 为什么另起一个模块：`figure-html.ts` 的 TB/LR 把节点宽度按内容权重分配（`nodeWeight` →
 * `flex-grow`），所以"一层只有一个节点"时卡片宽度跟着文字长短走，一排浮动的盒子——不像
 * 分层架构图。owner 的口径是"宽度由层级结构决定、文字在格子里折行"，那是另一套几何
 * （满宽层带 + 层内 N 等分）。
 *
 * 两版几何（`BandStyle`，owner 定档：architecture 走 `equal`，topology 走 `foundation`）：
 *  - `equal`（A 等宽分层带）：每层一条满宽横带，左端层名色块，层内组件 N 等分
 *    （3 个三等分、5 个五等分），格子等宽等高，文字折行；层间固定间距画竖箭头；
 *  - `foundation`（B 根基式）：与边无关的层（标准规范/安全保障这类"体系"、"区域"）
 *    变成贯穿主体两侧的立柱，最底层当地基（满宽、加重的框），其余层是带图例的分组框。
 *    **没有这种横切层时自动退回 `equal`**——所以 topology 默认给 foundation 也不会画出怪图。
 *
 * 可选的组装饰（`groupCards`，默认关）：层带里同一节点的相邻格子加一圈浅底外框 + 组名。
 * 默认只有一种视觉（owner：`C 不做成独立风格`），需要"层里还能看出组"时才打开。
 *
 * 共同遵守的硬约束：
 *  - 布局盒宽 = 版心宽 `FIGURE_BODY_WIDTH_PX`（577 逻辑 px），最后一格贴到右边界，不留空边；
 *  - 层内格子**等宽等高**（等高在同层内成立；跨层按各层文字量取本层最大高度）；
 *  - 文字超长折行，不缩字号、不省略号；图内最小字 12px（= 9pt），字号刻度全部来自
 *    `figure-frame.ts` 的 `FONT`；**不许为了塞内容把字号压到 9pt 以下**（装不下就报
 *    `bandFitWarning()`，由导出体检点名）；
 *  - 图内不印标题、不印统计、不印单位（结构图没有"单位"这回事）：题注负责；
 *  - 确定性：所有高度由本模块**算**出来并写成整数 px（不靠运行时测量），无随机 id、
 *    无时间戳、无动画。
 *
 * 边的三条规则（与旧 TB 一致，不丢信息）：
 *  1. **相邻层**的边 → 层间通道里一根竖箭头（多边横向错开），标签在箭头右侧；
 *  2. **隔层**的边 → 画在靠下那个边界上，标签前面补目标层名（否则会被读成只到下一层）；
 *  3. **同层**的边 → 层内对等链路条（`[源] ——标签——> [目标]`），写在格子下面。
 */
import { type DiagramSpec, type GraphEdge, isDataFigure } from './figure-converter.js';
import { FIGURE_BODY_WIDTH_PX } from '../figure-print.js';
import { FIGURE_HEIGHT_CAP_PX } from '../figure-size.js';
import {
  FONT,
  LINE,
  PAD_BOTTOM,
  PAD_TOP,
  esc,
  figureShell,
  headOf,
  headerHeight,
  lineCount,
  textWidth,
  toneClassOf,
} from './figure-frame.js';
import { KIND, bandsOf, type Band } from './figure-bands.js';
import type { HtmlFigure } from './figure-html.js';

/** 层带的两版几何。 */
export type BandStyle = 'equal' | 'foundation';

/** 渲染选项：`style` 不传就按图的类型定档（见 `bandStyleOf`）。 */
export interface BandOptions {
  style?: BandStyle;
  /** 组装饰：层带里按节点分组加浅底卡片 + 组名（默认关）。 */
  groupCards?: boolean;
}

/** 版心宽（与 `figure-html.ts` 同源）：不在本文件里再写一个 577。 */
export const BAND_WIDTH = FIGURE_BODY_WIDTH_PX;

/** 层名色块宽（左端）；`孪生基座层` 五个字一行放得下。 */
const CHIP_W = 76;
/** 色块与内容区之间的缝。 */
const CHIP_GAP = 8;
/** 内容区宽：色块右侧到版心右边界（最后一格就贴在这里，不留空边）。 */
const CONTENT_W = BAND_WIDTH - CHIP_W - CHIP_GAP;

/** 格子边框宽（1.5px，与旧模板的 `.box` 同口径）。 */
const CELL_BORDER = 1.5;
/** 标题与小字之间的缝。 */
const TITLE_SUB_GAP = 3;
/** B 的立柱宽：`等级保护三级`（六个汉字）一行放得下，同时不把台身挤到切字。 */
const PILLAR_W = 110;
/** 图例压在框线上时向上占的高度（要留出这么多，图顶那个图例才不被裁）。 */
const LEGEND_TOP = 14;
/** B 的台身（立柱夹持的那段）最多装几格：4 格以上就撑不住立柱，留在满宽区。 */
const CORE_MAX_CELLS = 3;
/** 太扁的图看起来像一行字：给个下限（不影响正常图，正常图都比它高）。 */
const MIN_FIGURE_H = 100;
/** 层内对等链路条一行的高度。 */
const PEER_ROW_H = 17;

/** 一档间距（字号刻度不在这里，见 `figure-frame.ts`）。 */
interface BandMetrics {
  /** 格子内左右内边距。 */
  padX: number;
  /** 格子内上下内边距。 */
  padY: number;
  /** 同一行格子的间距。 */
  cellGap: number;
  /** 格子最小高度（单行字也不至于扁成一条）。 */
  minCellH: number;
  /** 层间通道最小高度（箭头 + 一行标签）。 */
  connMin: number;
  /** 分组框（B 的框）内边距。 */
  framePad: number;
  /** 组卡片（`groupCards` 打开时的卡）内边距。 */
  cardPad: number;
}

/** 松档。 */
const NORMAL: BandMetrics = { padX: 9, padY: 6, cellGap: 8, minCellH: 40, connMin: 24, framePad: 6, cardPad: 6 };
/** 紧档：只压内边距与间距，字号刻度不动（图内最小字仍是 12px = 9pt）。 */
const TIGHT: BandMetrics = { padX: 7, padY: 4, cellGap: 6, minCellH: 34, connMin: 18, framePad: 4, cardPad: 2 };

/** 一个格子：组件名 + 可选小字（组件清单）。 */
interface Cell {
  title: string;
  sub?: string;
  /** 标题折几行、小字折几行（`measureCell` 填；0 = 还没量）。 */
  lines: number;
  subLines: number;
  /** 这个格子多高（CSS px，含边框与内边距）。 */
  height: number;
  /** 格子左边界与宽（相对内容区，px）：走线要把箭头扎在格子中心上。 */
  left: number;
  width: number;
  /** 这一格是哪个节点画的（同层对等链路按节点 id 找格子）。 */
  nodeId?: string;
}

/** 一层里的一个"组"：组名 + 组内等分的格子。 */
interface Group {
  /** 组名；`null` = 不印（组名与层名相同，或这层本来就只有一个组）。 */
  label: string | null;
  cells: Cell[];
}

/** 层内对等链路（同层两端的边）：在下层画一条从源格中心到目标格中心的箭头。 */
interface PeerEdge {
  label: string;
  fromLabel: string;
  toLabel: string;
  /** 标签折几行。 */
  lines: number;
  /** 箭头的起/讫 x（相对内容区，px）。 */
  fromX: number;
  toX: number;
}

/** 一层：左端层名 + 一或多个组（+ 可选的对等链路条）。 */
interface Layer {
  /** 层名；`null` = 不印色块（未分组的退化情况）。 */
  label: string | null;
  groups: Group[];
  /** 这一层是不是"组卡片"（`groupCards`）：卡片自带内边距与边框，层高要多算这一圈。 */
  card: boolean;
  peers: PeerEdge[];
  /** 这一层多高（= 最高的格子 + 卡片那一圈 + 对等链路条）。 */
  height: number;
}

/** 相邻两层之间的通道：每条边一根竖箭头 + 一行标签。 */
interface Connector {
  /** `x` = 箭头横坐标（相对通道左边界，px）：扎在**目标格子**的中心上。 */
  edges: Array<{ label: string; up: boolean; x: number; labelWidth: number }>;
  height: number;
}

/** 渲染用的一行（层带 / 通道 / 框 / 立柱区 / 留白）。 */
interface Row {
  html: string;
  height: number;
}

/* ─────────────────────────── 量文字 ─────────────────────────── */

/** 一个格子在某宽度下要几行、多高（整数 px）。 */
function measureCell(cell: Cell, width: number, m: BandMetrics): Cell {
  const inner = Math.max(24, width - 2 * CELL_BORDER - 2 * m.padX);
  const lines = cell.title ? lineCount(cell.title, inner, FONT.node) : 0;
  const subLines = cell.sub ? lineCount(cell.sub, inner, FONT.sub) : 0;
  const height =
    2 * CELL_BORDER + 2 * m.padY + lines * LINE.node + (subLines ? TITLE_SUB_GAP + subLines * LINE.sub : 0);
  return { ...cell, lines, subLines, height: Math.ceil(height) };
}

/**
 * 一层的格子从哪来。
 *
 * **节点名 == 层名** 时（`{label:"应用层", group:"应用层", items:[...]}`），这个节点
 * 就是“这一层”，`items` 是层里的组件：展开成 N 个格子（应用层 → 5 个应用）。
 *
 * 名字不同时（`{label:"项目领导小组", group:"决策层"}`），节点**自己就是一个组件**：
 * 画一个格子，标题就是节点名，`items` 当小字。以前不管三七二十一都展开 items，
 * 结果「项目领导小组」「项目经理」这些组织单元的名字在图上根本找不到，只剩它们的职责条目
 * ——读者看到的是一堆”计划统筹/对外协调”，不知道是谁在干。
 */
function cellsOf(
  nodes: ReadonlyArray<{ id?: string; label: string; items?: string[] }>,
  bandLabel: string | null,
): Cell[] {
  const single = nodes.length === 1 ? nodes[0] : null;
  const items = single?.items ?? [];
  const isLayerItself = Boolean(single && bandLabel !== null && single.label === bandLabel);
  if (single && isLayerItself && items.length) {
    return items.map((title) => ({ title, lines: 0, subLines: 0, height: 0, left: 0, width: 0 }));
  }
  return nodes.map((node) => ({
    title: node.label,
    sub: node.items?.length ? node.items.join(' · ') : undefined,
    lines: 0,
    subLines: 0,
    height: 0,
    left: 0,
    width: 0,
    ...(node.id ? { nodeId: node.id } : {}),
  }));
}

/** 一行 N 等分时每个格子的宽度（CSS 的 `repeat(N,minmax(0,1fr))` 就是这个式子）。 */
function slotWidth(total: number, count: number, gap: number): number {
  return (total - (count - 1) * gap) / count;
}

/** 这一层的组卡片上有没有图例（图例压在卡片线上，会向上占 `LEGEND_TOP`）。 */
function legendOf(layer: Layer): string | null {
  for (const group of layer.groups) if (group.label) return group.label;
  return null;
}

/**
 * 把一层量成一个 `Layer`。
 *
 * `groupCards` = true 时按节点分组：每个节点一张卡片，卡片等分整条内容区，
 * 卡片里再等分该节点的 `items`；否则整层就是一行等分格子。
 * 同层所有格子取同一高度（层内等宽等高），跨层不互相拉高。
 */
function layerOf(
  band: { label: string | null; nodes: ReadonlyArray<{ id?: string; label: string; items?: string[] }> },
  contentW: number,
  m: BandMetrics,
  groupCards: boolean,
  /** 格子宽（默认按一行等分算）；立柱那种"竖着堆"的格子每个都拿满宽。 */
  cellWidthOverride?: number,
): Layer {
  const card = groupCards;
  const ring = card ? 2 * m.cardPad + 2 : 0;
  const slot = (total: number, count: number) => cellWidthOverride ?? slotWidth(total, count, m.cellGap);
  /** 一行 N 等分里的第 k 格的左边界（`.row` 是 `repeat(N,minmax(0,1fr))` + `cellGap`）。 */
  const at = (base: number, cellW: number, index: number) => base + index * (cellW + m.cellGap);
  let groups: Group[];
  if (groupCards && band.nodes.length > 1) {
    const cardW = slotWidth(contentW, band.nodes.length, m.cellGap);
    const inner = cardW - ring;
    groups = band.nodes.map((node, nodeIndex) => {
      const cells = cellsOf([node], band.label);
      const cellW = slot(inner, cells.length);
      const base = at(0, cardW, nodeIndex) + m.cardPad + 1;
      return {
        label: node.label === band.label ? null : node.label,
        cells: cells.map((cell, index) => {
          const measured = measureCell(cell, cellW, m);
          return { ...measured, left: at(base, cellW, index), width: cellW };
        }),
      };
    });
  } else {
    const cells = cellsOf(band.nodes, band.label);
    const cellW = slot(contentW - ring, cells.length);
    const base = ring / 2;
    groups = [
      {
        label: null,
        cells: cells.map((cell, index) => {
          const measured = measureCell(cell, cellW, m);
          return { ...measured, left: at(base, cellW, index), width: cellW };
        }),
      },
    ];
  }
  // 层内等高：本层所有组的所有格子取同一个高度。
  const cellH = Math.max(m.minCellH, ...groups.flatMap((group) => group.cells.map((cell) => cell.height)));
  for (const group of groups) for (const cell of group.cells) cell.height = cellH;
  return { label: band.label, groups, card, peers: [], height: cellH + ring };
}

/** 节点 id → 显示名（同层对等链路要在图上写出两端名字）。 */
function labelsOf(bands: Band[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const band of bands) for (const node of band.nodes) map.set(node.id, node.label);
  return map;
}

/** 对等链路条里一行多高：两端名字 17px，标签折行时按行数长。 */
function peerHeight(peer: PeerEdge): number {
  if (!peer.label) return PEER_ROW_H;
  return Math.max(PEER_ROW_H, peer.lines * LINE.sub + 2);
}

/** 一层的对等链路条总高。 */
function peersHeight(peers: PeerEdge[]): number {
  if (!peers.length) return 0;
  return peers.reduce((sum, peer) => sum + peerHeight(peer), 0) + (peers.length - 1) * 4;
}

/* ─────────────────────────── 边的走线 ─────────────────────────── */

interface Routes {
  connectors: Connector[];
  peers: PeerEdge[][];
}

/**
 * 走线（`layers` 与 `ids` 都是**从上到下**的顺序）。
 *
 *  - 相邻层的边 → 第 i 层与第 i+1 层之间的通道；
 *  - 隔层的边 → 落在靠下的那个边界上；
 *  - 同层的边 → 该层的对等链路条。
 *
 * 箭头横坐标取**目标格子的中心**（`cellOf`），所以多条同源边各自指向自己的目标格。
 */
function routesOf(
  layers: Layer[],
  ids: string[][],
  edges: GraphEdge[],
  m: BandMetrics,
  /** 节点 id → 显示名。 */
  labels: Map<string, string>,
  /** 节点 id → 它那一格的左边界/宽（同层对等链路要画到格子上）。 */
  cellOf: Map<string, { left: number; width: number }>,
): Routes {
  const index = new Map<string, number>();
  ids.forEach((list, position) => list.forEach((id) => index.set(id, position)));
  const bucketed: GraphEdge[][] = Array.from({ length: Math.max(0, layers.length - 1) }, () => []);
  const peers: PeerEdge[][] = layers.map(() => []);
  /** 格子的中心 x；找不到（层被拆成立柱那类）就回退到内容区中线。 */
  const centerOf = (id: string): number => {
    const cell = cellOf.get(id);
    return cell ? cell.left + cell.width / 2 : CONTENT_W / 2;
  };
  for (const edge of edges) {
    const from = index.get(edge.from);
    const to = index.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const raw = edge.label?.trim() ?? '';
    if (from === to) {
      const labelWidth = Math.max(40, CONTENT_W * 0.28);
      peers[from].push({
        label: raw,
        fromLabel: labels.get(edge.from) ?? edge.from,
        toLabel: labels.get(edge.to) ?? edge.to,
        lines: raw ? lineCount(raw, labelWidth, FONT.sub) : 0,
        fromX: centerOf(edge.from),
        toX: centerOf(edge.to),
      });
      continue;
    }
    // 落点：相邻层用它们自己的边界；隔层的边落在靠下那个边界上。
    const boundary = Math.min(from, to);
    // 标签**逐字照写 spec**：不补层名、不拼端点——否则就不是 spec 里的标签了（owner 硬规）。
    bucketed[boundary]?.push(edge);
  }
  const connectors: Connector[] = bucketed.map((list) => {
    if (!list.length) return { edges: [], height: 6 };
    const found = list.map((edge) => ({
      label: edge.label?.trim() ?? '',
      up: (index.get(edge.to) ?? 0) < (index.get(edge.from) ?? 0),
      // 箭头扎在**目标格**的中心：三条「下达任务」箭头因此分别落在三个执行组的正上方。
      x: centerOf(edge.to),
      labelWidth: (edge.label?.trim() ?? '') ? textWidth(edge.label!.trim(), FONT.sub) : 0,
    }));
    const laneH = LINE.sub + 2;
    return {
      edges: found,
      height: Math.max(m.connMin, found.length * laneH + (found.length - 1) * 2 + 4),
    };
  });
  return { connectors, peers };
}


/* ─────────────────────────── HTML 片段 ─────────────────────────── */

function cellHtml(cell: Cell): string {
  return `<div class="cell" style="height:${cell.height}px"><div class="ct">${esc(cell.title)}</div>${
    cell.sub ? `<div class="cs">${esc(cell.sub)}</div>` : ''
  }</div>`;
}

/** 一行 N 等分的格子（宽度交给 `1fr`，格子之间等宽、等高）。 */
function gridHtml(cells: Cell[]): string {
  return `<div class="row" style="grid-template-columns:repeat(${cells.length},minmax(0,1fr))">${cells
    .map(cellHtml)
    .join('')}</div>`;
}

/** 层内对等链路：在下层画一条从源格中心到目标格中心的箭头，标签在线上方（无节点名）。 */
function peersHtml(peers: PeerEdge[]): string {
  if (!peers.length) return '';
  const rows = peers
    .map((peer) => {
      const left = Math.min(peer.fromX, peer.toX);
      const right = Math.max(peer.fromX, peer.toX);
      const back = peer.toX < peer.fromX;
      return `<div class="peer" style="height:${peerHeight(peer)}px"><span class="pa" style="flex:0 0 auto;width:${Math.max(
        26,
        Math.round(right - left),
      )}px;margin-left:${Math.round(left)}px">${peer.label ? `<span class="pt" data-edge-label="1">${esc(peer.label)}</span>` : ''}<i class="pl${back ? ' back' : ''}"></i></span></div>`;
    })
    .join('');
  return `<div class="peers">${rows}</div>`;
}

/** 层带：左端层名色块 + 内容区（组行 + 可选的对等链路条）。 */
function layerHtml(layer: Layer, m: BandMetrics, tone = ''): string {
  const groups = layer.groups
    .map((group) =>
      layer.card
        ? `<div class="grp" style="padding:${m.cardPad}px">${
            group.label ? `<span class="gl">${esc(group.label)}</span>` : ''
          }${gridHtml(group.cells)}</div>`
        : gridHtml(group.cells),
    )
    .join('');
  const columns =
    layer.groups.length > 1 ? `grid-template-columns:repeat(${layer.groups.length},minmax(0,1fr))` : '';
  const body = layer.groups.length > 1 || layer.card
    ? `<div class="row" style="${columns}">${groups}</div>`
    : groups;
  return `<div class="layer${tone ? ` ${tone}` : ''}" style="height:${layer.height}px"><div class="chip">${esc(
    layer.label ?? '',
  )}</div><div class="body">${body}${peersHtml(layer.peers)}</div></div>`;
}

/** 一条通道：每条边一根竖箭头（多边时横向错开），标签在箭头右侧（不压线）。 */
/**
 * 一条通道：每条边一根竖箭头，箭头横坐标 = **目标格子的中心**（不是通道中线），
 * 标签跟在箭头旁边、占自己 lane 那一行。
 *
 * 为什么不再用「通道居中的一根箭头 + 右侧一列标签」：三条「下达任务」全堆在中线，
 * 读者无法看出哪条到哪个组；贴到目标格上方后，箭头自己就指向了它。标签各自落在自己的
 * lane 行里，所以横坐标相近也不会相互遮。
 */
function connHtml(connector: Connector, indent: number, width = CONTENT_W): string {
  if (!connector.edges.length) return `<div class="gap" style="height:${connector.height}px"></div>`;
  const laneH = LINE.sub + 2;
  const stems = connector.edges
    .map((edge, position) => {
      const top = 2 + position * laneH;
      // 同一 x 上的多条边向两边错开 5px，线不重合。
      const twins = connector.edges.filter((other) => Math.abs(other.x - edge.x) < 3).length;
      const offset = twins > 1 ? (position % 2 === 0 ? -5 : 5) : 0;
      return `<i class="stem${edge.up ? ' up' : ''}" style="left:${Math.round(edge.x + offset)}px;top:${top - 2}px;bottom:auto;height:${connector.height - top + 2}px"></i>`;
    })
    .join('');
  const caps = connector.edges
    .filter((edge) => edge.label)
    .map((edge) => {
      const top = 2 + connector.edges.indexOf(edge) * laneH;
      const right = edge.x + 8 + edge.labelWidth > width - 4;
      const style = right
        ? `right:${Math.round(width - edge.x + 8)}px;top:${top}px;max-width:${Math.round(Math.max(24, edge.x - 12))}px;text-align:right`
        : `left:${Math.round(edge.x + 8)}px;top:${top}px;max-width:${Math.round(Math.max(24, width - edge.x - 12))}px`;
      return `<span class="cap" data-edge-label="1" style="${style}">${esc(edge.label)}</span>`;
    })
    .join('');
  return `<div class="conn" style="height:${connector.height}px;${
    indent ? `margin-left:${indent}px` : ''
  }">${stems}${caps}</div>`;
}

/** 立柱区里的通道：箭头只落在中列（主体），两侧留给立柱。 */
function columnedConnHtml(connector: Connector): string {
  return `<div class="conn col" style="height:${connector.height}px;grid-template-columns:${PILLAR_W}px minmax(0,1fr) ${PILLAR_W}px"><div class="mid" style="grid-column:2">${connHtml(
    connector,
    0,
  ).replace('class="conn"', 'class="inner"')}</div></div>`;
}

/** 带图例的框（B 的分组框/地基）：图例压在框线上，所以不额外占高度。 */
function frameHtml(layer: Layer, m: BandMetrics, extraClass = '', tone = ''): string {
  const height = layer.height + 2 * m.framePad + 2;
  return `<div class="frame${extraClass}${tone ? ` ${tone}` : ''}" style="height:${height}px;padding:${m.framePad}px"><span class="gl">${esc(
    layer.label ?? '',
  )}</span><div class="body">${layer.groups
    .map((group) => gridHtml(group.cells))
    .join('')}${peersHtml(layer.peers)}</div></div>`;
}

/* ─────────────────────────── 两版几何 ─────────────────────────── */

interface Layout {
  /** 实际用上的几何（foundation 没有横切层时会退回 equal——类名要跟几何一致）。 */
  style: BandStyle;
  rows: Row[];
  /** 内容总高（不含图头/上下留白）。 */
  height: number;
  /** 层高（报告与审计用；B 里是 屋顶 + 中间层 + 地基）。 */
  layers: Layer[];
  connectors: Connector[];
}

/**
 * 节点 id → 它那一格的左边界与宽（同层对等链路要画到格子上）。
 *
 * 单节点层被展开成 `items` 格子时，格子数 ≠ 节点数：那个节点占整层。
 */
function cellBoxesOf(layers: Layer[], ids: string[][]): Map<string, { left: number; width: number }> {
  const map = new Map<string, { left: number; width: number }>();
  layers.forEach((layer, position) => {
    const layerIds = ids[position] ?? [];
    const cells = layer.groups.flatMap((group) => group.cells);
    if (cells.length !== layerIds.length) {
      const first = cells[0];
      const last = cells[cells.length - 1];
      if (first && last) {
        for (const id of layerIds) map.set(id, { left: first.left, width: last.left + last.width - first.left });
      }
      return;
    }
    layerIds.forEach((id, index) => {
      const cell = cells[index];
      if (cell) map.set(id, { left: cell.left, width: cell.width });
    });
  });
  return map;
}

/** A：层带从上到下堆，层间一条通道。 */
function stackLayout(
  spec: DiagramSpec,
  bands: Band[],
  m: BandMetrics,
  groupCards: boolean,
): Layout {
  const layers = bands.map((band) => layerOf(band, CONTENT_W, m, groupCards));
  const ids = bands.map((band) => band.nodes.map((node) => node.id));
  const routes = routesOf(layers, ids, spec.edges, m, labelsOf(bands), cellBoxesOf(layers, ids));
  layers.forEach((layer, position) => {
    layer.peers = routes.peers[position] ?? [];
    layer.height += layer.peers.length ? m.cellGap + peersHeight(layer.peers) : 0;
  });
  const rows: Row[] = [];
  layers.forEach((layer, position) => {
    rows.push({ html: layerHtml(layer, m, toneClassOf(position)), height: layer.height });
    const connector = routes.connectors[position];
    if (!connector) return;
    // 下一层的组名要压在卡片线上（向上占 13px），通道至少留这么高，否则图例会压到上一层的字。
    const next = layers[position + 1];
    const height = Math.max(connector.height, next && legendOf(next) ? LEGEND_TOP : 0);
    routes.connectors[position] = { ...connector, height };
    rows.push({ html: connHtml({ ...connector, height }, CHIP_W + CHIP_GAP), height });
  });
  return { style: 'equal', rows, height: rows.reduce((sum, row) => sum + row.height, 0), layers, connectors: routes.connectors };
}

/**
 * B：根基式。
 *
 * 1. 与边无关的层（标准规范/安全保障这类"体系"、"区域"）→ 每根立柱一个孤立节点，夹住台身两侧；
 * 2. 其余层按边的深度排：最深的在上（屋顶），最浅的在下（地基，满宽 + 加重的框）；
 * 3. 台身只收窄"格数 ≤ `CORE_MAX_CELLS`"的层——4 格以上在立柱夹持下会窄到把字切碎，
 *    宁可留在满宽区，也不切字；
 * 4. 没有孤立层（例如每层都有边的拓扑）时自动退回 A。
 */
function foundationLayout(spec: DiagramSpec, bands: Band[], m: BandMetrics): Layout {
  const bandOf = new Map<string, number>();
  bands.forEach((band, index) => band.nodes.forEach((node) => bandOf.set(node.id, index)));
  const touched = new Set<number>();
  for (const edge of spec.edges) {
    const from = bandOf.get(edge.from);
    const to = bandOf.get(edge.to);
    if (from !== undefined) touched.add(from);
    if (to !== undefined) touched.add(to);
  }
  const pillars = bands.filter((_, index) => !touched.has(index));
  const stacked = bands.filter((_, index) => touched.has(index));
  // 深度：沿边做最长路径（同 `flowBands()` 的口径，环也收敛）。
  const depth = new Map<number, number>();
  for (const index of touched) depth.set(index, 0);
  for (let pass = 0; pass < bands.length; pass += 1) {
    let changed = false;
    for (const edge of spec.edges) {
      const from = bandOf.get(edge.from);
      const to = bandOf.get(edge.to);
      if (from === undefined || to === undefined) continue;
      const next = (depth.get(from) ?? 0) + 1;
      if (next > (depth.get(to) ?? 0)) {
        depth.set(to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const ordered = [...stacked].sort((a, b) => {
    const ai = bands.indexOf(a);
    const bi = bands.indexOf(b);
    return (depth.get(bi) ?? 0) - (depth.get(ai) ?? 0) || ai - bi;
  });
  if (ordered.length < 3 || !pillars.length) return stackLayout(spec, bands, m, false);

  const roofBand = ordered[0];
  const baseBand = ordered[ordered.length - 1];
  const innerBands = ordered.slice(1, -1);
  const cellCount = (band: Band) => cellsOf(band.nodes, band.label).length;
  const coreBands = innerBands.filter((band) => cellCount(band) <= CORE_MAX_CELLS);
  const wideBands = innerBands.filter((band) => cellCount(band) > CORE_MAX_CELLS);

  const bodyInner = BAND_WIDTH - 2 * m.framePad - 2;
  const coreW = BAND_WIDTH - 2 * PILLAR_W - 2 * m.cellGap;
  const coreInner = coreW - 2 * m.framePad - 2;

  const roof = layerOf(roofBand, bodyInner, m, false);
  const base = layerOf(baseBand, bodyInner, m, false);
  const wides = wideBands.map((band) => layerOf(band, bodyInner, m, false));
  const cores = coreBands.map((band) => layerOf(band, coreInner, m, false));
  // 立柱里每根柱子 = 一个孤立节点（标准规范体系、安全保障体系），节点名当图例，
  // 它的 items 竖着堆。超过两根就没地方摆了，退回 A。
  const pillarUnits = pillars.flatMap((band) => band.nodes.map((node) => ({ label: node.label, nodes: [node] })));
  if (pillarUnits.length > 2) return stackLayout(spec, bands, m, false);
  const pillarCellW = PILLAR_W - 2 * m.framePad - 2;
  const pillarLayers = pillarUnits.map((unit) => layerOf(unit, pillarCellW, m, false, pillarCellW));

  // 走线按"从上到下"的视觉顺序：屋顶 → 满宽层 → 台身层 → 地基。
  const visual = [roof, ...wides, ...cores, base];
  const ids = [roofBand, ...wideBands, ...coreBands, baseBand].map((band) => band.nodes.map((node) => node.id));
  const routes = routesOf(visual, ids, spec.edges, m, labelsOf(bands), cellBoxesOf(visual, ids));
  visual.forEach((layer, position) => {
    layer.peers = routes.peers[position] ?? [];
    layer.height += layer.peers.length ? m.cellGap + peersHeight(layer.peers) : 0;
  });

  const coreHeight =
    cores.reduce((sum, layer) => sum + layer.height + 2 * m.framePad + 2, 0) +
    routes.connectors
      .slice(1 + wides.length, cores.length + wides.length)
      .reduce((sum, connector) => sum + connector.height, 0);
  // 立柱的高度是"格子竖着堆"的结果：n 个格子 + n-1 条缝 + 框自己那一圈。
  const pillarNeed = Math.max(
    0,
    ...pillarLayers.map(
      (layer) =>
        layer.groups[0].cells.length * layer.height +
        (layer.groups[0].cells.length - 1) * m.cellGap +
        2 * m.framePad +
        2,
    ),
  );
  const bodyHeight = Math.max(coreHeight, pillarNeed);

  const pillarColumn = (layer: Layer, tone = ''): string => {
    const count = layer.groups[0].cells.length;
    const gapTotal = (count - 1) * m.cellGap;
    const cellH = Math.max(0, Math.floor((bodyHeight - 2 * m.framePad - 2 - gapTotal) / count));
    const cells = layer.groups[0].cells.map((cell) => ({ ...cell, height: Math.max(cell.height, cellH) }));
    return `<div class="frame pillar${tone ? ` ${tone}` : ''}" style="height:${bodyHeight}px;padding:${m.framePad}px"><span class="gl">${esc(
      layer.label ?? '',
    )}</span><div class="stack">${cells.map(cellHtml).join('')}</div></div>`;
  };

  const rows: Row[] = [];
  rows.push({ html: `<div class="sp" style="height:${LEGEND_TOP}px"></div>`, height: LEGEND_TOP });
  rows.push({ html: frameHtml(roof, m, '', toneClassOf(bands.indexOf(roofBand))), height: roof.height + 2 * m.framePad + 2 });
  rows.push({ html: connHtml(routes.connectors[0], 0), height: routes.connectors[0]?.height ?? 0 });
  wides.forEach((layer, position) => {
    rows.push({ html: frameHtml(layer, m, '', toneClassOf(bands.indexOf(wideBands[position]))), height: layer.height + 2 * m.framePad + 2 });
    const connector = routes.connectors[position + 1];
    if (connector) rows.push({ html: connHtml(connector, 0), height: connector.height });
  });
  const coreHtml = cores
    .map((layer, position) => {
      const connector = routes.connectors[1 + wides.length + position];
      return frameHtml(layer, m, '', toneClassOf(bands.indexOf(coreBands[position]))) + (connector && position < cores.length - 1 ? connHtml(connector, 0) : '');
    })
    .join('');
  if (cores.length) {
    rows.push({
      html: `<div class="main" style="height:${bodyHeight}px;grid-template-columns:${PILLAR_W}px minmax(0,1fr) ${PILLAR_W}px">${
        pillarLayers[0] ? pillarColumn(pillarLayers[0], toneClassOf(bands.indexOf(pillars[0]))) : '<div></div>'
      }<div class="core">${coreHtml}</div>${pillarLayers[1] ? pillarColumn(pillarLayers[1], toneClassOf(bands.indexOf(pillars[1]))) : '<div></div>'}</div>`,
      height: bodyHeight,
    });
  }
  const lastConnector = routes.connectors[routes.connectors.length - 1] ?? { edges: [], height: 6 };
  rows.push({ html: columnedConnHtml(lastConnector), height: lastConnector.height });
  rows.push({ html: frameHtml(base, m, ' base', toneClassOf(bands.indexOf(baseBand))), height: base.height + 2 * m.framePad + 4 });
  return {
    style: 'foundation',
    rows,
    height: rows.reduce((sum, row) => sum + row.height, 0),
    layers: [roof, ...wides, ...cores, base],
    connectors: routes.connectors,
  };
}

/* ─────────────────────────── 样式 ─────────────────────────── */

/**
 * 分层带自己的布局类。共用框（底色/字体/图头/页脚）仍来自 `figure-frame.ts` 的
 * `baseCss()`，与数据图同一份；这里只写"带 + 格子 + 箭头 + 对等链路"。
 */
function bandCss(): string {
  return `
.bands{display:flex;flex-direction:column;align-items:stretch}
.sp{flex:0 0 auto}
.layer{display:grid;grid-template-columns:${CHIP_W}px minmax(0,1fr);gap:${CHIP_GAP}px;align-items:stretch;flex:0 0 auto}
.chip{box-sizing:border-box;height:100%;border-radius:8px;background-color:var(--stroke);background-image:var(--tone-bg);background-size:var(--tone-size);border-style:var(--tone-border);color:#fff;font-size:${FONT.band}px;line-height:${LINE.band}px;font-weight:700;display:flex;align-items:center;justify-content:center;text-align:center;padding:2px 4px;overflow-wrap:break-word;word-break:normal;white-space:normal}
.body{min-width:0;display:flex;flex-direction:column;gap:var(--cell-gap)}
.row{display:grid;gap:var(--cell-gap);align-items:stretch;min-width:0}
.cell{box-sizing:border-box;border:${CELL_BORDER}px solid var(--stroke);background-color:var(--fill);background-image:var(--tone-bg);background-size:var(--tone-size);border-style:var(--tone-border);border-radius:8px;padding:var(--pad-y) var(--pad-x);display:flex;flex-direction:column;justify-content:center;gap:${TITLE_SUB_GAP}px;min-width:0}
.cell .ct{font-size:${FONT.node}px;line-height:${LINE.node}px;font-weight:600;color:var(--ink);overflow-wrap:break-word;word-break:normal;white-space:normal}
.cell .cs{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:break-word;word-break:normal;white-space:normal}
.grp{position:relative;box-sizing:border-box;border:1px solid var(--rule);background:#F8FAFC;border-radius:10px;min-width:0}
.frame{position:relative;box-sizing:border-box;border:1px solid var(--stroke);background:#F8FAFC;border-radius:10px}
.frame.base{border-width:2px;background:#EEF2F7}
.frame.base .cell{background:#fff}
.gl{position:absolute;top:-14px;left:8px;padding:0 4px;background:#fff;color:var(--ink2);font-size:${FONT.band}px;line-height:${LINE.band}px;font-weight:700;white-space:nowrap}
.main{display:grid;gap:var(--cell-gap);align-items:stretch;flex:0 0 auto;min-width:0}
.core{min-width:0;display:flex;flex-direction:column}
.stack{display:flex;flex-direction:column;gap:var(--cell-gap);height:100%}
.conn{position:relative;flex:0 0 auto}
.conn.col{display:grid;gap:var(--cell-gap)}
.conn .mid{position:relative;min-width:0}
.conn .inner{position:absolute;left:0;right:0;top:0;bottom:0}
.gap{flex:0 0 auto}
.stem{position:absolute;top:0;bottom:0;width:0;border-left:1.5px solid var(--line)}
.stem::after{content:"";position:absolute;left:-4.25px;bottom:0;border-left:4.25px solid transparent;border-right:4.25px solid transparent;border-top:7px solid var(--line)}
.stem.up::after{top:0;bottom:auto;border-top:0;border-bottom:7px solid var(--line)}
.cap{position:absolute;left:calc(50% + 10px);max-width:calc(50% - 16px);font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:break-word;word-break:normal;white-space:normal}
.peers{display:flex;flex-direction:column;gap:4px;min-width:0}
.peer{display:flex;align-items:stretch;gap:6px;min-width:0}
.peer .pn{flex:0 1 auto;max-width:36%;box-sizing:border-box;display:flex;align-items:center;padding:0 5px;border:1px solid var(--rule);border-radius:4px;background:#fff;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:break-word;word-break:normal;white-space:normal}
.peer .pa{flex:1 1 auto;min-width:26px;display:flex;flex-direction:column;justify-content:center;gap:1px}
.peer .pa .pt{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);text-align:center;overflow-wrap:break-word;word-break:normal;white-space:normal}
.peer .pa .pl{position:relative;height:0;border-top:1.5px solid var(--line);margin:0 2px}
.peer .pa .pl::after{content:"";position:absolute;right:0;top:-5.75px;border-top:5px solid transparent;border-bottom:5px solid transparent;border-left:7px solid var(--line)}
`;
}

/** 整份 HTML：共用框 + 分层带的布局类。 */
function documentOf(
  spec: DiagramSpec,
  layout: Layout,
  m: BandMetrics,
  height: number,
  style: BandStyle,
  groupCards: boolean,
): string {
  return figureShell({
    spec,
    // 图内不印标题、不印统计：题注负责（与旧结构图同口径，两段都关）。
    head: headOf(spec, undefined, KIND[spec.type]),
    height,
    body: `<div class="bands">${layout.rows.map((row) => row.html).join('')}</div>`,
    footer: '',
    figClass: `banded ${style}${groupCards ? ' grouped' : ''}`,
    styleVars: `--pad-y:${m.padY}px;--pad-x:${m.padX}px;--cell-gap:${m.cellGap}px;--conn-min:${m.connMin}px`,
    extraCss: bandCss(),
    width: BAND_WIDTH,
  });
}

/** 一次完整尝试：先松后紧，返回"装得进类型上限"的第一档（装不进就给天然高度）。 */
function attempt(
  spec: DiagramSpec,
  style: BandStyle,
  groupCards: boolean,
): { layout: Layout; m: BandMetrics; height: number; over: boolean } {
  const bands = bandsOf(spec);
  const head = headOf(spec, undefined, KIND[spec.type]);
  let last: { layout: Layout; m: BandMetrics; height: number; over: boolean } | null = null;
  for (const m of [NORMAL, TIGHT]) {
    const layout =
      style === 'foundation' ? foundationLayout(spec, bands, m) : stackLayout(spec, bands, m, groupCards);
    const total = PAD_TOP + headerHeight(spec.title, BAND_WIDTH, head) + layout.height + PAD_BOTTOM;
    const height = Math.max(MIN_FIGURE_H, Math.ceil(total));
    last = { layout, m, height, over: height > FIGURE_HEIGHT_CAP_PX.structure };
    if (!last.over) return last;
  }
  // 两档都装不下：按天然高度出图（不夹平——夹平会把字挤出去），由 `bandFitWarning` 点名。
  return last!;
}

/**
 * 图的类型 → 默认几何：拓扑里"区域/安全域/体系"是横切结构，交给 `foundation` 判（没有就
 * 自动退回 `equal`）；其余（架构）一律 `equal`。
 */
export function bandStyleOf(spec: DiagramSpec): BandStyle {
  return spec.type === 'topology' ? 'foundation' : 'equal';
}

/**
 * `architecture` / `topology` 的等宽分层带渲染物。
 *
 * 默认几何由 `bandStyleOf()` 定档（不传 `style` 就是这个默认）；`groupCards` 默认关。
 */
export function toBandHtml(spec: DiagramSpec, options: BandOptions = {}): HtmlFigure {
  if (isDataFigure(spec.type)) throw new Error('figure-band-html 只负责架构图/拓扑图');
  const style = options.style ?? bandStyleOf(spec);
  const groupCards = options.groupCards === true;
  const { layout, m, height } = attempt(spec, style, groupCards);
  return { html: documentOf(spec, layout, m, height, layout.style, groupCards), width: BAND_WIDTH, height };
}

/**
 * 9pt 红线体检：结构图上限 375px，编译器按"上限 / 天然高度"缩图；缩到 0.75 以下
 * （12px → 9pt 以下）就不该装不知道。这是**唯一**会为结构图报的一条提示。
 */
export function bandFitWarning(spec: DiagramSpec): string[] {
  if (isDataFigure(spec.type)) return [];
  const { height } = attempt(spec, bandStyleOf(spec), false);
  const limit = FIGURE_HEIGHT_CAP_PX.structure / 0.75;
  if (height <= limit) return [];
  return [
    `结构图「${spec.title}」有 ${bandsOf(spec).length} 层，天然高 ${height}px，超过结构图上限 ${FIGURE_HEIGHT_CAP_PX.structure}px 的 ${Math.round((height / limit) * 100)}%，按上限缩放后图内最小字会小于 9.5pt`,
  ];
}

/** 审计用：一版的实际几何（层高、通道高、组数、格子文字行数）。 */
export interface BandLayoutInfo {
  style: BandStyle;
  groupCards: boolean;
  height: number;
  /** 结构图上限（375）：`over` 时这一版天生更高，要说明理由。 */
  cap: number;
  over: boolean;
  metrics: 'normal' | 'tight';
  layers: Array<{
    label: string | null;
    height: number;
    groups: Array<{ label: string | null; cells: Array<{ title: string; lines: number; height: number }> }>;
    peers: Array<{ label: string; from: string; to: string }>;
  }>;
  connectors: Array<{ edges: string[]; height: number }>;
}

export function bandLayoutInfo(spec: DiagramSpec, options: BandOptions = {}): BandLayoutInfo {
  const style = options.style ?? bandStyleOf(spec);
  const groupCards = options.groupCards === true;
  const { layout, m, height, over } = attempt(spec, style, groupCards);
  return {
    style: layout.style,
    groupCards,
    height,
    cap: FIGURE_HEIGHT_CAP_PX.structure,
    over,
    metrics: m === NORMAL ? 'normal' : 'tight',
    layers: layout.layers.map((layer) => ({
      label: layer.label,
      height: layer.height,
      groups: layer.groups.map((group) => ({
        label: group.label,
        cells: group.cells.map((cell) => ({ title: cell.title, lines: cell.lines, height: cell.height })),
      })),
      peers: layer.peers.map((peer) => ({ label: peer.label, from: peer.fromLabel, to: peer.toLabel })),
    })),
    connectors: layout.connectors.map((connector) => ({
      edges: connector.edges.map((edge) => edge.label),
      height: connector.height,
    })),
  };
}

/** 只在测试与审计里用：内容区宽（最后一格贴边的那个宽度）。 */
export const BAND_CONTENT_WIDTH = CONTENT_W;

/** 只在测试与审计里用：一行 N 等分时每个格子的宽度。 */
export const bandCellWidth = slotWidth;


