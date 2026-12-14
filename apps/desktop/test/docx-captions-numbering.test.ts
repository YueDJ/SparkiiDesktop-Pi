/**
 * P1b：图题/表题、自动编号、正文引用、图目录/表目录、合并单元格。
 *
 * 钉住六件事（都是改坏了用户第一眼就看见的）：
 *  1. 图号/表号按「章-序」走，章 = 章节下标 + 1，图落进下一章立刻重新从 1 数；
 *  2. 正文 `{{fig:name}}` 换成真号，指错的换成 `图 ?` 且进 warnings（不阻断导出）；
 *  3. 表题段落在表格**上方**、`keepNext`、宋体五号（sz 21）；
 *  4. `<` 横向合并 → `w:gridSpan`，`^` 纵向合并 → `w:vMerge restart/continue`；
 *  5. vMerge 续行仍然占一格（空单元格补齐），列不会整体左移；
 *  6. 图目录按正文顺序列条目；页码是导出期算出来的静态数字（P0-1：WPS 12 不刷域，
 *     上一版 123 条目录页码全空），草稿编译则留空。
 */
import { describe, it, expect } from 'vitest';
import {
  compileDocx,
  figureKey,
  mergeCells,
  numberCaptions,
  parseManuscript,
  resolveReferences,
} from '../electron/main/security/docx-compile-service.js';
import { DEFAULT_BID_PROFILE } from '../electron/main/security/docx-format-profile.js';
import { tableIndexWith, tableWith } from './docx-xml.js';
import { zipText } from './zip-entry.js';

/** 1x1 transparent PNG（够用：图显示宽按 IHDR 算）。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nYQAAAABJRU5ErkJggg==',
  'base64',
);

async function compile(sections: Array<{ title: string; markdown: string }>, images = [
  { ref: 'figures/fig-1733.png', data: PNG },
  { ref: 'figures/fig-2048.png', data: PNG },
  { ref: 'figures/fig-3072.png', data: PNG },
], options: Parameters<typeof compileDocx>[5] = {}) {
  const r = await compileDocx(sections, images, '智慧园区投标文件', undefined, undefined, options);
  expect(r.ok).toBe(true);
  return { r, xml: zipText(r.docx!, 'word/document.xml') };
}

/** 目录行的静态页码：导出链路算好的 bookmark → 页，目录行里必须是这个数字。 */
const PAGES: Record<string, number> = {
  _toc_1: 6, _toc_2: 7, _toc_3: 8, _toc_4: 9,
  _fig_1_1: 7, _fig_1_2: 8, _fig_2_1: 9,
  _tab_1_1: 8, _tab_4_1: 9,
};

const THREE_CHAPTERS = [  { title: '总体技术方案', markdown: '架构见 {{fig:fig-1733}}。\n\n![系统总体架构](figures/fig-1733.png)\n\n部署见 {{fig:fig-2048.png}}。\n\n![部署拓扑](figures/fig-2048.png)' },
  { title: '设备配置', markdown: '## 配置原则\n\n布置见 {{fig:fig-3072}}。\n\n![设备布置](figures/fig-3072.png)' },
  { title: '实施计划', markdown: '本章不配图。' },
];

