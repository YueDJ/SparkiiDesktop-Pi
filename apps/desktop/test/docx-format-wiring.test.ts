/**
 * 招标格式要求 → 导出 profile 的接线回归。
 *
 * 钉住四件事：
 *  1. 有 `kind:'format'` 要求时，字体/字号/行距/页边距/题注位置真的进了 docx；
 *  2. 没要求（或没有文件）时回落默认中文投标格式，摘要也这么说；
 *  3. 识别不了的要求进 `unresolved` + 一条 warning，**不猜**；
 *  4. 页边距变了版心跟着变：`w:pgMar` / `w:tblW` / 图宽三者自洽，不压右页边距。
 */
import { describe, it, expect } from 'vitest';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { DEFAULT_BID_PROFILE, bodyWidthTwipOf } from '../electron/main/security/docx-format-profile.js';
import { resolveCompileProfile } from '../electron/main/security/docx-compile-profile.js';
import { BODY_WIDTH_PX } from '../shared/docx-metrics.js';
import { tableIndexWith, tableWith } from './docx-xml.js';
import { zipNames, zipText } from './zip-entry.js';

/** 2.5cm / 3cm 换算成 twip（四舍五入）。 */
const TOP_BOTTOM = Math.round(2.5 * 566.929); // 1417
const LEFT_RIGHT = Math.round(3 * 566.929); // 1701
/** A4 页宽 11906 − 300 边距 − 0 装订线。 */
const BODY_A = 11906 - LEFT_RIGHT * 2; // 8504

const PROJECT_A = {
  version: 1,
  source: { file: 'input/招标文件.md', importedAt: 0 },
  items: [
    { id: 'F-001', kind: 'format', text: '正文仿宋_GB2312 小四，固定行距 22 磅', chapterId: '', owner: '', status: 'uncovered', evidence: '', note: '' },
    { id: 'F-002', kind: 'format', text: '页边距：上下边距 2.5cm，左右 3cm', chapterId: '', owner: '', status: 'uncovered', evidence: '', note: '' },
    { id: 'F-003', kind: 'format', text: '表题在表格上方', chapterId: '', owner: '', status: 'uncovered', evidence: '', note: '' },
  ],
};

const readerOf = (content: string | undefined) => async () => content;

const PNG = (() => {
  const png = Buffer.alloc(33);
  png.set(Buffer.from('89504e470d0a1a0a', 'hex'), 0);
  png.writeUInt32BE(13, 8);
  png.set(Buffer.from('IHDR', 'ascii'), 12);
  png.writeUInt32BE(1803, 16);
  png.writeUInt32BE(1573, 20);
  return png;
})();

async function compileWith(profile = DEFAULT_BID_PROFILE, markdown: string, withImage = false) {
  const r = await compileDocx(
    [{ title: '技术方案', markdown }],
    withImage ? [{ ref: 'figures/arch.png', data: PNG }] : [],
    '智慧园区投标文件',
    profile,
  );
  expect(r.ok).toBe(true);
  const bytes = r.docx!;
  return { bytes, document: zipText(bytes, 'word/document.xml'), names: zipNames(bytes) };
}

