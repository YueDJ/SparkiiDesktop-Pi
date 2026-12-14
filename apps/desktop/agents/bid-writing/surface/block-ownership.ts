/**
 * 块归属校验（P0：对话总结被写进 12-建设方案-实施运维保障.md，原样印进 PDF 第 18 页）。
 *
 * 病灶：块的 id 里写着它属于哪一节（`blk-8-5` = 8.5 能耗与环境管理），但
 * `applyAiPatch` 只认「当前活动章」的文件，不比对 id → 智能体在自己总结里顺手
 * 带的 `<!-- block:blk-8-5 -->` 被合并进了当时打开的 8.14 正文
 * （`12-建设方案-实施运维保障.md`），整段聊天口气进了交件。
 *
 * 规则（块 id 的生成口径见 `project-store.ts` 的 `blockId` 字段：id 的点号换成
 * 连字符加 `blk-` 前缀，`8.14` → `blk-8-14`）：
 *  - 块 id 能对应到大纲里的一章 → **只能**写进该章的正文文件；
 *  - 归属不符 / 核不出归属 → 一块都不写盘，把「哪一块、id 说属于哪章、文件属于
 *    哪章」原样报给用户（静默丢弃等于骗用户「已经改好了」）；
 *  - 不做「自动推断目标章」：真要跨章写，得由调用方显式指定目标章（改调用点），
 *    这里不替人猜。
 *
 * 两种在网的项目口径都要能过（真机项目里同时存在）：
 *  - `blk-8-14` = 8.14 这一节（父章 8 的正文在另一个文件）；
 *  - `blk-1-1` = 第 1 章里的第 1 块（项目根本没有 1.1 这种条目）。
 * 所以按 id 逐级回退，**只要有一个解释落到目标文件就放行**，一个都落不到才拒；
 * 报错时取最具体的那个解释（`blk-8-5` 报 8.5，而不是父章 8）。
 *
 * 纯函数、无 I/O。
 */
import { firstBlockAnchorIndex, parseBlocks } from '../../../shared/manuscript/parse.js';
import type { Chapter } from './project-store.js';

/** 一个归属不符的块：这三条信息就是用户定位问题的全部依据。 */
export interface BlockOwnershipIssue {
  blockId: string;
  /** 块 id 声称的章节 id（`blk-8-5` → `8.5`）；核不出来时是空串。 */
  declaredChapterId: string;
  /** 那个章节在大纲里指向的正文文件（空串 = 大纲没给它文件）。 */
  declaredFile: string;
  /** 那个章节的标题，报错时给人看。 */
  declaredTitle: string;
}

export interface PatchOwnershipResult {
  /** 归属正确的块 id（本次补丁允许合并的部分）。 */
  accepted: string[];
  /** 归属不符的块——只要非空，整份补丁不写盘。 */
  rejected: BlockOwnershipIssue[];
  /** id 形状不认识 / 大纲里找不到：核不出归属，与 `rejected` 同等对待。 */
  unresolved: BlockOwnershipIssue[];
}

export interface PatchTarget {
  /** 本次补丁要写进的正文文件（`12-建设方案-实施运维保障.md`）。 */
  file: string;
  /** 目标章节 id，仅用于报错文案。 */
  chapterId?: string | null;
  /** 目标章节标题，仅用于报错文案。 */
  title?: string | null;
}

/**
 * 块 id → 章节 id：`blk-8-14` → `8.14`，`blk-8` → `8`。
 * 不是 `blk-<数字>-<数字>…` 形状的一律返回 null（旧的无编号锚点）。
 */
export function chapterIdOfBlockId(blockId: string): string | null {
  const match = /^blk-(\d+(?:-\d+)*)$/.exec(String(blockId ?? '').trim());
  return match ? match[1].replace(/-/g, '.') : null;
}

/**
 * 块 id → 它可能归属的所有章节（从最具体到最泛）：
 * `blk-8-5` → [8.5, 8]；`blk-1-2` → [1.2（若大纲有）, 1]。
 *
 * ① 先认显式登记：`chapter.blockId === blockId`（大纲自己说这块归我）；
 * ② 再按 id 逐级回退：`blk-8-5-3`（8.5.3 小节里的块）→ `8.5.3` → `8.5` → `8`。
 */
