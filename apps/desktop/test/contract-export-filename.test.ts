import { describe, expect, it } from 'vitest';
import {
  contractExportRelPath,
  suggestExportFileName,
  validateExportFileName,
} from '../shared/contract-review/export/filename.js';
import { sanitizeFileName } from '../shared/safe-filename.js';

describe('validateExportFileName — 拒绝式校验（N6）', () => {
  it.each([
    ['../evil', '路径穿越'],
    ['..\\evil.docx', '反斜杠穿越'],
    ['a/b', '分隔符'],
    ['a\\b.docx', '反斜杠'],
    ['CON.docx', 'Windows 保留名 CON'],
    ['con', 'Windows 保留名 con'],
    ['PRN.docx', '保留名 PRN'],
    ['AUX.docx', '保留名 AUX'],
    ['NUL.docx', '保留名 NUL'],
    ['COM1.docx', '保留名 COM1'],
    ['LPT9.docx', '保留名 LPT9'],
    ['CON.txt.docx', '带点的保留名'],
    ['', '空字符串'],
    ['   ', '空白'],
    [' report.docx', '前导空白'],
    ['report.docx ', '尾随空白'],
    ['report .docx', '文件名尾随空格'],
    ['report..docx', '包含 ..'],
    ['report', '缺少 .docx'],
    ['report.txt', '错误扩展名'],
    ['.docx', '只有扩展名'],
    ['.hidden.docx', '前导点'],
    ['report.', '尾随点'],
    ['a\rb.docx', '控制字符 CR'],
    ['a\u0000b.docx', '控制字符 NUL'],
    ['a\tb.docx', '控制字符 TAB'],
    ['a<b.docx', '非法字符 <'],
    ['a>b.docx', '非法字符 >'],
    ['a:b.docx', '非法字符 :'],
    ['a"b.docx', '非法字符 "'],
    ['a|b.docx', '非法字符 |'],
    ['a?b.docx', '非法字符 ?'],
    ['a*b.docx', '非法字符 *'],
    [`${'a'.repeat(121)}`, '超长'],
    [`${'长'.repeat(117)}.docx`, '中文超长 >120'],
    [null, '非字符串'],
    [{ name: 'x.docx' }, '对象'],
  ])('rejects %s (%s) instead of sanitizing it into a valid name', (raw) => {
    const result = validateExportFileName(raw as unknown);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('EXPORT_FILENAME_INVALID');
      expect(result.message.trim().length).toBeGreaterThan(0);
      expect(result.message).not.toContain('at ');
    }
  });

  it('accepts safe names (Chinese + spaces + parentheses) and forces lowercase .docx', () => {
    expect(validateExportFileName('采购合同_审查意见书.docx')).toEqual({
      ok: true,
      fileName: '采购合同_审查意见书.docx',
    });
    expect(validateExportFileName('Contract Review (v2).DOCX')).toEqual({
      ok: true,
      fileName: 'Contract Review (v2).docx',
    });
    expect(validateExportFileName(`${'a'.repeat(115)}.docx`)).toEqual({
      ok: true,
      fileName: `${'a'.repeat(115)}.docx`,
    });
  });

  it('sanitizeFileName is only used for default suggestions, never as input validation', () => {
    // 现状 sanitize 会把恶意输入变成合法名字；因此导出输入校验绝不能用它放行。
    expect(sanitizeFileName('../evil')).toBe('evil');
    expect(sanitizeFileName('CON')).toBe('_CON');
    expect(sanitizeFileName('a/b')).toBe('b');
    expect(validateExportFileName('../evil').ok).toBe(false);
    expect(validateExportFileName('CON').ok).toBe(false);
    expect(validateExportFileName('a/b').ok).toBe(false);

    const suggested = suggestExportFileName('../采购合同.docx', 'opinion');
    expect(suggested).toBe('采购合同_审查意见书.docx');
    expect(validateExportFileName(suggested).ok).toBe(true);
    expect(suggestExportFileName('', 'clean')).toBe('合同_清洁版.docx');
    expect(suggestExportFileName('CON', 'revised')).toBe('_CON_修订版.docx');
    expect(validateExportFileName(suggestExportFileName('CON', 'revised')).ok).toBe(true);
    expect(contractExportRelPath('x.docx')).toBe('output/contract-review/x.docx');
  });
});
