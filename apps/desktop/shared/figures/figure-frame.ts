/**
 * 图表模板的**共用框**（标题区 / 单位标签 / 页脚 / 字号刻度 / 文字量算）。
 *
 * 位置：`shared/figures/`（与 `shared/figure-print.ts`、`shared/docx-metrics.ts` 同一层）。
 * 主进程的导出链路与智能体层的模板都要用它，所以它不能待在智能体层，
 * 否则 main 进程就得 import agents（见 `test/arch-no-agents-import.test.ts`）。
 *
 * 为什么单拉一个文件：结构图（`figure-html.ts`）与数据图（`figure-chart-html.ts`）
 * 必须是"同一套视觉规范"——字号刻度、圆角、边框、调色板只能有一处定义。
 * 如果两份模板各写一份字号和颜色，下次改打印规格时一定会drift（而且没人会去看）。
 *
 * 这里只放**两个渲染物共用**的东西：不写任何结构图/数据图专属的布局。
 */
import { EXPORT_PALETTE, GRAY_TONES } from './figure-palette.js';
export { GRAY_TONES } from './figure-palette.js';
/** 只用到 `title` 与 `style.palette`；`import type` 编译后没有运行时依赖。 */
import type { DiagramSpec } from './figure-converter.js';

/**
 * 字号刻度来自 `packages/theme`（font.size-*），导出物固定浅色，不跟 UI 主题。
 *
 * 2026-12-15（P2-5）：梯底从 12px（9.00pt，离 8.625 红线只差 0.375）提到 **12.67px**
 * （12.67 × 0.75 = 9.50pt）。打印倍率 1.000 时图内最小字就是 9.50pt；图再缩小由
 * `fitFigureSize()` 按 9pt 红线守住。
 * 梯子：14（图题）/ 13（节点）/ 12.67（次要文字、刻度、层名）。
 */
export const FONT = { title: 14, kind: 12.67, node: 13, sub: 12.67, band: 12.67 } as const;
/** 整数行高：浏览器算出来的行盒高度是整数，布局盒高度才可推算。 */
export const LINE = { title: 18, kind: 16, node: 17, sub: 16, band: 16 } as const;

/** band 下标 → 灰阶第二编码类名（6 档循环）。 */
export function toneClassOf(index: number): string {
  const n = GRAY_TONES.length;
  return `tone-${((index % n) + n) % n}`;
}

export const PAD_TOP = 2;
export const PAD_BOTTOM = 6;
/** 标题区：padding-bottom 8 + 1px 分隔线，再留 12 的下边距。 */
export const HEAD_BOX = 8 + 1 + 12;
/** 页脚：12 上边距 + 8 内边距 + 1px 分隔线。 */
export const FOOT_BOX = 12 + 8 + 1;

/** 行首禁则：这些标点不单独起行（与浏览器的中文折行习惯对齐）。 */
const CJK = /[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF\uAC00-\uD7AF]/;
const NO_LINE_START = /[，。、；：！？）》」』】％%.,;:!?)\]}]/;

