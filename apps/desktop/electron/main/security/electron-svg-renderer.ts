/**
 * Electron-backed offscreen HTML → PNG renderer (P7 and the HTML/ECharts
 * figures behind it). Kept in its own module so the render service stays
 * testable with an injected fake renderer.
 *
 * Shape of the fix (all three items were measured on this machine, see the
 * hand-off report):
 *
 *  1. The window *is* the target pixel box: it opens at `width * scale` ×
 *     `height * scale` device px and the page is magnified with CSS `zoom`, so
 *     the document keeps its 96dpi layout while Chromium rasterises it at the
 *     target resolution.
 *     - Not `webContents.setZoomFactor()`: it is a no-op on `offscreen: true`
 *       windows here, and `capturePage({width, height})` is clamped to the
 *       window's DIP box, so the old "2x" produced byte-identical 1x PNGs
 *       (same md5 at scale 1 / 2 / 2.861).
 *     - Not `transform: scale()`: it upscales the 1x raster and degrades
 *       antialiasing (1098 vs 6000+ distinct colours; Chinese labels go fuzzy).
 *  2. One resident window per process. A *second* offscreen window created
 *     after the first is destroyed fails every navigation here (ERR_FAILED),
 *     so the window is reused; it is rebuilt from scratch when it is destroyed
 *     or its renderer crashes, and a navigation that fails is retried once
 *     against a fresh window before the error is reported. Requests are
 *     serialised: two figures never share the window at the same time.
 *  3. Readiness is probed, not slept on: `document.fonts.ready` + two
 *     `requestAnimationFrame`s + polling until `document.scrollingElement`
 *     scroll width/height stop moving, with a total timeout so a stuck page
 *     can never hang an export.
 *
 * Figures taller than the window (a Windows offscreen window tops out around
 * the 1032px work area) are captured as scroll tiles and stitched on a
 * `<canvas>` inside the same window; the result is checked to be exactly the
 * requested pixel size, because a 1px error makes Word stretch the figure.
 */
import { BrowserWindow } from 'electron';
import { shellDocument, type OffscreenRenderer } from './render-diagram-service.js';
import { planTiles, tilePlacement } from './render-tiles.js';

/** Total budget for one page to reach a stable layout. */
const READY_TIMEOUT_MS = 15_000;
/** Poll interval of the readiness probe. */
const READY_POLL_MS = 50;
/** Consecutive identical scroll-size measurements before layout counts as final. */
const STABLE_HITS = 2;
/** A single probe may hang (rAF throttling); never wait on it forever. */
const PROBE_TIMEOUT_MS = 3_000;
/** Tallest window that still reports a usable offscreen content size here. */
const MAX_WINDOW_HEIGHT = 1_200;
/** Smallest window worth opening: a tiny figure should not starve a later tall one. */
const MIN_WINDOW_HEIGHT = 800;
/** Sanity cap on one rendered image (PNG in memory, canvas in the page). */
const MAX_BOX_PX = 16_384;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Viewport {
  win: BrowserWindow;
  /** Actual content box in device px (the OS may clamp what we asked for). */
  width: number;
  height: number;
  /** What we asked the OS for: a reuse that asked for at least as much is fine. */
  requestedWidth: number;
  dead: boolean;
}

interface Layout {
  state: string;
  fonts: string;
  width: number;
  height: number;
}

/** Navigation failed in a way that a rebuilt window may fix. */
class NavigationError extends Error {}

let viewport: Viewport | null = null;
let queue: Promise<unknown> = Promise.resolve();
let navSeq = 0;

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, guard]).finally(() => clearTimeout(timer));
}

/** Serialise renders: one window, one figure at a time. */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function dropViewport(): void {
  const current = viewport;
  viewport = null;
  if (!current) return;
  current.dead = true;
  try {
    if (!current.win.isDestroyed()) current.win.destroy();
  } catch {
    /* already gone */
  }
}

