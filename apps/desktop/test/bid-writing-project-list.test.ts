/**
 * 标书项目工作列表 —— 纯逻辑单测（设计说明 §4）。
 *
 * 钉住四件事，避免列表页"看起来有数字"但口径是假的：
 *  1) 四态派生：setup / exported / drafting 且有 review 章 → 待复核 / 其余 drafting；
 *  2) 章节四段进度：0/0 不画 0%，progress 与章节明细不一致只做诊断；
 *  3) 需求覆盖：必须有 evidence 才算"已覆盖"，没有摘要就是"未核对"（不是 0%/100%）；
 *  4) 筛选 / 排序 / 视图偏好：纯函数，可在无 Electron 环境断言。
 */
import { describe, it, expect } from 'vitest';
import {
  buildProjectListItem,
  buildUnreadableProjectItem,
  deriveProjectState,
  filterProjectListItems,
  formatRelativeTime,
  pickNextChapterId,
  projectListStats,
  readListPrefs,
  serializeListPrefs,
  sortProjectListItems,
  DEFAULT_LIST_PREFS,
} from '../agents/bid-writing/surface/project-list.js';
import {
  buildRequirementSummary,
  computeRequirementCoverage,
  parseRequirementSummary,
} from '../agents/bid-writing/surface/requirement-coverage.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

const NOW = Date.UTC(2026, 0, 10, 4, 0, 0);
const DAY = 86_400_000;

function project(over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: 'bid-1',
    name: '智慧园区投标文件',
    client: '云栖科技',
    projectCode: 'ZB-2026-001',
    deadline: '2026-01-15',
    status: 'drafting',
    workspacePath: 'C:/docs/Sparkii/workspaces/bid-writing/glow-fox-k7m',
    knowledgeBases: [],
    chapters: [
      { id: '1', title: '投标函', file: '01-投标函.md', status: 'final' },
      { id: '2', title: '技术方案', file: '02-技术方案.md', status: 'review' },
      { id: '3', title: '商务响应', file: '03-商务响应.md', status: 'draft' },
      { id: '4', title: '服务承诺', file: '04-服务承诺.md', status: 'todo' },
    ],
    progress: { done: 1, total: 4 },
    version: 1,
    createdAt: 1,
    updatedAt: NOW - 2 * DAY,
    ...over,
  };
}

const SAVED_SUMMARY = buildRequirementSummary(
  [
    { status: 'covered', evidence: '1 投标函 第 2 段：资质证书编号 A-1', chapterId: '1' },
    { status: 'covered', evidence: '', chapterId: '2' },
    { status: 'partial', evidence: '3 商务响应 提到工期但缺承诺函', chapterId: '3' },
    { status: 'uncovered', chapterId: '4' },
  ],
  NOW - 2 * DAY,
);

describe('deriveProjectState — 四态派生', () => {
  it('setup / exported 原样映射', () => {
    expect(deriveProjectState(project({ status: 'setup', chapters: [] }))).toBe('setup');
    expect(deriveProjectState(project({ status: 'exported' }))).toBe('exported');
  });

  it('drafting 且任一章节 review → 待复核', () => {
    expect(deriveProjectState(project())).toBe('review');
  });

  it('drafting 但没有 review 章 → 编制中', () => {
    const p = project({ chapters: [{ id: '1', title: '投标函', status: 'draft' }] });
    expect(deriveProjectState(p)).toBe('drafting');
  });
});

