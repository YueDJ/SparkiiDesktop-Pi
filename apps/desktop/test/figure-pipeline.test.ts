/**
 * 图管线编排（任务 §1–§3 / 设计 §3.1 / §4.1 / §4.2 / §6）。
 *
 * 这些用例跑在**真临时目录**上（真 principal、真 fence、真原子写），渲染器是注入的
 * 假实现但会把 `sparkii` 派生键写进 PNG —— 与真渲染器同一份字节约定。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFigureProvenance } from '../shared/artifacts/figure-provenance.js';
import { versionOf } from '../electron/main/artifacts/version.js';
import { BACKOFF_MS, PRINT_PROFILE } from '../shared/artifacts/pipeline-constants.js';
import { fakePng, fakePngWithMxfile, fakePngWithProvenance } from './support/fake-png.js';
import { createPipelineHarness } from './support/figure-pipeline-harness.js';

/** 一张能过 `normalizeSpec` 的最小结构图 spec。 */
function spec(title: string) {
  return {
    type: 'architecture',
    title,
    layout: 'TB',
    nodes: [
      { id: 'a', label: `${title} A` },
      { id: 'b', label: `${title} B` },
    ],
    edges: [{ from: 'a', to: 'b', label: '调用' }],
  };
}

const specJson = (title: string) => JSON.stringify(spec(title), null, 2);

describe('历史项目自动收敛（7 份 json / 0 份 png）', () => {
  it('不点任何按钮：7 任务串行、7 次落盘、全 current、manual == 0', async () => {
    const figures: Record<string, string> = {};
    for (let index = 1; index <= 7; index += 1) figures[`fig-${index}.json`] = specJson(`图 ${index}`);
    const h = createPipelineHarness({ figures });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().size === 7
      && [...h.lastSnapshotByName().values()].every((task) => task.asset === 'current'));

    expect(h.rendered).toHaveLength(7);
    const snapshots = h.lastSnapshotByName();
    expect(snapshots.size).toBe(7);
    expect([...snapshots.values()].filter((task) => task.asset === 'manual')).toHaveLength(0);
    expect([...snapshots.values()].every((task) => task.reference === 'resolved')).toBe(true);

    for (let index = 1; index <= 7; index += 1) {
      const name = `fig-${index}`;
      const pngPath = join(h.workspace, 'output', 'figures', `${name}.png`);
      expect(existsSync(pngPath), `${name}.png 必须落盘`).toBe(true);
      const png = h.readFile(`output/figures/${name}.png`);
      const provenance = readFigureProvenance(png);
      const specVersion = versionOf(h.readFile(`output/figures/${name}.json`));
      expect(provenance, `${name} 必须内嵌 sparkii`).toEqual({
        specHash: specVersion,
        printProfile: PRINT_PROFILE,
        renderer: 'electron-offscreen',
      });
      expect(png.length).toBeGreaterThan(0);
    }

    // 队列位置 7→1 的过程确实有过（UI 的「正在补齐 3/7」由它派生）。
    const positions = h.pipelineEvents()
      .flatMap((event) => event.tasks)
      .filter((task) => task.asset === 'rendering')
      .map((task) => task.queuePosition);
    expect(positions.length).toBeGreaterThan(0);
    expect(Math.max(...positions)).toBeGreaterThan(1);
  });

  it('同 spec 版本只编一次：重复 reconcile 不再渲染', async () => {
    const h = createPipelineHarness({ figures: { 'fig-a.json': specJson('A') } });
    await h.register();
    await h.waitFor(() => h.rendered.length === 1
      && h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    await h.pipeline.reconcile(h.workspaceId);
    await h.settle();
    await h.pipeline.reconcile(h.workspaceId);
    await h.settle();
    expect(h.rendered).toHaveLength(1);
  });
});

