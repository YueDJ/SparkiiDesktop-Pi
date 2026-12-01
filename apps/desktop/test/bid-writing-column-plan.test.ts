/**
 * 三栏宽度规划：正文下限 > 对话区下限 > 大纲可见。
 * 这些用例把真机量到的窗口宽度写死成容器宽度（1280 窗口 → 958px 容器），
 * 断言“降级顺序”，而不是某个具体像素好看不好看。
 */
import { describe, it, expect } from 'vitest';
import {
  COLUMN_CHROME,
  CHAT_MAX,
  CHAT_MIN,
  MANUSCRIPT_MIN,
  OUTLINE_NARROW,
  OUTLINE_WIDE,
  planColumns,
} from '../agents/bid-writing/surface/column-plan.js';

/** 一帧布局占多宽：规划值 + 固定开销 = 容器宽度时才叫“刚好放下”。 */
function manuscriptWidth(container: number, plan: { chatWidth: number; outlineOpen: boolean; outlineWidth: number }): number {
  return container - (plan.outlineOpen ? plan.outlineWidth : 0) - COLUMN_CHROME - plan.chatWidth;
}

describe('三栏宽度规划', () => {
  it('1280 窗口（容器 958）：压对话区到能容下的宽度，正文 360，大纲留着', () => {
    const plan = planColumns({ containerWidth: 958, desiredChatWidth: 360, outlinePreferred: true });
    expect(plan.outlineOpen).toBe(true);
    expect(plan.outlineWidth).toBe(OUTLINE_NARROW);
    expect(plan.chatWidth).toBeGreaterThanOrEqual(CHAT_MIN);
    expect(manuscriptWidth(958, plan)).toBeGreaterThanOrEqual(MANUSCRIPT_MIN);
    // 没有直接把大纲收起来：能留就留。
    expect(plan.outlineAutoCollapsed).toBe(false);
  });

  it('记忆里的 539px 也压回余量内，不会把正文挤成竖排', () => {
    const plan = planColumns({ containerWidth: 958, desiredChatWidth: 539, outlinePreferred: true });
    expect(manuscriptWidth(958, plan)).toBeGreaterThanOrEqual(MANUSCRIPT_MIN);
    expect(plan.chatWidth).toBeLessThan(539);
    expect(plan.chatWidth).toBeGreaterThanOrEqual(CHAT_MIN);
    expect(plan.outlineOpen).toBe(true);
  });

  it('1440 窗口（容器 1118）：对话区仍然先让位，正文不会低于下限', () => {
    const plan = planColumns({ containerWidth: 1118, desiredChatWidth: 539, outlinePreferred: true });
    expect(plan.chatWidth).toBe(1118 - OUTLINE_WIDE - COLUMN_CHROME - MANUSCRIPT_MIN);
    expect(manuscriptWidth(1118, plan)).toBe(MANUSCRIPT_MIN);
    expect(plan.outlineOpen).toBe(true);
    expect(plan.outlineWidth).toBe(OUTLINE_WIDE);
  });

  it('再窄（容器 778 / 约 1100 窗口）：对话区已到 320 下限，这时才自动收起大纲', () => {
    const plan = planColumns({ containerWidth: 778, desiredChatWidth: 539, outlinePreferred: true });
    expect(plan.outlineOpen).toBe(false);
    expect(plan.outlineAutoCollapsed).toBe(true);
    expect(plan.chatWidth).toBeGreaterThanOrEqual(CHAT_MIN);
    expect(manuscriptWidth(778, plan)).toBeGreaterThanOrEqual(MANUSCRIPT_MIN);
  });

  it('收起大纲后正文拿回 260px，对话区不超过上限', () => {
    const plan = planColumns({ containerWidth: 958, desiredChatWidth: 539, outlinePreferred: false });
    expect(plan.outlineOpen).toBe(false);
    expect(plan.outlineAutoCollapsed).toBe(false);
    expect(plan.chatWidth).toBe(Math.min(539, 958 - COLUMN_CHROME - MANUSCRIPT_MIN));
    expect(manuscriptWidth(958, plan)).toBeGreaterThanOrEqual(MANUSCRIPT_MIN);
  });

  it('宽窗口里用户的偏好原样保留（不被无故压缩）', () => {
    const plan = planColumns({ containerWidth: 1600, desiredChatWidth: 420, outlinePreferred: true });
    expect(plan.chatWidth).toBe(420);
    expect(plan.outlineWidth).toBe(OUTLINE_WIDE);
    expect(plan.outlineOpen).toBe(true);
  });

  it('记忆值本身越界时也收敛到 320–560', () => {
    expect(planColumns({ containerWidth: 1600, desiredChatWidth: 12, outlinePreferred: true }).chatWidth).toBe(CHAT_MIN);
    expect(planColumns({ containerWidth: 1600, desiredChatWidth: 4000, outlinePreferred: true }).chatWidth).toBe(CHAT_MAX);
  });

  it('首帧还不知道容器宽度时放行用户偏好，不猜宽度', () => {
    const plan = planColumns({ containerWidth: 0, desiredChatWidth: 360, outlinePreferred: true });
    expect(plan).toMatchObject({ chatWidth: 360, outlineOpen: true, outlineAutoCollapsed: false });
  });
});
