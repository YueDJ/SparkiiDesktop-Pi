/**
 * P0 成品化四条 + 目录静态页码（2026-12-14 逐页审计的修法）— DOCX 结构回归。
 *
 * 钉住五件事：
 *  1. P0-1 目录页码：导出期算出来的**静态数字**（不是 PAGEREF 域）；缺页码 ⇒ 闸门拦；
 *  2. P0-2 封面五处 `pending:` 字面量 → 虚线占位框；成品文本里 `pending:` = 0 处；
 *  3. P0-3 一级标题印章号（`第 3 章 …`），目录行同源，正文「见第 N 章」因此有指向；
 *  4. P0-4 未完成态三类（裸 pending: / 目录页码空 / 空章）与 `FIGURE_UNRESOLVED` 同一套闸门；
 *  5. 素材占位图允许导出，但必须给「共 N 处素材待人工替换」清单（占位图 + 封面字段）。
 */
import { describe, it, expect } from 'vitest';
import {
  compileDocx,
  type CompileImage,
  type CompileSection,
} from '../electron/main/security/docx-compile-service.js';
import { chapterHeadingText, chapterNumberOf } from '../shared/manuscript/heading-text.js';
import { findTocPages, normalizeMatchText } from '../shared/manuscript/toc-pages.js';
import { zipText } from './zip-entry.js';

/** 1x1 PNG（够用：图显示宽按 IHDR 算）。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nYQAAAABJRU5ErkJggg==',
  'base64',
);

const SECTIONS: CompileSection[] = [
  { title: '响应函及报价表', number: 1, markdown: '我方响应如下。\n\n| 项目 | 金额 |\n| --- | --- |\n| 合计 | 1 |' },
  { title: '技术方案', number: 2, markdown: '## 总体架构\n\n架构如 {{fig:arch}} 所示。\n\n![系统总体架构](figures/arch.png)' },
  { title: '售后服务', number: 3, markdown: '见第 2 章的技术方案。\n\n![营业执照](figures/pending-license.png)' },
];

const IMAGES: CompileImage[] = [
  { ref: 'figures/arch.png', data: PNG },
  { ref: 'figures/pending-license.png', data: PNG, kind: 'pending' },
];

/** 导出链路量出来的页码（bookmark → 页）。 */
const PAGES = new Map<string, number>([
  // 4 条标题（含二级「总体架构」）：第 3 章的一级标题是 _toc_4。
  ['_toc_1', 6], ['_toc_2', 7], ['_toc_3', 8], ['_toc_4', 9],
  ['_fig_2_1', 8], ['_fig_3_1', 9],
  ['_tab_1_1', 6],
]);

async function compile(options: Parameters<typeof compileDocx>[5] = {}, sections = SECTIONS, images = IMAGES) {
  const r = await compileDocx(sections, images, '常州信息职业技术大学净水服务项目', undefined, {}, options);
  return { r, xml: r.docx ? zipText(r.docx, 'word/document.xml') : '' };
}

describe('P0-1 目录页码是算出来的静态数字', () => {
  it('交付编译：每条目录行都带页码，且不含任何 PAGEREF 域', async () => {
    const { r, xml } = await compile({ deliverable: true, tocPages: PAGES });
    expect(r.ok).toBe(true);
    expect(xml).not.toContain('PAGEREF');
    // 标题 / 图目录 / 表目录三条清单都要有数：抽查三个 bookmark 对应的行。
    const lineOf = (needle: string) => {
      const at = xml.indexOf(needle);
      expect(at, needle).toBeGreaterThan(-1);
      return xml.slice(xml.lastIndexOf('<w:p>', at), xml.indexOf('</w:p>', at));
    };
    expect(lineOf('第 2 章 技术方案')).toContain('>7</w:t>');
    expect(lineOf('图 2-1 系统总体架构')).toContain('>8</w:t>');
    expect(lineOf('表 1-1')).toContain('>6</w:t>');
  });

  it('缺一条页码 ⇒ 导出被拦，清单点名那一条（与缺图同一套闸门）', async () => {
    const missing = new Map(PAGES);
    missing.delete('_toc_2');
    const { r } = await compile({ deliverable: true, tocPages: missing });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('INCOMPLETE_STATE');
    expect(r.items?.filter((item) => item.code === 'TOC_UNRESOLVED').map((item) => item.label))
      .toEqual(['第 2 章 技术方案']);
  });

  it('完全没量到页码（没传 tocPages）也不许当成「目录已就绪」', async () => {
    const { r } = await compile({ deliverable: true });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('INCOMPLETE_STATE');
    expect(r.items?.[0].code).toBe('TOC_UNRESOLVED');
  });

  it('测量轮（第一次编译）允许留空：它只用来转 PDF 量页', async () => {
    const { r } = await compile({ deliverable: true, measuring: true });
    expect(r.ok).toBe(true);
    expect(r.tocTargets?.length).toBeGreaterThan(0);
  });
});

describe('P0-2 封面不再印 pending: 字面量', () => {
  it('五个封面要素变成虚线占位框，成品文本 pending: = 0 处', async () => {
    const { r, xml } = await compile({ deliverable: true, tocPages: PAGES });
    expect(r.ok).toBe(true);
    expect(xml).not.toContain('pending:');
    for (const label of ['正本或副本', '文件类型（技术标 / 商务标）', '招标编号', '投标人全称（盖章）', '投标日期']) {
      expect(xml).toContain(`此处填写：${label}`);
    }
    // 它们进「待人工替换」清单（封面字段 5 处）。
    const cover = (r.materials ?? []).filter((item) => item.code === 'COVER_FIELD');
    expect(cover).toHaveLength(5);
  });
});

