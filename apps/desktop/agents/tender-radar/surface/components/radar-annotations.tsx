import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Annotation, AnnotationImportResult, Tender } from '@sparkii/connectors';
import { formatIfMatch } from '@sparkii/connectors';
import { ConfirmModal, DecisionCard, NoticeStack, NoticeToast } from '../../../../shared/feedback/index.js';
import { platformApi } from '../api-client.js';
import { createWriteGate } from '../write-gate.js';
import type { PersonalStore } from '../personal-store.js';
import {
  ANNOTATION_MAX_PAGES, ANNOTATION_PAGE_LIMIT,
  annotateImportResult, applyAnnotationImportToNotes, checkAnnotationBody,
  chunkBatches, invalidNotesToSkipped, prepareAnnotationImport, skippedReasonCopy,
  type AnnotationCapabilitiesView, type AnnotationImportOutcome,
} from '../annotation.js';
import { containsContactData, formatWhen, parseDocumentAnchor, type AnnotationDraft, type PersonalNote } from '../model.js';

export interface RadarAnnotationsProps {
  item: Tender;
  notes: PersonalNote[];
  allNotes: Record<string, PersonalNote[]>;
  manualTenderIds: readonly string[];
  draft?: AnnotationDraft;
  capabilities: AnnotationCapabilitiesView;
  offline?: boolean;
  client: import('@sparkii/connectors').TenderRadarClient;
  store: PersonalStore;
  onDraftChange(itemId: string, draft: AnnotationDraft | undefined): void;
  onNotesChange(next: Record<string, PersonalNote[]>): void;
  onTenderPatch(tenderId: string, patch: Partial<Tender>): void;
  onFocusOriginal?(anchor: string): void;
}

interface AnnotationListState {
  tenderRevision: number | null;
  complete: boolean;
  fetchedAt: number | null;
}

type FailedAttempt =
  | { kind: 'create'; body: string; expectedRevision?: number; key: string }
  | { kind: 'update'; annotationId: string; body: string; expectedRevision?: number; key: string }
  | { kind: 'delete'; annotationId: string; expectedRevision?: number; key: string }
  | { kind: 'import'; sourceKeys?: string[]; key: string };

interface PersistentCard {
  title: string;
  detail?: string;
  tone?: 'info' | 'ok' | 'error';
  showRefresh?: boolean;
  showRetry?: boolean;
  closeLabel?: string;
}

function newKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `ann-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function lifecycleFrom(annotation: Partial<Pick<Tender, 'revision' | 'contentVersion' | 'attachmentsVersion' | 'archiveState' | 'archivedAt' | 'archiveReason'>>): Partial<Tender> {
  const patch: Partial<Tender> = {};
  for (const key of ['revision', 'contentVersion', 'attachmentsVersion', 'archiveState', 'archivedAt', 'archiveReason'] as const) {
    if (annotation[key] !== undefined) (patch as Record<string, unknown>)[key] = annotation[key];
  }
  return patch;
}

function annotationErrorCard(reason: unknown, action: 'create' | 'update' | 'delete' | 'import'): PersistentCard {
  const error = reason as { code?: string; status?: number; message?: string; current?: { revision?: number } };
  const code = error?.code ?? '';
  if (code === 'REVISION_CONFLICT') {
    return {
      title: '这条商机已被其他人更新',
      detail: `${error.current?.revision ? `最新版本 r${error.current.revision} · ` : ''}你的操作没有提交，输入和草稿已保留。`,
      showRefresh: true,
      closeLabel: '取消',
    };
  }
  if (code === 'PRECONDITION_REQUIRED') {
    return {
      title: '需要先刷新这条商机再操作',
      detail: '这次操作没有提交。请刷新最新内容后重新确认。',
      showRefresh: true,
      closeLabel: '取消',
    };
  }
  if (code === 'TENDER_ARCHIVED') {
    return { title: '这条商机已归档', detail: '归档后仅支持结果回填、追加批注、提交反馈与导出；本次操作没有提交。', closeLabel: '知道了' };
  }
  if (code === 'TENDER_DELETED') {
    return { title: '内容已下线', detail: '这条商机已从平台删除，无法继续操作。', closeLabel: '知道了' };
  }
  if (code === 'IDEMPOTENCY_CONFLICT') {
    return { title: '请求标识冲突', detail: '请求标识冲突，本次操作没有提交。请重新发起这次操作。', closeLabel: '知道了' };
  }
  if (code === 'FORBIDDEN' || error?.status === 403) {
    return {
      title: '没有权限执行这次操作',
      detail: action === 'import' ? '当前账号没有操作团队商机的权限，请联系管理员或切换账号。' : '当前账号无权修改这条批注。',
      closeLabel: '关闭',
    };
  }
  if (code === 'VALIDATION_ERROR') {
    return { title: '提交的内容不符合要求', detail: error?.message?.trim() || '请检查内容后重试。', closeLabel: '关闭' };
  }
  const message = error?.message?.trim() || '提交失败，请稍后重试';
  return { title: '提交失败', detail: message, closeLabel: '关闭', showRetry: true };
}

export function RadarAnnotations(props: RadarAnnotationsProps) {
  const {
    item, notes, allNotes, manualTenderIds, draft, capabilities, offline, client, store,
    onDraftChange, onNotesChange, onTenderPatch, onFocusOriginal,
  } = props;
  const annotationsEnabled = capabilities.confirmed && capabilities.state === 'ready' && capabilities.enabled.annotations === true;
  const writeEnabled = annotationsEnabled && capabilities.enabled.writeIdempotency === true;

  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [listState, setListState] = useState<AnnotationListState>({ tenderRevision: null, complete: false, fetchedAt: null });
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const [body, setBody] = useState('');
  const [draftInfo, setDraftInfo] = useState<{ updatedAt: string } | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [card, setCard] = useState<PersistentCard | null>(null);
  const [failed, setFailed] = useState<FailedAttempt | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const [editContext, setEditContext] = useState<{ annotationId: string; expectedRevision?: number } | null>(null);
  const [pendingPublish, setPendingPublish] = useState<{ body: string; expectedRevision?: number; key: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ annotationId: string; expectedRevision?: number; key: string } | null>(null);
  const [confirmingLocalDelete, setConfirmingLocalDelete] = useState<{ id: string; text: string } | null>(null);
  const [importConfirmOpen, setImportConfirmOpen] = useState(false);
  const [importRunning, setImportRunning] = useState(false);
  const [importOutcome, setImportOutcome] = useState<AnnotationImportOutcome | null>(null);
  const [importSummary, setImportSummary] = useState<{ imported: number; skipped: number; failedInvalid: number } | null>(null);

  const [localDraft, setLocalDraft] = useState('');
  const [localAnchor, setLocalAnchor] = useState('');
  const [localEditing, setLocalEditing] = useState<string | null>(null);

  const gateRef = useRef(createWriteGate());
  const itemIdRef = useRef(item.id);
  itemIdRef.current = item.id;
  const itemRevisionRef = useRef(item.revision);
  itemRevisionRef.current = item.revision;
  const attemptedKeyRef = useRef<string | null>(null);
  const inflightKeyRef = useRef<string | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftRestoredRef = useRef<string | null>(null);
  const latestAnnotationsRef = useRef<Annotation[]>([]);
  latestAnnotationsRef.current = annotations;
  const latestNotesRef = useRef(allNotes);
  latestNotesRef.current = allNotes;

  // Restore draft only when the tender changes; a parent revision refresh must not overwrite the composer.
  useEffect(() => {
    draftRestoredRef.current = null;
    if (!annotationsEnabled) return;
    if (draft) {
      draftRestoredRef.current = item.id;
      setBody(draft.body);
      setDraftInfo({ updatedAt: draft.updatedAt });
    } else {
      setBody('');
      setDraftInfo(null);
    }
    setDraftError(null);
    setEditingId(null);
    setEditBody('');
    setEditContext(null);
    setCard(null);
    setFailed(null);
    setImportOutcome(null);
    setImportSummary(null);
    setLocalDraft('');
    setLocalAnchor('');
    setLocalEditing(null);
  }, [item.id]);

  const cacheCall = useCallback(async (action: string, args: Record<string, unknown>) => {
    const api = platformApi();
    if (typeof api.connectorLocalAction !== 'function') return undefined;
    try {
      const result = await api.connectorLocalAction('tender-radar', action, args);
      return result.ok ? result.data : undefined;
    } catch {
      return undefined;
    }
  }, []);

  const saveCache = useCallback(async (
    tenderId: string,
    items: Annotation[],
    complete: boolean,
    tenderRevision: number | null,
  ) => {
    await cacheCall('radar.annotation.cache.replace', { tenderId, items, complete, tenderRevision });
  }, [cacheCall]);

  const fetchAnnotations = useCallback(async (revision: number | undefined, opts: { force?: boolean } = {}) => {
    if (!annotationsEnabled) return;
    const tenderId = item.id;
    const key = `${tenderId}:${revision ?? 'none'}`;
    if (!opts.force && (attemptedKeyRef.current === key || inflightKeyRef.current === key)) return;
    attemptedKeyRef.current = key;
    inflightKeyRef.current = key;
    setListLoading(true);
    setListError(null);
    let cursor: string | undefined;
    const seen = new Map<string, Annotation>();
    let complete = true;
    let pages = 0;
    let truncated = false;
    try {
      for (;;) {
        const page = await client.listAnnotations(tenderId, { limit: ANNOTATION_PAGE_LIMIT, ...(cursor ? { cursor } : {}) });
        pages += 1;
        for (const entry of page.items) seen.set(entry.id, entry);
        if (!page.page.hasMore) { complete = true; break; }
        if (pages >= ANNOTATION_MAX_PAGES) { truncated = true; complete = false; break; }
        if (!page.page.cursor) { complete = false; break; }
        cursor = page.page.cursor;
      }
      if (itemIdRef.current !== tenderId) return;
      if (itemRevisionRef.current !== revision) complete = false;
      const list = [...seen.values()];
      setAnnotations(list);
      setListState({ tenderRevision: complete ? revision ?? null : null, complete: complete && revision !== undefined, fetchedAt: Date.now() });
      setHasMore(!complete && Boolean(cursor));
      setNextCursor(cursor ?? null);
      if (truncated || !complete) setListError('批注列表未完整加载，显示已加载部分');
      await saveCache(tenderId, list, complete && revision !== undefined, complete && revision !== undefined ? revision! : null);
    } catch {
      if (itemIdRef.current !== tenderId) return;
      if (seen.size > 0) {
        const list = [...seen.values()];
        setAnnotations(list);
        setListState({ tenderRevision: null, complete: false, fetchedAt: Date.now() });
        await saveCache(tenderId, list, false, null);
      }
      setListError('批注刷新失败');
    } finally {
      if (inflightKeyRef.current === key) inflightKeyRef.current = null;
      if (itemIdRef.current === tenderId) setListLoading(false);
    }
  }, [annotationsEnabled, client, item.id, saveCache]);

  // Open/tab or parent revision change: consult cache, fetch once when missing/incomplete/stale.
  useEffect(() => {
    if (!annotationsEnabled) return;
    const tenderId = item.id;
    const revision = item.revision;
    const key = `${tenderId}:${revision ?? 'none'}`;
    if (attemptedKeyRef.current === key || inflightKeyRef.current) return;
    let alive = true;
    void (async () => {
      const cached = await cacheCall('radar.annotation.cache.get', { tenderId }) as
        | { items?: Annotation[]; state?: AnnotationListState } | undefined;
      if (!alive || itemIdRef.current !== tenderId) return;
      if (cached?.state?.complete && cached.state.tenderRevision === revision && Array.isArray(cached.items)) {
        attemptedKeyRef.current = key;
        setAnnotations(cached.items);
        setListState(cached.state);
        setHasMore(false);
        setNextCursor(null);
        setListError(null);
        return;
      }
      await fetchAnnotations(revision);
    })();
    return () => { alive = false; };
  }, [annotationsEnabled, item.id, item.revision]);

  const loadMoreAnnotations = async () => {
    if (loadingMore || !hasMore || !nextCursor) return;
    const tenderId = item.id;
    const cursor = nextCursor;
    setLoadingMore(true);
    setListError(null);
    try {
      const page = await client.listAnnotations(tenderId, { limit: ANNOTATION_PAGE_LIMIT, cursor });
      if (itemIdRef.current !== tenderId) return;
      const existing = latestAnnotationsRef.current;
      const seen = new Set(existing.map((entry) => entry.id));
      const merged = [...existing, ...page.items.filter((entry) => { if (seen.has(entry.id)) return false; seen.add(entry.id); return true; })];
      const complete = !page.page.hasMore;
      setAnnotations(merged);
      const nextState = { tenderRevision: complete ? itemRevisionRef.current ?? null : null, complete: complete && itemRevisionRef.current !== undefined, fetchedAt: Date.now() };
      setListState(nextState);
      setHasMore(!complete && Boolean(page.page.cursor));
      setNextCursor(page.page.cursor ?? null);
      await saveCache(tenderId, merged, nextState.complete, nextState.complete ? nextState.tenderRevision : null);
      if (!complete) setListError('批注列表未完整加载，显示已加载部分');
    } catch {
      if (itemIdRef.current === tenderId) setListError('批注刷新失败');
    } finally {
      if (itemIdRef.current === tenderId) setLoadingMore(false);
    }
  };

  const refreshLatest = async () => {
    setCard(null);
    setFailed(null);
    setListError(null);
    attemptedKeyRef.current = null;
    setEditContext((current) => {
      if (!current) return current;
      return { ...current, expectedRevision: itemRevisionRef.current };
    });
    // Manual refresh is a new user-initiated read: always re-read annotations from the server once.
    await fetchAnnotations(itemRevisionRef.current ?? item.revision, { force: true });
  };

  const resolveExpectedRevision = async (): Promise<number | undefined> => {
    if (typeof item.revision === 'number' && Number.isSafeInteger(item.revision)) return item.revision;
    try {
      const fresh = await client.getTender(item.id);
      if (typeof fresh.revision === 'number' && Number.isSafeInteger(fresh.revision)) return fresh.revision;
    } catch { /* leave undefined so the server decides 428 */ }
    return undefined;
  };

  const scheduleDraftSave = (nextBody: string) => {
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    if (!annotationsEnabled) return;
    draftTimerRef.current = setTimeout(() => {
      void (async () => {
        if (itemIdRef.current !== item.id) return;
        if (!nextBody.trim()) {
          try {
            await store.deleteAnnotationDraft(item.id);
            onDraftChange(item.id, undefined);
            setDraftInfo(null);
            setDraftError(null);
          } catch { /* keep previous draft */ }
          return;
        }
        const checked = checkAnnotationBody(nextBody);
        if (!checked.ok) {
          if (checked.code === 'contact') setDraftError(checked.message ?? '批注不能包含联系人或电话');
          return;
        }
        const nextDraft: AnnotationDraft = {
          body: checked.value,
          updatedAt: new Date().toISOString(),
          baseRevision: typeof item.revision === 'number' && item.revision >= 0 ? item.revision : 0,
        };
        try {
          await store.saveAnnotationDraft(item.id, nextDraft);
          onDraftChange(item.id, nextDraft);
          setDraftInfo({ updatedAt: nextDraft.updatedAt });
          setDraftError(null);
        } catch (reason) {
          const message = reason instanceof Error ? reason.message : String(reason);
          setDraftError(message.includes('联系') ? '批注不能包含联系人或电话' : message);
        }
      })();
    }, 400);
  };

  const notify = (text: string, tone: 'ok' | 'error' = 'ok') => setToast({ text, tone });

  const clearDraftAfterPublish = async () => {
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    try {
      await store.deleteAnnotationDraft(item.id);
      onDraftChange(item.id, undefined);
    } catch { /* draft cleanup best effort */ }
    setDraftInfo(null);
  };

  const handlePublishClick = async () => {
    setCard(null);
    const checked = checkAnnotationBody(body);
    if (!checked.ok) {
      setCard({ title: checked.code === 'contact' ? '批注不能包含联系人或电话' : '提交的内容不符合要求', detail: checked.message, closeLabel: '关闭' });
      return;
    }
    if (annotations.length >= 1000) {
      setCard({ title: '提交的内容不符合要求', detail: '单条商机的团队批注最多 1000 条，无法继续发布。', closeLabel: '关闭' });
      return;
    }
    if (!writeEnabled) return;
    const expectedRevision = await resolveExpectedRevision();
    setPendingPublish({ body: checked.value, expectedRevision, key: newKey() });
  };

  const runCreate = async (attempt: Extract<FailedAttempt, { kind: 'create' }>, opts: { gateAcquired?: boolean } = {}) => {
    const gateKey = `annotation-create:${item.id}`;
    if (!opts.gateAcquired && !gateRef.current.tryAcquire(gateKey)) return;
    try {
      const created = await client.createAnnotation(item.id, { body: attempt.body, visibility: 'team' }, {
        idempotencyKey: attempt.key,
        ...(attempt.expectedRevision !== undefined ? { ifMatch: formatIfMatch(attempt.expectedRevision) } : {}),
      });
      if (itemIdRef.current !== item.id) return;
      setAnnotations((current) => [created, ...current.filter((entry) => entry.id !== created.id)]);
      setListState((current) => current.complete && typeof created.revision === 'number'
        ? { ...current, tenderRevision: created.revision }
        : current);
      onTenderPatch(item.id, lifecycleFrom(created));
      setBody('');
      setDraftInfo(null);
      await clearDraftAfterPublish();
      setFailed(null);
      setCard(null);
      notify('批注已发布');
    } catch (reason) {
      if (itemIdRef.current !== item.id) return;
      const copy = annotationErrorCard(reason, 'create');
      setCard(copy);
      const code = (reason as { code?: string })?.code ?? '';
      setFailed(copy.showRetry ? attempt : code === 'FORBIDDEN' ? null : code === 'REVISION_CONFLICT' || code === 'PRECONDITION_REQUIRED' ? attempt : null);
      if (code === 'FORBIDDEN' || (reason as { status?: number })?.status === 403) {
        // Action-level 403: refresh the annotation list once (recompute canEdit), never retry or clear cache.
        attemptedKeyRef.current = null;
        void fetchAnnotations(item.revision, { force: true });
      }
      if (copy.showRefresh) { /* manual refresh keeps body/draft */ }
    } finally {
      gateRef.current.release(gateKey);
    }
  };

  const confirmPublish = () => {
    const pending = pendingPublish;
    if (!pending) return;
    const gateKey = `annotation-create:${item.id}`;
    if (!gateRef.current.tryAcquire(gateKey)) return;
    setPendingPublish(null);
    void runCreate({ kind: 'create', body: pending.body, expectedRevision: pending.expectedRevision, key: pending.key }, { gateAcquired: true });
  };

  const openEdit = async (annotation: Annotation) => {
    if (!annotation.canEdit || !writeEnabled) return;
    setCard(null);
    const expectedRevision = await resolveExpectedRevision();
    setEditingId(annotation.id);
    setEditBody(annotation.body);
    setEditContext({ annotationId: annotation.id, expectedRevision });
  };

  const runUpdate = async (attempt: Extract<FailedAttempt, { kind: 'update' }>, opts: { gateAcquired?: boolean } = {}) => {
    const gateKey = `annotation-edit:${attempt.annotationId}`;
    if (!opts.gateAcquired && !gateRef.current.tryAcquire(gateKey)) return;
    try {
      const updated = await client.updateAnnotation(attempt.annotationId, { body: attempt.body }, {
        idempotencyKey: attempt.key,
        ...(attempt.expectedRevision !== undefined ? { ifMatch: formatIfMatch(attempt.expectedRevision) } : {}),
      });
      if (itemIdRef.current !== item.id) return;
      setAnnotations((current) => current.map((entry) => entry.id === updated.id ? updated : entry));
      onTenderPatch(item.id, lifecycleFrom(updated));
      setEditingId(null);
      setEditBody('');
      setEditContext(null);
      setFailed(null);
      setCard(null);
      notify('批注已更新');
    } catch (reason) {
      if (itemIdRef.current !== item.id) return;
      const copy = annotationErrorCard(reason, 'update');
      setCard(copy);
      const code = (reason as { code?: string })?.code ?? '';
      setFailed(copy.showRetry ? attempt : null);
      if (code === 'FORBIDDEN' || (reason as { status?: number })?.status === 403) {
        attemptedKeyRef.current = null;
        void fetchAnnotations(item.revision, { force: true });
      }
    } finally {
      gateRef.current.release(gateKey);
    }
  };

  const saveEdit = async () => {
    const checked = checkAnnotationBody(editBody);
    if (!checked.ok) {
      setCard({ title: checked.code === 'contact' ? '批注不能包含联系人或电话' : '提交的内容不符合要求', detail: checked.message, closeLabel: '关闭' });
      return;
    }
    if (!editingId || !editContext || !writeEnabled) return;
    const attempt: Extract<FailedAttempt, { kind: 'update' }> = {
      kind: 'update', annotationId: editingId, body: checked.value,
      expectedRevision: editContext.expectedRevision, key: newKey(),
    };
    await runUpdate(attempt);
  };

  const openDelete = async (annotation: Annotation) => {
    if (!annotation.canEdit || !writeEnabled) return;
    setCard(null);
    const expectedRevision = await resolveExpectedRevision();
    setPendingDelete({ annotationId: annotation.id, expectedRevision, key: newKey() });
  };

  const runDelete = async (attempt: Extract<FailedAttempt, { kind: 'delete' }>, opts: { gateAcquired?: boolean } = {}) => {
    const gateKey = `annotation-delete:${attempt.annotationId}`;
    if (!opts.gateAcquired && !gateRef.current.tryAcquire(gateKey)) return;
    try {
      const result = await client.deleteAnnotation(attempt.annotationId, {
        idempotencyKey: attempt.key,
        ...(attempt.expectedRevision !== undefined ? { ifMatch: formatIfMatch(attempt.expectedRevision) } : {}),
      });
      if (itemIdRef.current !== item.id) return;
      setAnnotations((current) => current.filter((entry) => entry.id !== attempt.annotationId));
      onTenderPatch(item.id, lifecycleFrom(result));
      setFailed(null);
      setCard(null);
      if (draftInfo) { /* keep draft for new annotation */ }
      notify('批注已删除');
    } catch (reason) {
      if (itemIdRef.current !== item.id) return;
      const copy = annotationErrorCard(reason, 'delete');
      setCard(copy);
      const code = (reason as { code?: string })?.code ?? '';
      setFailed(copy.showRetry ? attempt : null);
      if (code === 'NOT_FOUND' || (reason as { status?: number })?.status === 404) {
        setCard({ title: '这条批注已不存在', detail: '列表已刷新。', closeLabel: '关闭' });
        attemptedKeyRef.current = null;
        void fetchAnnotations(item.revision, { force: true });
      }
      if (code === 'FORBIDDEN') {
        attemptedKeyRef.current = null;
        void fetchAnnotations(item.revision, { force: true });
      }
    } finally {
      gateRef.current.release(gateKey);
    }
  };

  const confirmDelete = () => {
    const pending = pendingDelete;
    if (!pending) return;
    const gateKey = `annotation-delete:${pending.annotationId}`;
    if (!gateRef.current.tryAcquire(gateKey)) return;
    setPendingDelete(null);
    void runDelete({ kind: 'delete', annotationId: pending.annotationId, expectedRevision: pending.expectedRevision, key: pending.key }, { gateAcquired: true });
  };

  const retryFailed = async () => {
    const attempt = failed;
    if (!attempt) return;
    setCard(null);
    if (attempt.kind === 'create') await runCreate(attempt);
    else if (attempt.kind === 'update') await runUpdate(attempt);
    else if (attempt.kind === 'delete') await runDelete(attempt);
    else if (attempt.kind === 'import') await runImport(attempt.key, attempt.sourceKeys);
  };

  const importPreparation = useMemo(
    () => prepareAnnotationImport(allNotes, new Set(manualTenderIds)),
    [allNotes, manualTenderIds],
  );

  const runImport = async (batchKey?: string, onlyNoteIds?: string[], opts: { gateAcquired?: boolean } = {}) => {
    if (!writeEnabled) return;
    const gateKey = 'annotation-import';
    if (!opts.gateAcquired && !gateRef.current.tryAcquire(gateKey)) return;
    setImportRunning(true);
    setCard(null);
    let attemptKeyForRetry = batchKey;
    try {
      const currentNotes = latestNotesRef.current;
      const only = onlyNoteIds ? new Set(onlyNoteIds) : null;
      const prep = prepareAnnotationImport(currentNotes, new Set(manualTenderIds), { includeSkipped: only !== null });
      const selected = only
        ? {
            valid: prep.valid.filter((entry) => only.has(entry.note.id)),
            invalid: prep.invalid.filter((entry) => only.has(entry.note.id)),
            noteCount: prep.noteCount,
          }
        : prep;
      if (selected.valid.length === 0 && selected.invalid.length === 0) {
        setImportConfirmOpen(false);
        setCard({ title: '没有可导入的本机批注', detail: '已导入或已跳过的条目不会自动重发。', closeLabel: '关闭' });
        return;
      }
      let workingNotes = currentNotes;
      const aggregateResult: AnnotationImportResult = {
        imported: 0, importedItems: [], skipped: [], tenderRevisions: [], revision: 0,
      };
      const localInvalid = invalidNotesToSkipped(selected.invalid);
      const importedForCurrent: Annotation[] = [];
      const batches = chunkBatches(selected.valid, 200);
      for (const batch of batches) {
        const key = batchKey && batches.length === 1 ? batchKey : newKey();
        if (batches.length === 1) attemptKeyForRetry = key;
        const items = batch.map((entry) => ({
          tenderId: entry.tenderId, sourceLocalId: entry.note.id, body: entry.trimmedBody, createdAt: entry.note.createdAt,
        }));
        const result = await client.importAnnotations({ items }, { idempotencyKey: key });
        aggregateResult.imported += result.imported;
        aggregateResult.importedItems.push(...result.importedItems);
        aggregateResult.skipped.push(...result.skipped);
        for (const revision of result.tenderRevisions) {
          if (!aggregateResult.tenderRevisions.some((entry) => entry.tenderId === revision.tenderId)) {
            aggregateResult.tenderRevisions.push(revision);
          } else {
            aggregateResult.tenderRevisions = aggregateResult.tenderRevisions.map((entry) => entry.tenderId === revision.tenderId ? revision : entry);
          }
        }
        aggregateResult.revision = Math.max(aggregateResult.revision, result.revision);
        const applied = applyAnnotationImportToNotes(workingNotes, result, new Date().toISOString());
        workingNotes = applied.overlays;
        // Merge newly imported annotations into the loaded team list for this tender (no extra GET).
        for (const entry of result.importedItems) {
          if (entry.tenderId !== item.id) continue;
          const candidate = batch.find((itemEntry) => itemEntry.note.id === entry.sourceLocalId);
          if (!candidate) continue;
          importedForCurrent.push({
            id: entry.id, tenderId: entry.tenderId, authorId: '', authorName: '',
            body: candidate.trimmedBody, visibility: 'team' as const,
            createdAt: candidate.note.createdAt, updatedAt: candidate.note.createdAt,
            editedAt: null, source: 'local' as const, canEdit: true,
          } satisfies Annotation);
        }
      }
      if (localInvalid.length > 0) {
        workingNotes = applyAnnotationImportToNotes(workingNotes, { importedItems: [], skipped: localInvalid }, new Date().toISOString()).overlays;
      }
      const changedIds = [...new Set([...Object.keys(currentNotes), ...Object.keys(workingNotes)])]
        .filter((tenderId) => JSON.stringify(currentNotes[tenderId] ?? []) !== JSON.stringify(workingNotes[tenderId] ?? []));
      onNotesChange(workingNotes);
      await persistNotesChanges(currentNotes, workingNotes, changedIds);
      if (importedForCurrent.length > 0 && itemIdRef.current === item.id) {
        setAnnotations((current) => {
          const byId = new Map(current.map((entry) => [entry.id, entry]));
          for (const entry of importedForCurrent) byId.set(entry.id, entry);
          return [...byId.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
        });
      }
      for (const revision of aggregateResult.tenderRevisions) onTenderPatch(revision.tenderId, { revision: revision.revision });
      const outcome = annotateImportResult(aggregateResult, localInvalid);
      setImportOutcome(outcome);
      setImportSummary({
        imported: aggregateResult.imported,
        skipped: aggregateResult.skipped.length + localInvalid.length,
        failedInvalid: localInvalid.length,
      });
      setImportConfirmOpen(false);
      setFailed(null);
      notify(`已导入 ${aggregateResult.imported} 条，跳过 ${aggregateResult.skipped.length + localInvalid.length} 条`);
    } catch (reason) {
      const copy = annotationErrorCard(reason, 'import');
      setCard(copy);
      const code = (reason as { code?: string })?.code ?? '';
      // Keep all local notes unchanged on whole-batch failure; retry reuses the same batch key if same content.
      const sameBatchKey = attemptKeyForRetry ?? newKey();
      setFailed(copy.showRetry ? { kind: 'import', key: sameBatchKey, ...(onlyNoteIds ? { sourceKeys: onlyNoteIds } : {}) } : null);
      if (code === 'FORBIDDEN') {
        setImportConfirmOpen(false);
        attemptedKeyRef.current = null;
        void fetchAnnotations(item.revision, { force: true });
      }
      setImportConfirmOpen(false);
    } finally {
      gateRef.current.release(gateKey);
      setImportRunning(false);
    }
  };

  const persistNotesChanges = async (
    before: Record<string, PersonalNote[]>,
    after: Record<string, PersonalNote[]>,
    changedTenderIds: string[],
  ) => {
    for (const tenderId of changedTenderIds) {
      const previous = before[tenderId] ?? [];
      const next = after[tenderId] ?? [];
      if (JSON.stringify(previous) === JSON.stringify(next)) continue;
      try {
        await store.setNotes(tenderId, next);
      } catch {
        // Main-side note validation rejected this mutation; keep the previous value in UI.
        onNotesChange({ ...latestNotesRef.current, [tenderId]: previous });
      }
    }
  };

  const confirmImport = () => {
    const gateKey = 'annotation-import';
    if (!gateRef.current.tryAcquire(gateKey)) return;
    void runImport(undefined, undefined, { gateAcquired: true });
  };

  const retrySkipped = () => {
    if (!importOutcome) return;
    const retryIds = importOutcome.skipped
      .filter((entry) => entry.reason !== 'duplicate')
      .map((entry) => entry.sourceLocalId);
    if (retryIds.length === 0) return;
    setImportOutcome(null);
    void runImport(newKey(), retryIds, { gateAcquired: false });
  };

  // ── local notes zone (existing behavior + import badges) ────────────────
  const saveLocal = async () => {
    if (!localDraft.trim()) return;
    if (containsContactData(localDraft) || (localAnchor && containsContactData(localAnchor))) {
      setCard({ title: '批注不能包含联系人或电话', detail: '请去掉联系人信息后再保存。', closeLabel: '关闭' });
      return;
    }
    const current = allNotes[item.id] ?? [];
    const now = new Date().toISOString();
    const next = localEditing
      ? current.map((note) => note.id === localEditing ? { ...note, text: localDraft.trim(), anchor: localAnchor.trim() || undefined, createdAt: now } : note)
      : [...current, { id: `note-${newKey()}`, tenderId: item.id, text: localDraft.trim(), ...(localAnchor.trim() ? { anchor: localAnchor.trim() } : {}), createdAt: now, basedOn: 0 }];
    try {
      await store.setNotes(item.id, next);
      onNotesChange({ ...allNotes, [item.id]: next });
      setLocalDraft('');
      setLocalAnchor('');
      setLocalEditing(null);
      notify('批注已保存到本机');
    } catch (reason) {
      setCard({ title: '保存失败', detail: reason instanceof Error ? reason.message : String(reason), closeLabel: '关闭' });
    }
  };

  const deleteLocalNote = async (noteId: string) => {
    const next = (allNotes[item.id] ?? []).filter((note) => note.id !== noteId);
    try {
      await store.setNotes(item.id, next);
      onNotesChange({ ...allNotes, [item.id]: next });
      notify('批注已删除');
    } catch (reason) {
      setCard({ title: '删除失败', detail: reason instanceof Error ? reason.message : String(reason), closeLabel: '关闭' });
    }
  };

  if (!annotationsEnabled) return null;

  const teamTitle = listLoading && annotations.length === 0
    ? '团队批注（加载中…）'
    : listState.complete
      ? `团队批注（${annotations.length} 条）`
      : `团队批注（已加载 ${annotations.length} 条）`;
  const bodyCount = [...body].length;
  const publishDisabled = !writeEnabled || offline || !body.trim();
  const publishTitle = offline ? '当前离线，联网后才能发布到团队' : (!writeEnabled ? '当前平台不支持团队批注写入' : undefined);

  return <section className="annotation-sections" data-testid="annotation-sections">
    {card ? <DecisionCard
      title={card.title}
      {...(card.detail ? { detail: card.detail } : {})}
      tone={card.tone ?? 'error'}
      testId="annotation-decision-card"
      actions={<>
        {card.showRefresh ? <button type="button" className="btn small primary" data-testid="annotation-card-refresh" onClick={() => void refreshLatest()}>刷新最新</button> : null}
        {card.showRetry && failed ? <button type="button" className="btn small" data-testid="annotation-card-retry" onClick={() => void retryFailed()}>重试</button> : null}
        <button type="button" className="btn small" data-testid="annotation-card-close" onClick={() => { setCard(null); setFailed(null); }}>{card.closeLabel ?? '关闭'}</button>
      </>}
    /> : null}

    <div className="annotation-team-zone" data-testid="annotation-team-zone">
      <div className="section-head"><h3>{teamTitle}</h3><span className="badge outline">团队成员可见</span></div>
      {listError ? <div className="state-banner offline" role="status" data-testid="annotation-list-error">
        {listError}
        <button type="button" className="btn small" data-testid="annotation-list-retry" onClick={() => { attemptedKeyRef.current = null; void fetchAnnotations(item.revision, { force: true }); }}>重试</button>
      </div> : null}
      {annotations.length === 0 && !listLoading ? <div className="empty-state" data-testid="annotation-team-empty"><h3>还没有团队批注</h3></div> : null}
      {annotations.length > 0 ? <div className="note-list" data-testid="annotation-team-list">{annotations.map((annotation) => {
        const isLong = annotation.body.length > 420;
        const open = expanded[annotation.id] === true;
        const shown = isLong && !open ? `${annotation.body.slice(0, 420)}…` : annotation.body;
        return <div className="note-card" key={annotation.id} data-testid="annotation-item" data-annotation-id={annotation.id}>
          <div className="nc-head">
            <span className="nc-anchor">{annotation.authorName || '某成员'}</span>
            {annotation.editedAt ? <span className="badge outline" data-testid="annotation-edited-badge">已编辑</span> : null}
            {annotation.canEdit && writeEnabled ? <>
              <button type="button" className="icon-btn" aria-label="编辑批注" data-testid={`annotation-edit-${annotation.id}`} disabled={importRunning || editingId === annotation.id} onClick={() => void openEdit(annotation)}>编辑</button>
              <button type="button" className="icon-btn" aria-label="删除批注" data-testid={`annotation-delete-${annotation.id}`} disabled={importRunning} onClick={() => void openDelete(annotation)}>删除</button>
            </> : null}
          </div>
          {editingId === annotation.id ? <div className="annotation-edit-box">
            <span className="muted">正在编辑团队批注</span>
            <textarea aria-label="编辑团队批注" value={editBody} onChange={(event) => setEditBody(event.target.value)} placeholder="修改团队可见的批注…" />
            <div className="pe-actions">
              <span>{[...editBody].length}/20000</span>
              <button type="button" className="btn primary small" data-testid="annotation-edit-save" disabled={!editBody.trim() || importRunning} onClick={() => void saveEdit()}>保存修改</button>
              <button type="button" className="btn small" onClick={() => { setEditingId(null); setEditBody(''); setEditContext(null); }}>取消</button>
            </div>
          </div> : <>
            <div className="nc-text" style={{ whiteSpace: 'pre-wrap' }}>{shown}</div>
            {isLong ? <button type="button" className="btn small ghost" onClick={() => setExpanded((current) => ({ ...current, [annotation.id]: !open }))}>{open ? '收起' : '展开'}</button> : null}
          </>}
          <div className="nc-meta">{formatWhen(annotation.createdAt)}{annotation.editedAt ? ` · 编辑于 ${formatWhen(annotation.editedAt)}` : ''}</div>
        </div>;
      })}</div> : null}
      {hasMore && nextCursor ? <button type="button" className="btn small" data-testid="annotation-load-more" disabled={loadingMore} onClick={() => void loadMoreAnnotations()}>{loadingMore ? '正在加载…' : '加载更多'}</button> : null}
      {writeEnabled ? <div className="personal-editor" data-testid="annotation-composer">
        {draftInfo ? <div className="muted" data-testid="annotation-draft-status">已恢复本机草稿（{formatWhen(draftInfo.updatedAt)}，仅本机保存）</div> : null}
        <h3>写下团队批注</h3>
        <textarea
          aria-label="团队批注"
          value={body}
          onChange={(event) => { setBody(event.target.value); setDraftError(null); scheduleDraftSave(event.target.value); }}
          placeholder="写下团队可见的批注…"
        />
        {draftError ? <div className="error-text" role="alert" data-testid="annotation-draft-error">{draftError}</div> : null}
        <div className="pe-actions">
          <span data-testid="annotation-counter">{bodyCount}/20000</span>
          <button type="button" className="btn primary small" data-testid="annotation-publish" disabled={publishDisabled} title={publishTitle} onClick={() => void handlePublishClick()}>发布给团队</button>
        </div>
      </div> : null}
    </div>

    <div className="annotation-local-zone" data-testid="annotation-local-zone">
      <div className="section-head"><h3>本机批注（{notes.length}）</h3><span className="local-tag">仅保存在本机</span></div>
      {writeEnabled ? <button type="button" className="btn small" data-testid="annotation-import-open" disabled={importRunning} onClick={() => {
        const prep = prepareAnnotationImport(allNotes, new Set(manualTenderIds));
        if (prep.noteCount === 0) { setCard({ title: '没有可导入的本机批注', detail: '已导入或已跳过的条目不会自动重发。', closeLabel: '关闭' }); return; }
        setImportConfirmOpen(true);
      }}>导入本机批注到团队…</button> : null}
      <div className="personal-editor">
        <h3>我的补充 / 修改</h3>
        <textarea aria-label="我的补充" value={localDraft} onChange={(event) => setLocalDraft(event.target.value)} placeholder="记录判断、需要确认的点…" />
        <input aria-label="批注定位" value={localAnchor} onChange={(event) => setLocalAnchor(event.target.value)} placeholder="批注定位（选填）" />
        <div className="pe-actions">
          <span>{notes.length} 条批注 · 仅保存在本机</span>
          <button type="button" className="btn primary small" disabled={!localDraft.trim() || importRunning} onClick={() => void saveLocal()}>{localEditing ? '更新' : '保存'}</button>
          {localEditing ? <button type="button" className="btn small" onClick={() => { setLocalEditing(null); setLocalDraft(''); setLocalAnchor(''); }}>取消</button> : null}
        </div>
      </div>
      {notes.length ? <div className="note-list" data-testid="local-note-list">{notes.map((note) => {
        const skipCopy = note.syncState === 'skipped' ? skippedReasonCopy(note.skipReason ?? 'unknown') : null;
        return <div className="note-card" key={note.id} data-testid="local-note-item" data-local-note-id={note.id}>
          <div className="nc-head">
            {parseDocumentAnchor(note.anchor) && onFocusOriginal
              ? <button type="button" className="nc-anchor nc-jump" title="在招标原文里定位" onClick={() => onFocusOriginal(note.anchor ?? '')}>{note.anchor}</button>
              : <span className="nc-anchor">{note.anchor || '全文补充'}</span>}
            <span className="local-tag">仅保存在本机</span>
            {note.syncState === 'imported' ? <span className="badge outline" data-testid="local-note-imported-badge">已导入</span> : null}
            {note.syncState === 'skipped' ? <span className="badge warn" data-testid="local-note-skipped-badge">未导入 · 跳过：{skipCopy}</span> : null}
            {note.syncState !== 'imported' ? <>
              <button type="button" className="icon-btn" aria-label="编辑本机批注" onClick={() => { setLocalEditing(note.id); setLocalDraft(note.text); setLocalAnchor(note.anchor ?? ''); }}>编辑</button>
              <button type="button" className="icon-btn" aria-label="删除本机批注" onClick={() => setConfirmingLocalDelete({ id: note.id, text: note.text })}>删除</button>
            </> : null}
          </div>
          <div className="nc-text">{note.text}</div>
          <div className="nc-meta">{formatWhen(note.createdAt)}{note.importedAt ? ` · 导入于 ${formatWhen(note.importedAt)}` : ''}</div>
        </div>;
      })}</div> : <div className="empty-state"><h3>还没有本机批注</h3></div>}
    </div>

    {importSummary && importOutcome ? <div data-testid="annotation-import-result">
      <DecisionCard
        title="本机批注导入结果"
        tone="info"
        testId="annotation-import-result-card"
        detail={[
          `已导入 ${importSummary.imported} 条；跳过 ${importSummary.skipped} 条`,
          ...importOutcome.groups.map((group) => `${group.copy}：${group.count} 条`),
          '跳过的批注仍保留在本机，不会自动重试。',
        ].join('\n')}
        actions={<>
          {importOutcome.skipped.some((entry) => entry.reason !== 'duplicate')
            ? <button type="button" className="btn small" data-testid="annotation-import-retry-skipped" disabled={importRunning} onClick={() => retrySkipped()}>重试跳过项</button>
            : null}
          <button type="button" className="btn small" data-testid="annotation-import-result-close" onClick={() => { setImportOutcome(null); setImportSummary(null); }}>关闭</button>
        </>}
      />
    </div> : null}

    {toast ? <NoticeStack testId="annotation-notice-stack"><NoticeToast text={toast.text} tone={toast.tone} onDismiss={() => setToast(null)} testId="annotation-toast" /></NoticeStack> : null}

    {pendingPublish ? <ConfirmModal
      title="发布团队批注"
      confirmLabel="发布给团队"
      onClose={() => setPendingPublish(null)}
      onConfirm={confirmPublish}
      testId="annotation-publish-modal"
    >
      <p>发布后，所有有雷达读权限的团队成员都能看到这条批注，作者显示为「当前登录账号」。</p>
      <p className="form-hint">取消不会发起请求。</p>
    </ConfirmModal> : null}

    {pendingDelete ? <ConfirmModal
      title="删除批注"
      confirmLabel="删除批注"
      onClose={() => setPendingDelete(null)}
      onConfirm={confirmDelete}
      testId="annotation-delete-modal"
    >
      <p>删除后团队成员将看不到这条批注。</p>
    </ConfirmModal> : null}

    {importConfirmOpen ? <ConfirmModal
      title="导入本机批注到团队"
      confirmLabel="导入到团队"
      cancelLabel="仅保留本机"
      busy={importRunning}
      onClose={() => setImportConfirmOpen(false)}
      onConfirm={confirmImport}
      testId="annotation-import-modal"
    >
      <p>{`本机有 ${importPreparation.noteCount} 条可导入批注，分布在 ${importPreparation.tenderIds.length} 条商机上。导入后归属当前账号，所有团队成员可见；已导入的不会重复创建。锚点与基于版本只保留在本机。`}</p>
    </ConfirmModal> : null}

    {confirmingLocalDelete ? <ConfirmModal
      title="删除批注"
      confirmLabel="删除"
      onClose={() => setConfirmingLocalDelete(null)}
      onConfirm={() => { const pending = confirmingLocalDelete; setConfirmingLocalDelete(null); void deleteLocalNote(pending.id); }}
      testId="local-note-delete-modal"
    >
      <p>批注只保存在本机，删除后无法恢复。</p>
    </ConfirmModal> : null}
  </section>;
}
