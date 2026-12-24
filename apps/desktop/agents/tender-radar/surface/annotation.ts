import type { AnnotationImportResult, AnnotationImportSkipped } from '@sparkii/connectors';
import { containsContactData, type PersonalNote } from './model.js';

export const ANNOTATION_PAGE_LIMIT = 100;
export const ANNOTATION_MAX_PAGES = 10;
export const ANNOTATION_MAX_CODEPOINTS = 20_000;
export const ANNOTATION_MAX_BYTES = 80_000;
export const ANNOTATION_MAX_DRAFTS = 1000;
export const ANNOTATION_IMPORT_BATCH_SIZE = 200;
const SOURCE_LOCAL_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export interface AnnotationCapabilitiesView {
  state: 'capability_unknown' | 'legacy' | 'ready';
  legacy: boolean;
  enabled: { lifecycle: boolean; delta: boolean; annotations: boolean; writeIdempotency: boolean };
  confirmed: boolean;
}

export interface AnnotationBodyCheck {
  ok: boolean;
  value: string;
  code?: 'empty' | 'too_long' | 'too_many_bytes' | 'contact';
  message?: string;
}

export function annotationCodepointLength(body: string): number {
  return [...body].length;
}

export function annotationUtf8Bytes(body: string): number {
  return new TextEncoder().encode(body).length;
}

/**
 * Annotation body local precheck (design §6.1 / #50): trim first, then 1..20000
 * Unicode code points and <=80000 UTF-8 bytes; contact data is rejected.
 */
export function checkAnnotationBody(raw: unknown): AnnotationBodyCheck {
  if (typeof raw !== 'string') return { ok: false, value: '', code: 'empty', message: '批注正文必须是字符串' };
  if (containsContactData(raw)) return { ok: false, value: raw, code: 'contact', message: '批注不能包含联系人或电话' };
  const value = raw.trim();
  if (!value) return { ok: false, value, code: 'empty', message: '批注内容不能为空' };
  if (annotationCodepointLength(value) > ANNOTATION_MAX_CODEPOINTS) {
    return { ok: false, value, code: 'too_long', message: '批注不能超过 20000 字' };
  }
  if (annotationUtf8Bytes(value) > ANNOTATION_MAX_BYTES) {
    return { ok: false, value, code: 'too_many_bytes', message: '批注不能超过 80000 字节' };
  }
  return { ok: true, value };
}

export function isValidAnnotationTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && RFC3339.test(value) && Number.isFinite(Date.parse(value));
}

export function isValidSourceLocalId(value: unknown): value is string {
  return typeof value === 'string' && SOURCE_LOCAL_ID.test(value);
}

/** Frozen skipped copy table (design §6.4 / §10.2 #27); unknown reasons use a neutral fallback. */
export const SKIPPED_REASON_COPY: Readonly<Record<string, string>> = {
  duplicate: '平台已有这条批注，未重复创建',
  tender_not_visible: '商机当前不可见（不存在或无权限），批注保留在本机',
  tender_deleted: '商机已从平台删除，批注保留在本机',
  tender_excluded: '商机已被平台排除，批注保留在本机',
  invalid: '内容不符合平台要求（空、超过 20000 字或 80000 字节、超过 1000 条上限、时间或标识非法），批注保留在本机',
};

export function skippedReasonCopy(reason: string): string {
  return SKIPPED_REASON_COPY[reason] ?? `平台未说明跳过原因（${reason}），批注保留在本机`;
}

export interface ImportCandidate {
  tenderId: string;
  note: PersonalNote;
  trimmedBody: string;
}

export interface ImportPreparation {
  valid: ImportCandidate[];
  invalid: Array<{ tenderId: string; note: PersonalNote }>;
  tenderIds: string[];
  noteCount: number;
}

export function prepareAnnotationImport(
  overlays: Readonly<Record<string, PersonalNote[]>>,
  manualTenderIds: ReadonlySet<string>,
  opts: { includeSkipped?: boolean } = {},
): ImportPreparation {
  const valid: ImportCandidate[] = [];
  const invalid: Array<{ tenderId: string; note: PersonalNote }> = [];
  const tenderSet = new Set<string>();
  for (const [tenderId, notes] of Object.entries(overlays)) {
    if (manualTenderIds.has(tenderId)) continue;
    for (const note of notes) {
      if (note.syncState === 'imported') continue;
      if (note.syncState === 'skipped' && note.skipReason === 'duplicate') continue;
      if (note.syncState === 'skipped' && !opts.includeSkipped) continue;
      const body = checkAnnotationBody(note.text);
      const sourceOk = isValidSourceLocalId(note.id) && note.id === note.id.trim();
      if (!body.ok || !sourceOk || !isValidAnnotationTimestamp(note.createdAt)) {
        invalid.push({ tenderId, note });
        continue;
      }
      valid.push({ tenderId, note, trimmedBody: body.value });
      tenderSet.add(tenderId);
    }
  }
  return { valid, invalid, tenderIds: [...tenderSet], noteCount: valid.length + invalid.length };
}

