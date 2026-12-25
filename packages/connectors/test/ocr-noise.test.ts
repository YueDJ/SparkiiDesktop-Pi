import { describe, expect, it } from 'vitest';
import {
  buildOcrStructure,
  DEFAULT_OCR_WATERMARK_BLACKLIST,
  isOcrDocumentStructure,
  isOcrHeaderFooterLine,
  isOcrNoiseLine,
  isOcrNoiseQuote,
  isOcrPageHeadingLine,
  OCR_STRUCTURE_PARSER_VERSION,
  parseOcrPageHeadingLine,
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
    // 歧义页码样式不再无条件当页脚（需页边 + 跨页同形重复）
    expect(isOcrNoiseLine('- 3 -')).toBe(false);
    expect(isOcrNoiseLine('Page 2 of 5')).toBe(false);
    expect(isOcrHeaderFooterLine('Page 2 of 5', {}, 'weak')).toBe(true);
    expect(isOcrHeaderFooterLine('- 3 -', {}, 'weak')).toBe(true);
    expect(isOcrHeaderFooterLine('1/2', {}, 'weak')).toBe(true);
    expect(isOcrPageHeadingLine('# 第 1 页（共 5 页）')).toBe(true);
    expect(parseOcrPageHeadingLine('# 第 2 页 / 共 5 页')).toBe(2);
    expect(isOcrNoiseLine('第一条 合同标的')).toBe(false);
    expect(isOcrNoiseLine('本项目扫描范围为全部纸质合同。')).toBe(false);
    expect(isOcrNoiseLine('乙方不得使用扫描全能王处理涉密文件')).toBe(false);
    expect(DEFAULT_OCR_WATERMARK_BLACKLIST.length).toBeGreaterThan(3);
  });

  it('supports configurable watermark blacklist and custom patterns', () => {
    const line = '某某私有扫描水印 2026';
    expect(isOcrNoiseLine(line)).toBe(false);
    expect(isOcrNoiseLine(line, { watermarkBlacklist: ['某某私有扫描水印'] })).toBe(true);
    expect(isOcrNoiseLine('ACME-CONFIDENTIAL-001', { watermarkPatterns: [/^ACME-CONFIDENTIAL-\d+$/] })).toBe(true);
    expect(isOcrNoiseLine('第 1 页 / 内部资料', { headerFooterPatterns: [/第\s*\d+\s*页\s*\/\s*内部资料/] })).toBe(true);
    // 配置黑名单同样不误删包含该词的正文/折行
    expect(isOcrNoiseLine('乙方不得使用某某私有扫描水印处理涉密文件', { watermarkBlacklist: ['某某私有扫描水印'] })).toBe(false);
  });

  it('does not treat a long contract clause or wrapped body line containing a brand word as a watermark', () => {
    const clauseWithBrand = '第一条 乙方保证提交的扫描文件不得使用扫描全能王等第三方应用生成，否则应承担相应责任并赔偿甲方全部损失。';
    expect(isOcrNoiseLine(clauseWithBrand)).toBe(false);
    const wrapped = '乙方不得使用扫描全能王处理涉密文件';
    expect(isOcrNoiseLine(wrapped)).toBe(false);
    const longClause = `${'正文'.repeat(35)}扫描全能王`;
    expect(longClause.length).toBeGreaterThan(60);
    expect(isOcrNoiseLine(longClause)).toBe(false);
  });

  it('quote guard rejects deterministic noise lines and pure weak footers, while allowing body+weak to be stripped', () => {
    // 含水印的混合多行 quote 必须拒绝（不能把水印带进结果/导出）
    expect(isOcrNoiseQuote('供应商（公章）：\n扫描全能王')).toBe(true);
    expect(isOcrNoiseQuote('3亿人都在用的扫描App')).toBe(true);
    expect(isOcrNoiseQuote('扫描全能王\n3亿人都在用的扫描App')).toBe(true);
    expect(isOcrNoiseQuote('第 1 页 共 2 页')).toBe(true);
    // 纯弱页脚 quote 必须拒绝
    expect(isOcrNoiseQuote('Page 2 of 5')).toBe(true);
    expect(isOcrNoiseQuote('- 3 -')).toBe(true);
    expect(isOcrNoiseQuote('1/2')).toBe(true);
    // 正文 + 弱页脚：允许回查但会剥离弱页脚行（见 prepareOcrQuote/recheck）
    expect(isOcrNoiseQuote('第一条 内容\n1/2')).toBe(false);
    expect(isOcrNoiseQuote('十三、本承诺书一式壹份，由贵司留存。\n供应商（公章）：\n签订时间：\n年月日')).toBe(false);
  });

  it('filters additional watermark variants (patterns/affixes/trailing period)', () => {
    expect(isOcrNoiseLine('由扫描全能王扫描生成')).toBe(true);
    expect(isOcrNoiseLine('扫描全能王提供技术支持')).toBe(true);
    expect(isOcrNoiseLine('扫描全能王。')).toBe(true);
    expect(isOcrNoiseLine('3亿人都在用的扫描App。')).toBe(true);
    expect(isOcrNoiseLine('Created with Adobe Scan')).toBe(true);
    expect(isOcrNoiseLine('扫描全能王导出')).toBe(true);
    expect(isOcrNoiseLine('扫描全能王分享')).toBe(true);
    expect(isOcrNoiseLine('正文说明不得使用扫描全能王。')).toBe(false);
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
    expect(built.structure.parserVersion).toBe(OCR_STRUCTURE_PARSER_VERSION);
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

describe('OCR noise filtering content-protection regressions (BLOCK 3)', () => {
  it('keeps wrapped body lines containing brand words and table-like content in place', () => {
    const markdown = [
      '# 第 1 页',
      '第一条 保密义务',
      '乙方不得使用扫描全能王处理涉密文件',
      '比例 1/2',
      '- 3 -',
      'Page 2 of 5',
      '中间表格内容',
      '第二条 其他',
      '# 第 2 页（共 2 页）',
      '正文第二页。',
      '表格行内容',
      'Page 2 of 2',
      '1/2',
    ].join('\n');
    const built = buildOcrStructure(markdown);
    expect(built.structure.pages?.map((page) => page.page)).toEqual([1, 2]);
    const texts = built.structure.blocks.map((block) => block.text);
    expect(texts).toContain('乙方不得使用扫描全能王处理涉密文件');
    expect(texts).toContain('比例 1/2');
    expect(texts).toContain('- 3 -');
    expect(texts).toContain('Page 2 of 5');
    // 单页只有一处弱页码样式（未跨页同形重复）也不删除
    expect(texts).toContain('Page 2 of 2');
    expect(texts).toContain('1/2');
    // 带后缀页标题不进入 blocks，但生成 page anchor
    expect(texts.some((text) => text.startsWith('# 第'))).toBe(false);
  });

  it('drops weak page-number patterns at page edges only when the same shape repeats across pages', () => {
    const markdown = [
      '# 第 1 页',
      '第一条 内容',
      '正文一。',
      'Page 1 of 2',
      '1/2',
      '# 第 2 页',
      '第二条 内容',
      '正文二。',
      'Page 2 of 2',
      '1/2',
    ].join('\n');
    const built = buildOcrStructure(markdown);
    const texts = built.structure.blocks.map((block) => block.text);
    expect(texts).toEqual(['第一条 内容', '正文一。', '第二条 内容', '正文二。']);
  });

  it('emits explicit warning when OCR body becomes empty after filtering', () => {
    const onlyNoise = '# 第 1 页\n扫描全能王\n3亿人都在用的扫描App\n第 1 页 共 1 页';
    const built = buildOcrStructure(onlyNoise);
    expect(built.structure.blocks).toEqual([]);
    expect(built.structure.text).toBe(onlyNoise);
    expect(built.structure.pages?.map((page) => page.page)).toEqual([1]);
    expect(built.warnings.some((warning) => warning.includes('OCR 正文'))).toBe(true);
  });

  it('does not remove ambiguous table lines at page edges unless repeated across pages', () => {
    const single = [
      '# 第 1 页',
      '第一条 比例',
      '1/2',
      '正文。',
    ].join('\n');
    const built = buildOcrStructure(single);
    expect(built.structure.blocks.map((block) => block.text)).toContain('1/2');
  });

  it('uses 75% page threshold for repeated weak page-number shapes and filters repeated colon headers', () => {
    const weakFivePages: string[] = [];
    for (let page = 1; page <= 5; page += 1) {
      weakFivePages.push(`# 第 ${page} 页`, `第${page}条 内容`, `公司名称：某某有限公司`, `正文${page}。`);
      if (page <= 2) weakFivePages.push(`${page}/5`);
    }
    const built = buildOcrStructure(weakFivePages.join('\n'));
    const texts = built.structure.blocks.map((block) => block.text);
    // 只有 2/5 页出现 1/5、2/5 弱页码：未达 75% 阈值，保留
    expect(texts).toContain('1/5');
    expect(texts).toContain('2/5');
    // 冒号页眉在 5/5 页重复命中 -> 剔除
    expect(texts.some((text) => text.startsWith('公司名称：'))).toBe(false);
  });

  it('keeps repeated form/signature field lines at page edges', () => {
    const markdown = [
      '# 第 1 页',
      '第一条 内容',
      '正文一。',
      '签字：',
      '日期：',
      '# 第 2 页',
      '第二条 内容',
      '正文二。',
      '签字：',
      '日期：',
    ].join('\n');
    const built = buildOcrStructure(markdown);
    const texts = built.structure.blocks.map((block) => block.text);
    expect(texts).toContain('签字：');
    expect(texts).toContain('日期：');
  });

  it('does not rebuild noise clauses from legacy persisted OCR empty-block structure', () => {
    const legacy = {
      parserVersion: 'doc-struct-v1',
      text: '# 第 1 页\n扫描全能王\n3亿人都在用的扫描App',
      blocks: [],
      pages: [{ page: 1, charStart: 0, charEnd: 30 }],
    };
    expect(isOcrDocumentStructure(legacy)).toBe(true);
  });
});
