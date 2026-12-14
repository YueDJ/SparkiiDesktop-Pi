/**
 * P2b：素材占位（`![营业执照（副本）](pending:营业执照（副本）)`）。
 *
 * 这个套件锁四件事：
 *  1. 语法：`pending:名称` / `pending:名称?建议：…` 拆得对，非占位引用一律不管；
 *  2. 占位图：版心宽 × 0.32 版心高（577 × 261），四行字齐全（名称 / 建议 / 可双击替换 /
 *     替换后版面自动调整），灰虚线框在，且字色字号来自共用外框（不另起一套规范）；
 *  3. 去重：同一素材名多处引用只渲染一张、只提醒一次；文件名由名称决定（同名同文件）；
 *  4. 导出体检：`本稿有 N 处素材待插入：…` 这条要能被识别成「提醒」而不是「错误」，
 *     并且改写后的正文进 `compileDocx` 后确实占一个图号（图号各自独立）。
 */
import { describe, it, expect, vi } from 'vitest';
import { FIGURE_CAP_BASIS_PX } from '../shared/figure-size.js';
import {
  DEFAULT_PENDING_HINT,
  PLACEHOLDER_HEIGHT,
  PLACEHOLDER_NOTE,
  PLACEHOLDER_REFLOW_HINT,
  PLACEHOLDER_WIDTH,
  isPendingFigureFile,
  isPendingRef,
  parsePendingRef,
  pendingFigureFile,
  pendingFigureRef,
  renderPlaceholderHtml,
} from '../shared/figures/figure-placeholder.js';
import { isPipelineWritablePath } from '../electron/main/artifacts/pipeline-principal.js';
import {
  collectPendingMaterials,
  isPendingMaterialWarning,
  pendingMaterialWarning,
  preparePendingFigures,
  rewritePendingRefs,
  type PendingFigureIo,
} from '../shared/figures/pending-figures.js';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';

// 1x1 transparent PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nYQAAAABJRU5ErkJggg==',
  'base64',
);

/** 内存文件系统 + 渲染计数：测「只生成一张」「提示变了才重渲」。 */
function fakeIo(): PendingFigureIo & { files: Map<string, string>; renders: string[] } {
  const files = new Map<string, string>();
  const renders: string[] = [];
  return {
    files,
    renders,
    exists: async (path) => files.has(path),
    stampOf: async (path) => files.get(path) ?? null,
    render: async ({ name, pngPath, stampPath, stamp }) => {
      renders.push(name);
      files.set(pngPath, 'PNG');
      files.set(stampPath, stamp);
      return { ok: true };
    },
  };
}

