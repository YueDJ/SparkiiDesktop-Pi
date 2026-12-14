#!/usr/bin/env node
/**
 * 成品断言的**可复现脚本**（本轮 P0/P1 的完成门用同一份）：
 *
 *   node scripts/bid-p0/verify.mjs <docx> <pages.json> [--json]
 *
 * `pages.json` 由 `pdf-facts.mjs` 从同一份 docx 转出的 PDF 量出来（WPS 12 → PDF）。
 * 断言（与任务书的完成门一一对应）：
 *  1. 成品文本里裸 `pending:` = 0 处（P0-2）；
 *  2. 目录每条都有**静态数字页码**，且与 PDF 实际页一致（P0-1；全查，不是抽样）；
 *  3. 任意页版心占用 ≥55%，白名单只允许封面与目录最后一页（P1）；
 *  4. 不允许「整页只有一个图块」（占位图页也要能接后文，P1）。
 *
 * 退出码：0 全过；1 有断言失败（逐条打印）。
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const asJson = process.argv.includes('--json');
const docxPath = args[0];
const pagesPath = args[1];
if (!docxPath || !pagesPath) {
  throw new Error('usage: node verify.mjs <docx> <pages.json>');
}

/** 从 docx（zip）里读一个条目（只要 `word/document.xml`，不引第三方库）。 */
function readZipEntry(buffer, name) {
  let eocd = buffer.length - 22;
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error('not a zip/docx');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const entryName = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (entryName === name) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const data = buffer.subarray(start, start + compressedSize);
      return (method === 0 ? data : zlib.inflateRawSync(data)).toString('utf8');
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

const xml = readZipEntry(fs.readFileSync(docxPath), 'word/document.xml');
if (!xml) throw new Error('word/document.xml not found in docx');
const pages = JSON.parse(fs.readFileSync(pagesPath, 'utf8'));

const paragraphs = [...xml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)].map((m) => m[0]);
const textOf = (paragraph) => [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
  .map((m) => m[1])
  .join('')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'");

const DOTS = /(?:\.{4,}|·{3,}|…{2,})/;
const ALL_TEXT = paragraphs.map(textOf).join('\n');

// ── 1) 裸 pending: ────────────────────────────────────────────────────────────
const pendingHits = [...ALL_TEXT.matchAll(/pending:/gi)].length;

// ── 2) 目录页码（静态数字）vs PDF 实际页 ──────────────────────────────────────
/**
 * 目录行 = 带点线制表位 + 最后一个 run 是页码的段落（TOC / 图目录 / 表目录同构）。
 *
 * 页码取**最后一个 w:t**（不是「末尾数字」：表题可以就叫「表 1-1」，末尾全是数字，
 * 按字符切会把题号切成页码）。
 */
const runsOf = (paragraph) => [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
  .map((m) => m[1])
  .join('\u0000')
  .split('\u0000');
const tocLines = [];
for (const paragraph of paragraphs) {
  if (!paragraph.includes('w:leader="dot"')) continue;
  const runs = runsOf(paragraph);
  const last = (runs[runs.length - 1] ?? '').trim();
  const text = runs.slice(0, -1).join('').trim();
  if (DOTS.test(text)) continue; // 点线本身由制表位画，不在 w:t 里
  tocLines.push({ text, page: /^\d{1,3}$/.test(last) ? Number(last) : null });
}

const norm = (value) => String(value ?? '')
  .replace(/[\s\u3000\u00a0]+/g, '')
  .replace(/[＊*`]/g, '')
  .replace(/[‐‑‒–—―─]/g, '-')
  .toLowerCase();

/** 目录页：含点线的页；正文从最后一页目录页之后开始。 */
const pageLines = pages.map((page) => page.lines.map((line) => line.text));
const tocPages = pageLines
  .map((lines, index) => (lines.some((line) => DOTS.test(line)) ? index : -1))
  .filter((index) => index >= 0);
const bodyStart = tocPages.length ? Math.max(...tocPages) + 1 : 0;

/** 与 `shared/manuscript/toc-pages.ts` 同一套判据：整行相等 / 行首是条目 / 题注折行的首行前缀。 */
function lineMatches(line, target) {
  const n = norm(line);
  if (!n) return false;
  if (n === target || n.startsWith(target)) return true;
  return n.length >= 10 && n.length >= Math.min(10, target.length) && target.startsWith(n);
}

/**
 * 目录行是**分组的**（标题清单一组、图目录一组、表目录一组），不是文档顺序，
 * 所以每条独立找页：先找整行相等（标题/题注本身），没有再退到行首/折行前缀。
 */
function findPage(target) {
  // P1-11：目录里写的是**正文节显示的页码**（正文从第 1 页起），不是 PDF 物理页。
  for (let page = bodyStart; page < pageLines.length; page += 1) {
    if (pageLines[page].some((line) => norm(line) === target)) return page - bodyStart + 1;
  }
  for (let page = bodyStart; page < pageLines.length; page += 1) {
    if (pageLines[page].some((line) => lineMatches(line, target))) return page - bodyStart + 1;
  }
  return null;
}

const tocChecks = [];
for (const entry of tocLines) {
  const target = norm(entry.text);
  tocChecks.push({ text: entry.text, printed: entry.page, actual: findPage(target) });
}
const tocMissing = tocChecks.filter((c) => c.printed === null || !Number.isInteger(c.printed));
const tocWrong = tocChecks.filter((c) => !tocMissing.includes(c) && c.actual !== c.printed);

// ── 3) 版心占用（封面 / 目录末页白名单）───────────────────────────────────────
const lastTocPage = tocPages.length ? Math.max(...tocPages) + 1 : 0;
const whitelist = new Set([1, lastTocPage]);
const lowFill = pages
  .filter((page) => !whitelist.has(page.page) && page.fillRatioV < 55)
  .map((page) => ({ page: page.page, fill: page.fillRatioV, lines: page.lineCount }));

// ── 4) 整页只有一个图块 ───────────────────────────────────────────────────────
const singleFigurePages = pages
  .filter((page) => page.images.length === 1 && page.lineCount <= 2)
  .map((page) => ({ page: page.page, lines: page.lineCount, fill: page.fillRatioV }));

const report = {
  docx: docxPath,
  pages: pages.length,
  pendingLiteral: pendingHits,
  toc: {
    entries: tocChecks.length,
    withNumber: tocChecks.length - tocMissing.length,
    matched: tocChecks.filter((c) => c.actual === c.printed).length,
    missing: tocMissing.slice(0, 10),
    wrong: tocWrong.slice(0, 10),
  },
  lowFill,
  singleFigurePages,
  ok: pendingHits === 0
    && tocMissing.length === 0
    && tocWrong.length === 0
    && lowFill.length === 0
    && singleFigurePages.length === 0,
};

if (asJson) {
  console.log(JSON.stringify(report, null, 1));
} else {
  console.log(`docx: ${docxPath}`);
  console.log(`pages: ${report.pages}`);
  console.log(`pending: 字面量 ${report.pendingLiteral} 处（要求 0）`);
  console.log(`目录: ${report.toc.entries} 条 / 有页码 ${report.toc.withNumber} / 页码与实页一致 ${report.toc.matched}`);
  if (report.toc.missing.length) console.log(`  缺页码: ${report.toc.missing.map((c) => c.text).join(' ｜ ')}`);
  if (report.toc.wrong.length) {
    console.log(`  页码不一致: ${report.toc.wrong.map((c) => `${c.text}（印 ${c.printed} / 实 ${c.actual}）`).join(' ｜ ')}`);
  }
  console.log(`版心占用 <55% 的页（白名单=${[...whitelist].filter(Boolean).join(',')}）: ${lowFill.length} 页`);
  for (const item of lowFill) console.log(`  p${item.page} ${item.fill}% lines=${item.lines}`);
  console.log(`整页只有一个图块: ${singleFigurePages.length} 页`);
  for (const item of singleFigurePages) console.log(`  p${item.page} lines=${item.lines} fill=${item.fill}%`);
  console.log(report.ok ? 'PASS' : 'FAIL');
}

process.exit(report.ok ? 0 : 1);
