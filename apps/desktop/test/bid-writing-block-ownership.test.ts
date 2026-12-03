/**
 * P0 回归：块归属校验。
 *
 * 真机第二轮把智能体的对话总结写进了 8.14 的正文（PDF 第 18 页）：
 * 那条补丁的块 id 是 `blk-8-5`（8.5 能耗与环境管理，文件
 * `10-建设方案-业务模块.md`），而当时打开的章节是 8.14，`applyAiPatch` 只认
 * 「当前活动章的文件」就合并了。这里钉住三件事：
 *  1. `blk-<章号>` 能解析出章（含小节级锚点回退到上级章）；
 *  2. 归属不符 → 整份补丁不写盘，且报错点名「哪一块 / 属于哪章 / 当前是哪章」；
 *  3. 共用同一个正文文件的多章（8.13 / 8.14）照旧相互可写。
 */
import { describe, it, expect } from 'vitest';
import {
  chapterIdOfBlockId,
  checkPatchOwnership,
  ownerChapterOf,
  ownerChaptersOf,
  patchBlockIds,
  patchRejectionMessage,
  patchTailOf,
} from '../agents/bid-writing/surface/block-ownership.js';
import type { Chapter } from '../agents/bid-writing/surface/project-store.js';

/** 真机项目的大纲形状（8.5 → 10-…md，8.13/8.14 同住 12-…md）。 */
const CHAPTERS: Chapter[] = [
  { id: '8', title: '项目整体建设方案', file: '08-建设方案-项目理解与现状.md', blockId: 'blk-8' },
  { id: '8.5', title: '能耗与环境管理', file: '10-建设方案-业务模块.md', blockId: 'blk-8-5' },
  { id: '8.13', title: '信息安全与数据治理', file: '12-建设方案-实施运维保障.md', blockId: 'blk-8-13' },
  { id: '8.14', title: '实施计划与项目管理', file: '12-建设方案-实施运维保障.md', blockId: 'blk-8-14' },
];

const TARGET_8_14 = {
  file: '12-建设方案-实施运维保障.md',
  chapterId: '8.14',
  title: '实施计划与项目管理',
};

const POLLUTED = [
  '<!-- block:blk-8-5 -->',
  '`，正文约 1150 字，五个小节：8.5.1 三级计量体系与设备配置 …',
  '',
  '**一个提醒**：要不要我把没有正文的章节批量退回 `todo`？',
].join('\n');

describe('block id → 所属章节', () => {
  it('按 id 的点号口径解析章号：blk-8-14 → 8.14，blk-8 → 8', () => {
    expect(chapterIdOfBlockId('blk-8-14')).toBe('8.14');
    expect(chapterIdOfBlockId('blk-8')).toBe('8');
    expect(chapterIdOfBlockId('blk-1')).toBe('1');
    expect(chapterIdOfBlockId('summary')).toBeNull();
    expect(chapterIdOfBlockId('')).toBeNull();
  });

  it('小节级锚点回退到最近的大纲章节：blk-8-5-3 → 8.5', () => {
    expect(ownerChapterOf('blk-8-5-3', CHAPTERS)?.id).toBe('8.5');
    expect(ownerChapterOf('blk-8-14', CHAPTERS)?.id).toBe('8.14');
    expect(ownerChapterOf('blk-99', CHAPTERS)).toBeNull();
  });

  it('两种在网口径都给：小节锚点与「章-块序」', () => {
    // clear-trail-cjk 那种老项目：只有 1..5 章，正文里是 blk-1-1…blk-1-5。
    const legacy: Chapter[] = [
      { id: '1', title: '投标函', file: '01-投标函.md' },
      { id: '2', title: '授权书', file: '02-授权书.md' },
    ];
    expect(ownerChaptersOf('blk-1-2', legacy).map((chapter) => chapter.id)).toEqual(['1']);
    expect(checkPatchOwnership('<!-- block:blk-1-2 -->\n正文', legacy, { file: '01-投标函.md' }).rejected).toEqual([]);
    // 真有 1.2 条目时两个解释都在：blk-1-2 → [1.2, 1]。
    const both: Chapter[] = [
      { id: '1', title: '投标函', file: '01-投标函.md' },
      { id: '1.2', title: '工期承诺', file: '01-02-工期.md' },
    ];
    expect(ownerChaptersOf('blk-1-2', both).map((chapter) => chapter.id)).toEqual(['1.2', '1']);
    // 一处解释落不到文件才算串章。
    expect(checkPatchOwnership('<!-- block:blk-1-2 -->\n正文', both, { file: '01-投标函.md' }).accepted).toEqual(['blk-1-2']);
    expect(checkPatchOwnership('<!-- block:blk-1-2 -->\n正文', both, { file: '03-技术方案.md' }).rejected).toHaveLength(1);
  });

  it('大纲显式登记的 blockId 优先于 id 解析', () => {
    const chapters: Chapter[] = [{ id: 'A', title: '附件', file: 'a.md', blockId: 'blk-extra' }];
    expect(ownerChapterOf('blk-extra', chapters)?.id).toBe('A');
  });
});