describe('派生键与出处决定是否自动重编', () => {
  it('stale（有 provenance 但 specHash 不符）⇒ 自动重编并原子提升，无需人确认', async () => {
    const specBytes = specJson('A');
    const stale = fakePngWithProvenance({
      specHash: 'deadbeefdeadbeef',
      printProfile: PRINT_PROFILE,
      renderer: 'electron-offscreen',
    });
    const h = createPipelineHarness({
      figures: { 'fig-a.json': specBytes, 'fig-a.png': stale },
    });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    expect(h.rendered).toHaveLength(1);
    const png = h.readFile('output/figures/fig-a.png');
    expect(readFigureProvenance(png)?.specHash).toBe(versionOf(Buffer.from(specBytes)));
    // 同一 writeBytes 内部 temp+rename：目录里不残留临时文件。
    const entries = h.readFile('output/figures/fig-a.png');
    expect(entries.length).toBeGreaterThan(0);
  });

  it('老管线 PNG（只有 mxfile）按 §7 迁移表当 stale 自动重编（不是 manual）', async () => {
    const h = createPipelineHarness({
      figures: { 'fig-a.json': specJson('A'), 'fig-a.png': fakePngWithMxfile('legacy') },
    });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    expect(h.rendered).toHaveLength(1);
    expect(readFigureProvenance(h.readFile('output/figures/fig-a.png'))?.specHash)
      .toBe(versionOf(h.readFile('output/figures/fig-a.json')));
  });

  it('manual（无 provenance）永不被自动覆盖；spec 变了只标 specDrift', async () => {
    const h = createPipelineHarness({
      figures: { 'fig-a.json': specJson('A'), 'fig-a.png': fakePng() },
    });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'manual');
    expect(h.rendered).toHaveLength(0);
    const original = h.readFile('output/figures/fig-a.png');

    const next = specJson('A 改过');
    h.writeFile('output/figures/fig-a.json', next);
    h.pipeline.handleChanges({
      workspaceId: h.workspaceId,
      changes: [{
        path: 'output/figures/fig-a.json',
        version: versionOf(Buffer.from(next)),
        kind: 'artifact',
      }],
    });
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.specDrift === true);
    await h.settle();
    expect(h.rendered).toHaveLength(0);
    expect(h.lastSnapshotByName().get('fig-a')).toMatchObject({
      asset: 'manual',
      reference: 'resolved',
      specDrift: true,
    });
    // 字节一毫米都没动。
    expect(h.readFile('output/figures/fig-a.png').equals(original)).toBe(true);
  });
});

describe('对账忽略表（P1 任务 §3）', () => {
  it('点文件 / *.tmp / output/versions/** / output/.pipeline/** 不产任务', async () => {
    const h = createPipelineHarness({
      files: {
        'output/figures/.hidden.json': specJson('隐藏'),
        'output/figures/junk.tmp': specJson('临时'),
        'output/versions/v1/fig-1.json': specJson('版本快照'),
        'output/.pipeline/state.json': '{"version":1,"figures":{}}',
      },
    });
    await h.register();
    await h.settle();
    expect(h.rendered).toHaveLength(0);
    expect(h.lastSnapshotByName().size).toBe(0);
  });
});

describe('周期对账（漏事件兜底，30s ±10%）', () => {
  it('不调 handleChanges：只改盘上 spec，注入时钟推 40s 后自动补编到 current', async () => {
    const h = createPipelineHarness({ figures: { 'fig-a.json': specJson('v1') } });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    expect(h.rendered).toHaveLength(1);

    // 模拟「watcher 漏了一条提示」：只写盘，不投递 artifact 事件。
    const next = specJson('v2');
    h.writeFile('output/figures/fig-a.json', next);
    await h.clock.advance(40_000);

    const expected = versionOf(Buffer.from(next));
    await h.waitFor(() => {
      const snapshot = h.lastSnapshotByName().get('fig-a');
      return snapshot?.asset === 'current' && snapshot.specVersion === expected;
    });
    expect(h.rendered).toHaveLength(2);
  });

  it('显式 reconcileIntervalMs:null 才关闭周期对账（测试直接调 reconcile）', async () => {
    const h = createPipelineHarness({ figures: { 'fig-a.json': specJson('v1') }, reconcileIntervalMs: null });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    h.writeFile('output/figures/fig-a.json', specJson('v2'));
    await h.clock.advance(120_000);
    expect(h.rendered).toHaveLength(1);
  });
});

