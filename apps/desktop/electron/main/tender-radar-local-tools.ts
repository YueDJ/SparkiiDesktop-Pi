import { randomUUID } from 'node:crypto';
import { containsContactData, redactContactData, type ToolResult } from '@sparkii/connectors';
import type { AgentDataPrincipal, AgentDataService, AgentDataSessionRegistry } from './agent-data-service.js';
import { createTenderRadarPersonalStore, safeLocalId } from './tender-radar-personal-store.js';
import { sanitizeViewSnapshot, type TenderRadarViewSnapshots } from './tender-radar-view-snapshot.js';
import type { RadarAccountResolution } from './tender-radar-account.js';

const LOCAL_STATUSES = new Set(['new', 'viewed', 'ignored', 'following']);
const failure = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });
const text = (value: unknown, max: number): string | undefined => typeof value === 'string' && value.length <= max ? value : undefined;

export function createTenderRadarLocalExecutor(
  store: AgentDataService,
  sessions: AgentDataSessionRegistry,
  snapshots: TenderRadarViewSnapshots,
  options: { resolveAccount?: () => RadarAccountResolution } = {},
) {
  const personal = createTenderRadarPersonalStore(store, options);
  const principal = (owner: string): AgentDataPrincipal | undefined => owner.startsWith('session:')
    ? sessions.principalForSession(owner.slice('session:'.length))
    : undefined;

  return async (toolName: string, args: Record<string, unknown>, owner: string): Promise<ToolResult | undefined> => {
    if (toolName === 'radar.view.get') {
      const viewer = principal(owner);
      if (!viewer) return failure('PRINCIPAL_DENIED', 'local tools require a registered desktop session');
      const current = await personal.read(viewer);
      if (!current.ok) return current.result;
      const flags = {
        privateModelAllowed: current.data.privacy?.privateModelAllowed === true,
        personalContextAllowed: current.data.privacy?.personalContextAllowed === true,
      };
      const entry = snapshots.get(owner);
      // Absence is a *successful* read of the screen state: the connector read path
      // flattens error codes to CONNECTOR_DENIED, so a code could never reach the model.
      if (!entry) return { ok: true, data: { available: false, reason: 'surface-not-open', hint: 'the radar surface is not open in this session; say you could not see the screen' } };
      // Main decides what is private: the renderer's `private` flag is a hint, not
      // authority. Local manual opportunities are the only independent source.
      const privateIds = new Set(current.data.manual.map((item) => item.id));
      const snapshot = sanitizeViewSnapshot(entry.snapshot, flags, { revision: entry.revision, capturedAt: entry.capturedAt }, privateIds);
      if (!snapshot) return { ok: true, data: { available: false, reason: 'invalid-snapshot', hint: 'say you could not see the screen' } };
      return { ok: true, data: snapshot };
    }
    if (!['personal.notes.get', 'personal.notes.save', 'personal.manual.update', 'personal.followup'].includes(toolName)) return undefined;
    const trusted = principal(owner);
    if (!trusted) return failure('PRINCIPAL_DENIED', 'local tools require a registered desktop session');
    const targetId = args.targetTenderId;
    if (!safeLocalId(targetId)) return failure('INVALID_ARGS', 'targetId must be a safe local id');

    if (toolName === 'personal.notes.get') {
      const current = await personal.read(trusted);
      if (!current.ok) return current.result;
      if (current.data.privacy?.personalContextAllowed !== true) return failure('PRIVACY_DENIED', 'personal context is disabled for this desktop user');
      const notes = (current.data.overlays[targetId] ?? []).filter((note) => note && safeLocalId(note.id) && typeof note.text === 'string');
      return { ok: true, data: { targetId, notes: notes.map((note) => ({ ...note, text: redactContactData(note.text) })) } };
    }

    if (toolName === 'personal.notes.save') {
      const input = text(args.text, 20_000);
      if (!input?.trim() || containsContactData(input)) return failure('CONTACT_DATA_DENIED', 'personal notes cannot contain contact details');
      const anchor = text(args.anchor, 500);
      if (anchor !== undefined && containsContactData(anchor)) return failure('CONTACT_DATA_DENIED', 'note anchors cannot contain contact details');
      const saved = await personal.mutate(trusted, (data) => {
        if (data.privacy?.personalContextAllowed !== true) throw Object.assign(new Error('personal context is disabled'), { code: 'PRIVACY_DENIED' });
        const existing = Array.isArray(data.overlays[targetId]) ? data.overlays[targetId] : [];
        const now = new Date().toISOString();
        let note;
        if (args.noteId !== undefined) {
          if (!safeLocalId(args.noteId) || !existing.some((entry) => entry.id === args.noteId)) throw Object.assign(new Error('personal note does not exist'), { code: 'NOT_FOUND' });
          note = { ...existing.find((entry) => entry.id === args.noteId)!, text: input.trim(), ...(anchor !== undefined ? { anchor } : {}), createdAt: now };
        } else {
          const item = data.manual.find((entry) => entry.id === targetId);
          note = { id: `note-${randomUUID()}`, tenderId: targetId, text: input.trim(), ...(anchor !== undefined ? { anchor } : {}), createdAt: now, basedOn: item?.analysisSummary?.version ?? 0 };
        }
        data.overlays[targetId] = args.noteId === undefined ? [...existing, note] : existing.map((entry) => entry.id === note.id ? note : entry);
        return note;
      });
      return saved.ok ? { ok: true, data: { id: saved.value.id, tenderId: targetId, saved: true } } : saved.result;
    }

    if (toolName === 'personal.followup') {
      if (typeof args.status !== 'string' || !LOCAL_STATUSES.has(args.status)) return failure('INVALID_ARGS', 'invalid local follow-up status');
      const saved = await personal.mutate(trusted, (data) => {
        if (data.privacy?.privateModelAllowed !== true) throw Object.assign(new Error('private model access is disabled'), { code: 'PRIVACY_DENIED' });
        const item = data.manual.find((entry) => entry.id === targetId);
        if (!item) throw Object.assign(new Error('private local opportunity does not exist'), { code: 'NOT_FOUND' });
        const now = new Date().toISOString();
        item.status = args.status as NonNullable<typeof item.status>; item.updatedAt = now;
        item.timeline = [...item.timeline, { id: `status-${randomUUID()}`, at: now, title: '本地状态更新', detail: String(args.status) }];
        return { id: item.id, status: item.status, updatedAt: now };
      });
      return saved.ok ? { ok: true, data: saved.value } : saved.result;
    }

    const saved = await personal.mutate(trusted, (data) => {
      if (data.privacy?.privateModelAllowed !== true) throw Object.assign(new Error('private model access is disabled'), { code: 'PRIVACY_DENIED' });
      const item = data.manual.find((entry) => entry.id === targetId);
      if (!item) throw Object.assign(new Error('private local opportunity does not exist'), { code: 'NOT_FOUND' });
      for (const field of ['title', 'buyer', 'region', 'category', 'budget', 'deadline', 'description', 'sourceUrl'] as const) {
        const value = args[field];
        if (value === undefined) continue;
        if (field === 'budget') {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw Object.assign(new Error('budget must be a non-negative number'), { code: 'INVALID_ARGS' });
          item.budget = value;
        } else {
          if (typeof value !== 'string') throw Object.assign(new Error(`${field} must be a string`), { code: 'INVALID_ARGS' });
          if (containsContactData(value)) throw Object.assign(new Error(`${field} cannot contain contact details`), { code: 'CONTACT_DATA_DENIED' });
          if (field === 'title' && !value.trim()) throw Object.assign(new Error('title cannot be empty'), { code: 'INVALID_ARGS' });
          if (field === 'deadline' && value && !/^20\d{2}-\d{2}-\d{2}$/.test(value)) throw Object.assign(new Error('deadline must use YYYY-MM-DD'), { code: 'INVALID_ARGS' });
          if (field === 'sourceUrl' && value && !/^https?:\/\//i.test(value)) throw Object.assign(new Error('sourceUrl must use http/https'), { code: 'INVALID_ARGS' });
          if (field === 'description' || field === 'sourceUrl' || field === 'buyer') item[field] = value || undefined;
          else item[field] = value;
        }
      }
      item.updatedAt = new Date().toISOString();
      return { id: item.id, title: item.title, status: item.status, updatedAt: item.updatedAt };
    });
    return saved.ok ? { ok: true, data: saved.value } : saved.result;
  };
}
