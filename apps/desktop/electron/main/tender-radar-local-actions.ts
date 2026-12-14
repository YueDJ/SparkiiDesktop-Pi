import type { Runtime } from './runtime.js';
import type { AgentDataPrincipal } from './agent-data-service.js';
import type { ExternalLocalActionResult } from './external-service.js';
import {
  cleanItem, cleanNotes, createTenderRadarPersonalStore,
  safeLocalId, type LocalItem,
} from './tender-radar-personal-store.js';
import type { TenderRadarViewSnapshots } from './tender-radar-view-snapshot.js';

const AGENT_ID = 'tender-radar';
const fail = (code: string, message: string): ExternalLocalActionResult => ({ ok: false, error: { code, message } });
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown, max: number): string | undefined => typeof value === 'string' && value.length <= max ? value : undefined;
const contactRefs = (contact: unknown): string[] => {
  const value = object(contact);
  return [object(value?.name)?.ref, object(value?.phone)?.ref].filter((ref): ref is string => typeof ref === 'string');
};

function principalForOwner(rt: Runtime, owner: string): AgentDataPrincipal | undefined {
  if (owner.startsWith('session:')) return rt.agentDataSessions?.principalForSession(owner.slice('session:'.length));
  return rt.agentDataSessions?.currentDesktop(rt.subject.userId);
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
  const personal = rt.agentData ? createTenderRadarPersonalStore(rt.agentData) : undefined;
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
    if (action === 'personal.load') {
      const result = await personal.read(principal);
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
    }
    if (action === 'personal.privacy.recover') {
      const result = await personal.recoverPrivacy(principal);
      return result.ok ? { ok: true, data: { recovered: result.recovered } } : { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
    }
    if (action === 'personal.privacy.prepare' || action === 'personal.privacy.commit') {
      const privacy = parsePrivacy(args.privacy);
      if (action === 'personal.privacy.prepare') {
        const result = await personal.mutate(principal, (data) => {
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
        return result.ok
          ? { ok: true, data: { data: result.data, revision: result.value.revision, restricting: result.value.restricting } }
          : { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
      }
      const revision = args.revision;
      if (!Number.isSafeInteger(revision) || (revision as number) < 0) return fail('INVALID_ARGS', 'invalid privacy revision');
      const result = await personal.mutate(principal, (data) => {
        if ((data.privacyRevision ?? 0) !== revision) throw Object.assign(new Error('privacy revision changed'), { code: 'PRIVACY_REVISION_MISMATCH' });
        data.privacy = privacy;
        data.privacyState = 'active';
        return true;
      });
      return result.ok
        ? { ok: true, data: result.data }
        : { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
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
        return { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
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
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
    }
    if (action === 'personal.notes.set') {
      const tenderId = args.tenderId;
      const notes = args.notes;
      if (!safeLocalId(tenderId) || !Array.isArray(notes) || notes.length > 1000) return fail('INVALID_ARGS', 'invalid personal notes');
      const result = await personal.mutate(principal, (data) => {
        data.overlays[tenderId] = cleanNotes(notes, tenderId);
        return true;
      });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
    }
    if (action === 'personal.archive') {
      const item = object(args.item);
      const tenderId = args.tenderId;
      if (!item || !safeLocalId(tenderId)) return fail('INVALID_ARGS', 'invalid shared local record');
      const result = await personal.mutate(principal, (data) => {
        const cleaned = cleanItem(item);
        data.manual = data.manual.filter((entry) => entry.id !== cleaned.id);
        data.shared = [{ privateId: cleaned.id, tenderId, sharedAt: new Date().toISOString(), item: cleaned }, ...data.shared.filter((record) => {
          const value = object(record);
          return value?.privateId !== cleaned.id && value?.tenderId !== tenderId;
        })];
        const notes = data.overlays[cleaned.id];
        if (notes?.length) data.overlays[tenderId] = [...notes, ...(data.overlays[tenderId] ?? [])].filter((note, index, all) => all.findIndex((entry) => entry.id === note.id) === index).map((note) => ({ ...note, tenderId }));
        delete data.overlays[cleaned.id];
        return true;
      });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
    }
    if (action === 'personal.contact.delete') {
      const ownerId = args.ownerId;
      if (!safeLocalId(ownerId)) return fail('INVALID_ARGS', 'invalid contact owner');
      const current = await personal.read(principal);
      if (!current.ok) return { ok: false, error: current.result.ok ? { code: 'DENIED', message: 'denied' } : current.result.error! };
      const manual = current.data.manual.find((entry) => entry.id === ownerId);
      const shared = current.data.shared.map(object).find((entry) => entry?.tenderId === ownerId);
      const sharedItem = object(shared?.item);
      const refs = [...new Set([...contactRefs(manual?.contact), ...contactRefs(sharedItem?.contact)])];
      for (const ref of refs) {
        const deleted = await rt.agentData.deleteSealed(AGENT_ID, ref, principal);
        if (!deleted.ok) return { ok: false, error: deleted.error };
      }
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
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.result.ok ? { code: 'DENIED', message: 'denied' } : result.result.error! };
    }
    return fail('LOCAL_ACTION_NOT_FOUND', 'unknown local action');
  };
}