describe('buildProjectListItem — 四列与口径', () => {
  it('项目与工作区列：甲方 / 编号 / 截标剩余天数 / 路径', () => {
    const vm = buildProjectListItem(project(), SAVED_SUMMARY, NOW);
    expect(vm.name).toBe('智慧园区投标文件');
    expect(vm.client).toBe('云栖科技');
    expect(vm.projectCode).toBe('ZB-2026-001');
    expect(vm.workspacePath).toContain('glow-fox-k7m');
    expect(vm.deadline.daysLeft).toBe(5);
    expect(vm.deadline.tone).toBe('soon');
    expect(vm.deadline.label).toContain('剩 5 天');
  });

  it('章节进度列：定稿数 / 总数 + 四段计数（定稿/待复核/写作中/待写）', () => {
    const vm = buildProjectListItem(project(), SAVED_SUMMARY, NOW);
    expect(vm.chapters.done).toBe(1);
    expect(vm.chapters.total).toBe(4);
    expect(vm.chapters.breakdown).toEqual({ final: 1, review: 1, draft: 1, todo: 1 });
    expect(vm.chapters.segments.map((s) => s.status)).toEqual(['final', 'review', 'draft', 'todo']);
    expect(vm.chapters.ratio).toBeCloseTo(0.25);
  });

  it('0/0 不画 0%：ratio 为 null 且给"大纲尚未生成"提示', () => {
    const vm = buildProjectListItem(project({ status: 'setup', chapters: [], progress: { done: 0, total: 0 } }), null, NOW);
    expect(vm.chapters.total).toBe(0);
    expect(vm.chapters.ratio).toBeNull();
    expect(vm.chapters.outlineEmpty).toBe(true);
    expect(vm.canExport).toBe(false);
  });

  it('progress 与章节明细不一致 → 以明细为准，并留下诊断（不改文件）', () => {
    const p = project({ progress: { done: 3, total: 9 } });
    const vm = buildProjectListItem(p, null, NOW);
    expect(vm.chapters.done).toBe(1);
    expect(vm.chapters.total).toBe(4);
    expect(vm.progressMismatch).toEqual({ stored: { done: 3, total: 9 }, derived: { done: 1, total: 4 } });
    // 纯函数：源对象不被改写。
    expect(p.progress).toEqual({ done: 3, total: 9 });
  });

  it('没有存过核对摘要 → 未核对（绝不显示 0% / 100%）', () => {
    const vm = buildProjectListItem(project(), null, NOW);
    expect(vm.coverage.state).toBe('none');
    expect(vm.coverage.ratio).toBeNull();
    expect(vm.coverageLabel).toBe('未核对');
  });

  it('有摘要 → 有证据的覆盖率 + 待补条数；正文更新后标记可能过期', () => {
    const vm = buildProjectListItem(project({ updatedAt: NOW }), SAVED_SUMMARY, NOW);
    expect(vm.coverage.covered).toBe(1);
    expect(vm.coverage.total).toBe(4);
    expect(vm.coverage.pending).toBe(3);
    expect(vm.coverageLabel).toContain('已覆盖 1 / 4');
    expect(vm.coverageLabel).toContain('待补 3');
    expect(vm.coverage.stale).toBe(true);
  });

  it('已导出不是终态：仍可导出，动作由 exported 决定', () => {
    const vm = buildProjectListItem(project({ status: 'exported' }), SAVED_SUMMARY, NOW);
    expect(vm.state).toBe('exported');
    expect(vm.exported).toBe(true);
    expect(vm.canExport).toBe(true);
  });

  it('下次该写哪一章：待复核 → 草稿 → 未开始，都不含定稿', () => {
    expect(pickNextChapterId(project())).toBe('2');
    expect(pickNextChapterId(project({
      chapters: [
        { id: '1', title: '投标函', file: '01.md', status: 'final' },
        { id: '2', title: '技术方案', file: '02.md', status: 'draft' },
        { id: '3', title: '商务响应', file: '03.md', status: 'todo' },
      ],
    }))).toBe('2');
    expect(pickNextChapterId(project({
      chapters: [
        { id: '1', title: '投标函', file: '01.md', status: 'final' },
        { id: '2', title: '技术方案', file: '02.md', status: 'todo' },
      ],
    }))).toBe('2');
    // 全定稿：没有待办章时不乱指。
    expect(pickNextChapterId(project({
      chapters: [{ id: '1', title: '投标函', file: '01.md', status: 'final' }],
    }))).toBeNull();
  });
});

describe('computeRequirementCoverage — 有证据才算覆盖', () => {
  it('covered 但没有 evidence 不计入已覆盖，而是待补', () => {
    const cov = computeRequirementCoverage([
      { status: 'covered', evidence: '2 技术方案 第 1 段："双活部署"' },
      { status: 'covered', evidence: '   ' },
      { status: 'partial', evidence: '提了但缺参数' },
      { status: 'uncovered' },
    ]);
    expect(cov.total).toBe(4);
    expect(cov.covered).toBe(1);
    expect(cov.partial).toBe(1);
    expect(cov.uncovered).toBe(1);
    expect(cov.pending).toBe(3);
    expect(cov.ratio).toBeCloseTo(0.25);
  });

  it('空清单 / 全空证据 → ratio 为 null，不是 0%', () => {
    expect(computeRequirementCoverage([]).ratio).toBeNull();
    const cov = computeRequirementCoverage([{ status: 'covered', evidence: '' }]);
    expect(cov.covered).toBe(0);
    expect(cov.ratio).toBeNull();
  });

  it('兼容 checks 形态（covered 布尔 + chapter 字段）', () => {
    const cov = computeRequirementCoverage([
      { covered: true, evidence: '3 商务响应', chapter: '3' },
      { covered: false },
    ]);
    expect(cov.covered).toBe(1);
    expect(cov.pending).toBe(1);
  });

  it('摘要序列化 / 解析往返；坏 JSON 读成 null（回到未核对）', () => {
    const parsed = parseRequirementSummary(JSON.stringify(SAVED_SUMMARY));
    expect(parsed?.generatedAt).toBe(SAVED_SUMMARY.generatedAt);
    expect(parsed?.covered).toBe(1);
    expect(parseRequirementSummary('{not json')).toBeNull();
    expect(parseRequirementSummary(JSON.stringify({ version: 1 }))).toBeNull();
  });
});

