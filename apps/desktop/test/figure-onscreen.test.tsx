/**
 * P1b 渲染层消费侧（设计 §8-P1b / §9-⑦）。
 *
 * 这一组用例只钉**屏幕**：图按 `(path, version)` 读、版本变即重读、7×2 状态矩阵的
 * DOM 双属性与文案、进度/失败只来自 `pipeline` 事件、blob 按版本缓存与回收。
 *
 * 反证口径：把 `VisibleImage` 的订阅改回 `[src, sessionId]`，本文件第 1 条必红
 * （事件换版本后 `<img src>` 与 `data-figure-version` 都不会变）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';
import WysiwygEditor from '../agents/bid-writing/surface/wysiwyg.js';
import { FigureView } from '../agents/bid-writing/surface/figure-state-view.js';
import { resetFigureBlobCache } from '../agents/bid-writing/surface/use-figure-bytes.js';
import { pendingFigureFile } from '../shared/figures/figure-placeholder.js';
import type { PipelineFigureSnapshot } from '../shared/artifacts/pipeline-events.js';

const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const PNG_B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const WORKSPACE_ID = 'ws-p1b';

interface Feed {
  api: any;
  /** 当前 PNG 字节（按 workspace 路径）。事件到达后调用方改这里，模拟盘上换了字节。 */
  bytes: Map<string, string>;
  emitArtifact(changes: Array<{ path: string; version: string; kind?: 'artifact'; deleted?: true }>): void;
  emitPipeline(tasks: PipelineFigureSnapshot[], extra?: Record<string, unknown>): void;
  emitRaw(channel: string, payload: unknown): void;
  seq(): number;
}

function makeFeed(options: {
  versions?: Record<string, string>;
  seededSeq?: number;
  bytes?: Record<string, string>;
} = {}): Feed {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  let seq = options.seededSeq ?? 0;
  const nextSeq = () => { seq += 1; return seq; };
  const bytes = new Map<string, string>(Object.entries(options.bytes ?? {}));
  const versions = new Map<string, string>(Object.entries(options.versions ?? {}));
  const emit = (channel: string, payload: unknown) => {
    for (const listener of listeners.get(channel) ?? []) listener(payload);
  };
  const api: any = {
    on: vi.fn((channel: string, cb: (payload: any) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => set.delete(cb);
    }),
    artifactsResolveWorkspace: vi.fn(async () => ({ workspaceId: WORKSPACE_ID, seq })),
    artifactsVersions: vi.fn(async ({ paths }: { paths: string[] }) => {
      const out: Record<string, string> = {};
      for (const path of paths) {
        const version = versions.get(path);
        if (version) out[path] = version;
      }
      return out;
    }),
    workspaceReadBytes: vi.fn(async ({ path }: { path: string }) => {
      const data = bytes.get(path);
      return data
        ? { ok: true, op: 'readBytes', path, bytesBase64: data }
        : { ok: false, code: 'NOT_FOUND', path, reason: '文件不存在' };
    }),
    // 不该被调用的“状态快照 API”探针：UI 只许吃事件。
    pipelineStatus: vi.fn(async () => []),
    artifactsStatus: vi.fn(async () => []),
    figureStatus: vi.fn(async () => []),
  };
  return {
    api,
    bytes,
    seq: () => seq,
    emitRaw: emit,
    emitArtifact: (changes) => {
      const normalized = changes.map((change) => ({ kind: 'artifact' as const, ...change }));
      for (const change of normalized) {
        if (change.deleted) versions.delete(change.path);
        else versions.set(change.path, change.version);
      }
      emit('artifact', { workspaceId: WORKSPACE_ID, seq: nextSeq(), changes: normalized });
    },
    emitPipeline: (tasks, extra) => {
      emit('artifact', {
        workspaceId: WORKSPACE_ID,
        seq: nextSeq(),
        kind: 'pipeline',
        changes: [],
        tasks,
        ...(extra ?? {}),
      });
    },
  };
}

function installApi(feed: Feed): void {
  (window as any).sparkii = feed.api;
}

function figureNodes(): HTMLElement[] {
  return Array.from(document.querySelectorAll('[data-figure-state]')) as HTMLElement[];
}

function figureNode(name: string): HTMLElement {
  const node = figureNodes().find((element) => element.getAttribute('data-figure-name') === name);
  if (!node) throw new Error(`没有找到图节点 ${name}`);
  return node;
}

beforeEach(() => {
  let counter = 0;
  (URL as any).createObjectURL = vi.fn(() => `blob:test-${++counter}`);
  (URL as any).revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  resetFigureBlobCache();
  delete (window as any).sparkii;
  vi.restoreAllMocks();
});

