import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeDocumentRead } from '../electron/main/document-read.js';
import {
  buildOcrStructure,
  buildPdfStructure,
  DOC_STRUCTURE_PARSER_VERSION,
  OCR_STRUCTURE_PARSER_VERSION,
  type DocumentStructure,
  type ParsedDocument,
} from '@sparkii/connectors';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, 'fixtures');
const ctx = { profileId: 'contract-review', sessionId: 's1', actor: 'tester', agentDisplayName: '合同审核' };

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'doc-struct-'));
  dirs.push(dir);
  return dir;
}

async function cleanup() {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs.length = 0;
}

async function readFixture(name: string, includeStructure: boolean, deps: Record<string, unknown> = {}) {
  const dir = await tempDir();
  const source = join(fixtures, name);
  const target = join(dir, basename(name));
  await copyFile(source, target);
  const out = await executeDocumentRead(
    { documents: [target], ...(includeStructure ? { includeStructure: true } : {}) },
    ctx,
    deps,
  );
  expect(out.ok).toBe(true);
  return out.data as ParsedDocument;
}

function assertStructureInvariants(
  structure: DocumentStructure,
  text: string,
  expectedParserVersion = DOC_STRUCTURE_PARSER_VERSION,
) {
  expect(structure.parserVersion).toBe(expectedParserVersion);
  expect(structure.text).toBe(text);
  expect(Array.isArray(structure.blocks)).toBe(true);
  let prevEnd = 0;
  let covered = 0;
  for (const block of structure.blocks) {
    expect(block.charStart).toBeGreaterThanOrEqual(0);
    expect(block.charEnd).toBeGreaterThanOrEqual(block.charStart);
    expect(block.charEnd).toBeLessThanOrEqual(text.length);
    expect(structure.text.slice(block.charStart, block.charEnd)).toBe(block.text);
    // 有序、无重叠
    expect(block.charStart).toBeGreaterThanOrEqual(prevEnd);
    prevEnd = block.charEnd;
    covered += block.charEnd - block.charStart;
  }
  // 非空白内容必须全部被块覆盖（块间仅允许空白分隔）
  const inBlock = new Array<boolean>(text.length).fill(false);
  for (const block of structure.blocks) {
    for (let i = block.charStart; i < block.charEnd; i += 1) inBlock[i] = true;
  }
  for (let i = 0; i < text.length; i += 1) {
    if (!/\s/.test(text[i]!)) expect(inBlock[i]).toBe(true);
  }
  if (structure.blocks.length > 0) expect(covered).toBeGreaterThan(0);
  for (const table of structure.tables ?? []) {
    const block = structure.blocks.find((item) => item.id === table.blockId);
    expect(block).toBeTruthy();
    expect(block?.kind).toBe('table');
    expect(block?.tableId).toBe(table.id);
    expect(structure.text.slice(table.charStart, table.charEnd)).toContain(table.rows[0]?.cells[0]?.text ?? '');
    for (const row of table.rows) {
      for (const cell of row.cells) {
        expect(cell.charStart).toBeGreaterThanOrEqual(table.charStart);
        expect(cell.charEnd).toBeLessThanOrEqual(table.charEnd);
        expect(cell.charEnd).toBeGreaterThanOrEqual(cell.charStart);
        expect(structure.text.slice(cell.charStart, cell.charEnd)).toBe(cell.text);
      }
    }
  }
}

