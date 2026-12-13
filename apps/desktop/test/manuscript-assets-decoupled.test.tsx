/**
 * B1 / §9-②：`resolveStructure` **不吃资产**。
 *
 * 改一张 PNG（artifact 版本事件）不得重算结构：阅读态的结构只依赖正文版本。
 * 这里用计数桩包住 `resolveStructure`，只发 PNG 的 artifact 事件时计数必须为 0；
 * 正文一变才允许 +1。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, waitFor, cleanup, act } from '@testing-library/react';
import WysiwygEditor, { type ReadonlyChapter } from '../agents/bid-writing/surface/wysiwyg.js';

const counters = vi.hoisted(() => ({ resolveStructure: 0 }));

vi.mock('../shared/manuscript/resolve.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/manuscript/resolve.js')>();
  return {
    ...actual,
    resolveStructure: (...args: Parameters<typeof actual.resolveStructure>) => {
      counters.resolveStructure += 1;
      return actual.resolveStructure(...args);
    },
  };
});

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

const CHAPTERS: ReadonlyChapter[] = [{
  chapterId: '7.5',
  markdown: [
    '## 7.5 实施流程',
    '',
    '流程见 {{fig:ops-workflow}}。',
    '',
    '![实施流程](figures/ops-workflow.png)',
  ].join('\n'),
  heads: [{ chapterId: '7.5', title: '7.5 实施流程', level: 2 }],
}];

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  vi.clearAllMocks();
});

describe('结构只吃正文版本（B1）', () => {
  beforeEach(() => {
    counters.resolveStructure = 0;
    if (!URL.createObjectURL) (URL as any).createObjectURL = vi.fn(() => 'blob:mock');
    if (!URL.revokeObjectURL) (URL as any).revokeObjectURL = vi.fn();
  });

  it('改一张 PNG 的版本 ⇒ resolveStructure 调用计数 0；改正文才重算', async () => {
    const handlers: Array<(payload: unknown) => void> = [];
    (window as any).sparkii = {
      on: (_channel: string, handler: (payload: unknown) => void) => {
        handlers.push(handler);
        return () => {};
      },
      artifactsResolveWorkspace: vi.fn().mockResolvedValue({ workspaceId: 'w1', seq: 0 }),
      artifactsVersions: vi.fn().mockResolvedValue({ 'output/figures/ops-workflow.png': 'v1' }),
      workspaceReadBytes: vi.fn().mockResolvedValue({ ok: true, bytesBase64: PNG_B64 }),
    };

    const { rerender } = render(
      <WysiwygEditor
        value={CHAPTERS[0].markdown}
        chapters={CHAPTERS}
        sessionId="sess-1"
        onChange={() => {}}
        onEditFigure={() => {}}
        placeholder="正文"
      />,
    );
    await waitFor(() => expect(handlers.length).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect((window as any).sparkii.artifactsResolveWorkspace).toHaveBeenCalled());
    const afterMount = counters.resolveStructure;
    expect(afterMount).toBeGreaterThanOrEqual(1);

    // 只发 PNG 的版本事件：正文没变 ⇒ 结构不重算。
    await act(async () => {
      for (const handler of handlers) {
        handler({
          workspaceId: 'w1',
          seq: 1,
          changes: [{ path: 'output/figures/ops-workflow.png', version: 'v2', kind: 'artifact' }],
        });
      }
    });
    expect(counters.resolveStructure).toBe(afterMount);

    // 正文真的变了才重算。
    const nextChapters: ReadonlyChapter[] = [{
      ...CHAPTERS[0],
      markdown: `${CHAPTERS[0].markdown}\n\n补充一段正文。`,
    }];
    rerender(
      <WysiwygEditor
        value={nextChapters[0].markdown}
        chapters={nextChapters}
        sessionId="sess-1"
        onChange={() => {}}
        onEditFigure={() => {}}
        placeholder="正文"
      />,
    );
    expect(counters.resolveStructure).toBeGreaterThan(afterMount);
  });
});
