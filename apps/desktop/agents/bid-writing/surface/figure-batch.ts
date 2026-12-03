/**
 * 老项目图表批量重渲 —— 把项目里**已有**的图按当前打印口径（`shared/figure-print.ts`：
 * 目标宽 1803px，A4 版心上 300ppi）重出一遍。
 *
 * 为什么需要它：出图链路修好后（main `3f9f2b4`），**新**生成的图是 1803px 宽；
 * 但历史项目里落盘的还是 640×550（A4 上只有 99ppi）的旧图。正文引用不动，
 * 用户点一下重渲即可把旧图升级到新口径。
 *
 * 三条硬规则（不要自由发挥）：
 *  1. 只重渲有结构化源的图：`.json` → `normalizeSpec()` → `toHtml()` →
 *     `htmlRenderTarget()` → `renderDiagram()`，覆盖同名 `.png`；
 *     `.json` / `.drawio` 一律不改。
 *  2. 没有 `.json` 的图跳掉（只有 `.drawio` 或只有 `.png` 时无法脱离 draw.io 重渲）。
 *  3. PNG 里没有内嵌 draw.io 源（tEXt `mxfile`）的图视为**用户自己换过的图**，
 *     绝不覆盖 —— 人工换图是我们承诺过的能力。
 *
 * 不改编任何 `.md`：这里只写 `output/figures/<name>.png` 一个路径（见
 * `renderTargetPath`），`output/manuscript/` 只被读取用于计数，从不写入。
 *
 * 幂等：不做「已重渲」标记，重跑只是用同样的口径再画一次覆盖同名 PNG。
 * 不谎报成功：成功=渲染 IPC `ok` **且**回读 PNG 的 IHDR 宽高确实等于目标像素；
 * 尺寸不符按失败记录（那正是 `a40fba5` 之前的静默 bug：调用方以为放大了，
 * 实际出图还是 1x）。重渲前已经是目标宽度的图会在 `alreadyAtTarget` 里点名。
 */
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';
import { normalizeSpec, toDrawioXml } from './figure-converter.js';
import { htmlRenderTarget, toHtml } from './figure-html.js';

export const FIGURES_DIR = 'output/figures';
/** 只读、从不写：批量动作的证据位（md 哈希由验证脚本核对）。 */
export const MANUSCRIPT_DIR = 'output/manuscript';

/** 认作图表资产的扩展名（一次生成落三件同名文件）。 */
const FIGURE_EXTENSIONS = ['json', 'drawio', 'png'] as const;

export interface FigureBatchApi {
  workspaceList?: SparkiiApi['workspaceList'];
  workspaceRead: SparkiiApi['workspaceRead'];
  workspaceReadBytes: SparkiiApi['workspaceReadBytes'];
  renderDiagram: SparkiiApi['renderDiagram'];
}

export interface FigureBatchProgress {
  /** 1-based：第几张（只数真的要重渲的图）。 */
  done: number;
  total: number;
  name: string;
}

export interface FigureBatchDeps {
  sessionId: string;
  api: FigureBatchApi;
  onProgress?: (progress: FigureBatchProgress) => void;
}

export type FigureSkipCode =
  /** 只有 `.json`/`.drawio`，没有 PNG：正文引不到它，不凭空造图。 */
  | 'NO_PNG'
  /** 没有 `.json`：无法脱离 draw.io 重渲。 */
  | 'NO_SOURCE'
  /** `.json` 在，但 `normalizeSpec()` 不认。 */
  | 'BAD_SOURCE'
  /** PNG 里没有内嵌源：人工替换过的图，绝不覆盖。 */
  | 'MANUAL_EDIT'
  /** P2b 素材占位图（`pending-`）：导出时按需重画，不归批量重渲管。 */
  | 'PLACEHOLDER';

export interface FigureSkip {
  name: string;
  code: FigureSkipCode;
  reason: string;
}

export interface FigureFailure {
  name: string;
  reason: string;
}