const renderOne = (markdown: string, extra: Record<string, unknown> = {}) => render(
  <WysiwygEditor
    value={markdown}
    sessionId="sess-1"
    onChange={() => {}}
    onEditFigure={() => {}}
    placeholder="正文"
    {...extra}
  />,
);

describe('按 (path, version) 读图（D2 / N5）', () => {
  it('同路径新版本：<img> 的 blob 与 data-figure-version 都变（订阅不能是 [src, sessionId]）', async () => {
    const path = 'output/figures/arch.png';
    const feed = makeFeed({ versions: { [path]: 'v1' }, bytes: { [path]: PNG_A } });
    installApi(feed);
    renderOne('![总体架构](figures/arch.png)');

    await waitFor(() => expect(document.querySelector('img.bw-fig-img')).toBeTruthy());
    const firstImg = document.querySelector('img.bw-fig-img') as HTMLImageElement;
    const firstSrc = firstImg.getAttribute('src');
    expect(figureNode('arch').getAttribute('data-figure-version')).toBe('v1');
    expect(feed.api.workspaceReadBytes).toHaveBeenCalledTimes(1);

    // 同一 src、同一会话，只有版本与字节变了。
    feed.bytes.set(path, PNG_B);
    act(() => { feed.emitArtifact([{ path, version: 'v2' }]); });

    await waitFor(() => {
      expect(figureNode('arch').getAttribute('data-figure-version')).toBe('v2');
    });
    await waitFor(() => {
      const nextImg = document.querySelector('img.bw-fig-img') as HTMLImageElement;
      expect(nextImg).toBeTruthy();
      expect(nextImg.getAttribute('src')).not.toBe(firstSrc);
    });
    expect(feed.api.workspaceReadBytes).toHaveBeenCalledTimes(2);
    // 旧版本的 blob URL 必须回收（批量补齐期间不许积压）。
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(firstSrc);
  });

  it('pipeline 的 pngVersion 变化也触发重读（不依赖 artifactsVersions 快照）', async () => {
    const path = 'output/figures/arch.png';
    const feed = makeFeed({ bytes: { [path]: PNG_A } });
    installApi(feed);
    renderOne('![总体架构](figures/arch.png)');

    act(() => {
      feed.emitPipeline([{ name: 'arch', asset: 'current', reference: 'resolved', pngVersion: 'p1', specVersion: 's1' }]);
    });
    await waitFor(() => expect(figureNode('arch').getAttribute('data-figure-version')).toBe('p1'));
    await waitFor(() => expect(document.querySelector('img.bw-fig-img')).toBeTruthy());
    const firstSrc = (document.querySelector('img.bw-fig-img') as HTMLImageElement).getAttribute('src');

    feed.bytes.set(path, PNG_B);
    act(() => {
      feed.emitPipeline([{ name: 'arch', asset: 'current', reference: 'resolved', pngVersion: 'p2', specVersion: 's1' }]);
    });
    await waitFor(() => expect(figureNode('arch').getAttribute('data-figure-version')).toBe('p2'));
    await waitFor(() => {
      expect((document.querySelector('img.bw-fig-img') as HTMLImageElement).getAttribute('src')).not.toBe(firstSrc);
    });
  });

  it('pipeline 事件按 seq 去重：乱序/迟到的旧快照不许盖回新状态', async () => {
    const path = 'output/figures/arch.png';
    const feed = makeFeed({ versions: { [path]: 'v1' }, bytes: { [path]: PNG_A } });
    installApi(feed);
    renderOne('![架构](figures/arch.png)');

    act(() => {
      feed.emitPipeline([{ name: 'arch', asset: 'manual', reference: 'resolved', pngVersion: 'v1', specVersion: 's1' }]);
    });
    await waitFor(() => expect(figureNode('arch').getAttribute('data-figure-state')).toBe('manual'));

    // 比已见 seq 小的载荷（重放 / 乱序）必须整条丢弃。
    act(() => {
      feed.emitRaw('artifact', {
        workspaceId: WORKSPACE_ID,
        seq: 1,
        kind: 'pipeline',
        changes: [],
        tasks: [{ name: 'arch', asset: 'failed', reference: 'unresolved', reason: '旧快照' }],
      });
    });
    expect(figureNode('arch').getAttribute('data-figure-state')).toBe('manual');
    expect(figureNode('arch').textContent).not.toContain('旧快照');
  });

  it('同 path 同 version 只读一次字节（两个图位共享同一份 blob）', async () => {
    const path = 'output/figures/arch.png';
    const feed = makeFeed({ versions: { [path]: 'v1' }, bytes: { [path]: PNG_A } });
    installApi(feed);
    render(
      <>
        <WysiwygEditor value="![一](figures/arch.png)" sessionId="sess-1" onChange={() => {}} onEditFigure={() => {}} placeholder="正文" />
        <WysiwygEditor value="![二](figures/arch.png)" sessionId="sess-1" onChange={() => {}} onEditFigure={() => {}} placeholder="正文" />
      </>,
    );
    await waitFor(() => expect(document.querySelectorAll('img.bw-fig-img')).toHaveLength(2));
    expect(feed.api.workspaceReadBytes).toHaveBeenCalledTimes(1);
    const sources = Array.from(document.querySelectorAll('img.bw-fig-img')).map((img) => img.getAttribute('src'));
    expect(new Set(sources).size).toBe(1);
  });

  it('读失败与尚未加载分开：loading / failed / ready 三态可断言（:92 不再静默）', async () => {
    const path = 'output/figures/missing.png';
    const feed = makeFeed({ versions: { [path]: 'v1' } });
    installApi(feed);
    renderOne('![缺图](figures/missing.png)');

    await waitFor(() => expect(figureNode('missing').getAttribute('data-figure-bytes')).toBe('failed'));
    expect(figureNode('missing').getAttribute('data-figure-ref')).toBe('unresolved');
    expect(figureNode('missing').textContent).toContain('图还没准备好');
    expect(figureNode('missing').textContent).not.toContain('正在读取');
  });
});

