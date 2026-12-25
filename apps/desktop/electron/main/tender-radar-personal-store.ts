import { containsContactData, redactContactData, type ToolResult } from '@sparkii/connectors';
import type { AgentDataPrincipal, AgentDataService } from './agent-data-service.js';
import type { RadarAccountResolution } from './tender-radar-account.js';

const NEWS_READ_MAX = 2000;

export const LOCAL_STORE_PATH = 'personal/store.json';
export const ACCOUNT_STORE_PREFIX = 'personal/accounts';
export const ACCOUNT_MIGRATION_PATH = 'personal/account-migration.json';
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const LOCAL_STATUSES = new Set(['new', 'viewed', 'ignored', 'following']);
const SYNC_STATES = new Set(['local', 'imported', 'skipped']);
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_ANNOTATION_CODEPOINTS = 20_000;
const MAX_ANNOTATION_BYTES = 80_000;
const MAX_ANNOTATION_DRAFTS = 1000;

export interface LocalNote {
  id: string; tenderId: string; anchor?: string; text: string; createdAt: string; basedOn: number;
  platformNoteId?: string;
  syncState?: 'local' | 'imported' | 'skipped';
  skipReason?: string;
  importedAt?: string;
}
export interface LocalItem {
  kind: 'private'; id: string; title: string; buyer?: string; region: string; category: string;
  budget?: number; deadline?: string; description?: string; sourceUrl?: string;
  status?: 'new' | 'viewed' | 'ignored' | 'following'; createdAt: string; updatedAt: string;
  analysisSummary?: { version?: number }; contact?: unknown; score?: unknown; attachments: unknown[]; timeline: Array<{ id: string; at: string; title: string; detail?: string }>;
}
export interface AnnotationDraft {
  annotationId?: string;
  body: string;
  updatedAt: string;
  baseRevision: number;
}
export interface LocalStore {
  manual: LocalItem[]; shared: unknown[]; overlays: Record<string, LocalNote[]>; isolatedSessions: string[];
  annotationDrafts: Record<string, AnnotationDraft>;
  privacy?: { privateModelAllowed?: boolean; personalContextAllowed?: boolean };
  privacyRevision?: number;
  privacyState?: 'active' | 'revoking';
  /** Optional view-only field; parseLocalStore never returns it and it is never written to the old bucket. */
  newsRead?: Record<string, string>;
}
/** Account bucket schema: never contains shared/privacy/isolatedSessions. */
export interface AccountStoreData {
  manual: LocalItem[];
  overlays: Record<string, LocalNote[]>;
  annotationDrafts: Record<string, AnnotationDraft>;
  newsRead: Record<string, string>;
}

const failure = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });
export const safeLocalId = (value: unknown): value is string => typeof value === 'string' && SAFE_ID.test(value) && !/^[A-Za-z]:/.test(value);
const emptyStore = (): LocalStore => ({
  manual: [], shared: [], overlays: {}, isolatedSessions: [], annotationDrafts: {},
  privacy: { privateModelAllowed: false, personalContextAllowed: false },
  privacyRevision: 0, privacyState: 'active',
});
const emptyAccountStore = (): AccountStoreData => ({ manual: [], overlays: {}, annotationDrafts: {}, newsRead: {} });
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const str = (value: unknown, max: number): string | undefined => typeof value === 'string' && value.length <= max ? value : undefined;
const stringArray = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
const scoreBands = new Set(['strong', 'follow', 'watch', 'reject', 'excluded']);
const scoreConfidence = new Set(['high', 'medium', 'low']);
const analysisTypes = new Set(['quick', 'detail', 'team']);
const analysisStatuses = new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled']);

export const isRfc3339 = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && RFC3339.test(value) && Number.isFinite(Date.parse(value));