function ensureViewport(boxWidth: number, boxHeight: number): Viewport {
  // The OS caps both axes to the work area (this machine: 1920 wide, ~1032 tall
  // of usable offscreen height), so a target wider or taller than the screen is
  // NOT a reason to throw — the tile path scrolls the page and stitches. Reuse
  // is keyed on what we previously *asked* for: a window that asked for 2040
  // and got clamped to 1920 can serve any target up to 2040. Rebuilding is the
  // fragile path here — after the first window is destroyed, navigations fail
  // with ERR_FAILED — so it happens only for a dead window or a wider figure.
  if (viewport && !viewport.dead && viewport.requestedWidth >= boxWidth) return viewport;
  const wantWidth = Math.max(boxWidth, viewport && !viewport.dead ? viewport.requestedWidth : 0);
  const wantHeight = Math.min(MAX_WINDOW_HEIGHT, Math.max(boxHeight, MIN_WINDOW_HEIGHT));
  dropViewport();
  const win = new BrowserWindow({
    show: false,
    width: wantWidth,
    height: wantHeight,
    webPreferences: {
      offscreen: true,
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  const [width, height] = win.getContentSize();
  const created: Viewport = { win, width, height, requestedWidth: wantWidth, dead: false };
  viewport = created;
  win.on('closed', () => {
    created.dead = true;
    if (viewport === created) viewport = null;
  });
  win.webContents.on('render-process-gone', () => {
    created.dead = true;
    if (viewport === created) viewport = null;
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {
      /* already gone */
    }
  });
  return created;
}

/** Wrap a fragment, then stamp a navigation token so a blank load is visible. */
function asDocument(html: string, token: string): string {
  const mark = `<script>window.__sparkiiRenderNav=${JSON.stringify(token)};</script>`;
  const doc = /<html[\s>]/i.test(html) ? html : shellDocument(html);
  if (/<head[^>]*>/i.test(doc)) return doc.replace(/<head[^>]*>/i, (tag) => `${tag}${mark}`);
  if (/<html[^>]*>/i.test(doc)) return doc.replace(/<html[^>]*>/i, (tag) => `${tag}${mark}`);
  return `${mark}${doc}`;
}

async function navigate(view: Viewport, html: string, token: string): Promise<void> {
  const { webContents } = view.win;
  const url = `data:text/html;charset=utf-8,${encodeURIComponent(asDocument(html, token))}`;
  try {
    await webContents.loadURL(url);
  } catch (error) {
    throw new NavigationError(`render: loadURL failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // An offscreen load can resolve while the page stays blank; the token proves
  // the document we asked for is the document that is loaded.
  const landed = await webContents
    .executeJavaScript(`window.__sparkiiRenderNav === ${JSON.stringify(token)}`)
    .catch(() => false);
  if (!landed) throw new NavigationError('render: navigation landed on a blank page');
}

/**
 * Poll until the page is loaded, its fonts are in and its scroll box has
 * stopped changing (two identical measurements in a row).
 */
async function waitForLayout(view: Viewport, token: string): Promise<void> {
  const probe = `(async () => {
    if (window.__sparkiiRenderNav !== ${JSON.stringify(token)}) return null;
    if (document.readyState !== 'complete') return { state: document.readyState, fonts: 'pending', width: 0, height: 0 };
    if (document.fonts && document.fonts.status !== 'loaded') await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
    const el = document.scrollingElement || document.documentElement;
    return {
      state: document.readyState,
      fonts: document.fonts ? document.fonts.status : 'loaded',
      width: el ? el.scrollWidth : 0,
      height: el ? el.scrollHeight : 0,
    };
  })()`;
  const started = Date.now();
  let last: Layout | null = null;
  let previousWidth = -1;
  let previousHeight = -1;
  let stable = 0;
  while (Date.now() - started < READY_TIMEOUT_MS) {
    const measured = await withTimeout(
      view.win.webContents.executeJavaScript(probe) as Promise<Layout | null>,
      PROBE_TIMEOUT_MS,
      'render: layout probe',
    ).catch(() => null);
    if (measured) {
      last = measured;
      const settled = measured.state === 'complete' && measured.fonts === 'loaded' && measured.width > 0;
      if (settled && measured.width === previousWidth && measured.height === previousHeight) {
        stable += 1;
        if (stable >= STABLE_HITS) return;
      } else {
        stable = 0;
      }
      previousWidth = measured.width;
      previousHeight = measured.height;
    }
    await sleep(READY_POLL_MS);
  }
  throw new Error(`render: page never settled within ${READY_TIMEOUT_MS}ms (last=${JSON.stringify(last)})`);
}

/** CSS `zoom` (not a transform): re-rasterises text/vectors at the new scale. */
async function applyZoom(view: Viewport, scale: number): Promise<{ width: number; height: number }> {
  const measured = (await view.win.webContents
    .executeJavaScript(`(() => {
      // Scrollbars are part of the paint: an offscreen capture of a scrollable
      // page would burn a grey scrollbar track into the bottom/right edge of the
      // figure. Keep the page scrollable (tiling needs that), hide the bars.
      const style = document.createElement('style');
      style.setAttribute('data-sparkii-render', 'no-scrollbars');
      style.textContent = '::-webkit-scrollbar{width:0;height:0;display:none}html{scrollbar-width:none}';
      (document.head || document.documentElement).appendChild(style);
      document.documentElement.style.zoom = ${JSON.stringify(scale)};
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(
        () => resolve({ width: window.innerWidth, height: window.innerHeight }))));
    })()`)
    .catch(() => null)) as { width: number; height: number } | null;
  if (!measured) throw new Error('render: could not apply CSS zoom');
  // `innerWidth/innerHeight` report the viewport in DIP (with CSS zoom in
  // effect they are NOT divided by the zoom), which is exactly the surface
  // `capturePage` can paint. `getContentSize()` reports a box a dozen px taller.
  return { width: Math.round(measured.width), height: Math.round(measured.height) };
}

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function assertSize(png: Buffer, width: number, height: number): Buffer {
  const actual = pngSize(png);
  if (actual.width !== width || actual.height !== height) {
    throw new Error(`render: captured ${actual.width}x${actual.height}px, expected exactly ${width}x${height}px`);
  }
  return png;
}

async function captureBox(view: Viewport, boxWidth: number, boxHeight: number): Promise<Buffer> {
  const image = await view.win.webContents.capturePage({ x: 0, y: 0, width: boxWidth, height: boxHeight });
  return assertSize(Buffer.from(image.toPNG()), boxWidth, boxHeight);
}

/**
 * Too big for one capture (wider and/or taller than the window): walk the page
 * in viewport-sized tiles — horizontally *and* vertically — and stitch them on
 * a canvas in the same document (detached, so it cannot reflow the figure).
 *
 * Both axes are needed: a 2040px-wide flowchart does not fit an offscreen
 * window on a 1920px screen, and refusing it would make every wide figure
 * unrenderable at print resolution.
 *
 * The scroll offset is read back and the tile is drawn where the content
 * actually landed: the last tile in an axis cannot scroll any further than
 * `contentSize - viewportSize`, so it overlaps its predecessor instead of
 * being drawn at a phantom offset (which silently duplicated/dropped rows).
 */
async function captureTiles(
  view: Viewport,
  painted: { width: number; height: number },
  boxWidth: number,
  boxHeight: number,
): Promise<Buffer> {
  const { webContents } = view.win;
  const plan = planTiles({ boxWidth, boxHeight, tileWidth: painted.width, tileHeight: painted.height });
  const tiles: Array<{ x: number; y: number; url: string }> = [];
  for (const tile of plan.tiles) {
    // With CSS zoom in effect, scroll offsets are in device px (not CSS px).
    const landed = await webContents
      .executeJavaScript(`(() => {
        window.scrollTo(${tile.scrollX}, ${tile.scrollY});
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(
          () => resolve({ x: window.scrollX, y: window.scrollY }))));
      })()`)
      .catch(() => null) as { x: number; y: number } | null;
    if (!landed) throw new Error('render: could not scroll the page for a tile capture');
    const { x, y, width, height } = tilePlacement(plan, landed);
    const image = await webContents.capturePage({ x: 0, y: 0, width, height });
    tiles.push({ x, y, url: image.toDataURL() });
  }

  const stitched = await webContents.executeJavaScript(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = ${boxWidth};
    canvas.height = ${boxHeight};
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const tile of ${JSON.stringify(tiles)}) {
      const img = new Image();
      img.src = tile.url;
      await img.decode();
      ctx.drawImage(img, tile.x, tile.y);
    }
    return canvas.toDataURL('image/png');
  })()`);
  const base64 = String(stitched ?? '').split(',')[1] ?? '';
  if (!base64) throw new Error('render: tile stitching returned no data');
  return assertSize(Buffer.from(base64, 'base64'), boxWidth, boxHeight);
}

