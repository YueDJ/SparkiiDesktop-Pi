/**
 * 表格视觉规范（《标书成品视觉规范》C 节）— DOCX XML 回归。
 *
 * 钉住六件事：
 *  1. C1 线型分级：全框 1pt / 表头下线 1pt / 内部 0.5pt，全黑（不再 0.5pt 灰线）；
 *  2. C2 表头底纹只留极浅一档 F7F7F7（不是 F2F2F2），三线表无底纹；
 *  3. C3 表内与题注单倍行距（line 240），不再继承正文 1.5 倍；
 *  4. C5 每行 cantSplit（一行不许被劈成两页）；
 *  5. C4 数字列右对齐兜底（≥80% 单元格是数字形态），markdown 显式对齐优先；
 *  6. C8 合并表头居中 + 加粗 + 下框线；C6 表宽自检等于版心。
 */
import { describe, it, expect } from 'vitest';
import { compileDocx, inferAlign } from '../electron/main/security/docx-compile-service.js';
import { resolveProfile } from '../electron/main/security/docx-format-profile.js';
import { BODY_WIDTH_TWIP } from '../shared/docx-metrics.js';
import { tableWith } from './docx-xml.js';
import { zipText } from './zip-entry.js';

const TABLE = [
  '表：主要设备清单',
  '| 设备名称 | 数量 |',
  '| --- | --- |',
  '| 智能电表 | 419 |',
  '| 水表 | 66 |',
  '| 温湿度传感器 | 264 |',
].join('\n');

async function compile(markdown: string, requirements?: unknown) {
  const r = await compileDocx(
    [{ title: '技术方案', markdown }],
    [],
    '智慧园区投标文件',
    requirements === undefined ? undefined : resolveProfile(requirements),
  );
  expect(r.ok).toBe(true);
  return {
    warnings: r.warnings,
    document: zipText(r.docx!, 'word/document.xml'),
  };
}

/** 段落 XML 里是否带某个属性（text 用于定位；目录/表目录里也有同名文字）。 */
const paragraphWith = (xml: string, text: string, filter?: (p: string) => boolean): string => {
  const found = [...xml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)]
    .map((m) => m[0])
    .find((p) => p.includes(text) && (!filter || filter(p)));
  expect(found, `paragraph containing ${text}`).toBeTruthy();
  return found!;
};

/** 题注段落本身：表目录里也有一行「表 1-1 …」，靠 bookmark 区分。 */
const captionParagraph = (xml: string): string =>
  paragraphWith(xml, '表 1-1 主要设备清单', (p) => p.includes('w:name="_tab_1_1"'));

describe('表格线型（C1）', () => {
  it('全框 + 分级黑线：外框 1pt、内部 0.5pt，全部 000000', async () => {
    const { document } = await compile(TABLE);
    // 封面的占位框也是表格（P0-2）：按内容挑正文那张。
    const table = tableWith(document, '智能电表');
    expect(table).toContain('<w:top w:val="single" w:color="000000" w:sz="8"/>');
    expect(table).toContain('<w:left w:val="single" w:color="000000" w:sz="8"/>');
    expect(table).toContain('<w:bottom w:val="single" w:color="000000" w:sz="8"/>');
    expect(table).toContain('<w:right w:val="single" w:color="000000" w:sz="8"/>');
    expect(table).toContain('<w:insideH w:val="single" w:color="000000" w:sz="4"/>');
    expect(table).toContain('<w:insideV w:val="single" w:color="000000" w:sz="4"/>');
    // 旧口径：6 条同权灰线，打印成一团浅灰。
    expect(document).not.toContain('808080');
  });

  it('表头下线单独加粗到 1pt（表头格 tcBorders）', async () => {
    const { document } = await compile(TABLE);
    const table = tableWith(document, '智能电表');
    const headerRow = table.match(/<w:tr>[\s\S]*?<\/w:tr>/)![0];
    expect(headerRow).toContain('<w:tblHeader/>');
    expect(headerRow).toContain('<w:tcBorders><w:bottom w:val="single" w:color="000000" w:sz="8"/></w:tcBorders>');
  });

  it('招标要求点名「三线表」→ 顶底 1.5pt、栏目线 0.75pt、无竖线、无底纹', async () => {
    const { document } = await compile(TABLE, { items: [{ kind: 'format', text: '表格采用三线表' }] });
    const table = tableWith(document, '智能电表');
    expect(table).toContain('<w:top w:val="single" w:color="000000" w:sz="12"/>');
    expect(table).toContain('<w:bottom w:val="single" w:color="000000" w:sz="12"/>');
    expect(table).toContain('<w:insideH w:val="none"');
    expect(table).toContain('<w:insideV w:val="none"');
    expect(table).toContain('<w:left w:val="none"');
    expect(table).toContain('<w:right w:val="none"');
    // 栏目线：表头格下框线 0.75pt。
    expect(table).toContain('<w:bottom w:val="single" w:color="000000" w:sz="6"/>');
    // 三线表没有底纹。
    expect(table).not.toContain('<w:shd');
  });
});

