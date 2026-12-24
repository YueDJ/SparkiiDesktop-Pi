/**
 * Synchronous in-flight guard for one write attempt.
 *
 * The gate wraps the actual request function only: opening a confirm modal must
 * not hold it. The first caller for a key acquires synchronously before any
 * network await, so same-beat clicks (N=2/5/...) collapse into one request.
 * It never retries or replays: 409/428/403 failures simply release on settle.
 */
export class WriteGate {
  private readonly active = new Set<string>();

  tryAcquire(key: string): boolean {
    if (this.active.has(key)) return false;
    this.active.add(key);
    return true;
  }

  release(key: string): void {
    this.active.delete(key);
  }

  /** Account switch / permission revoke: drop every in-flight key from the previous scope. */
  clear(): void {
    this.active.clear();
  }

  isActive(key: string): boolean {
    return this.active.has(key);
  }

  async run<T>(key: string, request: () => Promise<T>): Promise<T | undefined> {
    if (!this.tryAcquire(key)) return undefined;
    try {
      return await request();
    } finally {
      this.release(key);
    }
  }
}

export function createWriteGate(): WriteGate {
  return new WriteGate();
}
