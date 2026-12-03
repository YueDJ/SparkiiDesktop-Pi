/**
 * 表格列宽（P0-item 105）——总和必须恒等于版心，一个 twip 都不许超。
 *
 * 真机错法：每列先套 720 twip 下限 → 5 列长内容时总和 9299，漂移全塞给最后一列，
 * 「单位」列只剩 90 twip（0.16cm），表头文字溢出到页边距外——就是「右侧被裁切的半截列」。
 */
import { describe, it, expect } from 'vitest';
import { columnWidths, TABLE_COLUMN_MIN_DXA } from '../electron/main/security/docx-compile-service.js';
import { BODY_WIDTH_TWIP } from '../shared/docx-metrics.js';

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

describe('表宽：总和恒等于版心，一个 twip 都不许超', () => {
  it('5 列长内容 → 总和正好等于版心（真机 表 8-1 的形状）', () => {
    const header = ['序号', '设备名称', '规格', '数量', '单位'];
    const rows = [
      ['1', '智能电表', '三相/单相，0.5S 级，RS-485 Modbus-RTU', '419', '台'],
      ['2', '水表', '冷水表，超声/电磁式，远传', '66', '台'],
      ['3', '温湿度传感器', '温度 ±0.5℃、湿度 ±3%RH', '264', '个'],
      ['4', '二氧化碳传感器', 'NDIR 原理，0—5000ppm', '38', '个'],
      ['5', '电梯监测', '运行状态、楼层、困人报警、故障码', '25', '套'],
      ['6', 'P1.5 LED 窄间距大屏', '像素间距 1.5mm', '5.76', '㎡'],
    ];
    const widths = columnWidths(header, rows, BODY_WIDTH_TWIP);
    expect(widths).toHaveLength(5);
    expect(sum(widths)).toBe(BODY_WIDTH_TWIP);
    // 旧写法：每列先套 720 下限 → 总和 9299，漂移全塞给最后一列（「单位」只剩 90 twip）。
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(TABLE_COLUMN_MIN_DXA);
    // 内容最长的那列拿最大空间，且长文字有地方折行（不是把右侧几列挤成 0）。
    expect(widths[2]).toBe(Math.max(...widths));
    expect(widths[4]).toBe(TABLE_COLUMN_MIN_DXA);
  });

  it('短表照旧按内容比例分，总和仍是版心', () => {
    const widths = columnWidths(['阶段', '工作内容', '工期'], [['实施', '设备到货与安装', '4 周']], BODY_WIDTH_TWIP);
    expect(sum(widths)).toBe(BODY_WIDTH_TWIP);
    expect(widths[1]).toBeGreaterThan(widths[0]);
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(TABLE_COLUMN_MIN_DXA);
  });

  it('列多到 12 列以上：下限让位于版心（n × 720 > 8669 时总和仍不超）', () => {
    for (const columns of [12, 13, 20]) {
      const header = Array.from({ length: columns }, (_, i) => `列${i + 1}`);
      const rows = [header.map((_, i) => `很长的单元格内容 ${i}`)];
      const widths = columnWidths(header, rows, BODY_WIDTH_TWIP);
      expect(widths).toHaveLength(columns);
      expect(sum(widths)).toBe(BODY_WIDTH_TWIP);
      expect(Math.min(...widths)).toBeGreaterThan(0);
    }
  });

  it('任何 n / 内容组合都不会超版心（穷举几种极端）', () => {
    const cases: Array<[string[], string[][]]> = [
      [['a'], [['x']]],
      [['序号', '规格'], [['1', 'x'.repeat(500)]]],
      [['一', '二', '三', '四', '五', '六', '七', '八'], [['1', '2', '3', '4', '5', '6', '7', '8']]],
      [['中'.repeat(60), '短'], [['中'.repeat(80), '短']]],
    ];
    for (const [header, rows] of cases) {
      expect(sum(columnWidths(header, rows, BODY_WIDTH_TWIP))).toBe(BODY_WIDTH_TWIP);
    }
  });
});
