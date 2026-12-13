/**
 * `deriveFigureState`（设计 B1/B2 / 附录 B2）：判定顺序与 7×2 的两个维度。
 *
 * 这层是纯函数：不认识 markdown、不读盘。UI 的「显示哪个样式」与事件里的
 * `asset`/`reference` 都从它来，所以判定顺序（manual 先于 stale、job 先于 failed、
 * 旧字节在 rendering/stale/failed 时不显示）必须逐条钉住。
 */
import { describe, expect, it } from 'vitest';
import { deriveFigureState, diffPipelineSnapshots, toPipelineSnapshot } from '../shared/artifacts/figure-state.js';
import { MAX_ATTEMPTS, PRINT_PROFILE } from '../shared/artifacts/pipeline-constants.js';

const NOW = 1_700_000_000_000;
const spec = { version: 'spec-v1', bytes: 100 };
const provenance = (specHash: string) => ({ specHash, printProfile: PRINT_PROFILE, renderer: 'r' });

describe('7×2 判定顺序', () => {
  it('占位图：placeholder / resolved（合法交付物，不是错误）', () => {
    const state = deriveFigureState({ name: 'pending-x', pendingPlaceholder: true, now: NOW }, PRINT_PROFILE, 0);
    expect(state).toMatchObject({ asset: 'placeholder', reference: 'resolved' });
  });

  it('有 PNG 无出处 = manual / resolved；spec 变过 = specDrift', () => {
    const state = deriveFigureState({
      name: 'x',
      spec,
      png: { version: 'png-v1', provenance: null },
      observedSpecHash: 'spec-v0',
      now: NOW,
    }, PRINT_PROFILE, 0);
    expect(state).toMatchObject({ asset: 'manual', reference: 'resolved', specDrift: true });
  });

  it('老管线 PNG（mxfile）不是 manual：有 spec 时是 stale（§7 迁移表）', () => {
    const state = deriveFigureState({
      name: 'x',
      spec,
      png: { version: 'png-v1', provenance: null, legacyOwn: true },
      now: NOW,
    }, PRINT_PROFILE, 0);
    expect(state).toMatchObject({ asset: 'stale', reference: 'unresolved' });
  });

  it('有任务 = rendering / unresolved；带队列位置、attempt、deadline', () => {
    const state = deriveFigureState({
      name: 'x',
      spec,
      png: { version: 'png-v1', provenance: provenance('old') },
      job: { queuedAt: NOW, queuePosition: 3, attempt: 1, running: true, startedAt: NOW, deadlineAt: NOW + 20_000 },
      lastError: { code: 'RENDER_FAILED', message: 'old', at: NOW - 1 },
      now: NOW,
    }, PRINT_PROFILE, 0);
    expect(state).toMatchObject({
      asset: 'rendering',
      reference: 'unresolved',
      queuePosition: 3,
      attempt: 1,
      deadlineAt: NOW + 20_000,
    });
  });

  it('failed：永久码一次即终态；瞬时码要次数用尽', () => {
    const permanent = deriveFigureState({
      name: 'x',
      spec,
      lastError: { code: 'BAD_SOURCE', message: '坏源', at: NOW },
      now: NOW,
    }, PRINT_PROFILE, 1);
    expect(permanent).toMatchObject({ asset: 'failed', reference: 'unresolved', code: 'BAD_SOURCE', attempts: 1 });

    const transientOnce = deriveFigureState({
      name: 'x',
      spec,
      lastError: { code: 'RENDER_FAILED', message: 'boom', at: NOW },
      now: NOW,
    }, PRINT_PROFILE, 1);
    expect(transientOnce.asset).toBe('stale');

    const transientExhausted = deriveFigureState({
      name: 'x',
      spec,
      lastError: { code: 'RENDER_FAILED', message: 'boom', at: NOW },
      now: NOW,
    }, PRINT_PROFILE, MAX_ATTEMPTS);
    expect(transientExhausted).toMatchObject({ asset: 'failed', code: 'RENDER_FAILED', attempts: MAX_ATTEMPTS });
  });

  it('current：出处 hash 与 spec 一致且打印口径一致；口径变了即 stale', () => {
    const current = deriveFigureState({
      name: 'x',
      spec,
      png: { version: 'png-v2', provenance: provenance('spec-v1') },
      now: NOW,
    }, PRINT_PROFILE, 0);
    expect(current).toMatchObject({ asset: 'current', reference: 'resolved' });

    const otherProfile = deriveFigureState({
      name: 'x',
      spec,
      png: { version: 'png-v2', provenance: provenance('spec-v1') },
      now: NOW,
    }, '1200px@300dpi', 0);
    expect(otherProfile.asset).toBe('stale');
  });

  it('unmanaged：无源 / 只有 drawio，reference 一律 unresolved', () => {
    const noSource = deriveFigureState({ name: 'x', now: NOW }, PRINT_PROFILE, 0);
    expect(noSource).toMatchObject({ asset: 'unmanaged', reference: 'unresolved', reason: 'no-source' });
    const drawioOnly = deriveFigureState({ name: 'x', drawio: true, now: NOW }, PRINT_PROFILE, 0);
    expect(drawioOnly).toMatchObject({ asset: 'unmanaged', reason: 'drawio-only' });
  });
});

describe('快照 diff', () => {
  it('只发与上次不同的 figure；删除的 figure 发一条 unmanaged', () => {
    const first = toPipelineSnapshot(deriveFigureState({ name: 'a', spec, now: NOW }, PRINT_PROFILE, 0));
    const previous = new Map([['a', first], ['b', first]]);
    const next = new Map([['a', first]]);
    const changed = diffPipelineSnapshots(previous, next);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ name: 'b', asset: 'unmanaged' });
    expect(diffPipelineSnapshots(previous, new Map(previous))).toEqual([]);
  });
});
