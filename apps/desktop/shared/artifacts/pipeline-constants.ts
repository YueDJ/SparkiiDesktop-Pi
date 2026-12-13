/**
 * P1 图管线常量表 —— **唯一来源**（设计 §3.2 / 附录 B3）。
 *
 * 为什么把常量单拉一个文件：deadline、重试上限、退避表以前散在渲染器/队列/UI 三处，
 * 各算各的，最后没人能回答「这张图到底还会不会再试」。这里只有一份，测试直接吃它。
 *
 * 三条硬口径（别改语义，改了要同步设计文档与队列测试）：
 *  1. `perRenderBudget` 是**单次**渲染的预算（就绪上限 15s + IO 余量），不是整队预算；
 *  2. `maxAttempts = 3` 指**总共渲染 3 次**（不是「首次 + 3 次重试」）；
 *  3. `BACKOFF` 只有 **2 项**：第 1、2 次失败后的等待（500ms、2000ms）。
 *     **不存在第 3 次退避**：第 3 次（`maxAttempts`）失败即终态 `failed`，
 *     等 spec 版本变化或人点才重来；`backoffSum(3)` 不是合法输入。
 */
import { FIGURE_PRINT_DPI, FIGURE_TARGET_WIDTH_PX } from '../figure-print.js';

/** 单次渲染预算：`READY_TIMEOUT_MS`（15s）+ IO 余量。 */
export const PER_RENDER_BUDGET_MS = 20_000;

/** 总渲染次数上限（含第一次）。第 3 次失败即终态。 */
export const MAX_ATTEMPTS = 3;

/**
 * 第 1、2 次失败后的等待（毫秒）。**只有两项**——没有「第 3 次退避」，
 * 第 3 次失败直接终态，见上方注释。
 */
export const BACKOFF_MS: readonly number[] = [500, 2000];

/**
 * 已用尝试数 `a`（0..2）对应的累计等待。
 *
 * `backoffSum(0) = 0`（还没失败过）、`backoffSum(1) = 500`、`backoffSum(2) = 2500`。
 * `a >= maxAttempts` 不存在对应退避，按 0 处理而不是抛错：deadline 计算不应因为
 * 一个已经终态的任务而炸掉整条队列。
 */
export function backoffSum(attemptsUsed: number): number {
  const used = Number.isFinite(attemptsUsed) ? Math.max(0, Math.min(MAX_ATTEMPTS - 1, Math.floor(attemptsUsed))) : 0;
  let total = 0;
  for (let index = 0; index < used; index += 1) total += BACKOFF_MS[index] ?? 0;
  return total;
}

/** 第 `attemptsUsed + 1` 次渲染失败后的等待；越界返回 `null`（终态，不再重试）。 */
export function backoffAfter(attemptsUsed: number): number | null {
  if (attemptsUsed < 0 || attemptsUsed >= BACKOFF_MS.length) return null;
  return BACKOFF_MS[attemptsUsed];
}

/**
 * 打印口径的身份串：把它写进 PNG 的 `sparkii` 派生键，`(specVersion, printProfile)`
 * 才是完整的任务身份 —— spec 没变但打印口径变了（1803px/300dpi → 别的），
 * 旧 PNG 不再算 current，必须重编。
 */
export const PRINT_PROFILE = `${FIGURE_TARGET_WIDTH_PX}px@${FIGURE_PRINT_DPI}dpi`;

/** 主进程渲染器的名字（写进 provenance；离线 fake 渲染器用别的名字便于测试区分）。 */
export const PIPELINE_RENDERER = 'electron-offscreen';

/** 管线失败码（设计 §6 / 附录 B2）。 */
export const PIPELINE_ERROR_CODES = [
  'RENDER_FAILED',
  'IO_FAILED',
  'BAD_SOURCE',
  'MANUAL_CONFLICT',
  'TIMEOUT',
  'NO_SESSION',
] as const;

export type PipelineErrorCode = (typeof PIPELINE_ERROR_CODES)[number];

/**
 * 瞬时错误：**自动退避重试**（上限 `maxAttempts`）。
 * 别的码（`BAD_SOURCE`/`MANUAL_CONFLICT`/`TIMEOUT`/`NO_SESSION`）不自动重试，
 * 等 spec 版本变化或人点。
 */
export const TRANSIENT_ERROR_CODES: readonly PipelineErrorCode[] = ['RENDER_FAILED', 'IO_FAILED'];

/** 是否瞬时错误（决定要不要自动重试）。 */
export function isTransientError(code: PipelineErrorCode): boolean {
  return TRANSIENT_ERROR_CODES.includes(code);
}
