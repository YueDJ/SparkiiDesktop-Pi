/**
 * 只读审计用的 docx 结构度量器：段落/标题/表格/题注/分节/页眉页脚。
 * 数据源 = 导出成品 source/投标文件.docx（unzip 后的 word/*.xml）。
 */
import fs from 'node:fs';
import path from 'node:path';

const AUDIT = process.env.AUDIT_DIR ?? 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/bid-visual-audit/docs/superpowers/reports/2026-12-14-bid-visual-audit';
const XML_DIR = `${AUDIT}/raw/docx-xml`;
const read = (f) => fs.readFileSync(path.join(XML_DIR, f), 'utf8');

const documentXml = read('word/document.xml');
const stylesXml = read('word/styles.xml');

const attr = (tag, name) => {
  const m = new RegExp(`${name}="([^"]*)"`).exec(tag ?? '');
  return m ? m[1] : null;
};
const tagOf = (xml, name) => {
  const m = new RegExp(`<${name}\\b[^>]*\\/?>`).exec(xml);
  return m ? m[0] : null;
};

// ── 分节 ───────────────────────────────────────────────────────────────────
const sections = [...documentXml.matchAll(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g)].map((m) => {
  const x = m[0];
  const pgSz = tagOf(x, 'w:pgSz');
  const pgMar = tagOf(x, 'w:pgMar');
  const grid = tagOf(x, 'w:docGrid');
  const pageNum = tagOf(x, 'w:pgNumType');
  const headers = [...x.matchAll(/<w:headerReference\b[^>]*>/g)].map((h) => attr(h[0], 'w:type') + ':' + attr(h[0], 'r:id'));
  const footers = [...x.matchAll(/<w:footerReference\b[^>]*>/g)].map((h) => attr(h[0], 'w:type') + ':' + attr(h[0], 'r:id'));
  const widths = pgSz ? Number(attr(pgSz, 'w:w')) : null;
  const l = pgMar ? Number(attr(pgMar, 'w:left')) : null;
  const r = pgMar ? Number(attr(pgMar, 'w:right')) : null;
  const gut = pgMar ? Number(attr(pgMar, 'w:gutter')) : 0;
  return {
    pgSz: pgSz && { w: widths, h: Number(attr(pgSz, 'w:h')), orient: attr(pgSz, 'w:orient') },
    pgMar: pgMar && {
      top: Number(attr(pgMar, 'w:top')), bottom: Number(attr(pgMar, 'w:bottom')),
      left: l, right: r, header: Number(attr(pgMar, 'w:header')), footer: Number(attr(pgMar, 'w:footer')),
      gutter: gut,
    },
    bodyWidthTwip: widths && l !== null ? widths - l - r - (gut ?? 0) : null,
    docGrid: grid && { type: attr(grid, 'w:type'), linePitch: Number(attr(grid, 'w:linePitch')), charSpace: attr(grid, 'w:charSpace') },
    pageNumType: pageNum && { start: attr(pageNum, 'w:start'), fmt: attr(pageNum, 'w:fmt') },
    headers, footers,
    titlePg: /<w:titlePg\b/.test(x),
  };
});

// ── 顶层块（段落 / 表格）─────────────────────────────────────────────────────
const blocks = [];
{
  let i = 0;
  while (i < documentXml.length) {
    const pIdx = documentXml.indexOf('<w:p ', i);
    const pIdx2 = documentXml.indexOf('<w:p>', i);
    const tIdx = documentXml.indexOf('<w:tbl>', i);
    const cands = [pIdx, pIdx2, tIdx].filter((v) => v >= 0);
    if (!cands.length) break;
    const start = Math.min(...cands);
    if (start === tIdx) {
      const end = documentXml.indexOf('</w:tbl>', start);
      blocks.push({ kind: 'table', xml: documentXml.slice(start, end + 8) });
      i = end + 8;
    } else {
      const end = documentXml.indexOf('</w:p>', start);
      blocks.push({ kind: 'p', xml: documentXml.slice(start, end + 6) });
      i = end + 6;
    }
  }
}

