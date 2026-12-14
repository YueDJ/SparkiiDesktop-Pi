/**
 * 素材占位图（P2b）——「没有素材时放一张占位图，导出后人工双击替换」。
 *
 * 为什么要有它：标书里有一类图不是画出来的，是**素材**（营业执照、资质证书、
 * 专利证书、产品截图、现场照片、业绩合同扫描件）。素材没攒齐不该堵住写作与导出，
 * 但正文也不能凭空指向一个不存在的 PNG（导出时会被当成「引用了不存在的图」报错）。
 * 所以正文写 `![营业执照（副本）](pending:营业执照（副本）)`，导出前由
 * `pending-figures.ts` 把它换成本模块渲染出来的占位 PNG：编号、图题、图目录
 * 一切照常，只有那张图是「此处插入」的空位。
 *
 * 视觉上必须一眼看出**这不是成品图**（白底 + 灰虚线框 + 浅灰底 + 三行字），
 * 外框/字号/配色复用 `figure-frame.ts`（同一套标题区与页脚，不另起一套规范）。
 *
 * 位置：`shared/figures/`——它服务的是**主进程的导出链路**（`electron/main/ipc.ts`），
 * 不是某个智能体的 UI。
 *
 * 语法（`ref` 以 `pending:` 开头即占位；`?` 后面是给人工看的建议规格）：
 *   ![营业执照（副本）](pending:营业执照（副本）)
 *   ![营业执照（副本）](pending:营业执照（副本）?建议：A4 彩色扫描 300dpi)
 */
import { EXPORT_PALETTE } from './figure-palette.js';
import { FIGURE_BODY_WIDTH_PX } from '../figure-print.js';
import { FIGURE_HEIGHT_CAP_PX } from '../figure-size.js';
import { esc, figureShell } from './figure-frame.js';
/** 占位图只需要 `type` / `title` / `style.palette` / `layout`；type-only，无运行时依赖。 */
import type { DiagramSpec } from './figure-converter.js';

/** `ref` 前缀：`figures/xx.png` 是成品图，`pending:xx` 是待插入素材。 */
export const PENDING_PREFIX = 'pending:';
/** 缺省建议规格（用户没写 `?…` 时用它，导出体检里也照这个口径提示）。 */
export const DEFAULT_PENDING_HINT = 'A4 扫描件，300dpi';
/** 第三行小字：告诉人工这张图是可以被替换的。 */
export const PLACEHOLDER_NOTE = '导出后可双击本图替换成实际素材';
/**
 * 第三行小字后面的那句话：占位**不替**未来的扫描件占位整页。
 *
 * 这句话是给写正文的人看的：以前占位图是 A4 整页高（816px），一张就吃掉整页，
 * 正文后面半页空白。现在占位只要 0.32 × 版心高（261px），真图一换上来，
 * Word 自己会重排——版面不该为一个还没影的扫描件先空着。
 */
export const PLACEHOLDER_REFLOW_HINT = '实际素材可能占整页，替换后版面会自动调整';
/** 占位图版心宽：与其它图同一条口径（`shared/figure-print.ts`）。 */
export const PLACEHOLDER_WIDTH = FIGURE_BODY_WIDTH_PX;
/**
 * 占位图盒高 = 素材占位档的高度上限（规范第 3 批：0.32 × 版心高 = 261px）。
 *
 * 这个尺寸就是渲染尺寸（不是渲染完再缩）：占位图里的字按 261px 高的盒子排版，
 * 所以打印时图内最小字号仍然是 9pt，不会因为「图变小了」而糊掉。
 */
export const PLACEHOLDER_HEIGHT = FIGURE_HEIGHT_CAP_PX.pending;
/** 虚线框描边（灰）与浅灰底；白底来自共用外框。 */
const BOX_LINE = EXPORT_PALETTE.source; // #6B7280 (P1-5)
const BOX_FILL = '#F7F8FA';

export interface PendingRef {
  /** 素材名称（`pending:` 后面 `?` 之前那段）。 */
  name: string;
  /** 建议规格（`?` 后面那段，去掉前缀「建议：」）；缺省 `DEFAULT_PENDING_HINT`。 */
  hint: string;
}

/**
 * 拆 `pending:` 引用。不是占位引用、或名称为空时返回 `null`
 * （空名称没有可显示的东西，按普通缺失图处理更诚实）。
 */
export function parsePendingRef(ref: string): PendingRef | null {
  const text = String(ref ?? '').trim();
  if (!text.toLowerCase().startsWith(PENDING_PREFIX)) return null;
  const body = text.slice(PENDING_PREFIX.length);
  const cut = body.search(/[?？]/);
  const name = (cut < 0 ? body : body.slice(0, cut)).trim();
  if (!name) return null;
  const rawHint = cut < 0 ? '' : body.slice(cut + 1).trim();
  const hint = rawHint.replace(/^建议\s*[：:]\s*/, '').trim();
  return { name, hint: hint || DEFAULT_PENDING_HINT };
}

/**
 * 这是不是一条 `pending:` 引用（**只看前缀**）。
 *
 * 与 `parsePendingRef()` 的区别：那个在名称为空时返回 `null`（导出链路没有名字就
 * 不渲染占位图）；编辑器预览相反——`![](pending:)` 也得画成占位块，不然用户看到的
 * 是断图。所以这里只问「前缀对不对」，名称兜底交给显示层（`未命名素材`）。
 */