export function ownerChaptersOf(blockId: string, chapters: Chapter[]): Chapter[] {
  const id = String(blockId ?? '').trim();
  if (!id) return [];
  const found: Chapter[] = [];
  const registered = chapters.find((chapter) => String(chapter.blockId ?? '').trim() === id);
  if (registered) found.push(registered);
  const parts = chapterIdOfBlockId(id)?.split('.');
  if (parts) {
    for (let take = parts.length; take >= 1; take--) {
      const chapterId = parts.slice(0, take).join('.');
      const hit = chapters.find((chapter) => String(chapter.id ?? '').trim() === chapterId);
      if (hit && !found.includes(hit)) found.push(hit);
    }
  }
  return found;
}

/** 最具体的那个解释（报错文案用它，不要拿父章充数）。 */
export function ownerChapterOf(blockId: string, chapters: Chapter[]): Chapter | null {
  return ownerChaptersOf(blockId, chapters)[0] ?? null;
}

function issueOf(blockId: string, owner: Chapter | null): BlockOwnershipIssue {
  return {
    blockId,
    declaredChapterId: owner ? String(owner.id ?? '').trim() : chapterIdOfBlockId(blockId) ?? '',
    declaredFile: String(owner?.file ?? '').trim(),
    declaredTitle: String(owner?.title ?? '').trim(),
  };
}

/** 一条助手消息里的补丁尾巴（从第一个块锚点起）：前面的说明文字不是补丁。 */
export function patchTailOf(text: string): string {
  const raw = String(text ?? '');
  const marker = firstBlockAnchorIndex(raw);
  return marker >= 0 ? raw.slice(marker) : '';
}

/** 补丁里的块 id（按首次出现顺序、去重）。 */
export function patchBlockIds(patch: string): string[] {
  const seen = new Set<string>();
  for (const block of parseBlocks(String(patch ?? ''))) {
    if (block.id) seen.add(block.id);
  }
  return [...seen];
}

/** 这份补丁能不能写进 `target.file`：逐块核归属，一块不符就整份拒。 */
export function checkPatchOwnership(
  patch: string,
  chapters: Chapter[],
  target: PatchTarget,
): PatchOwnershipResult {
  const targetFile = String(target.file ?? '').trim();
  const accepted: string[] = [];
  const rejected: BlockOwnershipIssue[] = [];
  const unresolved: BlockOwnershipIssue[] = [];
  for (const blockId of patchBlockIds(patch)) {
    const owners = ownerChaptersOf(blockId, chapters);
    if (!owners.length) {
      unresolved.push(issueOf(blockId, null));
      continue;
    }
    // 任一种解释落到目标文件就算归属：`blk-1-2` 既可能是「第 1 章第 2 块」，
    // 也可能是「1.2 这一节」——只要其中一种就是本文件，就不是串章。
    const files = owners.map((owner) => String(owner.file ?? '').trim());
    if (targetFile && files.includes(targetFile)) accepted.push(blockId);
    else rejected.push(issueOf(blockId, owners[0]));
  }
  return { accepted, rejected, unresolved };
}

function describeTarget(target: PatchTarget): string {
  const parts = [String(target.chapterId ?? '').trim(), String(target.title ?? '').trim()].filter(Boolean);
  const label = parts.length ? `${parts.join('「')}」` : '当前章';
  const file = String(target.file ?? '').trim();
  return `当前文件 ${file}（${label}）`;
}

function describeIssue(issue: BlockOwnershipIssue): string {
  if (!issue.declaredChapterId && !issue.declaredFile) return `块 ${issue.blockId}（id 里读不出章号，大纲里也没有对应章节）`;
  const title = issue.declaredTitle ? `${issue.declaredChapterId}「${issue.declaredTitle}」` : issue.declaredChapterId;
  const file = issue.declaredFile ? `（${issue.declaredFile}）` : '（大纲没给这一章正文文件）';
  return `块 ${issue.blockId} 属于 ${title}${file}`;
}

/**
 * 拒绝文案：一句到底，界面 toast 与状态栏共用（同一句话，用户不用比对两处）。
 * 例：`补丁未写入：块 blk-8-5 属于 8.5「能耗与环境管理」（10-建设方案-业务模块.md），
 * 当前文件 12-…md（8.14「实施计划与项目管理」）。`
 */
export function patchRejectionMessage(result: PatchOwnershipResult, target: PatchTarget): string {
  const issues = [...result.rejected, ...result.unresolved];
  const shown = issues.slice(0, 3).map(describeIssue).join('；');
  const more = issues.length > 3 ? ` 等 ${issues.length} 块` : '';
  return `补丁未写入：${shown}${more}，而${describeTarget(target)}——只允许写进块所属章节的正文文件`;
}
