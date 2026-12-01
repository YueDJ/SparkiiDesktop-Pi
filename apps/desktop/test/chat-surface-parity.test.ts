/**
 * 两个智能体的对话区是同一件产品：招标雷达与标书写作的右侧聊天面板必须长得一样。
 *
 * 历史教训：同一份 `standard-chat` 被物理抄成三份后各自漂移 —— 一边有详略档与折叠的
 * 工具调用、另一边没有；一边是「行内提示 + 快捷建议」空态、另一边是「新建会话」引导屏；
 * 用户切智能体会觉得不是一个软件。
 *
 * 约定（见两份文件顶部的 FORKED 说明）：物理副本保留（agents 各自独立，不 import 平台
 * 组件），但**正文必须逐字一致**。允许不同的只有四处：
 *   1. 顶部 FORKED 说明注释；
 *   2. `src/` 的相对深度（radar 在 components/ 下多一层）；
 *   3. 末尾的导出别名（各自的既有名字，测试与宿主都在用）；
 *   4. 同目录的 `tool-labels.ts`（工具集不同，人话文案各写一份）。
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RADAR = join(ROOT, 'agents', 'tender-radar', 'surface', 'components', 'radar-chat-surface.tsx');
const BID = join(ROOT, 'agents', 'bid-writing', 'surface', 'standard-chat-bid.tsx');

/** 正文 = 第一条 import 之后的内容，深度与导出别名归一化。 */
function normalizedBody(file: string, depth: number): string {
  const raw = readFileSync(file, 'utf8');
  const start = raw.indexOf('\nimport ');
  expect(start, `${file} 没有 import 段`).toBeGreaterThan(0);
  return raw
    .slice(start)
    .replace(new RegExp(`'(\\.\\./){${depth}}src/`, 'g'), "'SRC/")
    .replace(/^export const \w+ = StandardChatSurface;$/m, 'export const CHAT_ALIAS = StandardChatSurface;');
}

describe('两个智能体的对话区是同一份实现', () => {
  it('radar 与 bid 的聊天正文逐字一致', () => {
    expect(normalizedBody(BID, 3)).toBe(normalizedBody(RADAR, 4));
  });

  it('工具名的人话化都走同目录 tool-labels 的 toolLabel', () => {
    for (const file of [RADAR, BID]) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).toContain("import { toolLabel } from './tool-labels.js';");
      // 不允许在组件里再抄一份映射表。
      expect(src, file).not.toMatch(/const LABELS\s*[:=]/);
    }
  });

  it('两份副本都带自己的 FORKED 来源说明', () => {
    expect(readFileSync(RADAR, 'utf8')).toMatch(/FORKED 2026-11-30 from src\/surface\/standard-chat\.tsx/);
    expect(readFileSync(BID, 'utf8')).toMatch(/FORKED 2026-11-23 from src\/surface\/standard-chat\.tsx/);
  });
});