describe('P0-3 一级标题印章号', () => {
  it('H1 与目录行都写「第 N 章 标题」；正文里的「见第 2 章」因此指向真实编号', async () => {
    const { xml } = await compile({ deliverable: true, tocPages: PAGES });
    for (const heading of ['第 1 章 响应函及报价表', '第 2 章 技术方案', '第 3 章 售后服务']) {
      expect(xml).toContain(`>${heading}</w:t>`);
    }
    expect(xml).toContain('见第 2 章的技术方案');
  });

  it('已经带章号的标题不重复加前缀（中文数字也认）', () => {
    expect(chapterHeadingText(3, '供应商资格与资信证明')).toBe('第 3 章 供应商资格与资信证明');
    expect(chapterHeadingText(3, '第三章 供应商资格')).toBe('第三章 供应商资格');
    expect(chapterHeadingText(3, '第 3 章 供应商资格')).toBe('第 3 章 供应商资格');
    expect(chapterNumberOf('第 3 章 供应商资格')).toBe(3);
    expect(chapterNumberOf('第三章 供应商资格')).toBe(3);
    expect(chapterNumberOf('供应商资格')).toBe(null);
  });
});

describe('P0-4 未完成态闸门（三类，同一套返回值形状）', () => {
  it('① 裸 pending: 字面量 → 拦', async () => {
    const sections = SECTIONS.filter((s) => s.number !== 3).concat([
      { title: '售后服务', number: 3, markdown: '资质见 pending:营业执照。' },
    ]);
    const { r } = await compile({ deliverable: true, tocPages: PAGES }, sections);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('INCOMPLETE_STATE');
    expect(r.items?.map((item) => item.code)).toContain('PENDING_LITERAL');
  });

  it('③ 空章节（只有标题）→ 拦；界面上跳过的空章也一并点名', async () => {
    const sections = SECTIONS.concat([{ title: '项目理解', number: 4, markdown: '' }]);
    const { r } = await compile({ deliverable: true, tocPages: PAGES }, sections);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('INCOMPLETE_STATE');
    const empty = (r.items ?? []).filter((item) => item.code === 'EMPTY_CHAPTER');
    expect(empty.map((item) => item.label)).toContain('第 4 章 项目理解');

    const skipped = await compile(
      { deliverable: true, tocPages: PAGES, emptyChapters: ['第 5 章 类似业绩'] },
      SECTIONS,
    );
    expect(skipped.r.ok).toBe(false);
    expect((skipped.r.items ?? []).map((item) => item.label)).toContain('第 5 章 类似业绩');
  });

  it('三类都在时一次列全（不一次只报一类）', async () => {
    const sections = [
      { title: '响应函', number: 1, markdown: '正文一句。' },
      { title: '技术方案', number: 2, markdown: '见 pending:待补截图。' },
      { title: '空章', number: 3, markdown: '' },
    ];
    const { r } = await compile({ deliverable: true }, sections, []);
    expect(r.ok).toBe(false);
    const codes = new Set((r.items ?? []).map((item) => item.code));
    expect([...codes].sort()).toEqual(['EMPTY_CHAPTER', 'PENDING_LITERAL', 'TOC_UNRESOLVED']);
  });

  it('素材占位图允许导出，但清单必须点名（共 N 处素材待人工替换）', async () => {
    const { r } = await compile({ deliverable: true, tocPages: PAGES });
    expect(r.ok).toBe(true);
    const figures = (r.materials ?? []).filter((item) => item.code === 'FIGURE_PLACEHOLDER');
    expect(figures).toHaveLength(1);
    expect(figures[0].label).toBe('营业执照');
    expect(figures[0].where).toBe('第 3 章 售后服务');
  });

  it('草稿编译（测试/预览）不开闸门：产出一份能看的稿子', async () => {
    const { r } = await compile({});
    expect(r.ok).toBe(true);
    expect(r.materials?.length).toBe(6);
  });
});

describe('目录页码定位（P0-1 的纯函数部分）', () => {
  const pages = [
    ['常州信息职业技术大学净水服务项目'],
    ['目录', '第 1 章 响应函及报价表......6', '第 2 章 技术方案......7', '图 2-1 系统总体架构......7'],
    ['第 1 章 响应函及报价表', '我方响应如下。'],
    ['第 2 章 技术方案', '总体架构', '架构如 图 2-1 所示。'],
    ['图 2-1 系统总体架构', '第 3 章 售后服务'],
  ];

  it('跳过目录页，按文档顺序定位（正文里的「如图 X 所示」不抢图题的页）', () => {
    const match = findTocPages([
      { key: '_toc_1', text: '第 1 章 响应函及报价表' },
      { key: '_toc_2', text: '第 2 章 技术方案' },
      { key: '_fig_2_1', text: '图 2-1 系统总体架构' },
      { key: '_toc_3', text: '第 3 章 售后服务' },
    ], pages);
    expect(match.bodyStartPage).toBe(3);
    expect(Object.fromEntries(match.pages)).toEqual({
      _toc_1: 3,
      _toc_2: 4,
      _fig_2_1: 5,
      _toc_3: 5,
    });
    expect(match.missing).toEqual([]);
  });

  it('找不到的条目进 missing（导出闸门据此列清单）', () => {
    const match = findTocPages([{ key: '_toc_9', text: '第 9 章 不存在' }], pages);
    expect(match.missing).toEqual([{ key: '_toc_9', text: '第 9 章 不存在' }]);
    expect(match.pages.size).toBe(0);
  });

  it('归一化去掉空格/行内标记，连字符统一（标题与 PDF 文字不必逐字节相同）', () => {
    expect(normalizeMatchText('图 2‑1  系统*总体*架构')).toBe('图2-1系统总体架构');
  });
});
