/**
 * Diagram conversion — deterministic, renderer-safe (product §7).
 *
 * Model emits a structured graph JSON (no pixel coordinates). This module:
 *  1. validates/normalizes the graph schema;
 *  2. lays out nodes deterministically (layered TB/LR, no external layout lib);
 *  3. renders an SVG string (Chinese labels via system font);
 *  4. emits draw.io mxGraph XML (`.drawio` editable source).
 * PNG rendering + source-XML embedding is done by the generic P7 render IPC
 * in the main process (see render-diagram-service.ts) — not here.
 */
export interface GraphNode {
  id: string;
  label: string;
  group?: string;
  items?: string[];
  icon?: string;
}
export interface GraphEdge {
  from: string;
  to: string;
  label?: string;
}
/** 结构图（画节点与连线，不画数据）。 */
export type StructureType = 'architecture' | 'topology' | 'flowchart' | 'sequence';
/** 数据图 + 甘特图（只画 spec 给的数，来源必须写在 `source` 里）。 */
export type DataFigureType = 'chart-bar' | 'chart-line' | 'chart-pie' | 'chart-radar' | 'gantt';
export type FigureType = StructureType | DataFigureType;

export const STRUCTURE_TYPES: readonly StructureType[] = ['architecture', 'topology', 'flowchart', 'sequence'];
export const DATA_FIGURE_TYPES: readonly DataFigureType[] = ['chart-bar', 'chart-line', 'chart-pie', 'chart-radar', 'gantt'];

/** 数据图分支（含甘特图）：这些类型必须有 `source`，见 `figure-html.ts` 的 `figureWarnings()`。 */
export function isDataFigure(type: FigureType | string | undefined | null): type is DataFigureType {
  return typeof type === 'string' && (DATA_FIGURE_TYPES as readonly string[]).includes(type);
}

/** 一个系列（柱/线/雷达共用）。`null` = 这个类目没有数（不画、也不当 0）。 */
export interface ChartSeries {
  name: string;
  values: Array<number | null>;
}

/** 饼图/环图的一项。`null` = 缺值（不画扇区）。 */
export interface PieItem {
  name: string;
  value: number | null;
}

/** 雷达图的一个指标与其满分值。 */
export interface RadarIndicator {
  name: string;
  max: number;
}

/** 甘特图的一行任务；`start`/`duration` 保持字符串，由图表模板解析（第3周 / 2026-04-01 / 2周 / 3天）。 */
export interface GanttTask {
  name: string;
  start: string;
  duration: string;
  group?: string;
  milestone?: boolean;
}

export interface DiagramSpec {
  type: FigureType;
  title: string;
  layout: 'TB' | 'LR';
  /** 结构图专用；数据图恒为空数组（保持老调用点不必缩窄类型）。 */
  nodes: GraphNode[];
  edges: GraphEdge[];
  style?: { palette?: string; language?: string };
  /** 数据图/甘特图的数据来源（硬要求）：渲染在右下角；缺失由 `figureWarnings()` 报警。 */
  source?: string;
  /** chart-bar / chart-line / chart-radar */
  categories?: string[];
  series?: ChartSeries[];
  /** chart-pie */
  items?: PieItem[];
  indicators?: RadarIndicator[];
  tasks?: GanttTask[];
  stacked?: boolean;
  donut?: boolean;
  smooth?: boolean;
  showValues?: boolean;
  /**
   * 纵轴范围。**缺省 min = 0**（柱/线都一样）：截断纵轴会让读者误判波动幅度，
   * 所以必须由 spec 显式写 `axis: { min }`，且图上会印「纵轴自 X 起」。
   */
  axis?: { min?: number; max?: number };
  /** 柱/线的数值单位（如「台（套）」）；甘特图里表示时间轴粒度 week|month。 */
  unit?: string;
  /**
   * 图头三段开关（各自独立，默认值按「读者需不需要」定；见图 `figure-frame.ts` 的 `HeadOptions`）。
   *
   * | 区段 | 字段 | 默认 | 理由 |
   * | --- | --- | --- | --- |
   * | 左上标题（「主要设备配置数量」） | `showInnerTitle` | 关 | 与图下题注重复 |
   * | 右上单位（「单位：台（个/套）」） | `showInnerUnit` | 开 | 图里没有单位，读者读不懂量级 |
   * | 右上类型标签（「架构图」/「柱状图」） | `showInnerKind` | 关 | 内部术语，读者不需要 |
   */
  showInnerTitle?: boolean;
  showInnerUnit?: boolean;
  showInnerKind?: boolean;
}

