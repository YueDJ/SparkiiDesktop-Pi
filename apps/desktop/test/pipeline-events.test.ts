/**
 * pipeline 事件（任务 §4 / 设计 I10 / §4.1 / 附录 B5）。
 *
 * 断言口径按设计：**只订阅事件流**（不调 `status()`、不读 `state.json`）也要能看到
 * 进度与失败；而且 `manual` / `unmanaged` / `placeholder` 这些「没有任务」的状态
 * 也必须到屏幕（这才是这次事故里 3/7 与红卡永不出现的根因）。
 */
import { describe, expect, it } from 'vitest';
import { isPipelineEventPayload } from '../shared/artifacts/pipeline-events.js';
import { BACKOFF_MS } from '../shared/artifacts/pipeline-constants.js';
import { versionOf } from '../electron/main/artifacts/version.js';
import { fakePng } from './support/fake-png.js';
import { createPipelineHarness } from './support/figure-pipeline-harness.js';

function spec(title: string) {
  return JSON.stringify({
    type: 'architecture',
    title,
    layout: 'TB',
    nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    edges: [{ from: 'a', to: 'b' }],
  });
}

describe('只订阅事件流能看到全部状态', () => {
  it('载荷形状：kind=pipeline / changes 为空 / 带租约；seq 单调', async () => {
    const h = createPipelineHarness({ figures: { 'fig-a.json': spec('A') } });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    const events = h.pipelineEvents();
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(isPipelineEventPayload(event)).toBe(true);
      expect(event.kind).toBe('pipeline');
      expect(event.changes).toEqual([]);
      expect(event.lease).toBeDefined();
    }
    const seqs = events.map((event) => event.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    // 首帧就把没有任务的初始状态发出去（stale），不是等任务迁移才发。
    expect(events[0].tasks.map((task) => task.name)).toContain('fig-a');
  });

  it('3 张图：能看到 queuePosition 3→1 的补齐过程，最终全 current', async () => {
    const h = createPipelineHarness({
      figures: { 'fig-a.json': spec('A'), 'fig-b.json': spec('B'), 'fig-c.json': spec('C') },
    });
    await h.register();
    await h.waitFor(() => [...h.lastSnapshotByName().values()].filter((task) => task.asset === 'current').length === 3);
    const rendering = h.pipelineEvents()
      .flatMap((event) => event.tasks)
      .filter((task) => task.asset === 'rendering');
    const positions = rendering.map((task) => task.queuePosition);
    expect(Math.max(...positions)).toBe(3);
    expect(Math.min(...positions)).toBe(1);
    // deadlineAt / attempt 都在（UI 的倒计时与重试次数直接取它）。
    expect(rendering.every((task) => typeof task.deadlineAt === 'number')).toBe(true);
    // 开始执行后 attempt 从 1 起（入队瞬间还没开始，允许 0）。
    expect(rendering.some((task) => (task.attempt ?? 0) >= 1)).toBe(true);
  });

  it('用户覆盖一张 PNG（无任务）⇒ 事件里变成 manual', async () => {
    const h = createPipelineHarness({ figures: { 'fig-a.json': spec('A') } });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');

    h.writeFile('output/figures/fig-a.png', fakePng());
    h.pipeline.handleChanges({
      workspaceId: h.workspaceId,
      changes: [{
        path: 'output/figures/fig-a.png',
        version: versionOf(fakePng()),
        kind: 'artifact',
      }],
    });
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'manual');
    expect(h.lastSnapshotByName().get('fig-a')).toMatchObject({ asset: 'manual', reference: 'resolved' });
  });

  it('删掉 spec（没有任务可跑）⇒ 事件里变成 unmanaged', async () => {
    const h = createPipelineHarness({ figures: { 'fig-a.json': spec('A') } });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    h.removeFile('output/figures/fig-a.json');
    h.pipeline.handleChanges({
      workspaceId: h.workspaceId,
      changes: [{ path: 'output/figures/fig-a.json', version: '', kind: 'artifact', deleted: true }],
    });
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'unmanaged');
    expect(h.lastSnapshotByName().get('fig-a')).toMatchObject({ asset: 'unmanaged', reference: 'unresolved' });
  });

  it('失败能看到 failed(code) 与原因（不靠 status 快照）', async () => {
    const h = createPipelineHarness({
      figures: { 'fig-a.json': spec('A') },
      render: () => ({ ok: false, error: 'renderer exploded' }),
    });
    await h.register();
    await h.waitFor(() => h.rendered.length === 1);
    // 按状态推进（同 actions 用例：`advance` 盲推会越过后才注册的退避定时器）。
    await h.advanceUntil(() => h.rendered.length === 2, { stepMs: BACKOFF_MS[0] });
    await h.advanceUntil(() => h.lastSnapshotByName().get('fig-a')?.asset === 'failed', { stepMs: BACKOFF_MS[1] });
    const failed = h.lastSnapshotByName().get('fig-a')!;
    expect(failed.code).toBe('RENDER_FAILED');
    expect(failed.reason).toContain('renderer exploded');
    expect(failed.attempts).toBe(3);
  });

  it('同一张图状态没变就不重复发（快照 diff 而不是全量广播）', async () => {
    const h = createPipelineHarness({ figures: { 'fig-a.json': spec('A') } });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    const before = h.pipelineEvents().length;
    // 同内容重写 spec（版本没变）⇒ 不该产生新状态。
    h.pipeline.handleChanges({
      workspaceId: h.workspaceId,
      changes: [{ path: 'output/figures/fig-a.json', version: versionOf(h.readFile('output/figures/fig-a.json')), kind: 'artifact' }],
    });
    await h.settle();
    expect(h.pipelineEvents().length).toBe(before);
  });
});
