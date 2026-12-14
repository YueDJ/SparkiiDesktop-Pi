/**
 * PDF 度量器（**只读**）：逐页量「版心占用 / 字号 / 图 / 表线 / 页眉页脚」。
 * 数据源 = WPS 由导出 docx 转出的 PDF，坐标单位 pt，原点左下。
 *
 * 从审计报告 `2026-12-14-bid-visual-audit/tools/pdf-analyze.mjs` 复制并参数化
 * （审计工具只读；这里改的只是输入/输出路径与命令行参数）：
 *   node scripts/bid-p0/pdf-facts.mjs <pdf> <out.json>
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

const pdfPath = process.argv[2];
if (!pdfPath) throw new Error('usage: node pdf-facts.mjs <pdf> <out.json>');
const outPath = process.argv[3] ?? pdfPath.replace(/\.pdf$/i, '.pages.json');

// 版心（twip → pt）：左 1797、右 1440、上 1440、下 1440，A4 11906×16838
const TWIP_PT = 1 / 20;
const MARGINS = { left: 1797 * TWIP_PT, right: 1440 * TWIP_PT, top: 1440 * TWIP_PT, bottom: 1440 * TWIP_PT };

const data = new Uint8Array(fs.readFileSync(pdfPath));
const doc = await pdfjs.getDocument({ data, useSystemFonts: false }).promise;

const OPS = pdfjs.OPS;
const out = [];
for (let pno = 1; pno <= doc.numPages; pno += 1) {
  const page = await doc.getPage(pno);
  const vp = page.getViewport({ scale: 1 });
  const W = vp.width;
  const H = vp.height;
  const tc = await page.getTextContent();
  const items = [];
  for (const it of tc.items) {
    if (typeof it.str !== 'string' || !it.str.trim()) continue;
    const [a, b, c, d, e, f] = it.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b) || it.height || 0;
    const w = it.width ?? 0;
    items.push({
      text: it.str,
      x: e,
      y: f,
      w,
      h: size,
      size: Number(size.toFixed(2)),
      font: it.fontName,
      dir: it.dir,
    });
  }
  // 图形（表线 / 底纹 / 边框）与图像
  const opList = await page.getOperatorList();
  const paths = [];
  const images = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const mul = (m1, m2) => [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
  for (let i = 0; i < opList.fnArray.length; i += 1) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];
    if (fn === OPS.save) stack.push([...ctm]);
    else if (fn === OPS.restore) ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.constructPath) {
      const coords = args[1] ?? args[0]?.[1] ?? [];
      const pts = [];
      for (let k = 0; k + 1 < coords.length; k += 2) {
        const x = coords[k];
        const y = coords[k + 1];
        pts.push([
          ctm[0] * x + ctm[2] * y + ctm[4],
          ctm[1] * x + ctm[3] * y + ctm[5],
        ]);
      }
      if (pts.length) {
        paths.push({
          x0: Math.min(...pts.map((p) => p[0])),
          y0: Math.min(...pts.map((p) => p[1])),
          x1: Math.max(...pts.map((p) => p[0])),
          y1: Math.max(...pts.map((p) => p[1])),
        });
      }
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintImageMaskXObject || fn === OPS.paintInlineImageXObject) {
      const e = ctm[4];
      const f = ctm[5];
      const x1 = ctm[0] + ctm[2] + ctm[4];
      const y1 = ctm[1] + ctm[3] + ctm[5];
      images.push({
        x0: Math.min(e, x1), y0: Math.min(f, y1), x1: Math.max(e, x1), y1: Math.max(f, y1),
        wPt: Math.abs(x1 - e), hPt: Math.abs(y1 - f),
      });
    }
  }
  const body = {
    x0: MARGINS.left, x1: W - MARGINS.right, y0: MARGINS.bottom, y1: H - MARGINS.top,
  };
  const inBody = (it) => it.x >= body.x0 - 6 && it.x <= body.x1 + 6 && it.y >= body.y0 - 2 && it.y <= body.y1 + 2;
  const bodyItems = items.filter(inBody);
  const headerItems = items.filter((it) => it.y > H - MARGINS.top);
  const footerItems = items.filter((it) => it.y < MARGINS.bottom);
  const contentBox = (() => {
    const boxes = [...bodyItems.map((it) => ({ x0: it.x, y0: it.y - it.h * 0.25, x1: it.x + it.w, y1: it.y + it.h * 0.9 })),
      ...images, ...paths.filter((p) => p.y0 > body.y0 - 2 && p.y1 < body.y1 + 2)];
    if (!boxes.length) return null;
    return {
      x0: Math.min(...boxes.map((b) => b.x0)), y0: Math.min(...boxes.map((b) => b.y0)),
      x1: Math.max(...boxes.map((b) => b.x1)), y1: Math.max(...boxes.map((b) => b.y1)),
    };
  })();
  // 行聚类（按基线 y）
  const lines = [];
  for (const it of [...bodyItems].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const line = lines.find((l) => Math.abs(l.y - it.y) < Math.max(3, it.size * 0.35));
    if (line) {
      line.items.push(it);
      line.x1 = Math.max(line.x1, it.x + it.w);
      line.x0 = Math.min(line.x0, it.x);
    } else {
      lines.push({ y: it.y, x0: it.x, x1: it.x + it.w, items: [it] });
    }
  }
  lines.sort((a, b) => b.y - a.y);
  for (const l of lines) l.text = l.items.sort((a, b) => a.x - b.x).map((i) => i.text).join('').replace(/\s+/g, ' ').trim();
  const minSize = bodyItems.length ? Math.min(...bodyItems.map((i) => i.size)) : null;
  const minItems = bodyItems.filter((i) => i.size === minSize).slice(0, 4).map((i) => i.text.slice(0, 24));
  const maxSize = bodyItems.length ? Math.max(...bodyItems.map((i) => i.size)) : null;
  const bodyH = body.y1 - body.y0;
  const bodyW = body.x1 - body.x0;
  out.push({
    page: pno,
    pageSize: [Number(W.toFixed(1)), Number(H.toFixed(1))],
    body: { x0: +body.x0.toFixed(1), x1: +body.x1.toFixed(1), y0: +body.y0.toFixed(1), y1: +body.y1.toFixed(1) },
    contentBox: contentBox && Object.fromEntries(Object.entries(contentBox).map(([k, v]) => [k, +v.toFixed(1)])),
    fillRatioV: contentBox ? +(((contentBox.y1 - contentBox.y0) / bodyH) * 100).toFixed(1) : 0,
    fillRatioW: contentBox ? +(((contentBox.x1 - contentBox.x0) / bodyW) * 100).toFixed(1) : 0,
    bottomGapPt: contentBox ? +(contentBox.y0 - body.y0).toFixed(1) : null,
    topGapPt: contentBox ? +(body.y1 - contentBox.y1).toFixed(1) : null,
    lines: lines.map((l) => ({
      y: +l.y.toFixed(1), x0: +l.x0.toFixed(1), x1: +l.x1.toFixed(1),
      size: +Math.max(...l.items.map((i) => i.size)).toFixed(1),
      text: l.text.slice(0, 90),
    })),
    lineCount: lines.length,
    minSize, maxSize, minItems,
    images: images.map((im) => ({
      x0: +im.x0.toFixed(1), y0: +im.y0.toFixed(1), x1: +im.x1.toFixed(1), y1: +im.y1.toFixed(1),
      wCm: +((im.wPt / 72) * 2.54).toFixed(2), hCm: +((im.hPt / 72) * 2.54).toFixed(2),
    })),
    pathCount: paths.length,
    header: headerItems.map((i) => i.text).join('').trim(),
    footer: footerItems.map((i) => i.text).join('').trim(),
    headerSize: headerItems.length ? Math.max(...headerItems.map((i) => i.size)) : null,
    footerSize: footerItems.length ? Math.max(...footerItems.map((i) => i.size)) : null,
  });
}
const dest = outPath;
fs.writeFileSync(dest, JSON.stringify(out, null, 1));
console.log('pages', out.length, '→', dest);
for (const p of out) {
  console.log(`p${String(p.page).padStart(2, '0')} fillV=${p.fillRatioV}% lines=${p.lineCount} min=${p.minSize} max=${p.maxSize} imgs=${p.images.length} bottomGap=${p.bottomGapPt} hdr=${p.header ? 'y' : 'n'} ftr=${p.footer}`);
}
