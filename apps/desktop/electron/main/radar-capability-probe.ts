import { resolveCapabilities, type RadarCapabilities } from '@sparkii/connectors';

/**
 * Radar `/v1/me` capability probe (desktop design §3.7 / contract v1.1 §3.1#0 / §9.12).
 *
 * The ONLY capability source is `GET /v1/me`:
 *  - missing `capabilities` on an old-server 200 => legacy (whole new surface disabled);
 *  - object present => per-bit gating (individual false bits are NOT legacy);
 *  - network/parse failure => keep the last confirmed snapshot; first failure is
 *    `capability_unknown` (never silently downgraded to legacy).
 * `/v1/tenders/delta` is never used for probing.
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
  lastError?: 'network' | 'http' | 'invalid';
  probedAt?: number;
}

export interface RadarCapabilityProbeInput {
  accountKey: string;
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  clientVersion?: string;
  signal?: AbortSignal;
}

export interface RadarCapabilityProbeOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  clientVersion?: string;
}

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

export class RadarCapabilityProbe {
  private readonly states = new Map<string, RadarCapabilitySnapshot>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly clientVersion?: string;

  constructor(options: RadarCapabilityProbeOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.clientVersion = options.clientVersion;
  }

  snapshot(accountKey: string | undefined): RadarCapabilitySnapshot {
    if (!accountKey) return unknownSnapshot();
    return this.states.get(accountKey) ?? unknownSnapshot();
  }

  /** Clear a single account (switch) or every account (logout). */
  clear(accountKey?: string): void {
    if (accountKey === undefined) this.states.clear();
    else this.states.delete(accountKey);
  }

  private keepLast(accountKey: string, error: RadarCapabilitySnapshot['lastError']): RadarCapabilitySnapshot {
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
    if (!input.accountKey) return unknownSnapshot();
    const base = normalizeBaseUrl(input.baseUrl);
    if (!base || !input.token) return this.keepLast(input.accountKey, 'network');
    const fetchImpl = input.fetchImpl ?? this.fetchImpl;
    let response: Response;
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer ${input.token}`,
      };
      if (this.clientVersion) headers['x-client-version'] = this.clientVersion;
      response = await fetchImpl(`${base}/v1/me`, {
        method: 'GET',
        headers,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch {
      return this.keepLast(input.accountKey, 'network');
    }
    if (!response.ok) return this.keepLast(input.accountKey, 'http');
    let body: unknown;
    try { body = await response.json(); }
    catch { return this.keepLast(input.accountKey, 'invalid'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return this.keepLast(input.accountKey, 'invalid');
    }
    // Missing `capabilities` on an old-server 200 => legacy. A present but malformed
    // capabilities value is not legacy; keep the last confirmed snapshot (invalid).
    const rawBody = body as Record<string, unknown>;
    const hasCapabilitiesField = Object.prototype.hasOwnProperty.call(rawBody, 'capabilities');
    const rawCapabilities = rawBody.capabilities;
    if (hasCapabilitiesField && rawCapabilities !== null
      && (typeof rawCapabilities !== 'object' || Array.isArray(rawCapabilities))) {
      return this.keepLast(input.accountKey, 'invalid');
    }
    if (hasCapabilitiesField && rawCapabilities === null) {
      return this.keepLast(input.accountKey, 'invalid');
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
    this.states.set(input.accountKey, snapshot);
    return snapshot;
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
