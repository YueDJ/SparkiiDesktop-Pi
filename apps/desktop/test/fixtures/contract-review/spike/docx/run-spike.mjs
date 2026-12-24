// T2 docx spike probe (W0). Run from repo root:
//   node apps/desktop/test/fixtures/contract-review/spike/docx/run-spike.mjs
// Writes t2-results.json next to this script and prints it to stdout.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, '../../../../../../..');
const connReq = createRequire(rootDir + '/packages/connectors/package.json');
const appReq = createRequire(rootDir + '/apps/desktop/package.json');
const esbuild = appReq('esbuild');
const mammoth = connReq('mammoth');
const { JSDOM } = appReq('jsdom');
async function bundleTs(entry) {
  const out = join(tmpdir(), 'sparkii-t2-' + entry.replace(/[\\/]/g, '_') + '.cjs');
  await esbuild.build({ entryPoints: [rootDir + '/' + entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'silent' });
  return out;
}
const mdBundle = await bundleTs('packages/connectors/src/document/native-markdown.ts');
const hmBundle = await bundleTs('packages/connectors/src/document/html-markdown.ts');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const mod = await import(pathToFileURL(mdBundle).href);
const { docxToMarkdown } = mod.default ?? mod;
const hm = await import(pathToFileURL(hmBundle).href);
const { htmlToMarkdown } = hm.default ?? hm;
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { pretendToBeVisual: true });
const { window } = dom;
for (const k of ['window','document','Node','HTMLElement','Element','Text','DOMParser','HTMLDivElement','getComputedStyle','CustomEvent','Event','Blob','FileReader','MutationObserver','Range','Comment','DocumentFragment']) {
  if (window[k] !== undefined) { try { globalThis[k] = window[k]; } catch { try { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); } catch { /* ignore */ } } }
}
if (!globalThis.URL || !globalThis.URL.createObjectURL) globalThis.URL.createObjectURL = () => 'blob:fake';
const dp = await import(pathToFileURL(rootDir + '/apps/desktop/node_modules/docx-preview/dist/docx-preview.mjs').href);
const dir = here;
const files = ['01-table-merged.docx','02-header-footer-footnote.docx','03-tracked-changes-comments.docx','04-plain-paragraphs.docx'];
const textQuotes = {
  '01-table-merged.docx': [
    { id: 'q1', quote: '交货日期为 2027 年 5 月 20 日，验收日期为 2027 年 5 月 10 日。' },
    { id: 'q2', quote: '服务器主机' },
  ],
  '02-header-footer-footnote.docx': [
    { id: 'q1', quote: '本合同项下的技术资料包括设计图纸、接口文档及测试报告。' },
    { id: 'q2', quote: '乙方应于 2027 年 5 月 20 日前完成交付。' },
  ],
  '03-tracked-changes-comments.docx': [
    { id: 'q1', quote: '第三条 付款：乙方应在验收后 30 日 内开具发票。' },
    { id: 'q2', quote: '验收标准以甲方书面确认为准。' },
  ],
  '04-plain-paragraphs.docx': [
    { id: 'q1', quote: '付款节点为预付款 30%、验收款 60%、质保金 10%。' },
    { id: 'q2', quote: '双方因本合同发生争议，应提交乙方所在地有管辖权的人民法院解决。' },
  ],
};
function unzipEntry(buf, wantedName) {
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break;
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    if (name === wantedName) {
      if (method === 0) return compressed;
      if (method === 8) return inflateRawSync(compressed);
      throw new Error('zip method ' + method);
    }
    off = dataStart + compSize;
  }
  return null;
}
const decodeXml = (s) => s.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'");
function cellXmlInfo(tcXml) {
  const gridSpan = Number((/<w:gridSpan[^>]*w:val="(\d+)"/.exec(tcXml) || [])[1] || 1);
  const vMergeTag = /<w:vMerge[^>]*\/>/.exec(tcXml)?.[0] || '';
  const vMergeRestart = /w:val="restart"/.test(vMergeTag);
  const vMergeContinue = !!vMergeTag && !vMergeRestart;
  const text = [...tcXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map(m=>decodeXml(m[1])).join('');
  return { gridSpan, vMergeRestart, vMergeContinue, text };
}
function parseDocxTable(buf) {
  const xml = unzipEntry(buf, 'word/document.xml').toString('utf8');
  const tbl = /<w:tbl>[\s\S]*?<\/w:tbl>/.exec(xml)?.[0] || '';
  if (!tbl) return null;
  const gridCols = (tbl.match(/<w:gridCol\b/g) || []).length;
  const rowsXml = [...tbl.matchAll(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/g)].map(m=>m[0]);
  const rows = rowsXml.map(rx => [...rx.matchAll(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g)].map(m=>cellXmlInfo(m[0])));
  const matrix = [];
  const cellCountsPerRow = rows.map(r=>r.length);
  let maxCols = gridCols;
  rows.forEach((cells, r) => {
    matrix[r] = [];
    let c = 0;
    for (const cell of cells) {
      const span = Math.max(1, cell.gridSpan);
      // merged continuation cells are represented as blank in the grid (matches HTML rowspan expansion)
      const value = cell.vMergeContinue ? '' : cell.text;
      matrix[r][c] = value;
      for (let dc=1; dc<span; dc++) matrix[r][c+dc] = '';
      c += span;
      if (c > maxCols) maxCols = c;
    }
    for (let k=0; k<maxCols; k++) if (matrix[r][k] === undefined) matrix[r][k] = '';
  });
  return {
    gridCols,
    rowCount: rows.length,
    cellCountsPerRow,
    merges: {
      vMergeRestart: rows.flat().filter(c=>c.vMergeRestart).length,
      vMergeContinue: rows.flat().filter(c=>c.vMergeContinue).length,
      gridSpanGt1: rows.flat().filter(c=>c.gridSpan>1).length,
    },
    matrix,
  };
}
function parseHtmlTable(html) {
  const holder = window.document.createElement('div');
  holder.innerHTML = html;
  const table = holder.querySelector('table');
  if (!table) return null;
  const trs = [...table.querySelectorAll('tr')];
  const rows = trs.map(tr => [...tr.querySelectorAll(':scope > th, :scope > td')].map(td => ({
    colSpan: Number(td.getAttribute('colspan') || 1),
    rowSpan: Number(td.getAttribute('rowspan') || 1),
    text: td.textContent.replace(/\s+/g, ' ').trim(),
  })));
  const occupied = [];
  const matrix = rows.map(()=>[]);
  rows.forEach((cells, r) => {
    let c = 0;
    for (const cell of cells) {
      while (occupied[r]?.[c]) c++;
      for (let dr=0; dr<cell.rowSpan; dr++) for (let dc=0; dc<cell.colSpan; dc++) {
        occupied[r+dr] = occupied[r+dr] || [];
        occupied[r+dr][c+dc] = true;
        matrix[r+dr] = matrix[r+dr] || [];
        matrix[r+dr][c+dc] = dr===0 && dc===0 ? cell.text : '';
      }
      c += cell.colSpan;
    }
  });
  const cols = Math.max(...matrix.map(row => row.filter(v=>v!==undefined).length || 0));
  return {
    rowCount: rows.length,
    colCount: cols,
    cellCountsPerRow: rows.map(r=>r.length),
    rowSpans: rows.flat().filter(c=>c.rowSpan>1).map(c=>({text:c.text,rowSpan:c.rowSpan})),
    colSpans: rows.flat().filter(c=>c.colSpan>1).map(c=>({text:c.text,colSpan:c.colSpan})),
    matrix: matrix.map(row => Array.from({length: cols}, (_,i)=>row[i] ?? '')),
  };
}
function normalizeMatch(s) {
  return s.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]+/g, '');
}
function buildStructure(buf, canonical, html) {
  const hasTable = /<table[\s>]/i.test(html);
  if (hasTable) {
    // prototype: parse same HTML into blocks/tables; map offsets into canonical markdown sequentially
    const holder = window.document.createElement('div');
    holder.innerHTML = html;
    const blocks = [];
    const tables = [];
    let cursor = 0;
    let blockNo = 0;
    let tableNo = 0;
    const topNodes = [...holder.children];
    for (const node of topNodes) {
      const tag = node.tagName.toLowerCase();
      if (tag === 'table') {
        const info = parseHtmlTable(node.outerHTML);
        if (!info) continue;
        const headerText = info.matrix[0]?.[0] || '';
        const firstStart = canonical.indexOf(headerText, cursor);
        // canonical GFM table ends before next paragraph; find last cell text from last matrix row
        const lastCellText = info.matrix[info.matrix.length-1].filter(Boolean).pop() || '';
        const lastIdx = canonical.lastIndexOf(lastCellText, canonical.indexOf('\n\n', firstStart > -1 ? firstStart : cursor));
        const start = firstStart > -1 ? canonical.lastIndexOf('\n', firstStart) + 1 : cursor;
        let end = lastIdx > -1 ? lastIdx + lastCellText.length : cursor;
        // include trailing ' |' of last line
        if (end > -1) { const lineEnd = canonical.indexOf('\n', end); end = lineEnd === -1 ? canonical.length : lineEnd; }
        const blockId = `txtbl-${++tableNo}`;
        const table = {
          id: `tbl-${tableNo}`,
          blockId,
          charStart: start,
          charEnd: end,
          rows: [],
        };
        // build rows actual cells with grid expansion for rowIndex/colIndex
        const trs = [...node.querySelectorAll('tr')];
        const occupied = [];
        trs.forEach((tr, r) => {
          const row = { rowIndex: r, cells: [] };
          let c = 0;
          for (const td of [...tr.querySelectorAll(':scope > th, :scope > td')]) {
            while (occupied[r]?.[c]) c++;
            const colSpan = Number(td.getAttribute('colspan') || 1);
            const rowSpan = Number(td.getAttribute('rowspan') || 1);
            const text = td.textContent.replace(/\s+/g, ' ').trim();
            const ci = canonical.indexOf(text, cursor);
            const cs = ci > -1 ? ci : start;
            const ce = cs + text.length;
            row.cells.push({ colIndex: c, text, charStart: cs, charEnd: ce, ...(rowSpan>1?{rowSpan}:{}), ...(colSpan>1?{colSpan}:{}) });
            if (ci > -1) cursor = Math.max(cursor, ci + text.length);
            for (let dr=0; dr<rowSpan; dr++) for (let dc=0; dc<colSpan; dc++) { occupied[r+dr] = occupied[r+dr] || []; occupied[r+dr][c+dc] = true; }
            c += colSpan;
          }
          table.rows.push(row);
        });
        tables.push(table);
        blocks.push({ id: blockId, kind: 'table', paragraph: blockNo++, charStart: start, charEnd: end, text: canonical.slice(start, end), tableId: table.id, locator: { source: 'docx' } });
        cursor = Math.max(cursor, end);
        continue;
      }
      if (!['p','h1','h2','h3','h4','h5','h6','li'].includes(tag)) continue;
      const text = node.textContent.replace(/[ \t\r\n]+/g, ' ').trim();
      if (!text) continue;
      let idx = canonical.indexOf(text, cursor);
      if (idx < 0) idx = canonical.indexOf(text);
      if (idx < 0) continue;
      blocks.push({
        id: `blk-${blockNo}`,
        kind: tag.startsWith('h') ? 'heading' : (tag === 'li' ? 'listItem' : 'paragraph'),
        paragraph: blockNo++,
        charStart: idx,
        charEnd: idx + text.length,
        text,
        locator: { source: 'docx', paragraphIndex: blockNo - 1 },
      });
      cursor = idx + text.length;
    }
    return { parserVersion: 'spike-docx-struct-v1', text: canonical, blocks, tables, pages: [{ page: 1, charStart: 0, charEnd: canonical.length }] };
  }
  // no table: canonical text first, split paragraphs (spec 4.2.1 no-table strategy)
  const blocks = [];
  let cursor = 0;
  let n = 0;
  const parts = [...canonical.matchAll(/[^\n]+/g)].map(m=>m[0].trim()).filter(Boolean);
  for (const part of parts) {
    const idx = canonical.indexOf(part, cursor);
    if (idx < 0) continue;
    blocks.push({ id: `blk-${n}`, kind: 'paragraph', paragraph: n, charStart: idx, charEnd: idx + part.length, text: part, locator: { source: 'docx', paragraphIndex: n } });
    n++; cursor = idx + part.length;
  }
  return { parserVersion: 'spike-docx-struct-v1', text: canonical, blocks, tables: [], pages: [{ page: 1, charStart: 0, charEnd: canonical.length }] };
}
async function renderDom(buf, opts = {}) {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const root = window.document.createElement('div');
  window.document.body.appendChild(root);
  await dp.renderAsync(ab, root, undefined, { className:'contract-docx', inWrapper:true, ignoreWidth:true, breakPages:true, renderHeaders:true, renderFooters:true, renderFootnotes:true, renderEndnotes:true, ...opts });
  return root;
}
function candidates(root) {
  const els = [...root.querySelectorAll('article p, article li, article table tr')];
  return els.map((el, i) => ({ i, tag: el.tagName, text: el.textContent.replace(/[ \t\r\n]+/g, ' ').trim(), el }));
}
const results = [];
for (const f of files) {
  const buf = readFileSync(dir + '/' + f);
  const md = await docxToMarkdown(buf);
  const { value: html } = await mammoth.convertToHtml({ buffer: buf }, { convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: '' })) });
  const { value: raw } = await mammoth.extractRawText({ buffer: buf });
  const h2md = htmlToMarkdown(html);
  const hasTable = /<table[\s>]/i.test(html);
  const canonicalNaive = h2md;
  const canonical = md;
  const structureHtml = buildStructure(buf, canonicalNaive, html);
  const structureCanonical = buildStructure(buf, canonical, html);
  const docxTable = parseDocxTable(buf);
  const htmlTable = hasTable ? parseHtmlTable(html) : null;
  const rootDefault = await renderDom(buf);
  const rootChanges = await renderDom(buf, { renderChanges: true, renderComments: true });
  const matchReport = [];
  for (const { id, quote } of textQuotes[f]) {
    const nq = normalizeMatch(quote);
    // default DOM (current DocumentPreview options): normalize text per candidate (strip footnote sup markers optionally)
    const candsDefault = candidates(rootDefault);
    const exactDefault = candsDefault.filter(c => normalizeMatch(c.text).includes(nq));
    const exactDefaultStrict = candsDefault.filter(c => normalizeMatch(c.text) === nq);
    // with sup stripped
    const candsNoSup = candsDefault.map(c => {
      const clone = c.el.cloneNode(true);
      for (const sup of clone.querySelectorAll('sup')) sup.remove();
      return { ...c, text: clone.textContent.replace(/[ \t\r\n]+/g, ' ').trim() };
    });
    const exactNoSupIncludes = candsNoSup.filter(c => normalizeMatch(c.text).includes(nq));
    const exactNoSupStrict = candsNoSup.filter(c => normalizeMatch(c.text) === nq);
    // global DOM text
    const globalText = rootDefault.querySelector('article')?.textContent || '';
    const globalMatches = normalizeMatch(globalText).split(nq).length - 1;
    // renderChanges true: delta exclusion
    const candsChanges = candidates(rootChanges);
    const delta = candsChanges.filter(c => normalizeMatch(c.text).includes(nq));
    const candsChangesNoDel = candsChanges.map(c => {
      const clone = c.el.cloneNode(true);
      for (const del of clone.querySelectorAll('del')) del.remove();
      for (const sup of clone.querySelectorAll('sup')) sup.remove();
      return { ...c, text: clone.textContent.replace(/[ \t\r\n]+/g, ' ').trim() };
    });
    const deltaNoDel = candsChangesNoDel.filter(c => normalizeMatch(c.text).includes(nq));
    matchReport.push({
      id, quote,
      defaultDomContainsCandidates: exactDefault.length,
      defaultDomExactBlockMatches: exactDefaultStrict.length,
      defaultDomGlobalOccurrences: globalMatches,
      noSupContainsCandidates: exactNoSupIncludes.length,
      noSupExactBlockMatches: exactNoSupStrict.length,
      renderChangesDomContainsCandidates: delta.length,
      renderChangesNoDelContainsCandidates: deltaNoDel.length,
    });
  }
  results.push({
    file: f,
    bytes: buf.length,
    sha256: sha(buf),
    mammothVersion: JSON.parse(readFileSync(rootDir + '/packages/connectors/node_modules/mammoth/package.json','utf8')).version,
    docxPreviewVersion: JSON.parse(readFileSync(rootDir + '/apps/desktop/node_modules/docx-preview/package.json','utf8')).version,
    htmlHasTable: hasTable,
    docxToMarkdownEqualHtmlToMarkdown: md === h2md,
    docxToMarkdownEqualExtractRawText: md === raw,
    lengths: { docxToMarkdown: md.length, htmlToMarkdown: h2md.length, extractRawText: raw.length },
    tailSamples: { md: JSON.stringify(md.slice(-12)), h2md: JSON.stringify(h2md.slice(-12)), raw: JSON.stringify(raw.slice(-12)) },
    naiveHtmlStructureTextEqual: structureHtml.text === md,
    canonicalStrategyStructureTextEqual: structureCanonical.text === md,
    structureBlockCount: structureCanonical.blocks.length,
    table: docxTable ? { source: docxTable, html: htmlTable, rowsEqual: docxTable.rowCount === htmlTable.rowCount, colsEqual: docxTable.gridCols === htmlTable.colCount, gridEqual: JSON.stringify(docxTable.matrix) === JSON.stringify(htmlTable.matrix) } : null,
    domDefaultText: rootDefault.querySelector('article')?.textContent.replace(/\s+/g,' ').trim() || '',
    domChangesText: rootChanges.querySelector('article')?.textContent.replace(/\s+/g,' ').trim() || '',
    domHeadersFooterFootnotePresent: {
      header: /页眉/.test(rootDefault.textContent),
      footer: /页脚/.test(rootDefault.textContent),
      footnote: /脚注：/.test(rootDefault.textContent),
    },
    matches: matchReport,
  });
}
writeFileSync(join(here, 't2-results.json'), JSON.stringify(results, null, 2) + '\n');
console.log(JSON.stringify(results, null, 2));
