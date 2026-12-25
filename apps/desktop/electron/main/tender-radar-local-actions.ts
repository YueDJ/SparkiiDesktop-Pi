import type { Runtime } from './runtime.js';
import type { AgentDataPrincipal } from './agent-data-service.js';
import type { ExternalLocalActionResult } from './external-service.js';
import {
  cleanAnnotationDraft, cleanItem, cleanNewsRead, cleanNotes, createTenderRadarPersonalStore,
  isRfc3339, safeLocalId, type LocalItem,
} from './tender-radar-personal-store.js';
import type { TenderRadarViewSnapshots } from './tender-radar-view-snapshot.js';
import type { RadarAccountResolution } from './tender-radar-account.js';
import { ATTACHMENT_MAX_STORE_BYTES } from './tender-radar-attachment-cache.js';

const AGENT_ID = 'tender-radar';
const fail = (code: string, message: string): ExternalLocalActionResult => ({ ok: false, error: { code, message } });
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown, max: number): string | undefined => typeof value === 'string' && value.length <= max ? value : undefined;
const contactRefs = (contact: unknown): string[] => {
  const value = object(contact);
  return [object(value?.name)?.ref, object(value?.phone)?.ref].filter((ref): ref is string => typeof ref === 'string');
};
const sameRefSet = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((ref) => right.includes(ref));
const errorOf = (result: { result: { ok: boolean; error?: { code: string; message: string } } }): { code: string; message: string } =>
  result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error!;

/** Renderer never receives platform userId/accountKey (design §2.3). */
function publicTenderRow<T extends { accountKey: string }>(row: T): Omit<T, 'accountKey'> {
  const { accountKey: _accountKey, ...rest } = row;
  return rest;
}
function publicSyncState<T extends { accountKey: string }>(state: T | null): Omit<T, 'accountKey'> | null {
  if (!state) return null;
  const { accountKey: _accountKey, ...rest } = state;
  return rest;
}

export const IDENTITY_UNCONFIRMED_MESSAGE = '当前账号尚未确认，请联网后重试';
const identityUnconfirmed = () => fail('IDENTITY_UNCONFIRMED', IDENTITY_UNCONFIRMED_MESSAGE);

function principalForOwner(rt: Runtime, owner: string): AgentDataPrincipal | undefined {
  if (owner.startsWith('session:')) return rt.agentDataSessions?.principalForSession(owner.slice('session:'.length));
  return rt.agentDataSessions?.currentDesktop(rt.subject.userId);
}

function platformAuthExpired(rt: Runtime): boolean {
  const platform = (rt as unknown as { platform?: { status?: () => { state?: unknown } } }).platform;
  if (!platform || typeof platform.status !== 'function') return false;
  try {
    const state = platform.status()?.state;
    return state === 'expired' || state === 'revoked';
  } catch {
    return false;
  }
}

function accountResolverFor(rt: Runtime): () => RadarAccountResolution {
  const platform = (rt as unknown as { platform?: { resolveAccount?: () => RadarAccountResolution } }).platform;
  return () => {
    if (platform && typeof platform.resolveAccount === 'function') return platform.resolveAccount();
    return { state: 'local', accountKey: 'local' };
  };
}

function parsePrivacy(value: unknown): { privateModelAllowed: boolean; personalContextAllowed: boolean } {
  const flags = object(value);
  return { privateModelAllowed: flags?.privateModelAllowed === true, personalContextAllowed: flags?.personalContextAllowed === true };
}

const SESSION_ID = /^[A-Za-z0-9:_-]{1,200}$/;
interface SessionFlagsRecord {
  privateModelAllowed: boolean;
  personalContextAllowed: boolean;
  recordedAt: string;
  lastContext?: { mode: 'tender' | 'list' | 'none'; tenderId?: string };
}
const sessionFlagsPath = (sessionId: string) => `privacy/session-flags/${encodeURIComponent(sessionId)}.json`;

/** Main-side schema check for the per-session privacy/context ledger. Only these fields survive. */
function cleanSessionFlagsRecord(value: unknown, requireRecordedAt: boolean): SessionFlagsRecord | null {
  const record = object(value);
  if (!record || typeof record.privateModelAllowed !== 'boolean' || typeof record.personalContextAllowed !== 'boolean') return null;
  const recordedAt = record.recordedAt;
  if (requireRecordedAt ? typeof recordedAt !== 'string' || recordedAt.length > 64 : recordedAt !== undefined && typeof recordedAt !== 'string') return null;
  let lastContext: SessionFlagsRecord['lastContext'];
  if (record.lastContext !== undefined) {
    const context = object(record.lastContext);
    if (!context) return null;
    const mode = context.mode;
    if (mode !== 'tender' && mode !== 'list' && mode !== 'none') return null;
    if (context.tenderId !== undefined && (typeof context.tenderId !== 'string' || context.tenderId.length > 200)) return null;
    lastContext = typeof context.tenderId === 'string' && context.tenderId.length > 0
      ? { mode, tenderId: context.tenderId }
      : { mode };
  }
  return {
    privateModelAllowed: record.privateModelAllowed,
    personalContextAllowed: record.personalContextAllowed,
    recordedAt: typeof recordedAt === 'string' ? recordedAt.slice(0, 64) : '',
    ...(lastContext ? { lastContext } : {}),
  };
}