describe('表头底纹（C2）', () => {
  it('grid 保留极浅一档 F7F7F7，不再是 F2F2F2', async () => {
    const { document } = await compile(TABLE);
    expect(document).toContain('<w:shd w:fill="F7F7F7"');
    expect(document).not.toContain('F2F2F2');
  });
});

describe('表内与题注行距（C3）', () => {
  it('单元格段落 line=240 单倍，不继承正文 360', async () => {
    const { document } = await compile(TABLE);
    const cell = paragraphWith(document, '智能电表');
    expect(cell).toContain('w:line="240" w:lineRule="auto"');
    expect(cell).not.toContain('w:line="360"');
  });

  it('表题段落也是单倍行距', async () => {
    const { document } = await compile(TABLE);
    const caption = captionParagraph(document);
    expect(caption).toContain('w:line="240" w:lineRule="auto"');
  });
});

describe('一行不许被劈成两页（C5）', () => {
  it('每一行都写 cantSplit', async () => {
    const { document } = await compile(TABLE);
    const rows = document.match(/<w:tr>/g) ?? [];
    const cantSplit = document.match(/<w:cantSplit\/>/g) ?? [];
    expect(rows.length).toBeGreaterThan(3);
    expect(cantSplit).toHaveLength(rows.length);
  });
});

describe('对齐兜底（C4）', () => {
  it('未显式对齐时，≥80% 数字形态的列右对齐', async () => {
    const { document } = await compile(TABLE);
    // 「数量」表头跟随该列 → 右对齐；「设备名称」仍左对齐。
    const quantity = paragraphWith(document, '数量');
    expect(quantity).toContain('<w:jc w:val="right"/>');
    const device = paragraphWith(document, '设备名称');
    expect(device).toContain('<w:jc w:val="left"/>');
    // 数据行同样右对齐（419 所在段落）。
    expect(paragraphWith(document, '419')).toContain('<w:jc w:val="right"/>');
  });

  it('markdown 显式 `:---:` / `---:` 优先于内容推断', () => {
    const align = inferAlign(
      ['序号', '名称', '数量'],
      [['1', '甲', '419'], ['2', '乙', '66']],
      [null, 'center', 'center'],
    );
    expect(align).toEqual(['right', 'center', 'center']);
  });

  it('阈值就是 80%：4/5 右对齐，3/5 左对齐', () => {
    expect(inferAlign(['值'], [['1'], ['2'], ['3'], ['4'], ['待定']], [null])).toEqual(['right']);
    expect(inferAlign(['值'], [['1'], ['2'], ['3'], ['待定'], ['待定']], [null])).toEqual(['left']);
  });

  it('带单位的数字（419 台）不算数字列；日期算', () => {
    expect(inferAlign(['数量'], [['419 台'], ['66 台']], [null])).toEqual(['left']);
    expect(inferAlign(['日期'], [['2026-04-01'], ['2026-05-01']], [null])).toEqual(['right']);
  });

  it('合并标记 `<` / `^` 不参与 80% 分母（否则合并两行就把数字列踢回左对齐）', () => {
    expect(inferAlign(['序号'], [['1'], ['2'], ['^'], ['^'], ['3'], ['4']], [null])).toEqual(['right']);
  });
});

describe('合并表头（C8）与表宽（C6）', () => {
  it('跨列的第一行单元格居中 + 加粗 + 下框线', async () => {
    const { document } = await compile(
      ['表：分组表头', '| 技术参数 | < | 指标 |', '| --- | --- | --- |', '| 功率 | < | 20W |'].join('\n'),
    );
    const table = tableWith(document, '技术参数');
    expect(table).toContain('<w:gridSpan w:val="2"/>');
    const merged = paragraphWith(table, '技术参数');
    expect(merged).toContain('<w:jc w:val="center"/>');
    expect(merged).toContain('<w:b/>');
    expect(table).toContain('<w:tcBorders><w:bottom w:val="single" w:color="000000" w:sz="8"/></w:tcBorders>');
  });

  it('表宽 = 版心 8669，且不出宽度警告', async () => {
    const { document, warnings } = await compile(TABLE);
    const table = tableWith(document, '智能电表');
    expect(table).toContain(`<w:tblW w:type="dxa" w:w="${BODY_WIDTH_TWIP}"/>`);
    const grid = [...table.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(grid.reduce((a, b) => a + b, 0)).toBe(BODY_WIDTH_TWIP);
    expect(warnings.filter((w) => w.includes('≠ 版心'))).toEqual([]);
  });
});