async function renderOnce(html: string, width: number, height: number, scale: number): Promise<Buffer> {
  const boxWidth = Math.max(1, Math.round(width * scale));
  const boxHeight = Math.max(1, Math.round(height * scale));
  if (boxWidth > MAX_BOX_PX || boxHeight > MAX_BOX_PX) {
    throw new Error(`render: ${boxWidth}x${boxHeight}px exceeds the ${MAX_BOX_PX}px render cap`);
  }
  const view = ensureViewport(boxWidth, boxHeight);
  const token = `r${++navSeq}`;
  await navigate(view, html, token);
  await waitForLayout(view, token);
  const painted = await applyZoom(view, scale);
  // One capture covers the box (the common case); anything wider or taller than
  // the window is tiled and stitched, then checked for the exact pixel size.
  return boxWidth <= painted.width && boxHeight <= painted.height
    ? captureBox(view, boxWidth, boxHeight)
    : captureTiles(view, painted, boxWidth, boxHeight);
}

/** Normalise the scale argument; a missing/NaN scale means "1x". */
function normaliseScale(scale: number): number {
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

function normaliseSize(value: number): number {
  return Number.isFinite(value) && value >= 1 ? value : 1;
}

export function createElectronSvgRenderer(): OffscreenRenderer {
  return {
    renderHtml(html: string, width: number, height: number, scale: number): Promise<Buffer> {
      const document = String(html ?? '');
      if (!document.trim()) return Promise.reject(new Error('render: html required'));
      const w = normaliseSize(width);
      const h = normaliseSize(height);
      const s = normaliseScale(scale);
      return enqueue(async () => {
        let lastError: unknown = new NavigationError('render: no attempt was made');
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            return await renderOnce(document, w, h, s);
          } catch (error) {
            lastError = error;
            // Only a navigation failure is worth retrying, and only on a fresh
            // window: an offscreen window that failed to load stays broken.
            if (!(error instanceof NavigationError)) break;
            dropViewport();
            await sleep(150);
          }
        }
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
      });
    },
  };
}