export function createTenderRadarLocalActions(rt: Runtime, snapshots: TenderRadarViewSnapshots): NonNullable<import('./external-service.js').ExternalServiceDefinition['localAction']> {
  const resolveAccount = accountResolverFor(rt);
  const personal = rt.agentData ? createTenderRadarPersonalStore(rt.agentData, { resolveAccount }) : undefined;
  return async (owner, action, args) => {
    const principal = principalForOwner(rt, owner);
    if (!personal || !rt.agentData || !principal) return fail('PRINCIPAL_DENIED', 'a registered local principal is required');
    if (action === 'session.flags.read' || action === 'session.flags.write') {
      const sessionId = args.sessionId;
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return fail('INVALID_ARGS', 'invalid session id');
      // A session-scoped principal may only touch its own ledger; the desktop principal owns all of its sessions.
      if (principal.sessionId && principal.sessionId !== sessionId) return fail('PRINCIPAL_DENIED', 'session does not match principal');
      const path = sessionFlagsPath(sessionId);
      if (action === 'session.flags.read') {
        const result = await rt.agentData.read(AGENT_ID, path, principal);
        if (!result.ok) {
          if (result.error.code === 'NOT_FOUND') return { ok: true, data: { record: null } };
          return fail(result.error.code, 'session flags are unavailable');
        }
        let record: SessionFlagsRecord | null = null;
        try { record = cleanSessionFlagsRecord(JSON.parse(result.content), false); } catch { record = null; }
        return { ok: true, data: { record } };
      }
      const record = cleanSessionFlagsRecord(args.record, true);
      if (!record) return fail('INVALID_ARGS', 'invalid session flags');
      const result = await rt.agentData.write(AGENT_ID, path, JSON.stringify(record), principal);
      return result.ok ? { ok: true, data: { record } } : fail(result.error.code, 'session flags could not be saved');
    }
    if (action === 'view.snapshot') {
      if (!principal.sessionId) return fail('PRINCIPAL_DENIED', 'view snapshots require a desktop session');
      const result = snapshots.set(`session:${principal.sessionId}`, args.snapshot, principal.principalId);
      return result.ok ? { ok: true, data: { revision: result.revision } } : { ok: false, error: result.error };
    }
    if (action === 'view.clear') {
      if (!principal.sessionId) return fail('PRINCIPAL_DENIED', 'view snapshots require a desktop session');
      snapshots.clear(`session:${principal.sessionId}`);
      return { ok: true, data: { cleared: true } };
    }
    const resolution = resolveAccount();
    if (resolution.state === 'unconfirmed') return identityUnconfirmed();

    if (action.startsWith('attachment.')) {
      if (!rt.radarAttachments) return fail('UNAVAILABLE', 'attachment cache is unavailable');
      const parseTenderMeta = (value: unknown): {
        id: string; version?: number; attachmentsVersion?: number | null; archiveState?: string; attachments?: string[];
      } | null => {
        const raw = object(value);
        if (!raw || !safeLocalId(raw.id)) return null;
        const meta: { id: string; version?: number; attachmentsVersion?: number | null; archiveState?: string; attachments?: string[] } = { id: raw.id };
        if (raw.version !== undefined) {
          if (typeof raw.version !== 'number' || !Number.isFinite(raw.version)) return null;
          meta.version = raw.version;
        }
        if (raw.attachmentsVersion !== undefined && raw.attachmentsVersion !== null) {
          if (typeof raw.attachmentsVersion !== 'number' || !Number.isFinite(raw.attachmentsVersion)) return null;
          meta.attachmentsVersion = raw.attachmentsVersion;
        } else if (raw.attachmentsVersion === null) {
          meta.attachmentsVersion = null;
        }
        if (raw.archiveState !== undefined) {
          if (typeof raw.archiveState !== 'string' || raw.archiveState.length > 32) return null;
          meta.archiveState = raw.archiveState;
        }
        if (raw.attachments !== undefined) {
          if (!Array.isArray(raw.attachments) || raw.attachments.length > 256) return null;
          const ids = raw.attachments.map((entry) => safeLocalId(entry) ? entry : null);
          if (ids.some((entry) => entry === null)) return null;
          meta.attachments = ids as string[];
        }
        return meta;
      };
      const parseAttachmentMeta = (): { tender: NonNullable<ReturnType<typeof parseTenderMeta>>; attachmentId: string; name: string; contentType: string } | null => {
        const tender = parseTenderMeta(args.tender);
        const attachmentId = args.attachmentId;
        const rawName = typeof args.name === 'string' ? args.name.trim() : '';
        const rawContentType = typeof args.contentType === 'string' ? args.contentType.trim() : '';
        if (!tender || !safeLocalId(attachmentId) || !rawName) return null;
        // Long legacy names keep their tail (extension) instead of failing the whole read/store path.
        const name = rawName.length > 255 ? rawName.slice(-255) : rawName;
        // Old/abnormal responses may omit or mistype contentType; fall back instead of rejecting.
        const contentType = rawContentType ? rawContentType.slice(0, 120) : 'application/octet-stream';
        return { tender, attachmentId, name, contentType };
      };
      const accountKey = resolution.accountKey;
      if (action === 'attachment.read') {
        const parsed = parseAttachmentMeta();
        if (!parsed) return fail('INVALID_ARGS', 'invalid attachment read request');
        const result = await rt.radarAttachments.readAttachment(principal, parsed.tender, parsed.attachmentId, parsed.name, parsed.contentType);
        if (!result.ok) return fail(result.error.code, result.error.message);
        if (!result.hit) return { ok: true, data: { hit: false } };
        return { ok: true, data: { hit: true, bytes: Buffer.from(result.bytes).toString('base64') } };
      }
      if (action === 'attachment.store') {
        const parsed = parseAttachmentMeta();
        if (!parsed || typeof args.bytes !== 'string') return fail('INVALID_ARGS', 'invalid attachment store request');
        const bytes = new Uint8Array(Buffer.from(args.bytes, 'base64'));
        if (bytes.byteLength > ATTACHMENT_MAX_STORE_BYTES) {
          return { ok: true, data: { stored: false, tooLarge: true } };
        }
        const result = await rt.radarAttachments.writeAttachment(principal, parsed.tender, parsed.attachmentId, parsed.name, bytes, parsed.contentType);
        if (!result.ok) return fail(result.error.code, result.error.message);
        return {
          ok: true,
          data: {
            stored: true,
            cleanupFailed: result.cleanup.failedCount > 0,
            cleanup: {
              removedCount: result.cleanup.removedCount,
              removedBytes: result.cleanup.removedBytes,
              remainingCount: result.cleanup.remainingCount,
              remainingBytes: result.cleanup.remainingBytes,
              failedCount: result.cleanup.failedCount,
            },
          },
        };
      }
      if (action === 'attachment.read-copy') {
        const tenderId = args.tenderId;
        const attachmentId = args.attachmentId;
        const attachmentsVersion = args.attachmentsVersion;
        if (!safeLocalId(tenderId) || !safeLocalId(attachmentId) || typeof attachmentsVersion !== 'number'
          || !Number.isSafeInteger(attachmentsVersion) || attachmentsVersion < -1) {
          return fail('INVALID_ARGS', 'invalid attachment copy request');
        }
        const result = await rt.radarAttachments.readLocalCopy(principal, tenderId, attachmentId, attachmentsVersion);
        if (!result.ok) return fail(result.error.code, result.error.message);
        if (!result.hit) return { ok: true, data: { hit: false } };
        return { ok: true, data: { hit: true, bytes: Buffer.from(result.bytes).toString('base64'), contentType: result.contentType, name: result.name } };
      }
      if (action === 'attachment.copies') {
        const tenderId = args.tenderId;
        if (!safeLocalId(tenderId)) return fail('INVALID_ARGS', 'invalid attachment copies request');
        const copies = rt.radarAttachments.listTenderCopies(accountKey, tenderId).map((row) => ({
          attachmentId: row.attachmentId,
          attachmentsVersion: row.attachmentsVersion,
          name: row.name,
          contentType: row.contentType,
          sizeBytes: row.sizeBytes,
          downloadedAt: row.downloadedAt,
          lastAccessAt: row.lastAccessAt,
          superseded: row.superseded,
          archivedOwner: row.archivedOwner,
        }));
        return { ok: true, data: { copies } };
      }
      if (action === 'attachment.sync') {
        const tender = parseTenderMeta(args.tender);
        if (!tender) return fail('INVALID_ARGS', 'invalid attachment sync request');
        const result = await rt.radarAttachments.syncTenderMetadata(principal, tender);
        if (!result.ok) return fail(result.error.code, result.error.message);
        return {
          ok: true,
          data: {
            flags: result.flags,
            cleanup: {
              removedCount: result.cleanup.removedCount,
              removedBytes: result.cleanup.removedBytes,
              failedCount: result.cleanup.failedCount,
            },
          },
        };
      }
      if (action === 'attachment.cleanup') {
        const result = await rt.radarAttachments.cleanupAccount(accountKey, principal, 'manual');
        return { ok: true, data: result };
      }
      if (action === 'attachment.clear-tender') {
        const tenderId = args.tenderId;
        if (!safeLocalId(tenderId)) return fail('INVALID_ARGS', 'invalid attachment clear request');
        const result = await rt.radarAttachments.clearTenderAttachments(accountKey, tenderId, principal, 'attachment-clear');
        return { ok: true, data: result };
      }
      return fail('LOCAL_ACTION_NOT_FOUND', 'unknown attachment action');
    }
    if (action === 'radar.lifecycle.snapshot' || action === 'radar.lifecycle.tender.get' || action === 'radar.lifecycle.tender.detail' || action === 'radar.lifecycle.sync' || action === 'radar.lifecycle.sync.status' || action === 'radar.lifecycle.removed.list' || action === 'radar.lifecycle.removed.ack' || action === 'radar.lifecycle.removed.record' || action === 'radar.lifecycle.forbidden' || action === 'radar.capabilities.get' || action === 'radar.capabilities.probe') {
      if (action === 'radar.capabilities.get') {
        const snapshot = rt.radarCapabilities?.snapshot(resolution.state === 'confirmed' ? resolution.accountKey : undefined)
          ?? { state: 'capability_unknown', legacy: false, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false }, confirmed: false };
        return { ok: true, data: snapshot };
      }
      if (action === 'radar.capabilities.probe') {
        if (!rt.radarCapabilities) return fail('UNAVAILABLE', 'radar capability probe is unavailable');
        if (resolution.state !== 'confirmed') return identityUnconfirmed();
        const connection = rt.platform?.knowledgeConnection?.();
        if (!connection) return { ok: true, data: rt.radarCapabilities.snapshot(resolution.accountKey) };
        const snapshot = await rt.radarCapabilities.probe({
          accountKey: resolution.accountKey, baseUrl: connection.baseUrl, token: connection.credential,
        });
        return { ok: true, data: snapshot };
      }
      if (!rt.radarLifecycle) return fail('UNAVAILABLE', 'radar lifecycle is unavailable');
      const accountKey = resolution.accountKey;
      if (action === 'radar.lifecycle.sync') {
        if (rt.radarSyncCoordinator) {
          const triggerArg = args.trigger;
          const trigger = triggerArg === 'startup' || triggerArg === 'foreground' || triggerArg === 'timer'
            || triggerArg === 'online' || triggerArg === 'retry' ? triggerArg : 'manual';
          const visible = typeof args.visible === 'boolean' ? args.visible : undefined;
          const result = await rt.radarSyncCoordinator.sync(trigger, visible === undefined ? {} : { visible });
          return { ok: true, data: result };
        }
        const snapshot = rt.radarCapabilities?.snapshot(resolution.state === 'confirmed' ? accountKey : undefined);
        const lifecycleWindow = snapshot?.state === 'ready' && snapshot.enabled.lifecycle === true;
        // Desktop P1 single bucket (§3.1/§6.2): ignore any caller-supplied archiveState/includeReject.
        // Only ready+lifecycle=true sends the new lifecycle delta window; otherwise omit it
        // (server defaults active) and let the service defensively filter archived rows.
        const result = await rt.radarLifecycle.sync({
          accountKey,
          ...(lifecycleWindow ? { archiveState: 'all' as const, includeReject: 0 } : {}),
          ...(snapshot ? { capabilities: snapshot } : { capabilities: { state: 'legacy' as const } }),
        });
        return { ok: true, data: result };
      }
      if (action === 'radar.lifecycle.sync.status') {
        if (!rt.radarSyncCoordinator) return fail('UNAVAILABLE', 'radar sync coordinator is unavailable');
        return { ok: true, data: rt.radarSyncCoordinator.getStatus() };
      }
      if (action === 'radar.lifecycle.tender.detail') {
        if (!safeLocalId(args.id)) return fail('INVALID_ARGS', 'invalid tender id');
        if (!rt.externalServices) return fail('UNAVAILABLE', 'radar transport is unavailable');
        const requester = async (request: { method: 'GET'; path: string; query?: Record<string, string | number>; headers?: Record<string, string> }) => {
          const response = await rt.externalServices!.request(owner, 'tender-radar', {
            method: request.method, path: request.path, ...(request.query ? { query: request.query } : {}),
            ...(request.headers ? { headers: request.headers } : {}), maxRetries: 0,
          } as never);
          if (response.ok) return { status: response.status, data: response.data, headers: response.headers };
          return {
            status: response.error.status ?? 0,
            data: {
              error: {
                code: response.error.code,
                message: response.error.message,
                ...(response.error.current !== undefined ? { current: response.error.current } : {}),
                ...((response.error as { opportunityCurrent?: unknown }).opportunityCurrent !== undefined ? { opportunityCurrent: (response.error as { opportunityCurrent?: unknown }).opportunityCurrent } : {}),
                ...((response.error as { accountCurrent?: unknown }).accountCurrent !== undefined ? { accountCurrent: (response.error as { accountCurrent?: unknown }).accountCurrent } : {}),
                ...((response.error as { contactCurrent?: unknown }).contactCurrent !== undefined ? { contactCurrent: (response.error as { contactCurrent?: unknown }).contactCurrent } : {}),
                ...((response.error as { allowedNextStages?: unknown }).allowedNextStages !== undefined ? { allowedNextStages: (response.error as { allowedNextStages?: unknown }).allowedNextStages } : {}),
              },
            },
            headers: {} as Record<string, string>,
          };
        };
        const revisionArg = args.revision;
        const fallbackRevision = typeof revisionArg === 'number' && Number.isSafeInteger(revisionArg) && revisionArg > 0 ? revisionArg : undefined;
        const titleArg = typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 200) : undefined;
        const result = await rt.radarLifecycle.refreshTenderDetailWithEtag(accountKey, String(args.id), requester, {
          conditional: args.conditional !== false,
          ...(fallbackRevision !== undefined ? { fallbackRevision } : {}),
          ...(titleArg ? { fallbackTitle: titleArg } : {}),
        });
        if (!result.ok) return fail(result.code, result.message ?? result.code);
        return { ok: true, data: { notModified: result.notModified, ...(result.row ? { row: publicTenderRow(result.row) } : {}) } };
      }
      if (action === 'radar.lifecycle.removed.list') {
        const rows = rt.radarLifecycle.listRemoved(accountKey);
        return { ok: true, data: { items: rows } };
      }
      if (action === 'radar.lifecycle.removed.ack') {
        const id = args.id;
        if (id !== undefined && !safeLocalId(id)) return fail('INVALID_ARGS', 'invalid removed id');
        const acknowledged = rt.radarLifecycle.acknowledgeRemoved(accountKey, typeof id === 'string' ? id : undefined);
        return { ok: true, data: { acknowledged } };
      }
      if (action === 'radar.lifecycle.removed.record') {
        const id = args.id;
        if (!safeLocalId(id)) return fail('INVALID_ARGS', 'invalid removed id');
        const reason = ['deleted', 'excluded', 'unknown', 'band_reject', 'archived', 'unarchived'].includes(String(args.reason)) ? String(args.reason) : 'unknown';
        const revisionArg = args.revision;
        const fallbackRevision = typeof revisionArg === 'number' && Number.isSafeInteger(revisionArg) && revisionArg > 0 ? revisionArg : undefined;
        const titleArg = typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 200) : undefined;
        const result = await rt.radarLifecycle.recordRemovedFromDetail(accountKey, id, reason, {
          ...(fallbackRevision !== undefined ? { fallbackRevision } : {}),
          ...(titleArg ? { fallbackTitle: titleArg } : {}),
        });
        return { ok: true, data: result };
      }
      if (action === 'radar.lifecycle.forbidden') {
        // Read GET 403/ACCESS_DISABLED (design §3.5): clear metadata/token via the shared idempotent
        // cleanup and run the bytes-first attachment cleanup protocol; login ticket stays intact.
        // Coordinator/hub forbidden paths may already have done this: do not clear twice or bump
        // generation again, and preserve the first/original error code (ACCESS_DISABLED).
        const rawCode = typeof args.code === 'string' && args.code.trim() ? args.code.trim().slice(0, 64) : undefined;
        const upper = rawCode?.toUpperCase();
        const code = upper === 'ACCESS_DISABLED' || upper === 'PLATFORM_ACCESS_DISABLED' ? 'ACCESS_DISABLED' : 'FORBIDDEN';
        const alreadyCleared = rt.radarLifecycle.isReadForbiddenStateCleared(accountKey);
        rt.radarLifecycle.ensureMetadataCleared(accountKey, code);
        // Only retry cleanup when cleanup was not completed yet or failed index rows remain.
        const needsCleanup = !alreadyCleared || rt.radarLifecycle.hasAccountAttachmentIndex(accountKey);
        const outcome = needsCleanup
          ? await rt.radarLifecycle.cleanupAccountAttachments(accountKey, 'forbidden')
          : { ok: true };
        if (!alreadyCleared) rt.radarLifecycle.emitCacheChanged({ reason: 'forbidden', code });
        return { ok: true, data: { forbidden: true, cleared: true, cleanupFailed: outcome.ok === false, ...(alreadyCleared ? { skipped: true } : {}) } };
      }
      if (action === 'radar.lifecycle.tender.get') {
        if (!safeLocalId(args.id)) return fail('INVALID_ARGS', 'invalid tender id');
        const row = rt.radarLifecycle.getTender(accountKey, args.id);
        return row ? { ok: true, data: publicTenderRow(row) } : fail('NOT_FOUND', 'tender is not cached');
      }
      const archiveState = args.archiveState === 'active' || args.archiveState === 'archived' ? args.archiveState : 'all';
      const rows = rt.radarLifecycle.listTenders(accountKey, { archiveState }).map(publicTenderRow);
      const syncState = rt.radarLifecycle.getSyncState(accountKey);
      const syncStatus = rt.radarSyncCoordinator?.getStatus();
      return {
        ok: true,
        data: {
          accountState: resolution.state,
          rows,
          syncState: publicSyncState(syncState ?? null),
          ...(syncStatus ? { syncStatus } : {}),
        },
      };
    }
    if (action === 'personal.load') {
      const result = await personal.read(principal);
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: errorOf(result) };
    }
    if (action === 'radar.news.read.get') {
      if (platformAuthExpired(rt)) return fail('AUTHENTICATION_REQUIRED', '平台登录已失效，请重新登录');
      if (resolution.state === 'local') return { ok: true, data: { newsRead: {} } };
      if (resolution.state !== 'confirmed') return identityUnconfirmed();
      const result = await personal.readAccount(principal, resolution.accountKey);
      return result.ok ? { ok: true, data: { newsRead: cleanNewsRead(result.data.newsRead) } } : { ok: false, error: errorOf(result) };
    }
    if (action === 'radar.news.read.mark' || action === 'radar.news.read.unmark') {
      if (platformAuthExpired(rt)) return fail('AUTHENTICATION_REQUIRED', '平台登录已失效，请重新登录');
      if (resolution.state !== 'confirmed') return identityUnconfirmed();
      const id = args.id;
      if (!safeLocalId(id)) return fail('INVALID_ARGS', 'invalid news id');
      const readAt = args.readAt;
      if (action === 'radar.news.read.mark' && !isRfc3339(readAt)) return fail('INVALID_ARGS', 'invalid readAt');
      const result = await personal.mutate(principal, (data) => {
        const next = cleanNewsRead(data.newsRead);
        if (action === 'radar.news.read.mark') next[id] = readAt as string;
        else delete next[id];
        data.newsRead = cleanNewsRead(next);
        return data.newsRead;
      });
      return result.ok ? { ok: true, data: { newsRead: result.value } } : { ok: false, error: errorOf(result) };
    }
    if (action === 'personal.migration.status') {
      const result = await personal.migrationStatus(principal);
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: errorOf(result) };
    }
    if (action === 'personal.migration.copy') {
      const result = await personal.migrationCopy(principal);
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: errorOf(result) };
    }
    if (action === 'personal.migration.local_only') {
      const result = await personal.migrationLocalOnly(principal);
      return result.ok ? { ok: true, data: { saved: true } } : { ok: false, error: errorOf(result) };
    }
    if (action === 'radar.annotation.cache.get' || action === 'radar.annotation.cache.replace') {
      if (!rt.radarLifecycle) return fail('UNAVAILABLE', 'radar lifecycle cache is unavailable');
      const tenderId = args.tenderId;
      if (!safeLocalId(tenderId)) return fail('INVALID_ARGS', 'invalid tender id');
      const accountKey = resolution.accountKey;
      if (action === 'radar.annotation.cache.get') {
        const rows = rt.radarLifecycle.listAnnotations(accountKey, tenderId);
        const state = rt.radarLifecycle.getAnnotationState(accountKey, tenderId);
        return {
          ok: true,
          data: {
            items: rows.map((row) => ({
              id: row.id, tenderId: row.tenderId, authorId: row.authorId, authorName: row.authorName,
              body: row.body, visibility: 'team' as const, createdAt: row.createdAt, updatedAt: row.updatedAt,
              editedAt: row.editedAt, source: row.source, canEdit: row.canEdit === 1,
            })),
            state: state
              ? { tenderRevision: state.tenderRevision, complete: state.complete, fetchedAt: state.fetchedAt }
              : { tenderRevision: null, complete: false, fetchedAt: null },
          },
        };
      }
      const items = args.items;
      const complete = args.complete === true;
      const tenderRevision = args.tenderRevision;
      if (!Array.isArray(items) || items.length > 1000
        || (complete && (!Number.isSafeInteger(tenderRevision) || (tenderRevision as number) < 0))) {
        return fail('INVALID_ARGS', 'invalid annotation cache payload');
      }
      const state = rt.radarLifecycle.replaceTenderAnnotations(accountKey, tenderId, items, {
        complete,
        tenderRevision: complete ? tenderRevision as number : null,
      });
      const rows = rt.radarLifecycle.listAnnotations(accountKey, tenderId);
      return {
        ok: true,
        data: {
          items: rows.map((row) => ({
            id: row.id, tenderId: row.tenderId, authorId: row.authorId, authorName: row.authorName,
            body: row.body, visibility: 'team' as const, createdAt: row.createdAt, updatedAt: row.updatedAt,
            editedAt: row.editedAt, source: row.source, canEdit: row.canEdit === 1,
          })),
          state: { tenderRevision: state.tenderRevision, complete: state.complete, fetchedAt: state.fetchedAt },
        },
      };
    }
    if (action === 'personal.privacy.recover') {
      const result = await personal.recoverPrivacy(principal);
      return result.ok ? { ok: true, data: { recovered: result.recovered } } : { ok: false, error: errorOf(result) };
    }
    if (action === 'personal.privacy.prepare' || action === 'personal.privacy.commit') {
      const privacy = parsePrivacy(args.privacy);
      if (action === 'personal.privacy.prepare') {
        const result = await personal.mutateOld(principal, (data) => {
          const previous = data.privacy ?? { privateModelAllowed: false, personalContextAllowed: false };
          const restricting = (!privacy.privateModelAllowed && previous.privateModelAllowed) || (!privacy.personalContextAllowed && previous.personalContextAllowed);
          const revision = restricting ? (data.privacyRevision ?? 0) + 1 : (data.privacyRevision ?? 0);
          data.privacy = privacy;
          data.privacyRevision = revision;
          data.privacyState = restricting ? 'revoking' : 'active';
          return { revision, restricting };
        });
        // Only this desktop user's projections; another window's panel keeps its own.
        if (result.ok && result.value.restricting) snapshots.clearPrincipal(principal.principalId);
        if (!result.ok) return { ok: false, error: errorOf(result) };
        const merged = await personal.read(principal);
        if (!merged.ok) return { ok: false, error: errorOf(merged) };
        return { ok: true, data: { data: merged.data, revision: result.value.revision, restricting: result.value.restricting } };
      }
      const revision = args.revision;
      if (!Number.isSafeInteger(revision) || (revision as number) < 0) return fail('INVALID_ARGS', 'invalid privacy revision');
      const result = await personal.mutateOld(principal, (data) => {
        if ((data.privacyRevision ?? 0) !== revision) throw Object.assign(new Error('privacy revision changed'), { code: 'PRIVACY_REVISION_MISMATCH' });
        data.privacy = privacy;
        data.privacyState = 'active';
        return true;
      });
      if (!result.ok) return { ok: false, error: errorOf(result) };
      const merged = await personal.read(principal);
      return merged.ok ? { ok: true, data: merged.data } : { ok: false, error: errorOf(merged) };
    }
    if (action === 'personal.manual.save') {
      const item = object(args.item);
      if (!item) return fail('INVALID_ARGS', 'invalid local item');
      const contactSecrets = object(args.contactSecrets);
      const name = text(contactSecrets?.name, 300) ?? '';
      const phone = text(contactSecrets?.phone, 100) ?? '';
      if ((name || phone) && !rt.agentData) return fail('UNAVAILABLE', 'contact storage is unavailable');
      const sealedRefs: string[] = [];
      let contact = item.contact;
      if (contactSecrets && (name || phone)) {
        contact = {};
        for (const [key, value] of [['name', name], ['phone', phone]] as const) {
          if (!value) continue;
          const sealed = await rt.agentData!.seal(AGENT_ID, value, principal);
          if (!sealed.ok) {
            await Promise.all(sealedRefs.map((ref) => rt.agentData!.deleteSealed(AGENT_ID, ref, principal)));
            return fail(sealed.error.code, 'contact data could not be sealed');
          }
          sealedRefs.push(sealed.ref);
          contact = { ...object(contact), [key]: { ref: sealed.ref } };
        }
      }
      const result = await personal.mutate(principal, (data) => {
        const cleaned = cleanItem({ ...item, ...(contact !== undefined ? { contact } : {}) });
        const previousRefs = contactRefs(data.manual.find((entry) => entry.id === cleaned.id)?.contact);
        data.manual = [cleaned, ...data.manual.filter((entry) => entry.id !== cleaned.id)];
        return previousRefs;
      });
      if (!result.ok) {
        await Promise.all(sealedRefs.map((ref) => rt.agentData!.deleteSealed(AGENT_ID, ref, principal).catch(() => undefined)));
        return { ok: false, error: errorOf(result) };
      }
      await Promise.all(result.value.filter((ref) => !sealedRefs.includes(ref)).map((ref) => rt.agentData!.deleteSealed(AGENT_ID, ref, principal).catch(() => undefined)));
      return { ok: true, data: result.data };
    }
    if (action === 'personal.status') {
      const itemId = args.itemId;
      const status = args.status;
      if (!safeLocalId(itemId) || typeof status !== 'string' || !['new', 'viewed', 'ignored', 'following'].includes(status)) return fail('INVALID_ARGS', 'invalid local status');
      const result = await personal.mutate(principal, (data) => {
        const current = data.manual.find((entry) => entry.id === itemId);
        if (!current) throw Object.assign(new Error('local item not found'), { code: 'NOT_FOUND' });
        const now = new Date().toISOString();
        current.status = status as LocalItem['status'];
        current.updatedAt = now;
        current.timeline = [...current.timeline, { id: `status-${Date.now()}`, at: now, title: '本地状态更新', detail: String(status) }];
        return current;
      });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: errorOf(result) };
    }
    if (action === 'personal.notes.set') {
      const tenderId = args.tenderId;
      const notes = args.notes;
      if (!safeLocalId(tenderId) || !Array.isArray(notes) || notes.length > 1000) return fail('INVALID_ARGS', 'invalid personal notes');
      const result = await personal.mutate(principal, (data) => {
        data.overlays[tenderId] = cleanNotes(notes, tenderId);
        return true;
      });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: errorOf(result) };
    }
    if (action === 'radar.annotation.draft.save') {
      const tenderId = args.tenderId;
      if (!safeLocalId(tenderId)) return fail('INVALID_ARGS', 'invalid draft tender id');
      const draftInput = object(args.draft) ?? args;
      let checked;
      try { checked = cleanAnnotationDraft(draftInput, tenderId); }
      catch (error) {
        const code = (error as { code?: string }).code ?? 'INVALID_ARGS';
        return fail(code, error instanceof Error ? error.message : 'invalid annotation draft');
      }
      const result = await personal.mutate(principal, (data) => {
        if (checked.empty) {
          delete data.annotationDrafts[tenderId];
          return true;
        }
        const exists = Object.prototype.hasOwnProperty.call(data.annotationDrafts, tenderId);
        if (!exists && Object.keys(data.annotationDrafts).length >= 1000) {
          throw Object.assign(new Error('too many annotation drafts'), { code: 'INVALID_ARGS' });
        }
        data.annotationDrafts[tenderId] = checked.draft;
        return true;
      });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: errorOf(result) };
    }
    if (action === 'radar.annotation.draft.delete') {
      const tenderId = args.tenderId;
      if (!safeLocalId(tenderId)) return fail('INVALID_ARGS', 'invalid draft tender id');
      const result = await personal.mutate(principal, (data) => {
        delete data.annotationDrafts[tenderId];
        return true;
      });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: errorOf(result) };
    }
    if (action === 'personal.archive') {
      const item = object(args.item);
      const tenderId = args.tenderId;
      if (!item || !safeLocalId(tenderId)) return fail('INVALID_ARGS', 'invalid shared local record');
      let cleaned: LocalItem;
      try { cleaned = cleanItem(item); }
      catch (error) {
        const code = (error as { code?: string }).code ?? 'INVALID_ARGS';
        return fail(code, error instanceof Error ? error.message : 'invalid local item');
      }
      // ① validate the current bucket still has the manual row
      const current = await personal.read(principal);
      if (!current.ok) return { ok: false, error: errorOf(current) };
      if (!current.data.manual.some((entry) => entry.id === cleaned.id)) return fail('NOT_FOUND', 'local item not found');
      // ② shared always writes the OLD bucket (idempotent keyed by privateId + tenderId)
      const shared = await personal.mutateOld(principal, (data) => {
        data.shared = [{ privateId: cleaned.id, tenderId, sharedAt: new Date().toISOString(), item: cleaned }, ...data.shared.filter((record) => {
          const value = object(record);
          return value?.privateId !== cleaned.id && value?.tenderId !== tenderId;
        })];
        return true;
      });
      if (!shared.ok) return { ok: false, error: errorOf(shared) };
      // ③ current bucket drops manual and moves overlays; retry after failure is idempotent
      const moved = await personal.mutate(principal, (data) => {
        data.manual = data.manual.filter((entry) => entry.id !== cleaned.id);
        const notes = data.overlays[cleaned.id];
        if (notes?.length) {
          data.overlays[tenderId] = [...notes, ...(data.overlays[tenderId] ?? [])]
            .filter((note, index, all) => all.findIndex((entry) => entry.id === note.id) === index)
            .map((note) => ({ ...note, tenderId }));
        }
        delete data.overlays[cleaned.id];
        return true;
      });
      return moved.ok ? { ok: true, data: moved.data } : { ok: false, error: errorOf(moved) };
    }
    if (action === 'personal.contact.delete') {
      const ownerId = args.ownerId;
      if (!safeLocalId(ownerId)) return fail('INVALID_ARGS', 'invalid contact owner');
      const current = await personal.read(principal);
      if (!current.ok) return { ok: false, error: errorOf(current) };
      const manual = current.data.manual.find((entry) => entry.id === ownerId);
      const shared = current.data.shared.map(object).find((entry) => entry?.tenderId === ownerId);
      const sharedItem = object(shared?.item);
      const refs = [...new Set([...contactRefs(manual?.contact), ...contactRefs(sharedItem?.contact)])];
      for (const ref of refs) {
        const deleted = await rt.agentData.deleteSealed(AGENT_ID, ref, principal);
        if (!deleted.ok) return { ok: false, error: deleted.error };
      }
      if (resolution.accountKey === 'local') {
        const result = await personal.mutate(principal, (data) => {
          const latestManual = data.manual.find((entry) => entry.id === ownerId);
          const latestShared = data.shared.map(object).find((entry) => entry?.tenderId === ownerId);
          const latestSharedItem = object(latestShared?.item);
          const latestRefs = [...new Set([...contactRefs(latestManual?.contact), ...contactRefs(latestSharedItem?.contact)])];
          if (latestRefs.length !== refs.length || latestRefs.some((ref) => !refs.includes(ref))) {
            throw Object.assign(new Error('contact changed during deletion'), { code: 'CONTACT_REVISION_MISMATCH' });
          }
          if (latestManual) { delete latestManual.contact; latestManual.updatedAt = new Date().toISOString(); }
          if (latestSharedItem) delete latestSharedItem.contact;
          return true;
        });
        return result.ok ? { ok: true, data: result.data } : { ok: false, error: errorOf(result) };
      }
      // Confirmed account: current bucket owns manual refs; old bucket owns shared refs.
      const manualRefsBefore = contactRefs(manual?.contact);
      const sharedRefsBefore = contactRefs(sharedItem?.contact);
      if (manual && manualRefsBefore.length > 0) {
        const manualResult = await personal.mutate(principal, (data) => {
          const latestManual = data.manual.find((entry) => entry.id === ownerId);
          if (!latestManual || !sameRefSet(contactRefs(latestManual.contact), manualRefsBefore)) {
            throw Object.assign(new Error('contact changed during deletion'), { code: 'CONTACT_REVISION_MISMATCH' });
          }
          delete latestManual.contact;
          latestManual.updatedAt = new Date().toISOString();
          return true;
        });
        if (!manualResult.ok) return { ok: false, error: errorOf(manualResult) };
      }
      // Skip rewriting the old bucket entirely when no shared contact matched it.
      if (sharedItem && sharedRefsBefore.length > 0) {
        const sharedResult = await personal.mutateOld(principal, (data) => {
          const latestShared = data.shared.map(object).find((entry) => entry?.tenderId === ownerId);
          const latestSharedItem = object(latestShared?.item);
          if (!latestSharedItem || !sameRefSet(contactRefs(latestSharedItem.contact), sharedRefsBefore)) {
            throw Object.assign(new Error('contact changed during deletion'), { code: 'CONTACT_REVISION_MISMATCH' });
          }
          delete latestSharedItem.contact;
          return true;
        });
        if (!sharedResult.ok) return { ok: false, error: errorOf(sharedResult) };
      }
      const after = await personal.read(principal);
      return after.ok ? { ok: true, data: after.data } : { ok: false, error: errorOf(after) }; 
    }
    return fail('LOCAL_ACTION_NOT_FOUND', 'unknown local action');
  };
}