describe('resolveCompileProfile：招标要求 → profile', () => {
  it('A 项目：字体/字号/行距/页边距/题注位置全部生效', async () => {
    const resolved = await resolveCompileProfile(readerOf(JSON.stringify(PROJECT_A)));
    expect(resolved.profile.font.eastAsia).toBe('仿宋');
    expect(resolved.profile.bodySizeHalfPt).toBe(24);
    expect(resolved.profile.line).toBe(440);
    expect(resolved.profile.lineRule).toBe('exact');
    expect(resolved.profile.margins.top).toBe(TOP_BOTTOM);
    expect(resolved.profile.margins.bottom).toBe(TOP_BOTTOM);
    expect(resolved.profile.margins.left).toBe(LEFT_RIGHT);
    expect(resolved.profile.margins.right).toBe(LEFT_RIGHT);
    expect(resolved.profile.captionPlacement.table).toBe('above');
    // 三条都识别到了：没有 unresolved，也就没有「请人工核对」的告警。
    expect(resolved.summary.unresolved).toEqual([]);
    expect(resolved.warnings).toEqual([]);
    expect(resolved.summary.requirementCount).toBe(3);
    expect(resolved.summary.fromRequirements).toBe(true);
    // 摘要说的是**落到文件的真实值**。
    expect(resolved.summary.line).toContain('本次导出格式：');
    expect(resolved.summary.line).toContain('仿宋小四');
    expect(resolved.summary.line).toContain('固定 22 磅行距');
    expect(resolved.summary.line).toContain('左边距 3.00cm');
    expect(resolved.summary.line).toContain('来源：招标要求 3 条');
    // 逐条对照：字体/行距/边距各落到自己的设置上。
    const settingsOf = (id: number) => resolved.summary.bindings[id]!.settings.join('；');
    expect(settingsOf(0)).toContain('正文字体 仿宋');
    expect(settingsOf(0)).toContain('行距 固定 22 磅行距');
    expect(settingsOf(1)).toContain('上边距 2.50cm');
    expect(settingsOf(1)).toContain('左边距 3.00cm');
    // 「表题在表格上方」与默认一致：识别了，但没有改动。
    expect(resolved.summary.bindings[2]!.settings).toEqual([]);
  });

  it('没有 format 要求：摘要说「默认中文投标格式」，profile 就是默认值', async () => {
    const onlyScoring = {
      version: 1,
      items: [
        { kind: 'scoring', text: '技术方案满分 60 分' },
        { kind: 'qualification', text: '具备电子与智能化二级资质' },
      ],
    };
    const resolved = await resolveCompileProfile(readerOf(JSON.stringify(onlyScoring)));
    expect(resolved.profile).toMatchObject(DEFAULT_BID_PROFILE);
    expect(resolved.summary.line).toBe('本次导出格式：默认中文投标格式');
    expect(resolved.summary.bindings).toEqual([]);
    expect(resolved.summary.requirementCount).toBe(0);
    expect(resolved.warnings).toEqual([]);
  });

  it('没有 requirements.json（读不到）：默认格式，不报错', async () => {
    const resolved = await resolveCompileProfile(readerOf(undefined));
    expect(resolved.profile).toMatchObject(DEFAULT_BID_PROFILE);
    expect(resolved.summary.line).toBe('本次导出格式：默认中文投标格式');
    expect(resolved.summary.fromRequirements).toBe(false);
    expect(resolved.warnings).toEqual([]);
  });

  it('文件坏了（JSON 不合法）：用默认，但必须告警，不静默', async () => {
    const resolved = await resolveCompileProfile(readerOf('{ "items": ['));
    expect(resolved.profile).toMatchObject(DEFAULT_BID_PROFILE);
    expect(resolved.summary.line).toBe('本次导出格式：默认中文投标格式');
    expect(resolved.warnings[0]).toContain('无法解析');
  });

  it('识别不了的要求：进 warnings，bindings 里标成没识别', async () => {
    const withUnknown = {
      version: 1,
      items: [
        { kind: 'format', text: '正文宋体小四' },
        { kind: 'format', text: '页码用罗马数字编排' },
      ],
    };
    const resolved = await resolveCompileProfile(readerOf(JSON.stringify(withUnknown)));
    expect(resolved.summary.unresolved).toEqual(['页码用罗马数字编排']);
    expect(resolved.warnings).toEqual([
      '有 1 条格式要求没识别，请人工核对：「页码用罗马数字编排」',
    ]);
    // 识别不了的那条没有任何「落到设置」的绑定（不猜），摘要仍说来源 2 条。
    expect(resolved.summary.bindings[1]!.settings).toEqual([]);
    expect(resolved.summary.line).toContain('来源：招标要求 2 条');
  });

  it('正文字号：四号 → sz=28（A 的「小四」与默认一致，字号变化靠这条钉住）', async () => {
    const { profile } = await resolveCompileProfile(
      readerOf(JSON.stringify({ version: 1, items: [{ kind: 'format', text: '正文使用四号字体' }] })),
    );
    expect(profile.bodySizeHalfPt).toBe(28);
    const { bytes, document } = await compileWith(profile, '系统分三层。');
    // 字号落在 docDefaults（styles.xml）上，段落 run 继承它；首行缩进 2 字符跟着字号算
    // （四号 14pt → 2×14pt×20 = 560 twip），两者必须同步。
    expect(zipText(bytes, 'word/styles.xml')).toContain('<w:sz w:val="28"/>');
    expect(document).toContain('w:firstLine="560"');
  });

  it('页边距改了：版心从 profile 推出来，与默认常量对得上', async () => {
    const resolved = await resolveCompileProfile(readerOf(JSON.stringify(PROJECT_A)));
    expect(bodyWidthTwipOf(resolved.profile)).toBe(BODY_A);
    // 默认 profile 算出来必须还是 shared/docx-metrics 的 8669。
    expect(bodyWidthTwipOf(DEFAULT_BID_PROFILE)).toBe(8669);
  });
});

