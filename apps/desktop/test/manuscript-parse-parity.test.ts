/**
 * Q3 / 附录 C5：块边界 parity（防假绿）。
 *
 * serialize 只吃 blocks、不吃原始字节；round-trip 必须逐字节还原（CRLF 折叠是唯一
 * 允许的变化）。mutate 测试改一个块的内容，锚点写法与周边空白变体必须原样保持。
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  chapterLevel,
  firstBlockAnchorIndex,
  isBlockAnchorLine,
  isStructuralLine,
  normalizeNewlines,
  parseBlocks,
  parseManuscript,
  plainChapterTitle,
  serializeBlocks,
  stripRepeatedChapterHeading,
} from '../shared/manuscript/parse.js';
import {
  parseBlocks as legacyParseBlocks,
  serializeBlocks as legacySerializeBlocks,
} from '../agents/bid-writing/surface/block-merge.js';

/** 仓库根（`__dirname` = `apps/desktop/test`）。 */
const REPO_ROOT = resolve(__dirname, '../../..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', 'coverage']);

/** 递归收集源码（仓库相对、posix）。 */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
        continue;
      }
      if (!/\.(?:ts|tsx)$/.test(entry.name) || /\.d\.ts$/.test(entry.name)) continue;
      out.push(relative(REPO_ROOT, full).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out.sort();
}

/** 去掉注释后只剩「转发一行 export」的文件 = 搬迁留下的桩。 */
function isReexportStub(source: string): boolean {
  const code = String(source ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const one = /export\s+(?:type\s+)?(?:\*\s*(?:as\s+\w+\s*)?|\{[^}]*\})\s*from\s*'[^']+';?/g;
  return one.test(code) && code.replace(one, '').trim() === '';
}

const LF = [
  '前言（第一个锚点之前的正文）',
  '',
  '<!-- block:blk-5-1 -->',
  '第一块正文，行尾有空格   ',
  '',
  '',
  '<!--block:blk-5-2-->',
  '第二块正文',
  '  <!-- block:blk-5-3 -->',
  '第三块正文',
  '',
].join('\n');

const CRLF = LF.replace(/\n/g, '\r\n');

describe('块边界 parse/serialize', () => {
  it('round-trip 字节不变（LF 夹具严格相等）', () => {
    expect(serializeBlocks(parseBlocks(LF))).toBe(LF);
  });

  it('CRLF 夹具：折叠成 LF 后其余字节一个不改', () => {
    expect(serializeBlocks(parseBlocks(CRLF))).toBe(normalizeNewlines(CRLF));
    expect(normalizeNewlines(CRLF)).toBe(LF);
  });

  it('锚点写法原样保留（带空格 / 不带空格 / 缩进）', () => {
    const anchors = parseBlocks(LF).map((block) => block.anchor);
    expect(anchors).toEqual([
      '<!-- block:blk-5-1 -->',
      '<!--block:blk-5-2-->',
      '<!-- block:blk-5-3 -->',
    ]);
  });

  it('块边界与三方合并的旧入口逐项一致（只吃同一份边界，且保留 lead/anchor 元数据）', () => {
    const shared = parseBlocks(LF).map(({ id, content }) => ({ id, content }));
    const legacy = legacyParseBlocks(LF);
    expect(legacy.map(({ id, content }) => ({ id, content }))).toEqual(shared);
    expect(legacy[0]?.lead).toBe(LF.slice(0, LF.indexOf('<!-- block:blk-5-1 -->')));
    expect(legacy[0]?.anchor).toBe('<!-- block:blk-5-1 -->');
    expect(legacySerializeBlocks(legacy)).toBe(LF);
  });

  it('mutate：改一个块的内容，锚点与周边空白变体逐字保持', () => {
    const blocks = parseBlocks(LF);
    const target = blocks.find((block) => block.id === 'blk-5-2')!;
    target.content = target.content.replace('第二块正文', '第二块正文（补充）');
    const expected = LF.replace('第二块正文', '第二块正文（补充）');
    expect(serializeBlocks(blocks)).toBe(expected);
    // 再解析一次：块 id 序列不变，改的只是内容。
    expect(parseBlocks(serializeBlocks(blocks)).map((block) => block.id))
      .toEqual(parseBlocks(LF).map((block) => block.id));
    // 锚点注释字面量与改写前逐字相同。
    expect(expected.match(/<!--\s*block:[^\s>]+\s*-->/g)).toEqual(
      LF.match(/<!--\s*block:[^\s>]+\s*-->/g),
    );
  });

  it('没有锚点的正文：不造块（调用方自己决定兜底），也不丢原文', () => {
    expect(parseBlocks('没有任何锚点的正文\n第二行')).toEqual([]);
  });

  it('手工合成的块仍按老口径写出锚点（不要求原文）', () => {
    expect(serializeBlocks([{ id: 'blk-1', content: '内容一' }])).toBe('<!-- block:blk-1 -->\n内容一\n');
  });
});

