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

describe('P1b 图位出口', () => {
  it('重试：失败终态清零有界尝试后重新入队，渲染成功即 current', async () => {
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
    for (let step = 0; step < 8 && h.lastSnapshotByName().get('fig-a')?.asset !== 'failed'; step += 1) {
      await h.clock.advance(1_000);
    }
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'failed');
    expect(h.rendered).toHaveLength(3);

    const result = await h.pipeline.retry({ workspaceId: h.workspaceId, name: 'fig-a' });
    expect(result).toEqual({ ok: true });
    await h.waitFor(() => h.lastSnapshotByName().get('fig-a')?.asset === 'current');
    expect(h.rendered).toHaveLength(4);
  });

  it('保留人工图：只清 specDrift，不动 PNG 一个字节', async () => {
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

  it('用新源重绘：无 userConfirmed 令牌被拒；有令牌则备份 → 写回 → 出处命中新 spec', async () => {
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