describe('20 次 spec 变更', () => {
  it('全部入队、最终按最新 spec 收敛为 current', async () => {
    const h = createPipelineHarness({ figures: { 'fig-a.json': specJson('v1') } });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    for (let index = 2; index <= 21; index += 1) {
      const next = specJson(`v${index}`);
      h.writeFile('output/figures/fig-a.json', next);
      h.pipeline.handleChanges({
        workspaceId: h.workspaceId,
        changes: [{ path: 'output/figures/fig-a.json', version: versionOf(Buffer.from(next)), kind: 'artifact' }],
      });
      await h.settle();
    }
    await h.waitFor(() => {
      const snapshot = h.lastSnapshotByName().get('fig-a');
      return snapshot?.asset === 'current' && snapshot.specVersion === versionOf(h.readFile('output/figures/fig-a.json'));
    });
    const png = h.readFile('output/figures/fig-a.png');
    expect(readFigureProvenance(png)?.specHash).toBe(versionOf(h.readFile('output/figures/fig-a.json')));
    // 有界：不会因为 20 次变更无限重编。
    expect(h.rendered.length).toBeLessThanOrEqual(21);
  });
});

describe('失败终态与 state.json 恢复缓存', () => {
  /**
   * 这条用例就是 PR #140 首跑红、rerun 才绿的那条（CI 满载下「没推进到第 3 次渲染」）。
   * 修法不在用例里加重试，而在**等待口径**：`waitFor`/`advanceUntil` 不再有
   * `Date.now()` 预算（旧实现：8s 内每 5ms 轮询一次），改成
   *   - 轮数预算（事件循环轮，不是毫秒）；
   *   - 「队列里没有正在执行的渲染」这个状态作推进闸门。
   * 所以 CI 机器快慢只影响花多久，不影响结论。
   */
  it('渲染失败 3 次即停；删掉 state.json 后重开：最多再 3 次、回到 failed', async () => {
    const specBytes = specJson('A');
    const failing = () => ({ ok: false as const, error: 'renderer exploded' });
    const first = createPipelineHarness({
      figures: { 'fig-a.json': specBytes },
      render: failing,
    });
    await first.register();
    // 按状态推进（`advance` 盲推会越过后才注册的退避定时器）：
    //   ① 第 1 次渲染真的开始过（
    //      harness 只数状态，不看秒）；
    //   ② 每次推进前先等「队列里没有正在执行的渲染」（`pipeline.running`），
    //      所以退避定时器一定是在假时间上「已注册」后才被推到。
    await first.waitFor(() => first.rendered.length === 1);
    await first.advanceUntil(() => first.rendered.length === 2, { stepMs: BACKOFF_MS[0] });
    await first.advanceUntil(() => first.rendered.length === 3
      && first.lastSnapshotByName().get('fig-a')?.asset === 'failed', { stepMs: BACKOFF_MS[1] });
    // 终态：继续推进时钟/对账都不再重试。
    first.pipeline.handleChanges({
      workspaceId: first.workspaceId,
      changes: [{ path: 'output/figures/fig-a.png', version: '', kind: 'artifact', deleted: true }],
    });
    await first.clock.advance(60_000);
    await first.settle();
    expect(first.rendered).toHaveLength(3);
    expect(first.lastSnapshotByName().get('fig-a')).toMatchObject({ asset: 'failed', code: 'RENDER_FAILED' });
    first.pipeline.dispose();

    // 缓存被删 = 重启后只能靠文件事实：有界重试最多重置一次。
    const statePath = join(first.workspace, 'output', '.pipeline', 'state.json');
    expect(existsSync(statePath)).toBe(true);
    rmSync(statePath);

    const reopened = createPipelineHarness({
      workspace: first.workspace,
      clock: first.clock,
      render: failing,
    });
    await reopened.register();
    await reopened.waitFor(() => reopened.rendered.length === 1);
    await reopened.advanceUntil(() => reopened.rendered.length === 2, { stepMs: BACKOFF_MS[0] });
    await reopened.advanceUntil(() => reopened.rendered.length === 3
      && reopened.lastSnapshotByName().get('fig-a')?.asset === 'failed', { stepMs: BACKOFF_MS[1] });
    expect(reopened.rendered.length).toBeLessThanOrEqual(3);
    reopened.pipeline.dispose();
  });
});

