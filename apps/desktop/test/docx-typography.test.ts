/**
 * DOCX 版式地基（P1a）— 中文投标规格的 XML 回归。
 *
 * 钉住五件事：
 *  1. 字体三元组（ascii/eastAsia/hAnsi）+ 小四 sz=24 真的写进了文档；
 *  2. A4 + 中文投标页边距（左 1797）落在 sectPr 上，版心 8669 twip；
 *  3. 表宽/列宽之和 == 版心宽（不再压右页边距）；图显示宽 577px；
 *  4. 正文行内 Markdown（粗/斜/代码/链接）不再字面落进 Word；
 *  5. 有序列表是真编号（numbering.xml decimal），引用块是左边线，`>` 不进正文。
 */
import { describe, it, expect } from 'vitest';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { BODY_WIDTH_PX, BODY_WIDTH_TWIP } from '../shared/docx-metrics.js';
import { tableWith } from './docx-xml.js';
import { zipNames, zipText } from './zip-entry.js';

async function compile(markdown: string, title = '智慧园区投标文件') {
  const r = await compileDocx([{ title: '技术方案', markdown }], [], title);
  expect(r.ok).toBe(true);
  const bytes = r.docx!;
  return {
    bytes,
    names: zipNames(bytes),
    document: zipText(bytes, 'word/document.xml'),
    styles: zipText(bytes, 'word/styles.xml'),
  };
}