const paraInfo = (xml) => {
  const pPr = (/<w:pPr>[\s\S]*?<\/w:pPr>/.exec(xml) ?? [''])[0];
  const spacing = tagOf(pPr, 'w:spacing');
  const ind = tagOf(pPr, 'w:ind');
  const jc = tagOf(pPr, 'w:jc');
  const style = tagOf(pPr, 'w:pStyle');
  const runs = [...xml.matchAll(/<w:r>[\s\S]*?<\/w:r>/g)].map((m) => {
    const r = m[0];
    const rPr = (/<w:rPr>[\s\S]*?<\/w:rPr>/.exec(r) ?? [''])[0];
    const fonts = tagOf(rPr, 'w:rFonts');
    const sz = tagOf(rPr, 'w:sz');
    return {
      text: [...r.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((t) => t[1]).join(''),
      eastAsia: fonts ? attr(fonts, 'w:eastAsia') : null,
      ascii: fonts ? attr(fonts, 'w:ascii') : null,
      sz: sz ? Number(attr(sz, 'w:val')) : null,
      bold: /<w:b\/>|<w:b w:val="(?:1|true)"\/>/.test(rPr),
      color: attr(tagOf(rPr, 'w:color') ?? '', 'w:val'),
    };
  });
  return {
    style: style ? attr(style, 'w:val') : null,
    text: runs.map((r) => r.text).join(''),
    runs,
    jc: jc ? attr(jc, 'w:val') : null,
    keepNext: /<w:keepNext\b/.test(pPr),
    pageBreakBefore: /<w:pageBreakBefore\b/.test(pPr),
    widowControl: tagOf(pPr, 'w:widowControl') ? attr(tagOf(pPr, 'w:widowControl'), 'w:val') : null,
    spacing: spacing && {
      before: attr(spacing, 'w:before'), after: attr(spacing, 'w:after'),
      line: attr(spacing, 'w:line'), rule: attr(spacing, 'w:lineRule'),
    },
    ind: ind && {
      firstLine: attr(ind, 'w:firstLine'), firstLineChars: attr(ind, 'w:firstLineChars'),
      left: attr(ind, 'w:left'), leftChars: attr(ind, 'w:leftChars'),
    },
    textRunSizes: [...new Set(runs.map((r) => r.sz))],
    textRunFonts: [...new Set(runs.map((r) => r.eastAsia))],
  };
};

const HEADING_STYLE = /^(Heading\d|heading\d|标题\d?|标题)$/;
const paragraphs = blocks.filter((b) => b.kind === 'p').map((b) => paraInfo(b.xml));
const headings = paragraphs
  .map((p, idx) => ({ ...p, blockIndex: idx }))
  .filter((p) => p.style && /^(Heading|heading)/.test(p.style));

// ── 表格 ───────────────────────────────────────────────────────────────────
const tableInfo = (xml) => {
  const tblPr = (/<w:tblPr>[\s\S]*?<\/w:tblPr>/.exec(xml) ?? [''])[0];
  const tblW = tagOf(tblPr, 'w:tblW');
  const borders = tagOf(tblPr, 'w:tblBorders');
  const borderOf = (name) => {
    if (!borders) return null;
    const t = tagOf(borders, `w:${name}`);
    return t && { val: attr(t, 'w:val'), sz: Number(attr(t, 'w:sz')), color: attr(t, 'w:color') };
  };
  const rows = [...xml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)].map((m) => {
    const r = m[0];
    const trPr = (/<w:trPr>[\s\S]*?<\/w:trPr>/.exec(r) ?? [''])[0];
    const cells = [...r.matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((c) => {
      const cx = c[0];
      const tcPr = (/<w:tcPr>[\s\S]*?<\/w:tcPr>/.exec(cx) ?? [''])[0];
      const shade = tagOf(tcPr, 'w:shd');
      const paras = [...cx.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)].map((pm) => paraInfo(pm[0]));
      return {
        shading: shade ? attr(shade, 'w:fill') : null,
        span: Number(attr(tagOf(tcPr, 'w:gridSpan') ?? '', 'w:val') ?? 1),
        paras,
        text: paras.map((p) => p.text).join('\n'),
      };
    });
    return {
      cantSplit: /<w:cantSplit\b/.test(trPr),
      header: /<w:tblHeader\b/.test(trPr),
      height: attr(tagOf(trPr, 'w:trHeight') ?? '', 'w:val'),
      cells,
    };
  });
  return {
    tblW: tblW && { type: attr(tblW, 'w:type'), w: Number(attr(tblW, 'w:w')) },
    layout: attr(tagOf(tblPr, 'w:tblLayout') ?? '', 'w:type'),
    borders: { top: borderOf('top'), left: borderOf('left'), bottom: borderOf('bottom'), right: borderOf('right'), insideH: borderOf('insideH'), insideV: borderOf('insideV') },
    rows: rows.length,
    headerRow: rows[0] ? { header: rows[0].header, shading: rows[0].cells.map((c) => c.shading), texts: rows[0].cells.map((c) => c.text.slice(0, 20)) } : null,
    cantSplitAll: rows.every((r) => r.cantSplit),
    headerRepeat: rows[0]?.header ?? false,
    rowHeights: rows.map((r) => r.height),
    firstRowAligns: rows.slice(1, 4).map((r) => r.cells.map((c) => c.paras.map((p) => p.jc))),
    cellFontSizes: [...new Set(rows.flatMap((r) => r.cells.flatMap((c) => c.paras.flatMap((p) => p.textRunSizes))))],
    cellLineSpacing: [...new Set(rows.flatMap((r) => r.cells.flatMap((c) => c.paras.map((p) => p.spacing?.line ?? 'inherit'))))],
    captionTexts: rows[0]?.cells.map((c) => c.text).join(' | '),
  };
};
const tables = blocks.filter((b) => b.kind === 'table').map((b) => tableInfo(b.xml));