/** Clean persisted newsRead: drop invalid entries per-key, then trim to the newest 2000 (deterministic tie-break). */
export function cleanNewsRead(raw: unknown): Record<string, string> {
  const source = object(raw);
  if (!source) return {};
  const valid = new Map<string, string>();
  for (const [id, value] of Object.entries(source)) {
    if (!safeLocalId(id) || !isRfc3339(value)) continue;
    valid.set(id, value);
  }
  if (valid.size > NEWS_READ_MAX) {
    const sorted = [...valid.entries()].sort(([idA, atA], [idB, atB]) => {
      const diff = Date.parse(atA) - Date.parse(atB);
      if (diff !== 0) return diff;
      return idA < idB ? -1 : idA > idB ? 1 : 0;
    });
    const drop = new Set(sorted.slice(0, valid.size - NEWS_READ_MAX).map(([id]) => id));
    for (const id of drop) valid.delete(id);
  }
  const output: Record<string, string> = {};
  for (const [id] of Object.entries(source)) {
    const value = valid.get(id);
    if (value !== undefined) output[id] = value;
  }
  return output;
}

/** Write-side serialization: omit newsRead entirely while empty (B1 keeps P1 exact-key assertions). */
export function serializeAccountStore(data: AccountStoreData): string {
  const newsRead = cleanNewsRead(data.newsRead);
  return JSON.stringify({
    manual: data.manual,
    overlays: data.overlays,
    annotationDrafts: data.annotationDrafts,
    ...(Object.keys(newsRead).length ? { newsRead } : {}),
  });
}

export function accountStorePath(accountKey: string): string {
  if (accountKey === 'local') return LOCAL_STORE_PATH;
  return `${ACCOUNT_STORE_PREFIX}/${encodeURIComponent(accountKey)}/store.json`;
}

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

function noteExtraFields(note: Record<string, unknown>): Partial<LocalNote> {
  const extra: Partial<LocalNote> = {};
  if (safeLocalId(note.platformNoteId)) extra.platformNoteId = note.platformNoteId;
  if (typeof note.syncState === 'string' && SYNC_STATES.has(note.syncState)) {
    extra.syncState = note.syncState as LocalNote['syncState'];
  }
  const skipReason = str(note.skipReason, 200);
  if (skipReason !== undefined) extra.skipReason = skipReason;
  const importedAt = str(note.importedAt, 64);
  if (importedAt !== undefined) extra.importedAt = importedAt;
  return extra;
}

function parseNote(input: unknown, tenderId: string): LocalNote | undefined {
  const note = object(input);
  if (!note || !safeLocalId(note.id) || note.tenderId !== tenderId || typeof note.text !== 'string' || !note.text.trim() || note.text.length > 20_000) return undefined;
  const anchor = str(note.anchor, 500);
  return {
    id: note.id, tenderId, text: note.text.trim(), createdAt: str(note.createdAt, 64) ?? '',
    basedOn: Number.isSafeInteger(note.basedOn) && (note.basedOn as number) >= 0 ? note.basedOn as number : 0,
    ...(anchor !== undefined ? { anchor } : {}),
    ...noteExtraFields(note),
  };
}

function codepointLength(value: string): number {
  return [...value].length;
}