describe('pending: 语法', () => {
  it('拆出名称与建议；没写建议时用缺省值', () => {
    expect(parsePendingRef('pending:营业执照（副本）')).toEqual({
      name: '营业执照（副本）',
      hint: DEFAULT_PENDING_HINT,
    });
    expect(parsePendingRef('pending:营业执照（副本）?建议：A4 彩色扫描 300dpi')).toEqual({
      name: '营业执照（副本）',
      hint: 'A4 彩色扫描 300dpi',
    });
    // 全角问号、不带「建议：」前缀也认。
    expect(parsePendingRef('pending:ISO9001 证书？横向扫描')).toEqual({ name: 'ISO9001 证书', hint: '横向扫描' });
    expect(parsePendingRef('pending:  ')).toBeNull();
    expect(parsePendingRef('figures/fig-1.png')).toBeNull();
  });

  it('文件名由素材名决定：同名同文件、异名异文件、非法字符被抹平', () => {
    expect(pendingFigureFile('营业执照（副本）')).toBe(pendingFigureFile(' 营业执照（副本） '));
    expect(pendingFigureFile('营业执照（副本）')).not.toBe(pendingFigureFile('资质证书'));
    expect(pendingFigureFile('a/b:c*?')).toMatch(/^pending-a_b_c-[0-9a-f]{8}\.png$/);
    // 标点必须抹平：占位图要过产物管线写盘白名单（`[\p{L}\p{N}._-]`），
    // 文件名里留 `（）` / `()` 会被 principal 拒掉→渲染失败→导出丢失这张占位图。
    expect(pendingFigureRef('营业执照（副本）')).toMatch(/^figures\/pending-营业执照_副本-[0-9a-f]{8}\.png$/);
    const file = pendingFigureFile('无重大违法记录声明函（盖章件）');
    expect(file).toMatch(/^pending-[^()（）?？:：*"<>|\s]+\.png$/);
    // 与主进程的同一口径：白名单必须真的放行（不是测试自己猜）。
    expect(isPipelineWritablePath(`output/figures/${file}`)).toBe(true);
  });
});

describe('占位图模板', () => {
  it('版心宽 577，高 = 0.32 × 版心高 816 = 261（不再是 A4 整页 816）', () => {
    const figure = renderPlaceholderHtml('营业执照（副本）');
    expect(figure.width).toBe(PLACEHOLDER_WIDTH);
    expect(figure.width).toBe(577);
    expect(figure.height).toBe(PLACEHOLDER_HEIGHT);
    // 第 3 批：0.32 × 816 = 261.12 → 261（第 2 批的 0.40/326 仍会把最后一页空掉 63%）。
    expect(figure.height).toBe(261);
    expect(figure.height / FIGURE_CAP_BASIS_PX).toBeCloseTo(0.32, 2);
  });

  it('四行字与灰虚线框都在：一眼看出「这不是成品图」，且说清替换后会重排', () => {
    const { html } = renderPlaceholderHtml('营业执照（副本）', 'A4 彩色扫描 300dpi');
    expect(html).toContain('此处插入：营业执照（副本）');
    expect(html).toContain('建议：A4 彩色扫描 300dpi');
    expect(html).toContain(PLACEHOLDER_NOTE);
    // 第 2 条：占位不替未来的扫描件占满整页（换真图后 Word 自己重排）。
    expect(html).toContain(PLACEHOLDER_REFLOW_HINT);
    expect(PLACEHOLDER_REFLOW_HINT).toContain('实际素材可能占整页');
    expect(html).toContain('1.5px dashed #6B7280');
    expect(html).toContain('#F7F8FA');
    // 素材名里的 & 之类必须转义（不能把标题区拆坏）。
    expect(renderPlaceholderHtml('A&B 证书').html).toContain('此处插入：A&amp;B 证书');
  });

  it('复用共用外框：标题区/页脚/字号刻度来自 figure-frame，不另写一套', () => {
    const { html } = renderPlaceholderHtml('资质证书');
    expect(html).toContain('class="hd"');
    expect(html).toContain('class="ftr"');
    expect(html).toContain('素材占位'); // 右上角标签
    expect(html).toContain('font-size:15px'); // 主行（黑体级别的大字）
  });
});

describe('去重与改写', () => {
  const chapters = [
    { title: '第一章', markdown: '正文。\n\n![营业执照（副本）](pending:营业执照（副本）)\n' },
    {
      title: '第二章',
      markdown:
        '![营业执照（副本）](pending:营业执照（副本）)\n![资质证书](pending:资质证书?建议：A4 彩色扫描 300dpi)\n',
    },
  ];

  it('同一素材名多处引用：一次收集、提示取更具体的那条', () => {
    expect(collectPendingMaterials(chapters)).toEqual([
      { name: '营业执照（副本）', hint: DEFAULT_PENDING_HINT },
      { name: '资质证书', hint: 'A4 彩色扫描 300dpi' },
    ]);
  });

  it('只渲染一张图、只提醒一次，引用全部改写成同一路径，图号各自独立', () => {
    const io = fakeIo();
    const result = preparePendingFigures(chapters, io);
    return result.then((prepared) => {
      expect(io.renders).toEqual(['营业执照（副本）', '资质证书']);
      expect(prepared.materials.map((m) => m.ref)).toEqual([
        pendingFigureRef('营业执照（副本）'),
        pendingFigureRef('资质证书'),
      ]);
      expect(prepared.warnings).toEqual([`本稿有 2 处素材待插入：营业执照（副本）、资质证书`]);
      // 正文里所有 pending: 都被换掉了（两处同名 → 同一个引用）。
      const all = prepared.chapters.map((c) => c.markdown).join('\n');
      expect(all).not.toContain('pending:');
      expect(all.match(/figures\/pending-营业执照_副本-[0-9a-f]{8}\.png/g)).toHaveLength(2);
      expect(prepared.failures).toEqual([]);
    });
  });

  it('已落盘且提示没变就不再重渲；提示变了重渲一次', async () => {
    const io = fakeIo();
    await preparePendingFigures(chapters, io);
    expect(io.renders).toHaveLength(2);
    io.renders.length = 0;
    const again = await preparePendingFigures(chapters, io);
    expect(io.renders).toEqual([]);
    expect(again.materials.every((m) => m.rendered === false)).toBe(true);

    const changed = [
      { title: '第一章', markdown: '![营业执照（副本）](pending:营业执照（副本）?建议：横向扫描 600dpi)\n' },
    ];
    const redo = await preparePendingFigures(changed, io);
    expect(io.renders).toEqual(['营业执照（副本）']);
    expect(redo.materials[0].hint).toBe('横向扫描 600dpi');
  });

  it('渲染失败时保留原文引用并单独报错（绝不写一个坏路径）', async () => {
    const io: PendingFigureIo = {
      exists: async () => false,
      stampOf: async () => null,
      render: async () => ({ ok: false, reason: 'offscreen killed' }),
    };
    const prepared = await preparePendingFigures(chapters, io);
    expect(prepared.materials).toEqual([]);
    expect(prepared.chapters[0].markdown).toContain('pending:营业执照（副本）');
    expect(prepared.failures[0]).toContain('营业执照（副本）');
    expect(prepared.warnings[0]).toContain('占位图渲染失败');
  });

  it('rewritePendingRefs 只动 ref，其余一字不改；未解析的不碰', () => {
    const markdown = '甲\n![图题](pending:资质证书)\n乙 ![图题](figures/x.png) 丙\n';
    const out = rewritePendingRefs(markdown, (name) => pendingFigureRef(name));
    expect(out).toBe(`甲\n![图题](${pendingFigureRef('资质证书')})\n乙 ![图题](figures/x.png) 丙\n`);
    expect(rewritePendingRefs('![a](pending:  )', () => null)).toBe('![a](pending:  )');
  });
});

describe('导出体检口径', () => {
  it('「素材待插入」是提醒，不是「引用了不存在的图」那种错误', () => {
    expect(isPendingMaterialWarning('本稿有 2 处素材待插入：营业执照（副本）、资质证书')).toBe(true);
    expect(isPendingMaterialWarning('正文引用了不存在的图 figures/x.png（第 3 段）')).toBe(false);
    expect(isPendingMaterialWarning('数据图「产能」未注明数据来源')).toBe(false);
    expect(pendingMaterialWarning([])).toBeNull();
  });

  it('改写后的正文进 compileDocx 后照常占图号（不再是缺失图）', async () => {
    const prepared = await preparePendingFigures(
      [{ title: '资质文件', markdown: '![营业执照（副本）](pending:营业执照（副本）)\n正文。' }],
      fakeIo(),
    );
    const ref = prepared.materials[0].ref;
    const r = await compileDocx(prepared.chapters, [{ ref, data: PNG }], '投标文件');
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
    const xml = r.docx!.toString('latin1');
    expect(xml).toContain('word/media');
  });

  it('没有 pending 引用的稿子完全不受影响（不改写、不加提示）', async () => {
    const prepared = await preparePendingFigures(
      [{ title: '第一章', markdown: '![架构](figures/a.png)\n正文。' }],
      fakeIo(),
    );
    expect(prepared.chapters[0].markdown).toBe('![架构](figures/a.png)\n正文。');
    expect(prepared.warnings).toEqual([]);
    expect(prepared.materials).toEqual([]);
  });

  // 编辑器预览靠这两个「只看形状」的判定：`pending:` 前缀（不去读字节）、
  // `pending-*.png`（文件树打「素材占位」标）。
  it('isPendingRef 只看前缀（空名称也算占位），isPendingFigureFile 只认 pending-*.png', () => {
    expect(isPendingRef('pending:营业执照（副本）')).toBe(true);
    expect(isPendingRef('  PENDING:营业执照 ')).toBe(true);
    expect(isPendingRef('pending:')).toBe(true);
    expect(isPendingRef('figures/arch.png')).toBe(false);
    expect(isPendingRef('https://example.com/a.png')).toBe(false);
    expect(isPendingFigureFile('pending-营业执照-c1a2b3c4.png')).toBe(true);
    expect(isPendingFigureFile('pending-x.PNG')).toBe(true);
    expect(isPendingFigureFile('arch.png')).toBe(false);
    expect(isPendingFigureFile('pending-x.txt')).toBe(false);
    expect(isPendingFigureFile('')).toBe(false);
  });
});
