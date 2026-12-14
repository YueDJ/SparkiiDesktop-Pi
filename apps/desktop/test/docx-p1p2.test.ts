/**
 * 逐页审计 P1 剩余七项 + P2 八条 —— 成品 DOCX 断言（2026-12-15）。
 *
 * 每条都给出「改前数值 → 改后契约」：
 *  - P1-1 `###` 缺 `##` 的稿子上提为 Heading2（14pt），不再与正文同为 12pt；
 *  - P1-2 表题缺标题时用所在小节标题兜底，表题永远不只印编号；
 *  - P1-4 表 9-1 短词列宽下限（≤8 汉字整词不劈开）；
 *  - P1-5 表注/来源灰 6B7280（白底 4.83:1 ≥ 4.5:1）；
 *  - P1-8 半角双引号 → 中文弯引号；
 *  - P1-10 页眉下框线 0.5pt（sz 4，旧 0.75pt sz 6）；
 *  - P1-11 3 节：封面无页眉页脚 / 目录罗马独立序列 / 正文 decimal 从 1；
 *  - P2-1 单元格上下内边距 40 twip（>0）；
 *  - P2-2 「。 」+ 空格清掉（中文句无多余空格）；
 *  - P2-3 单破折号分级：连接号 `-` / 时间区间「至」，真破折号 `——` 保留；
 *  - P2-4 报价表空金额列显式 `________` 占位 + 进待替换清单；
 *  - P2-7 目录一级加粗、每级缩进 480 twip、图目录排除素材占位；
 *  - P2-8 封面统一「采购编号」+ 术语一致性检查。
 */
import { describe, it, expect } from 'vitest';
import { compileDocx, TABLE_CELL_VERTICAL_MARGIN_DXA } from '../electron/main/security/docx-compile-service.js';
import { columnWidths, TABLE_CELL_MARGIN_DXA } from '../electron/main/security/docx-compile-service.js';
import { BODY_WIDTH_TWIP } from '../shared/docx-metrics.js';
import { normalizeTypography } from '../shared/manuscript/typography.js';
import { bodyDisplayPage } from '../shared/manuscript/toc-pages.js';
import {
  manuscriptHealthFindings,
  termConsistencyFindings,
  tableCaptionFindings,
  typographyFindings,
} from '../agents/bid-writing/surface/manuscript-health.js';
import { zipNames, zipText } from './zip-entry.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nYQAAAABJRU5ErkJggg==',
  'base64',
);

const SECTIONS = [
  {
    title: '响应函及报价表',
    number: 1,
    markdown: [
      '### 1.1 联系信息与报价',
      '',
      '根据"常州项目"公告，正文如下。',
      '',
      '**一、报价原则。** 报价为全费用包干价。',
      '',
      '表：磋商报价一览表',
      '| 序号 | 费用项目 | 不含税金额（元） | 税率 | 含税金额（元） |',
      '| --- | --- | --- | --- | --- |',
      '| 1 | 设备及安装 |  |  |  |',
      '| 2 | 运维服务 |  |  |  |',
      '',
      '| 项目 | 内容 |',
      '| --- | --- |',
      '| 联系人 | 张三 |',
      '',
      '![素材占位图](figures/pending-license.png)',
      '',
      '![硬件设备](figures/hardware.png)',
    ].join('\n'),
  },
  {
    title: '技术方案',
    number: 2,
    markdown: [
      '### 2.1 流程说明',
      '',
      '服务时间 8:00—18:00，流程"受理—派单—处置"。',
      '',
      '解释性破折号保留——这里是一句说明。',
      '',
      '| 序号 | 商务条款 | 我方响应 | 偏离说明 |',
      '| --- | --- | --- | --- |',
      '| 1 | 设备产权与移交 | 按合同约定办理 | 无偏离 |',
      '| 2 | 保密与信息安全 | 签署保密承诺 | 无偏离 |',
      '| 3 | 税费与发票 | 开具增值税发票 | 无偏离 |',
      '',
      '![系统架构](figures/arch.png)',
    ].join('\n'),
  },
];

const IMAGES = [
  { ref: 'figures/pending-license.png', data: PNG, kind: 'pending' as const },
  { ref: 'figures/hardware.png', data: PNG },
  { ref: 'figures/arch.png', data: PNG },
];

async function compile(options: Parameters<typeof compileDocx>[5] = {}) {
  const r = await compileDocx(SECTIONS, IMAGES, '常州项目投标文件', undefined, { projectCode: 'CT-SC-2026466' }, options);
  expect(r.ok).toBe(true);
  return { r, xml: zipText(r.docx!, 'word/document.xml'), bytes: r.docx! };
}