export function isPendingRef(ref: string): boolean {
  return String(ref ?? '').trim().toLowerCase().startsWith(PENDING_PREFIX);
}

/**
 * 素材名 → 文件名片段：保留可读部分（人工替换时能对上名字）+ 8 位短哈希。
 * 哈希保证「不同素材名撞不出同一个文件、同一素材名永远同一个文件」。
 *
 * 字符集必须与产物管线的写入白名单**同一口径**（`PIPELINE_FIGURE_PATH_RE`：
 * `[\p{L}\p{N}._-]`）：占位图的写盘要过 principal，文件名里带 `（）`/`()`/`?`
 * 这类标点时写盘会被白名单拒掉，渲染失败→导出失去这张占位图。所以这里把所有
 * 非白名单字符统一换成 `_`（中文/数字照旧保留，人工一眼能认）。
 */
export function placeholderSlug(name: string): string {
  const readable = String(name)
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 40);
  return `${readable || 'asset'}-${shortHash(String(name).trim())}`;
}

/** `figures/pending-<slug>.png`：正文里引用的那份（与其它图同一条相对路径口径）。 */
export function pendingFigureRef(name: string): string {
  return `figures/${pendingFigureFile(name)}`;
}

/** `pending-<slug>.png`。 */
export function pendingFigureFile(name: string): string {
  return `pending-${placeholderSlug(name)}.png`;
}

/**
 * 这个文件名是不是导出的素材占位图（`pending-<slug>.png`）。
 *
 * 文件树里要给它打「素材占位」标：它是导出的副产物，不是用户画的图——
 * 混在 `output/figures/` 里不标，用户会以为自己的图库多了一张真图。
 */
export function isPendingFigureFile(file: string): boolean {
  return /^pending-[^/\\]+\.png$/i.test(String(file ?? '').trim());
}

/** 指纹旁挂文件：只用于「同一素材的提示变了要重渲」，不是图的源（不进 `*.json`）。 */
export function pendingStampFile(name: string): string {
  return `pending-${placeholderSlug(name)}.txt`;
}

/** 32 位 FNV-1a：够短、够稳、不引依赖（只需要「同名同串、异名异串」）。 */
function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  let second = 0x9e3779b9;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    second ^= text.charCodeAt(i);
    second = Math.imul(second, 0x85ebca6b) >>> 0;
  }
  return (hash.toString(16).padStart(8, '0') + second.toString(16).padStart(8, '0')).slice(0, 8);
}

export interface PlaceholderFigure {
  /** 完整 HTML 文档（自带样式，渲染器直接加载）。 */
  html: string;
  /** 布局盒宽（逻辑 px @96dpi）：A4 版心 577。 */
  width: number;
  /** 布局盒高：A4 纵向比例 816。 */
  height: number;
}

/** 占位图专属样式（只加布局类，字号/配色仍来自 `figure-frame.ts` 的共用底样式）。 */
function placeholderCss(): string {
  return `
.ph .phbox{flex:1 1 auto;min-height:150px;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:18px 28px;border:1.5px dashed ${BOX_LINE};border-radius:6px;background:${BOX_FILL}}
.ph .phmain{font-size:15px;line-height:22px;font-weight:700;color:${EXPORT_PALETTE.text};text-align:center;overflow-wrap:anywhere}
.ph .phhint{font-size:12.67px;line-height:18px;color:${EXPORT_PALETTE.textSecondary};text-align:center;overflow-wrap:anywhere}
.ph .phnote{font-size:12.67px;line-height:17px;color:${BOX_LINE};text-align:center;overflow-wrap:anywhere}
`;
}

/**
 * 一张占位图：版心宽 × 0.32 版心高（577 × 261），标题区写素材名，主体是一个灰虚线空框，
 * 框里四行字（此处插入…/ 建议规格 / 可双击替换 / 替换后版面自动调整）。
 */
export function renderPlaceholderHtml(name: string, hint: string = DEFAULT_PENDING_HINT): PlaceholderFigure {
  const material = String(name ?? '').trim() || '待补充素材';
  const advice = String(hint ?? '').trim() || DEFAULT_PENDING_HINT;
  // 占位图不是「画出来的图」：它没有 spec 数据，只借共用外框（标题区/页脚/字号）。
  const spec: DiagramSpec = { type: 'architecture', title: material, layout: 'TB', nodes: [], edges: [] };
  const body = `<div class="phbox"><div class="phmain">此处插入：${esc(material)}</div><div class="phhint">建议：${esc(advice)}</div><div class="phnote">${esc(PLACEHOLDER_NOTE)}</div><div class="phnote">${esc(PLACEHOLDER_REFLOW_HINT)}</div></div>`;
  const footer = `<div class="ftr"><div class="frow"><span>素材占位图 · 非成品图</span><span class="fsrc">待插入实际素材</span></div></div>`;
  const html = figureShell({
    spec,
    // 占位图不是成品图：标题（素材名）与「素材占位」标签都印，不跟正文图的三段默认值走。
    head: { title: true, label: '素材占位' },
    height: PLACEHOLDER_HEIGHT,
    body,
    footer,
    figClass: 'ph',
    extraCss: placeholderCss(),
    width: PLACEHOLDER_WIDTH,
  });
  return { html, width: PLACEHOLDER_WIDTH, height: PLACEHOLDER_HEIGHT };
}
