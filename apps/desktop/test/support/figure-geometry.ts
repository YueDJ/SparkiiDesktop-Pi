/**
 * 图表几何度量（真渲染，离屏 Chromium / Playwright）—— 图表质量的**唯一**裁判。
 *
 * 为什么要真渲染：字号、折行、重叠、内容占比都是浏览器排版的结果。用「我们自己算的高度」
 * 去断言是我们自己骗自己——`figure-html.ts` 的估高只要少算一行，图就会被裁/留白，
 * 而估高本身仍然"自洽"。所以这里开一个真的 Chromium，按版心宽（577 逻辑 px）排版，
 * 拿每一条可见文字的 client rect 来量。
 *
 * 口径（与 `shared/figure-size.ts` 一致）：
 *  - 图最终贴在 A4 版心上，显示宽 = 577 逻辑 px，所以 HTML 里 1 CSS px = 1 逻辑 px；
 *  - 打印字号 = CSS px × 0.75 × `fitFigureSize().scale`（图太高被整体等比缩时字也跟着缩）；
 *  - 文本 rect 用 `Range.getBoundingClientRect()`（HTML，不是元素盒）——元素盒的 padding
 *    会把两段本来不相交的文字算成相交；SVG 的 `<text>` 用 `getBBox()`（字墨盒），
 *    因为 SVG 的 client rect 是字体行盒（比可见字高 1.3 倍），会把正常行距误判为重叠；
 *  - 内容包围盒 = 所有**画出来的东西**（文字 rect ∪ 有底色/边框的盒子 ∪ SVG 图形），
 *    除以画布（577 × 图高）。容器（`.fig` / `.bands`）自己没底色，不算。
 */
import { chromium, type Browser } from '@playwright/test';

/** 打印口径常量（`shared/figure-size.ts` 的同一组数；测试里不重复推导）。 */
export const CSS_PX_PER_PT = 4 / 3;

export interface TextRect {
  /** 文字内容（截断到 40 字，报告里看得懂就行）。 */
  text: string;
  /** 出处标签：`data-node` / `data-edge-label` / `data-gantt-tick` 等，方便定位。 */
  role: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** 计算后的字号（CSS px）。 */
  fontPx: number;
}

export interface Overlap {
  a: TextRect;
  b: TextRect;
  /** 相交面积（px²，> 0 才算重叠）。 */
  area: number;
  /** 相交宽/高的较小值（px）：报告"最坏的一对"用它说有多严重。 */
  depth: number;
}

export interface Measurement {
  width: number;
  /** 画布高 = 模板算出来的布局盒高度（PNG 就是这个盒）。 */
  height: number;
  /** 文档实际滚出来的高度（> height 就是内容溢出被裁）。 */
  scrollHeight: number;
  texts: TextRect[];
  /** 内容包围盒。 */
  content: { x1: number; y1: number; x2: number; y2: number };
  /** 内容包围盒占画布的宽/高比例（各自算，取小者才是结论）。 */
  fill: { width: number; height: number };
  /** 四边留白（内容盒到画布边）。 */
  margins: { top: number; right: number; bottom: number; left: number };
  minFontPx: number;
  minFontText: TextRect | null;
  /** 所有相交的文本对（按面积降序）。 */
  overlaps: Overlap[];
  /** `data-gantt-tick` 的刻度标签文字。 */
  ganttTicks: string[];
  /** `data-edge-label` 的连线标签。 */
  edgeLabels: TextRect[];
  /** 节点/卡片标题 rect（甘特左列任务名等）。 */
  /** 截图（PNG buffer）；没要求时不截。 */
  png?: Buffer;
}