describe('图节点双属性（I5 / §9-⑦）', () => {
  it('每个图节点都带 data-figure-state + data-figure-ref；bw-fig-ph 缺属性即缺陷', async () => {
    const feed = makeFeed({ versions: { 'output/figures/arch.png': 'v1' }, bytes: { 'output/figures/arch.png': PNG_A } });
    installApi(feed);
    renderOne('![一](figures/arch.png)\n\n![缺](figures/none.png)\n\n![素材](pending:营业执照)');

    await waitFor(() => expect(document.querySelector('img.bw-fig-img')).toBeTruthy());
    for (const node of figureNodes()) {
      expect(node.getAttribute('data-figure-state')).toBeTruthy();
      expect(node.getAttribute('data-figure-ref')).toBeTruthy();
    }
    const placeholderNodes = Array.from(document.querySelectorAll('.bw-fig-ph')) as HTMLElement[];
    expect(placeholderNodes.length).toBeGreaterThan(0);
    for (const node of placeholderNodes) {
      expect(node.getAttribute('data-figure-state')).toBeTruthy();
      expect(node.getAttribute('data-figure-ref')).toBeTruthy();
    }
    // 素材占位是正常态，不是错误。
    const pendingName = pendingFigureFile('营业执照').replace(/\.png$/, '');
    expect(figureNode(pendingName).getAttribute('data-figure-state')).toBe('placeholder');
    expect(figureNode(pendingName).getAttribute('data-figure-ref')).toBe('resolved');
  });

  it('章内图节点数 == pipeline 快照里的 figures 数（引用形态一个不能漏）', async () => {
    const feed = makeFeed({
      versions: Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`output/figures/fig-${index + 1}.png`, 'v1'])),
      bytes: Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`output/figures/fig-${index + 1}.png`, PNG_A])),
    });
    installApi(feed);
    const markdown = [
      '# 一章',
      '![一](figures/fig-1.png)',
      '![二](./figures/fig-2.png)',
      '![三](figures/fig-3.png "第三张标题")',
      '![四](figures/fig-4.png)',
      '![五](figures/fig-5.png)',
      '![六](figures/fig-6.png)',
      '![七](figures/fig-7.png)',
      // 素材占位是另一种引用形态：它不进 pipeline 的 figures（导出前盘上没有 PNG），
      // 但同样是图节点，必须带双属性，不能被计数器当成“漏了一种引用形态”。
      '![素材](pending:营业执照)',
    ].join('\n\n');
    render(
      <WysiwygEditor
        value={markdown}
        sessionId="sess-1"
        onChange={() => {}}
        onEditFigure={() => {}}
        placeholder="正文"
        chapters={[{ chapterId: '1', markdown, heads: [] }]}
      />,
    );

    const tasks: PipelineFigureSnapshot[] = Array.from({ length: 7 }, (_, index) => ({
      name: `fig-${index + 1}`,
      asset: 'current',
      reference: 'resolved',
      pngVersion: 'v1',
      specVersion: 's1',
    }));
    act(() => { feed.emitPipeline(tasks); });
    await waitFor(() => {
      const nodes = figureNodes();
      const managed = nodes.filter((node) => node.getAttribute('data-figure-state') !== 'placeholder');
      expect(managed).toHaveLength(tasks.length);
      const names = managed.map((node) => node.getAttribute('data-figure-name')).sort();
      expect(names).toEqual(tasks.map((task) => task.name).sort());
      // 占位单独计：总数 = 成品图 + 素材占位（7 + 1），不是“多出来一个没状态的节点”。
      expect(nodes).toHaveLength(tasks.length + 1);
      expect(nodes.every((node) => node.getAttribute('data-figure-state') && node.getAttribute('data-figure-ref'))).toBe(true);
    });
  });
});

