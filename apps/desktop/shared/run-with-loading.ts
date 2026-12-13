/**
 * 「`await` 之后才清 loading / 恢复按钮」的统一入口 —— **机制在这里，语义留在调用点**。
 *
 * 为什么要有这个文件：同一族缺陷在标书工作台里同时长了五处，形状完全一样 ——
 *
 * ```ts
 * setBusy(true);
 * const 结果 = await 读或写();   // ← 这里一旦拒绝
 * setBusy(false);                // ← 就永远执行不到；也没有 catch
 * ```
 *
 * 于是失败时用户看到一个**永远转的圈**（「正在读取版本…」「正在恢复…」），没有任何
 * 错误提示，进程里还多出一条 unhandled rejection（vitest 因此退出 1，而所有用例仍
 * 显示通过）。五处能同时长成这样，是因为**没有可抄的入口**：新写的异步 handler 只会
 * 照最近的例子抄，抄到 helper 就不会再漏 catch。所以这里把机制收成一份：
 *
 *  - `try/catch/finally`：成功走 `onValue`，失败走 `onError`，两条路都走 `onSettled`；
 *  - 卸载/取消守卫：`isCancelled()` 为真时**一个回调都不调**（不写状态、不报错、
 *    不清 loading —— 组件都没了，没有「清」这回事）；
 *  - 把异常归一成一句**可显示的观察**（`describeFailure`），而不是「未知错误」。
 *
 * 它**不**负责：业务重试策略、拼用户文案、碰任何 store。文案（发生了什么 + 下一步
 * 做什么）与「重试」按钮永远属于调用点 —— 见 `docs/design/evidence-rules.md`。
 *
 * 用法（五处同形）：
 *
 * ```ts
 * void runWithLoading(() => loadIndex(sessionId), {
 *   isCancelled: () => cancelled,
 *   onValue: (index) => setVersions(index),
 *   onError: (detail) => setError(withDetail('版本列表读取失败，请重新打开这个项目', detail)),
 *   onSettled: () => setLoading(false),
 * });
 * ```
 */

/** 一次异步操作的归宿。调用点据此决定还要不要做后续动作。 */
export type LoadingOutcome<T> =
  | { status: 'ok'; value: T }
  /** 失败且组件仍在：`onError` 已经把文案交给界面了。 */
  | { status: 'failed'; detail: string }
  /** 已卸载 / 请求已过期：什么都没写，调用点直接返回即可。 */
  | { status: 'cancelled' };

export interface RunWithLoadingOptions<T> {
  /** 成功且组件仍在：把结果落到状态里（列表、正文、版本号…）。 */
  onValue?(value: T): void;
  /** 失败且组件仍在：调用点给出自己的文案 + 可重试动作。`detail` 只放可验证的观察。 */
  onError?(detail: string, reason: unknown): void;
  /** 无论成功失败都会走到（组件已卸载则不走）：清 loading / 恢复按钮可用。 */
  onSettled?(): void;
  /** 已卸载 / 已被更新的一次请求接管。 */
  isCancelled?(): boolean;
}

/**
 * 跑一次「开始 → await → 收尾」的异步动作，保证收尾不会被一次拒绝跳过。
 *
 * 永不因为 `task` 拒绝而 reject：调用点可以放心 `void runWithLoading(...)`。
 */
export async function runWithLoading<T>(
  task: () => Promise<T>,
  options: RunWithLoadingOptions<T> = {},
): Promise<LoadingOutcome<T>> {
  const cancelled = (): boolean => options.isCancelled?.() === true;
  try {
    const value = await task();
    if (cancelled()) return { status: 'cancelled' };
    options.onValue?.(value);
    return { status: 'ok', value };
  } catch (reason) {
    // 卸载之后迟到的失败：不写状态、不弹提示，也不让它变成 unhandled rejection。
    if (cancelled()) return { status: 'cancelled' };
    const detail = describeFailure(reason);
    options.onError?.(detail, reason);
    return { status: 'failed', detail };
  } finally {
    // loading 只有「组件还在」时才有意义去清。
    if (!cancelled()) options.onSettled?.();
  }
}

/**
 * 把一次失败压成一句能显示的话：只留原因里**能读到的那部分**。
 *
 * 读不到就返回空串 —— 调用点据此只显示自己那句「发生了什么 + 下一步」，
 * 绝不退化成「未知错误」这种既不指向现场、也不指向动作的空话。
 */
export function describeFailure(reason: unknown): string {
  const raw = reason instanceof Error
    ? reason.message
    : typeof reason === 'string'
      ? reason
      : '';
  const flat = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
}

/**
 * 「发生了什么 + 下一步」后面补一句可验证的细节（括号里），细节为空就只留前者。
 *
 * 这只负责拼接格式；拼哪句话是调用点的事。
 */
export function withDetail(line: string, detail: string): string {
  return detail ? `${line}（${detail}）` : line;
}