export interface FigureBatchResult {
  /** `output/figures/` 里认出来的图（同名三件合并成一个，含跳过与失败）。 */
  total: number;
  /** 渲染成功且回读尺寸等于目标像素的图。 */
  rendered: string[];
  /** 重渲前 PNG 已经是目标宽度的图（幂等证据；仍然重出）。 */
  alreadyAtTarget: string[];
  skipped: FigureSkip[];
  failed: FigureFailure[];
  /** 目录读不到/不存在时的原因；有它就没有可做的事。 */
  notice?: string;
  durationMs: number;
}

/** `fig-5-2-architecture.png` → `fig-5-2-architecture`；非图表资产返回 null。 */
export function figureNameOf(entry: string): string | null {
  const match = /^(.+)\.(json|drawio|png)$/i.exec(String(entry ?? '').trim());
  if (!match) return null;
  const extension = match[2].toLowerCase();
  return (FIGURE_EXTENSIONS as readonly string[]).includes(extension) ? match[1] : null;
}

/** 目录 entries → 图名（去重、稳定排序；一次生成的三件只算一张图）。 */
export function figureNamesOf(entries: readonly string[]): string[] {
  const names = new Set<string>();
  for (const entry of entries) {
    const name = figureNameOf(entry);
    if (name) names.add(name);
  }
  return [...names].sort();
}

export function renderTargetPath(name: string): string {
  return `${FIGURES_DIR}/${name}.png`;
}

/**
 * PNG 里有没有内嵌的 draw.io 源（tEXt chunk，keyword `mxfile`）。
 *
 * 这是「人工替换」的唯一判据：`renderDiagram` 每次出图都会 `embedSourceXml`，
 * 没有它的 PNG 不是我们画的（用户拿自己的图/别的工具覆盖过），一律不碰。
 * 结构不合法的 PNG 也返回 false（保守：宁可不重渲，也不覆盖用户的图）。
 */
export function hasEmbeddedSource(png: Uint8Array | undefined | null): boolean {
  if (!png || png.length < 8) return false;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) if (png[i] !== signature[i]) return false;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  while (offset + 8 <= png.length) {
    const length = view.getUint32(offset);
    const typeStart = offset + 4;
    const dataStart = typeStart + 4;
    const dataEnd = dataStart + length;
    if (length > png.length || dataEnd + 4 > png.length) return false;
    const type = String.fromCharCode(png[typeStart], png[typeStart + 1], png[typeStart + 2], png[typeStart + 3]);
    if (type === 'tEXt') {
      const keyword = 'mxfile';
      let matches = length > keyword.length;
      for (let i = 0; matches && i < keyword.length; i += 1) matches = png[dataStart + i] === keyword.charCodeAt(i);
      // keyword 之后必须是 NUL 分隔符（PNG tEXt 规范），避免 `mxfilex` 之类误判。
      if (matches && png[dataStart + keyword.length] === 0) return true;
    }
    if (type === 'IEND') return false;
    offset = dataEnd + 4;
  }
  return false;
}

/** PNG IHDR 的像素宽（不是文件字节数）：用来回读校验，不信任调用方的参数。 */
export function pngWidth(png: Uint8Array | undefined | null): number | null {
  if (!png || png.length < 24) return null;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  // signature(8) + IHDR length(4) + IHDR type(4) = 16 → width 在 16..20。
  const width = view.getUint32(16);
  return width > 0 ? width : null;
}