describe('截标剩余天数的强调规则', () => {
  const toneAt = (iso: string) => buildProjectListItem(project({ deadline: iso }), null, NOW).deadline;

  it('29 天不算强调（later），只有 7 天内才 soon', () => {
    const later = toneAt('2026-02-08'); // 距离 2026-01-10 共 29 天
    expect(later.daysLeft).toBe(29);
    expect(later.tone).toBe('later');
    expect(later.label).toBe('剩 29 天');
    expect(toneAt('2026-01-17').tone).toBe('soon');
    expect(toneAt('2026-01-17').daysLeft).toBe(7);
  });

  it('8 天回到 later，今天与过期各归各的色', () => {
    expect(toneAt('2026-01-18').tone).toBe('later');
    expect(toneAt('2026-01-10').tone).toBe('soon');
    expect(toneAt('2026-01-10').label).toBe('今天截标');
    expect(toneAt('2026-01-09').tone).toBe('overdue');
    expect(toneAt('2026-01-09').label).toBe('已过期 1 天');
  });
});

describe('筛选与排序', () => {
  const a = buildProjectListItem(project({ id: 'a', name: '智慧园区', client: '云栖科技', projectCode: 'ZB-001', updatedAt: NOW }), SAVED_SUMMARY, NOW);
  const b = buildProjectListItem(project({
    id: 'b',
    name: '地铁安检',
    client: '轨道集团',
    projectCode: 'ZB-002',
    status: 'setup',
    chapters: [],
    progress: { done: 0, total: 0 },
    deadline: null,
    updatedAt: NOW - DAY,
  }), null, NOW);
  const c = buildProjectListItem(project({
    id: 'c',
    name: '数据中心',
    client: '云栖科技',
    projectCode: 'ZB-003',
    status: 'exported',
    deadline: '2026-01-01',
    updatedAt: NOW - 2 * DAY,
  }), SAVED_SUMMARY, NOW);
  const items = [a, b, c];

  it('搜索只匹配项目名 / 甲方 / 项目编号', () => {
    expect(filterProjectListItems(items, { query: '云栖', state: 'all', onlyPending: false }).map((i) => i.id)).toEqual(['a', 'c']);
    expect(filterProjectListItems(items, { query: 'zb-003', state: 'all', onlyPending: false }).map((i) => i.id)).toEqual(['c']);
    // 章节标题不是搜索目标（避免"搜到了却不知道为什么"）。
    expect(filterProjectListItems(items, { query: '技术方案', state: 'all', onlyPending: false })).toEqual([]);
  });

  it('四态筛选', () => {
    expect(filterProjectListItems(items, { query: '', state: 'setup', onlyPending: false }).map((i) => i.id)).toEqual(['b']);
    expect(filterProjectListItems(items, { query: '', state: 'review', onlyPending: false }).map((i) => i.id)).toEqual(['a']);
    expect(filterProjectListItems(items, { query: '', state: 'exported', onlyPending: false }).map((i) => i.id)).toEqual(['c']);
  });

  it('仅看待补需求：没有核对结果的排后面（不假装 0 待补）', () => {
    expect(filterProjectListItems(items, { query: '', state: 'all', onlyPending: true }).map((i) => i.id)).toEqual(['a', 'c']);
  });

  it('默认最近更新倒序', () => {
    expect(sortProjectListItems(items, 'updated').map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('截标日期升序、无日期排最后', () => {
    expect(sortProjectListItems(items, 'deadline').map((i) => i.id)).toEqual(['c', 'a', 'b']);
  });

  it('章节进度降序、无大纲排最后', () => {
    expect(sortProjectListItems(items, 'progress').map((i) => i.id)).toEqual(['a', 'c', 'b']);
  });

  it('待补需求降序、没有核对结果排最后', () => {
    expect(sortProjectListItems(items, 'pending').map((i) => i.id)).toEqual(['a', 'c', 'b']);
  });
});

describe('页头统计与视图偏好', () => {
  const items = [
    buildProjectListItem(project({ id: 'a' }), SAVED_SUMMARY, NOW),
    buildProjectListItem(project({ id: 'b', status: 'setup', chapters: [], deadline: null }), null, NOW),
    buildProjectListItem(project({ id: 'c', status: 'exported', deadline: '2026-02-01' }), null, NOW),
    buildProjectListItem(project({ id: 'd', deadline: '2026-01-05' }), null, NOW),
  ];

  it('总数 / 编制中（含待复核）/ 7 天内截标', () => {
    // dueSoon 只数 0..7 天（已过期另有红色剩余天数，不混进「7 天内截标」）。
    expect(projectListStats(items)).toEqual({ total: 4, drafting: 2, dueSoon: 1 });
  });

  it('偏好解析宽容：坏值回到默认，合法值原样保留', () => {
    expect(readListPrefs(null)).toEqual(DEFAULT_LIST_PREFS);
    expect(readListPrefs('{"view":"cards","state":"review","sort":"pending"}')).toEqual({
      view: 'cards', state: 'review', sort: 'pending',
    });
    expect(readListPrefs('{"view":"weird","state":"all","sort":"nope"}')).toEqual(DEFAULT_LIST_PREFS);
    const raw = serializeListPrefs({ view: 'cards', state: 'exported', sort: 'progress' });
    expect(readListPrefs(raw)).toEqual({ view: 'cards', state: 'exported', sort: 'progress' });
  });

  it('更新时间用相对说法，老于 7 天用日期', () => {
    expect(formatRelativeTime(NOW - 30_000, NOW)).toBe('刚刚');
    expect(formatRelativeTime(NOW - 5 * 60_000, NOW)).toBe('5 分钟前');
    expect(formatRelativeTime(NOW - 3 * 3_600_000, NOW)).toBe('3 小时前');
    expect(formatRelativeTime(NOW - 2 * DAY, NOW)).toBe('2 天前');
    expect(formatRelativeTime(NOW - 20 * DAY, NOW)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('读不出来的项目（P1-18 / S3）', () => {
  const broken = buildUnreadableProjectItem({
    workspacePath: 'C:/w/broken',
    name: '坏项目',
    updatedAt: NOW,
    reason: 'project.json 读不出来',
  }, NOW);
  const healthy = buildProjectListItem(project({
    id: 'a',
    updatedAt: NOW,
    deadline: null,
    chapters: [{ id: '1', title: '投标函', file: '01-投标函.md', status: 'todo' }],
  }), SAVED_SUMMARY, NOW);

  it('无法读取的行有独立标记，不冒充四态、不编章节数字', () => {
    expect(broken.unreadable).toBe(true);
    expect(broken.stateLabel).toBe('无法读取');
    expect(broken.name).toBe('坏项目');
    expect(broken.chapters.total).toBe(0);
    expect(broken.canExport).toBe(false);
    expect(broken.nextChapterId).toBeNull();
    expect(healthy.unreadable).toBe(false);
  });

  it('四态筛选和「仅看待补需求」不会把无法读取的项目伪装成命中', () => {
    const all = [healthy, broken];
    expect(filterProjectListItems(all, { query: '', state: 'all', onlyPending: false }).map((i) => i.id))
      .toEqual(['a', broken.id]);
    expect(filterProjectListItems(all, { query: '', state: 'drafting', onlyPending: false }).map((i) => i.id))
      .toEqual(['a']);
    expect(filterProjectListItems(all, { query: '', state: 'all', onlyPending: true }).map((i) => i.id))
      .toEqual(['a']);
  });

  it('搜索能按项目名找到无法读取的行（用户要能定位它）', () => {
    expect(filterProjectListItems([broken], { query: '坏项目', state: 'all', onlyPending: false }).map((i) => i.id))
      .toEqual([broken.id]);
  });

  it('页头统计把无法读取的项目算进总数，但不计入编制中 / 7 天内截标', () => {
    expect(projectListStats([healthy, broken])).toEqual({ total: 2, drafting: 1, dueSoon: 0 });
  });
});