describe('图题与编号', () => {
  it('编号按章走：同一章的图连续，换章从 1 重数，章内小节不推章号', () => {
    const blocks = parseManuscript(THREE_CHAPTERS);
    const numbering = numberCaptions(blocks);
    expect(numbering.figures.map((f) => f.label)).toEqual(['图 1-1', '图 1-2', '图 2-1']);
    // 章文件里的 `## 配置原则` 不把图推到第 3 章。
    expect(numbering.figures[2].chapter).toBe(2);
    // 图题来自 alt：图下方的题注文字就是它。
    expect(numbering.figures[0].text).toBe('系统总体架构');
    // bookmark 供 PAGEREF：名字唯一、不带空格。
    expect(numbering.figures[0].bookmark).toBe('_fig_1_1');
  });

  it('图题段落在图片之后：居中、宋体五号（sz 21）', async () => {
    const { xml } = await compile([{ title: '技术方案', markdown: '![系统总体架构](figures/fig-1733.png)' }]);
    // 正文从章节标题开始（前面没有图目录：只有一张图也会列，所以从图题再看一次）。
    const image = xml.indexOf('<w:drawing>');
    const caption = xml.indexOf('图 1-1 系统总体架构', image);
    expect(caption).toBeGreaterThan(image);
    const paragraph = xml.slice(xml.lastIndexOf('<w:p>', caption), caption);
    expect(paragraph).toContain('<w:jc w:val="center"/>');
    // 题注字号五号 = 21 half-point。
    expect(xml.slice(caption - 400, caption)).toMatch(/<w:sz w:val="21"\/>/);
    expect(xml).toContain('<w:bookmarkStart w:name="_fig_1_1"');
    // 多个题注的 bookmark id 不能重复（重复 id 是 Word 打不开的老闶）。
    const ids = [...xml.matchAll(/<w:bookmarkStart w:name="(_[^"]+)" w:id="(\d+)"\/>/g)];
    expect(new Set(ids.map((m) => m[2])).size).toBe(ids.length);
  });

  it('章节里没有图就不编号，也不会凭空出图题', () => {
    const blocks = parseManuscript([{ title: '实施计划', markdown: '无图。' }]);
    expect(numberCaptions(blocks).figures).toEqual([]);
  });

  it('图片文件名归一：带扩展名与不带扩展名都能被引用', () => {
    expect(figureKey('figures/fig-1733.png')).toBe('fig-1733');
    expect(figureKey('fig-1733')).toBe('fig-1733');
    expect(figureKey('./figures/sub/fig-1733.PNG')).toBe('fig-1733');
  });
});

describe('正文引用占位符', () => {
  it('{{fig:name}} / {{tab:name}} 换成真号', async () => {
    const { r, xml } = await compile([
      { title: '技术方案', markdown: '架构见 {{fig:fig-1733}}。\n\n![系统总体架构](figures/fig-1733.png)\n\n表：设备清单\n\n| 序号 | 设备 |\n| --- | --- |\n| 1 | 交换机 |\n\n清单见 {{tab:设备清单}}。' },
    ]);
    expect(r.warnings).toEqual([]);
    expect(xml).toContain('架构见 图 1-1。');
    expect(xml).toContain('清单见 表 1-1。');
  });

  it('指错的引用换成「图 ?」并进 warnings，导出照常成功', async () => {
    const { r, xml } = await compile([
      { title: '技术方案', markdown: '架构见 {{fig:fig-1733}}。\n\n![系统总体架构](figures/fig-1733.png)\n\n另见 {{fig:fig-9999}}。' },
    ]);
    expect(r.ok).toBe(true);
    expect(xml).toContain('另见 图 ?。');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('正文引用了不存在的图 fig-9999');
    expect(r.warnings[0]).toContain('（第 3 段）');
  });

  it('正文里写死的旧号与重排后对不上就告警（删掉中间一张图之后）', () => {
    const sections = [
      { title: '技术方案', markdown: '架构如图 1-1 所示，部署如图 1-3 所示。\n\n![系统总体架构](figures/fig-1733.png)\n\n![部署拓扑](figures/fig-2048.png)' },
    ];
    // 图号只剩 1-1 / 1-2；正文里的「图 1-3」已经指不到任何图。
    const blocks = parseManuscript(sections);
    const numbering = numberCaptions(blocks);
    expect(numbering.figures.map((f) => f.label)).toEqual(['图 1-1', '图 1-2']);
    const resolved = resolveReferences(blocks, numbering);
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings[0]).toContain('正文里的字面编号 图 1-3');
  });

  it('字面编号与重排结果一致时不告警', () => {
    const blocks = parseManuscript([
      { title: '技术方案', markdown: '架构如图 1-1 所示。\n\n![系统总体架构](figures/fig-1733.png)' },
    ]);
    const resolved = resolveReferences(blocks, numberCaptions(blocks));
    expect(resolved.warnings).toEqual([]);
  });
});