export function chunkBatches<T>(items: T[], size = ANNOTATION_IMPORT_BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
  return batches;
}

export interface AnnotationImportDisplayGroup {
  reason: string;
  copy: string;
  count: number;
  items: Array<{ sourceLocalId: string; tenderId?: string; copy: string }>;
}

export interface AnnotationImportOutcome {
  imported: number;
  skipped: AnnotationImportSkipped[];
  groups: AnnotationImportDisplayGroup[];
  tenderRevisions: Array<{ tenderId: string; revision: number }>;
  hintRevision: number;
}

export function annotateImportResult(
  result: AnnotationImportResult,
  extraSkipped: AnnotationImportSkipped[] = [],
): AnnotationImportOutcome {
  const skipped = [...extraSkipped, ...result.skipped];
  const groups: AnnotationImportDisplayGroup[] = [];
  for (const entry of skipped) {
    const copy = skippedReasonCopy(entry.reason);
    let group = groups.find((candidate) => candidate.reason === entry.reason);
    if (!group) {
      group = { reason: entry.reason, copy, count: 0, items: [] };
      groups.push(group);
    }
    group.count += 1;
    group.items.push({
      sourceLocalId: entry.sourceLocalId,
      ...(entry.tenderId ? { tenderId: entry.tenderId } : {}),
      copy,
    });
  }
  return {
    imported: result.imported,
    skipped,
    groups,
    tenderRevisions: result.tenderRevisions,
    hintRevision: result.revision,
  };
}

export interface ApplyImportOutcome {
  overlays: Record<string, PersonalNote[]>;
  changedTenderIds: string[];
  touchedNoteIds: string[];
}

/**
 * Apply import response to local notes using `importedItems` by `sourceLocalId`
 * only (never compare body/author/time); skipped entries update sync state and
 * keep the local content untouched. `duplicate` + existingId counts as imported.
 */
export function applyAnnotationImportToNotes(
  overlays: Readonly<Record<string, PersonalNote[]>>,
  result: Pick<AnnotationImportResult, 'importedItems' | 'skipped'>,
  nowIso: string,
): ApplyImportOutcome {
  const importedBySource = new Map<string, { id: string; tenderId: string }>();
  for (const item of result.importedItems) importedBySource.set(item.sourceLocalId, { id: item.id, tenderId: item.tenderId });
  const skippedBySource = new Map(result.skipped.map((entry) => [entry.sourceLocalId, entry]));
  const changedTenderIds = new Set<string>();
  const touchedNoteIds: string[] = [];
  const next: Record<string, PersonalNote[]> = {};
  for (const [tenderId, notes] of Object.entries(overlays)) {
    next[tenderId] = notes.map((note) => {
      const imported = importedBySource.get(note.id);
      if (imported) {
        touchedNoteIds.push(note.id);
        changedTenderIds.add(tenderId);
        const { skipReason: _skipReason, ...rest } = note;
        return { ...rest, platformNoteId: imported.id, syncState: 'imported', importedAt: nowIso };
      }
      const skipped = skippedBySource.get(note.id);
      if (!skipped) return note;
      touchedNoteIds.push(note.id);
      changedTenderIds.add(tenderId);
      if (skipped.reason === 'duplicate' && skipped.existingId) {
        const { skipReason: _skipReason, ...rest } = note;
        return { ...rest, platformNoteId: skipped.existingId, syncState: 'imported', importedAt: nowIso };
      }
      return { ...note, syncState: 'skipped', skipReason: skipped.reason };
    });
  }
  return { overlays: next, changedTenderIds: [...changedTenderIds], touchedNoteIds };
}

/** Local precheck rejects become `invalid` skipped entries and never go over the wire. */
export function invalidNotesToSkipped(invalid: Array<{ tenderId: string; note: PersonalNote }>): AnnotationImportSkipped[] {
  return invalid.map(({ tenderId, note }) => ({ sourceLocalId: note.id, tenderId, reason: 'invalid' }));
}

export function retryableSkipped(notes: PersonalNote[]): boolean {
  return notes.some((note) => note.syncState === 'skipped' && note.skipReason !== 'duplicate');
}