function validateDraftBody(body: unknown): { ok: true; value: string } | { ok: false; code: string; message: string } {
  if (typeof body !== 'string') return { ok: false, code: 'INVALID_ARGS', message: '草稿正文必须是字符串' };
  if (containsContactData(body)) return { ok: false, code: 'CONTACT_DATA_DENIED', message: '批注不能包含联系人或电话' };
  const trimmed = body.trim();
  const points = codepointLength(trimmed);
  const bytes = Buffer.byteLength(trimmed, 'utf8');
  if (points > MAX_ANNOTATION_CODEPOINTS || bytes > MAX_ANNOTATION_BYTES) {
    return { ok: false, code: 'INVALID_ARGS', message: '批注正文需为 1–20000 字且不超过 80000 字节' };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validate one annotation draft. Throws an Error with `code`
 * (`INVALID_ARGS` / `CONTACT_DATA_DENIED`) when any field is invalid.
 * A trimmed-empty body is represented by `empty: true` (delete semantics).
 */
export function cleanAnnotationDraft(
  input: unknown,
  tenderId?: string,
): { empty: true } | { empty: false; draft: AnnotationDraft } {
  if (tenderId !== undefined && !safeLocalId(tenderId)) {
    throw Object.assign(new Error('invalid draft tender id'), { code: 'INVALID_ARGS' });
  }
  const raw = object(input);
  if (!raw) throw Object.assign(new Error('invalid annotation draft'), { code: 'INVALID_ARGS' });
  if (tenderId !== undefined && raw.tenderId !== undefined && raw.tenderId !== tenderId) {
    throw Object.assign(new Error('draft tender id mismatch'), { code: 'INVALID_ARGS' });
  }
  const checkedBody = validateDraftBody(raw.body);
  if (!checkedBody.ok) throw Object.assign(new Error(checkedBody.message), { code: checkedBody.code });
  if (checkedBody.value.length === 0) return { empty: true };
  if (!isRfc3339(raw.updatedAt)) throw Object.assign(new Error('invalid draft updatedAt'), { code: 'INVALID_ARGS' });
  let baseRevision = 0;
  if (raw.baseRevision !== undefined) {
    if (!Number.isSafeInteger(raw.baseRevision) || (raw.baseRevision as number) < 0) {
      throw Object.assign(new Error('invalid draft baseRevision'), { code: 'INVALID_ARGS' });
    }
    baseRevision = raw.baseRevision as number;
  }
  if (raw.annotationId !== undefined && !safeLocalId(raw.annotationId)) {
    throw Object.assign(new Error('invalid draft annotation id'), { code: 'INVALID_ARGS' });
  }
  return {
    empty: false,
    draft: {
      ...(raw.annotationId !== undefined ? { annotationId: raw.annotationId as string } : {}),
      body: checkedBody.value,
      updatedAt: raw.updatedAt as string,
      baseRevision,
    },
  };
}

/** Parse/normalize persisted drafts: invalid entries are dropped, valid ones kept (max 1000). */
export function cleanAnnotationDrafts(input: unknown): Record<string, AnnotationDraft> {
  const source = object(input);
  if (!source) return {};
  const drafts: Record<string, AnnotationDraft> = {};
  let count = 0;
  for (const [tenderId, value] of Object.entries(source)) {
    if (!safeLocalId(tenderId)) continue;
    try {
      const checked = cleanAnnotationDraft(value, tenderId);
      if (checked.empty) continue;
      drafts[tenderId] = checked.draft;
      count += 1;
      if (count >= MAX_ANNOTATION_DRAFTS) break;
    } catch {
      // Invalid draft entries are dropped and never surface through load.
    }
  }
  return drafts;
}

function parseOverlays(value: unknown): Record<string, LocalNote[]> {
  const overlays: Record<string, LocalNote[]> = {};
  const source = object(value);
  if (!source) return overlays;
  for (const [tenderId, entries] of Object.entries(source)) {
    if (!safeLocalId(tenderId) || !Array.isArray(entries)) continue;
    overlays[tenderId] = entries.flatMap((entry) => {
      const note = parseNote(entry, tenderId);
      return note ? [note] : [];
    });
  }
  return overlays;
}

function parseManual(value: unknown): LocalItem[] {
  return Array.isArray(value) ? value.flatMap((entry) => {
    const item = parseLocalItem(entry);
    return item ? [item] : [];
  }) : [];
}

function parseShared(value: unknown): unknown[] {
  return Array.isArray(value) ? value.flatMap((entry) => {
    const record = object(entry);
    if (!record || !safeLocalId(record.privateId) || !safeLocalId(record.tenderId)) return [];
    const item = parseLocalItem(record.item);
    return item ? [{ privateId: record.privateId, tenderId: record.tenderId, ...(str(record.sharedAt, 64) ? { sharedAt: record.sharedAt } : {}), item }] : [];
  }) : [];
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
  return {
    manual: parseManual(parsed.manual),
    shared: parseShared(parsed.shared),
    overlays: parseOverlays(parsed.overlays),
    isolatedSessions: parsed.isolatedSessions.filter((id): id is string => typeof id === 'string'),
    annotationDrafts: cleanAnnotationDrafts(parsed.annotationDrafts),
    privacy: {
      privateModelAllowed: privacy?.privateModelAllowed === true,
      personalContextAllowed: privacy?.personalContextAllowed === true,
    },
    privacyRevision: parsed.privacyRevision as number | undefined ?? 0,
    privacyState: parsed.privacyState === 'revoking' ? 'revoking' : 'active',
  };
}

/** Parse an account bucket: shared/privacy/isolatedSessions are never read or written. */
export function parseAccountStore(raw: unknown): AccountStoreData {
  const parsed = object(raw);
  if (!parsed) throw new Error('invalid account store');
  if (parsed.manual !== undefined && !Array.isArray(parsed.manual)) throw new Error('invalid account store');
  if (parsed.overlays !== undefined && !object(parsed.overlays)) throw new Error('invalid account store');
  return {
    manual: parsed.manual === undefined ? [] : parseManual(parsed.manual),
    overlays: parseOverlays(parsed.overlays),
    annotationDrafts: cleanAnnotationDrafts(parsed.annotationDrafts),
    newsRead: cleanNewsRead(parsed.newsRead),
  };
}

function mergeAccountStore(account: AccountStoreData, old: LocalStore): LocalStore {
  return {
    manual: account.manual,
    overlays: account.overlays,
    annotationDrafts: account.annotationDrafts,
    newsRead: account.newsRead,
    shared: old.shared,
    isolatedSessions: old.isolatedSessions,
    privacy: old.privacy ?? { privateModelAllowed: false, personalContextAllowed: false },
    privacyRevision: old.privacyRevision ?? 0,
    privacyState: old.privacyState ?? 'active',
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
    if (note.platformNoteId !== undefined && !safeLocalId(note.platformNoteId)) throw Object.assign(new Error('invalid platform note id'), { code: 'INVALID_ARGS' });
    if (note.syncState !== undefined && (typeof note.syncState !== 'string' || !SYNC_STATES.has(note.syncState))) throw Object.assign(new Error('invalid note sync state'), { code: 'INVALID_ARGS' });
    if (note.skipReason !== undefined && str(note.skipReason, 200) === undefined) throw Object.assign(new Error('invalid skip reason'), { code: 'INVALID_ARGS' });
    if (note.importedAt !== undefined && str(note.importedAt, 64) === undefined) throw Object.assign(new Error('invalid import time'), { code: 'INVALID_ARGS' });
    return {
      id: note.id, tenderId, text: note.text.trim(), createdAt: str(note.createdAt, 64) ?? new Date().toISOString(),
      basedOn: Number.isSafeInteger(note.basedOn) && (note.basedOn as number) >= 0 ? note.basedOn as number : 0,
      ...(anchor !== undefined ? { anchor } : {}),
      ...noteExtraFields(note),
    };
  });
}

export interface PersonalStoreOptions {
  resolveAccount?: () => RadarAccountResolution;
}

export function createTenderRadarPersonalStore(store: AgentDataService, options: PersonalStoreOptions = {}) {
  const resolve = (): RadarAccountResolution => options.resolveAccount?.() ?? { state: 'local', accountKey: 'local' };
  const identityFailure = (): { ok: false; result: ToolResult } => ({
    ok: false, result: failure('IDENTITY_UNCONFIRMED', '当前账号尚未确认，请联网后重试'),
  });

  const readOld = async (
    principal: AgentDataPrincipal,
    cleanupCachedTenders: boolean,
  ): Promise<{ ok: true; data: LocalStore } | { ok: false; result: ToolResult }> => {
    const result = await store.read('tender-radar', LOCAL_STORE_PATH, principal);
    if (!result.ok) {
      if (result.error.code === 'NOT_FOUND') return { ok: true, data: emptyStore() };
      return { ok: false, result: failure(result.error.code, 'local private store is unavailable') };
    }
    try {
      const parsed = JSON.parse(result.content) as Record<string, unknown>;
      const data = parseLocalStore(parsed);
      // 旧版本把平台商机写进 personal/store.json；读到就原位重写掉这个键（一次性迁移）。
      if (cleanupCachedTenders && Object.prototype.hasOwnProperty.call(parsed, 'cachedTenders')) {
        await store.mutate('tender-radar', LOCAL_STORE_PATH, principal, (current) => {
          const rec = current ? JSON.parse(current) as Record<string, unknown> : {};
          delete rec.cachedTenders;
          return JSON.stringify(rec);
        }).catch(() => undefined);
      }
      return { ok: true, data };
    } catch {
      return { ok: false, result: failure('LOCAL_STORE_INVALID', 'local private store is invalid') };
    }
  };

  const readAccount = async (
    principal: AgentDataPrincipal,
    accountKey: string,
  ): Promise<{ ok: true; data: AccountStoreData } | { ok: false; result: ToolResult }> => {
    const result = await store.read('tender-radar', accountStorePath(accountKey), principal);
    if (!result.ok) {
      if (result.error.code === 'NOT_FOUND') return { ok: true, data: emptyAccountStore() };
      return { ok: false, result: failure(result.error.code, 'account private store is unavailable') };
    }
    try {
      return { ok: true, data: parseAccountStore(JSON.parse(result.content)) };
    } catch {
      return { ok: false, result: failure('LOCAL_STORE_INVALID', 'account private store is invalid') };
    }
  };

  const read = async (principal: AgentDataPrincipal): Promise<{ ok: true; data: LocalStore } | { ok: false; result: ToolResult }> => {
    const account = resolve();
    if (account.state === 'unconfirmed') return identityFailure();
    if (account.accountKey === 'local') {
      const local = await readOld(principal, true);
      if (!local.ok) return local;
      // Merged view always carries newsRead ({} locally); the old bucket file is never written.
      return { ok: true, data: { ...local.data, newsRead: {} } };
    }
    const [accountData, oldData] = await Promise.all([
      readAccount(principal, account.accountKey),
      readOld(principal, false),
    ]);
    if (!accountData.ok) return accountData;
    if (!oldData.ok) return oldData;
    return { ok: true, data: mergeAccountStore(accountData.data, oldData.data) };
  };

  /**
   * Mutate the current account bucket (or the local bucket). For a confirmed
   * account only manual/overlays/annotationDrafts are ever written back; the
   * returned data is the read-only merged view.
   */
  const mutate = async <T>(
    principal: AgentDataPrincipal,
    mutator: (data: LocalStore) => T,
  ): Promise<{ ok: true; data: LocalStore; value: T } | { ok: false; result: ToolResult }> => {
    const account = resolve();
    if (account.state === 'unconfirmed') return identityFailure();
    if (account.accountKey === 'local') {
      let value: T;
      const result = await store.mutate('tender-radar', LOCAL_STORE_PATH, principal, (current) => {
        let data: LocalStore;
        try { data = current === undefined ? emptyStore() : parseLocalStore(JSON.parse(current)); }
        catch { throw Object.assign(new Error('invalid store'), { code: 'LOCAL_STORE_INVALID' }); }
        value = mutator(data);
        delete data.newsRead;
        return JSON.stringify(data);
      });
      if (!result.ok) return { ok: false, result: failure(result.error.code, 'local private store mutation was denied') };
      try { return { ok: true, data: parseLocalStore(JSON.parse(result.content)), value: value! }; }
      catch { return { ok: false, result: failure('LOCAL_STORE_INVALID', 'local private store is invalid') }; }
    }
    const oldBefore = await readOld(principal, false);
    if (!oldBefore.ok) return oldBefore;
    let value: T;
    const result = await store.mutate('tender-radar', accountStorePath(account.accountKey), principal, (current) => {
      let accountData: AccountStoreData;
      try { accountData = current === undefined ? emptyAccountStore() : parseAccountStore(JSON.parse(current)); }
      catch { throw Object.assign(new Error('invalid store'), { code: 'LOCAL_STORE_INVALID' }); }
      const working = mergeAccountStore(accountData, oldBefore.data);
      value = mutator(working);
      // Re-parse the account fields so mutators cannot smuggle shared/privacy into the bucket.
      const next: AccountStoreData = {
        manual: working.manual,
        overlays: working.overlays,
        annotationDrafts: working.annotationDrafts,
        newsRead: cleanNewsRead(working.newsRead),
      };
      return serializeAccountStore(next);
    });
    if (!result.ok) return { ok: false, result: failure(result.error.code, 'account private store mutation was denied') };
    try {
      const accountData = parseAccountStore(JSON.parse(result.content));
      const oldAfter = await readOld(principal, false);
      if (!oldAfter.ok) return oldAfter;
      return { ok: true, data: mergeAccountStore(accountData, oldAfter.data), value: value! };
    } catch {
      return { ok: false, result: failure('LOCAL_STORE_INVALID', 'account private store is invalid') };
    }
  };

  /** Mutate the old OS bucket only (shared/privacy/privacyRevision live only here). */
  const mutateOld = async <T>(
    principal: AgentDataPrincipal,
    mutator: (data: LocalStore) => T,
  ): Promise<{ ok: true; data: LocalStore; value: T } | { ok: false; result: ToolResult }> => {
    const account = resolve();
    if (account.state === 'unconfirmed') return identityFailure();
    let value: T;
    const result = await store.mutate('tender-radar', LOCAL_STORE_PATH, principal, (current) => {
      let data: LocalStore;
      try { data = current === undefined ? emptyStore() : parseLocalStore(JSON.parse(current)); }
      catch { throw Object.assign(new Error('invalid store'), { code: 'LOCAL_STORE_INVALID' }); }
      value = mutator(data);
      delete data.newsRead;
      return JSON.stringify(data);
    });
    if (!result.ok) return { ok: false, result: failure(result.error.code, 'local private store mutation was denied') };
    try { return { ok: true, data: parseLocalStore(JSON.parse(result.content)), value: value! }; }
    catch { return { ok: false, result: failure('LOCAL_STORE_INVALID', 'local private store is invalid') }; }
  };

  const privacyState = async (principal: AgentDataPrincipal) => {
    const account = resolve();
    if (account.state === 'unconfirmed') return identityFailure();
    const current = await readOld(principal, false);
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
    const updated = await mutateOld(principal, (data) => {
      data.privacyState = 'active';
      data.privacyRevision = (data.privacyRevision ?? 0) + 1;
    });
    return updated.ok ? { ok: true, recovered: true } : updated;
  };
  const migrationStatus = async (principal: AgentDataPrincipal): Promise<{
    ok: true; data: { needed: boolean; decidedFor?: string; decision?: string; counts: { notes: number; manual: number; drafts: number } };
  } | { ok: false; result: ToolResult }> => {
    const account = resolve();
    if (account.state === 'unconfirmed') return identityFailure();
    if (account.accountKey === 'local') return { ok: true, data: { needed: false, counts: { notes: 0, manual: 0, drafts: 0 } } };
    const oldData = await readOld(principal, false);
    if (!oldData.ok) return oldData;
    const counts = {
      notes: Object.values(oldData.data.overlays).reduce((total, notes) => total + notes.length, 0),
      manual: oldData.data.manual.length,
      drafts: Object.keys(oldData.data.annotationDrafts).length,
    };
    let decision: string | undefined;
    let decidedFor: string | undefined;
    const migration = await store.read('tender-radar', ACCOUNT_MIGRATION_PATH, principal);
    if (migration.ok) {
      try {
        const parsed = object(JSON.parse(migration.content));
        if (typeof parsed?.decidedFor === 'string') decidedFor = parsed.decidedFor;
        if (typeof parsed?.decision === 'string') decision = parsed.decision;
      } catch { /* ignore corrupt decision file */ }
    }
    const needed = decidedFor !== account.accountKey && counts.notes + counts.manual + counts.drafts > 0;
    return { ok: true, data: { needed, ...(decidedFor ? { decidedFor } : {}), ...(decision ? { decision } : {}), counts } };
  };

  const writeMigrationDecision = async (principal: AgentDataPrincipal, accountKey: string, decision: 'claim_to_account' | 'local_only' | 'empty'): Promise<{ ok: true } | { ok: false; result: ToolResult }> => {
    const now = new Date().toISOString();
    const result = await store.mutate('tender-radar', ACCOUNT_MIGRATION_PATH, principal, () => JSON.stringify({
      decidedFor: accountKey, at: now, decision, fromStoreAt: now,
    }));
    return result.ok ? { ok: true } : { ok: false, result: failure(result.error.code, 'account migration decision could not be saved') };
  };

  /** Copy old-bucket manual/overlays/annotationDrafts to the confirmed account bucket only (no network). */
  const migrationCopy = async (principal: AgentDataPrincipal): Promise<{ ok: true; data: { notes: number; manual: number; drafts: number } } | { ok: false; result: ToolResult }> => {
    const account = resolve();
    if (account.state === 'unconfirmed') return identityFailure();
    if (account.accountKey === 'local') return { ok: true, data: { notes: 0, manual: 0, drafts: 0 } };
    const oldData = await readOld(principal, false);
    if (!oldData.ok) return oldData;
    const notes = Object.values(oldData.data.overlays).reduce((total, entries) => total + entries.length, 0);
    if (notes + oldData.data.manual.length + Object.keys(oldData.data.annotationDrafts).length === 0) {
      const decision = await writeMigrationDecision(principal, account.accountKey, 'empty');
      if (!decision.ok) return decision;
      return { ok: true, data: { notes: 0, manual: 0, drafts: 0 } };
    }
    const existingAccount = await readAccount(principal, account.accountKey);
    if (!existingAccount.ok) return existingAccount;
    const mergedDraftKeys = new Set([
      ...Object.keys(existingAccount.data.annotationDrafts),
      ...Object.keys(oldData.data.annotationDrafts),
    ]);
    if (mergedDraftKeys.size > MAX_ANNOTATION_DRAFTS) {
      return {
        ok: false,
        result: failure('INVALID_ARGS', '本机与当前账号的批注草稿合计超过 1000 条上限，未执行复制'),
      };
    }
    const result = await store.mutate('tender-radar', accountStorePath(account.accountKey), principal, (current) => {
      let accountData: AccountStoreData;
      try { accountData = current === undefined ? emptyAccountStore() : parseAccountStore(JSON.parse(current)); }
      catch { throw Object.assign(new Error('invalid store'), { code: 'LOCAL_STORE_INVALID' }); }
      // Copy old entries without overwriting account entries that already exist.
      const manualIds = new Set(accountData.manual.map((item) => item.id));
      const mergedManual = [...accountData.manual, ...oldData.data.manual.filter((item) => !manualIds.has(item.id))];
      const mergedOverlays: Record<string, LocalNote[]> = { ...accountData.overlays };
      for (const [tenderId, entries] of Object.entries(oldData.data.overlays)) {
        const existing = mergedOverlays[tenderId] ?? [];
        const seen = new Set(existing.map((note) => note.id));
        mergedOverlays[tenderId] = [...existing, ...entries.filter((note) => !seen.has(note.id))];
      }
      // Account drafts take priority; never silently drop existing account drafts on merge.
      const mergedDrafts: Record<string, AnnotationDraft> = { ...accountData.annotationDrafts };
      for (const [tenderId, draft] of Object.entries(oldData.data.annotationDrafts)) {
        if (Object.prototype.hasOwnProperty.call(mergedDrafts, tenderId)) continue;
        if (Object.keys(mergedDrafts).length >= MAX_ANNOTATION_DRAFTS) break;
        mergedDrafts[tenderId] = draft;
      }
      const next: AccountStoreData = {
        manual: mergedManual, overlays: mergedOverlays, annotationDrafts: mergedDrafts,
        newsRead: cleanNewsRead(accountData.newsRead),
      };
      return serializeAccountStore(next);
    });
    if (!result.ok) return { ok: false, result: failure(result.error.code, 'local data could not be copied to the account bucket') };
    const decision = await writeMigrationDecision(principal, account.accountKey, 'claim_to_account');
    if (!decision.ok) return decision;
    return {
      ok: true,
      data: { notes, manual: oldData.data.manual.length, drafts: Object.keys(oldData.data.annotationDrafts).length },
    };
  };

  const migrationLocalOnly = async (principal: AgentDataPrincipal): Promise<{ ok: true } | { ok: false; result: ToolResult }> => {
    const account = resolve();
    if (account.state === 'unconfirmed') return identityFailure();
    if (account.accountKey === 'local') return { ok: true };
    return writeMigrationDecision(principal, account.accountKey, 'local_only');
  };

  return { read, mutate, mutateOld, readOld, readAccount, privacyState, recoverPrivacy, migrationStatus, migrationCopy, migrationLocalOnly, resolveAccount: resolve };
}

export type TenderRadarPersonalStore = ReturnType<typeof createTenderRadarPersonalStore>;
