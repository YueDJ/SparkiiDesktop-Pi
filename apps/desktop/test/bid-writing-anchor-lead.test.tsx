/**
 * BUG-1 regression: content before the first block anchor (`lead`) must stay
 * visible across preview, export and health checks.
 *
 * Old anchored files may start with prose/tables before `<!-- block:... -->`
 * (the anchor is inserted later, or copied from an old project). Shared
 * parseBlocks keeps that slice in `blocks[0].lead`; the old preview adapter
 * dropped it, so the opening content disappeared from the WYSIWYG view.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import type { ComponentProps } from 'react';
import { cleanup, render } from '@testing-library/react';
import WysiwygEditor from '../agents/bid-writing/surface/wysiwyg.js';
import {
  addBlockAnchors,
  parseBlocks as sharedParseBlocks,
  serializeBlocks as sharedSerializeBlocks,
} from '../shared/manuscript/parse.js';
import {
  addBlockAnchors as legacyAddBlockAnchors,
  parseBlocks as legacyParseBlocks,
  serializeBlocks as legacySerializeBlocks,
  threeWayMerge,
} from '../agents/bid-writing/surface/block-merge.js';
import { compileDocx, parseManuscript } from '../electron/main/security/docx-compile-service.js';
import { manuscriptHealthFindings } from '../agents/bid-writing/surface/manuscript-health.js';
import { tableWith } from './docx-xml.js';
import { zipText } from './zip-entry.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

beforeEach(() => {
  (window as any).sparkii = {};
});

const LEAD_FIXTURE = [
  '# 锚点前导测试',
  '',
  '前导段落应当可见 ANCHOR_LEAD_SENTINEL',
  '',
  '<!-- block:blk-lead-2 -->',
  '',
  '锚点后的正文。',
].join('\n');

function renderWysiwyg(props: Partial<ComponentProps<typeof WysiwygEditor>> = {}) {
  return render(
    <WysiwygEditor
      value={LEAD_FIXTURE}
      sessionId="s-lead"
      onChange={() => {}}
      onEditFigure={() => {}}
      placeholder="正文"
      {...props}
    />,
  ).container;
}

async function compileMarkdown(markdown: string) {
  const r = await compileDocx([{ title: '技术方案', markdown }], [], '测试投标文件');
  expect(r.ok, r.error ?? r.code).toBe(true);
  return zipText(r.docx!, 'word/document.xml');
}

const textNodes = (xml: string): string[] =>
  [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);

describe('BUG-1: content before first block anchor survives every consumer', () => {
  it('shared/legacy parseBlocks expose lead and round-trip the file byte-for-byte', () => {
    const shared = sharedParseBlocks(LEAD_FIXTURE);
    expect(shared).toHaveLength(1);
    expect(shared[0].id).toBe('blk-lead-2');
    expect(shared[0].lead).toBe('# 锚点前导测试\n\n前导段落应当可见 ANCHOR_LEAD_SENTINEL\n\n');
    expect(sharedSerializeBlocks(shared)).toBe(LEAD_FIXTURE);

    const legacy = legacyParseBlocks(LEAD_FIXTURE);
    expect(legacy).toHaveLength(1);
    expect(legacy[0].lead).toBe(shared[0].lead);
    expect(legacy[0].anchor).toBe('<!-- block:blk-lead-2 -->');
    expect(legacySerializeBlocks(legacy)).toBe(LEAD_FIXTURE);
  });

  it('preview renders the lead before the first anchor in single-chapter and whole-manuscript views', () => {
    const single = renderWysiwyg();
    const singleText = single.textContent ?? '';
    expect(singleText).toContain('前导段落应当可见 ANCHOR_LEAD_SENTINEL');
    expect(singleText).toContain('锚点后的正文。');
    expect(singleText).not.toContain('blk-lead-2');
    expect(single.querySelectorAll('.bw-block-view').length).toBeGreaterThanOrEqual(1);
    cleanup();

    const doc = {
      chapterId: '5',
      markdown: LEAD_FIXTURE,
      heads: [{ chapterId: '5', title: '锚点前导测试', blockId: 'blk-lead-2', level: 1 }],
    };
    const full = renderWysiwyg({ value: '', chapters: [doc] });
    const fullText = full.textContent ?? '';
    expect(fullText).toContain('前导段落应当可见 ANCHOR_LEAD_SENTINEL');
    expect(fullText).toContain('锚点后的正文。');
    expect(fullText).not.toContain('<!-- block:');
    // BLOCK-1: chapter head comes before lead content and strips the repeated title.
    const head = full.querySelector('[data-chapter-head]') as HTMLElement;
    expect(head).toBeTruthy();
    expect(fullText.indexOf('第 5 章')).toBeLessThan(fullText.indexOf('前导段落应当可见 ANCHOR_LEAD_SENTINEL'));
    expect(fullText.indexOf('锚点前导测试')).toBeLessThan(fullText.indexOf('前导段落应当可见 ANCHOR_LEAD_SENTINEL'));
    expect((fullText.match(/锚点前导测试/g) ?? []).length).toBe(1);
    const sentinel = [...full.querySelectorAll('.bw-block')]
      .find((node) => (node.textContent ?? '').includes('ANCHOR_LEAD_SENTINEL'))!;
    expect(head.compareDocumentPosition(sentinel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('multiple anchors keep lead and every block visible; anchors are never printed', () => {
    const md = [
      'LEAD_BEFORE_ALL',
      '',
      '<!-- block:a -->',
      '',
      'BLOCK_A_CONTENT',
      '',
      '<!-- block:b -->',
      '',
      'BLOCK_B_CONTENT',
      '',
    ].join('\n');
    const container = renderWysiwyg({ value: md });
    const text = container.textContent ?? '';
    expect(text).toContain('LEAD_BEFORE_ALL');
    expect(text).toContain('BLOCK_A_CONTENT');
    expect(text).toContain('BLOCK_B_CONTENT');
    expect(text).not.toContain('block:a');
    expect(text).not.toContain('block:b');
    expect(sharedParseBlocks(md)[0].lead).toBe('LEAD_BEFORE_ALL\n\n');
  });

  it('anchor before a table: lead + table render, export and health agree', async () => {
    const md = [
      '前导说明 ANCHOR_LEAD_BEFORE_TABLE',
      '',
      '<!-- block:tbl-1 -->',
      '表：设备清单',
      '| 设备 | 数量 |',
      '| --- | --- |',
      '| 交换机 | 2 |',
    ].join('\n');
    const container = renderWysiwyg({ value: md });
    expect(container.textContent).toContain('ANCHOR_LEAD_BEFORE_TABLE');
    expect(container.querySelectorAll('.bw-block-view table')).toHaveLength(1);
    expect(container.querySelector('.bw-block-view table')?.textContent).toContain('交换机');
    cleanup();

    const blocks = parseManuscript([{ title: '技术方案', markdown: md }]);
    expect(blocks.filter((b) => b.kind === 'paragraph').map((b) => b.text).join('\n')).toContain('ANCHOR_LEAD_BEFORE_TABLE');
    expect(blocks.filter((b) => b.kind === 'table')).toHaveLength(1);
    const xml = await compileMarkdown(md);
    expect(textNodes(xml).join('')).toContain('ANCHOR_LEAD_BEFORE_TABLE');
    expect(textNodes(xml).join('')).toContain('交换机');
    expect(tableWith(xml, '交换机')).toContain('<w:tbl>');
    const codes = manuscriptHealthFindings([{ title: '技术方案', markdown: md }]).map((f) => f.code);
    expect(codes).not.toContain('TABLE_CAPTION_MISSING');
    expect(codes).not.toContain('TABLE_MALFORMED');
    expect(codes).not.toContain('NO_SOURCE');
  });

  it('table before the first anchor (lead table): preview, export and health keep it', async () => {
    const md = [
      '表：前导设备表',
      '| 设备 | 数量 |',
      '| --- | --- |',
      '| 交换机 | 2 |',
      '',
      '<!-- block:blk-1 -->',
      '',
      '锚点后的正文 ANCHOR_LEAD_AFTER_TABLE。',
    ].join('\n');
    const container = renderWysiwyg({ value: md });
    expect(container.querySelectorAll('.bw-block-view table')).toHaveLength(1);
    expect(container.querySelector('.bw-block-view table')?.textContent).toContain('交换机');
    expect(container.textContent).toContain('ANCHOR_LEAD_AFTER_TABLE');
    cleanup();

    const blocks = parseManuscript([{ title: '技术方案', markdown: md }]);
    expect(blocks.filter((b) => b.kind === 'table')).toHaveLength(1);
    expect(blocks.some((b) => b.kind === 'paragraph' && b.text.includes('ANCHOR_LEAD_AFTER_TABLE'))).toBe(true);
    const xml = await compileMarkdown(md);
    expect(tableWith(xml, '交换机')).toContain('<w:tbl>');
    expect(textNodes(xml).join('')).toContain('ANCHOR_LEAD_AFTER_TABLE');
    const codes = manuscriptHealthFindings([{ title: '技术方案', markdown: md }]).map((f) => f.code);
    expect(codes).not.toContain('TABLE_CAPTION_MISSING');
    expect(codes).not.toContain('TABLE_MALFORMED');
    expect(codes).not.toContain('NO_SOURCE');
  });

  it('no-anchor file keeps all content in preview, export and health', async () => {
    const md = [
      '# 无锚点章节',
      '',
      '无锚点正文 NO_ANCHOR_SENTINEL',
      '',
      '表：设备',
      '| 设备 | 数量 |',
      '| --- | --- |',
      '| 路由器 | 4 |',
    ].join('\n');
    expect(sharedParseBlocks(md)).toEqual([]);
    expect(legacyParseBlocks(md)).toEqual([]);
    const container = renderWysiwyg({ value: md });
    expect(container.textContent).toContain('NO_ANCHOR_SENTINEL');
    expect(container.querySelectorAll('.bw-block-view table')).toHaveLength(1);
    cleanup();

    const blocks = parseManuscript([{ title: '无锚点章节', markdown: md }]);
    expect(blocks.some((b) => b.kind === 'paragraph' && b.text.includes('NO_ANCHOR_SENTINEL'))).toBe(true);
    expect(blocks.filter((b) => b.kind === 'table')).toHaveLength(1);
    const xml = await compileMarkdown(md);
    expect(tableWith(xml, '路由器')).toContain('<w:tbl>');
    expect(textNodes(xml).join('')).toContain('NO_ANCHOR_SENTINEL');
    const codes = manuscriptHealthFindings([{ title: '无锚点章节', markdown: md }]).map((f) => f.code);
    expect(codes).not.toContain('TABLE_CAPTION_MISSING');
    expect(codes).not.toContain('NO_SOURCE');
  });

  it('health checks content before the first anchor (not only anchored blocks)', () => {
    const md = [
      '要不要我把没有正文的章节批量退回 todo？',
      '',
      '<!-- block:blk-1 -->',
      '',
      '锚点后的正常正文。',
    ].join('\n');
    const findings = manuscriptHealthFindings([{ title: '技术方案', markdown: md }]);
    const dialogue = findings.find((f) => f.code === 'DIALOGUE');
    expect(dialogue).toBeTruthy();
    expect(dialogue!.line).toBe(1);
    expect(dialogue!.excerpt).toContain('要不要我');
  });

  it('threeWayMerge preserves the ledger lead text when rebuilding merged markdown', () => {
    const base = ['前言 LEAD_MERGE', '', '<!-- block:a -->', '原文', ''].join('\n');
    const patch = ['<!-- block:a -->', 'AI新文', ''].join('\n');
    const out = threeWayMerge(base, base, patch);
    expect(out.conflicts).toEqual([]);
    expect(out.merged.startsWith('前言 LEAD_MERGE\n\n')).toBe(true);
    expect(out.merged).toContain('AI新文');
    expect(sharedParseBlocks(out.merged)[0].lead).toBe('前言 LEAD_MERGE\n\n');
    // Conflict path must not drop lead either.
    const current = ['前言 LEAD_MERGE', '', '<!-- block:a -->', '用户手改', ''].join('\n');
    const conflict = threeWayMerge(base, current, patch);
    expect(conflict.conflicts).toEqual(['a']);
    expect(conflict.merged.startsWith('前言 LEAD_MERGE\n\n')).toBe(true);
  });

  it('anchor migration keeps every byte of content and writes no orphan lead', () => {
    const unanchored = ['前导段 ADD_ANCHORS_LEAD', '', '第二段 ADD_ANCHORS_BODY'].join('\n');
    const anchored = legacyAddBlockAnchors(unanchored, (index) => `blk-${index + 1}`);
    expect(anchored).toContain('前导段 ADD_ANCHORS_LEAD');
    expect(anchored).toContain('第二段 ADD_ANCHORS_BODY');
    const parsed = sharedParseBlocks(anchored);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].lead ?? '').toBe('');
    expect(parsed.map((b) => b.content.trim())).toEqual(['前导段 ADD_ANCHORS_LEAD', '第二段 ADD_ANCHORS_BODY']);

    const withOldAnchor = ['旧前导 OLD_LEAD', '', '<!-- block:old -->', '', '旧块正文'].join('\n');
    const migrated = addBlockAnchors(withOldAnchor, (index) => `new-${index + 1}`);
    expect(migrated).not.toContain('old');
    expect(migrated).toContain('旧前导 OLD_LEAD');
    expect(migrated).toContain('旧块正文');
    expect(sharedSerializeBlocks(sharedParseBlocks(migrated))).toBe(migrated);
  });

  it('first anchor splitting table header/separator/body keeps one real table with caption across preview/export/health', async () => {
    const cases = [
      {
        name: 'header|separator',
        md: [
          '表：设备清单',
          '| 设备 | 数量 |',
          '<!-- block:tbl-a -->',
          '| --- | --- |',
          '| 交换机 | 2 |',
        ].join('\n'),
      },
      {
        name: 'body|rows',
        md: [
          '表：设备清单',
          '| 设备 | 数量 |',
          '| --- | --- |',
          '<!-- block:tbl-b -->',
          '| 交换机 | 2 |',
        ].join('\n'),
      },
    ];
    for (const item of cases) {
      const container = renderWysiwyg({ value: item.md });
      const tables = container.querySelectorAll('.bw-block-view table');
      expect(tables, item.name).toHaveLength(1);
      expect(tables[0].textContent, item.name).toContain('交换机');
      expect(tables[0].querySelectorAll('tbody tr'), item.name).toHaveLength(1);
      expect(container.querySelector('.bw-table-caption')?.textContent ?? '', item.name).toContain('表：设备清单');
      expect(container.querySelector('.bw-table-degraded'), item.name).toBeNull();
      expect(container.textContent, item.name).not.toContain('| 设备 | 数量 |');
      cleanup();

      const blocks = parseManuscript([{ title: '技术方案', markdown: item.md }]);
      const table = blocks.find((b) => b.kind === 'table');
      expect(table?.kind, item.name).toBe('table');
      if (table?.kind === 'table') {
        expect(table.caption, item.name).toBe('设备清单');
        expect(table.header, item.name).toEqual(['设备', '数量']);
        expect(table.rows, item.name).toEqual([['交换机', '2']]);
        expect(table.diagnostics?.map((d) => d.code), item.name).toContain('ANCHOR_SPLIT');
      }
      const r = await compileDocx([{ title: '技术方案', markdown: item.md }], [], '测试投标文件');
      expect(r.ok, r.error ?? r.code).toBe(true);
      const xml = zipText(r.docx!, 'word/document.xml');
      const tableXml = tableWith(xml, '交换机');
      expect(tableXml, item.name).toContain('<w:tbl>');
      expect((tableXml.match(/<w:tr>/g) ?? []).length, item.name).toBe(2);
      expect(r.warnings.some((w) => w.includes('ANCHOR_SPLIT')), item.name).toBe(true);
      const findings = manuscriptHealthFindings([{ title: '技术方案', markdown: item.md }]);
      expect(findings.map((f) => f.code), item.name).toContain('TABLE_MALFORMED');
      expect(findings.map((f) => f.code), item.name).not.toContain('TABLE_CAPTION_MISSING');
    }
  });

  it('first anchor between caption and table keeps the caption in preview/export and no false health errors', async () => {
    const md = [
      '表：设备清单',
      '<!-- block:tbl-c -->',
      '| 设备 | 数量 |',
      '| --- | --- |',
      '| 交换机 | 2 |',
    ].join('\n');
    const container = renderWysiwyg({ value: md });
    expect(container.querySelectorAll('.bw-block-view table')).toHaveLength(1);
    expect(container.querySelector('.bw-table-caption')?.textContent ?? '').toContain('表：设备清单');
    expect(container.querySelectorAll('.bw-block-view tbody tr')).toHaveLength(1);
    cleanup();

    const blocks = parseManuscript([{ title: '技术方案', markdown: md }]);
    const table = blocks.find((b) => b.kind === 'table');
    expect(table?.kind).toBe('table');
    if (table?.kind === 'table') expect(table.caption).toBe('设备清单');
    const r = await compileDocx([{ title: '技术方案', markdown: md }], [], '测试投标文件');
    expect(r.ok, r.error ?? r.code).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    expect(tableWith(xml, '交换机')).toContain('<w:tbl>');
    const codes = manuscriptHealthFindings([{ title: '技术方案', markdown: md }]).map((f) => f.code);
    expect(codes).not.toContain('TABLE_CAPTION_MISSING');
    expect(codes).not.toContain('TABLE_MALFORMED');
    expect(codes).not.toContain('NO_SOURCE');
  });
});