// ── 题注 / pending / 空题 ─────────────────────────────────────────────────────
const CAPTION = /^\s*(图|表)\s?\d+-\d+/;
const captions = paragraphs.filter((p) => CAPTION.test(p.text)).map((p) => ({
  text: p.text,
  size: p.textRunSizes[0],
  jc: p.jc,
  empty: !CAPTION.exec(p.text)[0] || p.text.replace(CAPTION, '').trim() === '',
  style: p.style,
}));
const emptyCaptions = captions.filter((c) => c.empty);
const pendingLeaks = paragraphs.filter((p) => /pending:/.test(p.text)).map((p) => p.text.slice(0, 60));

// ── 正文段落体检 ──────────────────────────────────────────────────────────────
const bodyParagraphs = paragraphs.filter((p) =>
  !p.style && p.text.trim() && !CAPTION.test(p.text) && p.textRunSizes.length > 0);
const violation = (p) => {
  const v = [];
  const szs = p.textRunSizes.filter((s) => s !== null);
  const fonts = p.textRunFonts.filter(Boolean);
  if (szs.some((s) => s !== 24)) v.push(`sz≠24(${szs.join('/')})`);
  if (fonts.some((f) => f !== '宋体')) v.push(`字体≠宋体(${fonts.join('/')})`);
  if (p.spacing?.line !== '360') v.push(`行距≠360(${p.spacing?.line ?? 'none'})`);
  const flc = p.ind?.firstLineChars;
  if (flc !== '200') v.push(`首行缩进字符≠200(${flc ?? 'none'})`);
  if (p.jc !== 'both') v.push(`对齐≠both(${p.jc ?? 'none'})`);
  return v;
};
const bodyStats = bodyParagraphs.map((p) => ({ text: p.text.slice(0, 40), violation: violation(p), spacing: p.spacing, ind: p.ind }));
const violating = bodyStats.filter((b) => b.violation.length);