describe('compileDocx(profile)：边距变了，表宽/图宽一起变', () => {
  it('A 项目：pgMar / tblW / 图宽三者自洽，不压右页边距', async () => {
    const { profile } = await resolveCompileProfile(readerOf(JSON.stringify(PROJECT_A)));
    const { document } = await compileWith(
      profile,
      ['| 层次 | 组件 |', '| --- | --- |', '| 应用层 | 门户 |'].join('\n') + '\n\n![](figures/arch.png)',
      true,
    );
    // 1) 页边距真的写进了 sectPr。
    expect(document).toContain(
      `<w:pgMar w:top="${TOP_BOTTOM}" w:right="${LEFT_RIGHT}" w:bottom="${TOP_BOTTOM}" w:left="${LEFT_RIGHT}"`,
    );
    // 2) 表宽跟着版心变（8504，不是默认 8669），列宽之和等于表宽。
    //    封面的占位框也是表格（P0-2），按内容挑正文那张。
    const table = tableWith(document, '应用层');
    expect(table).toContain(`<w:tblW w:type="dxa" w:w="${BODY_A}"/>`);
    const gridCols = [...table.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(gridCols.reduce((a, b) => a + b, 0)).toBe(BODY_A);
    // 3) 图宽缩到新版心内：floor(8504 / 15) = 566px（默认 577px 会压边 0.03cm）。
    const figurePx = Math.floor(BODY_A / 15);
    expect(figurePx).toBe(566);
    expect(figurePx * 15).toBeLessThanOrEqual(BODY_A);
    expect(document).toContain(`<wp:extent cx="${figurePx * 9525}"`);
    // 4) 版心 = 页宽 − 左右边距（没有装订线），余量 8504 − 566*15 = 14 twip。
    expect(BODY_A - figurePx * 15).toBe(14);
  });

  it('默认 profile：表宽/图宽与今天一致（8669 / 577px）', async () => {
    const { document } = await compileWith(
      DEFAULT_BID_PROFILE,
      ['| 层次 | 组件 |', '| --- | --- |', '| 应用层 | 门户 |'].join('\n') + '\n\n![](figures/arch.png)',
      true,
    );
    expect(document).toContain('<w:tblW w:type="dxa" w:w="8669"/>');
    expect(document).toContain(`<wp:extent cx="${BODY_WIDTH_PX * 9525}"`);
  });

  it('题注位置：默认表题在表上，要求「表题在表下」时句序倒过来', async () => {
    const markdown = ['表：设备清单', '', '| 序号 | 设备 |', '| --- | --- |', '| 1 | 交换机 |'].join('\n');
    const above = await compileWith(DEFAULT_BID_PROFILE, markdown);
    // 封面占位框也是表格（P0-2）：按内容挑正文那张表的位置。
    expect(above.document.lastIndexOf('设备清单')).toBeLessThan(tableIndexWith(above.document, '设备'));

    const belowRequirements = {
      version: 1,
      items: [{ kind: 'format', text: '表题置于表格下方' }],
    };
    const { profile } = await resolveCompileProfile(readerOf(JSON.stringify(belowRequirements)));
    expect(profile.captionPlacement.table).toBe('below');
    const below = await compileWith(profile, markdown);
    expect(below.document.lastIndexOf('设备清单')).toBeGreaterThan(tableIndexWith(below.document, '设备'));
  });

  it('页码分节：封面不计、正文从第 1 页开始；不印「共 Y 页」（P1-11 新契约）', async () => {
    const { profile } = await resolveCompileProfile(
      readerOf(JSON.stringify({ version: 1, items: [{ kind: 'format', text: '封面不计页码，正文从第 1 页开始' }] })),
    );
    expect(profile.pageNumbering.countCover).toBe(false);
    const { bytes, document, names } = await compileWith(profile, '正文。');
    // 正文节显式 start=1（从 1 重新编号），不再用 start=0 把封面/目录混在同一条序列里。
    expect(document).toContain('<w:pgNumType w:start="1" w:fmt="decimal"/>');
    const footerName = names.find((n) => /^word\/footer\d+\.xml$/.test(n) && zipText(bytes, n).includes('第 '))!;
    const footer = zipText(bytes, footerName);
    expect(footer).toContain('第 ');
    expect(footer).not.toContain('共 ');
  });
});
