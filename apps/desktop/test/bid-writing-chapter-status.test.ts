/**
 * 章节状态机 + 大纲编辑的纯逻辑（`surface/chapter-status.ts`）。
 *
 * 钉住四件事：
 *  a. 四态归一化：没有 status / 早期三值 / 拼错都落到 `todo/draft/final`，永不 undefined；
 *  b. 进度只数「定稿」，不是总章数、也不是 0/0；
 *  c. 新增/重命名/移动/删除只动 chapters 数组：id 与 file 稳定、顺序正确、删除只删条目；
 *  d. 要求清单挂在被删章节上的条数算得出来（面板据此显示「章节已删除」）。
 */
import { describe, it, expect } from 'vitest';
import {
  CHAPTER_STATUSES,
  CHAPTER_STATUS_LABEL,
  addChapter,
  allocateChapterId,
  chapterFileName,
  chapterProgress,
  chapterStatusCounts,
  chapterStatusOf,
  danglingRequirementCount,
  deleteChapter,
  formatChapterProgress,
  moveChapter,
  normalizeChapterStatus,
  renameChapter,
  setChapterStatus,
  siblingIds,
} from '../agents/bid-writing/surface/chapter-status.js';
import type { Chapter } from '../agents/bid-writing/surface/project-store.js';

const CHAPTERS: Chapter[] = [
  { id: '1', title: '投标函', file: '01-投标函.md', status: 'final' },
  { id: '3', title: '技术方案', file: '03-技术方案.md', status: 'draft' },
  { id: '3.1', title: '总体架构', file: '03-01-总体架构.md', status: 'todo' },
  { id: '3.2', title: '实施计划' },
  { id: '4', title: '报价表', file: '04-报价表.md' },
];

describe('章节状态 — 四态归一化', () => {
  it('keeps the four canonical values and their labels', () => {
    expect(CHAPTER_STATUSES).toEqual(['todo', 'draft', 'review', 'final']);
    expect(CHAPTER_STATUS_LABEL).toEqual({ todo: '未开始', draft: '草稿', review: '待复核', final: '定稿' });
    for (const status of CHAPTER_STATUSES) expect(normalizeChapterStatus(status)).toBe(status);
  });

  it('reads missing / legacy / sloppy values as one of the four states', () => {
    // 老项目没有 status 字段 → 未开始（不是 undefined，也不是 draft）。
    expect(chapterStatusOf({})).toBe('todo');
    expect(normalizeChapterStatus(undefined)).toBe('todo');
    expect(normalizeChapterStatus('')).toBe('todo');
    // 早期三值。
    expect(normalizeChapterStatus('editing')).toBe('draft');
    expect(normalizeChapterStatus('done')).toBe('final');
    // 拼写/大小写错误不许把章节吞掉。
    expect(normalizeChapterStatus('FINAL')).toBe('final');
    expect(normalizeChapterStatus('  Done ')).toBe('final');
    expect(normalizeChapterStatus('whatever')).toBe('todo');
    expect(normalizeChapterStatus(3)).toBe('todo');
  });

  it('switches between states (including rollback) without touching other chapters', () => {
    const drafted = setChapterStatus(CHAPTERS, ['3.1'], 'review');
    expect(drafted.map((c) => chapterStatusOf(c))).toEqual(['final', 'draft', 'review', 'todo', 'todo']);
    const rolledBack = setChapterStatus(drafted, ['1'], 'draft');
    expect(chapterStatusOf(rolledBack[0])).toBe('draft');
    // 未知 id 不产生新章节，也不改任何东西。
    expect(setChapterStatus(CHAPTERS, ['9.9'], 'final')).toBe(CHAPTERS);
  });

  it('counts only 定稿 in progress (never 0/0, never the total)', () => {
    const progress = chapterProgress(CHAPTERS);
    expect(progress).toEqual({ done: 1, total: 5 });
    expect(formatChapterProgress(progress)).toBe('已定稿 1 / 5');
    // 全是草稿 → 0 定稿，但不是 0/0。
    expect(formatChapterProgress(chapterProgress([{ status: 'draft' }, { status: 'review' }]))).toBe('已定稿 0 / 2');
    expect(chapterStatusCounts(CHAPTERS)).toEqual({ todo: 3, draft: 1, review: 0, final: 1 });
  });
});

