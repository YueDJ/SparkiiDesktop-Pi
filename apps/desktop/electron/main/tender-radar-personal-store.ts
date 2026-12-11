import { containsContactData, redactContactData, type ToolResult } from '@sparkii/connectors';
import type { AgentDataPrincipal, AgentDataService } from './agent-data-service.js';

const STORE_PATH = 'personal/store.json';
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const LOCAL_STATUSES = new Set(['new', 'viewed', 'ignored', 'following']);

export interface LocalNote { id: string; tenderId: string; anchor?: string; text: string; createdAt: string; basedOn: number }
export interface LocalItem {
  kind: 'private'; id: string; title: string; buyer?: string; region: string; category: string;
  budget?: number; deadline?: string; description?: string; sourceUrl?: string;
  status?: 'new' | 'viewed' | 'ignored' | 'following'; createdAt: string; updatedAt: string;
  analysisSummary?: { version?: number }; contact?: unknown; score?: unknown; attachments: unknown[]; timeline: Array<{ id: string; at: string; title: string; detail?: string }>;
}
export interface LocalStore {
  manual: LocalItem[]; shared: unknown[]; overlays: Record<string, LocalNote[]>; isolatedSessions: string[];
  privacy?: { privateModelAllowed?: boolean; personalContextAllowed?: boolean };
  privacyRevision?: number;
  privacyState?: 'active' | 'revoking';
}

const failure = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });
export const safeLocalId = (value: unknown): value is string => typeof value === 'string' && SAFE_ID.test(value) && !/^[A-Za-z]:/.test(value);
const emptyStore = (): LocalStore => ({
  manual: [], shared: [], overlays: {}, isolatedSessions: [],
  privacy: { privateModelAllowed: false, personalContextAllowed: false },
  privacyRevision: 0, privacyState: 'active',
});
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const str = (value: unknown, max: number): string | undefined => typeof value === 'string' && value.length <= max ? value : undefined;
const stringArray = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
const scoreBands = new Set(['strong', 'follow', 'watch', 'reject', 'excluded']);
const scoreConfidence = new Set(['high', 'medium', 'low']);
const analysisTypes = new Set(['quick', 'detail', 'team']);
const analysisStatuses = new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled']);

function cleanScore(input: unknown): Record<string, unknown> | undefined {
  const value = object(input);
  if (!value || typeof value.total !== 'number' || !Number.isFinite(value.total)) return undefined;
  const dimensions = Array.isArray(value.dimensions) ? value.dimensions.flatMap((entry) => {
    const dimension = object(entry);
    if (!dimension || typeof dimension.key !== 'string' || typeof dimension.score !== 'number' || !Number.isFinite(dimension.score)
      || typeof dimension.max !== 'number' || !Number.isFinite(dimension.max) || typeof dimension.reason !== 'string') return [];
    return [{ key: dimension.key, score: dimension.score, max: dimension.max, reason: dimension.reason, evidence: stringArray(dimension.evidence) }];
  }) : [];
  return {
    type: value.type === 'quick' || value.type === 'detail' ? value.type : 'quick',
    total: value.total,
    band: typeof value.band === 'string' && scoreBands.has(value.band) ? value.band : 'watch',
    confidence: typeof value.confidence === 'string' && scoreConfidence.has(value.confidence) ? value.confidence : 'low',
    dimensions,
    reasons: stringArray(value.reasons), risks: stringArray(value.risks), blockers: stringArray(value.blockers),
    rubricVersion: str(value.rubricVersion, 120) ?? '', modelVersion: str(value.modelVersion, 120) ?? '',
  };
}