/**
 * 导出物永远浅色：docx 内嵌图与 .drawio 会被打印、贴进 Word、发给客户，
 * 不能跟随用户界面的深色主题。这些值是导出资产，不是 UI token；
 * 改主题时不要动这里，也不要把它接成 var(--color-*)。
 *
 * 色值的**事实定义**在 `shared/figures/figure-palette.ts`（主进程的导出链路与这里
 * 共用一份，不许复制成两份）。本文件只 re-export，对外 API 与历史调用点不变。
 */
import { EXPORT_PALETTE } from '../../../shared/figures/figure-palette.js';

export { EXPORT_PALETTE };

const PALETTE: Record<string, { fill: string; stroke: string; text: string }> = EXPORT_PALETTE.canvas;

/** 数据图的缺省标题（模型偶尔只给数据，不给标题）。 */
const DATA_TITLE: Record<DataFigureType, string> = {
  'chart-bar': '数据对比',
  'chart-line': '趋势变化',
  'chart-pie': '构成占比',
  'chart-radar': '能力自评',
  gantt: '实施计划',
};

/**
 * 数值归一：接受 number / `"1,200"` / `"12%"` / 空串。
 *
 * 返回 `null` 表示**缺失**：缺就是缺，不当 0（产品硬要求：不把 0 当缺、也不把缺当 0）。
 */
function num(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/,/g, '').replace(/[%％]$/, '');
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function seriesOf(raw: unknown): ChartSeries[] {
  if (!Array.isArray(raw)) return [];
  const out: ChartSeries[] = [];
  raw.forEach((entry, index) => {
    const s = (entry ?? {}) as Partial<ChartSeries>;
    const values = Array.isArray(s.values) ? s.values.map(num) : [];
    if (!values.length) return;
    out.push({ name: String(s.name ?? `系列 ${index + 1}`), values });
  });
  return out;
}

/** 数据图归一：**永远返回一个 spec**（能画的画、缺的留空），拒绝只在 structural 分支。 */
function normalizeDataFigure(s: Partial<DiagramSpec>, type: DataFigureType): DiagramSpec {
  const spec: DiagramSpec = {
    type,
    title: String(s.title ?? '').trim() || DATA_TITLE[type],
    layout: 'TB',
    nodes: [],
    edges: [],
    style: { palette: PALETTE[String(s.style?.palette ?? '')] ? String(s.style?.palette) : 'blue', language: s.style?.language ?? 'zh-CN' },
    source: String(s.source ?? '').trim(),
  };
  const unit = s.unit === undefined || s.unit === null ? '' : String(s.unit).trim();
  if (unit) spec.unit = unit;
  if (s.showValues !== undefined) spec.showValues = s.showValues !== false;
  if (s.showInnerTitle === true) spec.showInnerTitle = true;
  if (s.showInnerUnit === false) spec.showInnerUnit = false;
  if (s.showInnerKind === true) spec.showInnerKind = true;
  // 纵轴范围只认显式写法（min/max 都必须是有限数），否则一律走缺省 0 起。
  const axisMin = num(s.axis?.min);
  const axisMax = num(s.axis?.max);
  if (axisMin !== null || axisMax !== null) {
    spec.axis = {
      ...(axisMin !== null ? { min: axisMin } : {}),
      ...(axisMax !== null ? { max: axisMax } : {}),
    };
  }
  if (type === 'chart-bar' || type === 'chart-line') {
    spec.categories = Array.isArray(s.categories) ? s.categories.map((c) => String(c ?? '')) : [];
    spec.series = seriesOf(s.series);
    if (type === 'chart-bar') spec.stacked = s.stacked === true;
    else spec.smooth = s.smooth === true;
    return spec;
  }
  if (type === 'chart-pie') {
    spec.items = (Array.isArray(s.items) ? s.items : []).map((entry, index) => ({
      name: String((entry as Partial<PieItem>)?.name ?? `项 ${index + 1}`),
      value: num((entry as Partial<PieItem>)?.value),
    }));
    spec.donut = s.donut === true;
    return spec;
  }
  if (type === 'chart-radar') {
    spec.indicators = (Array.isArray(s.indicators) ? s.indicators : []).map((entry, index) => {
      const indicator = (entry ?? {}) as Partial<RadarIndicator>;
      const max = num(indicator.max);
      return { name: String(indicator.name ?? `指标 ${index + 1}`), max: max !== null && max > 0 ? max : 10 };
    });
    spec.series = seriesOf(s.series);
    return spec;
  }
  // gantt：start/duration 原样保留成字符串，解析在图表模板（figure-chart-html.ts）里做。
  spec.tasks = (Array.isArray(s.tasks) ? s.tasks : []).map((entry, index) => {
    const task = (entry ?? {}) as Partial<GanttTask>;
    const out: GanttTask = {
      name: String(task.name ?? `任务 ${index + 1}`),
      start: task.start === undefined || task.start === null ? '' : String(task.start).trim(),
      duration: task.duration === undefined || task.duration === null ? '' : String(task.duration).trim(),
    };
    if (task.group) out.group = String(task.group);
    if (task.milestone === true) out.milestone = true;
    return out;
  });
  return spec;
}

