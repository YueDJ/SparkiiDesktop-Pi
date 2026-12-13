/**
 * P0 合并策略：**前沿触发 + 80ms 窗口按产物 key 合并**（设计 §4.1 / 任务 §1）。
 *
 * 语义（这是事故的对策，别改成尾沿去抖）：
 *  - 一批变化的**第一条立即发**：写盘那一刻就告诉渲染层，延迟只有 fs.watch → 读盘 → 哈希；
 *  - 同批其余在 80ms 窗口内**按 `path` 合并**（同一产物后者覆盖先者），窗口关闭发一条；
 *  - 合并的键是产物 `path`，不是事件源（一个原子写盘会产生 temp + rename 两条提示，
 *    但 temp 在忽略表里，所以同一产物在窗口里只会剩最后一次版本）。
 *
 * 为什么不是 1.5s 尾沿：尾沿要求"静默之后"才动手，而 token 流在流式期间从不静默 ——
 * 实测写盘 T+2.43s、首次可见 T+9.49s，滞后 7.06s（设计 §4.3）。
 */
import type { ArtifactChange } from '../../../shared/artifacts/events.js';

export interface ChangeBatcher {
  /** 入队一条变化；一批的第一条立即发。 */
  push(change: ArtifactChange): void;
  /** 入队一批（同一批里第一条立即发，其余窗口内合并）。 */
  pushAll(changes: readonly ArtifactChange[]): void;
  /** 立即把待发的合并掉（测试与退出时用）。 */
  flush(): void;
  /** 取消定时器并丢弃未发的合并项。 */
  dispose(): void;
}

export interface ChangeBatcherOptions {
  emit: (changes: ArtifactChange[]) => void;
  /** 合并窗口，默认 80ms。 */
  windowMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export function createChangeBatcher(options: ChangeBatcherOptions): ChangeBatcher {
  const windowMs = options.windowMs ?? 80;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  const pending = new Map<string, ArtifactChange>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const stopTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const flush = () => {
    stopTimer();
    if (pending.size === 0) return;
    const changes = [...pending.values()];
    pending.clear();
    if (!disposed) options.emit(changes);
  };

  const arm = () => {
    stopTimer();
    timer = setTimer(() => {
      timer = null;
      flush();
    }, windowMs);
  };

  return {
    push(change) {
      if (disposed) return;
      // 一批的第一条：立即发（前沿），然后开窗吃同批其余。
      if (pending.size === 0 && timer === null) {
        options.emit([change]);
        arm();
        return;
      }
      pending.set(change.path, change);
    },
    pushAll(changes) {
      for (const change of changes) this.push(change);
    },
    flush,
    dispose() {
      disposed = true;
      stopTimer();
      pending.clear();
    },
  };
}