function cleanAnalysisSummary(input: unknown): LocalItem['analysisSummary'] | undefined {
  const value = object(input);
  if (!value) return undefined;
  const version = Number.isSafeInteger(value.version) && (value.version as number) >= 0 ? value.version as number : undefined;
  const analysisId = safeLocalId(value.analysisId) ? value.analysisId : undefined;
  if (version === undefined && analysisId === undefined) return undefined;
  return {
    ...(analysisId ? { analysisId } : {}),
    ...(typeof value.type === 'string' && analysisTypes.has(value.type) ? { type: value.type as 'quick' | 'detail' | 'team' } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(typeof value.status === 'string' && analysisStatuses.has(value.status) ? { status: value.status as 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' } : {}),
    ...(str(value.createdAt, 64) ? { createdAt: value.createdAt } : {}),
  };
}

function parseLocalItem(input: unknown): LocalItem | undefined {
  try {
    const item = cleanItem(input);
    const score = cleanScore(item.score);
    const analysisSummary = cleanAnalysisSummary(item.analysisSummary);
    return {
      ...item, attachments: item.attachments.filter((entry) => {
        const file = object(entry);
        return file && safeLocalId(file.id) && typeof file.name === 'string' && typeof file.size === 'number';
      }),
      timeline: item.timeline.filter((entry) => {
        const event = object(entry);
        return event && safeLocalId(event.id) && typeof event.at === 'string' && typeof event.title === 'string';
      }),
      ...(score ? { score } : {}), ...(analysisSummary ? { analysisSummary } : {}),
    };
  } catch { return undefined; }
}

function parseNote(input: unknown, tenderId: string): LocalNote | undefined {
  const note = object(input);
  if (!note || !safeLocalId(note.id) || note.tenderId !== tenderId || typeof note.text !== 'string' || !note.text.trim() || note.text.length > 20_000) return undefined;
  const anchor = str(note.anchor, 500);
  return {
    id: note.id, tenderId, text: note.text.trim(), createdAt: str(note.createdAt, 64) ?? '',
    basedOn: Number.isSafeInteger(note.basedOn) && (note.basedOn as number) >= 0 ? note.basedOn as number : 0,
    ...(anchor !== undefined ? { anchor } : {}),
  };
}

export function parseLocalStore(raw: unknown): LocalStore {
  const parsed = object(raw);
  if (!parsed || !Array.isArray(parsed.manual) || !Array.isArray(parsed.isolatedSessions)
    || !parsed.overlays || typeof parsed.overlays !== 'object' || Array.isArray(parsed.overlays)) throw new Error('invalid store');
  if (parsed.privacy !== undefined) {
    const privacy = object(parsed.privacy);
    if (!privacy || (privacy.privateModelAllowed !== undefined && typeof privacy.privateModelAllowed !== 'boolean')
      || (privacy.personalContextAllowed !== undefined && typeof privacy.personalContextAllowed !== 'boolean')) throw new Error('invalid privacy state');
  }
  if (parsed.privacyRevision !== undefined && (!Number.isSafeInteger(parsed.privacyRevision) || (parsed.privacyRevision as number) < 0)) throw new Error('invalid privacy revision');
  if (parsed.privacyState !== undefined && parsed.privacyState !== 'active' && parsed.privacyState !== 'revoking') throw new Error('invalid privacy state');
  const privacy = object(parsed.privacy);
  const overlays: Record<string, LocalNote[]> = {};
  for (const [tenderId, value] of Object.entries(parsed.overlays)) {
    if (!safeLocalId(tenderId) || !Array.isArray(value)) continue;
    overlays[tenderId] = value.flatMap((entry) => {
      const note = parseNote(entry, tenderId);
      return note ? [note] : [];
    });
  }
  const shared = Array.isArray(parsed.shared) ? parsed.shared.flatMap((entry) => {
    const record = object(entry);
    if (!record || !safeLocalId(record.privateId) || !safeLocalId(record.tenderId)) return [];
    const item = parseLocalItem(record.item);
    return item ? [{ privateId: record.privateId, tenderId: record.tenderId, ...(str(record.sharedAt, 64) ? { sharedAt: record.sharedAt } : {}), item }] : [];
  }) : [];
  return {
    manual: parsed.manual.flatMap((entry) => {
      const item = parseLocalItem(entry);
      return item ? [item] : [];
    }),
    shared,
    overlays,
    isolatedSessions: parsed.isolatedSessions.filter((id): id is string => typeof id === 'string'),
    privacy: {
      privateModelAllowed: privacy?.privateModelAllowed === true,
      personalContextAllowed: privacy?.personalContextAllowed === true,
    },
    privacyRevision: parsed.privacyRevision as number | undefined ?? 0,
    privacyState: parsed.privacyState === 'revoking' ? 'revoking' : 'active',
  };
}

export function cleanItem(input: unknown): LocalItem {
  const value = object(input);
  if (!value || value.kind !== 'private' || !safeLocalId(value.id)) throw Object.assign(new Error('invalid local item'), { code: 'INVALID_ARGS' });
  const title = str(value.title, 300);
  if (!title?.trim()) throw Object.assign(new Error('title is required'), { code: 'INVALID_ARGS' });
  const region = str(value.region, 120) ?? '待确认';
  const category = str(value.category, 120);
  if (!category) throw Object.assign(new Error('category is required'), { code: 'INVALID_ARGS' });
  const budget = value.budget;
  if (budget !== undefined && (typeof budget !== 'number' || !Number.isFinite(budget) || budget < 0)) throw Object.assign(new Error('invalid budget'), { code: 'INVALID_ARGS' });
  const deadline = str(value.deadline, 10);
  if (deadline && !/^20\d{2}-\d{2}-\d{2}$/.test(deadline)) throw Object.assign(new Error('invalid deadline'), { code: 'INVALID_ARGS' });
  const sourceUrl = str(value.sourceUrl, 2048);
  if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) throw Object.assign(new Error('invalid source url'), { code: 'INVALID_ARGS' });
  const cleanText = (item: unknown, max: number): string | undefined => {
    const text = str(item, max);
    if (text === undefined) return undefined;
    if (containsContactData(text)) throw Object.assign(new Error('contact data is not allowed'), { code: 'CONTACT_DATA_DENIED' });
    return redactContactData(text);
  };
  const attachments = Array.isArray(value.attachments) ? value.attachments.slice(0, 100).map((entry) => {
    const file = object(entry);
    if (!file || !safeLocalId(file.id) || typeof file.name !== 'string' || file.name.length > 255 || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0 || file.size > 6 * 1024 * 1024) throw Object.assign(new Error('invalid attachment'), { code: 'INVALID_ARGS' });
    const storagePath = str(file.storagePath, 1024);
    const expectedPath = `personal/attachments/${encodeURIComponent(String(value.id))}/${encodeURIComponent(String(file.id))}.bin`;
    if (storagePath && storagePath !== expectedPath) throw Object.assign(new Error('invalid attachment path'), { code: 'INVALID_ARGS' });
    return { id: file.id, name: file.name, size: file.size, ...(str(file.type, 120) ? { type: file.type } : {}), ...(storagePath ? { storagePath } : {}) };
  }) : [];
  const timeline = Array.isArray(value.timeline) ? value.timeline.slice(-1000).map((entry) => {
    const event = object(entry);
    if (!event || !safeLocalId(event.id) || typeof event.at !== 'string' || typeof event.title !== 'string' || event.title.length > 300) throw Object.assign(new Error('invalid timeline'), { code: 'INVALID_ARGS' });
    const detail = str(event.detail, 1000);
    return { id: event.id, at: event.at, title: event.title, ...(detail !== undefined ? { detail } : {}) };
  }) : [];
  const status = value.status === undefined ? undefined : value.status;
  if (status !== undefined && (typeof status !== 'string' || !LOCAL_STATUSES.has(status))) throw Object.assign(new Error('invalid status'), { code: 'INVALID_ARGS' });
  let contact: LocalItem['contact'];
  if (value.contact !== undefined) {
    const stored = object(value.contact);
    if (!stored) throw Object.assign(new Error('invalid contact reference'), { code: 'INVALID_ARGS' });
    const refs: Record<string, { ref: string }> = {};
    for (const key of ['name', 'phone'] as const) {
      const entry = stored[key];
      if (entry === undefined) continue;
      const ref = object(entry)?.ref;
      if (!safeLocalId(ref)) throw Object.assign(new Error('invalid contact reference'), { code: 'INVALID_ARGS' });
      refs[key] = { ref };
    }
    contact = refs;
  }
  const score = cleanScore(value.score);
  const analysisSummary = cleanAnalysisSummary(value.analysisSummary);
  return {
    kind: 'private', id: value.id, title: redactContactData(title.trim()), buyer: cleanText(value.buyer, 300),
    region: redactContactData(region), category: redactContactData(category), budget: budget as number | undefined,
    deadline, description: cleanText(value.description, 20_000), sourceUrl,
    status: status as LocalItem['status'], createdAt: str(value.createdAt, 64) ?? new Date().toISOString(),
    updatedAt: str(value.updatedAt, 64) ?? new Date().toISOString(), attachments, timeline,
    ...(contact !== undefined ? { contact } : {}),
    ...(score ? { score } : {}), ...(analysisSummary ? { analysisSummary } : {}),
  };
}

export function cleanNotes(input: unknown, tenderId: string): LocalNote[] {
  if (!Array.isArray(input) || input.length > 1000) throw Object.assign(new Error('invalid notes'), { code: 'INVALID_ARGS' });
  return input.map((entry) => {
    const note = object(entry);
    if (!note || !safeLocalId(note.id) || note.tenderId !== tenderId || typeof note.text !== 'string' || !note.text.trim() || note.text.length > 20_000 || containsContactData(note.text)) {
      throw Object.assign(new Error('invalid personal note'), { code: 'CONTACT_DATA_DENIED' });
    }
    const anchor = str(note.anchor, 500);
    if (anchor !== undefined && containsContactData(anchor)) throw Object.assign(new Error('invalid note anchor'), { code: 'CONTACT_DATA_DENIED' });
    return {
      id: note.id, tenderId, text: note.text.trim(), createdAt: str(note.createdAt, 64) ?? new Date().toISOString(),
      basedOn: Number.isSafeInteger(note.basedOn) && (note.basedOn as number) >= 0 ? note.basedOn as number : 0,
      ...(anchor !== undefined ? { anchor } : {}),
    };
  });
}

export function createTenderRadarPersonalStore(store: AgentDataService) {
  const read = async (principal: AgentDataPrincipal): Promise<{ ok: true; data: LocalStore } | { ok: false; result: ToolResult }> => {
    const result = await store.read('tender-radar', STORE_PATH, principal);
    if (!result.ok) {
      if (result.error.code === 'NOT_FOUND') return { ok: true, data: emptyStore() };
      return { ok: false, result: failure(result.error.code, 'local private store is unavailable') };
    }
    try {
      const parsed = JSON.parse(result.content) as Record<string, unknown>;
      const data = parseLocalStore(JSON.parse(result.content));
      // 旧版本把平台商机写进 personal/store.json；读到就原位重写掉这个键（一次性迁移）。
      if (Object.prototype.hasOwnProperty.call(parsed, 'cachedTenders')) {
        await store.mutate('tender-radar', STORE_PATH, principal, (current) => {
          const rec = current ? JSON.parse(current) as Record<string, unknown> : {};
          delete rec.cachedTenders;
          return JSON.stringify(rec);
        }).catch(() => undefined);
      }
      return { ok: true, data };
    }
    catch { return { ok: false, result: failure('LOCAL_STORE_INVALID', 'local private store is invalid') }; }
  };
  const mutate = async <T>(
    principal: AgentDataPrincipal,
    mutator: (data: LocalStore) => T,
  ): Promise<{ ok: true; data: LocalStore; value: T } | { ok: false; result: ToolResult }> => {
    let value: T;
    const result = await store.mutate('tender-radar', STORE_PATH, principal, (current) => {
      let data: LocalStore;
      try { data = current === undefined ? emptyStore() : parseLocalStore(JSON.parse(current)); }
      catch { throw Object.assign(new Error('invalid store'), { code: 'LOCAL_STORE_INVALID' }); }
      value = mutator(data);
      return JSON.stringify(data);
    });
    if (!result.ok) return { ok: false, result: failure(result.error.code, 'local private store mutation was denied') };
    try { return { ok: true, data: parseLocalStore(JSON.parse(result.content)), value: value! }; }
    catch { return { ok: false, result: failure('LOCAL_STORE_INVALID', 'local private store is invalid') }; }
  };
  const privacyState = async (principal: AgentDataPrincipal) => {
    const current = await read(principal);
    if (!current.ok) return current;
    return {
      ok: true as const,
      privacy: current.data.privacy ?? { privateModelAllowed: false, personalContextAllowed: false },
      revision: current.data.privacyRevision ?? 0,
      state: current.data.privacyState ?? 'active',
    };
  };
  const recoverPrivacy = async (principal: AgentDataPrincipal): Promise<{ ok: true; recovered: boolean } | { ok: false; result: ToolResult }> => {
    const current = await privacyState(principal);
    if (!current.ok) return current;
    if (current.state !== 'revoking') return { ok: true, recovered: false };
    const updated = await mutate(principal, (data) => {
      data.privacyState = 'active';
      data.privacyRevision = (data.privacyRevision ?? 0) + 1;
    });
    return updated.ok ? { ok: true, recovered: true } : updated;
  };
  return { read, mutate, privacyState, recoverPrivacy };
}

export type TenderRadarPersonalStore = ReturnType<typeof createTenderRadarPersonalStore>;