function base64ToBytes(base64: string | undefined): Uint8Array | null {
  if (typeof base64 !== 'string' || !base64) return null;
  // 渲染层没有 Node Buffer（主进程/测试里 atob 也在标准全局上）。
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * 出图自检：读回 PNG 的 IHDR 像素宽。
 *
 * 渲染 IPC 说 ok 只代表写了文件；尺寸才是「300ppi」这个承诺本身。批量重渲与
 * 标书面板的新图走同一支（面板那边不合口径就报错，不静默插一张糊图）。
 */
export async function readRenderedWidth(
  api: { workspaceReadBytes: FigureBatchApi['workspaceReadBytes'] },
  sessionId: string,
  path: string,
): Promise<{ width: number | null; reason?: string }> {
  const read = await api.workspaceReadBytes({ sessionId, path });
  const bytes = read.ok ? base64ToBytes(read.bytesBase64) : null;
  if (!bytes) return { width: null, reason: read.ok ? '内容为空' : read.reason };
  return { width: pngWidth(bytes) };
}

/** 计划里要重渲的一张图：分类时就把 spec / HTML / 目标框算好。 */
interface RenderPlan {
  name: string;
  html: string;
  sourceXml: string;
  width: number;
  height: number;
  scale: number;
  /** 渲染后应有的像素宽（= round(width × scale)）。 */
  targetWidth: number;
  /** 重渲前 PNG 的像素宽（null = 读不出，按不符处理）。 */
  previousWidth: number | null;
  /** 之前就已经是目标宽度。 */
  alreadyAtTarget: boolean;
}

/**
 * 重渲一个项目 `output/figures/` 下所有能重渲的图。串行执行（渲染器本身是
 * 常驻单例 + 内部队列，这里不再造第二个并发窗口）。
 */
export async function rerenderProjectFigures(deps: FigureBatchDeps): Promise<FigureBatchResult> {
  const started = Date.now();
  const { sessionId, api } = deps;
  const result: FigureBatchResult = {
    total: 0,
    rendered: [],
    alreadyAtTarget: [],
    skipped: [],
    failed: [],
    durationMs: 0,
  };

  const listing = await api.workspaceList?.({ sessionId, path: FIGURES_DIR });
  if (!listing || !listing.ok) {
    result.notice = `读不到 ${FIGURES_DIR}（${listing && !listing.ok ? listing.reason : '工作区不可用'}），没有可重渲的图`;
    result.durationMs = Date.now() - started;
    return result;
  }

  const entries = new Set(listing.entries ?? []);
  const names = figureNamesOf([...entries]);
  result.total = names.length;

  // ── 第一遍：分类（只读）。分类决定"要重渲几张"，进度才有 x/y 的分母。 ──
  const plans: RenderPlan[] = [];
  for (const name of names) {
    // 素材占位图（P2b）没有 .json 源：导出时会按当前名称/提示重画，这里跳过它，
    // 不把它混进「无结构化源」里，让用户以为自己的图有问题。
    if (name.startsWith('pending-')) {
      result.skipped.push({
        name,
        code: 'PLACEHOLDER',
        reason: '素材占位图（导出时按需重画），不参与批量重渲',
      });
      continue;
    }
    if (!entries.has(`${name}.png`)) {
      result.skipped.push({
        name,
        code: 'NO_PNG',
        reason: '只有结构化源、没有 PNG：正文引用不到这张图，未凭空出图',
      });
      continue;
    }
    const png = await api.workspaceReadBytes({ sessionId, path: renderTargetPath(name) });
    const bytes = png.ok ? base64ToBytes(png.bytesBase64) : null;
    if (!png.ok || !bytes) {
      result.failed.push({ name, reason: `读不到 PNG（${png.ok ? '内容为空' : png.reason}）` });
      continue;
    }
    const source = await api.workspaceRead({ sessionId, path: `${FIGURES_DIR}/${name}.json` });
    if (!source.ok || typeof source.content !== 'string' || !source.content.trim()) {
      result.skipped.push({
        name,
        code: 'NO_SOURCE',
        reason: '没有 .json 结构化源，无法脱离 draw.io 重渲（保留原图）',
      });
      continue;
    }
    let spec: ReturnType<typeof normalizeSpec> = null;
    try {
      spec = normalizeSpec(JSON.parse(source.content));
    } catch {
      spec = null;
    }
    if (!spec) {
      result.skipped.push({
        name,
        code: 'BAD_SOURCE',
        reason: '.json 不是可识别的图结构（normalizeSpec 不认），保留原图',
      });
      continue;
    }
    if (!hasEmbeddedSource(bytes)) {
      // 硬要求：用户手工换过的图（PNG 里没有内嵌源）一行都不碰。
      result.skipped.push({
        name,
        code: 'MANUAL_EDIT',
        reason: 'PNG 里没有内嵌 draw.io 源，视为人工替换的图，绝不覆盖',
      });
      continue;
    }
    const figure = toHtml(spec);
    const target = htmlRenderTarget(figure);
    const targetWidth = Math.round(target.width * target.scale);
    const previousWidth = pngWidth(bytes);
    plans.push({
      name,
      html: figure.html,
      sourceXml: toDrawioXml(spec),
      ...target,
      targetWidth,
      previousWidth,
      alreadyAtTarget: previousWidth === targetWidth,
    });
  }

  // ── 第二遍：串行重渲（覆盖同名 PNG，.json/.drawio/.md 全不动）。 ──
  for (let index = 0; index < plans.length; index += 1) {
    const plan = plans[index];
    deps.onProgress?.({ done: index + 1, total: plans.length, name: plan.name });
    const rendered = await api.renderDiagram({
      sessionId,
      path: renderTargetPath(plan.name),
      html: plan.html,
      width: plan.width,
      height: plan.height,
      scale: plan.scale,
      // 重渲同时刷新内嵌源：下次还能被认作"我们画的图"，人工替换的判据才不会误伤。
      sourceXml: plan.sourceXml,
    });
    if (!rendered.ok) {
      result.failed.push({ name: plan.name, reason: rendered.reason });
      continue;
    }
    // 回读校验：渲染 IPC 说 ok 只代表写了文件，尺寸才是"300ppi"这个承诺本身。
    const check = await api.workspaceReadBytes({ sessionId, path: renderTargetPath(plan.name) });
    const written = check.ok ? base64ToBytes(check.bytesBase64) : null;
    const writtenWidth = pngWidth(written);
    if (!written || writtenWidth === null) {
      result.failed.push({ name: plan.name, reason: `回读校验失败（${check.ok ? '内容为空' : check.reason}）` });
      continue;
    }
    if (writtenWidth !== plan.targetWidth) {
      result.failed.push({
        name: plan.name,
        reason: `出图宽度 ${writtenWidth}px，不是目标 ${plan.targetWidth}px（渲染器没按 scale 放大）`,
      });
      continue;
    }
    result.rendered.push(plan.name);
    if (plan.alreadyAtTarget) result.alreadyAtTarget.push(plan.name);
  }

  result.durationMs = Date.now() - started;
  return result;
}

const SKIP_LABEL: Record<FigureSkipCode, string> = {
  NO_PNG: '无 PNG',
  NO_SOURCE: '无结构化源',
  BAD_SOURCE: '源不可识别',
  MANUAL_EDIT: '人工替换',
  PLACEHOLDER: '素材占位',
};

/** 一行结论（成功 / 分类跳过 / 失败），失败绝不静默。 */
export function summarizeFigureBatch(result: FigureBatchResult): string {
  if (result.notice) return result.notice;
  if (!result.total) return `${FIGURES_DIR} 下没有图，无需重渲`;
  const parts = [`重渲完成：成功 ${result.rendered.length} 张`];
  const skipped = result.skipped.length
    ? `跳过 ${result.skipped.length} 张（${skipBreakdown(result)}）`
    : '跳过 0 张';
  parts.push(skipped);
  parts.push(result.failed.length ? `失败 ${result.failed.length} 张` : '失败 0 张');
  return parts.join('，');
}

function skipBreakdown(result: FigureBatchResult): string {
  const counts = new Map<FigureSkipCode, number>();
  for (const skip of result.skipped) counts.set(skip.code, (counts.get(skip.code) ?? 0) + 1);
  return [...counts.entries()].map(([code, count]) => `${SKIP_LABEL[code]} ${count}`).join(' / ');
}

/** 明细里用文件名：NO_PNG 的那几张本来就没有 PNG，别写成 `.png`。 */
function fileLabel(skip: FigureSkip): string {
  return skip.code === 'NO_PNG' ? skip.name : `${skip.name}.png`;
}

/** 逐条明细（弹窗里贴出来；`文件 — 原因`）。 */
export function describeFigureBatch(result: FigureBatchResult): string[] {
  const lines: string[] = [];
  for (const name of result.rendered) {
    lines.push(`✓ ${name}.png${result.alreadyAtTarget.includes(name) ? '（重渲前已是目标尺寸）' : ''}`);
  }
  for (const skip of result.skipped) {
    lines.push(`– ${fileLabel(skip)} — 跳过（${SKIP_LABEL[skip.code]}）：${skip.reason}`);
  }
  for (const failure of result.failed) {
    lines.push(`✗ ${failure.name}.png — 失败：${failure.reason}`);
  }
  return lines;
}
