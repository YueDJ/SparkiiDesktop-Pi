/**
 * 本轮 P1/P2 的可量化读数（只读成品 docx + WPS PDF 页 JSON）。
 *   AUDIT_DIR=.../evidence/audit node tools/metrics.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const AUDIT = process.env.AUDIT_DIR ?? path.join(process.cwd(), 'evidence/audit');
const xmlDir = path.join(AUDIT, 'raw/docx-xml/word');
const documentXml = fs.readFileSync(path.join(xmlDir, 'document.xml'), 'utf8');
const facts = JSON.parse(fs.readFileSync(path.join(AUDIT, 'raw/docx-facts.json'), 'utf8'));
const pages = JSON.parse(fs.readFileSync(path.join(AUDIT, 'raw/pdf-pages.json'), 'utf8'));

const paragraphs = [...documentXml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)].map((m) => m[0]);
const textOf = (p) => [...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('');
const allText = paragraphs.map(textOf).join('\n');

const tocParagraphs = paragraphs.filter((p) => p.includes('w:leader="dot"'));
const tocLines = tocParagraphs.map(textOf);
const figureToc = tocLines.filter((text) => /^图\s/.test(text));
const tableToc = tocLines.filter((text) => /^表\s/.test(text));

const quoteAnchor = documentXml.indexOf('直饮水设备及安装投入');
const quoteTableStart = documentXml.lastIndexOf('<w:tbl>', quoteAnchor);
const quoteTableEnd = documentXml.indexOf('</w:tbl>', quoteTableStart);
const quoteTableXml = documentXml.slice(quoteTableStart, quoteTableEnd);
const quotePlaceholders = (quoteTableXml.match(/________/g) ?? []).length;

const firstTableMargin = /<w:tblCellMar>[\s\S]*?<\/w:tblCellMar>/.exec(documentXml)?.[0] ?? '';
const headerXml = fs.existsSync(path.join(xmlDir, 'header2.xml'))
  ? fs.readFileSync(path.join(xmlDir, 'header2.xml'), 'utf8') : '';
const singleDash = (allText.replace(/——/g, '').match(/—/g) ?? []).length;
const doubleDash = (allText.match(/——/g) ?? []).length;
const dotSpace = (allText.match(/[。！？；：][ \t\u3000]+[\u4e00-\u9fff]/g) ?? []).length;
const asciiQuotes = (allText.match(/"/g) ?? []).length;
const curlyQuotes = (allText.match(/[“”]/g) ?? []).length;

const p1 = pages.find((p) => p.page === 1);
const p2 = pages.find((p) => p.page === 2);
const p5 = pages.find((p) => p.page === 5);
const p6 = pages.find((p) => p.page === 6);
const p38 = pages.find((p) => p.page === 38);
const p39 = pages.find((p) => p.page === 39);

const out = {
  source: { docx: 'evidence/audit/source/投标文件.docx', pdf: 'evidence/audit/source/投标文件.pdf' },
  pages: pages.length,
  sections: facts.sections.map((s) => ({ pageNumType: s.pageNumType, titlePg: s.titlePg })),
  headingsByStyle: Object.fromEntries([...new Set(facts.headings.map((h) => h.style))].map((style) => [style, facts.headings.filter((h) => h.style === style).length])),
  headingSizes: facts.headingStyles.filter((s) => ['Heading1', 'Heading2', 'Heading3'].includes(s.id)).map((s) => ({ id: s.id, halfPt: s.sz, pt: s.sz / 2 })),
  emptyTableCaptions: facts.counts.emptyCaptions,
  terms: { tenderNo: (allText.match(/招标编号/g) ?? []).length, purchaseNo: (allText.match(/采购编号/g) ?? []).length },
  bodyTables: [...documentXml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)].filter((m) => !m[0].includes('此处填写')).length,
  quoteTablePlaceholders: quotePlaceholders,
  tableCellMargin: {
    top: /<w:top w:type="dxa" w:w="(\d+)"\/>/.exec(firstTableMargin)?.[1] ?? null,
    bottom: /<w:bottom w:type="dxa" w:w="(\d+)"\/>/.exec(firstTableMargin)?.[1] ?? null,
  },
  headerRule: /<w:bottom[^>]*w:sz="4"[^>]*\/>/.test(headerXml) ? '0.5pt (sz=4)' : 'missing',
  tableNoteColor: (documentXml.match(/w:color w:val="6B7280"/g) ?? []).length,
  typography: { asciiQuotes, curlyQuotes, dotSpace, singleDash, doubleDash },
  toc: { total: tocLines.length, figures: figureToc.length, tables: tableToc.length, figureHasMaterial: figureToc.some((t) => /素材|社保|营业执照|身份证/.test(t)) },
  pageNumbering: { cover: p1?.footer ?? '', toc: p2?.footer ?? '', bodyFirst: p5?.footer ?? '' },
  coverNumberLine: p1?.lines?.find((l) => l.text.includes('编号'))?.text ?? '',
  fill: { low55: pages.filter((p) => p.fillRatioV < 55).map((p) => p.page), min: Math.min(...pages.map((p) => p.fillRatioV)), singleFigurePages: pages.filter((p) => p.images.length === 1 && p.lineCount <= 2).map((p) => p.page) },
  beforeAfter: {
    table1_1: p6?.lines?.find((l) => l.text.startsWith('表1-1'))?.text ?? null,
    table9_1_wordsIntact: ['履约保证金', '设备产权与移交', '保密与信息安全', '税费与发票', '节点与比例结算'].map((w) => ({ word: w, intact: [p38, p39].some((p) => p?.lines?.some((l) => l.text.includes(w))) })),
  },
};
const dest = path.join(AUDIT, 'raw/metrics-p1p2.json');
fs.writeFileSync(dest, `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out, null, 2));