// ── 追加：CRLF / 边角落 + 章头口径 + 「只有一套」静态守卫 ────────────────────

const CRLF_ONLY = [
  '<!-- block:blk-7-1 -->',
  '第一块\r',
  '<!--block:blk-7-2-->',
  '第二块',
].join('\r\n');

describe('块边界：CRLF 变体与边角落', () => {
  it('CRLF 夹具 mutate 一个块：折叠后其余字节一个不改，锚点写法原样', () => {
    const blocks = parseBlocks(CRLF_ONLY);
    blocks[1].content = blocks[1].content.replace('第二块', '第二块（改）');
    const out = serializeBlocks(blocks);
    expect(out).toBe(normalizeNewlines(CRLF_ONLY).replace('第二块', '第二块（改）'));
    expect(out).not.toContain('\r');
    expect(out.match(/<!--\s*block:[^\s>]+\s*-->/g)).toEqual(
      ['<!-- block:blk-7-1 -->', '<!--block:blk-7-2-->'],
    );
  });

  it('锚点在文件末尾（没有行尾换行）也 round-trip', () => {
    const text = '<!-- block:blk-9 -->\n尾块没有换行';
    expect(serializeBlocks(parseBlocks(text))).toBe(text);
  });

  it('同一 id 出现两次：两块都保留，serialize 不合并、不丢字节', () => {
    const text = '<!-- block:dup -->\n甲\n<!-- block:dup -->\n乙\n';
    expect(parseBlocks(text).map((block) => block.content)).toEqual(['\n甲\n', '\n乙\n']);
    expect(serializeBlocks(parseBlocks(text))).toBe(text);
  });

  it('锚点行判定与「首个锚点下标」只认行首锚点（行内提到不算）', () => {
    expect(isBlockAnchorLine('<!-- block:blk-8-5 -->')).toBe(true);
    expect(isBlockAnchorLine('  <!--block:blk-8-5-->  ')).toBe(true);
    expect(isBlockAnchorLine('正文 <!-- block:blk-8-5 -->')).toBe(false);
    expect(isBlockAnchorLine('<!-- 注释 -->')).toBe(false);
    const text = '已完成 8.5 的正文，下面是补丁：\n\n<!-- block:blk-8-5 -->\n正文';
    expect(firstBlockAnchorIndex(text)).toBe(text.indexOf('<!-- block:'));
    expect(firstBlockAnchorIndex('没有锚点')).toBe(-1);
  });
});

describe('章头口径（阅读态与导出同一份）', () => {
  const CASES: Array<[string, string, string]> = [
    ['## 5.2 总体架构\n\n架构正文', '总体架构', '架构正文'],
    ['# 一、厂商报名表\n\n占位说明', '厂商报名表', '占位说明'],
    ['# 第五章 技术方案\n\n方案正文', '技术方案', '方案正文'],
    ['## 5.2 别的标题\n\n正文', '总体架构', '## 5.2 别的标题\n\n正文'],
    ['# 投标函\n', '投标函', '# 投标函\n'],
    ['正文在前\n\n## 5.2 总体架构', '总体架构', '正文在前\n\n## 5.2 总体架构'],
  ];

  it('重复的章标题让位，其余逐字保留（LF）', () => {
    for (const [content, title, expected] of CASES) {
      expect(stripRepeatedChapterHeading(content, title), `${content} / ${title}`).toBe(expected);
    }
  });

  it('CRLF 夹具同一结论（折叠成 LF 后逐字相等）', () => {
    for (const [content, title] of CASES) {
      const crlf = stripRepeatedChapterHeading(content.replace(/\n/g, '\r\n'), title);
      // CRLF 折叠成 LF 是唯一允许的字节变化（没被剥掉时原文照回）。
      expect(normalizeNewlines(crlf)).toBe(stripRepeatedChapterHeading(content, title));
    }
  });

  it('素文只按编号与空白归一（同一条规则算两遍结果不变）', () => {
    expect(plainChapterTitle('5.2 总体架构')).toBe('总体架构');
    expect(plainChapterTitle('第5章 总体架构')).toBe('总体架构');
    expect(plainChapterTitle('一、总体架构')).toBe('总体架构');
    expect(plainChapterTitle(plainChapterTitle('第 5.2 节 总体架构'))).toBe('总体架构');
    expect(chapterLevel('5')).toBe(1);
    expect(chapterLevel('5.2')).toBe(2);
    expect(chapterLevel('5.2.1')).toBe(3);
  });

  it('屏幕上丢掉的标题 = 导出丢掉的标题（阅读态与 parseManuscript 同一判断）', () => {
    const markdown = '## 5.2 总体架构\n\n架构正文\n\n### 5.2.1 子标题\n\n正文';
    const reading = stripRepeatedChapterHeading(markdown, '总体架构');
    const exported = parseManuscript([{ title: '总体架构', markdown }]);
    const headingTexts = exported.filter((block) => block.kind === 'heading').map((block) => block.text);
    // 导出侧丢了重复章标题，也保留了真正的小标题；阅读态拿到的是同一段正文。
    // 章标题本身 + 真正的小标题；重复的 `## 5.2 总体架构` 已被跳过。
    expect(headingTexts).toEqual(['总体架构', '5.2.1 子标题']);
    expect(parseManuscript([{ title: '总体架构', markdown: reading }]).map((block) => JSON.stringify(block)))
      .toEqual(exported.map((block) => JSON.stringify(block)));
  });
});