describe('大纲编辑 — 只动 chapters 数组', () => {
  it('allocates ids and file names that match the existing outline convention', () => {
    // 同级取未占用的最小序号（删除后的空洞会被复用）。
    expect(allocateChapterId(CHAPTERS)).toBe('2');
    expect(allocateChapterId(CHAPTERS, '3')).toBe('3.3');
    expect(chapterFileName('4', '报价表')).toBe('04-报价表.md');
    expect(chapterFileName('3.3', '质量保证 / 措施')).toBe('03-03-质量保证-措施.md');
    // 标题全是非法字符时文件名不能是空的。
    expect(chapterFileName('1', '///')).toBe('01-chapter.md');
  });

  it('adds a sibling at the end of the root level, with its own file and 未开始 status', () => {
    const { chapters, chapter } = addChapter(CHAPTERS, { title: '商务条款' });
    expect(chapter).toMatchObject({ id: '2', title: '商务条款', file: '02-商务条款.md', status: 'todo' });
    expect(chapters.map((c) => c.id)).toEqual(['1', '3', '3.1', '3.2', '4', '2']);
    // 原有章节一个不落、内容不变。
    expect(chapters.slice(0, 5)).toEqual(CHAPTERS);
  });

  it('adds a child after the parent subtree (not in the middle of it)', () => {
    const { chapters, chapter } = addChapter(CHAPTERS, { title: '安全措施', parentId: '3' });
    expect(chapter.id).toBe('3.3');
    expect(chapter.file).toBe('03-03-安全措施.md');
    // 插在 3.2 之后、4 之前 —— 子章节不能漂到别的父章节后面。
    expect(chapters.map((c) => c.id)).toEqual(['1', '3', '3.1', '3.2', '3.3', '4']);
    expect(() => addChapter(CHAPTERS, { title: 'x', parentId: '9' })).toThrow(/父章节不存在/);
  });

  it('renames the title only: id and file path stay put', () => {
    const renamed = renameChapter(CHAPTERS, '3.1', '  总体技术架构  ');
    const target = renamed.find((c) => c.id === '3.1')!;
    expect(target.title).toBe('总体技术架构');
    expect(target.file).toBe('03-01-总体架构.md');
    expect(renamed.find((c) => c.id === '3')!.title).toBe('技术方案');
    // 空白标题不算改（不写空标题）。
    expect(renameChapter(CHAPTERS, '3.1', '   ')).toBe(CHAPTERS);
  });

  it('moves a chapter with its subtree and keeps parents before children', () => {
    const up = moveChapter(CHAPTERS, '3', 'up');
    expect(up.map((c) => c.id)).toEqual(['3', '3.1', '3.2', '1', '4']);
    const down = moveChapter(CHAPTERS, '1', 'down');
    expect(down.map((c) => c.id)).toEqual(['3', '3.1', '3.2', '1', '4']);
    // 同级子章节之间换位。
    expect(moveChapter(CHAPTERS, '3.2', 'up').map((c) => c.id)).toEqual(['1', '3', '3.2', '3.1', '4']);
    // 边界上不再动（返回同一数组引用，调用方据此跳过写盘）。
    expect(moveChapter(CHAPTERS, '1', 'up')).toBe(CHAPTERS);
    expect(moveChapter(CHAPTERS, '4', 'down')).toBe(CHAPTERS);
    expect(moveChapter(CHAPTERS, '3.2', 'down')).toBe(CHAPTERS);
    expect(siblingIds(CHAPTERS, '3.2')).toEqual(['3.1', '3.2']);
  });

  it('deletes the subtree from the outline but leaves the chapter files alone', () => {
    const { chapters, removed } = deleteChapter(CHAPTERS, '3');
    expect(chapters.map((c) => c.id)).toEqual(['1', '4']);
    expect(removed.map((c) => c.id)).toEqual(['3', '3.1', '3.2']);
    // 删的只是 chapters 数组里的条目：file 字段原样留在 removed 里，
    // 供界面告诉用户"正文文件还在 output/manuscript"（本模块不提供任何删文件能力）。
    expect(removed.map((c) => c.file)).toEqual(['03-技术方案.md', '03-01-总体架构.md', undefined]);
    expect(deleteChapter(CHAPTERS, '9.9')).toEqual({ chapters: CHAPTERS, removed: [] });
  });

  it('counts requirements that would dangle after a delete (only ones alive today)', () => {
    const requirementChapterIds = ['3', '3.1', '1', '', '9.8'];
    expect(danglingRequirementCount(CHAPTERS, requirementChapterIds, ['3', '3.1', '3.2'])).toBe(2);
    // 本来就悬空的（9.8）不算这次删除造成的。
    expect(danglingRequirementCount(CHAPTERS, ['9.8'], ['3'])).toBe(0);
  });
});