describe('表题', () => {
  const TABLE_MD = '表：设备清单\n\n| 序号 | 设备 | 数量 |\n| --- | --- | --- |\n| 1 | 交换机 | 2 |\n| 2 | 路由器 | 4 |';

  it('`表：` 那一行变成表格上方的题注段落，keepNext + 编号', async () => {
    const { xml } = await compile([{ title: '设备配置', markdown: TABLE_MD }]);
    // 封面占位框也是表格（P0-2）：按内容挑正文那张。
    const table = tableIndexWith(xml, '交换机');
    // 表目录里也会出现同一行字，所以要找表格之前的那一份。
    const caption = xml.lastIndexOf('表 1-1 设备清单', table);
    expect(caption).toBeGreaterThan(-1);
    // 表题必须在表格上方（在 <w:tbl> 之前）。
    expect(caption).toBeLessThan(table);
    const captionParagraph = xml.slice(xml.lastIndexOf('<w:p>', caption), caption);
    expect(captionParagraph).toContain('<w:keepNext/>');
    expect(captionParagraph).toContain('<w:jc w:val="center"/>');
    // `表：` 这三个字本身不能落进正文。
    expect(xml).not.toContain('表：设备清单');
    // 题注字号五号。
    expect(xml.slice(caption - 400, caption)).toMatch(/<w:sz w:val="21"\/>/);
  });

  it('没写表题的表格仍然占一个表号，题注用所在小节标题兜底（P1-2 不得只有编号），编号保持连续', () => {
    const blocks = parseManuscript([
      { title: '设备配置', markdown: '| 序号 | 设备 |\n| --- | --- |\n| 1 | 交换机 |\n\n表：第二张表\n\n| 序号 | 设备 |\n| --- | --- |\n| 1 | 路由器 |' },
    ]);
    const numbering = numberCaptions(blocks);
    expect(numbering.tables.map((t) => t.label)).toEqual(['表 1-1', '表 1-2']);
    expect(numbering.tables.map((t) => t.text)).toEqual(['设备配置', '第二张表']);
  });
});

