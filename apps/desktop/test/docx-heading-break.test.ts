/**
 * 标题层级与分页（《标书成品视觉规范》B 节）— DOCX XML 回归。
 *
 * 钉住四件事：
 *  1. B3（2026-12-14 改）：一级标题**不再强行另起页**——章章另起页在 47 页成品上
 *     造出 4 个章末空白页（版心占用 <55%）。改成连续排布：H1 段前 24pt + keepNext；
 *  2. B3 所有标题 keepNext + widowControl（标题不许掉页底）；
 *  3. B4 段间距梯度（上松下紧）：480/240 → 240/120 → 120/60 → 60/0；
 *  4. B2 四级标题与三级不同形：宋体加粗小四（黑体常规只给 1–3 级）。
 */
import { describe, it, expect } from 'vitest';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { resolveProfile } from '../electron/main/security/docx-format-profile.js';
import { zipText } from './zip-entry.js';

const HEADINGS = [
  '# 第一章 总体设计',
  '正文一句。',
  '## 1.1 分层设计',
  '正文一句。',
  '### 1.1.1 接入层',
  '正文一句。',
  '#### 1.1.1.1 设备接入',
  '正文一句。',
].join('\n');

async function compile(markdown: string, cover?: { projectCode?: string | null }) {
  const r = await compileDocx(
    [{ title: '技术方案', markdown }],
    [],
    '智慧园区投标文件',
    resolveProfile(undefined),
    cover,
  );
  expect(r.ok).toBe(true);
  return {
    document: zipText(r.docx!, 'word/document.xml'),
    styles: zipText(r.docx!, 'word/styles.xml'),
  };
}

const paragraphWith = (xml: string, text: string, filter?: (p: string) => boolean): string => {
  const found = [...xml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)]
    .map((m) => m[0])
    .find((p) => p.includes(text) && (!filter || filter(p)));
  expect(found, `paragraph containing ${text}`).toBeTruthy();
  return found!;
};

/** 同名文字在目录里也有一份：标题断言必须挑 pStyle 是真标题的那一段。 */
const headingParagraph = (xml: string, text: string): string =>
  paragraphWith(xml, text, (p) => p.includes('<w:pStyle w:val="Heading'));

const styleOf = (styles: string, id: string): string => {
  const start = styles.indexOf(`w:styleId="${id}"`);
  expect(start, `style ${id}`).toBeGreaterThan(-1);
  const end = styles.indexOf('</w:style>', start);
  return styles.slice(start, end);
};

describe('分页（B3）', () => {
  it('一级标题不再强行另起页（章末空白页的来源）；二级及以下跟着正文排', async () => {
    const { document } = await compile(HEADINGS);
    expect(headingParagraph(document, '第一章 总体设计')).not.toContain('<w:pageBreakBefore/>');
    expect(headingParagraph(document, '1.1 分层设计')).not.toContain('<w:pageBreakBefore/>');
    expect(headingParagraph(document, '1.1.1 接入层')).not.toContain('<w:pageBreakBefore/>');
    expect(headingParagraph(document, '1.1.1.1 设备接入')).not.toContain('<w:pageBreakBefore/>');
  });

  it('所有级别的标题都 keepNext + widowControl（不掉页底）', async () => {
    const { document } = await compile(HEADINGS);
    for (const text of ['第一章 总体设计', '1.1 分层设计', '1.1.1 接入层', '1.1.1.1 设备接入']) {
      const paragraph = headingParagraph(document, text);
      expect(paragraph, text).toContain('<w:keepNext/>');
      expect(paragraph, text).toContain('<w:widowControl/>');
    }
  });
});

describe('字号阶梯与段间距（B2 / B4）', () => {
  it('段前 > 段后，逐级收紧', async () => {
    const { styles } = await compile(HEADINGS);
    expect(styleOf(styles, 'Heading1')).toContain('<w:spacing w:after="240" w:before="480"/>');
    expect(styleOf(styles, 'Heading2')).toContain('<w:spacing w:after="120" w:before="240"/>');
    expect(styleOf(styles, 'Heading3')).toContain('<w:spacing w:after="60" w:before="120"/>');
    expect(styleOf(styles, 'Heading4')).toContain('<w:spacing w:after="0" w:before="60"/>');
  });

  it('标题样式里也写 keepNext/widowControl（Word 与 WPS 都继承）', async () => {
    const { styles } = await compile(HEADINGS);
    for (const id of ['Heading1', 'Heading2', 'Heading3', 'Heading4']) {
      expect(styleOf(styles, id), id).toContain('<w:keepNext/>');
      expect(styleOf(styles, id), id).toContain('<w:widowControl/>');
    }
  });

  it('四级标题 = 宋体加粗小四，与黑体常规的三级区分开', async () => {
    const { styles } = await compile(HEADINGS);
    const h3 = styleOf(styles, 'Heading3');
    const h4 = styleOf(styles, 'Heading4');
    expect(h3).toContain('w:eastAsia="黑体"');
    expect(h3).toContain('<w:b w:val="false"/>');
    expect(h4).toContain('w:eastAsia="宋体"');
    expect(h4).toContain('<w:b/>');
    expect(h4).toContain('<w:sz w:val="24"/>');
  });
});

describe('封面（E1：只用有来源的字段）', () => {
  it('项目名、投标文件、文件类型俱全；无来源的要素是占位框，不是 pending: 字面量', async () => {
    const { document } = await compile(HEADINGS, { projectCode: 'PUMCH-2026-01' });
    expect(document).toContain('智慧园区投标文件');
    expect(document).toContain('>投标文件<');
    expect(document).toContain('招标编号：PUMCH-2026-01');
    // P0-2：没有输入项的要素不许凭空编，也**不许**印 pending: 语法（审计 p1 五处）。
    expect(document).not.toContain('pending:');
    for (const label of ['正本或副本', '文件类型', '投标人全称', '投标日期']) {
      expect(document).toContain(`此处填写：${label}`);
    }
    // 占位框是虚线框 + 浅灰底（与素材占位图同一种表现）。
    const placeholder = paragraphWith(document, '此处填写：正本或副本');
    expect(placeholder).toContain('此处填写：正本或副本');
    // 框用单元格表格做：虚线边框 + 浅灰底（相邻段落边框会被 Word/WPS 合并成一个大框）。
    expect(document).toContain('w:val="dashed"');
    expect(document).toContain('w:fill="F7F8FA"');
    // 封面最上面一行（正本/副本）右对齐；项目名黑体二号（44 half-pt）。
    const projectName = paragraphWith(document, '智慧园区投标文件');
    expect(projectName).toContain('<w:jc w:val="center"/>');
    expect(projectName).toContain('w:eastAsia="黑体"');
    expect(projectName).toContain('<w:sz w:val="44"/>');
    // 正本/副本那一格是窄框靠右（表格右对齐）。
    expect(document).toContain('<w:jc w:val="right"/>');
  });

  it('没有 projectCode 时招标编号也是一个占位框', async () => {
    const { document } = await compile(HEADINGS);
    expect(document).not.toContain('pending:');
    expect(document).toContain('此处填写：招标编号');
  });
});
