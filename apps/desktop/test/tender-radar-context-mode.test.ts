/**
 * 聊天面板 2b · 上下文模式（纯函数与主进程消毒）的单测。
 *
 * 两件事在这里钉住：
 *  1. `buildViewSnapshot` 在 `contextMode: 'none'` 时推“空内容”而不是“停推”——
 *     selected 为 null、visible 为空、计数照留、ui/privacy 照发；
 *  2. 主进程 `sanitizeViewSnapshot` 不信渲染进程的自述：`none` 时自己把行与筛选扔掉，
 *     并把 contextMode 原样回给模型（模型要能分清“用户不给”与“拿不到快照”）。
 */
import { describe, expect, it } from 'vitest';
import { TENDER_RADAR_DEMO_FIXTURE } from '@sparkii/connectors/src/tender-radar/mock.js';
import {
  DEFAULT_FILTERS, buildViewSnapshot, contextOptions, contextSwitchNote, summarizeFilters,
  type Opportunity, type PrivacyFlags, type ViewSnapshotCounts,
} from '../agents/tender-radar/surface/model.js';
import { sanitizeViewSnapshot } from '../electron/main/tender-radar-view-snapshot.js';

const privacyOff: PrivacyFlags = { privateModelAllowed: false, personalContextAllowed: false };
const counts: ViewSnapshotCounts = { visible: 2, total: 3, strong: 1, dueWithin7d: 0, following: 0 };

const items = TENDER_RADAR_DEMO_FIXTURE.tenders as unknown as Opportunity[];

describe('筛选摘要', () => {
  it('没有筛选时直说“未筛选”，不编一个空字符串', () => {
    expect(summarizeFilters(DEFAULT_FILTERS)).toBe('未筛选');
  });

  it('把范围、搜索、品类、地区、档位、状态、紧急与详评都写进一句话', () => {
    const summary = summarizeFilters({
      ...DEFAULT_FILTERS, scope: 'team', q: '净水', category: '直饮水', region: '杭州',
      band: 'strong', status: 'following', urgent: true, hasDetail: true,
    });
    expect(summary).toContain('团队');
    expect(summary).toContain('搜「净水」');
    expect(summary).toContain('品类 直饮水');
    expect(summary).toContain('地区 杭州');
    expect(summary).toContain('强匹配');
    expect(summary).toContain('跟进中');
    expect(summary).toContain('仅紧急');
    expect(summary).toContain('已有详评');
  });

  it('搜索词里的联系方式被抹掉：摘要也是会显示在界面上的文本', () => {
    expect(summarizeFilters({ ...DEFAULT_FILTERS, q: '联系 13800001111' })).not.toContain('13800001111');
  });
});

describe('上下文 chip 的三项', () => {
  it('有选中商机时「当前商机」可点，标签带标题', () => {
    const options = contextOptions({ selectedTitle: '某园区直饮水设备采购', count: 12, summary: '未筛选' });
    expect(options.map((option) => option.mode)).toEqual(['tender', 'list', 'none']);
    expect(options[0]).toMatchObject({ label: '当前商机：某园区直饮水设备采购' });
    expect(options[0]!.disabled).toBeUndefined();
    expect(options[1]!.label).toBe('当前列表：12 条 · 未筛选');
    expect(options[2]!.label).toBe('不带上下文');
  });

  it('没选中商机时「当前商机」是禁用项，而不是选完什么都不发生的空项', () => {
    const options = contextOptions({ selectedTitle: null, count: 0, summary: '未筛选' });
    expect(options[0]).toMatchObject({ mode: 'tender', disabled: true });
    expect(options[0]!.label).toContain('尚未打开商机');
  });

  it('分隔行说的是「从下一条消息起生效」', () => {
    expect(contextSwitchNote('不带上下文')).toBe('不带上下文 · 从下一条消息起生效');
  });
});

describe('view.snapshot 的 contextMode', () => {
  it("'tender' 照常带行与选中项", () => {
    const snapshot = buildViewSnapshot({
      filters: DEFAULT_FILTERS, visible: items, selected: items[0]!, counts, privacy: privacyOff,
      contextMode: 'tender', ui: { view: 'detail', offline: false, mode: 'mock', chatOpen: true },
    });
    expect(snapshot.contextMode).toBe('tender');
    expect(snapshot.visible.length).toBeGreaterThan(0);
    expect(snapshot.selected?.id).toBe(items[0]!.id);
  });

  it("'none' 推空内容而不是停推：selected=null、visible=[]、计数照留", () => {
    const snapshot = buildViewSnapshot({
      filters: { ...DEFAULT_FILTERS, category: '直饮水' }, visible: items, selected: items[0]!, counts, privacy: privacyOff,
      contextMode: 'none', ui: { view: 'detail', offline: false, mode: 'mock', chatOpen: true },
    });
    expect(snapshot.contextMode).toBe('none');
    expect(snapshot.selected).toBeNull();
    expect(snapshot.visible).toEqual([]);
    // 行与筛选都是“内容”，一律不带；计数与 ui/privacy 是状态，照发。
    expect(snapshot.filters).toEqual({});
    expect(snapshot.counts).toEqual(counts);
    expect(snapshot.ui).toMatchObject({ view: 'detail', mode: 'mock', chatOpen: true });
    expect(snapshot.privacy).toEqual(privacyOff);
    expect(JSON.stringify(snapshot)).not.toContain(items[0]!.title);
  });

  it('主进程也不信渲染进程：contextMode:none 时把行与筛选扔掉，contextMode 原样回给模型', () => {
    const leaky = {
      ...buildViewSnapshot({
        filters: { ...DEFAULT_FILTERS, q: '净水' }, visible: items, selected: items[0]!, counts, privacy: privacyOff,
        contextMode: 'tender', ui: { view: 'list', offline: false, mode: 'mock', chatOpen: true },
      }),
      contextMode: 'none',
    };
    const sanitized = sanitizeViewSnapshot(leaky, privacyOff)!;
    expect(sanitized.contextMode).toBe('none');
    expect(sanitized.visible).toEqual([]);
    expect(sanitized.selected).toBeNull();
    expect(sanitized.filters).toEqual({});
    expect(sanitized.counts.total).toBe(counts.total);
  });

  it('旧快照没有 contextMode 时按 list 读，不把整屏当成“不给上下文”', () => {
    const { contextMode: _dropped, ...legacy } = buildViewSnapshot({
      filters: DEFAULT_FILTERS, visible: items, selected: null, counts, privacy: privacyOff,
      contextMode: 'list', ui: { view: 'list', offline: false, mode: 'mock', chatOpen: false },
    });
    const sanitized = sanitizeViewSnapshot(legacy, privacyOff)!;
    expect(sanitized.contextMode).toBe('list');
    expect(sanitized.visible.length).toBeGreaterThan(0);
  });
});
