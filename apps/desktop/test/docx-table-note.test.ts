/**
 * 表下注（《标书成品视觉规范》C7）— DOCX XML 回归。
 *
 * 钉住五件事：
 *  1. 语法：表格块**下方紧跟**一行 `[^表 8-1] 数据来源：…` 就是表下注（位置定语义）；
 *  2. 视觉：小五宋体 9pt（`w:sz 18`）+ 灰 `6B7280`（白底 4.83:1，P1-5；与图下「数据来源」同一视觉）+ 左对齐；
 *  3. 间距：与表格 3pt（`w:before 60`）；
 *  4. 印刷面：`[^…]` 锚与行首「注：」都不印出来；
 *  5. 不抢正文：没跟在表格后面的 `[^…]` 行仍是普通正文段，原样保留。
 */
import { describe, it, expect } from 'vitest';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { zipText } from './zip-entry.js';

const TABLE = [
  '表：能耗管理功能清单',
  '| 功能 | 说明 |',
  '| --- | --- |',
  '| 分项计量 | 按楼栋/楼层/机房分层计量 |',
].join('\n');

async function compile(markdown: string) {
  const r = await compileDocx([{ title: '技术方案', markdown }], [], '智慧园区投标文件');
  expect(r.ok).toBe(true);
  return { warnings: r.warnings, document: zipText(r.docx!, 'word/document.xml') };
}

const paragraphs = (xml: string): string[] => [...xml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)].map((m) => m[0]);

/** 某段正文文字所在的段落 XML（目录/表目录里也有同样文字，用 filter 区分）。 */
function paragraphWith(xml: string, text: string, filter?: (p: string) => boolean): string | undefined {
  return paragraphs(xml).find((p) => p.includes(text) && (!filter || filter(p)));
}

/** 段落里所有可见文字（`<w:t>` 内容拼接）。 */
const textOf = (paragraph: string): string =>
  [...paragraph.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('');

describe('表下注（C7）', () => {
  it('紧跟表格的一行 → 小五 9pt、灰、左对齐、与表 3pt', async () => {
    const { document } = await compile(
      [TABLE, '', '[^表 1-1] 数据来源：input/requirements.json 第 3 条', '', '正文继续。'].join('\n'),
    );
    const note = paragraphWith(document, '数据来源：input/requirements.json 第 3 条');
    expect(note, 'note paragraph').toBeTruthy();
    expect(note!).toContain('<w:sz w:val="18"/>'); // 9pt
    expect(note!).toContain('w:color w:val="6B7280"');
    expect(note!).toContain('<w:jc w:val="left"/>');
    expect(note!).toContain('w:before="60"'); // 3pt
    // 锚与「注：」都不印。
    expect(textOf(note!)).toBe('数据来源：input/requirements.json 第 3 条');
    expect(textOf(note!)).not.toContain('[^');
    expect(textOf(note!)).not.toContain('注：');
  });

  it('行首误写「注：」会被去掉（规范要求不出「注：」字样）', async () => {
    const { document } = await compile([TABLE, '', '[^表 1-1] 注：数据来源：我方统计'].join('\n'));
    const note = paragraphWith(document, '数据来源：我方统计');
    expect(note).toBeTruthy();
    expect(textOf(note!)).toBe('数据来源：我方统计');
  });

  it('表题在表格下方时，注还是紧跟表格（题注与注不打架）', async () => {
    const markdown = [TABLE, '', '[^表 1-1] 数据来源：招标文件第三章'].join('\n');
    const { document } = await compile(markdown);
    const order = paragraphs(document);
    const tableIndex = order.findIndex((p) => p.includes('<w:tbl>') || p.includes('分项计量'));
    const noteIndex = order.findIndex((p) => textOf(p) === '数据来源：招标文件第三章');
    expect(tableIndex).toBeGreaterThanOrEqual(0);
    expect(noteIndex).toBeGreaterThan(tableIndex);
  });

  it('没有跟在表格后面的 `[^…]` 行不抢正文：原样当正文段', async () => {
    const { document } = await compile('正文第一段。\n\n[^表 1-1] 数据来源：哪来的\n');
    const paragraph = paragraphWith(document, '数据来源：哪来的');
    expect(paragraph).toBeTruthy();
    expect(textOf(paragraph!)).toContain('[^表 1-1]');
  });

  it('表下注不占图表编号（表目录里不会多出一条）', async () => {
    const { document } = await compile([TABLE, '', '[^表 1-1] 数据来源：招标文件第三章'].join('\n'));
    const tableCaptions = paragraphs(document).filter((p) => p.includes('w:name="_tab_'));
    expect(tableCaptions).toHaveLength(1);
  });
});
