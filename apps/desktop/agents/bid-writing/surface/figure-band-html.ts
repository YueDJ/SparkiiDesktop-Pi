/**
 * 分层架构图（`architecture` / `topology`）的**等宽分层带**模板 —— 设计稿，三版可选（spike）。
 *
 * 为什么另起一个模块：`figure-html.ts` 的 TB/LR 把节点宽度按内容权重分配（`nodeWeight` →
 * `flex-grow`），所以"一层只有一个节点"时卡片宽度跟着文字长短走，一排浮动的盒子——不像
 * 分层架构图。owner 的口径是"宽度由层级结构决定、文字在格子里折行"，那是另一套几何
 * （满宽层带 + 层内 N 等分）。改在旧模板里会顺手动到流程图/时序图的既有输出，
 * 所以这里只**新增**：`figure-html.ts` 一行不改，`flowchart`/`sequence` 逐字节不变。
 *
 * 三版（`BandStyle`）：
 *  - `equal`（A 等宽分层带）：每层一条满宽横带，左端层名色块，层内组件 N 等分，
 *    3 个三等分、5 个五等分，格子等宽等高，文字折行；层间留固定间距画竖箭头；
 *  - `foundation`（B 根基式）：最底下那层当地基（满宽、加重的框），台身上是带图例的
 *    大分组框（组内再分小格），与边无关的层（标准规范/安全保障这类"体系"）变成贯穿
 *    台身两侧的立柱——视觉上就是"在根基上建房子"；
 *  - `grouped`（C 分组卡片 + 等宽层带）：层带仍满宽（左端仍有色块），层内先按节点分组
 *    （轻微底色 + 边框 + 组名），组内再等分——层次多、组件少时，分组比纯等分更容易读。
 *
 * 三版共同遵守的硬约束（与产品口径一致）：
 *  - 布局盒宽 = 版心宽 `FIGURE_HTML_WIDTH`（577 逻辑 px），最后一格贴到右边界，不留空边；
 *  - 层内格子**等宽等高**（等高在同层内成立；跨层按各层文字量取本层最大高度）；
 *  - 文字超长折行，不缩字号、不省略号；图内最小字 12px（= 9pt），字号刻度全部来自
 *    `figure-frame.ts` 的 `FONT`；
 *  - 图内不印标题、不印统计元信息（题注负责）；
 *  - 确定性：所有高度由本模块**算**出来并写成整数 px（不靠运行时测量），无随机 id、
 *    无时间戳、无动画。
 *
 * 高度：结构图的类型上限是 `FIGURE_HEIGHT_CAP_PX.structure`（375）。先按 NORMAL 量，
 * 装不下换 TIGHT（只压内边距/间距，字号刻度不动），还装不下就**按天然高度出图**并在
 * `bandLayoutInfo()` 里报 `over`——设计稿不夹平（夹平会把字挤出去），由选型决定要不要
 * 走 `figure-size.ts` 的缩图阶梯。
 */
import { type DiagramSpec, type GraphEdge, isDataFigure } from './figure-converter.js';
import { FIGURE_BODY_WIDTH_PX } from '../../../shared/figure-print.js';
import { FIGURE_HEIGHT_CAP_PX } from '../../../shared/figure-size.js';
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
} from '../../../shared/figures/figure-frame.js';
import { bandsOf, type HtmlFigure } from './figure-html.js';

/** 层带的三版几何。 */
export type BandStyle = 'equal' | 'foundation' | 'grouped';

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
  /** 组卡片（C 的卡）内边距。 */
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
}

/** 一层里的一个"组"：组名 + 组内等分的格子。 */
interface Group {
  /** 组名；`null` = 不印（组名与层名相同，或这层本来就只有一个组）。 */
  label: string | null;
  cells: Cell[];
}

