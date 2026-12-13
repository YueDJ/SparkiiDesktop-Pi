/**
 * I3 / §9-④：阅读态与导出**同一张 label 表**。
 *
 *  - 阅读态 `body.textContent` 里 `{{fig:` / `{{tab:` 各 0 次；
 *  - 阅读态显示的号与 `compileDocx` 实际用的号逐项相等；
 *  - 未出图的图仍占号，label 带「（未出图）」。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/react';
import WysiwygEditor, { type ReadonlyChapter } from '../agents/bid-writing/surface/wysiwyg.js';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { resolveStructure } from '../shared/manuscript/resolve.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nYQAAAABJRU5ErkJggg==',
  'base64',
);

const A_MD = [
  '## 7.5 实施流程',
  '',
  '流程见 {{fig:ops-workflow}}。',
  '',
  '![实施流程](figures/ops-workflow.png)',
].join('\n');

const B_MD = [
  '## 8.1 设备配置',
  '',
  '布置见 {{fig:device-layout}}，清单见 {{tab:设备清单}}。',
  '',
  '![设备布置](figures/device-layout.png)',
  '',
  '表：设备清单',
  '',
  '| 序号 | 设备 |',
  '| --- | --- |',
  '| 1 | 交换机 |',
].join('\n');

const DOCS: ReadonlyChapter[] = [
  { chapterId: '7.5', markdown: A_MD, heads: [{ chapterId: '7.5', title: '7.5 实施流程', level: 2 }] },
  { chapterId: '8.1', markdown: B_MD, heads: [{ chapterId: '8.1', title: '8.1 设备配置', level: 2 }] },
];

const SECTIONS = [
  { title: '7.5 实施流程', number: 7, markdown: A_MD },
  { title: '8.1 设备配置', number: 8, markdown: B_MD },
];

const IMAGES = [
  { ref: 'figures/ops-workflow.png', data: PNG },
  { ref: 'figures/device-layout.png', data: PNG },
];

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

describe('阅读态 / 导出 label parity', () => {
  beforeEach(() => {
    if (!URL.createObjectURL) (URL as any).createObjectURL = vi.fn(() => 'blob:mock');
    if (!URL.revokeObjectURL) (URL as any).revokeObjectURL = vi.fn();
  });

  it('两端口 label 逐项相等，正文里不再漏出 {{fig:}} / {{tab:}}', async () => {
    (window as any).sparkii = {
      artifactsResolveWorkspace: vi.fn().mockResolvedValue({ workspaceId: 'w1', seq: 0 }),
      artifactsVersions: vi.fn().mockResolvedValue({
        'output/figures/ops-workflow.png': 'v1',
        'output/figures/device-layout.png': 'v1',
      }),
      workspaceReadBytes: vi.fn().mockResolvedValue({ ok: true, bytesBase64: PNG.toString('base64') }),
      on: () => () => {},
    };
    const { container } = render(
      <WysiwygEditor
        value={A_MD}
        chapters={DOCS}
        sessionId="sess-1"
        onChange={() => {}}
        onEditFigure={() => {}}
        placeholder="正文"
      />,
    );
    const body = container.querySelector('.bw-wysiwyg-body') as HTMLElement;
    await waitFor(() => expect(body.textContent).toContain('图 7-1'));
    expect(body.textContent!.match(/\{\{fig:/g) ?? []).toHaveLength(0);
    expect(body.textContent!.match(/\{\{tab:/g) ?? []).toHaveLength(0);

    const structure = resolveStructure(SECTIONS);
    const compiled = await compileDocx(SECTIONS, IMAGES, '投标文件');
    expect(compiled.ok).toBe(true);
    expect(compiled.labels).toEqual({
      figures: structure.figures.map(({ name, label }) => ({ name, label })),
      tables: structure.tables.map(({ name, label }) => ({ name, label })),
    });
    // 正文里印出来的号就是导出用的号（逐项）。
    for (const label of [
      ...structure.figures.map((figure) => figure.label),
      ...structure.tables.map((table) => table.label),
    ]) {
      expect(body.textContent).toContain(label);
    }
  });

  it('未出图的图仍占号：label 带「（未出图）」，号不后移', async () => {
    (window as any).sparkii = {
      artifactsResolveWorkspace: vi.fn().mockResolvedValue({ workspaceId: 'w1', seq: 0 }),
      artifactsVersions: vi.fn().mockResolvedValue({}),
      workspaceReadBytes: vi.fn().mockResolvedValue({ ok: false, code: 'INVALID', reason: 'missing' }),
      on: () => () => {},
    };
    const { container } = render(
      <WysiwygEditor
        value={B_MD}
        chapters={[DOCS[1]]}
        sessionId="sess-1"
        onChange={() => {}}
        onEditFigure={() => {}}
        placeholder="正文"
      />,
    );
    const body = container.querySelector('.bw-wysiwyg-body') as HTMLElement;
    await waitFor(() => expect(body.textContent).toContain('图 8-1（未出图）'));
    expect(body.textContent).toContain('表 8-1');
    expect(body.textContent!.match(/\{\{fig:/g) ?? []).toHaveLength(0);
  });
});