const paragraphs = (xml: string): string[] => [...xml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)].map((m) => m[0]);
const textOf = (p: string): string => [...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('');

describe('P1 剩余七项', () => {
  it('P1-1 只有 ### 的稿子上提到 Heading2（14pt），不再与正文同号', async () => {
    const { xml } = await compile();
    const heading = paragraphs(xml).find((p) => p.includes('w:val="Heading2"') && textOf(p).includes('1.1 联系信息与报价'));
    expect(heading).toBeTruthy();
    expect(paragraphs(xml).some((p) => p.includes('w:val="Heading3"'))).toBe(false);
  });

  it('P1-2 表题缺标题用所在小节标题兜底：表 1-1 / 1-2 都有标题文字', async () => {
    const { xml } = await compile();
    const texts = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
    expect(texts.find((t) => t.startsWith('表 1-1 '))).toBe('表 1-1 磋商报价一览表');
    expect(texts.find((t) => t.startsWith('表 1-2 '))).toBe('表 1-2 联系信息与报价');
  });

  it('P1-4 表 9-1 短词列宽下限：设备产权与移交/保密与信息安全/税费与发票不再词内断行', () => {
    const widths = columnWidths(
      ['序号', '商务条款', '我方响应', '偏离说明'],
      [
        ['1', '设备产权与移交', '按合同约定办理', '无偏离'],
        ['2', '保密与信息安全', '签署保密承诺', '无偏离'],
        ['3', '税费与发票', '开具增值税发票', '无偏离'],
      ],
      BODY_WIDTH_TWIP,
    );
    const inner = widths[1] - TABLE_CELL_MARGIN_DXA * 2;
    // 每字 210 twip：7 个汉字（14 个单位）要 14*105=1470 twip 才不折断。
    expect(inner).toBeGreaterThanOrEqual(7 * 210);
    expect(widths.reduce((a, b) => a + b, 0)).toBe(BODY_WIDTH_TWIP);
  });

  it('P1-5 表注/来源灰 6B7280：白底对比度 ≥ 4.5:1（旧 8A8F98=3.25:1）', async () => {
    const { xml } = await compile();
    expect(xml).toContain('w:color w:val="6B7280"');
    expect(xml).not.toContain('8A8F98');
    const lum = (hex: string) => {
      const n = Number.parseInt(hex, 16);
      const channels = [n >> 16, (n >> 8) & 255, n & 255].map((value) => {
        const v = value / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const contrast = (lum('FFFFFF') + 0.05) / (lum('6B7280') + 0.05);
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  });

  it('P1-8 半角双引号 → 中文弯引号（成品文本无半角 "）', async () => {
    const { xml } = await compile();
    const all = paragraphs(xml).map(textOf).join('\n');
    expect(all).toContain('“常州项目”');
    expect(all).not.toContain('"');
  });

  it('P1-10 页眉下框线 0.5pt（sz 4），不再是 0.75pt（sz 6）', async () => {
    const { bytes } = await compile();
    const headerNames = zipNames(bytes).filter((name) => /^word\/header\d+\.xml$/.test(name));
    const header = headerNames.map((name) => zipText(bytes, name)).find((part) => part.includes('常州项目投标文件'));
    expect(header).toBeDefined();
    expect(header).toContain('w:sz="4"');
    expect(header).not.toContain('w:sz="6"');
  });

  it('P1-11 三节：封面无页眉页脚 / 目录罗马 / 正文 decimal 从 1；页码换算扣前制页', async () => {
    const { xml, bytes } = await compile({ deliverable: true, measuring: true });
    expect((xml.match(/<w:sectPr/g) ?? []).length).toBe(3);
    expect(xml).toContain('<w:pgNumType w:start="1" w:fmt="lowerRoman"/>');
    expect(xml).toContain('<w:pgNumType w:start="1" w:fmt="decimal"/>');
    expect(xml).not.toContain('<w:titlePg/>');
    expect(bodyDisplayPage(6, 6)).toBe(1);
    expect(bodyDisplayPage(8, 6)).toBe(3);
    // 封面节不带 PAGE 域的 footer；目录节 + 正文节各有带 PAGE 的 footer（共 3 份）。
    const footerNames = zipNames(bytes).filter((name) => /^word\/footer\d+\.xml$/.test(name));
    const pageFooters = footerNames.map((name) => zipText(bytes, name)).filter((part) => part.includes('PAGE'));
    expect(footerNames.length).toBeGreaterThanOrEqual(3);
    expect(pageFooters.length).toBe(2);
  });
});

describe('P2 八条（除图表项，见 figure-quality-geometry / figure-gray-encoding）', () => {
  it('P2-1 单元格上下内边距 40 twip > 0', async () => {
    const { xml } = await compile();
    expect(TABLE_CELL_VERTICAL_MARGIN_DXA).toBeGreaterThan(0);
    expect(xml).toContain(`<w:top w:type="dxa" w:w="${TABLE_CELL_VERTICAL_MARGIN_DXA}"/>`);
    expect(xml).toContain(`<w:bottom w:type="dxa" w:w="${TABLE_CELL_VERTICAL_MARGIN_DXA}"/>`);
  });

  it('P2-2 句末「。 」+空格 清掉（含加粗小标题后的空格）', () => {
    expect(normalizeTypography('**一、报价原则。** 报价为全费用包干价。')).toBe('**一、报价原则。**报价为全费用包干价。');
    expect(normalizeTypography('第一句。 第二句。')).toBe('第一句。第二句。');
  });

  it('P2-3 破折号分级：连接号 - / 时间 至 / 单元格式破折号→无；—— 保留', () => {
    expect(normalizeTypography('服务时间 8:00—18:00')).toBe('服务时间 8:00 至 18:00');
    expect(normalizeTypography('"受理—派单—处置"')).toBe('“受理-派单-处置”');
    expect(normalizeTypography('解释性破折号——保留')).toBe('解释性破折号——保留');
    expect(normalizeTypography('—')).toBe('无');
  });

  it('P2-4 报价表空金额/税率列 → 显式 ________ 占位（右对齐）+ 进待替换清单', async () => {
    const { r, xml } = await compile();
    expect(r.ok).toBe(true);
    const cells = paragraphs(xml).filter((p) => textOf(p) === '________');
    expect(cells.length).toBeGreaterThanOrEqual(6);
    expect(cells.every((p) => p.includes('<w:jc w:val="right"/>'))).toBe(true);
    const pending = (r.materials ?? []).filter((item) => item.code === 'TABLE_PLACEHOLDER');
    expect(pending).toHaveLength(1);
    expect(pending[0].label).toContain('表 1-1 磋商报价一览表');
    expect(pending[0].label).toContain('不含税金额/税率/含税金额');
  });

  it('P2-7 目录：一级加粗、二级缩进 480、图目录只列真图（素材占位不进）', async () => {
    const { xml } = await compile();
    const tocLines = paragraphs(xml).filter((p) => p.includes('lead') && p.includes('dot'));
    expect(tocLines.length).toBeGreaterThan(0);
    const h1Line = tocLines.find((p) => textOf(p).includes('第 1 章 响应函及报价表'));
    expect(h1Line).toBeTruthy();
    expect(h1Line!).toContain('<w:b/>');
    const h2Line = tocLines.find((p) => textOf(p).includes('1.1 联系信息与报价'));
    expect(h2Line).toBeTruthy();
    expect(h2Line!).toContain('<w:ind w:left="480"');
    expect(h2Line!).not.toContain('<w:b/>');
    // 图目录行（同一条目里带点线）：素材占位图不进，真图进。
    const figureToc = tocLines.map(textOf).join('\n');
    expect(figureToc).toContain('图 2-1 系统架构');
    expect(figureToc).not.toContain('素材');
    expect(figureToc).not.toContain('图 1-1');
  });

  it('P2-8 封面统一「采购编号」，全文不出现「招标编号」', async () => {
    const { xml } = await compile();
    expect(xml).toContain('采购编号：CT-SC-2026466');
    expect(xml).not.toContain('招标编号');
  });

  it('P2-8 术语一致性检查：同时出现 招标编号 / 采购编号 → finding', () => {
    const findings = termConsistencyFindings([
      { title: '响应函', markdown: '招标编号：A-1\n本项目的采购编号为 B-2。' },
    ]);
    expect(findings.map((f) => f.code)).toContain('TERM_INCONSISTENT');
    // 全篇只用一种称呼 → 不报。
    expect(termConsistencyFindings([{ title: '响应函', markdown: '采购编号：B-2' }])).toEqual([]);
  });

  it('P1-2 / P1-8 / P2-3 进体检：表题缺失、半角引号、单破折号各报一条', () => {
    const chapter = {
      title: '技术方案',
      markdown: '| 序号 | 设备 |\n| --- | --- |\n| 1 | 交换机 |\n\n"引号"与 A—B。',
    };
    expect(tableCaptionFindings(chapter).map((f) => f.code)).toEqual(['TABLE_CAPTION_MISSING']);
    expect(typographyFindings(chapter).map((f) => f.code)).toEqual(['TYPOGRAPHY']);
    const all = manuscriptHealthFindings([chapter]).map((f) => f.code);
    expect(all).toEqual(expect.arrayContaining(['TABLE_CAPTION_MISSING', 'TYPOGRAPHY']));
  });
});