describe('docx 版式地基', () => {
  it('版心口径：8669 twip → 577px（向下取整），是唯一来源', () => {
    expect(BODY_WIDTH_TWIP).toBe(8669);
    expect(BODY_WIDTH_PX).toBe(577);
    expect(BODY_WIDTH_PX * 15).toBeLessThanOrEqual(BODY_WIDTH_TWIP);
    // A4 11906 − 左 1797 − 右 1440 = 8669
    expect(11906 - 1797 - 1440).toBe(BODY_WIDTH_TWIP);
  });

  it('写中文字体三元组、小四字号与 A4 页边距', async () => {
    const { document, styles } = await compile('系统分为三层。');
    // 正文：中文宋体、西文 Times New Roman（三元组缺一个都会掉字体）。
    // docDefaults 落在 styles.xml（document.xml 的 run 继承它，不再各写一份）。
    expect(styles).toContain('w:eastAsia="宋体"');
    expect(styles).toContain('w:ascii="Times New Roman"');
    expect(styles).toContain('w:hAnsi="Times New Roman"');
    expect(styles).toMatch(/<w:sz w:val="24"\/>/);
    // 页面：A4 纵向 + Word 中文版「普通」页边距 + 左装订线。
    expect(document).toContain('<w:pgSz w:w="11906" w:h="16838" w:orient="portrait"/>');
    expect(document).toContain(
      '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1797" w:header="851" w:footer="992"',
    );
    // docDefaults：1.5 倍行距 + 首行缩进 2 字符（样式表里也要有，Word 才会继承）。
    expect(styles).toContain('w:line="360" w:lineRule="auto"');
    expect(styles).toContain('<w:ind w:firstLineChars="200"/>');
  });

  it('标题：一级黑体三号、二级四号、三级小四，黑色不加粗', async () => {
    const { styles } = await compile('## 总体架构\n### 分层设计');
    expect(styles).toContain('w:styleId="Heading1"');
    const heading1 = styles.slice(styles.indexOf('w:styleId="Heading1"'), styles.indexOf('w:styleId="Heading2"'));
    expect(heading1).toContain('w:eastAsia="黑体"');
    expect(heading1).toContain('<w:sz w:val="32"/>');
    expect(heading1).toContain('<w:color w:val="000000"/>');
    const heading2 = styles.slice(styles.indexOf('w:styleId="Heading2"'), styles.indexOf('w:styleId="Heading3"'));
    expect(heading2).toContain('<w:sz w:val="28"/>');
    const heading3 = styles.slice(styles.indexOf('w:styleId="Heading3"'));
    expect(heading3).toContain('<w:sz w:val="24"/>');
  });

  it('页眉：项目名 宋体 9pt 居中 + 0.5pt 下框线（P1-10），封面单独一节无页眉页脚', async () => {
    const { bytes, names, document } = await compile('正文。', '某某市政务云平台建设项目');
    const headerNames = names.filter((n) => /^word\/header\d+\.xml$/.test(n));
    const header = headerNames.map((n) => zipText(bytes, n)).find((xml) => xml.includes('某某市政务云平台建设项目'));
    expect(header).toBeDefined();
    expect(header).toContain('w:eastAsia="宋体"');
    expect(header).toContain('<w:sz w:val="18"/>');
    expect(header).toContain('<w:pBdr>');
    expect(header).toContain('<w:bottom w:val="single"');
    // P1-10：下框线 sz 4 = 0.5pt（旧口径 sz 6 = 0.75pt）。
    expect(header).toContain('w:sz="4"');
    // P1-11：封面是单独一节（section break nextPage），不再靠 titlePage。
    expect(document.match(/<w:sectPr/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(document).toContain('<w:type w:val="nextPage"/>');
  });

  it('表宽/列宽之和等于版心宽 8669，不压右页边距', async () => {
    const { document } = await compile(
      ['| 层次 | 组件 | 说明 |', '| --- | :---: | --- |', '| 应用层 | 门户 | 面向用户 |'].join('\n'),
    );
    const table = tableWith(document, '应用层');
    expect(table).toContain(`<w:tblW w:type="dxa" w:w="${BODY_WIDTH_TWIP}"/>`);
    const gridCols = [...table.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(gridCols).toHaveLength(3);
    expect(gridCols.reduce((a, b) => a + b, 0)).toBe(BODY_WIDTH_TWIP);
  });

  it('图显示宽 577px（= 版心 8669 twip 向下取整到 15 的倍数）', async () => {
    const png = Buffer.alloc(33);
    png.set(Buffer.from('89504e470d0a1a0a', 'hex'), 0);
    png.writeUInt32BE(13, 8);
    png.set(Buffer.from('IHDR', 'ascii'), 12);
    png.writeUInt32BE(1803, 16);
    png.writeUInt32BE(1573, 20);
    const r = await compileDocx(
      [{ title: '技术方案', markdown: '![](figures/arch.png)' }],
      [{ ref: 'figures/arch.png', data: png }],
      '智慧园区投标文件',
    );
    const document = zipText(r.docx!, 'word/document.xml');
    // 577 * 9525 = 5495925 EMU
    expect(document).toContain('<wp:extent cx="5495925"');
  });
});

describe('正文 Markdown', () => {
  it('行内强调 / 代码 / 链接 不再字面落进 Word', async () => {
    const { bytes, document } = await compile(
      '这是**加粗**与*斜体*以及`代码`和[技术规范](https://example.com/spec)。',
    );
    expect(document).toContain('<w:b/>');
    expect(document).toContain('<w:i/>');
    expect(document).toContain('Consolas');
    expect(document).toContain('<w:hyperlink');
    // 链接目标落在关系文件里（document.xml 只留 r:id）。
    expect(zipText(bytes, 'word/_rels/document.xml.rels')).toContain('https://example.com/spec');
    // Markdown 记号本身不能留在正文里。
    expect(document).not.toContain('**加粗**');
    expect(document).not.toContain('`代码`');
    expect(document).not.toContain('[技术规范]');
  });

  it('有序列表是真 Word 编号，序号不以文本形式保留', async () => {
    const { bytes, names, document } = await compile('1. 第一阶段部署\n2. 第二阶段联调');
    expect(document).toContain('<w:numPr>');
    expect(document).toContain('第一阶段部署');
    expect(document).not.toContain('1. 第一阶段部署');
    expect(names).toContain('word/numbering.xml');
    expect(zipText(bytes, 'word/numbering.xml')).toContain('<w:numFmt w:val="decimal"/>');
  });

  it('两个有序列表之间隔着正文时，各自从 1 开始编号', async () => {
    const { document } = await compile('1. 第一项\n2. 第二项\n\n中间一段正文。\n\n1. 另一项');
    const numIds = [...document.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => m[1]);
    expect(numIds.length).toBeGreaterThanOrEqual(3);
    expect(new Set(numIds).size).toBeGreaterThanOrEqual(2);
  });

  it('引用块是左边线 + 缩进，`>` 记号不进正文', async () => {
    const { document } = await compile('> 投标人须承诺按时交付。');
    expect(document).toContain('<w:pBdr>');
    expect(document).toContain('<w:left w:val="single"');
    expect(document).toContain('投标人须承诺按时交付。');
    expect(document).not.toContain('&gt;');
  });
});
