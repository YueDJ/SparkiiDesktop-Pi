/**
 * 表格的**单元格边距**与**按表头算的列宽下限**（《标书成品视觉规范》第 3 批）。
 *
 * 真机毛病：WPS 12 里「序号｜设备名称」「数量｜单位」两处表头紧贴边框。拆 docx 数出来
 * `w:tblCellMar` 块数 **0**——我们从来没写过单元格边距，WPS 按 0 处理；而列宽只按
 * 「两个汉字」给（720 twip），连边距都没算进去，于是字一定贴边。
 *
 * 钉住四件事：
 *  1. docx 里有 `w:tblCellMar`，左右 108 twip、上下 40 twip（P2-1 >0）；
 *  2. `gridCol` 序列每一项都能容下**该列表头**（CJK 记 2 个半字宽），且不小于 900；
 *  3. 总和恒等于版心（8669 twip），一个 twip 都不许超；
 *  4. 表头特别长的列会把该列钉得更宽（不是一律 900）。
 */
import { describe, it, expect } from 'vitest';
import {
  columnFloorDxa,
  columnWidths,
  TABLE_CELL_MARGIN_DXA,
  TABLE_CELL_VERTICAL_MARGIN_DXA,
  TABLE_COLUMN_MIN_DXA,
} from '../electron/main/security/docx-compile-service.js';
import { BODY_WIDTH_TWIP } from '../shared/docx-metrics.js';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { tableWith } from './docx-xml.js';
import { zipText } from './zip-entry.js';

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/** markdown 表格（表头 + 分隔行 + 数据行）。 */
const tableMarkdown = (header: string[], rows: string[][]): string =>
  [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.join(' | ')} |`)].join(
    '\n',
  );

/** 一列表头需要的宽度（与 `columnFloorDxa()` 同一口径，单独写一遍当独立验算）。 */
const headerNeed = (cell: string): number => {
  const units = [...cell].reduce(
    (width, ch) => width + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1),
    0,
  );
  return units * 105 + TABLE_CELL_MARGIN_DXA * 2;
};

const HEADER = ['序号', '设备名称', '规格', '数量', '单位'];
const ROWS = [
  ['1', '智能电表', '三相/单相，0.5S 级，RS-485 Modbus-RTU', '419', '台'],
  ['2', '水表', '冷水表，超声/电磁式，远传', '66', '台'],
  ['3', '温湿度传感器', '温度 ±0.5℃、湿度 ±3%RH', '264', '个'],
  ['4', '二氧化碳传感器', 'NDIR 原理，0—5000ppm', '38', '个'],
];

describe('单元格边距（w:tblCellMar）', () => {
  it('左右 108 twip、上下 40 twip（>0），写进 docx 的 XML', async () => {
    const result = await compileDocx(
      [{ title: '技术方案', markdown: tableMarkdown(HEADER, ROWS) }],
      [],
      '智慧园区投标文件',
    );
    expect(result.ok).toBe(true);
    const xml = zipText(result.docx!, 'word/document.xml');
    // 封面占位框也是表格（P0-2）：内边距断言只看正文那张表。
    const block = /<w:tblCellMar>[\s\S]*?<\/w:tblCellMar>/.exec(tableWith(xml, '智能电表'));
    expect(block, 'w:tblCellMar 块').toBeTruthy();
    expect(block![0]).toContain(`<w:left w:type="dxa" w:w="${TABLE_CELL_MARGIN_DXA}"/>`);
    expect(block![0]).toContain(`<w:right w:type="dxa" w:w="${TABLE_CELL_MARGIN_DXA}"/>`);
    expect(block![0]).toContain(`<w:top w:type="dxa" w:w="${TABLE_CELL_VERTICAL_MARGIN_DXA}"/>`);
    expect(block![0]).toContain(`<w:bottom w:type="dxa" w:w="${TABLE_CELL_VERTICAL_MARGIN_DXA}"/>`);
    // P2-1：上下边距必须 > 0（五号字不贴横线）；新契约 40 twip = 2pt。
    expect(TABLE_CELL_VERTICAL_MARGIN_DXA).toBe(40);
    expect(TABLE_CELL_VERTICAL_MARGIN_DXA).toBeGreaterThan(0);
    // 108 twip = 0.19cm（Word 默认值），不是 0、也不是 216 那种夸张值。
    expect(TABLE_CELL_MARGIN_DXA).toBe(108);
    // gridCol 序列与列宽一致，总和 = 8669。
    const cols = [...tableWith(xml, '智能电表').matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(cols).toHaveLength(HEADER.length);
    expect(sum(cols)).toBe(BODY_WIDTH_TWIP);
    expect(cols.every((width) => width >= TABLE_COLUMN_MIN_DXA)).toBe(true);
  });
});

describe('列宽下限：按该列表头算，且不低于 900', () => {
  it('两字表头的列 = 900（序号的「序号」、数量的「数量」、单位的「单位」）', () => {
    expect(TABLE_COLUMN_MIN_DXA).toBe(900);
    const widths = columnWidths(HEADER, ROWS, BODY_WIDTH_TWIP);
    // 「序号」「数量」「单位」都是两个汉字：下限 900 就能装下（含左右边距 216）。
    expect(widths[0]).toBeGreaterThanOrEqual(TABLE_COLUMN_MIN_DXA);
    expect(widths[3]).toBeGreaterThanOrEqual(TABLE_COLUMN_MIN_DXA);
    expect(widths[4]).toBeGreaterThanOrEqual(TABLE_COLUMN_MIN_DXA);
  });

  it('四字表头的「设备名称」被钉到 1056（4 × 2 × 105 + 216），比 900 更宽', () => {
    expect(columnFloorDxa('设备名称')).toBe(headerNeed('设备名称'));
    expect(columnFloorDxa('设备名称')).toBe(1056);
    // 一串拉丁表头按 105 twip/字符：6 个字符 = 630 + 216 < 900，仍回到 900。
    expect(columnFloorDxa('Serial')).toBe(TABLE_COLUMN_MIN_DXA);
    expect(columnFloorDxa('序号')).toBe(TABLE_COLUMN_MIN_DXA);
  });

  it('每列都 ≥ 它自己表头需要的宽度，且总和恒等于版心', () => {
    for (const header of [HEADER, ['阶段', '工作内容', '工期'], ['序号', '规格型号（mm）', '数量']]) {
      const widths = columnWidths(header, ROWS, BODY_WIDTH_TWIP);
      expect(sum(widths)).toBe(BODY_WIDTH_TWIP);
      header.forEach((cell, index) => {
        expect(widths[index]).toBeGreaterThanOrEqual(Math.min(columnFloorDxa(cell), Math.floor(BODY_WIDTH_TWIP / header.length)));
      });
    }
  });

  it('列太多（9 列以上）时下限让位于版心：总和仍 = 8669，每列 > 0', () => {
    for (const columns of [9, 12, 20]) {
      const header = Array.from({ length: columns }, (_, i) => `表头${i + 1}`);
      const widths = columnWidths(header, [header.map(() => '内容')], BODY_WIDTH_TWIP);
      expect(sum(widths)).toBe(BODY_WIDTH_TWIP);
      expect(Math.min(...widths)).toBeGreaterThan(0);
    }
  });
});
