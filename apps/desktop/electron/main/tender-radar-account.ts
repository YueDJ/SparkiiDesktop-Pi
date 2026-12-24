import { createHash } from 'node:crypto';

/**
 * Radar account identity (P1-1a, desktop design §2.3 / §3.8 / contract §9.1).
 *
 * `resolveAccount()` is the only place that decides which local bucket / cloud
 * cache an operation may touch. There is deliberately no `platformUserId ??
 * 'local'` fallback: a valid platform ticket without a matching persisted
 * userId binding is `unconfirmed` and has no accountKey.
 */
export type RadarAccountState = 'confirmed' | 'unconfirmed' | 'local';

export interface RadarAccountConfirmed {
  state: 'confirmed';
  accountKey: string;
}

export interface RadarAccountUnconfirmed {
  state: 'unconfirmed';
}

export interface RadarAccountLocal {
  state: 'local';
  accountKey: 'local';
}

export type RadarAccountResolution =
  | RadarAccountConfirmed
  | RadarAccountUnconfirmed
  | RadarAccountLocal;

export interface PlatformUserIdBinding {
  /** Monotonic auth generation at the moment the binding was written. */
  generation: number;
  /** Non-secret fingerprint (sha256 prefix) of the ticket this binding belongs to. */
  ticketFingerprint: string;
  /** Non-secret session id, when the platform issued one. */
  sessionId?: string;
}

export interface RadarAccountSnapshot {
  /** True when the main process currently holds a platform ticket (memory/keyring). */
  hasTicket: boolean;
  /** Current platform model user id, if bootstrap produced one. */
  modelUserId?: string;
  /** Auth generation at which the in-memory model was produced. */
  modelGeneration?: number;
  /** Current in-memory auth generation (incremented on login/swap/failure/logout). */
  authGeneration: number;
  /** Persisted `settings.platform.userId`, when present. */
  persistedUserId?: string;
  /** Persisted binding matching `persistedUserId`. */
  persistedBinding?: PlatformUserIdBinding;
  /** Non-secret fingerprint of the currently stored ticket. */
  currentTicketFingerprint?: string;
  /** Stored session id for the current ticket, when present. */
  currentSessionId?: string;
  /**
   * True when the main process has no ticket and is not in a platform-authenticated
   * state (loggedOut / never logged in). Defaults to true when omitted.
   */
  loggedOut?: boolean;
}

export const MAX_PLATFORM_USER_ID_LENGTH = 128;

/** Non-secret ticket fingerprint used only for binding validation (never the token itself). */
export function ticketFingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 32);
}

export function isValidPlatformUserId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_PLATFORM_USER_ID_LENGTH
    && !/[\u0000-\u001f\u007f/\\]/.test(value)
    && value !== '.' && value !== '..';
}

export function normalizeUserIdBinding(value: unknown): PlatformUserIdBinding | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!Number.isSafeInteger(raw.generation) || (raw.generation as number) < 0) return undefined;
  if (typeof raw.ticketFingerprint !== 'string' || !/^[0-9a-f]{16,64}$/.test(raw.ticketFingerprint)) return undefined;
  if (raw.sessionId !== undefined && (typeof raw.sessionId !== 'string' || raw.sessionId.length > 128)) return undefined;
  return {
    generation: raw.generation as number,
    ticketFingerprint: raw.ticketFingerprint,
    ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
  };
}

function bindingMatchesTicket(snapshot: RadarAccountSnapshot, binding: PlatformUserIdBinding): boolean {
  if (binding.generation !== snapshot.authGeneration) return false;
  if (!snapshot.currentTicketFingerprint || binding.ticketFingerprint !== snapshot.currentTicketFingerprint) return false;
  if (binding.sessionId && snapshot.currentSessionId && binding.sessionId !== snapshot.currentSessionId) return false;
  return true;
}

/**
 * Resolve the current radar account.
 *
 * 1. in-memory bootstrap model user id belonging to the current auth generation;
 * 2. a valid ticket plus persisted userId whose binding matches the current ticket/generation;
 * 3. a valid ticket without any usable userId => `unconfirmed` (no accountKey);
 * 4. no ticket in a loggedOut/never-logged-in state => `local` (the only place 'local' is valid).
 */
export function resolveAccount(snapshot: RadarAccountSnapshot): RadarAccountResolution {
  if (snapshot.hasTicket && isValidPlatformUserId(snapshot.modelUserId) && snapshot.modelGeneration === snapshot.authGeneration) {
    return { state: 'confirmed', accountKey: snapshot.modelUserId };
  }
  if (snapshot.hasTicket) {
    if (isValidPlatformUserId(snapshot.persistedUserId) && snapshot.persistedBinding
      && bindingMatchesTicket(snapshot, snapshot.persistedBinding)) {
      return { state: 'confirmed', accountKey: snapshot.persistedUserId };
    }
    return { state: 'unconfirmed' };
  }
  if (snapshot.loggedOut === false) return { state: 'unconfirmed' };
  return { state: 'local', accountKey: 'local' };
}

/**
 * Renderer-visible opaque account scope: derived from accountKey with a domain separator,
 * never exposing the raw platform userId. Stable across restarts (no extra persistence).
 */
export function projectScopeIdForAccount(accountKey: string): string {
  const key = String(accountKey ?? '').trim();
  if (!key || key === 'local') return 'local';
  return `scope_${createHash('sha256').update(`bw-project-scope\0${key}`, 'utf8').digest('hex').slice(0, 24)}`;
}

export function isConfirmedAccount(
  resolution: RadarAccountResolution,
): resolution is RadarAccountConfirmed {
  return resolution.state === 'confirmed';
}

export function accountKeyForResolution(resolution: RadarAccountResolution): string | undefined {
  return resolution.state === 'unconfirmed' ? undefined : resolution.accountKey;
}