export function normalizeSpec(input: unknown): DiagramSpec | null {
  const s = input as Partial<DiagramSpec>;
  if (!s || typeof s !== 'object') return null;
  // 数据图/甘特图不需要 nodes/edges：先按类型分派，走各自的数据字段。
  if (isDataFigure(s.type)) return normalizeDataFigure(s, s.type);
  if (!Array.isArray(s.nodes) || !Array.isArray(s.edges)) return null;
  if (!s.nodes.length) return null;
  const nodes: GraphNode[] = s.nodes.map((n, i) => ({
    id: String(n.id ?? `n${i}`),
    label: String(n.label ?? ''),
    ...(n.group ? { group: String(n.group) } : {}),
    ...(Array.isArray(n.items) ? { items: n.items.map(String) } : {}),
    ...(n.icon ? { icon: String(n.icon) } : {}),
  }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges: GraphEdge[] = s.edges
    .filter((e) => ids.has(String(e.from)) && ids.has(String(e.to)))
    .map((e) => ({ from: String(e.from), to: String(e.to), ...(e.label ? { label: String(e.label) } : {}) }));
  const requestedPalette = s.style?.palette ?? 'blue';
  const palette = PALETTE[requestedPalette] ? requestedPalette : 'blue';
  return {
    type: (s.type && ['architecture', 'topology', 'flowchart', 'sequence'].includes(s.type) ? s.type : 'architecture') as DiagramSpec['type'],
    title: String(s.title ?? '架构图'),
    layout: s.layout === 'LR' ? 'LR' : 'TB',
    nodes,
    edges,
    style: { palette, language: s.style?.language ?? 'zh-CN' },
    ...(s.showInnerTitle === true ? { showInnerTitle: true } : {}),
    ...(s.showInnerUnit === false ? { showInnerUnit: false } : {}),
    ...(s.showInnerKind === true ? { showInnerKind: true } : {}),
  };
}

interface Placed { node: GraphNode; x: number; y: number; w: number; h: number }

/** Simple layered layout: group by `group`, else single row/column, deterministic order. */
export function layout(spec: DiagramSpec): Placed[] {
  const W = 240;
  const H = spec.nodes.some((n) => n.items?.length) ? 110 : 70;
  const gap = 40;
  const groups = new Map<string, GraphNode[]>();
  for (const n of spec.nodes) {
    const g = n.group ?? '_';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(n);
  }
  const groupKeys = [...groups.keys()];
  const placed: Placed[] = [];
  groupKeys.forEach((g, gi) => {
    const list = groups.get(g)!;
    list.forEach((n, ni) => {
      const x = spec.layout === 'LR' ? 60 + gi * (W + gap) : 60 + ni * (W + gap);
      const y = spec.layout === 'LR' ? 60 + ni * (H + gap) : 80 + gi * (H + gap);
      placed.push({ node: n, x, y, w: W, h: H });
    });
  });
  return placed;
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * 仅历史兼容，勿用于新图：SVG 的 `<text>` 不折行，标签会被固定框裁掉/溢出。
 * 产品路径（标书面板生成、编辑重渲、批量重渲）已全部改走 `figure-html.ts` 的
 * `toHtml()`；这个函数只有老测试还在用，`.drawio` 源由 `toDrawioXml()` 生成，与它无关。
 */
export function toSvg(spec: DiagramSpec): string {
  // 数据图不走 SVG 路径（数据图是 figure-chart-html.ts 的图，toSvg 本已只留历史兼容）：
  // 给一个最小的合法 SVG，不把空 nodes 的图算成 -Infinity 尺寸。
  if (isDataFigure(spec.type)) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="577" height="120" viewBox="0 0 577 120"><rect width="100%" height="100%" fill="${EXPORT_PALETTE.background}"/><text x="24" y="40" font-family="Microsoft YaHei, sans-serif" font-size="14" font-weight="bold" fill="${EXPORT_PALETTE.text}">${esc(spec.title)}</text><text x="24" y="62" font-family="Microsoft YaHei, sans-serif" font-size="11.5" fill="${EXPORT_PALETTE.textSecondary}">数据图请用 figure-html.ts 的 toHtml() 出图</text></svg>`;
  }
  const c = PALETTE[spec.style?.palette ?? 'blue'] ?? PALETTE.blue;
  const placed = layout(spec);
  const maxX = Math.max(...placed.map((p) => p.x + p.w), 400) + 60;
  const maxY = Math.max(...placed.map((p) => p.y + p.h), 300) + 60;
  const pos = new Map(placed.map((p) => [p.node.id, p]));
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${maxX}" height="${maxY}" viewBox="0 0 ${maxX} ${maxY}">`,
    `<rect width="100%" height="100%" fill="${EXPORT_PALETTE.background}"/>`,
    `<text x="24" y="36" font-family="Microsoft YaHei, sans-serif" font-size="20" font-weight="bold" fill="${c.text}">${esc(spec.title)}</text>`,
    `<defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="9" refY="3" orient="auto"><path d="M0,0 L0,6 L9,3 z" fill="${c.stroke}"/></marker></defs>`,
  ];
  for (const e of spec.edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + a.w / 2;
    const y1 = a.y + a.h / 2;
    const x2 = b.x + b.w / 2;
    const y2 = b.y + b.h / 2;
    parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${c.stroke}" stroke-width="2" marker-end="url(#arrow)"/>`);
    if (e.label) {
      parts.push(`<text x="${(x1 + x2) / 2 + 6}" y="${(y1 + y2) / 2 - 6}" font-family="Microsoft YaHei, sans-serif" font-size="13" fill="${EXPORT_PALETTE.textSecondary}">${esc(e.label)}</text>`);
    }
  }
  for (const p of placed) {
    parts.push(`<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="10" fill="${c.fill}" stroke="${c.stroke}" stroke-width="2"/>`);
    parts.push(`<text x="${p.x + p.w / 2}" y="${p.y + 30}" font-family="Microsoft YaHei, sans-serif" font-size="16" font-weight="bold" text-anchor="middle" fill="${c.text}">${esc(p.node.label)}</text>`);
    (p.node.items ?? []).slice(0, 4).forEach((item, i) => {
      parts.push(`<text x="${p.x + p.w / 2}" y="${p.y + 52 + i * 18}" font-family="Microsoft YaHei, sans-serif" font-size="12" text-anchor="middle" fill="${EXPORT_PALETTE.textSecondary}">${esc(item)}</text>`);
    });
  }
  parts.push('</svg>');
  return parts.join('\n');
}

/** Emit draw.io mxGraph XML (editable source, `.drawio`). */
export function toDrawioXml(spec: DiagramSpec): string {
  // 数据图/甘特图没有可拖拽的节点，但 `.drawio` 必须仍是**非空**源：批量重渲靠
  // PNG 里有没有内嵌源区分「我们画的图」与「人工替换的图」，空串会让一张自己的图
  // 下次被误判成人工替换、从此不再重渲。这里给一个可读的占位节点 + 一句说明。
  if (isDataFigure(spec.type)) {
    const note = `数据图由 HTML 模板渲染，请在 .json 里改数：${spec.type}`;
    return [
      `<mxfile host="Sparkii" agent="bid-writing" version="1">`,
      `<diagram id="${esc(spec.title)}" name="${esc(spec.title)}">`,
      `<mxGraphModel dx="800" dy="600" grid="0"><root>`,
      `<mxCell id="0"/><mxCell id="1" parent="0"/>`,
      `<mxCell id="t" value="${esc(`${spec.title}\\n${note}`)}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=${EXPORT_PALETTE.drawio.fill};strokeColor=${EXPORT_PALETTE.drawio.stroke};" vertex="1" parent="1"><mxGeometry x="80" y="60" width="320" height="80" as="geometry"/></mxCell>`,
      `</root></mxGraphModel></diagram></mxfile>`,
    ].join('');
  }
  const placed = layout(spec);
  const cells = placed.map((p, i) => {
    const value = p.node.items?.length
      ? `${esc(p.node.label)}&#10;${p.node.items.map(esc).join('&#10;')}`
      : esc(p.node.label);
    return `<mxCell id="n${i}" value="${value}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=${EXPORT_PALETTE.drawio.fill};strokeColor=${EXPORT_PALETTE.drawio.stroke};" vertex="1" parent="1"><mxGeometry x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" as="geometry"/></mxCell>`;
  });
  const edges = spec.edges.map((e, i) => {
    const idxFrom = placed.findIndex((p) => p.node.id === e.from);
    const idxTo = placed.findIndex((p) => p.node.id === e.to);
    if (idxFrom < 0 || idxTo < 0) return '';
    return `<mxCell id="e${i}" value="${esc(e.label ?? '')}" style="edgeStyle=orthogonalEdgeStyle;html=1;endArrow=block;" edge="1" parent="1" source="n${idxFrom}" target="n${idxTo}"><mxGeometry relative="1" as="geometry"/></mxCell>`;
  });
  return [
    `<mxfile host="Sparkii" agent="bid-writing" version="1">`,
    `<diagram id="${esc(spec.title)}" name="${esc(spec.title)}">`,
    `<mxGraphModel dx="800" dy="600" grid="0"><root>`,
    `<mxCell id="0"/><mxCell id="1" parent="0"/>`,
    ...cells,
    ...edges.filter(Boolean),
    `</root></mxGraphModel></diagram></mxfile>`,
  ].join('');
}
