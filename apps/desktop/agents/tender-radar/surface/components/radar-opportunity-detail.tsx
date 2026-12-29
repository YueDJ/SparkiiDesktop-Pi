import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type OpportunityConflictCurrent, type OpportunityDetail, type OpportunityWriteResult,
  type Stage, type TenderRadarClient, type TenderTimelineItem,
} from '@sparkii/connectors';
import { formatIfMatch } from '@sparkii/connectors/src/tender-radar/index.js';
import { DecisionCard, StatusSlot } from '../../../../shared/feedback/index.js';
import { TenderRadarError, describeError } from '../api-client.js';
import { createWriteGate } from '../write-gate.js';
import {
  ACCOUNT_LINK_ORIGINAL_BUYER_NOTE, ARCHIVED_BANNER_NOTE, CONTACTS_MANAGE_IN_ACCOUNT_LABEL,
  CONTACTS_READONLY_NOTE, LOCAL_CONTACT_ISOLATION_NOTE, MULTI_TENDER_NOTE,
  UNLINKED_ACCOUNT_CONTACT_NOTE, accountDisplayName, accountMatchBaseCopy, buildOpportunityTimeline,
  creditCodeMissingMarker, formatWhen, opportunityArchiveReasonLabel, opportunityOwnerLabel,
  opportunityTitle, opportunityUpdatedAt, stageFromStatusMirror, stageLabel,
} from '../model.js';
import type { BidImportFailure, BidImportLookup } from '../bid-import.js';
import { BidImportSlot, type BidImportView } from './bid-import-slot.js';
import { Icon } from './icons.js';
import { ConfirmModal } from './radar-forms.js';

const UNCLAIMED_ARCHIVED_RESULT_HINT = '只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。';
const WON_LABEL = '已中标';
const LOST_LABEL = '未中标';

type WriteKind = 'stage' | 'rollback' | 'result' | 'archive';

interface PendingP2Write {
  kind: WriteKind;
  targetStage: Stage;
  rollback: boolean;
  note: string;
  expectedRevision: number;
  expectedArchiveState: 'active' | 'archived';
  idempotencyKey: string;
}

interface WriteCardState {
  code: string;
  title: string;
  detail?: string;
  body?: string;
  message?: string;
  current?: OpportunityConflictCurrent;
  allowedNextStages?: Stage[];
  retryable?: boolean;
  actionLabel?: string;
}

interface DetailLoadError { code?: string; message: string; status?: number }
interface TimelineError { code?: string; message: string }

function forbiddenReadCodeOf(reason: unknown): string | undefined {
  if (reason instanceof TenderRadarError && (reason.code === 'FORBIDDEN' || reason.code === 'ACCESS_DISABLED')) return reason.code;
  if (reason && typeof reason === 'object' && (reason as { status?: unknown }).status === 403) return 'FORBIDDEN';
  return undefined;
}

function networkCode(code?: string): boolean {
  return code === 'TRANSPORT_ERROR' || code === 'TIMEOUT';
}

function withPrefix(prefix: string, message: string): string {
  return message.startsWith(prefix) ? message : `${prefix}${message}`;
}

function newKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `p2-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function writeActionLabel(kind: WriteKind): string {
  if (kind === 'archive') return '归档';
  if (kind === 'result') return '回填结果';
  if (kind === 'rollback') return '管理员回退';
  return '更新阶段';
}

function applyWriteResult(current: OpportunityDetail, result: OpportunityWriteResult): OpportunityDetail {
  const next: OpportunityDetail = {
    ...current,
    id: result.opportunityId || current.id,
    opportunityId: result.opportunityId || current.opportunityId,
    tenderId: result.tenderId || current.tenderId,
    title: result.title || current.title,
    stage: result.stage ?? current.stage,
    paused: result.paused === true,
    status: result.status ?? current.status,
    archiveState: result.archiveState ?? current.archiveState,
    archivedAt: result.archivedAt ?? null,
    archiveReason: result.archiveReason ?? null,
    ownerId: result.ownerId ?? null,
    ownerName: result.ownerName ?? null,
    accountId: result.accountId ?? null,
    accountMatch: result.accountMatch ?? null,
    creditCodeMissing: result.creditCodeMissing === true,
    revision: result.revision,
    allowedNextStages: result.allowedNextStages ?? [],
    adminRollbackStages: result.adminRollbackStages ?? [],
    updatedAt: result.updatedAt || current.updatedAt,
  };
  if (result.accountId === null) {
    next.account = null;
    next.accountName = null;
    next.contacts = [];
  } else if (result.accountId !== current.accountId) {
    next.accountName = current.accountName ?? null;
  }
  if (result.archiveState === 'archived') next.archiveOverride = false;
  next.tenders = current.tenders.map((tender) => (
    tender.id === result.tenderId || (tender.isPrimary && result.tenderId === current.tenderId)
      ? {
        ...tender,
        ...(result.title ? { title: result.title } : {}),
        archiveState: result.archiveState ?? tender.archiveState,
        ...(result.stage ? { stage: result.stage } : {}),
        paused: result.paused === true,
        revision: result.revision,
      }
      : tender
  ));
  return next;
}

function applyConflictCurrent(current: OpportunityDetail, conflict: OpportunityConflictCurrent): OpportunityDetail {
  const next: OpportunityDetail = {
    ...current,
    revision: conflict.revision,
    archiveState: conflict.archiveState,
    archivedAt: conflict.archivedAt,
    archiveReason: conflict.archiveReason,
    stage: conflict.stage,
    paused: conflict.paused,
    status: conflict.status,
    ownerId: conflict.ownerId,
    ownerName: conflict.ownerName,
    accountId: conflict.accountId,
    accountMatch: conflict.accountMatch,
    creditCodeMissing: conflict.creditCodeMissing,
    allowedNextStages: conflict.allowedNextStages,
    adminRollbackStages: conflict.adminRollbackStages,
    updatedAt: conflict.updatedAt,
  };
  if (conflict.accountId === null) {
    next.account = null;
    next.accountName = null;
    next.contacts = [];
  }
  next.tenders = current.tenders.map((tender) => (
    tender.id === conflict.tenderId || (tender.isPrimary && conflict.tenderId === current.tenderId)
      ? {
        ...tender,
        archiveState: conflict.archiveState,
        stage: conflict.stage,
        paused: conflict.paused,
        revision: conflict.revision,
      }
      : tender
  ));
  return next;
}

export interface RadarOpportunityDetailProps {
  client: TenderRadarClient;
  opportunityId: string;
  entity?: OpportunityDetail | null;
  freshRevision?: number;
  offline?: boolean;
  localContactAvailable?: boolean | ((tenderId: string) => boolean);
  bidLookups?: Record<string, BidImportLookup>;
  bidBusy?: boolean;
  bidError?: string | null;
  onProbeBids?(tenderIds: string[]): void;
  onOpenOpportunity?(opportunityId: string): void;
  onRefreshCurrentOpportunity?(opportunityId: string): void;
  onImportTender?(tenderId: string): void;
  onOpenBidProject?(tenderId: string): void;
  onDismissBidError?(): void;
  onBack(): void;
  onOpenAccount(accountId: string): void;
  onOpenTender(tenderId: string): void;
  onForbidden(code?: string): void;
  onDeleteLocalContact?(ownerId: string): void;
  onNotice?(text: string): void;
  /** D1: push a successful write back into the renderer announcement cache immediately. */
  onWriteApplied?(result: OpportunityWriteResult, detail: OpportunityDetail): void;
}

export function RadarOpportunityDetail({
  client, opportunityId, offline = false, localContactAvailable = false,
  bidLookups = {}, bidBusy = false, bidError = null,
  onProbeBids, onImportTender, onOpenBidProject, onDismissBidError,
  onBack, onOpenAccount, onOpenTender, onForbidden, onDeleteLocalContact, onNotice, onWriteApplied,
}: RadarOpportunityDetailProps) {
  const [detail, setDetail] = useState<OpportunityDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<DetailLoadError | null>(null);
  const [timeline, setTimeline] = useState<TenderTimelineItem[] | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [timelineError, setTimelineError] = useState<TimelineError | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [pendingWrite, setPendingWrite] = useState<PendingP2Write | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [writeSubmitting, setWriteSubmitting] = useState(false);
  const [writeCard, setWriteCard] = useState<WriteCardState | null>(null);
  const [failedWrite, setFailedWrite] = useState<PendingP2Write | null>(null);
  const [resultDraft, setResultDraft] = useState('');
  const [selectedTenderId, setSelectedTenderId] = useState('');
  const detailEpochRef = useRef(0);
  const timelineEpochRef = useRef(0);
  const autoRefreshRef = useRef(false);
  const lastOpportunityIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const gateRef = useRef(createWriteGate());
  const onForbiddenRef = useRef(onForbidden);
  onForbiddenRef.current = onForbidden;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadDetail = useCallback(async (opts: { auto?: boolean } = {}): Promise<void> => {
    const epoch = ++detailEpochRef.current;
    if (!opts.auto) { setLoading(true); setLoadError(null); }
    try {
      const fresh = await client.getOpportunity(opportunityId);
      if (epoch !== detailEpochRef.current) return;
      setDetail(fresh);
      setLoadError(null);
      if (fresh.tenders.length > 1 && !fresh.tenders.some((tender) => tender.id === selectedTenderId)) {
        setSelectedTenderId('');
      } else if (fresh.tenders.length === 1) {
        setSelectedTenderId(fresh.tenders[0]!.id);
      }
    } catch (reason) {
      if (epoch !== detailEpochRef.current) return;
      const code = forbiddenReadCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      if (!opts.auto) {
        setLoadError({
          ...(reason instanceof TenderRadarError ? { code: reason.code, ...(reason.status ? { status: reason.status } : {}) } : {}),
          message: describeError(reason),
        });
      }
    } finally {
      if (epoch === detailEpochRef.current && !opts.auto) setLoading(false);
    }
  }, [client, opportunityId, selectedTenderId]);

  const loadTimeline = useCallback(async (): Promise<void> => {
    const epoch = ++timelineEpochRef.current;
    setTimelineLoading(true);
    setTimelineError(null);
    try {
      const events = await client.getOpportunityTimeline(opportunityId);
      if (epoch !== timelineEpochRef.current) return;
      setTimeline(events);
    } catch (reason) {
      if (epoch !== timelineEpochRef.current) return;
      const code = forbiddenReadCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      const errCode = reason instanceof TenderRadarError ? reason.code : undefined;
      setTimelineError({
        ...(errCode ? { code: errCode } : {}),
        message: errCode === 'NOT_FOUND' ? '这条商机的活动记录不存在或不可见' : withPrefix('时间线读取失败：', describeError(reason)),
      });
    } finally {
      if (epoch === timelineEpochRef.current) setTimelineLoading(false);
    }
  }, [client, opportunityId]);

  useEffect(() => {
    const changed = lastOpportunityIdRef.current !== opportunityId;
    lastOpportunityIdRef.current = opportunityId;
    if (changed) {
      setDetail(null);
      setTimeline(null);
      setWriteCard(null);
      setFailedWrite(null);
      setPendingWrite(null);
      setResultDraft('');
      autoRefreshRef.current = false;
    }
    void loadDetail();
    void loadTimeline();
  }, [opportunityId, refreshNonce]);

  useEffect(() => {
    if (!detail || !onProbeBids) return;
    const ids = detail.tenders.map((tender) => tender.id);
    if (ids.length) onProbeBids(ids);
    // Only probe once per detail tender set.
  }, [detail?.id, detail?.tenders.map((tender) => tender.id).join('|')]);

  const autoRefreshOnce = useCallback(() => {
    if (autoRefreshRef.current) return;
    autoRefreshRef.current = true;
    void loadDetail({ auto: true });
  }, [loadDetail]);

  const openModal = (kind: WriteKind, targetStage: Stage, rollback: boolean) => {
    if (!detail) return;
    autoRefreshRef.current = false;
    setValidationError(null);
    setPendingWrite({
      kind,
      targetStage,
      rollback,
      note: kind === 'result' ? resultDraft : '',
      expectedRevision: detail.revision,
      expectedArchiveState: detail.archiveState,
      idempotencyKey: newKey(),
    });
  };

  const executeWrite = async (pending: PendingP2Write): Promise<void> => {
    if (!detail) return;
    const body = pending.kind === 'archive'
      ? { reason: 'manual_abandoned' as const }
      : {
        stage: pending.targetStage,
        ...(pending.note.trim() ? { note: pending.note.trim() } : {}),
      };
    const options = { ifMatch: formatIfMatch(pending.expectedRevision), idempotencyKey: pending.idempotencyKey };
    try {
      const result = pending.kind === 'archive'
        ? await client.archiveOpportunity(opportunityId, body as { reason: 'manual_abandoned' }, options)
        : await client.updateOpportunityStage(opportunityId, body as { stage: Stage; note?: string }, options);
      if (!mountedRef.current) return;
      const applied = applyWriteResult(detail, result);
      setDetail(applied);
      onWriteApplied?.(result, applied);
      setWriteCard(null);
      setFailedWrite(null);
      setPendingWrite(null);
      setValidationError(null);
      if (pending.kind === 'result') setResultDraft('');
      onNotice?.(pending.kind === 'archive' ? '已归档' : '已更新');
      // 写成功只重新拉时间线（不重读详情/不覆盖回包字段）：新事件来自服务端，旧时间线在刷新期间保留。
      // loadTimeline 用递增 epoch 丢弃迟到的旧响应，写成功与手动刷新/初始加载并发也不会用旧结果覆盖新结果。
      void loadTimeline();
    } catch (reason) {
      if (!mountedRef.current) return;
      const err = reason instanceof TenderRadarError ? reason : undefined;
      const code = err?.code ?? 'INTERNAL_ERROR';
      const message = describeError(reason);
      const okRetry = code === 'TRANSPORT_ERROR' || code === 'TIMEOUT' || code === 'SERVICE_UNAVAILABLE' || code === 'INTERNAL_ERROR' || !err;
      const current = err?.opportunityCurrent;
      if (current) {
        setDetail((prev) => prev ? applyConflictCurrent(prev, current) : prev);
      }
      if (code === 'REVISION_CONFLICT') {
        const summary = current ? conflictOpportunitySummary(current, detail) : undefined;
        setWriteCard({
          code, title: '这条商机已被其他人更新',
          ...(summary ? { detail: summary } : {}),
          body: '你的操作没有提交，输入和草稿已保留。',
          current, actionLabel: writeActionLabel(pending.kind),
        });
        setFailedWrite(null);
        autoRefreshOnce();
      } else if (code === 'TENDER_ARCHIVED') {
        setDetail((prev) => prev ? { ...prev, archiveState: 'archived' } : prev);
        setWriteCard({
          code, title: '这条商机已归档',
          body: `归档后仅支持结果回填、追加批注、提交反馈与导出；${writeActionLabel(pending.kind)}没有提交。`,
          current, actionLabel: writeActionLabel(pending.kind),
        });
        setFailedWrite(null);
        autoRefreshOnce();
      } else if (code === 'TENDER_DELETED') {
        setWriteCard({
          code, title: '内容已下线',
          body: '这条商机已从平台删除，无法继续操作。已导入的标书项目仍可在本机打开。',
          current,
        });
        setFailedWrite(null);
      } else if (code === 'STAGE_TRANSITION_INVALID') {
        setWriteCard({
          code, title: '这次阶段变更没有提交',
          detail: err?.allowedNextStages?.length
            ? `服务端允许的下一步：${err.allowedNextStages.map((stage) => stageLabel(stage)).join('、')}`
            : '服务端允许的下一步：无',
          body: '服务端不允许当前阶段到目标阶段；可用的下一步已按最新状态刷新。',
          current, allowedNextStages: err?.allowedNextStages,
          actionLabel: writeActionLabel(pending.kind),
        });
        setFailedWrite(null);
        autoRefreshOnce();
      } else if (code === 'PAUSED_REQUIRES_FOLLOWING') {
        setWriteCard({
          code, title: '已暂停仅适用于跟进阶段',
          body: '这次阶段变更没有提交；请选择合法目标后重试。',
        });
        setFailedWrite(null);
      } else if (code === 'FORBIDDEN' || code === 'ACCESS_DISABLED') {
        const archivedUnclaimedResult = pending.kind === 'result' && pending.expectedArchiveState === 'archived';
        setWriteCard({
          code, title: '没有权限执行这次操作',
          body: archivedUnclaimedResult || message === UNCLAIMED_ARCHIVED_RESULT_HINT
            ? UNCLAIMED_ARCHIVED_RESULT_HINT
            : (message && message !== 'FORBIDDEN' && message !== 'ACCESS_DISABLED'
              ? message
              : '当前账号没有操作团队商机的权限，请联系管理员或切换账号。'),
        });
        setFailedWrite(null);
      } else if (code === 'NOT_FOUND') {
        setWriteCard({
          code, title: '这条商机不存在或不可见',
          body: '这次操作没有提交，输入和草稿已保留。',
        });
        setFailedWrite(null);
        autoRefreshOnce();
      } else if (code === 'PRECONDITION_REQUIRED') {
        setWriteCard({
          code, title: '需要先刷新这条商机再操作',
          ...(current ? { detail: conflictOpportunitySummary(current, detail) } : {}),
          body: '这次操作没有提交。请刷新最新内容后重新确认。',
          current,
        });
        setFailedWrite(null);
        autoRefreshOnce();
      } else if (code === 'IDEMPOTENCY_CONFLICT') {
        setWriteCard({
          code, title: '请求标识冲突',
          body: '请求标识冲突，本次操作没有提交。请重新发起这次操作。',
        });
        setFailedWrite(null);
      } else if (code === 'VALIDATION_ERROR') {
        setWriteCard({ code, title: '提交的内容不符合要求', body: message });
        setFailedWrite(null);
      } else if (okRetry) {
        setFailedWrite(pending);
        setWriteCard({ code, title: '这次操作没有提交', body: `跟进保存失败：${message}`, retryable: true });
      } else {
        setWriteCard({ code, title: '这次操作没有提交', body: message });
        setFailedWrite(null);
      }
    }
  };

  const gateKeyOf = (pending: PendingP2Write) => `${pending.kind}:${opportunityId}`;

  const confirmWrite = () => {
    const pending = pendingWrite;
    if (!pending) return;
    if (offline) {
      setValidationError('当前离线，联网后才能提交');
      return;
    }
    if (pending.kind === 'result' && [...pending.note.trim()].length > 4000) {
      setValidationError('结果说明不能超过 4000 字');
      return;
    }
    const key = gateKeyOf(pending);
    if (!gateRef.current.tryAcquire(key)) return;
    setPendingWrite(null);
    setValidationError(null);
    setWriteSubmitting(true);
    void executeWrite(pending).finally(() => {
      gateRef.current.release(key);
      if (mountedRef.current) setWriteSubmitting(false);
    });
  };

  const retryWrite = () => {
    const pending = failedWrite;
    if (!pending) return;
    if (offline) {
      setWriteCard({ code: 'OFFLINE', title: '当前离线，联网后才能提交', body: '当前离线，联网后才能提交' });
      return;
    }
    const key = gateKeyOf(pending);
    if (!gateRef.current.tryAcquire(key)) return;
    setWriteCard(null);
    setWriteSubmitting(true);
    void executeWrite(pending).finally(() => {
      gateRef.current.release(key);
      if (mountedRef.current) setWriteSubmitting(false);
    });
  };

  const refreshLatest = async () => {
    await loadDetail();
  };

  const timelineEntries = useMemo(() => timeline ? buildOpportunityTimeline(timeline) : [], [timeline]);
  const modalCopy = pendingWrite ? writeConfirmCopyFor(pendingWrite, detail) : null;

  if (!detail && loading) {
    return <div className="crm-opportunity-detail" data-testid="crm-opportunity-detail">
      <button type="button" className="back-btn" onClick={onBack}><Icon name="arrow" style={{ transform: 'rotate(180deg)' }} />返回列表</button>
      <StatusSlot testId="opp-detail-loading" tone="info" text="正在加载跟进…" />
    </div>;
  }
  if (!detail) {
    const offlineEmpty = loadError && networkCode(loadError.code);
    return <div className="crm-opportunity-detail" data-testid="crm-opportunity-detail">
      <button type="button" className="back-btn" onClick={onBack}><Icon name="arrow" style={{ transform: 'rotate(180deg)' }} />返回列表</button>
      {offlineEmpty
        ? <DecisionCard tone="error" testId="opp-detail-offline" title="当前离线，暂时无法读取平台数据" actions={<button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重试</button>} />
        : <DecisionCard tone="error" testId="opp-detail-error-card" title="跟进读取失败" detail={loadError ? withPrefix('跟进读取失败：', loadError.message) : '跟进读取失败'}
          actions={<>
            <button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重试</button>
            <button type="button" className="btn small ghost" onClick={onBack}>关闭</button>
          </>} />}
    </div>;
  }

  const mirror = detail.stage ? undefined : stageFromStatusMirror(detail.status);
  const stage = detail.stage ?? mirror?.stage ?? 'lead';
  const paused = detail.stage ? detail.paused === true : mirror?.paused === true;
  const archived = detail.archiveState === 'archived';
  const accountName = accountDisplayName(detail.account, detail.accountName);
  const accountClickable = detail.accountId !== null && detail.account !== null;
  const owner = opportunityOwnerLabel(detail.ownerName, detail.ownerId);
  const hasLocalContact = typeof localContactAvailable === 'function' ? localContactAvailable(detail.tenderId) : localContactAvailable;
  const matchCopy = accountMatchBaseCopy(detail.accountMatch);
  const creditMissing = creditCodeMissingMarker(detail.creditCodeMissing);
  const archiveReasonLabel = opportunityArchiveReasonLabel(detail.archiveReason);
  const normalTargets = archived ? [] : detail.allowedNextStages.filter((target) => target !== 'won' && target !== 'lost');
  const resultTargets = detail.allowedNextStages.filter((target) => target === 'won' || target === 'lost');

  return <div className="crm-opportunity-detail" data-testid="crm-opportunity-detail">
    <button type="button" className="back-btn" onClick={onBack}><Icon name="arrow" style={{ transform: 'rotate(180deg)' }} />返回列表</button>
    {loadError ? <div role="alert"><DecisionCard
      tone="error" testId="opp-detail-error-card" title="跟进读取失败"
      detail={withPrefix('跟进读取失败：', loadError.message)}
      actions={<>
        <button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重试</button>
        <button type="button" className="btn small ghost" data-testid="opp-detail-error-close" onClick={() => setLoadError(null)}>关闭</button>
      </>}
    /></div> : null}
    {writeCard ? <div role="alert" className="radar-conflict-slot">
      <DecisionCard
        tone="error"
        testId="radar-conflict-card"
        title={writeCard.title}
        detail={[writeCard.detail, writeCard.body].filter(Boolean).join(' · ') || undefined}
        actions={<>
          {writeCard.retryable ? <button type="button" className="btn small primary" data-testid="opp-write-retry" disabled={offline} title={offline ? '当前离线，联网后才能提交' : undefined} onClick={retryWrite}>重试</button> : null}
          {['REVISION_CONFLICT', 'PRECONDITION_REQUIRED', 'STAGE_TRANSITION_INVALID', 'NOT_FOUND'].includes(writeCard.code)
            ? <button type="button" className="btn small primary" data-testid="conflict-refresh" onClick={() => void refreshLatest()}>刷新最新</button> : null}
          {writeCard.code === 'TENDER_ARCHIVED' ? <button type="button" className="btn small" data-testid="conflict-back-list" onClick={() => { setWriteCard(null); onBack(); }}>返回列表</button> : null}
          {writeCard.code === 'TENDER_DELETED' ? <button type="button" className="btn small" data-testid="conflict-back-list" onClick={() => { setWriteCard(null); onBack(); }}>返回列表</button> : null}
          <button
            type="button"
            className="btn small"
            data-testid="conflict-close"
            onClick={() => { setWriteCard(null); setFailedWrite(null); if (writeCard.code === 'TENDER_DELETED') onBack(); }}
          >{writeCard.code === 'REVISION_CONFLICT' || writeCard.code === 'PRECONDITION_REQUIRED' ? '取消' : writeCard.code === 'TENDER_ARCHIVED' ? '知道了' : writeCard.code === 'IDEMPOTENCY_CONFLICT' ? '知道了' : '关闭'}</button>
        </>}
      />
    </div> : null}

    <section className="opportunity-detail-card" data-testid="opp-header">
      <div className="section-head">
        <div>
          <h1>{opportunityTitle(detail.title)}</h1>
          <div className="opportunity-meta">
            {accountClickable
              ? <button type="button" className="link-btn" onClick={() => onOpenAccount(detail.accountId!)}>{accountName}</button>
              : <span data-testid="opp-account-name">{accountName}</span>}
            <span className="sep">·</span>
            <span className="status-pill" data-testid="opp-stage-pill">{stageLabel(stage)}</span>
            {stage === 'following' && paused ? <span className="badge outline" data-testid="opp-paused-badge">已暂停</span> : null}
            {archived ? <span className="badge outline" data-testid="opp-archived-badge">已归档</span> : null}
            {mirror?.hint && !detail.stage ? <span className="muted" title={mirror.hint}>旧状态字段</span> : null}
          </div>
          {matchCopy ? <div className="opportunity-match-hint" data-testid="opp-match-hint">
            <span>{matchCopy}</span>
            {creditMissing ? <span className="badge outline" data-testid="opp-credit-missing">{creditMissing}</span> : null}
          </div> : null}
          <div className="muted">负责人：<span>{owner.value}</span><span className="sep">·</span>更新于 {opportunityUpdatedAt(detail.updatedAt)}{detail.stageChangedAt ? ` · 阶段更新于 ${formatWhen(detail.stageChangedAt) || detail.stageChangedAt}` : ''}</div>
        </div>
        <div className="heading-actions">
          <button type="button" className="btn" aria-label="刷新" onClick={() => setRefreshNonce((value) => value + 1)} disabled={loading}>刷新</button>
        </div>
      </div>
    </section>

    {archived ? <section className="opportunity-archive-banner" data-testid="opp-archive-banner">
      <p>{ARCHIVED_BANNER_NOTE}</p>
      {archiveReasonLabel ? <p data-testid="opp-archive-reason">归档原因：<span>{archiveReasonLabel}</span></p> : null}
    </section> : null}

    <section className="opportunity-bid-card" data-testid="opp-bid">
      <h3>下一步 · 导入标书写作</h3>
      {detail.tenders.length > 1 ? <label className="field">选择要导入的公告
        <select aria-label="选择要导入的公告" value={selectedTenderId} onChange={(event) => setSelectedTenderId(event.target.value)}>
          <option value="">请选择公告</option>
          {detail.tenders.map((tender) => <option key={tender.id} value={tender.id}>{tender.isPrimary ? `主公告 · ${tender.title}` : tender.title}</option>)}
        </select>
      </label> : detail.tenders[0] ? <p data-testid="opp-single-tender-title">公告：{detail.tenders[0].title}</p> : null}
      {detail.tenders.length > 1 && !selectedTenderId ? <p className="muted" data-testid="opp-select-tender-hint">请先选择要导入的具体公告</p> : null}
      {(() => {
        const chosen = selectedTenderId ? bidLookups[selectedTenderId] : null;
        const failure: BidImportFailure | null = bidError ? {
          family: 'F2', channel: 'card', message: '导入没有完成', detail: bidError, code: 'IMPORT_FAILED', retryable: true,
        } : null;
        const view: BidImportView = chosen
          ? { kind: 'imported', project: chosen }
          : bidBusy
            ? { kind: 'working', phase: 'creating' }
            : failure
              ? { kind: 'failed', failure }
              : { kind: 'idle' };
        return <BidImportSlot
          view={view}
          available={Boolean(selectedTenderId) && !offline}
          reconnectAvailable={false}
          onImport={() => { if (selectedTenderId && !bidBusy) onImportTender?.(selectedTenderId); }}
          onOpen={() => { if (selectedTenderId && chosen) onOpenBidProject?.(selectedTenderId); }}
          onReconnect={() => undefined}
          onGoToBidWriting={() => undefined}
          onDismissFailure={() => onDismissBidError?.()}
          onOpenExisting={() => { if (selectedTenderId) onOpenBidProject?.(selectedTenderId); }}
          onDismissConflict={() => undefined}
          onNewCopy={() => { if (selectedTenderId) onImportTender?.(selectedTenderId); }}
          onRequestNewCopy={() => { if (selectedTenderId) onImportTender?.(selectedTenderId); }}
        />;
      })()}
      {bidError ? <DecisionCard tone="error" testId="opp-bid-error" title="导入没有完成" detail={bidError} actions={<button type="button" className="btn small ghost" onClick={onDismissBidError}>关闭</button>} /> : null}
    </section>

    <section className="opportunity-stage-card" data-testid="opp-stage-card">
      <h3>阶段</h3>
      <p>当前阶段：<b>{stageLabel(stage)}</b>{stage === 'following' && paused ? <span className="badge outline">已暂停</span> : null}</p>
      {archived ? <p className="muted" data-testid="opp-archived-stage-note">已归档 · 仅可回填中标/未中标结果</p> : null}
      <div className="stage-actions">
        {normalTargets.map((target) => (
          <button
            key={target}
            type="button"
            className="btn small"
            data-testid={`opp-stage-${target}`}
            disabled={offline || writeSubmitting}
            title={offline ? '当前离线，联网后才能提交' : undefined}
            onClick={() => openModal('stage', target, false)}
          >{stageLabel(target)}</button>
        ))}
      </div>
      {detail.adminRollbackStages.length > 0 ? <div className="stage-rollback-group" data-testid="opp-rollback-group">
        <h4>管理员回退</h4>
        <div className="stage-actions">
          {detail.adminRollbackStages.map((target) => (
            <button
              key={target}
              type="button"
              className="btn small"
              data-testid={`opp-rollback-${target}`}
              disabled={offline || writeSubmitting}
              title={offline ? '当前离线，联网后才能提交' : undefined}
              onClick={() => openModal('rollback', target, true)}
            >{stageLabel(target)}</button>
          ))}
        </div>
      </div> : null}
    </section>

    {!archived ? <div className="stage-archive-action" data-testid="opp-archive-action">
      <button
        type="button"
        className="btn small danger"
        data-testid="opp-archive-button"
        disabled={offline || writeSubmitting}
        title={offline ? '当前离线，联网后才能提交' : undefined}
        onClick={() => openModal('archive', detail.stage ?? stage, false)}
      >放弃并归档</button>
    </div> : null}

    <section className="opportunity-result-card" data-testid="opp-result">
      <h3>结果回填</h3>
      {archived && detail.ownerId === null ? <p className="archived-result-hint" data-testid="opp-unclaimed-archived-hint">{UNCLAIMED_ARCHIVED_RESULT_HINT}</p> : null}
      {resultTargets.length === 0 ? <p className="muted" data-testid="opp-result-empty">{archived ? '当前阶段没有可回填的结果。' : '推进到已投标后可回填结果。'}</p> : null}
      <div className="stage-actions">
        {resultTargets.map((target) => (
          <button
            key={target}
            type="button"
            className="btn small primary"
            data-testid={`opp-result-${target}`}
            disabled={offline || writeSubmitting}
            title={offline ? '当前离线，联网后才能提交' : undefined}
            onClick={() => openModal('result', target, false)}
          >{target === 'won' ? '回填中标结果' : '未中标结果'}</button>
        ))}
      </div>
    </section>

    <section className="opportunity-tenders-card" data-testid="opp-tenders">
      <h3>关联公告</h3>
      {detail.tenders.length > 1 ? <p className="muted" data-testid="opp-multi-tender-note">{MULTI_TENDER_NOTE}</p> : null}
      <p className="muted">客户：{accountName} · {ACCOUNT_LINK_ORIGINAL_BUYER_NOTE}</p>
      <div className="tender-cards">
        {detail.tenders.map((tender) => (
          <button
            key={tender.id}
            type="button"
            className="tender-card"
            data-testid={`opp-tender-${tender.id}`}
            onClick={() => onOpenTender(tender.id)}
          >
            <b>{tender.title}</b>
            {tender.isPrimary ? <span className="badge outline">主公告</span> : null}
            <span className="status-pill">{stageLabel(tender.stage)}</span>
            {tender.stage === 'following' && tender.paused ? <span className="badge outline">已暂停</span> : null}
            {tender.archiveState === 'archived' ? <span className="badge outline">已归档</span> : null}
            <span className="muted">r{tender.revision}</span>
          </button>
        ))}
      </div>
    </section>

    <section className="opportunity-contacts-card" data-testid="opp-contacts">
      <h3>联系人</h3>
      {detail.accountId === null ? <p data-testid="opp-no-account-contacts">{UNLINKED_ACCOUNT_CONTACT_NOTE}</p> : <>
        {detail.contacts.length === 0 ? <p data-testid="opp-contacts-empty">还没有联系人</p> : <ul className="contact-list">
          {detail.contacts.map((contact) => (
            <li key={contact.id} data-testid={`opp-contact-${contact.id}`}>
              <b>{contact.name}</b>
              {contact.isPrimary ? <span className="badge outline">主要联系人</span> : null}
              {contact.title ? <span>{contact.title}</span> : null}
              {contact.phone ? <span>{contact.phone}</span> : null}
              {contact.email ? <span>{contact.email}</span> : null}
              {contact.wechat ? <span>{contact.wechat}</span> : null}
              {contact.note ? <span>{contact.note}</span> : null}
            </li>
          ))}
        </ul>}
        <button type="button" className="link-btn" data-testid="opp-manage-contacts" onClick={() => onOpenAccount(detail.accountId!)}>{CONTACTS_MANAGE_IN_ACCOUNT_LABEL}</button>
        {archived ? <p className="muted" data-testid="opp-contacts-archived-note">{CONTACTS_READONLY_NOTE}</p> : null}
      </>}
      {hasLocalContact ? <details className="local-contacts" data-testid="opp-local-contacts">
        <summary>本机联系人（仅本机）</summary>
        <p>{LOCAL_CONTACT_ISOLATION_NOTE}</p>
        <button type="button" className="btn small" onClick={() => onDeleteLocalContact?.(detail.tenderId)}>删除本机联系人</button>
      </details> : null}
    </section>

    <section className="opportunity-timeline-card" data-testid="opp-timeline">
      <h3>活动时间线</h3>
      {timelineLoading ? <StatusSlot testId="opp-timeline-loading" tone="info" text="正在加载时间线…" /> : null}
      {timelineError ? (timelineError.code === 'NOT_FOUND'
        ? <DecisionCard tone="error" testId="opp-timeline-not-found" title="这条商机的活动记录不存在或不可见" actions={<button type="button" className="btn small ghost" data-testid="opp-timeline-error-close" onClick={() => setTimelineError(null)}>关闭</button>} />
        : <DecisionCard tone="error" testId="opp-timeline-error" title="时间线读取失败" detail={timelineError.message}
          actions={<>
            <button type="button" className="btn small" onClick={() => void loadTimeline()}>重试</button>
            <button type="button" className="btn small ghost" data-testid="opp-timeline-error-close" onClick={() => setTimelineError(null)}>关闭</button>
          </>} />) : null}
      {!timelineLoading && !timelineError && timeline !== null && timelineEntries.length === 0 ? <p className="muted" data-testid="opp-timeline-empty">还没有活动记录</p> : null}
      {timelineEntries.length > 0 ? <ul className="change-feed">
        {timelineEntries.map((entry) => (
          <li key={entry.id} data-testid="change-entry" data-change-kind={entry.kind ?? entry.id}>
            <div className="change-main">
              <b data-testid="change-title" title={entry.hint}>{entry.title}</b>
              {entry.badge ? <span className="badge outline" data-testid="change-badge">{entry.badge}</span> : null}
              {entry.actorName ? <span className="muted">{entry.actorName}</span> : null}
              <span className="muted">{formatWhen(entry.at) || entry.at}</span>
            </div>
            {entry.detail ? <p data-testid="change-detail">{entry.detail}</p> : null}
            {entry.details?.length ? <ul>{entry.details.map((line, index) => <li key={`${entry.id}-${index}`}>{line}</li>)}</ul> : null}
          </li>
        ))}
      </ul> : null}
    </section>

    <section className="opportunity-p1-links" data-testid="opp-p1-links">
      <p className="muted">团队详评、批注、原文、附件、历史 L3、相似案例请在关联公告详情中查看。</p>
      {detail.tenders[0] ? <button type="button" className="btn small" onClick={() => onOpenTender(detail.tenders[0]!.id)}>打开关联公告详情</button> : null}
    </section>

    {pendingWrite && modalCopy ? <ConfirmModal
      title={modalCopy.title}
      confirmLabel={modalCopy.confirmLabel}
      busy={writeSubmitting}
      onClose={() => { setPendingWrite(null); setValidationError(null); }}
      onConfirm={confirmWrite}
    >
      <p className="confirm-body" data-testid="write-confirm-body">{modalCopy.body}</p>
      {detail && detail.revision !== pendingWrite.expectedRevision ? <p className="crm-field-hint" data-testid="opp-stale-revision-hint">这个商机刚刚有更新，请关闭后重新打开。平台已有新版本（r{pendingWrite.expectedRevision}→r{detail.revision}）；确认后将按 r{pendingWrite.expectedRevision} 校验，如提示冲突请刷新后重试。</p> : null}
      {pendingWrite.kind === 'result' ? <div className="field full">
        <label htmlFor="opp-result-note">结果说明（选填，≤4000 字）</label>
        <textarea
          id="opp-result-note"
          aria-label="结果说明（选填，≤4000 字）"
          value={pendingWrite.note}
          rows={3}
          onChange={(event) => {
            const value = event.target.value;
            setValidationError(null);
            setResultDraft(value);
            setPendingWrite((current) => current ? { ...current, note: value } : current);
          }}
        />
        {validationError ? <DecisionCard title={validationError} tone="error" testId="opp-note-error" actions={<button type="button" className="btn small ghost" onClick={() => setValidationError(null)}>关闭</button>} /> : null}
      </div> : validationError ? <DecisionCard title={validationError} tone="error" testId="opp-modal-error" actions={<button type="button" className="btn small ghost" onClick={() => setValidationError(null)}>关闭</button>} /> : null}
      <p className="crm-field-hint" data-testid="opp-modal-hint">{pendingWrite.kind === 'result' ? '结果说明 trim 后按 Unicode 码点不超过 4000 字；超出会在本地拦截，不发起请求。' : pendingWrite.kind === 'archive' ? '归档后仅可回填中标/未中标结果；原因固定为主动放弃。' : '阶段目标只按服务端允许项提交；桌面不发送 paused 字段。'}</p>
      <p className="form-hint">取消不会发起任何请求。</p>
    </ConfirmModal> : null}
  </div>;
}

function conflictUpdatedAt(value: string): string {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return value.slice(0, 16);
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function conflictOpportunitySummary(current: OpportunityConflictCurrent, detail: OpportunityDetail | null): string {
  const account = current.accountId === null ? '未关联客户' : (detail?.account?.name ?? detail?.accountName ?? '未关联客户');
  const owner = opportunityOwnerLabel(current.ownerName, current.ownerId).value;
  return `最新版本 r${current.revision} · 阶段 ${stageLabel(current.stage)} · 客户 ${account} · 认领：${owner} · 更新于 ${conflictUpdatedAt(current.updatedAt)}`;
}

function writeConfirmCopyFor(pending: PendingP2Write, detail: OpportunityDetail | null): { title: string; body: string; confirmLabel: string } {
  if (pending.kind === 'archive') {
    return {
      title: '放弃并归档',
      body: '归档后仅支持回填中标/未中标结果、追加批注、提交反馈与导出；不能推进阶段、认领或生成新详评。',
      confirmLabel: '确认归档',
    };
  }
  if (pending.kind === 'rollback') {
    return {
      title: '管理员回退阶段',
      body: `将把阶段回退为「${stageLabel(pending.targetStage)}」，本次回退会记录审计，并在时间线标记为管理员回退。`,
      confirmLabel: '确认回退',
    };
  }
  if (pending.kind === 'result') {
    const label = pending.targetStage === 'won' ? WON_LABEL : LOST_LABEL;
    const archived = detail?.archiveState === 'archived';
    if (archived) {
      return {
        title: pending.targetStage === 'won' ? '回填中标结果' : '回填未中标结果',
        body: `把结果回填为「${label}」；归档商机只能回填中标或未中标结果，其它状态不可改。`,
        confirmLabel: '确认回填',
      };
    }
    return {
      title: '更新跟进状态',
      body: `把跟进状态改为「${label}」，可附一条结果说明（≤4000 字）。不新建分析、不改商机其它内容。`,
      confirmLabel: '确认更新',
    };
  }
  return {
    title: '更新跟进阶段',
    body: `把阶段改为「${stageLabel(pending.targetStage)}」。阶段变更会同步平台商机状态；不新建分析、不改公告原文。`,
    confirmLabel: '确认更新',
  };
}