describe('合并单元格', () => {
  it('`<` 横向合并累加 columnSpan，`^` 纵向合并在续行留空单元格', () => {
    const merged = mergeCells(
      ['序号', '分组', '设备', '数量'],
      [
        ['1', '网络设备', '交换机', '2'],
        ['^', '^', '路由器', '4'],
        ['2', '服务器', '机架式', '6'],
      ],
    );
    expect(merged.columns).toBe(4);
    // 每条行都占满 4 列——续行不能省格，否则整行左移。
    for (const row of merged.rows) {
      expect(row.reduce((sum, cell) => sum + cell.colSpan, 0)).toBe(4);
    }
    // 第 2 行（第一个数据行）标注 restart，第 3 行是 continue 且内容为空。
    expect(merged.rows[1][0].vMerge).toBe('restart');
    expect(merged.rows[2][0].vMerge).toBe('continue');
    expect(merged.rows[2][0].text).toBe('');
    expect(merged.rows[2][1].vMerge).toBe('continue');

    const spanned = mergeCells(['分组', '甲', '乙'], [['网络', '<', '<']]);
    expect(spanned.columns).toBe(3);
    expect(spanned.rows[1]).toHaveLength(1);
    expect(spanned.rows[1][0].colSpan).toBe(3);
  });

  it('分组表头：表头格跨列合并，正文行的列数不变', () => {
    // `| 技术参数 | < |` 占用的网格列数与正文的「参数名 + 参数值」一样多，
    // 所以表头与正文仍然对齐。
    const merged = mergeCells(
      ['序号', '类别', '技术参数', '<', '数量'],
      [['1', '网络设备', '交换容量', '2.4Tbps', '2']],
    );
    expect(merged.columns).toBe(5);
    expect(merged.rows[0][2].colSpan).toBe(2);
    expect(merged.rows[0]).toHaveLength(4);
    expect(merged.rows[1]).toHaveLength(5);
  });

  it('XML 里出现 gridSpan 与 vMerge restart/continue，且列宽之和仍是版心宽', async () => {
    const { xml } = await compile([
      {
        title: '设备配置',
        markdown: [
          '表：机房设备清单',
          '',
          '| 分组 | 设备 | 数量 |',
          '| --- | --- | --- |',
          '| 网络设备 | 交换机 | 2 |',
          '| 网络设备合计 | < | 6 |',
          '| 服务器 | 机架式 | 6 |',
          '| ^ | 塔式 | 2 |',
          '| 存储 | 磁盘阵列 | 1 |',
        ].join('\n'),
      },
    ]);
    expect(xml).toContain('<w:gridSpan w:val="2"/>');
    expect(xml).toContain('<w:vMerge w:val="restart"/>');
    expect(xml).toContain('<w:vMerge w:val="continue"/>');
    // 列宽：每行宽度之和（含被合并格）= 版心宽 8669，列不会因合并错位。
    const tblWidth = /<w:tblW w:type="dxa" w:w="(\d+)"\/>/.exec(tableWith(xml, '交换机'));
    expect(tblWidth?.[1]).toBe('8669');
  });
});

