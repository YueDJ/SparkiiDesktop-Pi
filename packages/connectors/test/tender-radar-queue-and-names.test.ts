/**
 * 平台 PR #58 的两组新字段：**字段缺失就是老服务端**，不是空串、不是 0。
 *
 *  - `/v1/analyses/{id}/status`：`queuePosition` / `etaSeconds` / `etaEstimated`；
 *  - `/v1/tenders*`：`followUp.ownerName`；`/timeline`：每条 `actorName`。
 *
 * 这里只钉「解码层不丢字段」：归一化器过去会把 timeline 上不认识的键丢掉，
 * 于是服务端下发了名字、界面还是「某成员」。类型层用字面量赋值钉住「可选」。
 */
import { describe, expect, it } from 'vitest';
import type { AnalysisProgress, TenderFollowUp, TenderTimelineItem } from '../src/tender-radar/types.js';
import { normalizeTender, normalizeTimelineItem } from '../src/tender-radar/normalize.js';

describe('analysis status · queue / eta 是可选字段', () => {
  it('accepts the three keys on AnalysisProgress and keeps them optional', () => {
    const queued: AnalysisProgress = {
      analysisId: 'AN-1', tenderId: 'T-1', status: 'queued', stage: 'queued', progress: 0,
      updatedAt: '2026-12-16T00:00:00Z', queuePosition: 3, etaSeconds: 180, etaEstimated: true,
    };
    // 老服务端：三个键一个都不发，仍然是一份合法的状态回包。
    const legacy: AnalysisProgress = {
      analysisId: 'AN-2', tenderId: 'T-1', status: 'running', stage: 'generating_report', progress: 85,
      updatedAt: '2026-12-16T00:00:00Z',
    };
    expect(queued.queuePosition).toBe(3);
    expect(queued.etaSeconds).toBe(180);
    expect(queued.etaEstimated).toBe(true);
    expect(legacy).not.toHaveProperty('queuePosition');
    expect(legacy).not.toHaveProperty('etaSeconds');
  });
});

describe('tender · followUp.ownerName 与 timeline.actorName', () => {
  it('keeps followUp.ownerName on the tender and its followUp (nobody means the key is absent)', () => {
    const withName = normalizeTender({
      id: 'T-1', title: '商机', kind: 'announcement', buyer: '甲方', region: '广州', category: '直饮水',
      publishedAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', version: 1,
      sources: [], summary: '', hasDetail: false, privacy: 'team',
      followUp: { status: 'following', ownerUserId: 'u-1', ownerName: '王工', updatedAt: '2026-12-01T00:00:00Z' },
    });
    expect(withName.followUp).toMatchObject({ status: 'following', ownerUserId: 'u-1', ownerName: '王工' });

    const withoutName: TenderFollowUp = { status: 'following', ownerUserId: 'u-1', updatedAt: '2026-12-01T00:00:00Z' };
    expect(withoutName).not.toHaveProperty('ownerName');
  });

  it('keeps actorName on every timeline item and drops it when the server sends none', () => {
    const named = normalizeTimelineItem({
      id: 'e1', kind: 'claimed', occurredAt: '2026-12-01T00:00:00Z', title: '认领商机',
      actor: '8f3c2a10-5d4b-4c9e-9a71-6b2c0d9e4f11', actorName: '李工',
    });
    expect(named).toMatchObject({ actorName: '李工' });
    const legacy: TenderTimelineItem = normalizeTimelineItem({
      id: 'e2', kind: 'claimed', occurredAt: '2026-12-01T00:00:00Z', title: '认领商机',
      actor: '8f3c2a10-5d4b-4c9e-9a71-6b2c0d9e4f11',
    })!;
    expect(legacy).not.toHaveProperty('actorName');
  });
});