export function esc(value: string): string {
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
export function charEm(ch: string): number {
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

export function textWidth(text: string, fontPx: number): number {
  let width = 0;
  for (const ch of text) width += charEm(ch) * fontPx;
  return width;
}

/** 折行 token：CJK 单字、拉丁单词、空格；行首禁则标点粘在前一个 token 上。 */
export function tokensOf(text: string): string[] {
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

/** 按宽度把文字切成最多 `maxLines` 行（图表标签用；超出部分交给调用方截断）。 */
export function wrapText(text: string, maxWidth: number, fontPx: number, maxLines: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const token of tokensOf(text)) {
    if (token === ' ') {
      if (line) line += ' ';
      continue;
    }
    const next = line + token;
    if (line && textWidth(next, fontPx) > maxWidth) {
      lines.push(line);
      line = token;
      if (lines.length === maxLines) return lines;
      continue;
    }
    line = next;
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines.length ? lines : [text];
}

/** 标题折几行（标题区宽度 = 版心宽 − 右侧单位/类型标签）。 */
export function titleLines(title: string, width: number): number {
  return lineCount(title, width - 90, FONT.title);
}

/**
 * 图头三段开关（P0-item 106 的第二版）：三段各自独立，默认值按「读者需不需要」定。
 *
 * | 区段 | 字段 | 默认 | 理由 |
 * | --- | --- | --- | --- |
 * | 左上标题（「主要设备配置数量」） | `showInnerTitle` | **关** | 与图下题注重复 |
 * | 右上单位（「单位：台（个/套）」） | `showInnerUnit` | **开** | 图里没有单位，读者读不懂量级 |
 * | 右上类型标签（「架构图」/「柱状图」） | `showInnerKind` | **关** | 内部术语，读者不需要 |
 *
 * 结构图没有「单位」这个概念，调用方不传 `unit`，那一段自然空着（不为统一硬塞）。
 */
export interface HeadOptions {
  showInnerTitle?: boolean;
  showInnerUnit?: boolean;
  showInnerKind?: boolean;
}

/** 算好的图头：要不要印标题、右上印什么标签（`null` = 不印）。 */
export interface Head {
  /** 左上标题（含标题下的分隔线）。 */
  title: boolean;
  /** 右上标签文案；`null` = 不印。单位优先于类型名。 */
  label: string | null;
}

/**
 * 图头三段 → 实际要印的两块（标题 / 右上标签）。
 *
 * `unit` 由调用方按图类型给（只有数据图/甘特图之外的图表才有单位概念）；
 * 单位默认**开**，类型名默认**关**。两者不会同时出现（右上只有一列）。
 */
export function headOf(
  spec: HeadOptions,
  unit: string | undefined,
  kind: string | undefined,
): Head {
  const showUnit = spec.showInnerUnit !== false;
  const showKind = spec.showInnerKind === true;
  const label = showUnit && unit ? unit : showKind && kind ? kind : null;
  return { title: spec.showInnerTitle === true, label };
}

/**
 * 图头高度（标题行/标签行 + 下边距 + 分隔线）。
 * 两块都不印时是 **0**：不把图头留成空白。
 */
export function headerHeight(title: string, width: number, head: Head = { title: false, label: null }): number {
  const titleHeight = head.title ? titleLines(title, width) * LINE.title : 0;
  const labelHeight = head.label ? LINE.kind : 0;
  const row = Math.max(titleHeight, labelHeight);
  return row > 0 ? row + HEAD_BOX : 0;
}

/** 调色板：`style.palette` 不认时退回 blue（与结构图同口径）。 */
export function paletteOf(spec: DiagramSpec): { fill: string; stroke: string; text: string } {
  const canvas = EXPORT_PALETTE.canvas as Record<string, { fill: string; stroke: string; text: string }>;
  return canvas[spec.style?.palette ?? 'blue'] ?? EXPORT_PALETTE.canvas.blue;
}

/**
 * 共用底样式：底色/字体/标题区/页脚。结构图与数据图都从这里起，
 * 各自只追加自己的布局类（`.box` / `.chart` 等）。
 */
export function baseCss(spec: DiagramSpec, width: number): string {
  const palette = paletteOf(spec);
  const neutral = EXPORT_PALETTE.neutral;
  const toneCss = GRAY_TONES.map((tone, index) =>
    `.tone-${index}{--fill:${tone.fill};--tone-bg:${tone.pattern};--tone-size:${tone.size};--tone-border:${tone.border}}`,
  ).join('\n');
  return `
:root{--fill:${palette.fill};--stroke:${palette.stroke};--tone-bg:none;--tone-size:auto;--tone-border:solid;--ink:${palette.text};--ink2:${EXPORT_PALETTE.textSecondary};--line:${neutral.line};--rule:${neutral.rule};--lane:${neutral.lifeline};--src:${EXPORT_PALETTE.source}}
html,body{margin:0;padding:0;background:${EXPORT_PALETTE.background}}
body{width:${width}px;color:var(--ink);font-family:"Microsoft YaHei","微软雅黑","PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",sans-serif;-webkit-font-smoothing:antialiased}
${toneCss}
.fig{width:${width}px;box-sizing:border-box;padding:${PAD_TOP}px 0 ${PAD_BOTTOM}px;display:flex;flex-direction:column;align-items:stretch}
.hd{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:0 0 8px;border-bottom:1px solid var(--rule);margin-bottom:12px}
.hd.r{justify-content:flex-end}
.ttl{font-size:${FONT.title}px;line-height:${LINE.title}px;font-weight:700;color:var(--ink);overflow-wrap:anywhere;white-space:normal}
.kind{flex:0 0 auto;font-size:${FONT.kind}px;line-height:${LINE.kind}px;color:var(--ink2);white-space:nowrap}
.ftr{margin-top:12px;padding-top:8px;border-top:1px solid var(--rule);display:flex;flex-direction:column;gap:4px;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:var(--ink2)}
.ftr .frow{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.ftr .fsrc{flex:0 0 auto;font-family:"SimSun","宋体",serif;font-size:${FONT.sub}px;line-height:${LINE.sub}px;color:${EXPORT_PALETTE.source};white-space:nowrap;max-width:70%;overflow:hidden;text-overflow:ellipsis}
`;
}

export interface ShellOptions {
  spec: DiagramSpec;
  /** 图头（要不要标题、右上印什么）：由 `headOf()` 算好传进来，高度与 HTML 不会各说各话。 */
  head: Head;
  /** 布局盒高度（`toHtml()` 算出来的数，不是 CSS 自适应）。 */
  height: number;
  /** 主体 HTML（结构图的分层/泳道，或数据图的一张内联 SVG）。 */
  body: string;
  /** 页脚 HTML（自带 `.ftr` 容器）。 */
  footer: string;
  /** `.fig` 上的附加类名（`tb` / `lr` / `seq` / `chart`）。 */
  figClass: string;
  /** `toHtml()` 的紧凑模式变量（结构图需要；数据图传空串）。 */
  styleVars?: string;
  /** 各模板自己的布局类样式。 */
  extraCss?: string;
  width: number;
}

/**
 * 图头 HTML：标题在左、右上一列标签。三段都不印时整块不出（不留空白、不出分隔线）。
 * 只印右上标签时靠右（`.hd.r`）——单独的标签贴左边像漏了半句话。
 */
function headHtml(spec: DiagramSpec, head: Head): string {
  const title = head.title ? `<div class="ttl">${esc(spec.title)}</div>` : '';
  const label = head.label ? `<div class="kind">${esc(head.label)}</div>` : '';
  if (!title && !label) return '';
  return `<div class="hd${head.title ? '' : ' r'}">${title}${label}</div>`;
}

/**
 * 完整 HTML 文档：`<head>` 里是共用底样式 + 模板自己的布局样式，
 * `body` 里是图头 / 主体 / 页脚三段（宽度固定，高度由调用方算好写成 px）。
 */
export function figureShell(opts: ShellOptions): string {
  const css = baseCss(opts.spec, opts.width) + (opts.extraCss ?? '');
  const head = headHtml(opts.spec, opts.head);
  const classes = ['fig', opts.figClass].filter(Boolean).join(' ');
  const style = [`height:${opts.height}px`, opts.styleVars ?? ''].filter(Boolean).join(';');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(opts.spec.title)}</title><style>${css}</style></head><body><div class="${classes}" style="${style}">${head}${opts.body}${opts.footer}</div><script>window.__figureReady=(async()=>{if(document.fonts)await document.fonts.ready;await new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)))})();window.__figureReady.then(()=>{window.__figureReadyState=true},(e)=>{window.__figureError=String(e)});</script></body></html>`;
}

/**
 * 布局盒总高 = 上边距 + 图头 + 主体 + 页脚 + 下边距。
 *
 * 数据图**必须**用它算高度：`chartFigure().height` 只是主体（SVG）的高度，
 * 忘了加图头/页脚会让 `.fig` 的内容比它自己的高度高出一截——出图时被裁掉，
 * 而 PNG 尺寸看起来还是"对的"（这是最容易漏的一种错，样本图里 footer 会被切）。
 *
 * `head` 两块都不印时高度算 **0**（不留空白）。
 */
export function frameHeight(
  title: string,
  width: number,
  footerLines = 1,
  head: Head = { title: false, label: null },
): number {
  return (
    PAD_TOP +
    headerHeight(title, width, head) +
    Math.max(1, Math.ceil(footerLines)) * LINE.sub +
    FOOT_BOX +
    PAD_BOTTOM
  );
}