describe('图目录 / 表目录', () => {
  it('按正文顺序列条目，页码是算出来的静态数字（不是 TOC/PAGEREF 域）', async () => {
    const { xml } = await compile(THREE_CHAPTERS.concat([
      { title: '实施计划', markdown: '表：进度表\n\n| 阶段 | 时间 |\n| --- | --- |\n| 一 | 1 月 |' },
    ]), undefined, { tocPages: PAGES });
    expect(xml).toContain('图目录');
    expect(xml).toContain('表目录');
    const figList = xml.indexOf('图目录');
    const tabList = xml.indexOf('表目录');
    expect(figList).toBeGreaterThan(-1);
    expect(tabList).toBeGreaterThan(figList);
    // 图目录在正文之前。
    expect(figList).toBeLessThan(xml.indexOf('图 1-1 系统总体架构'));
    const order = ['图 1-1 系统总体架构', '图 1-2 部署拓扑', '图 2-1 设备布置']
      .map((text) => xml.indexOf(text, figList));
    expect(order.every((index) => index > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // 每条后面都是算出来的页（图 1-1 → 第 7 页、图 1-2 → 第 8 页、图 2-1 → 第 9 页）。
    for (const [text, page] of [['图 1-1 系统总体架构', 7], ['图 1-2 部署拓扑', 8], ['图 2-1 设备布置', 9]] as const) {
      const line = paragraphWith(xml, text, 'first');
      expect(line, text).toContain(`>${page}</w:t>`);
    }
    // 点线靠右制表位 + dot leader；页码是**算出来的数字**（P0-1），不是域。
    expect(xml).toContain('<w:tab w:val="right" w:pos="8669" w:leader="dot"/>');
    expect(xml).toContain('<w:tab/>');
    expect(xml).not.toContain('PAGEREF');
    expect(xml).not.toContain('TOC \\o');
  });

  it('没有图/表就不输出这两个清单', async () => {
    const { xml } = await compile([{ title: '实施计划', markdown: '正文。' }]);
    expect(xml).not.toContain('图目录');
    expect(xml).not.toContain('表目录');
  });
});

/** 含 needle 的整个 `<w:p>`（`which='last'`：正文在目录/图表目录之后）。 */
function paragraphWith(xml: string, needle: string, which: 'first' | 'last' = 'last'): string {
  const at = which === 'first' ? xml.indexOf(needle) : xml.lastIndexOf(needle);
  expect(at).toBeGreaterThan(-1);
  return xml.slice(xml.lastIndexOf('<w:p>', at), xml.indexOf('</w:p>', at) + 6);
}

/** 允属性顺序变化的 spacing 断言：图题 before=120 after=240。 */
const spacingOf = (before: number, after: number) =>
  new RegExp(`<w:spacing (?=[^>]*w:before="${before}")(?=[^>]*w:after="${after}")[^>]*/>`);

describe('标题目录与图目录同构（P1c）', () => {
  const TOC_SECTIONS = [
    { title: '投标函', markdown: '投标函正文。' },
    { title: '技术方案', markdown: '## 总体架构\n技术方案正文。' },
  ];

  it('目录行：标题 + TAB 点线 + 静态页码位置，标题段落带同名 bookmark', async () => {
    const { xml } = await compile(TOC_SECTIONS, undefined, { tocPages: PAGES });
    const line = paragraphWith(xml, '技术方案', 'first');
    // 点线制表位到版心右边界（8669 twip），与图目录同一套写法。
    expect(line).toContain('<w:tabs><w:tab w:val="right" w:pos="8669" w:leader="dot"/></w:tabs>');
    expect(line).toContain('<w:tab/>');
    // 二级标题「技术方案」的目录行页码 = 第 7 页（PAGES._toc_2）。
    expect(line).toContain('>7</w:t>');
    // 目录行本身就是标题文字（不是空行）；一级标题带章号（P0-3）。
    expect(line).toContain('>第 2 章 技术方案');
    // 正文里的标题段落带同一个 bookmark，PAGEREF 才不是「错误!未定义书签」。
    expect(xml).toContain('<w:bookmarkStart w:name="_toc_2"');
    // 仍然不用 TOC 域：WPS 不需「更新域」。
    expect(xml).not.toContain('TOC \\o');
  });

  it('逐级缩进：二级标题目录行 left=480（P2-7，2 字），点线仍在同一条右边线', async () => {
    const { xml } = await compile(TOC_SECTIONS);
    const line = paragraphWith(xml, '总体架构', 'first');
    expect(line).toContain('<w:ind w:left="480" w:firstLine="0" w:firstLineChars="0"/>');
    // 制表位不随缩进缩短（从左页边距算），三种级别点线都停在版心右边界。
    expect(line).toContain('w:pos="8669"');
  });

  it('每个目录条目都指向本文里存在的 bookmark（回填页码的锚点）', async () => {
    const { xml } = await compile(TOC_SECTIONS.concat([
      { title: '实施计划', markdown: '表：进度表\n\n| 阶段 | 时间 |\n| --- | --- |\n| 一 | 1 月 |' },
    ]));
    const names = new Set([...xml.matchAll(/<w:bookmarkStart w:name="(_[A-Za-z0-9_]+)"/g)].map((m) => m[1]));
    // 2 个标题 + 表题注：题注与标题都带 bookmark（导出链路按它回填页码）。
    expect(names.size).toBeGreaterThan(3);
    // 3 章的一级标题 + 「总体架构」二级标题 = 4 条。
    expect([...names].filter((name) => name.startsWith('_toc_')).length).toBe(4);
    expect([...names].filter((name) => name.startsWith('_tab_')).length).toBe(1);
    expect(xml).not.toContain('错误!未定义书签');
  });
});

describe('单章节稿也出图表目录（P1c）', () => {
  const ONE_CHAPTER = [{
    title: '技术方案',
    markdown: [
      '系统总体架构见 {{fig:fig-1733}}。',
      '',
      '![系统总体架构](figures/fig-1733.png)',
      '',
      '![部署拓扑](figures/fig-2048.png)',
      '',
      '表：主要设备清单',
      '',
      '| 序号 | 设备 |',
      '| --- | --- |',
      '| 1 | 交换机 |',
    ].join('\n'),
  }];

  it('章节数 = 1 也照样输出图目录/表目录，条目带算出来的页码', async () => {
    const { xml } = await compile(ONE_CHAPTER, undefined, { tocPages: PAGES });
    expect(xml).toContain('图目录');
    expect(xml).toContain('表目录');
    expect(paragraphWith(xml, '图 1-1 系统总体架构', 'first')).toContain('>7</w:t>');
    expect(paragraphWith(xml, '表 1-1 主要设备清单', 'first')).toContain('>8</w:t>');
    // 只有一个标题：不单独开标题目录页（标题仍带 bookmark，只是没有目录行）。
    expect(xml).not.toContain('>目录</w:t>');
  });

  it('单章没图没表：两张清单一概不出，也没有任何 PAGEREF', async () => {
    const { xml } = await compile([{ title: '实施计划', markdown: '正文。' }]);
    expect(xml).not.toContain('图目录');
    expect(xml).not.toContain('表目录');
    expect(xml).not.toContain('PAGEREF');
  });

  it('单章只有表：只出表目录，不凭空出图目录', async () => {
    const { xml } = await compile([{
      title: '设备配置',
      markdown: '表：设备清单\n\n| 序号 | 设备 |\n| --- | --- |\n| 1 | 交换机 |',
    }], []);
    expect(xml).not.toContain('图目录');
    expect(xml).toContain('表目录');
    expect(xml).toContain('<w:bookmarkStart w:name="_tab_1_1"');
  });
});

describe('题注与图表后的间距（P1c）', () => {
  const MD = '系统总体架构见 {{fig:fig-1733}}。\n\n![系统总体架构](figures/fig-1733.png)\n\n表：设备清单\n\n| 序号 | 设备 |\n| --- | --- |\n| 1 | 交换机 |\n\n上表的数据按单机柜满配统计。';

  it('图题 6pt/12pt、表题 12pt/6pt（走 profile.captionGap）', async () => {
    const { xml } = await compile([{ title: '技术方案', markdown: MD }]);
    // 图题：上 120（6pt）下 240（12pt）——与紧随其后的表题拉开。
    expect(paragraphWith(xml, '图 1-1 系统总体架构')).toMatch(spacingOf(120, 240));
    // 表题：上 240（12pt）下 120（6pt）——贴近它自己的表。
    expect(paragraphWith(xml, '表 1-1 设备清单')).toMatch(spacingOf(240, 120));
  });

  it('表格后接正文：该正文段段前留 12pt（profile.blockGap）', async () => {
    const { xml } = await compile([{ title: '技术方案', markdown: MD }]);
    const paragraph = paragraphWith(xml, '上表的数据按单机柜满配统计');
    expect(paragraph).toMatch(spacingOf(DEFAULT_BID_PROFILE.blockGap, 0));
    // 行距照旧写在同一个 spacing 里（没被间距覆盖掉）。
    expect(paragraph).toContain('w:line="360"');
  });

  it('间距是规格项：换一份 profile 值就跟着变', async () => {
    const r = await compileDocx(
      [{ title: '技术方案', markdown: MD }],
      [
        { ref: 'figures/fig-1733.png', data: PNG },
        { ref: 'figures/fig-2048.png', data: PNG },
        { ref: 'figures/fig-3072.png', data: PNG },
      ],
      '智慧园区投标文件',
      {
        ...DEFAULT_BID_PROFILE,
        captionGap: { figureBefore: 40, figureAfter: 60, tableBefore: 80, tableAfter: 20 },
        blockGap: 30,
      },
    );
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    expect(paragraphWith(xml, '图 1-1 系统总体架构')).toMatch(spacingOf(40, 60));
    expect(paragraphWith(xml, '表 1-1 设备清单')).toMatch(spacingOf(80, 20));
    expect(paragraphWith(xml, '上表的数据按单机柜满配统计')).toMatch(spacingOf(30, 0));
  });
});