/**
 * 必须保留的转发桩：只列在 `shared/bid-project` 搬迁时留下的兼容入口。
 * 每一条都要有理由与**到期期次**，没有到期日的条目不算理由。
 */
const KEPT_STUBS: ReadonlyArray<{ file: string; why: string; until: string }> = [
  {
    file: 'apps/desktop/agents/bid-writing/surface/chapter-status.ts',
    why: '`shared/bid-project` 搬迁的兼容入口：智能体层多处仍写 `./chapter-status.js`，本期只换图表桩，不动 bid-project 调用点。',
    until: '0.2.0',
  },
  {
    file: 'apps/desktop/agents/bid-writing/surface/material-import.ts',
    why: '同上：素材导入的纯逻辑在 `shared/bid-project`，智能体层只是转发。',
    until: '0.2.0',
  },
  {
    file: 'apps/desktop/agents/bid-writing/surface/project-index.ts',
    why: '同上：项目索引的读路径（列表页逐项目读摘要走它），实现已在 `shared/bid-project`。',
    until: '0.2.0',
  },
  {
    file: 'apps/desktop/agents/bid-writing/surface/project-list-cache.ts',
    why: '同上：列表页缓存（主进程也在用它，指向同一份实现）。',
    until: '0.2.0',
  },
  {
    file: 'apps/desktop/agents/bid-writing/surface/project-store.ts',
    why: '同上：`project.json` 的唯一写路径；34 处调用点，单独一期改完。',
    until: '0.2.0',
  },
  {
    file: 'apps/desktop/agents/bid-writing/surface/tender-handoff.ts',
    why: '同上：招标雷达交接单的读取（判重与落盘口径在 shared，智能体层只转发）。',
    until: '0.2.0',
  },
];

describe('只有一套：不许再长出第二处块/章头解析', () => {
  const repo = REPO_ROOT;
  const roots = ['apps/desktop/agents', 'apps/desktop/shared', 'apps/desktop/electron', 'apps/desktop/src', 'packages'];
  const files = roots.flatMap((root) => sourceFiles(join(repo, root)));
  const read = (file: string) => readFileSync(join(repo, file), 'utf8');

  it('锚点语法的字面量只出现在 shared/manuscript/parse.ts（防止第三套正则长回来）', () => {
    const containing = files.filter((file) => read(file).includes('block:([^\\s>]'));
    expect(containing).toEqual(['apps/desktop/shared/manuscript/parse.ts']);
  });

  it('「结构行」判定也只有一份（`isStructuralLine`）：不再各写 `/^<!--.*-->$/`', () => {
    expect(isStructuralLine('<!-- block:blk-1 -->')).toBe(true);
    expect(isStructuralLine('  <!--block:blk-1-->  ')).toBe(true);
    expect(isStructuralLine('<!-- 备注 -->')).toBe(true);
    expect(isStructuralLine('## 标题')).toBe(false);
    expect(isStructuralLine('')).toBe(false);
    // 这条写法只允许出现在 parse.ts（实现本身用 startsWith/endsWith，这里只被注释提到）；谁再抄去用就红。
    expect(files.filter((file) => read(file).includes('<!--.*-->')))
      .toEqual(['apps/desktop/shared/manuscript/parse.ts']);
  });

  it('章头实现只在 shared/manuscript/parse.ts（chapter-heads 已删）', () => {
    const owners = files.filter((file) =>
      /export function (stripRepeatedChapterHeading|plainChapterTitle|chapterLevel|leadingRepeatedHeading)\b/.test(read(file)));
    expect(owners).toEqual(['apps/desktop/shared/manuscript/parse.ts']);
  });

  it('agents/ 与 shared/ 里没有多余的转发桩（图表桩已清零，只留 bid-project 兼容入口）', () => {
    const targets = ['apps/desktop/agents', 'apps/desktop/shared'].flatMap((root) => sourceFiles(join(repo, root)));
    const stubs = targets.filter((file) => isReexportStub(read(file)));
    // 白名单逐条比对：既有新桩变红，又有「删了没改名单」变红。
    expect(stubs.sort()).toEqual(KEPT_STUBS.map((entry) => entry.file).sort());
    for (const entry of KEPT_STUBS) {
      expect(entry.why.length, `${entry.file} 的保留理由太短`).toBeGreaterThan(20);
      expect(entry.until, `${entry.file} 缺到期期次`).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });
});
