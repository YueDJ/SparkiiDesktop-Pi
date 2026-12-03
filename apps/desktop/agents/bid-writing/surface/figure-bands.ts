/**
 * 结构图的**分层**（band）模型 —— `figure-html.ts`（流程图/时序图/旧 TB·LR）与
 * `figure-band-html.ts`（架构/拓扑的等宽分层带）共用同一套分层口径。
 *
 * 为什么单拉一个文件：两个模板都要"哪些节点同层、层名是什么"，如果各写一份，
 * 下次改分层规则（例如流程图改最深路径）一定只改到一处，另一处悄悄不同步。
 * 放这里也顺手解开一个循环依赖：`figure-html.ts` 要把 architecture/topology 分派给
 * `figure-band-html.ts`，而后者又要分层——两边都 import 这个模块就没有环。
 */
import type { DiagramSpec, GraphNode } from './figure-converter.js';

export interface Band {
  /** 分组键（`''` = 未分组）。 */
  key: string;
  /** 分组名；null 表示这一层不画标签（流程图 / 未分组）。 */
  label: string | null;
  nodes: GraphNode[];
}

/** 图的类型名（调试开关 `showInnerKind` 打开时才印；两个模板共用一份）。 */
export const KIND: Record<DiagramSpec['type'], string> = {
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