/** 一层：左端层名 + 一或多个组。 */
interface Layer {
  /** 层名；`null` = 不印色块（未分组的退化情况）。 */
  label: string | null;
  groups: Group[];
  /** 这一层是不是"组卡片"（C）：卡片自带内边距与边框，层高要多算这一圈。 */
  card: boolean;
  /** 这一层多高（= 最高的格子 + 卡片那一圈）。 */
  height: number;
}

/** 相邻两层之间的通道：每条边一根竖箭头 + 一行标签。 */
interface Connector {
  edges: Array<{ label: string; up: boolean }>;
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

/** 一层的格子从哪来：单节点层用它的 `items`（应用层 → 5 个应用），多节点层用节点本身。 */
function cellsOf(nodes: ReadonlyArray<{ label: string; items?: string[] }>): Cell[] {
  if (nodes.length === 1) {
    const items = nodes[0].items ?? [];
    if (items.length) return items.map((title) => ({ title, lines: 0, subLines: 0, height: 0 }));
  }
  return nodes.map((node) => ({
    title: node.label,
    sub: node.items?.length ? node.items.join(' · ') : undefined,
    lines: 0,
    subLines: 0,
    height: 0,
  }));
}

/** 一行 N 等分时每个格子的宽度（CSS 的 `repeat(N,minmax(0,1fr))` 就是这个式子）。 */
function slotWidth(total: number, count: number, gap: number): number {
  return (total - (count - 1) * gap) / count;
}

/**
 * 把一层量成一个 `Layer`。
 *
 * `grouped` = true 时按节点分组（C）：每个节点一张卡片，卡片等分整条内容区，
 * 卡片里再等分该节点的 `items`；否则整层就是一行等分格子（A/B）。
 * 同层所有格子取同一高度（层内等宽等高），跨层不互相拉高。
 */
function layerOf(
  band: { label: string | null; nodes: ReadonlyArray<{ label: string; items?: string[] }> },
  contentW: number,
  m: BandMetrics,
  grouped: boolean,
  /** 格子宽（默认按一行等分算）；立柱那种"竖着堆"的格子每个都拿满宽。 */
  cellWidthOverride?: number,
): Layer {
  const card = grouped;
  const ring = card ? 2 * m.cardPad + 2 : 0;
  const slot = (total: number, count: number) =>
    cellWidthOverride ?? slotWidth(total, count, m.cellGap);
  let groups: Group[];
  if (grouped && band.nodes.length > 1) {
    const cardW = slotWidth(contentW, band.nodes.length, m.cellGap);
    const inner = cardW - ring;
    groups = band.nodes.map((node) => {
      const cells = cellsOf([node]);
      const cellW = slot(inner, cells.length);
      return {
        label: node.label === band.label ? null : node.label,
        cells: cells.map((cell) => measureCell(cell, cellW, m)),
      };
    });
  } else {
    const cells = cellsOf(band.nodes);
    const cellW = slot(contentW - ring, cells.length);
    groups = [{ label: null, cells: cells.map((cell) => measureCell(cell, cellW, m)) }];
  }
  // 层内等高：本层所有组的所有格子取同一个高度。
  const cellH = Math.max(m.minCellH, ...groups.flatMap((group) => group.cells.map((cell) => cell.height)));
  for (const group of groups) for (const cell of group.cells) cell.height = cellH;
  return { label: band.label, groups, card, height: cellH + ring };
}

/* ─────────────────────────── 边的走线 ─────────────────────────── */

/**
 * 相邻两层之间的通道（`layers` 与 `ids` 都是**从上到下**的顺序）。
 * 返回长度 `layers.length - 1` 的数组：第 i 条是第 i 层与第 i+1 层之间的通道。
 * `up = true` 表示箭头朝上（目标层在上面）——本 spec 的边都是从下层指向上层。
 * 隔层的边不在这里画（纯 HTML 流布局没有端口坐标，画在第 2 层边界上会读错层）。
 */
function connectorsOf(layers: Layer[], ids: string[][], edges: GraphEdge[], m: BandMetrics): Connector[] {
  const index = new Map<string, number>();
  ids.forEach((list, position) => list.forEach((id) => index.set(id, position)));
  const out: Connector[] = [];
  for (let boundary = 0; boundary < layers.length - 1; boundary += 1) {
    const found: Array<{ label: string; up: boolean }> = [];
    for (const edge of edges) {
      const from = index.get(edge.from);
      const to = index.get(edge.to);
      if (from === undefined || to === undefined) continue;
      if (Math.abs(from - to) !== 1) continue;
      if (Math.min(from, to) !== boundary) continue;
      found.push({ label: edge.label?.trim() ?? '', up: to < from });
    }
    // 没有边就只留一条细缝，不白占 18-24px（旧模板的 `LR_EMPTY_CHANNEL` 同思路）。
    if (!found.length) {
      out.push({ edges: [], height: 6 });
      continue;
    }
    const laneH = LINE.sub + 2;
    out.push({
      edges: found,
      height: Math.max(m.connMin, found.length * laneH + (found.length - 1) * 2 + 4),
    });
  }
  return out;
}

/* ─────────────────────────── HTML 片段 ─────────────────────────── */

function cellHtml(cell: Cell): string {
  return `<div class="cell" style="height:${cell.height}px"><div class="ct">${esc(cell.title)}</div>${
    cell.sub ? `<div class="cs">${esc(cell.sub)}</div>` : ''
  }</div>`;
}

/** 一行 N 等分的格子（宽度交给 `1fr`，格子之间等宽、等高）。 */
function gridHtml(cells: Cell[]): string {
  return `<div class="grid" style="grid-template-columns:repeat(${cells.length},minmax(0,1fr))">${cells
    .map(cellHtml)
    .join('')}</div>`;
}

/** 这一层的组卡片上有没有图例（图例压在卡片线上，会向上占 `LEGEND_TOP`）。 */
function legendOf(layer: Layer): string | null {
  for (const group of layer.groups) if (group.label) return group.label;
  return null;
}

/** 层带：左端层名色块 + 内容区（内容区是组网格；A/B 只有一个组）。 */
function layerHtml(layer: Layer, m: BandMetrics): string {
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
  return `<div class="layer" style="height:${layer.height}px"><div class="chip">${esc(
    layer.label ?? '',
  )}</div><div class="body" style="${columns}">${groups}</div></div>`;
}

/** 一条通道：每条边一根竖箭头（多边时横向错开），标签在箭头右侧（不压线）。 */
function connHtml(connector: Connector, indent: number): string {
  if (!connector.edges.length) return `<div class="gap" style="height:${connector.height}px"></div>`;
  const stems = connector.edges
    .map((edge, position) => {
      const offset = (2 * position - (connector.edges.length - 1)) * 4;
      const left = offset === 0 ? '50%' : offset > 0 ? `calc(50% + ${offset}px)` : `calc(50% - ${-offset}px)`;
      return `<i class="stem${edge.up ? ' up' : ''}" style="left:${left}"></i>`;
    })
    .join('');
  const caps = connector.edges
    .map((edge, position) =>
      edge.label
        ? `<span class="cap" style="top:${2 + position * (LINE.sub + 2)}px">${esc(edge.label)}</span>`
        : '',
    )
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

/** 带图例的框（B 的大分组框/地基）：图例压在框线上，所以不额外占高度。 */
function frameHtml(layer: Layer, m: BandMetrics, extraClass = ''): string {
  const height = layer.height + 2 * m.framePad + 2;
  return `<div class="frame${extraClass}" style="height:${height}px;padding:${m.framePad}px"><span class="gl">${esc(
    layer.label ?? '',
  )}</span>${layer.groups.map((group) => gridHtml(group.cells)).join('')}</div>`;
}

/* ─────────────────────────── 三版几何 ─────────────────────────── */

interface Layout {
  rows: Row[];
  /** 内容总高（不含图头/上下留白）。 */
  height: number;
  /** 层高（报告与审计用；B 里是 屋顶 + 中间层 + 地基）。 */
  layers: Layer[];
  connectors: Connector[];
}

/** A / C：层带从上到下堆，层间一条通道。 */
function stackLayout(spec: DiagramSpec, bands: ReturnType<typeof bandsOf>, m: BandMetrics, grouped: boolean): Layout {
  const layers = bands.map((band) => layerOf(band, CONTENT_W, m, grouped));
  const ids = bands.map((band) => band.nodes.map((node) => node.id));
  const connectors = connectorsOf(layers, ids, spec.edges, m);
  const rows: Row[] = [];
  layers.forEach((layer, position) => {
    rows.push({ html: layerHtml(layer, m), height: layer.height });
    const connector = connectors[position];
    if (!connector) return;
    // 下一层的组名要压在卡片线上（向上占 13px），通道至少留这么高，否则图例会压到上一层的字。
    const next = layers[position + 1];
    const height = Math.max(connector.height, next && legendOf(next) ? LEGEND_TOP : 0);
    connectors[position] = { ...connector, height };
    rows.push({ html: connHtml(connectors[position], CHIP_W + CHIP_GAP), height });
  });
  return { rows, height: rows.reduce((sum, row) => sum + row.height, 0), layers, connectors };
}

/**
 * B：根基式。
 *
 * 1. 与边无关的层（标准规范/安全保障这类"体系"）→ 立柱，夹住台身两侧；
 * 2. 其余层按边的深度排：最深的在上（屋顶），最浅的在下（地基）；
 * 3. 屋顶与地基满宽（地基的框加重）；台身只收窄格数少（≤ `CORE_MAX_CELLS`）的层——
 *    4 格以上在立柱夹持下会窄到把字切碎，宁可留在满宽区，也不切字。
 */
function foundationLayout(spec: DiagramSpec, bands: ReturnType<typeof bandsOf>, m: BandMetrics): Layout {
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
  const cellCount = (band: (typeof bands)[number]) => cellsOf(band.nodes).length;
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
  // 它的 items 竖着堆。超过两根就没有地方摆了，退回 A 的层带。
  const pillarUnits = pillars.flatMap((band) => band.nodes.map((node) => ({ label: node.label, nodes: [node] })));
  if (pillarUnits.length > 2) return stackLayout(spec, bands, m, false);
  const pillarCellW = PILLAR_W - 2 * m.framePad - 2;
  // 立柱里的格子是**竖着堆**的（不是一行等分），所以每个格子都拿满立柱内宽去量。
  const pillarLayers = pillarUnits.map((unit) => layerOf(unit, pillarCellW, m, false, pillarCellW));

  // 通道按"从上到下"的视觉顺序算：屋顶 → 满宽层 → 台身层 → 地基。
  const visual = [roof, ...wides, ...cores, base];
  const ids = [roofBand, ...wideBands, ...coreBands, baseBand].map((band) => band.nodes.map((node) => node.id));
  const connectors = connectorsOf(visual, ids, spec.edges, m);

  const coreHeight =
    cores.reduce((sum, layer) => sum + layer.height + 2 * m.framePad + 2, 0) +
    connectors.slice(1 + wides.length, cores.length + wides.length).reduce((sum, connector) => sum + connector.height, 0);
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

  const pillarColumn = (layer: Layer): string => {
    const count = layer.groups[0].cells.length;
    const gapTotal = (count - 1) * m.cellGap;
    const cellH = Math.max(0, Math.floor((bodyHeight - 2 * m.framePad - 2 - gapTotal) / count));
    const cells = layer.groups[0].cells.map((cell) => ({ ...cell, height: Math.max(cell.height, cellH) }));
    return `<div class="frame pillar" style="height:${bodyHeight}px;padding:${m.framePad}px"><span class="gl">${esc(
      layer.label ?? '',
    )}</span><div class="stack">${cells.map(cellHtml).join('')}</div></div>`;
  };

  const rows: Row[] = [];
  rows.push({ html: `<div class="sp" style="height:${LEGEND_TOP}px"></div>`, height: LEGEND_TOP });
  rows.push({ html: frameHtml(roof, m), height: roof.height + 2 * m.framePad + 2 });
  rows.push({ html: connHtml(connectors[0], 0), height: connectors[0]?.height ?? 0 });
  wides.forEach((layer, position) => {
    rows.push({ html: frameHtml(layer, m), height: layer.height + 2 * m.framePad + 2 });
    const connector = connectors[position + 1];
    if (connector) rows.push({ html: connHtml(connector, 0), height: connector.height });
  });
  const coreHtml = cores
    .map((layer, position) => {
      const connector = connectors[1 + wides.length + position];
      return frameHtml(layer, m) + (connector && position < cores.length - 1 ? connHtml(connector, 0) : '');
    })
    .join('');
  if (cores.length) {
    rows.push({
      html: `<div class="main" style="height:${bodyHeight}px;grid-template-columns:${PILLAR_W}px minmax(0,1fr) ${PILLAR_W}px">${
        pillarLayers[0] ? pillarColumn(pillarLayers[0]) : '<div></div>'
      }<div class="core">${coreHtml}</div>${pillarLayers[1] ? pillarColumn(pillarLayers[1]) : '<div></div>'}</div>`,
      height: bodyHeight,
    });
  }
  const lastConnector = connectors[connectors.length - 1];
  rows.push({ html: columnedConnHtml(lastConnector), height: lastConnector?.height ?? 0 });
  rows.push({ html: frameHtml(base, m, ' base'), height: base.height + 2 * m.framePad + 4 });
  return {
    rows,
    height: rows.reduce((sum, row) => sum + row.height, 0),
    layers: [roof, ...wides, ...cores, base],
    connectors,
  };
}

/* ─────────────────────────── 样式 ─────────────────────────── */

/**
 * 分层带自己的布局类。共用框（底色/字体/图头/页脚）仍来自 `figure-frame.ts` 的
 * `baseCss()`，与数据图同一份；这里只写"带 + 格子 + 箭头"。
 */
function bandCss(): string {
  return `
.bands{display:flex;flex-direction:column;align-items:stretch}
.sp{flex:0 0 auto}
.layer{display:grid;grid-template-columns:${CHIP_W}px minmax(0,1fr);gap:${CHIP_GAP}px;align-items:stretch;flex:0 0 auto}
.chip{box-sizing:border-box;height:100%;border-radius:8px;background:var(--stroke);color:#fff;font-size:${FONT.band}px;line-height:${LINE.band}px;font-weight:700;display:flex;align-items:center;justify-content:center;text-align:center;padding:2px 4px;overflow-wrap:break-word;word-break:normal;white-space:normal}
.body{min-width:0;display:grid;gap:var(--cell-gap);align-items:stretch}
.grid{display:grid;gap:var(--cell-gap);align-items:stretch;min-width:0}
.cell{box-sizing:border-box;border:${CELL_BORDER}px solid var(--stroke);background:var(--fill);border-radius:8px;padding:var(--pad-y) var(--pad-x);display:flex;flex-direction:column;justify-content:center;gap:${TITLE_SUB_GAP}px;min-width:0}
.cell .ct{font-size:${FONT.node}px;line-height:${LINE.node}px;font-weight:600;color:var(--ink);overflow-wrap:break-word;word-break:normal;white-space:normal}
.cell .cs{font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2);overflow-wrap:break-word;word-break:normal;white-space:normal}
.grp{position:relative;box-sizing:border-box;border:1px solid var(--rule);background:#F8FAFC;border-radius:10px;min-width:0}
.frame{position:relative;box-sizing:border-box;border:1px solid var(--stroke);background:#F8FAFC;border-radius:10px}
.frame.base{border-width:2px;background:#EEF2F7}
.frame.base .cell{background:#fff}
.gl{position:absolute;top:-14px;left:8px;padding:0 4px;background:#fff;color:var(--ink2);font-size:${FONT.band}px;line-height:${LINE.band}px;font-weight:700;white-space:nowrap}
.main{display:grid;gap:var(--cell-gap);align-items:stretch;flex:0 0 auto}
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
`;
}

/** 整份 HTML：共用框 + 分层带的布局类。 */
function documentOf(spec: DiagramSpec, layout: Layout, m: BandMetrics, height: number, style: BandStyle): string {
  return figureShell({
    spec,
    // 图内不印标题、不印统计：题注负责（与旧结构图同口径，两段都关）。
    head: headOf(spec, undefined, undefined),
    height,
    body: `<div class="bands">${layout.rows.map((row) => row.html).join('')}</div>`,
    footer: '',
    figClass: `banded ${style}`,
    styleVars: `--pad-y:${m.padY}px;--pad-x:${m.padX}px;--cell-gap:${m.cellGap}px;--conn-min:${m.connMin}px`,
    extraCss: bandCss(),
    width: BAND_WIDTH,
  });
}

/** 一次完整尝试：先松后紧，返回"装得进类型上限"的第一档（装不进就给天然高度）。 */
function attempt(
  spec: DiagramSpec,
  style: BandStyle,
): { layout: Layout; m: BandMetrics; height: number; over: boolean } {
  const bands = bandsOf(spec);
  const head = headOf(spec, undefined, undefined);
  let last: { layout: Layout; m: BandMetrics; height: number; over: boolean } | null = null;
  for (const m of [NORMAL, TIGHT]) {
    const layout =
      style === 'foundation' ? foundationLayout(spec, bands, m) : stackLayout(spec, bands, m, style === 'grouped');
    const total = PAD_TOP + headerHeight(spec.title, BAND_WIDTH, head) + layout.height + PAD_BOTTOM;
    const height = Math.ceil(total);
    last = { layout, m, height, over: height > FIGURE_HEIGHT_CAP_PX.structure };
    if (!last.over) return last;
  }
  // 两档都装不下：按天然高度出图（不夹平——夹平会把字挤出去）。选型时再决定是否走缩图阶梯。
  return last!;
}

/**
 * `architecture` / `topology` 的等宽分层带渲染物。
 *
 * 默认 `equal`（A）；`foundation`（B）与 `grouped`（C）用于对比与选型，
 * 接进产品前由 owner 定档（本批次不动 `toHtml()` 的默认选型）。
 */
export function toBandHtml(spec: DiagramSpec, style: BandStyle = 'equal'): HtmlFigure {
  if (isDataFigure(spec.type)) throw new Error('figure-band-html 只负责架构图/拓扑图');
  const { layout, m, height } = attempt(spec, style);
  return { html: documentOf(spec, layout, m, height, style), width: BAND_WIDTH, height };
}

/** 审计用：一版的实际几何（层高、通道高、组数、格子文字行数）。 */
export interface BandLayoutInfo {
  style: BandStyle;
  height: number;
  /** 结构图上限（375）：`over` 时这一版天生更高，要说明理由。 */
  cap: number;
  over: boolean;
  metrics: 'normal' | 'tight';
  layers: Array<{
    label: string | null;
    height: number;
    groups: Array<{ label: string | null; cells: Array<{ title: string; lines: number; height: number }> }>;
  }>;
  connectors: Array<{ edges: string[]; height: number }>;
}

export function bandLayoutInfo(spec: DiagramSpec, style: BandStyle = 'equal'): BandLayoutInfo {
  const { layout, m, height, over } = attempt(spec, style);
  return {
    style,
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
    })),
    connectors: layout.connectors.map((connector) => ({
      edges: connector.edges.map((edge) => edge.label),
      height: connector.height,
    })),
  };
}
