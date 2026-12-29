import { describe, expect, it } from 'vitest';
import { contractSessionTitle } from '../agents/contract-review/surface/title.js';

describe('contractSessionTitle', () => {
  it('keeps the readable file name with extension (not a bare stem) and caps at 24 chars', () => {
    // 缺陷 #18：`contract.docx` 以前显示成裸 `contract`，与工作区目录名混淆。
    expect(contractSessionTitle('contract.docx')).toBe('contract.docx');
    expect(contractSessionTitle('C:/ws/contract.docx')).toBe('contract.docx');
    expect(contractSessionTitle('采购合同.pdf')).toBe('采购合同.pdf');
    expect(contractSessionTitle('合同.最终版.docx')).toBe('合同.最终版.docx');
    expect(contractSessionTitle('只有名字')).toBe('只有名字');
    const long = contractSessionTitle('非常非常长的合同文件名一共二十多个字还要再长.docx');
    expect(long.length).toBeLessThanOrEqual(24);
    expect(long).toContain('.docx');
    expect(long).not.toBe('非常非常长的合同文件名一共二十多个字还要再长.docx');
    expect(contractSessionTitle('.pdf')).toBe('合同审核');
  });
});
