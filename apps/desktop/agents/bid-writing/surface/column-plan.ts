/**
 * 三栏宽度规划（纯函数，无 DOM）。
 *
 * 真机（1280×800，Electron）上的旧账：对话区记忆宽度 539px + 大纲 260px 之后，
 * 正文列只剩 117px —— 一行一个字，等于不能写。宽度不能只靠 CSS 硬写：
 * 记忆里存的是上一次窗口的宽度，这个窗口可能根本给不起。
 *
 * 降级顺序是产品决策，不是实现细节：
 *   1. 正文列永远不小于 `MANUSCRIPT_MIN`（写作是主任务）；
 *   2. 窗口放不下时，先压对话区到 `CHAT_MIN`；
 *   3. 还放不下，才自动收起大纲（大纲本来就有开关）；
 *   4. 连 1+2 都放不下（<800px 的极窄窗口），正文仍然优先。
 *
 * 另一个顺序细节：容器窄于 `OUTLINE_NARROW_BELOW` 时，先把大纲换成窄版
 * （260 → 220），而不是一步跳到“收起”。大纲是章节导航，能留就留。
 *
 * 这些数值必须和 `styles.css` 里的网格常量一致，否则规划出来的宽度会被
 * 网格实际布局再挪一次。改动时两边一起改（用例 `column-plan.test.ts` 会盯住）。
 */

/** 正文列下限：120 字/行的中文正文在这个宽度下才不至于一行一个字。 */
export const MANUSCRIPT_MIN = 360;
/** 对话区下限：composer 工具条（模型选择器 + 发送）在 320px 才能保持一行。 */
export const CHAT_MIN = 320;
/** 对话区上限：再宽就是在挤正文。 */
export const CHAT_MAX = 560;
/** 大纲两档宽度。 */
export const OUTLINE_WIDE = 260;
export const OUTLINE_NARROW = 220;
/** 容器窄于这个宽度就用窄大纲。 */
export const OUTLINE_NARROW_BELOW = 1000;
/** 拖拽条宽度与列间距（3 处间隙：大纲-正文、正文-拖拽条、拖拽条-对话）。 */
export const SPLITTER_WIDTH = 6;
export const COLUMN_GAP = 12;
/** 三处间隙 + 拖拽条：不属于任何一列但必须从可用宽度里扣掉。 */
export const COLUMN_CHROME = SPLITTER_WIDTH + COLUMN_GAP * 3;

export interface ColumnPlan {
  /** 对话区实际渲染宽度（已按窗口余量收敛）。 */
  chatWidth: number;
  /** 大纲实际渲染宽度（宽版/窄版）。 */
  outlineWidth: number;
  /** 大纲是否可见：用户开着，但窗口给不起时会被收起。 */
  outlineOpen: boolean;
  /** 用户想开着、但宽度不够被自动收起（顶栏据此解释一句）。 */
  outlineAutoCollapsed: boolean;
}

export interface ColumnPlanInput {
  /** 三栏容器实测宽度（`.bw-columns` 的 border-box）。未知时传 0/undefined。 */
  containerWidth?: number | null;
  /** 用户记住的对话区宽度（拖拽/键盘的结果）。 */
  desiredChatWidth: number;
  /** 用户想不想看大纲。 */
  outlinePreferred: boolean;
  /** 当前是否是 ≤1024px 的单列堆叠布局（CSS 同一断点）。 */
  stacked?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function outlineWidthFor(containerWidth: number | null | undefined): number {
  const width = Number(containerWidth) || 0;
  return width > 0 && width < OUTLINE_NARROW_BELOW ? OUTLINE_NARROW : OUTLINE_WIDE;
}

/**
 * 给定容器宽度、用户偏好，算出这一帧实际能给的宽度。
 *
 * `containerWidth` 未知（首帧 / jsdom / 还没有布局）时原样放行用户的偏好：
 * 猜一个数值反而会在首帧把界面抖一下。
 */
/** 窄屏（≤1024px）是 CSS 的单列堆叠布局：三栏变三行，宽度不再互相挤。
 * 这时不要按列宽去“压对话区/收大纲”，否则用户在大纲明明可见的情况下
 * 被 JS 提前收起来（真机 1024 宽度上量到过）。判据与 CSS 保持同一个断点。 */
export const STACKED_BELOW = 1024;

export function planColumns(input: ColumnPlanInput): ColumnPlan {
  const desired = clamp(Math.round(Number(input.desiredChatWidth) || CHAT_MIN), CHAT_MIN, CHAT_MAX);
  const container = Math.round(Number(input.containerWidth) || 0);
  const outlineWidth = outlineWidthFor(container);
  if (input.stacked || !container) {
    return {
      chatWidth: desired,
      outlineWidth,
      outlineOpen: input.outlinePreferred,
      outlineAutoCollapsed: false,
    };
  }
  // 留下正文下限之后，对话区最多能拿这么多。
  const chatSpaceWithOutline = container - outlineWidth - COLUMN_CHROME - MANUSCRIPT_MIN;
  const chatSpaceAlone = container - COLUMN_CHROME - MANUSCRIPT_MIN;
  if (input.outlinePreferred && chatSpaceWithOutline >= CHAT_MIN) {
    // 先压对话区（哪怕压到 320 下限），大纲留着。
    return {
      chatWidth: clamp(Math.min(desired, chatSpaceWithOutline), CHAT_MIN, CHAT_MAX),
      outlineWidth,
      outlineOpen: true,
      outlineAutoCollapsed: false,
    };
  }
  return {
    chatWidth: clamp(Math.min(desired, Math.max(chatSpaceAlone, CHAT_MIN)), CHAT_MIN, CHAT_MAX),
    outlineWidth,
    outlineOpen: false,
    outlineAutoCollapsed: Boolean(input.outlinePreferred),
  };
}