describe('7×2 状态矩阵（DOM 属性 + 文案）', () => {
  const assets = ['unmanaged', 'placeholder', 'manual', 'current', 'stale', 'rendering', 'failed'] as const;
  const refs = ['resolved', 'unresolved'] as const;

  function renderCell(asset: (typeof assets)[number], reference: (typeof refs)[number], extra: Partial<PipelineFigureSnapshot> = {}) {
    const task: PipelineFigureSnapshot = { name: `fig-${asset}`, asset, reference, ...extra };
    render(
      <FigureView
        src={`figures/fig-${asset}.png`}
        alt="测试图"
        name={task.name}
        version="v1"
        task={task}
        total={7}
        bytes={{ status: reference === 'resolved' ? 'ready' : 'failed', url: 'blob:matrix', reason: '渲染器没有返回 PNG' }}
        onEdit={() => {}}
        onRetry={() => {}}
        onRemove={() => {}}
        onKeepManual={() => {}}
        onRedrawManual={() => {}}
      />,
    );
  }

  for (const asset of assets) {
    for (const reference of refs) {
      it(`${asset} × ${reference}：双属性与文案`, () => {
        renderCell(asset, reference);
        const node = figureNode(`fig-${asset}`);
        expect(node.getAttribute('data-figure-state')).toBe(asset);
        expect(node.getAttribute('data-figure-ref')).toBe(reference);
        const text = node.textContent ?? '';
        if (asset === 'rendering') expect(text).toContain('正在补齐图表');
        if (asset === 'failed') {
          expect(text).toContain('渲染器没有返回 PNG');
          expect(text).toContain('重试');
          expect(text).toContain('编辑图源');
          expect(text).toContain('删除引用');
        }
        if (asset === 'stale') expect(text).toContain('源已更新，重绘中');
        if (asset === 'manual') expect(text).toContain('人工图');
        if (asset === 'unmanaged') expect(text).toContain('无结构化源');
        if (asset === 'placeholder') expect(text).toContain('素材待插入');
        if (asset === 'current') {
          if (reference === 'resolved') expect(node.querySelector('img')?.getAttribute('alt')).toBe('测试图');
          else expect(text).toContain('图还没准备好');
        }
        cleanup();
      });
    }
  }

  it('manual ∧ specDrift：保留人工图优先于普通人工图，给二选一（不自动重绘）', () => {
    renderCell('manual', 'resolved', { specDrift: true });
    const node = figureNode('fig-manual');
    expect(node.getAttribute('data-figure-state')).toBe('manual');
    expect(node.getAttribute('data-figure-ref')).toBe('resolved');
    expect(node.textContent).toContain('人工图 · 源已变');
    expect(node.textContent).toContain('保留人工图');
    expect(node.textContent).toContain('用新源重绘');
    // 人工图不被自动覆盖：不应出现渲染进度。
    expect(node.textContent).not.toContain('正在补齐图表');
  });

  it('unmanaged ∧ resolved（只有位图无结构化源）：正常显示 + 提示不可自动重绘', () => {
    renderCell('unmanaged', 'resolved');
    const node = figureNode('fig-unmanaged');
    expect(node.querySelector('img')).toBeTruthy();
    expect(node.textContent).toContain('无结构化源，无法自动重绘');
  });

  it('出口按钮接线：失败三出口；人工图二选一（保留 / 用新源重绘）', () => {
    const onEdit = vi.fn(); const onRetry = vi.fn(); const onRemove = vi.fn();
    const onKeep = vi.fn(); const onRedraw = vi.fn();
    render(
      <FigureView
        src="figures/fig-x.png"
        alt="图"
        name="fig-x"
        version="v1"
        task={{ name: 'fig-x', asset: 'failed', reference: 'unresolved', reason: '渲染器返回空图', attempts: 3 }}
        total={1}
        bytes={{ status: 'failed', url: null, reason: '渲染器返回空图' }}
        onEdit={onEdit}
        onRetry={onRetry}
        onRemove={onRemove}
        onKeepManual={onKeep}
        onRedrawManual={onRedraw}
      />,
    );
    act(() => { (document.querySelector('[data-figure-action="retry"]') as HTMLElement).click(); });
    act(() => { (document.querySelector('[data-figure-action="edit"]') as HTMLElement).click(); });
    act(() => { (document.querySelector('[data-figure-action="remove"]') as HTMLElement).click(); });
    expect(onRetry).toHaveBeenCalledWith('fig-x');
    expect(onEdit).toHaveBeenCalledWith('figures/fig-x.png');
    expect(onRemove).toHaveBeenCalledWith('figures/fig-x.png');
    cleanup();

    render(
      <FigureView
        src="figures/fig-x.png"
        alt="图"
        name="fig-x"
        version="v1"
        task={{ name: 'fig-x', asset: 'manual', reference: 'resolved', specDrift: true, pngVersion: 'v1' }}
        total={1}
        bytes={{ status: 'ready', url: 'blob:manual' }}
        onEdit={onEdit}
        onKeepManual={onKeep}
        onRedrawManual={onRedraw}
      />,
    );
    act(() => { (document.querySelector('[data-figure-action="keep-manual"]') as HTMLElement).click(); });
    act(() => { (document.querySelector('[data-figure-action="redraw-manual"]') as HTMLElement).click(); });
    expect(onKeep).toHaveBeenCalledWith('fig-x');
    expect(onRedraw).toHaveBeenCalledWith('fig-x');
  });
});

  it('失败清单入口：正文固定栏一行摘要 + 点击打开弹窗（明细不在正文里铺）', async () => {
    const path = 'output/figures/fig-b.png';
    const feed = makeFeed({ bytes: { [path]: PNG_A } });
    installApi(feed);
    const open = vi.fn();
    render(
      <WysiwygEditor
        value="![B](figures/fig-b.png)"
        sessionId="sess-1"
        onChange={() => {}}
        onEditFigure={() => {}}
        onOpenFigureFailures={open}
        placeholder="正文"
      />,
    );
    act(() => {
      feed.emitPipeline([{ name: 'fig-b', asset: 'failed', reference: 'unresolved', reason: '渲染器返回空图', attempts: 3 }]);
    });
    const entry = await screen.findByTestId('figure-failures-open');
    expect(entry.textContent).toContain('1 张图需要处理');
    await act(async () => { entry.click(); });
    expect(open).toHaveBeenCalledTimes(1);
    // 明细（JSON / 日志）不进正文：这里只允许一行摘要。
    expect(document.body.textContent).not.toContain('{"name"');
  });

