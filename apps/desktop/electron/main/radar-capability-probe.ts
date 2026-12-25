import { resolveCapabilities, type RadarCapabilities } from '@sparkii/connectors';

/**
 * Radar `/v1/me` capability probe (desktop design §3.7 / contract v1.1 §3.1#0 / §9.12).
 *
 * The ONLY capability source is `GET /v1/me`:
 *  - missing `capabilities` on an old-server 200 => legacy (whole new surface disabled);
 *  - object present => per-bit gating (individual false bits are NOT legacy);
 *  - network/parse/timeout failure => keep the last confirmed snapshot; first failure is
 *    `capability_unknown` (never silently downgraded to legacy).
 * `/v1/tenders/delta` is never used for probing.
 *
 * Every probe is bounded by a timeout + AbortSignal so a hung `/v1/me` can never
 * keep login/bootstrap or tool calls pending forever.
 */
export type RadarCapabilityState = 'capability_unknown' | 'legacy' | 'ready';

export interface RadarCapabilitySnapshot {
  state: RadarCapabilityState;
  legacy: boolean;
  /** Present only when the server returned a capabilities object. */
  capabilities?: RadarCapabilities;
  /** Per-bit effective enablement (all false for legacy / unknown). */
  enabled: RadarCapabilities;
  /** True after a definitive legacy or capabilities response was observed. */
  confirmed: boolean;
  /** True when this snapshot is the last confirmed result while a refresh failed. */
  stale?: boolean;
  lastError?: 'network' | 'http' | 'invalid' | 'timeout';
  probedAt?: number;
}

export interface RadarCapabilityProbeInput {
  accountKey: string;
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  clientVersion?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RadarCapabilityProbeOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  clientVersion?: string;
  timeoutMs?: number;
}

export const DEFAULT_RADAR_CAPABILITY_PROBE_TIMEOUT_MS = 2500;

const ALL_FALSE: RadarCapabilities = { lifecycle: false, delta: false, annotations: false, writeIdempotency: false };

function unknownSnapshot(lastError?: RadarCapabilitySnapshot['lastError']): RadarCapabilitySnapshot {
  return {
    state: 'capability_unknown',
    legacy: false,
    enabled: { ...ALL_FALSE },
    confirmed: false,
    ...(lastError ? { lastError } : {}),
  };
}

function normalizeBaseUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url.origin;
  } catch { return null; }
}

interface ProbeEpoch { global: number; account: number }

type FetchWorkResult =
  | { kind: 'http' }
  | { kind: 'invalid' }
  | { kind: 'body'; body: unknown };

export class RadarCapabilityProbe {
  private readonly states = new Map<string, RadarCapabilitySnapshot>();
  private readonly inflight = new Map<string, Promise<RadarCapabilitySnapshot>>();
  private readonly controllers = new Map<string, Set<AbortController>>();
  private readonly accountEpochs = new Map<string, number>();
  private globalEpoch = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly clientVersion?: string;
  private readonly timeoutMs: number;

