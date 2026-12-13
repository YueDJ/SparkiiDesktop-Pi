/**
 * P1b 红卡出口的主进程最小支撑（设计 §6 出口：重试 / 保留人工图 / 用新源重绘）。
 *
 * 渲染层本身只做三件事：按钮、事件、DOM。真正「点一下管线补出来」需要管线有明确的
 * 三个动作入口；这里逐条钉住语义（重试清零有界尝试、保留人工图只清 specDrift、
 * 用新源重绘必须带 userConfirmed 令牌并先备份原字节）。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { embedFigureProvenance, readFigureProvenance } from '../shared/artifacts/figure-provenance.js';
import { versionOf } from '../electron/main/artifacts/version.js';
import { PRINT_PROFILE } from '../shared/artifacts/pipeline-constants.js';
import { createPipelineHarness } from './support/figure-pipeline-harness.js';
import { fakePng } from './support/fake-png.js';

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

/**
 * 这三条用例等的是**管线状态**（重试/保留人工图/带令牌重绘），不是速度：断言全是状态与字节，
 * 但 `h.waitFor` 自带 8s 预算，而 vitest 默认用例超时是 5s——一旦 CI 机器被同批的离屏 Chromium
 * （图表几何闸门）占住，真实的退避等待就可能超过 5s，用例会以 `Test timed out` 变红（断言并未失败）。
 * 所以这里给用例 20s：不放松任何断言，只让「等不到 8s」这件事按 harness 的口径报错。
 */
describe('P1b 图位出口', () => {
  it('重试：失败终态清零有界尝试后重新入队，渲染成功即 current', { timeout: 20_000 }, async () => {
    let calls = 0;
    const h = createPipelineHarness({
      figures: { 'fig-a.json': specJson('A') },
      reconcileIntervalMs: null,
      render: (request) => {
        calls += 1;
        if (calls <= 3) return { ok: false, error: '渲染器返回空图' };
        return { ok: true, png: embedFigureProvenance(fakePng(), request.provenance!) };
      },
    });
    await h.register();
    // 三次自动尝试（1 + BACKOFF 500 / 2000）后进 failed 终态。
    //
    // 不能写成「推 8 × 1000ms 盲推」：`render()` 是真异步（fs 读 spec / 原子写），
    // 退避定时器要等这次 render 的结果回到队列才以「当前假时间 + 500/2000」注册。
    // 盲推会先把假时钟走过那一步，定时器就落在已经走过的假时间上；而 `waitFor` 只等真实
    // 时间、不会再推假时钟，于是永远停在 `rendering`（实测：t=+8000 时 attempt=2、
    // rendered=2、pendingTimers=1 指向 +10000 的重试，8s 真实时间过去一动不动）。
    // `advanceUntil` 按状态推进：每次推进前先确认这次 render（含队列处理结果）已落地。
    await h.advanceUntil(() => h.lastSnapshotByName().get('fig-a')?.asset === 'failed');
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'failed');
    expect(h.rendered).toHaveLength(3);

    const result = await h.pipeline.retry({ workspaceId: h.workspaceId, name: 'fig-a' });
    expect(result).toEqual({ ok: true });
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    expect(h.rendered).toHaveLength(4);
  });

  it('保留人工图：只清 specDrift，不动 PNG 一个字节', { timeout: 20_000 }, async () => {
    const h = createPipelineHarness({
      figures: { 'fig-a.json': specJson('A'), 'fig-a.png': fakePng() },
      reconcileIntervalMs: null,
    });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'manual');
    const before = h.readFile('output/figures/fig-a.png');

    h.writeFile('output/figures/fig-a.json', specJson('A 改过'));
    await h.pipeline.reconcile(h.workspaceId);
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.specDrift === true);

    const result = await h.pipeline.keepManual({ workspaceId: h.workspaceId, name: 'fig-a' });
    expect(result).toEqual({ ok: true });
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.specDrift !== true);
    expect(h.lastSnapshotByName().get('fig-a')).toMatchObject({ asset: 'manual', reference: 'resolved' });
    expect(h.readFile('output/figures/fig-a.png').equals(before)).toBe(true);
  });

  it('用新源重绘：无 userConfirmed 令牌被拒；有令牌则备份 → 写回 → 出处命中新 spec', { timeout: 20_000 }, async () => {
    const h = createPipelineHarness({
      figures: { 'fig-a.json': specJson('A'), 'fig-a.png': fakePng() },
      reconcileIntervalMs: null,
    });
    await h.register();
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'manual');
    const next = specJson('A 改过');
    h.writeFile('output/figures/fig-a.json', next);
    await h.pipeline.reconcile(h.workspaceId);
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.specDrift === true);

    const denied = await h.pipeline.acceptRedraw({ workspaceId: h.workspaceId, name: 'fig-a', token: '   ' });
    expect(denied.ok).toBe(false);
    expect(h.rendered).toHaveLength(0);

    const accepted = await h.pipeline.acceptRedraw({ workspaceId: h.workspaceId, name: 'fig-a', token: 'ui-confirm-1' });
    expect(accepted).toEqual({ ok: true });
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');

    const png = h.readFile('output/figures/fig-a.png');
    expect(readFigureProvenance(png)?.specHash).toBe(versionOf(Buffer.from(next)));
    expect(readFigureProvenance(png)?.printProfile).toBe(PRINT_PROFILE);
    // 原字节先备份，再写回（备份文件在 output/.pipeline/manual-backup/）。
    const backupDir = join(h.workspace, 'output', '.pipeline', 'manual-backup');
    expect(existsSync(backupDir)).toBe(true);
    const backups = readdirSync(backupDir).filter((file) => file.startsWith('fig-a.png'));
    expect(backups.length).toBeGreaterThan(0);
    expect(readFileSync(join(backupDir, backups[0])).length).toBeGreaterThan(0);
    expect(h.audits.some((record) => record.event.ruleId === 'workspace-file.pipeline-user-confirmed')).toBe(true);
  });
});