describe('document structure builder (W2)', () => {
  it('builds canonical-text-first structure for the T2 merged-table fixture with row/col spans', async () => {
    const data = await readFixture('contract-review/spike/docx/01-table-merged.docx', true);
    const structure = data.structure!;
    expect(structure).toBeTruthy();
    assertStructureInvariants(structure, data.text);

    expect(structure.tables).toHaveLength(1);
    const table = structure.tables![0]!;
    expect(table.rows).toHaveLength(4);
    expect(table.rows.map((row) => row.cells.map((cell) => cell.colIndex))).toEqual([
      [0, 1, 2],
      [0, 1, 2],
      [1, 2],
      [0, 2],
    ]);
    const allCells = table.rows.flatMap((row) => row.cells);
    expect(allCells.find((cell) => cell.text === '1')?.rowSpan).toBe(2);
    expect(allCells.find((cell) => cell.text === '合计')?.colSpan).toBe(2);
    expect(table.rows.map((row) => row.cells.map((cell) => cell.text))).toEqual([
      ['序号', '设备名称', '金额（元）'],
      ['1', '服务器主机', '12,000'],
      ['配套机柜', '3,000'],
      ['合计', '15,000'],
    ]);
    // 每个单元格偏移可切片出原文子串（上面 assertStructureInvariants 已断言）
    const blockKinds = structure.blocks.map((block) => block.kind);
    expect(blockKinds).toContain('heading');
    expect(blockKinds).toContain('table');
    expect(blockKinds).toContain('paragraph');
  });

  it('keeps structure.text identical to ParsedDocument.text for all four T2 docx fixtures (canonical-text-first)', async () => {
    const names = [
      '01-table-merged.docx',
      '02-header-footer-footnote.docx',
      '03-tracked-changes-comments.docx',
      '04-plain-paragraphs.docx',
    ];
    for (const name of names) {
      const data = await readFixture(`contract-review/spike/docx/${name}`, true);
      expect(data.structure?.text).toBe(data.text);
      assertStructureInvariants(data.structure!, data.text);
    }
    // 02：页眉/页脚/脚注正文不得进入 canonical text / blocks
    const footnoteDoc = await readFixture('contract-review/spike/docx/02-header-footer-footnote.docx', true);
    expect(footnoteDoc.text).not.toContain('合同编号：HT-2027-001');
    expect(footnoteDoc.text).not.toContain('第 1 页（页脚）');
    expect(footnoteDoc.text).not.toContain('脚注：技术资料');
    expect(footnoteDoc.structure!.blocks.some((block) => block.text.includes('HT-2027-001') || block.text.includes('第 1 页（页脚）') || block.text.includes('脚注：'))).toBe(false);
    // 03：接受修订后的 canonical text 包含 30 日、不包含被删的 15 日
    const tracked = await readFixture('contract-review/spike/docx/03-tracked-changes-comments.docx', true);
    expect(tracked.text).toContain('30 日');
    expect(tracked.text).not.toContain('15 日');
  });

  it('builds structure for existing native.docx and keeps default output byte-identical', async () => {
    const legacy = await readFixture('native.docx', false);
    expect(legacy.structure).toBeUndefined();
    const withStructure = await readFixture('native.docx', true);
    expect(withStructure.structure?.text).toBe(withStructure.text);
    expect(withStructure.text).toBe(legacy.text);
    expect(JSON.stringify(withStructure.meta)).toBe(JSON.stringify(legacy.meta));
    assertStructureInvariants(withStructure.structure!, withStructure.text);
  });

  it('builds PDF page/item structure from electronic.pdf without changing canonical text', async () => {
    const legacy = await readFixture('electronic.pdf', false);
    expect(legacy.structure).toBeUndefined();
    const data = await readFixture('electronic.pdf', true);
    expect(data.structure?.text).toBe(data.text);
    expect(data.text).toBe(legacy.text);
    expect(data.text).toContain('# 第 1 页');
    expect(data.text).toContain('selectable electronic contract');
    const structure = data.structure!;
    assertStructureInvariants(structure, data.text);
    expect(structure.pages).toEqual([
      { page: 1, charStart: 0, charEnd: data.text.length },
    ]);
    const contentBlocks = structure.blocks.filter((block) => block.kind === 'paragraph');
    expect(contentBlocks.length).toBeGreaterThanOrEqual(1);
    expect(contentBlocks.every((block) => block.page === 1 && block.locator?.source === 'pdf')).toBe(true);
    expect(contentBlocks.some((block) => block.text.includes('Payment terms'))).toBe(true);
  });

  it('is deterministic across two parses of the same fixture', async () => {
    const first = await readFixture('contract-review/spike/docx/01-table-merged.docx', true);
    const second = await readFixture('contract-review/spike/docx/01-table-merged.docx', true);
    expect(JSON.stringify(first.structure)).toBe(JSON.stringify(second.structure));
  });

  it('builds page anchors for OCR structure-engine markdown and degrades without page headings', async () => {
    const markdown = '# 第 1 页\n第一条 合同标的\n# 第 2 页\n第二条 交付与验收\n交货日期为 2027 年 5 月 20 日。\n';
    const built = buildOcrStructure(markdown);
    expect(built.structure.text).toBe(markdown);
    expect(built.structure.pages?.map((page) => page.page)).toEqual([1, 2]);
    expect(built.structure.blocks.filter((block) => block.kind === 'paragraph').map((block) => block.page)).toContain(2);
    expect(built.structure.blocks.every((block) => block.locator?.source === 'ocr')).toBe(true);
    // `# 第 N 页` 只生成 page anchor，不进入 blocks/clause 正文
    expect(built.structure.blocks.some((block) => block.text.includes('# 第'))).toBe(false);
    expect(built.warnings).toEqual([]);
    // 页标题以外非空白内容均被 blocks 覆盖
    for (const block of built.structure.blocks) {
      expect(built.structure.text.slice(block.charStart, block.charEnd)).toBe(block.text);
    }
    expect(built.structure.blocks.map((block) => block.text)).toEqual([
      '第一条 合同标的',
      '第二条 交付与验收',
      '交货日期为 2027 年 5 月 20 日。',
    ]);

    const degraded = buildOcrStructure('无可识别页标题的文本');
    expect(degraded.structure.text).toBe('无可识别页标题的文本');
    expect(degraded.structure.pages).toEqual([{ page: 1, charStart: 0, charEnd: '无可识别页标题的文本'.length }]);
    expect(degraded.warnings.length).toBeGreaterThan(0);
    assertStructureInvariants(degraded.structure, degraded.structure.text, OCR_STRUCTURE_PARSER_VERSION);
  });

  it('filters CamScanner watermarks and page headings from real OCR markdown while preserving text sha and page anchors', async () => {
    const markdown = await readFile(join(fixtures, 'contract-review/ocr/camscanner-xr-invitation.md'), 'utf8');
    const sha = createHash('sha256').update(markdown).digest('hex');
    expect(sha).toBe('155cb14d21b3ad8775bc346528438375a2166939c1933fd0599cc2e39654f22e');

    const built = buildOcrStructure(markdown);
    expect(built.structure.text).toBe(markdown);
    expect(createHash('sha256').update(built.structure.text).digest('hex')).toBe(sha);
    expect(built.structure.pages?.map((page) => page.page)).toEqual([1, 2, 3, 4, 5]);
    expect(built.warnings).toEqual([]);
    expect(built.structure.blocks.length).toBeGreaterThan(80);
    for (const block of built.structure.blocks) {
      expect(block.text).not.toMatch(/^#\s*第\s*\d+\s*页/);
      expect(block.text).not.toContain('扫描全能王');
      expect(block.text).not.toContain('3亿人都在用的扫描App');
      expect(markdown.slice(block.charStart, block.charEnd)).toBe(block.text);
      expect(block.locator?.source).toBe('ocr');
    }
    // 每页都有正文 block 且 page range 覆盖该页；页标题只体现在 pages/anchor。
    for (const page of [1, 2, 3, 4, 5]) {
      expect(built.structure.blocks.some((block) => block.page === page)).toBe(true);
      const range = built.structure.pages!.find((item) => item.page === page)!;
      const pageBlocks = built.structure.blocks.filter((block) => block.page === page);
      expect(pageBlocks[0]!.charStart).toBeGreaterThanOrEqual(range.charStart);
      expect(pageBlocks[pageBlocks.length - 1]!.charEnd).toBeLessThanOrEqual(range.charEnd);
    }
    // 结构 JSON 消费方兼容：字段集合不变、可重复序列化一致。
    expect(Object.keys(built.structure).sort()).toEqual(['blocks', 'pages', 'parserVersion', 'text']);
    expect(JSON.stringify(buildOcrStructure(markdown).structure)).toBe(JSON.stringify(built.structure));
  });

  it('supports configurable watermark blacklist and repeated cross-page header/footer detection', () => {
    const markdown = [
      '# 第 1 页',
      '甲方合同专用纸',
      '第一条 合同标的',
      '正文第一页内容。',
      '第 1 页 共 2 页',
      '某某内部扫描水印',
      '# 第 2 页',
      '甲方合同专用纸',
      '第二条 交付',
      '正文第二页内容。',
      '第 2 页 共 2 页',
    ].join('\n');
    const defaultBuilt = buildOcrStructure(markdown);
    expect(defaultBuilt.structure.blocks.map((block) => block.text)).not.toContain('甲方合同专用纸');
    expect(defaultBuilt.structure.blocks.map((block) => block.text)).not.toContain('第 1 页 共 2 页');
    // 非默认品牌水印需通过配置黑名单过滤（默认可配置而非只硬编码一条）
    expect(defaultBuilt.structure.blocks.some((block) => block.text === '某某内部扫描水印')).toBe(true);
    const configured = buildOcrStructure(markdown, { watermarkBlacklist: ['某某内部扫描水印'] });
    expect(configured.structure.blocks.map((block) => block.text)).toEqual([
      '第一条 合同标的',
      '正文第一页内容。',
      '第二条 交付',
      '正文第二页内容。',
    ]);
    expect(configured.structure.text).toBe(markdown);
    expect(configured.structure.pages?.map((page) => page.page)).toEqual([1, 2]);
  });

  it('routes the real CamScanner OCR markdown through document.read includeStructure (clean blocks, 5 pages, stable text sha)', async () => {
    const dir = await tempDir();
    const path = join(dir, 'camscanner-scan.jpg');
    await writeFile(path, Buffer.from([0xff, 0xd8, 0xff]));
    const markdown = await readFile(join(fixtures, 'contract-review/ocr/camscanner-xr-invitation.md'), 'utf8');
    const out = await executeDocumentRead(
      { documents: [path], includeStructure: true },
      ctx,
      {
        enqueueParse: vi.fn(async () => ({
          markdown,
          pages: [
            { page: 1, score: 0.98 },
            { page: 2, score: 0.99 },
            { page: 3, score: 0.96 },
            { page: 4, score: 0.99 },
            { page: 5, score: 0.99 },
          ],
        })),
        needsDocumentParse: () => false,
        ensureDocumentParse: async () => {},
        diskFreeBytes: async () => 10 * 1024 ** 3,
      },
    );
    expect(out.ok).toBe(true);
    const data = out.data as ParsedDocument;
    expect(data.engine).toBe('structure');
    expect(data.text).toBe(markdown);
    expect(data.structure?.text).toBe(markdown);
    expect(createHash('sha256').update(data.structure!.text).digest('hex'))
      .toBe('155cb14d21b3ad8775bc346528438375a2166939c1933fd0599cc2e39654f22e');
    expect(data.structure?.pages?.map((page) => page.page)).toEqual([1, 2, 3, 4, 5]);
    expect(data.structure?.blocks.some((block) => block.text.includes('# 第'))).toBe(false);
    expect(data.structure?.blocks.some((block) => block.text.includes('扫描全能王') || block.text.includes('3亿人都在用的扫描App'))).toBe(false);
  });

  it('routes OCR markdown through document.read includeStructure with page-level anchors (no bbox)', async () => {
    const dir = await tempDir();
    const path = join(dir, 'scan.jpg');
    await writeFile(path, Buffer.from([0xff, 0xd8, 0xff]));
    const markdown = '# 第 1 页\n扫描件第一页正文\n# 第 2 页\n扫描件第二页正文';
    const out = await executeDocumentRead(
      { documents: [path], includeStructure: true },
      ctx,
      {
        enqueueParse: vi.fn(async () => ({ markdown, pages: [{ page: 1, score: 0.9 }, { page: 2, score: 0.9 }] })),
        needsDocumentParse: () => false,
        ensureDocumentParse: async () => {},
        diskFreeBytes: async () => 10 * 1024 ** 3,
      },
    );
    expect(out.ok).toBe(true);
    const data = out.data as ParsedDocument;
    expect(data.engine).toBe('structure');
    expect(data.structure?.text).toBe(markdown);
    expect(data.structure?.pages?.map((page) => page.page)).toEqual([1, 2]);
    expect(data.structure?.blocks.some((block) => block.page === 2 && block.text.includes('第二页'))).toBe(true);
    // 不伪造 bbox 字段
    for (const block of data.structure?.blocks ?? []) {
      expect((block as unknown as { bbox?: unknown }).bbox).toBeUndefined();
      expect((block.locator as unknown as { bbox?: unknown } | undefined)?.bbox).toBeUndefined();
    }
  });

  it('builds PDF structure with item line grouping when pageItems are present', () => {
    const pages = ['First line Second line', 'Page two'];
    const text = '# 第 1 页\nFirst line Second line\n\n# 第 2 页\nPage two';
    const built = buildPdfStructure({
      text,
      pages,
      pageItems: [
        {
          page: 1,
          width: 612,
          height: 792,
          items: [
            { str: 'First line', transform: [12, 0, 0, 12, 72, 720], width: 60, height: 12, hasEOL: true, itemIndex: 0 },
            { str: 'Second line', transform: [12, 0, 0, 12, 72, 700], width: 70, height: 12, itemIndex: 1 },
          ],
        },
        {
          page: 2,
          width: 612,
          height: 792,
          items: [{ str: 'Page two', transform: [12, 0, 0, 12, 72, 720], width: 50, height: 12, itemIndex: 0 }],
        },
      ],
    });
    expect(built.structure.text).toBe(text);
    const paragraphs = built.structure.blocks.filter((block) => block.kind === 'paragraph');
    expect(paragraphs.map((block) => block.text)).toEqual(['First line', 'Second line', 'Page two']);
    expect(paragraphs.map((block) => block.locator?.itemIndex)).toEqual([0, 1, 0]);
    assertStructureInvariants(built.structure, text);
  });
});

afterEach(cleanup);

describe('OCR noise options wiring through document.read (review non-blocking #3)', () => {
  it('passes deps.ocrNoiseFilter blacklist to buildOcrStructure', async () => {
    const dir = await tempDir();
    const path = join(dir, 'custom-watermark.jpg');
    await writeFile(path, Buffer.from([0xff, 0xd8, 0xff]));
    const markdown = '# 第 1 页\n第一条 合同标的\n正文第一页。\n某某专属水印ABC';
    const out = await executeDocumentRead(
      { documents: [path], includeStructure: true },
      ctx,
      {
        enqueueParse: vi.fn(async () => ({ markdown, pages: [{ page: 1, score: 0.9 }] })),
        needsDocumentParse: () => false,
        ensureDocumentParse: async () => {},
        diskFreeBytes: async () => 10 * 1024 ** 3,
        ocrNoiseFilter: { watermarkBlacklist: ['某某专属水印ABC'] },
      },
    );
    expect(out.ok).toBe(true);
    const data = out.data as ParsedDocument;
    expect(data.structure?.blocks.map((block) => block.text)).toEqual(['第一条 合同标的', '正文第一页。']);
    expect(data.structure?.text).toBe(markdown);
  });
});