  constructor(options: RadarCapabilityProbeOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.clientVersion = options.clientVersion;
    this.timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_RADAR_CAPABILITY_PROBE_TIMEOUT_MS));
  }

  snapshot(accountKey: string | undefined): RadarCapabilitySnapshot {
    if (!accountKey) return unknownSnapshot();
    return this.states.get(accountKey) ?? unknownSnapshot();
  }

  /** Clear a single account (switch) or every account (logout); also aborts in-flight probes. */
  clear(accountKey?: string): void {
    if (accountKey === undefined) {
      this.globalEpoch += 1;
      this.states.clear();
      this.inflight.clear();
      for (const set of this.controllers.values()) {
        for (const controller of set) controller.abort();
      }
      this.controllers.clear();
      return;
    }
    this.states.delete(accountKey);
    this.accountEpochs.set(accountKey, (this.accountEpochs.get(accountKey) ?? 0) + 1);
    this.inflight.delete(accountKey);
    const set = this.controllers.get(accountKey);
    if (set) {
      for (const controller of set) controller.abort();
      this.controllers.delete(accountKey);
    }
  }

  private epochFor(accountKey: string): ProbeEpoch {
    return { global: this.globalEpoch, account: this.accountEpochs.get(accountKey) ?? 0 };
  }

  private epochCurrent(accountKey: string, epoch: ProbeEpoch): boolean {
    return this.globalEpoch === epoch.global && (this.accountEpochs.get(accountKey) ?? 0) === epoch.account;
  }

  private keepLast(
    accountKey: string,
    error: RadarCapabilitySnapshot['lastError'],
    epoch?: ProbeEpoch,
  ): RadarCapabilitySnapshot {
    if (epoch && !this.epochCurrent(accountKey, epoch)) return unknownSnapshot();
    const last = this.states.get(accountKey);
    if (last?.confirmed) {
      const stale: RadarCapabilitySnapshot = { ...last, stale: true, lastError: error };
      this.states.set(accountKey, stale);
      return stale;
    }
    const unknown = unknownSnapshot(error);
    this.states.set(accountKey, unknown);
    return unknown;
  }

  async probe(input: RadarCapabilityProbeInput): Promise<RadarCapabilitySnapshot> {
    const accountKey = input.accountKey;
    if (!accountKey) return unknownSnapshot();
    // Coalesce concurrent probes for the same account (login + bootstrap often overlap).
    const running = this.inflight.get(accountKey);
    if (running) return running;
    const epoch = this.epochFor(accountKey);
    const task = this.runProbe(input, epoch);
    this.inflight.set(accountKey, task);
    const cleanup = (): void => {
      if (this.inflight.get(accountKey) === task) this.inflight.delete(accountKey);
    };
    void task.then(cleanup, cleanup);
    return task;
  }

  private async runProbe(input: RadarCapabilityProbeInput, epoch: ProbeEpoch): Promise<RadarCapabilitySnapshot> {
    const accountKey = input.accountKey;
    const base = normalizeBaseUrl(input.baseUrl);
    if (!base || !input.token) return this.keepLast(accountKey, 'network', epoch);
    const fetchImpl = input.fetchImpl ?? this.fetchImpl;
    const timeoutMs = Math.max(1, Math.floor(input.timeoutMs ?? this.timeoutMs));
    const controller = new AbortController();
    let set = this.controllers.get(accountKey);
    if (!set) {
      set = new Set();
      this.controllers.set(accountKey, set);
    }
    set.add(controller);
    const parentSignal = input.signal;
    const onParentAbort = (): void => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer ${input.token}`,
      };
      if (this.clientVersion) headers['x-client-version'] = this.clientVersion;
      const work = (async (): Promise<FetchWorkResult> => {
        const response = await fetchImpl(`${base}/v1/me`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        if (!response.ok) return { kind: 'http' };
        let body: unknown;
        try { body = await response.json(); }
        catch { return { kind: 'invalid' }; }
        return { kind: 'body', body };
      })();
      const raced = await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error('radar capability probe timed out'));
          }, timeoutMs);
        }),
      ]);
      if (!this.epochCurrent(accountKey, epoch)) return unknownSnapshot();
      if (raced.kind === 'http') return this.keepLast(accountKey, 'http', epoch);
      if (raced.kind === 'invalid') return this.keepLast(accountKey, 'invalid', epoch);
      const body = raced.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return this.keepLast(accountKey, 'invalid', epoch);
      }
      // Missing `capabilities` on an old-server 200 => legacy. A present but malformed
      // capabilities value is not legacy; keep the last confirmed snapshot (invalid).
      const rawBody = body as Record<string, unknown>;
      const hasCapabilitiesField = Object.prototype.hasOwnProperty.call(rawBody, 'capabilities');
      const rawCapabilities = rawBody.capabilities;
      if (hasCapabilitiesField && (rawCapabilities === null
        || typeof rawCapabilities !== 'object' || Array.isArray(rawCapabilities))) {
        return this.keepLast(accountKey, 'invalid', epoch);
      }
      const report = resolveCapabilities(body);
      const snapshot: RadarCapabilitySnapshot = !hasCapabilitiesField
        ? {
            state: 'legacy',
            legacy: true,
            enabled: { ...ALL_FALSE },
            confirmed: true,
            probedAt: this.now(),
          }
        : {
            state: 'ready',
            legacy: false,
            capabilities: { ...report.capabilities! },
            enabled: { ...report.enabled },
            confirmed: true,
            probedAt: this.now(),
          };
      this.states.set(accountKey, snapshot);
      return snapshot;
    } catch {
      if (!this.epochCurrent(accountKey, epoch)) return unknownSnapshot();
      return this.keepLast(accountKey, timedOut ? 'timeout' : 'network', epoch);
    } finally {
      if (timer) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
      set?.delete(controller);
      if (set && set.size === 0 && this.controllers.get(accountKey) === set) this.controllers.delete(accountKey);
    }
  }

  // ── per-path gating helpers ───────────────────────────────────────────────

  deltaEnabled(accountKey: string | undefined): boolean {
    const snap = this.snapshot(accountKey);
    return snap.state === 'ready' && snap.enabled.delta === true;
  }

  lifecycleEnabled(accountKey: string | undefined): boolean {
    const snap = this.snapshot(accountKey);
    return snap.state === 'ready' && snap.enabled.lifecycle === true;
  }

  annotationsEnabled(accountKey: string | undefined): boolean {
    const snap = this.snapshot(accountKey);
    return snap.state === 'ready' && snap.enabled.annotations === true;
  }

  writeIdempotencyEnabled(accountKey: string | undefined): boolean {
    const snap = this.snapshot(accountKey);
    return snap.state === 'ready' && snap.enabled.writeIdempotency === true;
  }

  newsPagingEnabled(accountKey: string | undefined): boolean {
    const snap = this.snapshot(accountKey);
    return snap.state === 'ready' && snap.enabled.newsPaging === true;
  }

  crmEnabled(accountKey: string | undefined): boolean {
    const snap = this.snapshot(accountKey);
    return snap.state === 'ready' && snap.enabled.crm === true;
  }

  /**
   * Tool-write gate: first-probe unknown blocks writes entirely (must not
   * silently degrade to legacy). A previously confirmed capability is retained.
   */
  toolWriteAllowed(accountKey: string | undefined): boolean {
    return this.snapshot(accountKey).confirmed;
  }

  /** Tool writes must carry If-Match only when the server confirmed lifecycle=true. */
  toolWriteRequiresIfMatch(accountKey: string | undefined): boolean {
    return this.lifecycleEnabled(accountKey);
  }
}

export async function probeRadarCapabilitiesForAccount(
  probe: RadarCapabilityProbe | undefined,
  accountKey: string | undefined,
  connection: { baseUrl: string; credential: string } | null | undefined,
): Promise<RadarCapabilitySnapshot | undefined> {
  if (!probe || !accountKey || !connection) return undefined;
  return probe.probe({ accountKey, baseUrl: connection.baseUrl, token: connection.credential });
}

export { ALL_FALSE as EMPTY_RADAR_CAPABILITIES };