const MEASURE_SOURCE = `(() => {
  const painted = [];
  const texts = [];
  const range = document.createRange();

  // 文字的角色（连线标签 / 刻度 / 节点）：优先看 data 属性；旧模板没有 data 属性，
  // 按类名识别（cap / pt 是连线标签，pn 是旧对等链路条里的**节点名**）。
  const roleOf = (el) => {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      for (const name of ['edgeLabel', 'ganttTick', 'node', 'tick']) {
        const value = node.dataset ? node.dataset[name] : undefined;
        if (value !== undefined) return name + ':' + value;
      }
      const raw = node.className;
      const cls = raw && typeof raw === 'object' && 'baseVal' in raw ? raw.baseVal : raw;
      if (typeof cls === 'string' && cls.length) {
        const padded = ' ' + cls + ' ';
        if (padded.indexOf(' cap ') >= 0 || padded.indexOf(' pt ') >= 0 || padded.indexOf(' pn ') >= 0) {
          return 'edgeLabel:class:' + cls;
        }
      }
    }
    return '';
  };

  const addTextRect = (rect, text, el) => {
    if (!text || !rect || (rect.width <= 0.2 && rect.height <= 0.2)) return;
    const style = getComputedStyle(el);
    const fontPx = Number.parseFloat(style.fontSize) || 0;
    texts.push({
      text: String(text).replace(/\\s+/g, ' ').trim().slice(0, 40),
      role: roleOf(el),
      x1: rect.left, y1: rect.top, x2: rect.right, y2: rect.bottom,
      fontPx,
    });
  };

  // 1) HTML 文字：按文本节点用 Range 量（精确到字，不含 padding）。
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE') return NodeFilter.FILTER_REJECT;
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const style = getComputedStyle(parent);
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return NodeFilter.FILTER_REJECT;
      // SVG 文字在下面按 SVG 走一遍（Range 对 SVG 不可靠）
      if (parent.ownerSVGElement) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) addTextRect(rect, node.nodeValue, node.parentElement);
  }

  // 2) SVG：图形元素都算内容；<text> 另算文本。
  //
  // 文本用 getBBox()（**字墨盒**）而不是 getClientRects()：SVG 的 client rect 是
  // 字体的行盒（13px 的字给出 17px 高的矩形），拿它判重叠会把正常行距（16px）误判成
  // 1px 重叠。字墨盒才是“读者看到的字会不会撞”。
  for (const svg of document.querySelectorAll('svg')) {
    const origin = svg.getBoundingClientRect();
    for (const el of svg.querySelectorAll('*')) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'defs' || tag === 'pattern' || tag === 'lineargradient' || tag === 'stop' || tag === 'clippath') continue;
      if (el.closest('defs')) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      const tagName = tag === 'text' || tag === 'tspan';
      if (tagName) {
        let box;
        try { box = el.getBBox(); } catch { box = null; }
        if (!box) continue;
        const rect = {
          left: origin.left + box.x, top: origin.top + box.y,
          right: origin.left + box.x + box.width, bottom: origin.top + box.y + box.height,
        };
        painted.push(rect);
        const fontPx = Number.parseFloat(style.fontSize) || 0;
        if (rect.right > rect.left + 0.2 && rect.bottom > rect.top + 0.2) {
          texts.push({
            text: String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
            role: roleOf(el),
            x1: rect.left, y1: rect.top, x2: rect.right, y2: rect.bottom,
            fontPx,
          });
        }
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0.2 && rect.height <= 0.2) continue;
      painted.push(rect);
    }
  }

  // 3) HTML 盒子：有底色或边框的（容器自己没画东西，不算）。
  //    画布底色（body/html/纯白底）不是内容——它一算进来，占比永远 100%，等于没量。
  const canvasBg = getComputedStyle(document.body).backgroundColor;
  for (const el of document.querySelectorAll('body *')) {
    if (el.ownerSVGElement) continue;
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE') continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    const bg = style.backgroundColor;
    const transparent = !bg || bg === 'transparent' || /rgba\\(.*,\\s*0\\)$/.test(bg);
    const bw = Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.borderRightWidth)
      + Number.parseFloat(style.borderBottomWidth) + Number.parseFloat(style.borderLeftWidth);
    const outline = Number.parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none';
    if (transparent && !(bw > 0) && !outline) continue;
    // 与画布同色的底：那是"把画布涂了一遍"，不是内容。
    if (bg === canvasBg && !(bw > 0) && !outline) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0.2 || rect.height <= 0.2) continue;
    painted.push(rect);
  }

  // 内容盒：painted 的并集（只取落在画布内的部分）。
  const bodyRect = document.body.getBoundingClientRect();
  const vw = bodyRect.width || document.documentElement.scrollWidth;
  const vh = document.body.scrollHeight;
  let box = null;
  for (const rect of painted) {
    if (rect.right <= 0 || rect.bottom <= 0) continue;
    const x1 = Math.max(0, rect.left), y1 = Math.max(0, rect.top);
    const x2 = Math.min(vw, rect.right), y2 = Math.min(vh, rect.bottom);
    if (x2 <= x1 || y2 <= y1) continue;
    if (!box) box = { x1, y1, x2, y2 };
    else {
      box.x1 = Math.min(box.x1, x1); box.y1 = Math.min(box.y1, y1);
      box.x2 = Math.max(box.x2, x2); box.y2 = Math.max(box.y2, y2);
    }
  }

  const ticks = [...document.querySelectorAll('[data-gantt-tick]')].map((el) => el.textContent.trim());
  return {
    width: vw, height: vh,
    texts,
    content: box,
    ticks,
  };
})()`;

/**
 * 在 Chromium 里按宽度 `width` 排版一份 HTML，量文本 rect / 内容盒 / 字号。
 *
 * `deviceScaleFactor` 只影响截图清晰度，不影响度量（rect 是 CSS px）。
 */
