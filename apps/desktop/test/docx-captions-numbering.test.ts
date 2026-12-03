/**
 * P1b：图题/表题、自动编号、正文引用、图目录/表目录、合并单元格。
 *
 * 钉住六件事（都是改坏了用户第一眼就看见的）：
 *  1. 图号/表号按「章-序」走，章 = 章节下标 + 1，图落进下一章立刻重新从 1 数；
 *  2. 正文 `{{fig:name}}` 换成真号，指错的换成 `图 ?` 且进 warnings（不阻断导出）；
 *  3. 表题段落在表格**上方**、`keepNext`、宋体五号（sz 21）；
 *  4. `<` 横向合并 → `w:gridSpan`，`^` 纵向合并 → `w:vMerge restart/continue`；
 *  5. vMerge 续行仍然占一格（空单元格补齐），列不会整体左移；
 *  6. 图目录按正文顺序列条目，页码是 PAGEREF 域（WPS 也会自动刷）。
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
]) {
  const r = await compileDocx(sections, images, '智慧园区投标文件');
  expect(r.ok).toBe(true);
  return { r, xml: zipText(r.docx!, 'word/document.xml') };
}

const THREE_CHAPTERS = [
  { title: '总体技术方案', markdown: '架构见 {{fig:fig-1733}}。\n\n![系统总体架构](figures/fig-1733.png)\n\n部署见 {{fig:fig-2048.png}}。\n\n![部署拓扑](figures/fig-2048.png)' },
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
    const table = xml.indexOf('<w:tbl>');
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

  it('没写表题的表格仍然占一个表号（空题），编号保持连续', () => {
    const blocks = parseManuscript([
      { title: '设备配置', markdown: '| 序号 | 设备 |\n| --- | --- |\n| 1 | 交换机 |\n\n表：第二张表\n\n| 序号 | 设备 |\n| --- | --- |\n| 1 | 路由器 |' },
    ]);
    const numbering = numberCaptions(blocks);
    expect(numbering.tables.map((t) => t.label)).toEqual(['表 1-1', '表 1-2']);
    expect(numbering.tables.map((t) => t.text)).toEqual(['', '第二张表']);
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
    const tblWidth = /<w:tblW w:type="dxa" w:w="(\d+)"\/>/.exec(xml.split('<w:tbl>')[1] ?? '');
    expect(tblWidth?.[1]).toBe('8669');
  });
});

describe('图目录 / 表目录', () => {
  it('按正文顺序列条目，页码是 PAGEREF 域（不是 TOC 域）', async () => {
    const { xml } = await compile(THREE_CHAPTERS.concat([
      { title: '实施计划', markdown: '表：进度表\n\n| 阶段 | 时间 |\n| --- | --- |\n| 一 | 1 月 |' },
    ]));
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
    // PAGEREF 指向题注的 bookmark；点线靠右制表位 + dot leader。
    expect(xml).toContain('PAGEREF _fig_1_1');
    expect(xml).toContain('<w:tab w:val="right" w:pos="8669" w:leader="dot"/>');
    expect(xml).toContain('<w:tab/>');
    // 不用 TOC 域：WPS 打开不需要「更新域」。
    expect(xml).not.toContain('TOC \\o');
  });

  it('没有图/表就不输出这两个清单', async () => {
    const { xml } = await compile([{ title: '实施计划', markdown: '正文。' }]);
    expect(xml).not.toContain('图目录');
    expect(xml).not.toContain('表目录');
  });
});
