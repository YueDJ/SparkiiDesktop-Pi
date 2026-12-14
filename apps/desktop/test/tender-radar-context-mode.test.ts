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

  it("'list' 无选中时仍带可见窗口行，selected 为 null", () => {
    const snapshot = buildViewSnapshot({
      filters: DEFAULT_FILTERS, visible: items, selected: null, counts, privacy: privacyOff,
      contextMode: 'list', ui: { view: 'list', offline: false, mode: 'mock', chatOpen: true },
    });
    expect(snapshot.contextMode).toBe('list');
    expect(snapshot.selected).toBeNull();
    expect(snapshot.visible.map((row) => row.id)).toEqual(items.map((item) => item.id));
    const sanitized = sanitizeViewSnapshot(snapshot, privacyOff)!;
    expect(sanitized.contextMode).toBe('list');
    expect(sanitized.selected).toBeNull();
    expect(sanitized.visible.length).toBe(items.length);
  });

  it("'tender' 且选中项失效或被隐私规则剔除时仍带 visible[]，selected=null 且不编造锚点", () => {
    const privateSelected = {
      kind: 'private', id: 'M-9', title: '我的私有机密', region: '深圳', category: '直饮水',
      status: 'new', createdAt: '', updatedAt: '', attachments: [], timeline: [],
    } as unknown as Opportunity;
    const renderer = buildViewSnapshot({
      filters: DEFAULT_FILTERS, visible: items, selected: privateSelected, counts, privacy: privacyOff,
      contextMode: 'tender', ui: { view: 'detail', offline: false, mode: 'mock', chatOpen: true },
    });
    expect(renderer.contextMode).toBe('tender');
    expect(renderer.selected).toBeNull();
    expect(renderer.visible.length).toBeGreaterThan(0);
    const sanitized = sanitizeViewSnapshot(renderer, privacyOff)!;
    expect(sanitized.contextMode).toBe('tender');
    expect(sanitized.selected).toBeNull();
    expect(sanitized.visible.map((row) => row.id)).toEqual(items.map((item) => item.id));
    expect(sanitized).not.toHaveProperty('anchor');
    expect(sanitized).not.toHaveProperty('lastOpened');
    expect(JSON.stringify(sanitized)).not.toContain('我的私有机密');
  });

  it("'none' 推空内容而不是停推：selected=null、visible=[]、计数照留", () => {
    const snapshot = buildViewSnapshot({
      filters: { ...DEFAULT_FILTERS, category: '直饮水' }, visible: items, selected: items[0]!, counts, privacy: privacyOff,
      contextMode: 'none', ui: { view: 'detail', offline: false, mode: 'mock', chatOpen: true },
    });
    expect(snapshot.contextMode).toBe('none');
    expect(snapshot.selected).toBeNull();
    expect(snapshot.visible).toEqual([]);
    // 行与筛选都是“内容”，一律不带；计数、范围、ui/privacy 是状态，照发。
    expect(snapshot.filters).toEqual({});
    expect(snapshot.counts).toEqual(counts);
    expect(snapshot.scope).toBe('all');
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

describe('visible 窗口与截断', () => {
  it('40+ 行里剔除私有行后只给前 30 行：truncated/counts 如实，且行序不与屏幕行号对齐', () => {
    const privateAt = new Set([5, 10, 15, 20, 25, 30, 35, 40]);
    const raw = Array.from({ length: 45 }, (_, index) => ({
      id: `T-${index}`,
      title: `商机 ${index}`,
      kind: privateAt.has(index) ? 'private' : 'announcement',
      ...(privateAt.has(index) ? { status: 'new' } : { privacy: 'team', buyer: '采购单位', region: '广州', category: '直饮水', publishedAt: '', updatedAt: '', version: 1, sources: [], summary: '', hasDetail: false }),
    })) as unknown as Opportunity[];
    const modelCounts: ViewSnapshotCounts = { visible: 37, total: 37, strong: 0, dueWithin7d: 0, following: 0 };
    const renderer = buildViewSnapshot({
      filters: DEFAULT_FILTERS, visible: raw, selected: null, counts: modelCounts, privacy: privacyOff,
      contextMode: 'list', ui: { view: 'list', offline: false, mode: 'live', chatOpen: true },
    });
    const snapshot = sanitizeViewSnapshot(renderer, privacyOff)!;
    expect(snapshot.visible).toHaveLength(30);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.counts.visible).toBe(37);
    expect(snapshot.visible.every((row) => row.id !== 'T-5' && row.id !== 'T-40')).toBe(true);
    // T-11 is at screen/list index 11, but index 9 in the model window because T-5 and T-10 were removed.
    expect(snapshot.visible[9]?.id).toBe('T-11');
    expect(snapshot.visible[29]?.id).toBe('T-36');
    expect(snapshot.visible.some((row) => row.id === 'T-37')).toBe(false);
  });

  it('主进程在 privateIds 剔除后重排窗口，不把屏幕行号当索引', () => {
    const rows = Array.from({ length: 34 }, (_, index) => ({
      id: `T-${index}`, title: `商机 ${index}`, hasDetail: false,
      ...(index === 1 ? { private: true as const } : {}),
    }));
    const sanitized = sanitizeViewSnapshot(
      { visible: rows, counts: { visible: 34, total: 34, strong: 0, dueWithin7d: 0, following: 0 } },
      privacyOff,
    )!;
    expect(sanitized.visible).toHaveLength(30);
    expect(sanitized.truncated).toBe(true);
    expect(sanitized.visible[0]?.id).toBe('T-0');
    expect(sanitized.visible[1]?.id).toBe('T-2');
    expect(sanitized.visible.some((row) => row.id === 'T-1')).toBe(false);
    expect(sanitized.visible[29]?.id).toBe('T-30');
  });
});