export async function measure(
  browser: Browser,
  html: string,
  width: number,
  options: { screenshot?: string; deviceScaleFactor?: number; canvasHeight?: number } = {},
): Promise<Measurement> {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    deviceScaleFactor: options.deviceScaleFactor ?? 1,
    colorScheme: 'light',
  });
  const page = await context.newPage();
  await page.setContent(html, { waitUntil: 'load' });
  // 字体必须就绪：`Microsoft YaHei` 没加载完就量，字宽/折行都会变。
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  const raw = (await page.evaluate(MEASURE_SOURCE)) as {
    width: number;
    height: number;
    texts: TextRect[];
    content: { x1: number; y1: number; x2: number; y2: number } | null;
    ticks: string[];
  };
  const png = options.screenshot
    ? await page.screenshot({ path: options.screenshot, fullPage: true })
    : undefined;
  await context.close();

  const content = raw.content ?? { x1: 0, y1: 0, x2: 0, y2: 0 };
  const texts = raw.texts.slice().sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
  const overlaps = overlapsOf(texts);
  const minFont = texts.reduce<TextRect | null>((worst, item) => (!worst || item.fontPx < worst.fontPx ? item : worst), null);
  // 画布 = 出图时用的布局盒（模板算的那个高度），不是 scrollHeight：
  // 内容溢出布局盒时 PNG 会把它裁掉，那时 `fill.height` > 1 才是要报的事实。
  const canvasHeight = options.canvasHeight ?? raw.height;
  return {
    width: raw.width,
    height: canvasHeight,
    scrollHeight: raw.height,
    texts,
    content,
    fill: {
      width: (content.x2 - content.x1) / Math.max(1, raw.width),
      height: (content.y2 - content.y1) / Math.max(1, canvasHeight),
    },
    margins: {
      top: content.y1,
      left: content.x1,
      right: raw.width - content.x2,
      bottom: canvasHeight - content.y2,
    },
    minFontPx: minFont?.fontPx ?? 0,
    minFontText: minFont,
    overlaps,
    ganttTicks: raw.ticks,
    edgeLabels: texts.filter((item) => item.role.startsWith('edgeLabel:')),
    png,
  };
}

/** 容差：0.5px 以内的相接不算重叠（行高取整 + 亚像素抗锯齿的常规误差）。 */
export const OVERLAP_TOLERANCE_PX = 0.5;

/** 所有相交的文本对（面积降序）；`depth` = 相交宽/高里较小的那一维。 */
export function overlapsOf(texts: TextRect[]): Overlap[] {
  const out: Overlap[] = [];
  for (let i = 0; i < texts.length; i += 1) {
    for (let j = i + 1; j < texts.length; j += 1) {
      const a = texts[i];
      const b = texts[j];
      const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
      const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
      if (w <= OVERLAP_TOLERANCE_PX || h <= OVERLAP_TOLERANCE_PX) continue;
      out.push({ a, b, area: w * h, depth: Math.min(w, h) });
    }
  }
  return out.sort((x, y) => y.area - x.area);
}

let shared: Promise<Browser> | null = null;

/**
 * 共享一个 Chromium 实例（一个 vitest 文件里多张图不必反复启停）。
 *
 * 找不到浏览器就抛一条**能照着做**的错：`pnpm exec playwright install chromium`。
 */
export function sharedBrowser(): Promise<Browser> {
  if (!shared) {
    shared = chromium.launch().catch((error: unknown) => {
      shared = null;
      const hint = 'pnpm exec playwright install chromium';
      throw new Error(
        `离屏 Chromium 起不来，图表几何测试无法度量（${String((error as Error)?.message ?? error).split('\n')[0]}）。安装浏览器：${hint}`,
      );
    });
  }
  return shared;
}

export async function closeBrowser(): Promise<void> {
  if (!shared) return;
  const browser = await shared.catch(() => null);
  shared = null;
  await browser?.close();
}

/** 一份量化结果给报告/断言用的一行文字。 */
export function summaryOf(name: string, m: Measurement, printScale = 1): string {
  const minPt = m.minFontPx * 0.75 * printScale;
  const worst = m.overlaps[0];
  const worstText = worst ? ` ${worst.depth.toFixed(1)}px「${worst.a.text}」×「${worst.b.text}」` : '';
  return `${name}: 最小字 ${m.minFontPx}px=${minPt.toFixed(2)}pt · 重叠 ${m.overlaps.length} 对(${worstText}) · 内容占比 ${(m.fill.width * 100).toFixed(1)}%×${(m.fill.height * 100).toFixed(1)}% · 连线标签 ${m.edgeLabels.length} · 画布 ${m.width}×${m.height}`;
}
