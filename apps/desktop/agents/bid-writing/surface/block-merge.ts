/**
 * Block-level three-way merge for manuscript text (product §8.1, I4).
 *
 * Manuscript blocks are delimited by an HTML-comment anchor:
 *   <!-- block:blk-3-2 -->
 *   ...block content...
 * A block has a stable id. AI edits are block-scoped patches (only the target
 * block changes), never whole-chapter rewrites. Merge inputs:
 *   base    — snapshot at versions/vN when the AI patch was produced
 *   current — the on-disk file now (may include user hand edits)
 *   patch   — AI-produced new content for one or more blocks
 *
 * Rules:
 *  - if a block is unchanged in current vs base, apply the patch block wholesale;
 *  - if a block changed in current AND the patch also changes it → CONFLICT:
 *    keep both sides, marker for the user to arbitrate (never silently overwrite);
 *  - blocks untouched by the patch stay as current;
 *  - blocks present only in base but deleted in current stay deleted unless patched.
 *
 * Pure functions, no I/O — trivially testable.
 */
import {
  addBlockAnchors as addSharedBlockAnchors,
  parseBlocks as parseSharedBlocks,
  serializeBlocks as serializeSharedBlocks,
} from '../../../shared/manuscript/parse.js';
export interface Block {
  id: string;
  content: string;
  /** Raw text before the first block anchor (first block only). */
  lead?: string;
  /** Original anchor literal when parsed from an anchored file. */
  anchor?: string;
}

export interface MergeOutcome {
  merged: string;
  conflicts: string[];
  applied: string[];
}

/**
 * 块边界解析的**实现**在 `shared/manuscript/parse.ts`（Q3：三套块解析消费同一边界）。
 * 这里只做形状适配（三方合并只关心 id + content），不再自己写锚点正则。
 */
export function parseBlocks(text: string): Block[] {
  return parseSharedBlocks(text).map((block, index) => ({
    id: block.id,
    content: block.content,
    ...(index === 0 && block.lead !== undefined ? { lead: block.lead } : {}),
    ...(block.anchor !== undefined ? { anchor: block.anchor } : {}),
  }));
}

export function serializeBlocks(blocks: Block[]): string {
  return serializeSharedBlocks(blocks);
}

export function addBlockAnchors(text: string, idFor: (index: number) => string): string {
  return addSharedBlockAnchors(text, idFor);
}

function byId(blocks: Block[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const b of blocks) map.set(b.id, b.content);
  return map;
}

/**
 * Three-way merge. `patch` is a full text with block anchors for the blocks
 * the AI changed (other blocks may be omitted).
 */
export function threeWayMerge(base: string, current: string, patch: string): MergeOutcome {
  const currentBlocks = parseBlocks(current);
  const baseMap = byId(parseBlocks(base));
  const curMap = byId(currentBlocks);
  const patchMap = byId(parseBlocks(patch));
  const conflicts: string[] = [];
  const applied: string[] = [];

  const result = new Map<string, string>(curMap);

  for (const [id, patchContent] of patchMap) {
    const baseContent = baseMap.get(id);
    const curContent = curMap.get(id);
    const baseHad = baseMap.has(id);
    const patchEqualsBase = baseHad && baseContent === patchContent;

    if (patchEqualsBase) continue; // AI didn't actually change this block.

    if (curContent === undefined) {
      // Block not in current (new or deleted) — AI adds it.
      result.set(id, patchContent);
      applied.push(id);
      continue;
    }

    const userChanged = !baseHad || baseContent !== curContent;
    if (userChanged && curContent !== patchContent) {
      // Both changed differently — conflict, keep both.
      result.set(id,
        `<<<<<<< current\n${curContent}>>>>>>> current\n=======\n${patchContent}======= AI`);
      conflicts.push(id);
    } else {
      result.set(id, patchContent);
      applied.push(id);
    }
  }

  // Preserve original order: current order first, then any new patched blocks.
  const order: string[] = currentBlocks.map((b) => b.id);
  for (const id of patchMap.keys()) if (!order.includes(id)) order.push(id);

  const mergedBlocks: Block[] = order
    .filter((id) => result.has(id))
    .map((id) => ({ id, content: result.get(id)! }));
  // Content before the first anchor is part of the author file: keep it when
  // the merged block list is serialized with synthetic anchors.
  const lead = currentBlocks[0]?.lead;
  if (lead && mergedBlocks.length > 0) mergedBlocks[0] = { ...mergedBlocks[0], lead };
  return { merged: serializeBlocks(mergedBlocks), conflicts, applied };
}