// ── 页眉页脚 ────────────────────────────────────────────────────────────────
const headerFile = (f) => {
  const x = read(f);
  const paras = [...x.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)].map((m) => paraInfo(m[0]));
  const pBdr = tagOf(x, 'w:pBdr');
  const bottom = pBdr ? tagOf(pBdr, 'w:bottom') : null;
  return {
    texts: paras.map((p) => p.text),
    sizes: paras.flatMap((p) => p.textRunSizes),
    hasField: /<w:fldChar|<w:instrText/.test(x),
    instr: [...x.matchAll(/<w:instrText[^>]*>([\s\S]*?)<\/w:instrText>/g)].map((m) => m[1].trim()),
    border: bottom && { sz: attr(bottom, 'w:sz'), color: attr(bottom, 'w:color'), val: attr(bottom, 'w:val') },
    align: paras.map((p) => p.jc),
  };
};
const headersFooters = {
  header1: headerFile('word/header1.xml'),
  header2: headerFile('word/header2.xml'),
  footer1: headerFile('word/footer1.xml'),
  footer2: headerFile('word/footer2.xml'),
};

// ── styles 默认 ─────────────────────────────────────────────────────────────
const docDefaults = (/<w:docDefaults>[\s\S]*?<\/w:docDefaults>/.exec(stylesXml) ?? [''])[0];
const normalStyle = (/<w:style [^>]*w:styleId="Normal"[\s\S]*?<\/w:style>/.exec(stylesXml) ?? [''])[0];
const headingStyles = [...stylesXml.matchAll(/<w:style [^>]*w:styleId="(Heading\d)"[\s\S]*?<\/w:style>/g)].map((m) => {
  const x = m[0];
  const rPr = (/<w:rPr>[\s\S]*?<\/w:rPr>/.exec(x) ?? [''])[0];
  const pPr = (/<w:pPr>[\s\S]*?<\/w:pPr>/.exec(x) ?? [''])[0];
  const sz = tagOf(rPr, 'w:sz');
  const fonts = tagOf(rPr, 'w:rFonts');
  const spacing = tagOf(pPr, 'w:spacing');
  return {
    id: m[1],
    sz: sz ? Number(attr(sz, 'w:val')) : null,
    eastAsia: fonts ? attr(fonts, 'w:eastAsia') : null,
    bold: /<w:b\/>/.test(rPr),
    keepNext: /<w:keepNext\b/.test(pPr),
    spacing: spacing && { before: attr(spacing, 'w:before'), after: attr(spacing, 'w:after'), line: attr(spacing, 'w:line') },
  };
});

const out = {
  sections,
  docDefaults: { rFonts: tagOf(docDefaults, 'w:rFonts'), sz: tagOf(docDefaults, 'w:sz'), spacing: tagOf(docDefaults, 'w:spacing') },
  normalStyle: { spacing: tagOf(normalStyle, 'w:spacing'), ind: tagOf(normalStyle, 'w:ind'), rPr: tagOf(normalStyle, 'w:rPr') },
  headingStyles,
  counts: {
    blocks: blocks.length,
    paragraphs: paragraphs.length,
    tables: tables.length,
    bodyParagraphs: bodyParagraphs.length,
    violatingBodyParagraphs: violating.length,
    headings: headings.length,
    captions: captions.length,
    emptyCaptions: emptyCaptions.length,
  },
  headings: headings.map((h) => ({
    style: h.style, text: h.text.slice(0, 40), textRunSizes: h.textRunSizes, fonts: h.textRunFonts,
    keepNext: h.keepNext, pageBreakBefore: h.pageBreakBefore, widowControl: h.widowControl,
    spacing: h.spacing, jc: h.jc,
  })),
  bodyViolations: violating.slice(0, 40),
  captions,
  emptyCaptions,
  pendingLeaks,
  headersFooters,
  tables,
};
const dest = `${AUDIT}/raw/docx-facts.json`;
fs.writeFileSync(dest, JSON.stringify(out, null, 1));
console.log('sections', sections.length, 'bodyWidth', sections.map((s) => s.bodyWidthTwip));
console.log('counts', JSON.stringify(out.counts));
console.log('headings styles', JSON.stringify(headingStyles));
console.log('heading samples', JSON.stringify(out.headings.slice(0, 6), null, 1));
console.log('body violations (first 6)', JSON.stringify(violating.slice(0, 6), null, 1));
console.log('pending leaks', pendingLeaks.length, pendingLeaks.slice(0, 8));
console.log('empty captions', emptyCaptions.length, emptyCaptions.slice(0, 5).map((c) => c.text));
