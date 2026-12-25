import { containsContactData, type AnnotationDraft, type LocalFollowUpStatus, type PersonalStoreData, type PersonalNote, type PrivateOpportunity, type SealedContact } from './model.js';
import type { Tender, TenderAttachmentParseFailureReason, TenderAttachmentParseStatus, TenderScore } from '@sparkii/connectors';

export interface DataResult<T = unknown> { ok: boolean; content?: string; data?: T; value?: T; error?: string | { code: string; message: string }; status?: number }
export interface LocalDataApi {
  agentDataRead?(agentId: string, path: string): Promise<DataResult>;
  agentDataWrite?(agentId: string, path: string, content: string): Promise<DataResult>;
  agentDataList?(agentId: string, path: string): Promise<DataResult>;
  agentDataDelete?(agentId: string, path: string): Promise<DataResult>;
  agentDataSeal?(agentId: string, value: string): Promise<{ ok: boolean; ref?: string; error?: string | { message: string } }>;
  agentDataUnseal?(agentId: string, ref: string): Promise<DataResult<string>>;
  agentDataDeleteSealed?(agentId: string, ref: string): Promise<DataResult>;
  connectorLocalAction?(service: string, action: string, args?: Record<string, unknown>): Promise<DataResult>;
}
export function localApi(): LocalDataApi {
  return ((window as unknown as { sparkii?: LocalDataApi }).sparkii ?? {});
}
const empty = (): PersonalStoreData => ({ manual: [], shared: [], overlays: {}, annotationDrafts: {}, isolatedSessions: [], newsRead: {} });
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function errorOf(result: DataResult): string { return typeof result.error === 'string' ? result.error : result.error?.message ?? '本地数据操作失败'; }
function contactRefs(contact?: SealedContact): string[] { return [contact?.name?.ref, contact?.phone?.ref].filter((ref): ref is string => Boolean(ref)); }
function valueOf<T>(result: DataResult): T {
  if (typeof result.content === 'string') return JSON.parse(result.content) as T;
  return (result.data ?? result.value) as T;
}
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const safeId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value) && !/^[A-Za-z]:/.test(value);
const text = (value: unknown, max = 20_000): value is string => typeof value === 'string' && value.length <= max;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const bands = new Set(['strong', 'follow', 'watch', 'reject', 'excluded']);
const statuses = new Set(['new', 'viewed', 'ignored', 'following']);
const syncStates = new Set(['local', 'imported', 'skipped']);
const parseStatuses = new Set<TenderAttachmentParseStatus>(['pending', 'parsing', 'parsed', 'failed', 'no_text_layer']);
const parseFailureReasons = new Set<TenderAttachmentParseFailureReason>(['timeout', 'unsupported', 'download_failed', 'corrupt', 'no_text_layer']);
const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const validTimestamp = (value: unknown): value is string => typeof value === 'string' && value.length <= 64 && rfc3339.test(value) && Number.isFinite(Date.parse(value));
function normalizeNewsRead(value: unknown): Record<string, string> {
  const raw = record(value);
  if (!raw) return {};
  const valid = new Map<string, string>();
  for (const [id, readAt] of Object.entries(raw)) {
    if (safeId(id) && validTimestamp(readAt)) valid.set(id, readAt);
  }
  if (valid.size > 2000) {
    const sorted = [...valid.entries()].sort(([idA, atA], [idB, atB]) => {
      const diff = Date.parse(atA) - Date.parse(atB);
      if (diff !== 0) return diff;
      return idA < idB ? -1 : idA > idB ? 1 : 0;
    });
    for (const [id] of sorted.slice(0, valid.size - 2000)) valid.delete(id);
  }
  const output: Record<string, string> = {};
  for (const [id, readAt] of valid) output[id] = readAt;
  return output;
}
function normalizeDrafts(value: unknown): Record<string, AnnotationDraft> {
  const raw = record(value);
  if (!raw) return {};
  const drafts: Record<string, AnnotationDraft> = {};
  let count = 0;
  for (const [tenderId, entry] of Object.entries(raw)) {
    if (!safeId(tenderId)) continue;
    const draft = record(entry);
    if (!draft || typeof draft.body !== 'string' || containsContactData(draft.body)) continue;
    const body = draft.body.trim();
    if (!body || [...body].length > 20_000 || new TextEncoder().encode(body).length > 80_000) continue;
    if (!validTimestamp(draft.updatedAt)) continue;
    if (draft.baseRevision !== undefined && (!Number.isSafeInteger(draft.baseRevision) || (draft.baseRevision as number) < 0)) continue;
    if (draft.annotationId !== undefined && !safeId(draft.annotationId)) continue;
    drafts[tenderId] = {
      ...(draft.annotationId !== undefined ? { annotationId: draft.annotationId as string } : {}),
      body,
      updatedAt: draft.updatedAt,
      baseRevision: typeof draft.baseRevision === 'number' ? draft.baseRevision : 0,
    };
    count += 1;
    if (count >= 1000) break;
  }
  return drafts;
}
function normalizeScore(value: unknown): TenderScore | undefined {
  const score = record(value);
  if (!score || !finite(score.total)) return undefined;
  return {
    type: score.type === 'detail' ? 'detail' : 'quick', total: score.total,
    band: typeof score.band === 'string' && bands.has(score.band) ? score.band as TenderScore['band'] : 'watch',
    confidence: score.confidence === 'high' || score.confidence === 'medium' ? score.confidence : 'low',
    dimensions: Array.isArray(score.dimensions) ? score.dimensions.flatMap((entry) => {
      const item = record(entry);
      return item && text(item.key, 200) && finite(item.score) && finite(item.max) && text(item.reason)
        ? [{ key: item.key, score: item.score, max: item.max, reason: item.reason, evidence: Array.isArray(item.evidence) ? item.evidence.filter((part): part is string => typeof part === 'string') : [] }] : [];
    }) : [],
    reasons: Array.isArray(score.reasons) ? score.reasons.filter((part): part is string => typeof part === 'string') : [],
    risks: Array.isArray(score.risks) ? score.risks.filter((part): part is string => typeof part === 'string') : [],
    blockers: Array.isArray(score.blockers) ? score.blockers.filter((part): part is string => typeof part === 'string') : [],
    rubricVersion: text(score.rubricVersion, 120) ? score.rubricVersion : '', modelVersion: text(score.modelVersion, 120) ? score.modelVersion : '',
  };
}
function normalizePrivate(value: unknown): PrivateOpportunity | undefined {
  const item = record(value);
  if (!item || item.kind !== 'private' || !safeId(item.id) || !text(item.title, 300) || !item.title.trim()
    || !text(item.category, 120) || !text(item.createdAt, 64) || !text(item.updatedAt, 64)
    || !Array.isArray(item.attachments) || !Array.isArray(item.timeline)) return undefined;
  const attachments = item.attachments.flatMap((entry) => {
    const file = record(entry);
    return file && safeId(file.id) && text(file.name, 255) && finite(file.size) && file.size >= 0 && file.size <= 6 * 1024 * 1024
      ? [{ id: file.id, name: file.name, size: file.size, ...(text(file.type, 120) ? { type: file.type } : {}), ...(text(file.storagePath, 1024) ? { storagePath: file.storagePath } : {}) }] : [];
  });
  const timeline = item.timeline.flatMap((entry) => {
    const event = record(entry);
    return event && safeId(event.id) && text(event.at, 64) && text(event.title, 300)
      ? [{ id: event.id, at: event.at, title: event.title, ...(text(event.detail, 1000) ? { detail: event.detail } : {}) }] : [];
  });
  if (attachments.length !== item.attachments.length || timeline.length !== item.timeline.length) return undefined;
  const contact = record(item.contact);
  const sealed: SealedContact = {};
  for (const key of ['name', 'phone'] as const) {
    const entry = record(contact?.[key]);
    if (entry && safeId(entry.ref)) sealed[key] = { ref: entry.ref };
  }
  const score = normalizeScore(item.score);
  return {
    kind: 'private', id: item.id, title: item.title, category: item.category, createdAt: item.createdAt, updatedAt: item.updatedAt,
    ...(text(item.buyer, 300) ? { buyer: item.buyer } : {}), ...(text(item.region, 120) ? { region: item.region } : {}),
    ...(finite(item.budget) && item.budget >= 0 ? { budget: item.budget } : {}), ...(text(item.deadline, 10) ? { deadline: item.deadline } : {}),
    ...(text(item.description) ? { description: item.description } : {}), ...(text(item.sourceUrl, 2048) ? { sourceUrl: item.sourceUrl } : {}),
    ...(typeof item.status === 'string' && statuses.has(item.status) ? { status: item.status as LocalFollowUpStatus } : {}),
    ...(score ? { score } : {}), ...(contact ? { contact: sealed } : {}), attachments, timeline,
  };
}
export function normalizeTender(value: unknown): Tender | undefined {
  const item = record(value);
  if (!item || !safeId(item.id) || !text(item.title, 1000) || !text(item.buyer, 1000) || !text(item.region, 500)
    || !text(item.category, 500) || !text(item.summary, 50_000) || !text(item.publishedAt, 64) || !text(item.updatedAt, 64)
    || !Number.isSafeInteger(item.version) || typeof item.hasDetail !== 'boolean' || item.privacy !== 'team'
    || !['intent', 'announcement', 'correction', 'result', 'manual'].includes(String(item.kind)) || !Array.isArray(item.sources)) return undefined;
  const sources = item.sources.flatMap((entry) => {
    const source = record(entry);
    return source && safeId(source.id) && text(source.name, 500) ? [{ id: source.id, name: source.name }] : [];
  });
  if (sources.length !== item.sources.length) return undefined;
  const budget = record(item.budget);
  if (item.budget !== undefined && (!budget || !finite(budget.amount) || budget.currency !== 'CNY')) return undefined;
  const score = normalizeScore(item.score);
  if (item.score !== undefined && !score) return undefined;
  const summary = record(item.analysisSummary);
  if (item.analysisSummary !== undefined && (!summary || !safeId(summary.analysisId) || !Number.isSafeInteger(summary.version)
    || !['quick', 'detail', 'team'].includes(String(summary.type)) || !['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(String(summary.status)) || !text(summary.createdAt, 64))) return undefined;
  const followUp = record(item.followUp);
  if (item.followUp !== undefined && (!followUp || !['new', 'following', 'won', 'lost', 'paused'].includes(String(followUp.status)) || !text(followUp.updatedAt, 64)
    || (followUp.ownerUserId !== undefined && !text(followUp.ownerUserId, 200)) || (followUp.note !== undefined && !text(followUp.note, 20_000)))) return undefined;
  const rawAttachments = item.attachments;
  if (rawAttachments !== undefined && !Array.isArray(rawAttachments)) return undefined;
  const attachments = Array.isArray(rawAttachments) ? rawAttachments.flatMap((entry) => {
    const file = record(entry);
    return file && safeId(file.id) && text(file.name, 255) && text(file.contentType, 120) && parseStatuses.has(file.parseStatus as TenderAttachmentParseStatus)
      && (file.size === undefined || finite(file.size) && file.size >= 0)
      && (file.pageCount === undefined || (finite(file.pageCount) && Number.isSafeInteger(file.pageCount) && file.pageCount >= 0))
      ? [{
        id: file.id, name: file.name, contentType: file.contentType,
        parseStatus: file.parseStatus as TenderAttachmentParseStatus,
        ...(file.size !== undefined ? { size: file.size as number } : {}),
        ...(typeof file.pageCount === 'number' ? { pageCount: file.pageCount } : {}),
        ...(typeof file.parseFailureReason === 'string' && parseFailureReasons.has(file.parseFailureReason as TenderAttachmentParseFailureReason)
          ? { parseFailureReason: file.parseFailureReason as TenderAttachmentParseFailureReason } : {}),
        ...(text(file.displayName, 200) && file.displayName.trim() ? { displayName: file.displayName } : {}),
      }] : [];
  }) : undefined;
  if (rawAttachments !== undefined && (!attachments || attachments.length !== rawAttachments.length)) return undefined;
  return {
    id: item.id, title: item.title, buyer: item.buyer, region: item.region, category: item.category,
    kind: item.kind as Tender['kind'], publishedAt: item.publishedAt, updatedAt: item.updatedAt,
    version: item.version as number, sources, summary: item.summary, hasDetail: item.hasDetail, privacy: 'team',
    ...(text(item.deadline, 10) ? { deadline: item.deadline } : {}), ...(budget ? { budget: { amount: budget.amount as number, currency: 'CNY' } } : {}),
    ...(score ? { score } : {}),
    ...(summary ? { analysisSummary: { analysisId: summary.analysisId as string, type: summary.type as 'quick' | 'detail' | 'team', version: summary.version as number, status: summary.status as 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled', createdAt: summary.createdAt as string } } : {}),
    ...(followUp ? { followUp: { status: followUp.status as 'new' | 'following' | 'won' | 'lost' | 'paused', updatedAt: followUp.updatedAt as string, ...(text(followUp.ownerUserId, 200) ? { ownerUserId: followUp.ownerUserId } : {}), ...(text(followUp.note, 20_000) ? { note: followUp.note } : {}) } } : {}),
    ...(attachments ? { attachments } : {}),
  };
}
function normalize(raw: Partial<PersonalStoreData>): PersonalStoreData {
  const overlays: Record<string, PersonalNote[]> = {};
  if (raw?.overlays && typeof raw.overlays === 'object' && !Array.isArray(raw.overlays)) {
    for (const [tenderId, value] of Object.entries(raw.overlays)) {
      if (!safeId(tenderId) || !Array.isArray(value)) continue;
      overlays[tenderId] = value.flatMap((entry) => {
        const note = record(entry);
        return note && safeId(note.id) && note.tenderId === tenderId && text(note.text) && note.text.trim() && text(note.createdAt, 64) && Number.isSafeInteger(note.basedOn)
          ? [{
            id: note.id, tenderId, text: note.text, createdAt: note.createdAt, basedOn: note.basedOn as number,
            ...(text(note.anchor, 500) ? { anchor: note.anchor } : {}),
            ...(safeId(note.platformNoteId) ? { platformNoteId: note.platformNoteId } : {}),
            ...(typeof note.syncState === 'string' && syncStates.has(note.syncState) ? { syncState: note.syncState as PersonalNote['syncState'] } : {}),
            ...(text(note.skipReason, 200) ? { skipReason: note.skipReason } : {}),
            ...(text(note.importedAt, 64) ? { importedAt: note.importedAt } : {}),
          }] : [];
      });
    }
  }
  return {
    manual: Array.isArray(raw?.manual) ? raw.manual.flatMap((entry) => { const item = normalizePrivate(entry); return item ? [item] : []; }) : [],
    shared: Array.isArray(raw?.shared) ? raw.shared.flatMap((entry) => {
      const value = record(entry);
      const item = normalizePrivate(value?.item);
      return value && safeId(value.privateId) && safeId(value.tenderId) && item && text(value.sharedAt, 64)
        ? [{ privateId: value.privateId, tenderId: value.tenderId, sharedAt: value.sharedAt, item }] : [];
    }) : [],
    overlays,
    annotationDrafts: normalizeDrafts(raw?.annotationDrafts),
    isolatedSessions: Array.isArray(raw?.isolatedSessions) ? raw.isolatedSessions.filter((id): id is string => typeof id === 'string') : [],
    newsRead: normalizeNewsRead(raw?.newsRead),
    privacy: { privateModelAllowed: raw?.privacy?.privateModelAllowed === true, personalContextAllowed: raw?.privacy?.personalContextAllowed === true },
  };
}
class LocalActionError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
/** Principal-scoped platform store. Every store mutation is serialized and validated in Main. */
export class PersonalStore {
  available = true;
  error: string | null = null;
  /** Coarse account state derived from main-process personal.load/action verdicts. */
  identity: 'unknown' | 'confirmed' | 'unconfirmed' | 'local' = 'unknown';
  private data = empty();
  private mutationRevision = 0;
  private accountEpoch = 0;
  constructor(private readonly api: LocalDataApi = localApi()) {}
  private async action<T>(name: string, args: Record<string, unknown> = {}, epoch = this.accountEpoch): Promise<T> {
    if (!this.available || typeof this.api.connectorLocalAction !== 'function') throw new LocalActionError('UNAVAILABLE', this.error ?? '本地私人数据暂不可用');
    let result: DataResult;
    try {
      result = await this.api.connectorLocalAction('tender-radar', name, args);
    } catch (error) {
      if (epoch !== this.accountEpoch) throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
      throw error;
    }
    // RR2-M: a stale old-account response must neither mutate data nor available/error state.
    if (epoch !== this.accountEpoch) throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
    if (!result.ok) {
      const code = typeof result.error === 'object' ? result.error.code : undefined;
      // A rejected note or an invalid status is a business answer, not a broken store.
      // Enumerate the business verdicts; anything unknown (store corrupt, transport,
      // permission) takes every local feature offline until the next load().
      const businessVerdict = ['INVALID_ARGS', 'NOT_FOUND', 'CONTACT_DATA_DENIED', 'PRIVACY_DENIED', 'PRIVACY_REVISION_MISMATCH', 'IDENTITY_UNCONFIRMED', 'ACCOUNT_SWITCHED'].includes(code ?? '');
      if (code === 'IDENTITY_UNCONFIRMED') this.identity = 'unconfirmed';
      const fatal = !businessVerdict;
      if (fatal) {
        this.available = false;
        this.error = errorOf(result);
      }
      throw new LocalActionError(code ?? 'LOCAL_ACTION_DENIED', errorOf(result));
    }
    return valueOf<T>(result);
  }
  /** Run a mutation for the captured account epoch; stale results are discarded with current data. */
  private async actionForAccount<T>(name: string, args: Record<string, unknown>, fallback: () => T): Promise<T> {
    const epoch = this.accountEpoch;
    try {
      const value = await this.action<T>(name, args, epoch);
      return epoch === this.accountEpoch ? value : fallback();
    } catch (error) {
      if (epoch !== this.accountEpoch) return fallback();
      throw error;
    }
  }
  private apply(raw: Partial<PersonalStoreData>): PersonalStoreData {
    this.data = normalize(raw);
    return clone(this.data);
  }
  /**
   * Account switch (§3.8): drop all in-memory data of the previous account immediately and bump
   * the account epoch so an in-flight old personal.load response cannot apply its data later.
   */
  resetForAccountSwitch(): PersonalStoreData {
    this.accountEpoch += 1;
    this.mutationRevision += 1;
    this.data = empty();
    this.identity = 'unknown';
    this.error = null;
    this.available = typeof this.api.connectorLocalAction === 'function';
    return clone(this.data);
  }
  async load(): Promise<PersonalStoreData> {
    const revision = this.mutationRevision;
    const epoch = this.accountEpoch;
    this.available = typeof this.api.connectorLocalAction === 'function';
    this.error = this.available ? null : '本地私人数据暂不可用';
    if (!this.available) return clone(this.data);
    const result = await this.api.connectorLocalAction!('tender-radar', 'personal.load');
    // RR2: a stale old-account load must never overwrite the new account's store (even before new data arrives).
    if (epoch !== this.accountEpoch) return clone(this.data);
    if (revision !== this.mutationRevision) return clone(this.data);
    if (!result.ok) {
      const code = typeof result.error === 'object' ? result.error?.code : undefined;
      if (code === 'IDENTITY_UNCONFIRMED') {
        // Never keep the previous account's in-memory data visible while identity is unconfirmed.
        this.data = empty();
        this.identity = 'unconfirmed';
        this.error = errorOf(result);
        return clone(this.data);
      }
      this.available = false;
      this.error = errorOf(result);
      return clone(this.data);
    }
    this.identity = 'confirmed';
    return this.apply(valueOf<Partial<PersonalStoreData>>(result));
  }
  snapshot(): PersonalStoreData { return clone(this.data); }
  accountGeneration(): number { return this.accountEpoch; }
  async preparePrivacy(privacy: { privateModelAllowed: boolean; personalContextAllowed: boolean }): Promise<{ data: PersonalStoreData; revision: number; restricting: boolean }> {
    const epoch = this.accountEpoch;
    ++this.mutationRevision;
    const result = await this.actionForAccount<{ data: PersonalStoreData; revision: number; restricting: boolean }>(
      'personal.privacy.prepare', { privacy },
      () => ({ data: clone(this.data), revision: 0, restricting: false }),
    );
    if (epoch !== this.accountEpoch) return result;
    this.apply(result.data);
    return result;
  }
  async commitPrivacy(privacy: { privateModelAllowed: boolean; personalContextAllowed: boolean }, expectedRevision: number): Promise<PersonalStoreData> {
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<PersonalStoreData>(
      'personal.privacy.commit', { privacy, revision: expectedRevision }, () => clone(this.data),
    );
    if (epoch !== this.accountEpoch) return result;
    return this.apply(result);
  }
  async recoverPrivacy(): Promise<boolean> {
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<{ recovered: boolean }>('personal.privacy.recover', {}, () => ({ recovered: false }));
    return epoch === this.accountEpoch ? result.recovered : false;
  }
  contactFor(ownerId: string): SealedContact | undefined {
    const manual = this.data.manual.find((entry) => entry.id === ownerId);
    if (manual) return manual.contact;
    return this.data.shared.find((entry) => entry.tenderId === ownerId)?.item.contact;
  }
  async readContact(ownerId: string): Promise<{ name?: string; phone?: string }> {
    const contact = this.contactFor(ownerId);
    if (!contactRefs(contact).length) return {};
    if (!this.available || typeof this.api.agentDataUnseal !== 'function') throw new Error('本地联系人读取暂不可用');
    const result: { name?: string; phone?: string } = {};
    if (contact?.name) {
      const value = await this.api.agentDataUnseal('tender-radar', contact.name.ref);
      if (!value.ok || typeof value.value !== 'string') throw new Error(errorOf(value));
      result.name = value.value;
    }
    if (contact?.phone) {
      const value = await this.api.agentDataUnseal('tender-radar', contact.phone.ref);
      if (!value.ok || typeof value.value !== 'string') throw new Error(errorOf(value));
      result.phone = value.value;
    }
    return result;
  }
  async deleteContact(ownerId: string): Promise<void> {
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<PersonalStoreData>('personal.contact.delete', { ownerId }, () => clone(this.data));
    if (epoch !== this.accountEpoch) return;
    this.apply(result);
  }
  /** Move a shared manual record to a creator-only sidecar, retaining sealed contacts and notes. */
  async archiveShared(item: PrivateOpportunity, tenderId: string): Promise<void> {
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<PersonalStoreData>('personal.archive', { item, tenderId }, () => clone(this.data));
    if (epoch !== this.accountEpoch) return;
    this.apply(result);
  }
  private attachmentPath(ownerId: string, attachmentId: string): string {
    return `personal/attachments/${encodeURIComponent(ownerId)}/${encodeURIComponent(attachmentId)}.bin`;
  }
  async writeAttachment(ownerId: string, attachmentId: string, file: Blob): Promise<string> {
    const epoch = this.accountEpoch;
    if (!this.available || typeof this.api.agentDataWrite !== 'function') throw new Error(this.error ?? '本地附件暂不可用');
    if (file.size > 6 * 1024 * 1024) throw new Error('本地附件不能超过 6 MB');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (epoch !== this.accountEpoch) throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    const path = this.attachmentPath(ownerId, attachmentId);
    const result = await this.api.agentDataWrite('tender-radar', path, btoa(binary));
    if (epoch !== this.accountEpoch) throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
    if (!result.ok) throw new Error(errorOf(result));
    return path;
  }
  async readAttachment(ownerId: string, attachmentId: string): Promise<Uint8Array> {
    const epoch = this.accountEpoch;
    if (!this.available || typeof this.api.agentDataRead !== 'function') throw new Error(this.error ?? '本地附件暂不可用');
    const result = await this.api.agentDataRead('tender-radar', this.attachmentPath(ownerId, attachmentId));
    if (epoch !== this.accountEpoch) throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
    if (!result.ok || typeof result.content !== 'string') throw new Error(errorOf(result));
    const binary = atob(result.content);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }
  async deleteAttachment(ownerId: string, attachmentId: string): Promise<void> {
    const epoch = this.accountEpoch;
    if (typeof this.api.agentDataDelete === 'function') {
      await this.api.agentDataDelete('tender-radar', this.attachmentPath(ownerId, attachmentId));
    }
    if (epoch !== this.accountEpoch) return;
  }
  async addManual(item: PrivateOpportunity, contactSecrets?: { name?: string; phone?: string }): Promise<void> {
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<PersonalStoreData>('personal.manual.save', { item, ...(contactSecrets ? { contactSecrets } : {}) }, () => clone(this.data));
    if (epoch !== this.accountEpoch) return;
    this.apply(result);
  }
  async updateStatus(itemId: string, status: LocalFollowUpStatus): Promise<PrivateOpportunity> {
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<PersonalStoreData>('personal.status', { itemId, status }, () => clone(this.data));
    if (epoch !== this.accountEpoch) {
      const current = this.data.manual.find((entry) => entry.id === itemId);
      if (current) return current;
      throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
    }
    this.apply(result);
    const updated = this.data.manual.find((entry) => entry.id === itemId);
    if (!updated) throw new Error('本地商机不存在');
    return updated;
  }
  async setNotes(tenderId: string, notes: PersonalNote[]): Promise<void> {
    if (notes.some((note) => containsContactData(note.text) || (note.anchor !== undefined && containsContactData(note.anchor)))) throw new Error('个人补充不能包含联系人或电话');
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<PersonalStoreData>('personal.notes.set', { tenderId, notes }, () => clone(this.data));
    if (epoch !== this.accountEpoch) return;
    this.apply(result);
  }
  async saveAnnotationDraft(tenderId: string, draft: AnnotationDraft): Promise<PersonalStoreData> {
    if (containsContactData(draft.body)) throw new Error('批注不能包含联系人或电话');
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<PersonalStoreData>('radar.annotation.draft.save', { tenderId, draft }, () => clone(this.data));
    if (epoch !== this.accountEpoch) return result;
    return this.apply(result);
  }
  async deleteAnnotationDraft(tenderId: string): Promise<PersonalStoreData> {
    const epoch = this.accountEpoch;
    const result = await this.actionForAccount<PersonalStoreData>('radar.annotation.draft.delete', { tenderId }, () => clone(this.data));
    if (epoch !== this.accountEpoch) return result;
    return this.apply(result);
  }
  async getNewsRead(): Promise<Record<string, string>> {
    const epoch = this.accountEpoch;
    const result = await this.action<{ newsRead?: Record<string, string> }>('radar.news.read.get', {});
    if (epoch !== this.accountEpoch) throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
    const newsRead = normalizeNewsRead(result.newsRead);
    this.data = { ...this.data, newsRead };
    return clone(newsRead);
  }
  async markNewsRead(id: string, readAt: string): Promise<Record<string, string>> {
    const epoch = this.accountEpoch;
    const result = await this.action<{ newsRead?: Record<string, string> }>('radar.news.read.mark', { id, readAt });
    if (epoch !== this.accountEpoch) throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
    const newsRead = normalizeNewsRead(result.newsRead);
    this.data = { ...this.data, newsRead };
    return clone(newsRead);
  }
  async unmarkNewsRead(id: string): Promise<Record<string, string>> {
    const epoch = this.accountEpoch;
    const result = await this.action<{ newsRead?: Record<string, string> }>('radar.news.read.unmark', { id });
    if (epoch !== this.accountEpoch) throw new LocalActionError('ACCOUNT_SWITCHED', '账号已切换');
    const newsRead = normalizeNewsRead(result.newsRead);
    this.data = { ...this.data, newsRead };
    return clone(newsRead);
  }
}