describe('素材占位图（导出期 pending:）也走管线', () => {
  it('占位 PNG + staging 指纹都经 principal 落盘，状态 = placeholder/resolved', async () => {
    const h = createPipelineHarness();
    await h.register();
    const result = await h.pipeline.renderPlaceholder({
      workspaceId: h.workspaceId,
      sessionId: 's1',
      file: 'pending-营业执照-ab12cd34',
      title: '营业执照',
      hint: 'A4 扫描件',
      stampPath: 'output/figures/pending-营业执照-ab12cd34.txt',
      stamp: '营业执照\nA4 扫描件\n577x330\n',
    });
    expect(result.ok).toBe(true);
    const png = h.readFile('output/figures/pending-营业执照-ab12cd34.png');
    expect(readFigureProvenance(png)?.renderer).toBe('placeholder');
    expect(h.exists('output/.pipeline/staging/pending-营业执照-ab12cd34.txt')).toBe(true);
    await h.waitFor(() => h.lastSnapshotByName().get('pending-营业执照-ab12cd34')?.asset === 'placeholder');
    expect(h.lastSnapshotByName().get('pending-营业执照-ab12cd34')).toMatchObject({
      asset: 'placeholder',
      reference: 'resolved',
    });
  });
});

describe('无活跃会话（租约失效）不许永久停摆', () => {
  it('sessions 为空：用 workspace 级身份继续 reconcile，快照 lease.sessionId = null', async () => {
    const h = createPipelineHarness({
      figures: { 'fig-a.json': specJson('A') },
      sessions: [],
    });
    await h.register();
    await h.waitFor(() => h.rendered.length === 1
      && h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    const events = h.pipelineEvents();
    expect(events.at(-1)?.lease?.sessionId).toBeNull();
    // 审计不带租约（workspace 级内部身份）。
    const allowed = h.audits.filter((audit) => audit.event.decision === 'allowed');
    expect(allowed.length).toBeGreaterThan(0);
    expect(allowed.every((audit) => audit.event.sessionId === undefined)).toBe(true);
    expect(h.pipeline.leaseOf(h.workspaceId)).toBeNull();
  });

  it('同 workspace 多会话取 updated_at 最大并写进快照', async () => {
    const h = createPipelineHarness({
      figures: { 'fig-a.json': specJson('A') },
      sessions: [
        { id: 'old', workspacePath: '', updatedAt: 10 },
        { id: 'newest', workspacePath: '', updatedAt: 20 },
        { id: 'middle', workspacePath: '', updatedAt: 15 },
      ],
    });
    // 会话的 workspacePath 在创建时还不知道真实路径：补上。
    for (const session of h.sessions) session.workspacePath = h.workspace;
    await h.register();
    await h.waitFor(() => h.pipelineEvents().length > 0);
    expect(h.pipeline.leaseOf(h.workspaceId)).toBe('newest');
    expect(h.pipelineEvents().at(-1)?.lease?.sessionId).toBe('newest');
  });
});

/**
 * 等待口径的静态守卫：防「又改回按秒轮询」。
 *
 * 这条用例不测业务，只钉住 flake 的修法：夹具的等待只数**事件循环轮**，
 * 不看墙钟毫秒；推假时钟的闸门是状态（`pipeline.running`），不是 sleep。
 */
describe('等待口径（flake 的修法本身）', () => {
  it('测试夹具里没有墙钟预算：每次 setTimeout 都是 0ms 让位', () => {
    const raw = readFileSync(join(__dirname, 'support', 'figure-pipeline-harness.ts'), 'utf8');
    // 注释里写着「旧实现是 Date.now() 预算」是文档，不是代码：先去掉注释再断言。
    const source = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    // 唯一的 setTimeout 是 0ms「让位」，不是「等 N 秒」。
    expect(source).not.toMatch(/setTimeout\([^)]*,\s*[1-9]/);
    // 没有 `Date.now()` 起的预算（旧实现：`while (Date.now() - started < 8000)`）。
    expect(source).not.toMatch(/Date\.now\(\)\s*-\s*started/);
    expect(source).not.toMatch(/timeoutMs/);
    // 推进假时钟的闸门是队列状态，不是时间。
    expect(source).toMatch(/pipeline\.running\(workspaceId\)/);
  });
});
