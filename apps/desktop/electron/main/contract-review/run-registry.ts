/**
 * 审核运行注册表：按 sessionId + reviewId 单飞、取消标记、await 句柄（跨页/断点由 progress.json 承载）。
 */
export interface ContractRunHandle {
  sessionId: string;
  reviewId: string;
  runId: string;
  cancelled: boolean;
  startedAt: number;
  onCancel?: () => void;
  promise?: Promise<void>;
}

export interface ContractRunReserveResult {
  ok: boolean;
  handle?: ContractRunHandle;
  error?: { code: string; message: string };
}

export class ContractRunRegistry {
  private readonly bySession = new Map<string, ContractRunHandle>();
  private readonly byReview = new Map<string, ContractRunHandle>();
  private readonly waiters = new Map<string, Array<() => void>>();

  /** 同步预留运行槽（double click 并发单飞：第二调用立刻被拒）。 */
  reserve(sessionId: string, reviewId: string, now: number = Date.now()): ContractRunReserveResult {
    const activeSession = this.bySession.get(sessionId);
    if (activeSession) {
      return {
        ok: false,
        error: { code: 'REVIEW_IN_PROGRESS', message: '该会话已有审核正在进行中，请等待完成或先取消' },
      };
    }
    const activeReview = this.byReview.get(reviewId);
    if (activeReview) {
      return {
        ok: false,
        error: { code: 'REVIEW_IN_PROGRESS', message: '该审核正在进行中，请勿重复提交' },
      };
    }
    const handle: ContractRunHandle = {
      sessionId,
      reviewId,
      runId: `run_${now}_${Math.random().toString(36).slice(2, 10)}`,
      cancelled: false,
      startedAt: now,
    };
    this.bySession.set(sessionId, handle);
    this.byReview.set(reviewId, handle);
    return { ok: true, handle };
  }

  attachPromise(handle: ContractRunHandle, promise: Promise<void>): void {
    handle.promise = promise.finally(() => this.finish(handle));
  }

  finish(handle: ContractRunHandle): void {
    if (this.bySession.get(handle.sessionId) === handle) this.bySession.delete(handle.sessionId);
    if (this.byReview.get(handle.reviewId) === handle) this.byReview.delete(handle.reviewId);
    const list = this.waiters.get(handle.reviewId);
    if (list) {
      this.waiters.delete(handle.reviewId);
      for (const resolve of list) resolve();
    }
    const sessionWaiters = this.waiters.get(`session:${handle.sessionId}`);
    if (sessionWaiters) {
      this.waiters.delete(`session:${handle.sessionId}`);
      for (const resolve of sessionWaiters) resolve();
    }
  }

  release(handle: ContractRunHandle): void {
    this.finish(handle);
  }

  getBySession(sessionId: string): ContractRunHandle | undefined {
    return this.bySession.get(sessionId);
  }

  getByReview(reviewId: string): ContractRunHandle | undefined {
    return this.byReview.get(reviewId);
  }

  isCancelled(sessionId: string, reviewId?: string): boolean {
    const handle = reviewId ? this.byReview.get(reviewId) : this.bySession.get(sessionId);
    return handle?.cancelled === true;
  }

  setCancelHandler(handle: ContractRunHandle, onCancel: () => void): void {
    handle.onCancel = onCancel;
    if (handle.cancelled) {
      try { onCancel(); } catch { /* ignore */ }
    }
  }

  cancel(sessionId: string, reviewId?: string): boolean {
    const handle = reviewId
      ? this.byReview.get(reviewId) ?? this.bySession.get(sessionId)
      : this.bySession.get(sessionId);
    if (!handle) return false;
    if (reviewId && handle.reviewId !== reviewId) return false;
    if (handle.sessionId !== sessionId) return false;
    handle.cancelled = true;
    try { handle.onCancel?.(); } catch { /* ignore */ }
    return true;
  }

  /** 等待某 review/session 的运行结束（测试/上层用）。 */
  wait(reviewIdOrSession: { reviewId?: string; sessionId?: string }): Promise<void> {
    const key = reviewIdOrSession.reviewId
      ? reviewIdOrSession.reviewId
      : reviewIdOrSession.sessionId
        ? `session:${reviewIdOrSession.sessionId}`
        : '';
    if (!key) return Promise.resolve();
    const handle = reviewIdOrSession.reviewId
      ? this.byReview.get(reviewIdOrSession.reviewId)
      : this.bySession.get(sessionIdKey(reviewIdOrSession.sessionId));
    if (!handle) return Promise.resolve();
    if (handle.promise) return handle.promise.then(() => undefined, () => undefined);
    return new Promise<void>((resolve) => {
      const list = this.waiters.get(key) ?? [];
      list.push(resolve);
      this.waiters.set(key, list);
    });
  }

  clear(): void {
    for (const handle of this.bySession.values()) {
      handle.cancelled = true;
    }
    this.bySession.clear();
    this.byReview.clear();
    for (const list of this.waiters.values()) {
      for (const resolve of list) resolve();
    }
    this.waiters.clear();
  }
}

function sessionIdKey(sessionId: string | undefined): string {
  return sessionId ?? '';
}

export function createContractRunRegistry(): ContractRunRegistry {
  return new ContractRunRegistry();
}