describe('只订阅事件（I10 / B2）', () => {
  it('不调 status 快照 API 也能拿到进度与 failed（spy 断未调用）', async () => {
    const path = 'output/figures/fig-a.png';
    const feed = makeFeed({ versions: { [path]: 'v1' }, bytes: { [path]: PNG_A } });
    installApi(feed);
    renderOne('![A](figures/fig-a.png)\n\n![B](figures/fig-b.png)');

    act(() => {
      feed.emitPipeline([
        { name: 'fig-a', asset: 'rendering', reference: 'unresolved', queuePosition: 3, attempt: 1 },
        { name: 'fig-b', asset: 'failed', reference: 'unresolved', code: 'RENDER_FAILED', reason: '渲染器返回空图', attempts: 3 },
        // 同项目里其他章的图也算在队列总数里：3/7 的 7 来自状态快照，不是本章节点数。
        ...Array.from({ length: 5 }, (_, index) => ({
          name: `other-${index + 1}`,
          asset: 'rendering' as const,
          reference: 'unresolved' as const,
          queuePosition: 7 - index,
        })),
      ]);
    });

    await waitFor(() => expect(figureNode('fig-a').textContent).toContain('正在补齐图表 3/7'));
    expect(figureNode('fig-b').textContent).toContain('渲染器返回空图');
    expect(feed.api.pipelineStatus).not.toHaveBeenCalled();
    expect(feed.api.artifactsStatus).not.toHaveBeenCalled();
    expect(feed.api.figureStatus).not.toHaveBeenCalled();
    // 同一事件通道，不另开一条。
    const channels = Array.from(new Set(feed.api.on.mock.calls.map((call: any[]) => call[0])));
    expect(channels).toEqual(['artifact']);
    // 补齐中不显示假图：rendering 节点里没有 <img>。
    expect(figureNode('fig-a').querySelector('img')).toBeNull();
  });
});
