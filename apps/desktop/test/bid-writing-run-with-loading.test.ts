/**
 * `runWithLoading` —— 五处「await 之后才清状态」的统一入口。
 *
 * 这组用例钉的是**机制本身**（调用点各自的文案与重试按钮由各自的界面用例钉）：
 *  1. 成功：`onValue` → `onSettled`，顺序固定；
 *  2. 失败：`onError` → `onSettled`，且 Promise **不 reject**（调用点可以 `void`）；
 *  3. 已卸载/已取消：一个回调都不调（不写状态、不报错、不清 loading）；
 *  4. 异常归一：可读的原因原样留下，读不到就留空串（不回退成「未知错误」）。
 */
import { describe, it, expect, vi } from 'vitest';
import {
  describeFailure,
  runWithLoading,
  withDetail,
} from '../agents/bid-writing/surface/run-with-loading.js';

describe('runWithLoading — 成功路径', () => {
  it('先写结果，再收尾（清 loading）', async () => {
    const order: string[] = [];
    const outcome = await runWithLoading(async () => 7, {
      onValue: (value) => order.push(`value:${value}`),
      onError: () => order.push('error'),
      onSettled: () => order.push('settled'),
    });
    expect(outcome).toEqual({ status: 'ok', value: 7 });
    expect(order).toEqual(['value:7', 'settled']);
  });

  it('没有结果可写、也没有收尾动作时也不炸（复制这类没有 loading 的动作）', async () => {
    await expect(runWithLoading(async () => undefined, {})).resolves.toEqual({ status: 'ok', value: undefined });
  });
});

describe('runWithLoading — 失败路径', () => {
  // 变异探针验证过（docs/operations/mutation-audit.md）——重写这个用例后需要重新探针。
  it('先给错误，再收尾；返回 failed 而不是 reject', async () => {
    const order: string[] = [];
    const outcome = await runWithLoading<number>(async () => { throw new Error('EACCES: 权限不足'); }, {
      onValue: () => order.push('value'),
      onError: (detail) => order.push(`error:${detail}`),
      onSettled: () => order.push('settled'),
    });
    expect(outcome).toEqual({ status: 'failed', detail: 'EACCES: 权限不足' });
    expect(order).toEqual(['error:EACCES: 权限不足', 'settled']);
  });

  it('调用点自己抛错也不会再漏出去（`void runWithLoading(...)` 不会变成 unhandled rejection）', async () => {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => { seen.push(reason); };
    process.on('unhandledRejection', listener);
    try {
      void runWithLoading(async () => { throw new Error('EPERM'); }, {});
      for (let i = 0; i < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});

describe('runWithLoading — 卸载 / 取消守卫', () => {
  it('卸载之后才失败：不写状态、不报错、不清 loading（连 onSettled 都不调）', async () => {
    const onValue = vi.fn();
    const onError = vi.fn();
    const onSettled = vi.fn();
    let cancelled = false;
    const pending = runWithLoading(async () => { throw new Error('面板已关闭'); }, {
      isCancelled: () => cancelled,
      onValue,
      onError,
      onSettled,
    });
    cancelled = true; // 卸载发生在失败之前
    const outcome = await pending;
    expect(outcome).toEqual({ status: 'cancelled' });
    expect(onValue).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('卸载之后才成功：结果整体丢弃，不写进新上下文', async () => {
    const onValue = vi.fn();
    const onSettled = vi.fn();
    let cancelled = false;
    let resolve!: (value: string) => void;
    const pending = runWithLoading(() => new Promise<string>((r) => { resolve = r; }), {
      isCancelled: () => cancelled,
      onValue,
      onSettled,
    });
    cancelled = true;
    resolve('旧会话的正文');
    const outcome = await pending;
    expect(outcome).toEqual({ status: 'cancelled' });
    expect(onValue).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });
});

describe('异常归一 / 文案拼装', () => {
  it('Error 用 message，字符串原样，读不到就是空串', () => {
    expect(describeFailure(new Error('ENOSPC: 磁盘已满'))).toBe('ENOSPC: 磁盘已满');
    expect(describeFailure('工作区不可用')).toBe('工作区不可用');
    expect(describeFailure({ code: 'EPERM' })).toBe('');
    expect(describeFailure(null)).toBe('');
    expect(describeFailure(new Error(''))).toBe('');
  });

  it('多行原因压成一行、超长截断（状态条是一行）', () => {
    expect(describeFailure(new Error('第一行\n第二行'))).toBe('第一行 第二行');
    const long = describeFailure(new Error('x'.repeat(400)));
    expect(long.length).toBe(120);
    expect(long.endsWith('…')).toBe(true);
  });

  it('withDetail 只补格式：有细节进括号，没细节就只有那句话', () => {
    expect(withDetail('项目读取失败，请重试', 'EPERM')).toBe('项目读取失败，请重试（EPERM）');
    expect(withDetail('项目读取失败，请重试', '')).toBe('项目读取失败，请重试');
  });
});