describe('补丁归属校验', () => {
  it('块 id 属于 8.5、目标是 8.14 的文件 → 拒绝，且一块都不放行', () => {
    const result = checkPatchOwnership(POLLUTED, CHAPTERS, TARGET_8_14);
    expect(result.accepted).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({
      blockId: 'blk-8-5',
      declaredChapterId: '8.5',
      declaredFile: '10-建设方案-业务模块.md',
      declaredTitle: '能耗与环境管理',
    });
    expect(result.unresolved).toEqual([]);
  });

  it('拒绝文案同时点名块、块所属章文件、当前文件', () => {
    const result = checkPatchOwnership(POLLUTED, CHAPTERS, TARGET_8_14);
    const message = patchRejectionMessage(result, TARGET_8_14);
    expect(message).toContain('补丁未写入');
    expect(message).toContain('blk-8-5');
    expect(message).toContain('8.5「能耗与环境管理」');
    expect(message).toContain('10-建设方案-业务模块.md');
    expect(message).toContain('12-建设方案-实施运维保障.md');
    expect(message).toContain('8.14「实施计划与项目管理」');
  });

  it('归属正确的补丁放行（共用同一正文文件的 8.13 也放行）', () => {
    const own = checkPatchOwnership('<!-- block:blk-8-14 -->\n正文', CHAPTERS, TARGET_8_14);
    expect(own.rejected).toEqual([]);
    expect(own.accepted).toEqual(['blk-8-14']);
    const sibling = checkPatchOwnership('<!-- block:blk-8-13 -->\n正文', CHAPTERS, TARGET_8_14);
    expect(sibling.rejected).toEqual([]);
    expect(sibling.accepted).toEqual(['blk-8-13']);
  });

  it('没有章号的块（模型自造的 id）核不出归属 → 与归属不符同等对待', () => {
    const result = checkPatchOwnership('<!-- block:summary -->\n对话总结', CHAPTERS, TARGET_8_14);
    expect(result.accepted).toEqual([]);
    expect(result.unresolved).toHaveLength(1);
    expect(patchRejectionMessage(result, TARGET_8_14)).toContain('summary');
  });

  it('混合补丁：只要有一块不归属，整份拒绝（不做部分写入）', () => {
    const result = checkPatchOwnership(
      '<!-- block:blk-8-14 -->\n正文\n\n<!-- block:blk-8-5 -->\n聊天话',
      CHAPTERS,
      TARGET_8_14,
    );
    expect(result.accepted).toEqual(['blk-8-14']);
    expect(result.rejected.map((issue) => issue.blockId)).toEqual(['blk-8-5']);
    // 调用方（applyAiPatch）看到 rejected 非空就整份不写；这里只钉住「能被看见」。
    expect(patchRejectionMessage(result, TARGET_8_14)).toContain('blk-8-5');
  });

  it('只取消息里的补丁尾巴：前面的说明文字不算补丁', () => {
    const text = '已完成 8.5 的正文，下面是补丁：\n\n<!-- block:blk-8-5 -->\n正文';
    expect(patchTailOf(text)).toBe('<!-- block:blk-8-5 -->\n正文');
    expect(patchTailOf('没有补丁的普通回复')).toBe('');
    expect(patchBlockIds(POLLUTED)).toEqual(['blk-8-5']);
  });
});
