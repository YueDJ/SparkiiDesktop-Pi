/**
 * 标书导出交付件形态 — DOCX 结构回归。
 *
 * 钉住四件事（审计 §4 差距 3/5：导出后还得进 Word 排版才有一份能交的稿）：
 *  1. Markdown 表格 → 真表格（边框/表头加粗/列宽/单元格行内格式）；
 *  2. 半张表（缺分隔行、列数不齐）退回段落，内容不丢；
 *  3. 目录页：标题层级与顺序正确，且排在正文之前；
 *  4. 页脚「第 X 页 / 共 Y 页」用页码域，封面（首页）不显示。
 */
import { describe, it, expect } from 'vitest';
import {
  compileDocx,
  imageDisplaySize,
  parseManuscript,
  tocEntries,
} from '../electron/main/security/docx-compile-service.js';
import { tableWith, tables } from './docx-xml.js';
import { zipNames, zipText } from './zip-entry.js';

/** Page-number fields, whichever way the library serialises them. */
function fieldInstructions(xml: string): string[] {
  return [...xml.matchAll(/(?:w:instrText[^>]*>|w:instr=")\s*([A-Z][A-Z ]*)/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
}

describe('docx 表格编译', () => {
  it('compiles a Markdown table into a real docx table with header + inline runs', async () => {
    const md = [
      '## 系统架构',
      '| 层次 | 组件 | 说明 |',
      '| --- | :---: | --- |',
      '| 应用层 | 门户 | **面向用户** |',
      '| 平台层 | `K8s` | 资源调度 |',
    ].join('\n');
    const r = await compileDocx([{ title: '技术方案', markdown: md }], [], '智慧园区投标文件');
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');

    // 封面占位框也是表格（P0-2）：按内容挑正文那张。
    const table = tableWith(xml, '应用层');
    expect(table).toContain('<w:tbl>');
    // 三列表格 = three grid columns, borders present.
    expect((table.match(/<w:gridCol/g) ?? []).length).toBe(3);
    expect(xml).toContain('<w:tblBorders');
    // 单元格文字落在表格里（不是被丢掉的 Markdown 记号）。
    for (const cell of ['层次', '组件', '应用层', '门户', '资源调度']) {
      expect(xml).toContain(cell);
    }
    // 表头行加粗，且跨页重复。
    expect(xml).toMatch(/<w:tblHeader/);
    expect(xml).toMatch(/<w:b\/>/);
    // 单元格内的行内格式：**加粗** 与 `代码`。
    expect(xml).toContain('面向用户');
    expect(xml).toContain('Consolas');
    // Markdown 竖线记号不应原样落进正文。
    expect(xml).not.toContain('| --- |');
  });

  it('degrades a pipe block without a separator into readable text (no raw pipes)', async () => {
    const md = '| 层次 | 组件 |\n| 应用层 | 门户 |\n这一段是普通正文。';
    const r = await compileDocx([{ title: '技术方案', markdown: md }], [], '投标文件');
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    expect(tables(xml).some((table) => table.includes('应用层'))).toBe(false);
    for (const text of ['层次', '组件', '应用层', '门户', '这一段是普通正文。']) {
      expect(xml).toContain(text);
    }
    expect(xml).not.toMatch(/\|\s*---/);
    expect(xml).not.toContain('| 层次 |');
    expect(xml).not.toContain('| 应用层 |');
    expect(r.warnings.some((w) => w.includes('DEGRADED') || w.includes('降级'))).toBe(true);
  });

  it('repairs column-count mismatch into a real table and keeps extra text (no raw pipes)', async () => {
    const md = '| 层次 | 组件 |\n| --- | --- |\n| 应用层 | 门户 | 多出来的一列 |\n结尾段落。';
    const r = await compileDocx([{ title: '技术方案', markdown: md }], [], '投标文件');
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    const table = tableWith(xml, '应用层');
    expect(table).toContain('<w:tbl>');
    for (const text of ['应用层', '门户', '多出来的一列']) {
      expect(table).toContain(text);
    }
    expect(xml).toContain('结尾段落。');
    expect(xml).not.toContain('| 应用层 |');
    expect(xml).not.toContain('| --- |');
    expect(r.warnings.some((w) => w.includes('RAGGED_ROW') || w.includes('补齐'))).toBe(true);
  });
});

describe('图片显示宽度', () => {
  /** IHDR-only PNG: the compiler reads width/height and nothing else. */
  const png = (width: number, height: number): Buffer => {
    const bytes = Buffer.alloc(33);
    bytes.set(Buffer.from('89504e470d0a1a0a', 'hex'), 0);
    bytes.writeUInt32BE(13, 8);
    bytes.set(Buffer.from('IHDR', 'ascii'), 12);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  };

  it('fills the body width, not the raster width (1803px figure → 577px on the page)', () => {
    // 577 logical px @96dpi = 8655 twip (14 twip inside the 8669 body); docx stores 577 * 9525 EMU.
    expect(imageDisplaySize({ w: 1803, h: 1573 })).toEqual({ width: 577, height: 503 });
    // 640px (the old raster-pixel rule drew these 16.4cm wide, past the right margin).
    expect(imageDisplaySize({ w: 640, h: 550 })).toEqual({ width: 577, height: 496 });
    // Smaller than the body width: keep the pixels we have, never upscale.
    expect(imageDisplaySize({ w: 400, h: 200 })).toEqual({ width: 400, height: 200 });
  });

  it('竖长图限高（D6）：0.55 版心高 = 512 px，等比缩宽（不再占满整页）', () => {
    // 1:2 的竖长图：按宽缩放会得到 1154px 高（整页）。
    const tall = imageDisplaySize({ w: 1000, h: 2000 });
    expect(tall).toEqual({ width: 256, height: 512 });
    // 现有 577×502 的图不受影响（< 512），显示宽 577 锚点不被打扰。
    expect(imageDisplaySize({ w: 1803, h: 1573 })).toEqual({ width: 577, height: 503 });
  });

  it('writes that width into the docx image extent', async () => {
    const r = await compileDocx(
      [{ title: '技术方案', markdown: '![](figures/arch.png)' }],
      [{ ref: 'figures/arch.png', data: png(1803, 1573) }],
      '智慧园区投标文件',
    );
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    // 577 * 9525 = 5495925 EMU wide, 503 * 9525 = 4791075 EMU high.
    expect(xml).toContain('<wp:extent cx="5495925" cy="4791075"');
  });

  it('图段落前留 12pt（D5）：图不再紧贴正文末行', async () => {
    const r = await compileDocx(
      [{ title: '技术方案', markdown: '正文一句。\n\n![](figures/arch.png)' }],
      [{ ref: 'figures/arch.png', data: png(1803, 1573) }],
      '智慧园区投标文件',
    );
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    const imageParagraph = [...xml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)]
      .map((m) => m[0])
      .find((p) => p.includes('<w:drawing>'));
    expect(imageParagraph).toBeTruthy();
    expect(imageParagraph!).toContain('<w:spacing w:after="0" w:before="240"');
  });
});

describe('目录', () => {
  it('collects headings in document order with their level', () => {
    const blocks = parseManuscript([
      { title: '投标函', markdown: '正文一段。' },
      { title: '技术方案', markdown: '## 总体架构\n### 分层设计\n#### 数据层\n正文' },
    ]);
    expect(tocEntries(blocks)).toEqual([
      { level: 1, text: '投标函' },
      { level: 1, text: '技术方案' },
      { level: 2, text: '总体架构' },
      { level: 3, text: '分层设计' },
      { level: 4, text: '数据层' },
    ]);
  });

  it('prints a chapter title once when the chapter file repeats it as a heading', () => {
    const blocks = parseManuscript([
      { title: '5.2 总体架构', markdown: '## 5.2 总体架构\n正文' },
      { title: '6 报价', markdown: '# 6 报价\n正文' },
    ]);
    expect(tocEntries(blocks).map((e) => e.text)).toEqual(['5.2 总体架构', '6 报价']);
    // 开头的重复标题不再落进导出稿（屏幕上那块标题早就渲染过了）。
    expect(blocks.filter((b) => b.kind === 'heading').map((b) => b.text)).toEqual(['5.2 总体架构', '6 报价']);
    expect(blocks.filter((b) => b.kind === 'paragraph')).toHaveLength(2);
  });

  it('puts the 目录 page before the body and lists headings in order', async () => {
    const r = await compileDocx([
      { title: '投标函', markdown: '投标函正文。' },
      { title: '技术方案', markdown: '## 总体架构\n技术方案正文。' },
    ], [], '智慧园区投标文件');
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    const toc = xml.indexOf('目录');
    expect(toc).toBeGreaterThan(-1);
    expect(toc).toBeLessThan(xml.indexOf('投标函正文。'));
    const positions = ['投标函', '技术方案', '总体架构'].map((t) => xml.indexOf(t, toc));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(positions.every((p) => p > toc)).toBe(true);
    // 静态目录：没有 TOC 域（Word 打开不需要「更新域」）。
    expect(fieldInstructions(xml)).not.toContain('TOC');
  });
});

describe('封面', () => {
  it('starts the body on its own page, even without a 目录', async () => {
    const r = await compileDocx([{ title: '投标函', markdown: '投标函正文。' }], [], '智慧园区投标文件');
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    // P1-11：封面与正文各占一节，靠 section break nextPage 换页（不再用段落 pageBreakBefore）。
    expect(xml.match(/<w:sectPr/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(xml).toContain('<w:type w:val="nextPage"/>');
    // 封面节的分节符（第一个 sectPr）在正文之前：正文落在下一节而不是同一页。
    expect(xml.indexOf('<w:sectPr')).toBeLessThan(xml.indexOf('投标函正文。'));
  });
});

describe('页脚页码', () => {
  it('writes 第 X 页 / 共 Y 页 page fields into the default footer', async () => {
    const r = await compileDocx([{ title: '技术方案', markdown: '正文。' }], [], '投标文件');
    expect(r.ok).toBe(true);
    const names = zipNames(r.docx!).filter((n) => /^word\/footer\d+\.xml$/.test(n));
    expect(names.length).toBeGreaterThan(0);
    const footers = names.map((n) => zipText(r.docx!, n));
    const withFields = footers.filter((xml) => fieldInstructions(xml).includes('PAGE'));
    expect(withFields.length).toBe(1);
    const footer = withFields[0];
    expect(fieldInstructions(footer)).toEqual(expect.arrayContaining(['PAGE', 'SECTIONPAGES']));
    expect(footer).toContain('第');
    expect(footer).toContain('共');

    // P1-11：封面单独一节、无页眉页脚（空 footer 部件），不再用 titlePage。
    const doc = zipText(r.docx!, 'word/document.xml');
    expect(doc.match(/<w:sectPr/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    const emptyFooters = footers.filter((xml) => !fieldInstructions(xml).includes('PAGE'));
    expect(emptyFooters.length).toBeGreaterThan(0);
  });
});
