import { describe, expect, it } from 'vitest';
import {
  buildOcrStructure,
  DEFAULT_OCR_WATERMARK_BLACKLIST,
  isOcrNoiseLine,
  isOcrNoiseQuote,
  isOcrPageHeadingLine,
} from '../src/document/index.js';

describe('OCR noise detection (watermark/header/footer/page heading)', () => {
  it('detects common scan-app watermarks, standalone page headings and footers', () => {
    expect(isOcrPageHeadingLine('# 第 1 页')).toBe(true);
    expect(isOcrPageHeadingLine('第 1 页')).toBe(false);
    expect(isOcrNoiseLine('# 第 3 页')).toBe(true);
    expect(isOcrNoiseLine('扫描全能王')).toBe(true);
    expect(isOcrNoiseLine('CS 扫描全能王')).toBe(true);
    expect(isOcrNoiseLine('3亿人都在用的扫描App')).toBe(true);
    expect(isOcrNoiseLine('Scanned by CamScanner')).toBe(true);
    expect(isOcrNoiseLine('第 2 页 共 5 页')).toBe(true);
    expect(isOcrNoiseLine('- 3 -')).toBe(true);
    expect(isOcrNoiseLine('Page 2 of 5')).toBe(true);
    expect(isOcrNoiseLine('第一条 合同标的')).toBe(false);
    expect(isOcrNoiseLine('本项目扫描范围为全部纸质合同。')).toBe(false);
    expect(DEFAULT_OCR_WATERMARK_BLACKLIST.length).toBeGreaterThan(3);
  });

  it('supports configurable watermark blacklist and custom patterns', () => {
    const line = '某某私有扫描水印 2026';
    expect(isOcrNoiseLine(line)).toBe(false);
    expect(isOcrNoiseLine(line, { watermarkBlacklist: ['某某私有扫描水印'] })).toBe(true);
    expect(isOcrNoiseLine('ACME-CONFIDENTIAL-001', { watermarkPatterns: [/^ACME-CONFIDENTIAL-\d+$/] })).toBe(true);
    expect(isOcrNoiseLine('第 1 页 / 内部资料', { headerFooterPatterns: [/第\s*\d+\s*页\s*\/\s*内部资料/] })).toBe(true);
  });

  it('does not treat a long contract clause containing a brand word as a watermark', () => {
    const clauseWithBrand = '第一条 乙方保证提交的扫描文件不得使用扫描全能王等第三方应用生成，否则应承担相应责任并赔偿甲方全部损失。';
    expect(isOcrNoiseLine(clauseWithBrand)).toBe(false);
    const longClause = `${'正文'.repeat(35)}扫描全能王`;
    expect(longClause.length).toBeGreaterThan(60);
    expect(isOcrNoiseLine(longClause)).toBe(false);
  });

  it('detects multi-line noise quotes and leaves real quotes alone', () => {
    expect(isOcrNoiseQuote('供应商（公章）：\n扫描全能王')).toBe(true);
    expect(isOcrNoiseQuote('3亿人都在用的扫描App')).toBe(true);
    expect(isOcrNoiseQuote('第 1 页 共 2 页')).toBe(true);
    expect(isOcrNoiseQuote('十三、本承诺书一式壹份，由贵司留存。\n供应商（公章）：\n签订时间：\n年月日')).toBe(false);
  });
});

describe('buildOcrStructure filters OCR noise while preserving canonical text/offsets/pages', () => {
  const markdown = [
    '# 第 1 页',
    '合同专用纸抬头',
    '第一条 合同标的',
    '正文第一页内容。',
    '扫描全能王',
    '3亿人都在用的扫描App',
    '# 第 2 页',
    '合同专用纸抬头',
    '第二条 交付',
    '正文第二页内容。',
    '第 2 页 共 2 页',
    '扫描全能王',
    '3亿人都在用的扫描App',
  ].join('\n');

  it('drops page headings, watermarks, standalone footers and repeated running headers from blocks', () => {
    const built = buildOcrStructure(markdown);
    expect(built.structure.text).toBe(markdown);
    expect(built.structure.pages?.map((page) => page.page)).toEqual([1, 2]);
    expect(built.warnings).toEqual([]);
    const blockTexts = built.structure.blocks.map((block) => block.text);
    expect(blockTexts).toEqual([
      '第一条 合同标的',
      '正文第一页内容。',
      '第二条 交付',
      '正文第二页内容。',
    ]);
    for (const block of built.structure.blocks) {
      expect(block.locator?.source).toBe('ocr');
      expect(block.locator?.page).toBe(block.page);
      expect(markdown.slice(block.charStart, block.charEnd)).toBe(block.text);
    }
    expect(built.structure.blocks.every((block) => typeof block.locator?.paragraphIndex === 'number')).toBe(true);
  });

  it('filters configurable blacklist lines in single-page markdown without page headings', () => {
    const noHeadings = [
      '第一条 合同标的',
      '正文内容。',
      '某某专属水印ABC',
      '第 1 页 共 1 页',
    ].join('\n');
    const builtDefault = buildOcrStructure(noHeadings);
    expect(builtDefault.structure.text).toBe(noHeadings);
    expect(builtDefault.structure.pages).toEqual([{ page: 1, charStart: 0, charEnd: noHeadings.length }]);
    expect(builtDefault.warnings.length).toBeGreaterThan(0);
    expect(builtDefault.structure.blocks.map((block) => block.text)).toEqual(['第一条 合同标的', '正文内容。', '某某专属水印ABC']);

    const builtCustom = buildOcrStructure(noHeadings, { watermarkBlacklist: ['某某专属水印ABC'] });
    expect(builtCustom.structure.blocks.map((block) => block.text)).toEqual(['第一条 合同标的', '正文内容。']);
  });

  it('keeps real clause-like repeated lines even if they appear at page top', () => {
    const markdownWithRepeatedArticle = [
      '# 第 1 页',
      '第一条 合同标的',
      '正文第一页。',
      '# 第 2 页',
      '第一条 合同标的',
      '正文第二页。',
    ].join('\n');
    const built = buildOcrStructure(markdownWithRepeatedArticle);
    expect(built.structure.blocks.map((block) => block.text)).toContain('第一条 合同标的');
  });
});
