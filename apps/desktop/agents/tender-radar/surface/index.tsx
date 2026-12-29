import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AgentSurfaceProps } from '../../../src/surface/contract.js';
import { useAgentSession } from '../../../src/surface/use-agent-session.js';
import { useSessionApprovals } from '../../../src/trust/ApprovalInbox.js';
import { ApprovalCard } from '../../../src/trust/ApprovalCard.js';
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';
import { TenderRadarError, buildTenderSearchQuery, formatIfMatch, hasTenderServerSearchCriteria, tenderSearchCursorKind } from '@sparkii/connectors/src/tender-radar/index.js';
import type { AnalysisStatus, AnnotationImportResult, NewsDetailItem, NewsItem, Tender, TenderConflictCurrent, TenderWriteLifecycle, Usage } from '@sparkii/connectors';
import { Icon } from './components/icons.js';
import { RadarList, type RadarCounts, type RadarFacets, type RemovedRow } from './components/radar-list.js';
import { RadarOpportunities } from './components/radar-opportunities.js';
import { RadarOpportunityDetail } from './components/radar-opportunity-detail.js';
import { RadarAccounts } from './components/radar-accounts.js';
import { RadarDetail, type AttachmentBytes, type AttachmentCopy, type DetailActions } from './components/radar-detail.js';
import { TenderForbiddenPanel, TenderRemovedPanel } from './components/radar-state-panels.js';
import { RadarAnnotations } from './components/radar-annotations.js';
import {
  annotateImportResult, applyAnnotationImportToNotes, chunkBatches, invalidNotesToSkipped, prepareAnnotationImport,
  type AnnotationCapabilitiesView, type AnnotationImportOutcome,
} from './annotation.js';
import { createWriteGate } from './write-gate.js';
import { ConfirmModal as FeedbackConfirmModal, DecisionCard, NoticeStack, NoticeToast } from '../../../shared/feedback/index.js';
import { ImportedProjectFallback } from './components/imported-fallback.js';
import { RadarChatSurface } from './components/radar-chat-surface.js';
import { ConfirmModal, ManualDrawer, type ManualInput } from './components/radar-forms.js';
import { Ticker } from './components/radar-ticker.js';
import { NewsDetailModal, RadarNewsPanel, type NewsDetailView, type NewsFilter, type NewsPanelError } from './components/radar-news-panel.js';
import { ContextChip } from './components/context-chip.js';
import { ChatHeadMenu } from './components/chat-head-menu.js';
import { SessionHistoryPanel, type SessionHistoryRow } from './components/session-history-panel.js';
import { PrivacyLock, privacyAnnouncement } from './components/privacy-lock.js';
import { describeError, platformApi, RadarApi } from './api-client.js';
import { AnalysisTaskStore, analysisMatchesTarget, taskViewOf, type AnalysisTaskEntry } from './analysis-task-store.js';
import { AnalysisSubscriptionSupervisor, type AnalysisSupervisorTiming } from './analysis-subscription-supervisor.js';
import { BID_IMPORT_AGENT, createBidImporter, type BidImportLookup } from './bid-import.js';
import { BidImportSlot } from './components/bid-import-slot.js';
import { useBidImport } from './components/use-bid-import.js';
import { PersonalStore } from './personal-store.js';
import {
  legacyAttachmentCachePath, readLocalAttachmentCopyBytes, readTeamAttachmentBytes, teamAttachmentTenderMeta,
} from './attachment-cache.js';
import { sessionDisplayName, relativeTimeLabel } from '../../../src/session-display-name.js';
import {
  DEFAULT_FILTERS, GENERATE_CONFIRM_NOTE, LOCAL_STATUS_NAMES, legacyStatusBlockedReason, analysisQuota, attachmentName, buildViewSnapshot, containsContactData, contextOptions, contextSwitchNote, dailyQuota, daysLeft, filterOpportunities, unconfiguredChatReason, unconfiguredRadarCopy,
  isPrivate, localExport, NEWS_PAGE_LIMIT, newsTickerState, parseAnnouncementLocally, partialNotice, quotaFailureCopy, quotaScopeNote, quotaWarning, redactContactData, safeFilename, scoreLocally, summarizeFilters, teamAttachments, unreadCount, usageForbidden,
  writeConfirmCopy,
  type AnnotationDraft, type ContextMode, type DailyQuotaAccess, type Filters, type LocalAttachment, type LocalFollowUpStatus, type Opportunity, type PersonalNote, type PrivacyFlags,
  type PrivateOpportunity,
} from './model.js';
import { privacyTransition } from './privacy-session.js';
import { createSendGuard } from './send-guard.js';
import { radarCapabilityGates, type RadarCapabilitySnapshotLike } from './capability-gates.js';
import {
  applyOpportunityWriteToTender, applyWriteLifecycle, clearReleasedOwner, conflictCardCopy, isArchivedTeam, isTenderLevelNotFound, mergeConflictCurrentIntoTender,
  type ConflictAction, type ConflictCardState,
} from './conflict.js';
import { adoptionPrivacy, historyContextLabel, parseSessionRecord, samePrivacy, sortSessionsRecentFirst, type LastContext } from './session-history.js';
import {
  ChatDetailLevelMenu,
  DEFAULT_CHAT_DETAIL_LEVEL,
  isChatDetailLevel,
  isComposing,
  saveChatDetailLevel,
  type ChatDetailLevel,
} from '@sparkii/ui';
import '../../../shared/feedback/feedback.css';
import './radar.css';

/** 聊天面板开关的存档键：同一台机器上回访招标雷达页读回上次的开关，首次进页面是收起。
 *  导出是给测试用的单一口径：改 key 的时候测试跟着改，而不是两边各存一份字符串、
 *  改完还各自绿着。 */
export const CHAT_OPEN_STORAGE_KEY = 'radar:chatOpen';
function readChatOpen(): boolean {
  try { return localStorage.getItem(CHAT_OPEN_STORAGE_KEY) === 'open'; } catch { return false; }
}
/** Read-403 code from renderer errors or coordinator results; preserves ACCESS_DISABLED over FORBIDDEN. */
function forbiddenReadCodeOf(reason: unknown): 'FORBIDDEN' | 'ACCESS_DISABLED' | undefined {
  const source = reason && typeof reason === 'object' ? reason as { code?: unknown; status?: unknown } : null;
  const raw = source ? String(source.code ?? '') : '';
  const upper = raw.toUpperCase();
  const status = source?.status;
  if (upper === 'ACCESS_DISABLED' || upper === 'PLATFORM_ACCESS_DISABLED') return 'ACCESS_DISABLED';
  if (upper === 'FORBIDDEN' || status === 403) return 'FORBIDDEN';
  return undefined;
}
function isNetworkSyncCode(code: string | undefined): boolean {
  return code === 'TRANSPORT_ERROR' || code === 'TIMEOUT' || code === 'CONNECTOR_IO';
}
const PLATFORM_SYNC_ERROR_CODES = new Set(['SERVICE_UNAVAILABLE', 'INTERNAL_ERROR', 'HTTP_ERROR', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'SOURCE_UNAVAILABLE']);
/** Human copy for coordinator/lifecycle sync failures; never surfaces raw status/code enums. */
function syncFailureCopy(code: string | undefined, status: string, message?: string): string {
  const rawCode = (code ?? '').trim();
  const upperCode = rawCode.toUpperCase();
  const lowerCode = rawCode.toLowerCase();
  const enumStatuses = new Set(['synced', 'offline_stale', 'rebuilding', 'forbidden', 'auth_required', 'legacy', 'capability_unknown', 'identity_unconfirmed', 'rate_limited', 'validation_error', 'unavailable']);
  const usableCode = rawCode && !enumStatuses.has(lowerCode) && lowerCode !== status.toLowerCase() ? rawCode : '';
  if (upperCode && PLATFORM_SYNC_ERROR_CODES.has(upperCode)) {
    return `平台服务出错（${upperCode}）：平台服务暂时不可用，请稍后重试。`;
  }
  if (usableCode) {
    try {
      const copy = describeError(new TenderRadarError(usableCode as never, ''));
      if (copy && !copy.startsWith('未知错误')) return copy;
    } catch { /* fall through to status copy */ }
  }
  const human = message?.trim();
  if (human && !/^[A-Z0-9_]+$/.test(human) && !enumStatuses.has(human.toLowerCase())) return human;
  if (status === 'offline_stale' || status === 'unavailable') return '平台服务暂时不可用，请稍后重试。';
  if (status === 'rebuilding') return '本地缓存正在重建，请稍后重试。';
  if (status === 'rate_limited') return '操作太频繁了，请稍后重试。';
  if (status === 'validation_error') return '同步数据校验失败，请稍后重试。';
  if (status === 'identity_unconfirmed') return '当前账号尚未确认，请联网后重试。';
  return '同步失败，请稍后重试。';
}
/** 卡片两行头部的断点：按卡片自己的宽度算，不按窗口（见 radar.css 顶部注释）。 */
const CHAT_TWO_ROW_MIN_WIDTH = 520;
/** 未配置错误在 state 里只存占位符，展示时按当前 platformManaged 算文案（避免 platformStatus 晚到后残留旧入口）。 */
const UNCONFIGURED_ERROR_KEY = '__tender-radar-unconfigured__';
type RadarPlatformStatus = { state?: string; blocked?: unknown; displayName?: string; email?: string; managed?: boolean; source?: string };
export interface TenderRadarSurfaceProps extends AgentSurfaceProps { radarApi?: RadarApi; personalStore?: PersonalStore; /** Test/ops overrides for the task subscription supervisor timers. */ analysisOptions?: AnalysisSupervisorTiming }
type ModalState =
  | { kind: 'generate'; item: Tender; cost?: number; expectedRevision?: number; idempotencyKey: string }
  | { kind: 'share'; item: PrivateOpportunity }
  | { kind: 'export'; item: Opportunity; url?: string; partial?: string | null }
  | null;
/**
 * 写操作的 APP 内确认（取代主进程的原生 `dialog.showMessageBox`）：
 * 点完按钮先开模态，用户点确认才发第一次 IPC/平台请求。
 * expectedRevision / idempotencyKey 在打开模态时捕获/生成，背景刷新不更新。
 */
interface MigrationImportBatch {
  key: string;
  items: Array<{ tenderId: string; sourceLocalId: string; body: string; createdAt: string }>;
}
interface MigrationImportRetry {
  snapshot: string;
  batches: MigrationImportBatch[];
  completed: AnnotationImportResult[];
  onlyIds?: string[];
}
type PendingWriteInput =
  | { intent: 'claim' | 'release' | 'export'; item: Opportunity }
  | { intent: 'status'; item: Opportunity; next: string; note?: string }
  | { intent: 'feedback'; item: Opportunity; worthwhile: boolean }
  | { intent: 'cancel-analysis'; analysisId: string; tenderId?: string; item?: Opportunity };
type PendingWrite = PendingWriteInput & { expectedRevision?: number; expectedArchiveState?: string; idempotencyKey: string };
function capturedRevisionOf(item: Opportunity | null | undefined): number | undefined {
  if (!item || isPrivate(item)) return undefined;
  const revision = (item as Tender).revision;
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : undefined;
}
function newIdempotencyKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `radar-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
/** Apply the store's terminal/new-run task state onto an opportunity summary/score (list + selected stay fresh). */
function patchOpportunityWithTasks(item: Opportunity, entries: Readonly<Record<string, AnalysisTaskEntry>>): Opportunity {
  if (isPrivate(item)) return item;
  const entry = entries[item.id];
  const currentSummary = item.analysisSummary;
  // A missing or different summary on a fresh detail is authoritative: never re-inject an old store
  // entry's analysisId/version (the selection path lets hydrate release the stale entry instead).
  if (!entry || !currentSummary) return item;
  const sameTarget = currentSummary.analysisId === entry.analysisId && currentSummary.version === entry.tenderVersion;
  if (!sameTarget) return item;
  const nextStatus: AnalysisStatus = entry.status === 'hydrating' ? currentSummary.status : entry.status as AnalysisStatus;
  const nextSummary = currentSummary.status === nextStatus ? currentSummary : { ...currentSummary, status: nextStatus };
  const nextScore = entry.report?.score ?? item.score;
  const nextHasDetail = entry.report ? true : item.hasDetail;
  if (nextSummary === currentSummary && nextScore === item.score && nextHasDetail === item.hasDetail) return item;
  return { ...item, analysisSummary: nextSummary, score: nextScore, hasDetail: nextHasDetail } as Opportunity;
}
function sparkii(): SparkiiApi { return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi; }
function id(prefix: string): string { return `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`; }
/** One save path for exports and attachments: sanitized name, no silent Chromium failures. */
function saveBytes(name: string, bytes: Uint8Array, type = 'application/octet-stream'): void {
  const blob = new Blob([bytes.slice().buffer], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeFilename(name, '下载');
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Chromium aborts the download if the object URL is revoked in the same task.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
function saveText(name: string, text: string): void {
  saveBytes(name, new TextEncoder().encode(text), 'text/plain;charset=utf-8');
}
const MAX_OPEN_ATTACHMENT_BYTES = 32 * 1024 * 1024;
async function openInPlace(name: string, bytes: Uint8Array): Promise<void> {
  const api = sparkii();
  if (typeof api.openAttachmentFile !== 'function') throw new Error('本机打开暂不可用，请先下载');
  if (bytes.byteLength > MAX_OPEN_ATTACHMENT_BYTES) throw new Error('附件超过 32 MB，请先下载后打开');
  const result = await api.openAttachmentFile({ name, bytes });
  if (!result.ok) throw new Error(result.error ?? '无法打开该文件');
}
function safeExternalUrl(value: string): string | null {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; }
  catch { return null; }
}
const DISABLED_ANNOTATION_CAPABILITIES: AnnotationCapabilitiesView = {
  state: 'capability_unknown', legacy: false, confirmed: false,
  enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false },
};
function parseAnnotationCapabilities(raw: unknown): AnnotationCapabilitiesView {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (!value) return DISABLED_ANNOTATION_CAPABILITIES;
  const enabledRaw = value.enabled && typeof value.enabled === 'object' && !Array.isArray(value.enabled)
    ? value.enabled as Record<string, unknown> : null;
  const state = value.state === 'ready' || value.state === 'legacy' || value.state === 'capability_unknown'
    ? value.state : 'capability_unknown';
  return {
    state,
    legacy: value.legacy === true,
    confirmed: value.confirmed === true,
    enabled: {
      lifecycle: enabledRaw?.lifecycle === true,
      delta: enabledRaw?.delta === true,
      annotations: enabledRaw?.annotations === true,
      writeIdempotency: enabledRaw?.writeIdempotency === true,
    },
  };
}
export default function TenderRadarSurface(props: TenderRadarSurfaceProps) {
  const { agent, mode, actions } = props;
  const actionsRef = useRef(props.actions);
  useEffect(() => { actionsRef.current = props.actions; }, [props.actions]);
  const apiRef = useRef<RadarApi>(props.radarApi ?? new RadarApi());
  const storeRef = useRef<PersonalStore>(props.personalStore ?? new PersonalStore());
  const [effectiveSessionId, setEffectiveSessionId] = useState<string | null>(null);
  const session = useAgentSession(agent.id, effectiveSessionId, mode);
  const sessionRef = useRef<string | null>(null);
  const pendingSessionRef = useRef<Promise<string | null> | null>(null);
  const privacyEpochRef = useRef(0);
  // sessionRef 与 effectiveSessionId 必须在同一拍一起写（所有 setEffectiveSessionId 调用点都
  // 紧邻 sessionRef.current 赋值）。不要再用 effect 镜像 state：隔离期间 setEffectiveSessionId(null)
  // 后的被动 effect 可能晚到，把隔离完成后新会话的 sessionRef 覆盖回 null，导致恢复 effect 再建一条会话。
  // 侧栏点历史时宿主把这条会话的 id 传下来；采用前先按 session-history.ts 的规则核隐私状态。
  const incomingSessionId = props.sessionId ?? null;
  const incomingRef = useRef<string | null>(incomingSessionId);
  const [adoption, setAdoption] = useState<{ sessionId: string; next: PrivacyFlags; copy: string } | null>(null);
  const [items, setItems] = useState<Opportunity[]>([]);
  const itemsRef = useRef<Opportunity[]>([]);
  itemsRef.current = items;
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  // P1-2 server search (never writes cache/syncToken), removed tombstones and archive read state.
  const [searchItems, setSearchItems] = useState<Opportunity[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchCursor, setSearchCursor] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchEpochRef = useRef(0);
  const searchRequestRef = useRef<{ key: string; kind: 'offset' | 'keyset' } | null>(null);
  const searchLoadingMoreRef = useRef(false);
  const [capability, setCapability] = useState<RadarCapabilitySnapshotLike | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [removedRows, setRemovedRows] = useState<RemovedRow[]>([]);
  const [removedRowIds, setRemovedRowIds] = useState<Record<string, string>>({});
  const [detailForbidden, setDetailForbidden] = useState(false);
  const [forbiddenImported, setForbiddenImported] = useState<{ item: Opportunity; projectName?: string; snapshot?: unknown; importedAt?: number } | null>(null);
  const [detailRemoved, setDetailRemoved] = useState<{ reason?: string } | null>(null);
  const [selected, setSelected] = useState<Opportunity | null>(null);
  const [lastViewedId, setLastViewedId] = useState<string | null>(null);
  /** 详情刷新计数：pending 退化后的「刷新」与打开详情都走同一条加载路径。 */
  const [detailRevision, setDetailRevision] = useState(0);
  const selectedRef = useRef<Opportunity | null>(null);
  const deletedTenderIdsRef = useRef<Set<string>>(new Set());
  const lastTeamTenderIdRef = useRef<string | undefined>(undefined);
  const selectionEpochRef = useRef(0);
  const cancelPendingRef = useRef(new Set<string>());
  const submittingRef = useRef(new Set<string>());
  const [submittingIds, setSubmittingIds] = useState<ReadonlySet<string>>(new Set());
  const [view, setView] = useState<'list' | 'detail'>('list');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [serverTotal, setServerTotal] = useState<number | undefined>(undefined);
  const loadEpochRef = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [modeLabel, setModeLabel] = useState<'mock' | 'live' | null>(null);
  const [news, setNews] = useState<NewsItem[]>([]);
  const [newsFilter, setNewsFilter] = useState<NewsFilter>('all');
  const newsFilterRef = useRef<NewsFilter>('all');
  const [newsPage, setNewsPage] = useState<{ hasMore: boolean; cursor?: string }>({ hasMore: false });
  const [newsLoading, setNewsLoading] = useState(true);
  const [newsLoadingMore, setNewsLoadingMore] = useState(false);
  const [newsLoadedOk, setNewsLoadedOk] = useState(false);
  const [newsError, setNewsError] = useState<NewsPanelError | null>(null);
  const [newsLoadMoreError, setNewsLoadMoreError] = useState<string | null>(null);
  const [newsOffline, setNewsOffline] = useState(false);
  const [newsDetail, setNewsDetail] = useState<NewsDetailView | null>(null);
  const [newsRead, setNewsRead] = useState<Record<string, string>>({});
  const [newsReadState, setNewsReadState] = useState<'unknown' | 'ready' | 'failed'>('unknown');
  const [newsReadBusy, setNewsReadBusy] = useState<Record<string, boolean>>({});
  const [newsPanelOpen, setNewsPanelOpen] = useState(false);
  const newsEpochRef = useRef(0);
  const newsDetailEpochRef = useRef(0);
  const newsOpenDetailIdRef = useRef<string | null>(null);
  const newsLoadTokenRef = useRef(0);
  const newsLoadInFlightRef = useRef(false);
  const newsLoadMoreTokenRef = useRef(0);
  const newsLoadMoreInFlightRef = useRef(false);
  const newsDetailInFlightRef = useRef(false);
  const newsReadTokenRef = useRef(0);
  const newsReadInFlightRef = useRef<Map<string, number>>(new Map());
  const identityRef = useRef<'unknown' | 'confirmed' | 'unconfirmed' | 'local' | 'expired'>('unknown');
  const [accountIdentity, setAccountIdentity] = useState<'unknown' | 'confirmed' | 'unconfirmed' | 'local'>('unknown');
  const [capabilityLoaded, setCapabilityLoaded] = useState(false);
  const [platformStatusResolved, setPlatformStatusResolved] = useState(false);
  const [usage, setUsage] = useState<Usage | null>(null);
  /** `/v1/usage` 的三种状态：`forbidden` = 未放行账号（403，不报错、不显示次数）。 */
  const [usageAccess, setUsageAccess] = useState<DailyQuotaAccess>('unread');
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [modal, setModal] = useState<ModalState>(null);
  const [pendingWrite, setPendingWrite] = useState<PendingWrite | null>(null);
  const [busy, setBusy] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictCardState | null>(null);
  const [conflictRefreshNonce, setConflictRefreshNonce] = useState(0);
  const [writeValidationError, setWriteValidationError] = useState<string | null>(null);
  const [attachmentWarning, setAttachmentWarning] = useState<string | null>(null);
  const [attachmentCacheRevision, setAttachmentCacheRevision] = useState(0);
  const lastAttachmentSyncKeyRef = useRef<string>('');
  const [detailFailure, setDetailFailure] = useState<{ code?: string; status?: number } | null>(null);
  const gateRef = useRef(createWriteGate());
  const [notes, setNotes] = useState<Record<string, PersonalNote[]>>({});
  const [annotationDrafts, setAnnotationDrafts] = useState<Record<string, AnnotationDraft>>({});
  const [annotationCapabilities, setAnnotationCapabilities] = useState<AnnotationCapabilitiesView>(DISABLED_ANNOTATION_CAPABILITIES);
  const [migrationPrompt, setMigrationPrompt] = useState<{ notes: number; manual: number; drafts: number } | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [migrationImportPrompt, setMigrationImportPrompt] = useState(false);
  const [migrationImportBusy, setMigrationImportBusy] = useState(false);
  const [migrationImportError, setMigrationImportError] = useState<string | null>(null);
  const [migrationImportOutcome, setMigrationImportOutcome] = useState<AnnotationImportOutcome | null>(null);
  const migrationGateRef = useRef(createWriteGate());
  const migrationImportAttemptRef = useRef<MigrationImportRetry | null>(null);
  const [contactRevision, setContactRevision] = useState(0);
  // 面板默认收起，两种宽度同一条规则：收起不占位，展开是浮在正文右侧的卡片。上次的开关记在
  // localStorage（与 bid-writing 的 bw:outline 同一条路子，不另引入存储），同一智能体页回来保持原样。
  const [chatOpen, setChatOpen] = useState(readChatOpen);
  /** 未读只是一个圆点、没有数字：收起期间收到新内容才亮，展开即视为已读。 */
  const [chatUnread, setChatUnread] = useState(false);
  const chatPanelRef = useRef<HTMLElement | null>(null);
  const chatLauncherRef = useRef<HTMLButtonElement | null>(null);
  // 只有「真打开过」之后的关闭才把焦点送回按钮：裸 effect 会在首屏挂载时把焦点抢到 FAB。
  const chatWasOpenRef = useRef(false);
  const chatSeenRef = useRef<string | null>(null);
  /**
   * 卡片实际宽度：两行头部的断点按它算（≥520 两行）。
   *
   * 为什么不交给 CSS 容器查询：断点要看的是「卡片有多宽」，不是窗口；而卡片宽度又取决于
   * 窗口（≥900 固定 420，<900 是 96%）。断在 React 里，隐私开关才能真的只渲染一份：
   * 窄卡片时它们在浮层里，宽卡片时它们就在第二行（CSS 藏起来的一份仍然会被读到）。
   * 量不到宽度（jsdom / 无 ResizeObserver）时按两行画：宁可多一行，也不要把两个隐私开关
   * 藏进一个没人打开过的浮层。
   */
  const [cardWidth, setCardWidth] = useState<number | null>(null);
  const twoRow = cardWidth === null || cardWidth >= CHAT_TWO_ROW_MIN_WIDTH;
  useEffect(() => {
    const node = chatPanelRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width !== 'number') return;
      setCardWidth((current) => current !== null && Math.abs(current - width) < 0.5 ? current : width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // 卡片变宽成两行（或反之）时，浮层不能留下来：两行布局的第二行就是设置区，没有浮层这种东西。
  useEffect(() => { if (twoRow) setHeadMenu(null); }, [twoRow]);
  // 反过来，变回一行时行 1 的「历史」按钮消失：带着开着的浮层走就是一处看不见的入口。
  useEffect(() => { if (!twoRow) setHistoryOpen(false); }, [twoRow]);
  const chatSignature = useMemo(() => {
    const entries = session.entries ?? [];
    return `${entries.length}:${(entries[entries.length - 1] as { id?: string } | undefined)?.id ?? ''}`;
  }, [session.entries]);
  useEffect(() => {
    try { localStorage.setItem(CHAT_OPEN_STORAGE_KEY, chatOpen ? 'open' : 'closed'); } catch { /* storage unavailable */ }
  }, [chatOpen]);
  // 展开/收起两个方向都在这里收口：展开把焦点交给输入框（面板从不可交互变回可交互），
  // 收起把焦点还给启动按钮。守卫用 chatWasOpenRef，首屏「本来就是收起」不能触发聚焦。
  useEffect(() => {
    if (chatOpen) {
      chatWasOpenRef.current = true;
      setChatUnread(false);
      const input = chatPanelRef.current?.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');
      (input && !input.disabled ? input : chatPanelRef.current)?.focus();
      return;
    }
    if (!chatWasOpenRef.current) return;
    chatWasOpenRef.current = false;
    chatLauncherRef.current?.focus();
  }, [chatOpen]);
  // 收起期间来了新条目才点亮圆点。0 条 → N 条的那一批是铺底（进页面的历史快照、切会话后的
  // 新快照），是「阅读起点」而不是给用户看的未读，不能一点亮就顶着个红点。
  useEffect(() => {
    const previous = chatSeenRef.current;
    chatSeenRef.current = chatSignature;
    if (previous === null || previous.startsWith('0:')) return;
    if (chatOpen) return;
    if (previous !== chatSignature) setChatUnread(true);
  }, [chatSignature, chatOpen]);
  // 面板是浮层：Escape 收起、点面板外收起。对话框/抽屉/toast 浮在面板之上，落在它们身上的
  // 点击与按键不算「点外面」——那会把用户的两件事揉成一件。
  useEffect(() => {
    if (!chatOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // 输入法组字中的 Esc 是「取消候选」，不是关面板：与对话框/toast/列表行同一份 helper。
      if (isComposing(event)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      setChatOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || chatPanelRef.current?.contains(target)) return;
      if (target.closest('[aria-modal="true"], .layer-overlay, .modal-overlay, .ui-menu, .toast')) return;
      setChatOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [chatOpen]);
  const [privacy, setPrivacy] = useState<PrivacyFlags>({ privateModelAllowed: false, personalContextAllowed: false });
  // 上下文模式：用户从 chip 里显式选。'none' 表示“不想给上下文”，与“面板状态拿不到”是两件事。
  const [contextMode, setContextMode] = useState<ContextMode>('list');
  /** 消息流里的界面分隔行：只活在渲染树里，不落库、不进模型上下文。 */
  const [contextMarkers, setContextMarkers] = useState<Array<{ id: string; sessionId: string; afterEntryId: string | null; label: string }>>([]);
  // 头部的两个浮层入口（锁 / ⋯）与屏幕阅读器播报：锁在两行布局里不渲染，开关就在第二行。
  const headLockRef = useRef<HTMLButtonElement | null>(null);
  const headMenuRef = useRef<HTMLButtonElement | null>(null);
  const historyBtnRef = useRef<HTMLButtonElement | null>(null);
  const privacyRowRef = useRef<HTMLDivElement | null>(null);
  // 'settings' 是 ⋯（历史对话 + 详情级别 + 隐私明细），'privacy' 是锁（只有两个开关 + 说明）。
  const [headMenu, setHeadMenu] = useState<'settings' | 'privacy' | null>(null);
  /**
   * 历史会话列表：数据来自壳层的 `listChatSessions`，展开时现读一次、关上就丢。
   * 不另存一份目录（不缓存副本、不轮询）：壳层侧栏就是真相源，面板只借一行时读一次。
   */
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRows, setHistoryRows] = useState<Array<{ id: string; title?: string; firstMessage?: string; updatedAt?: number; empty?: boolean }>>([]);
  const [historyContexts, setHistoryContexts] = useState<Record<string, LastContext | null>>({});
  const [historyLoading, setHistoryLoading] = useState(false);
  /** 至少成功读过一次（避免首帧先把「还没有历史对话」闪一下再出列表）。 */
  const [historyRead, setHistoryRead] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  /** 「＋」的 busy 态：从点下到新会话真的被采用为止，连点不会再开第二条。 */
  const [newChatBusy, setNewChatBusy] = useState(false);
  const newChatRef = useRef<{ from: string | null } | null>(null);
  const [privacyAnnounce, setPrivacyAnnounce] = useState('');
  const privacyRef = useRef(privacy);
  const privacyChangingRef = useRef(false);
  const privacyRevisionRef = useRef(0);
  const privacyBlockedRef = useRef(false);
  const [privacyBlocked, setPrivacyBlocked] = useState(false);
  /** First-opt-in note: the switches themselves cannot say what “允许进入模型” means. */
  const [privacyHint, setPrivacyHint] = useState<string | null>(null);
  const privacyHintShownRef = useRef(false);
  useEffect(() => { privacyRef.current = privacy; }, [privacy]);
  const [notice, setNotice] = useState<string | null>(null);
  const [listForbidden, setListForbidden] = useState(false);
  const [crmTab, setCrmTab] = useState<'opportunities' | 'announcements' | 'accounts'>('announcements');
  const [detailTimelineToken, setDetailTimelineToken] = useState(0);
  const [selectedOpportunityId, setSelectedOpportunityId] = useState<string | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [crmEpoch, setCrmEpoch] = useState(0);
  const [bidLookups, setBidLookups] = useState<Record<string, BidImportLookup>>({});
  const [oppBidBusy, setOppBidBusy] = useState(false);
  const [oppBidError, setOppBidError] = useState<string | null>(null);
  const probedOppBidsRef = useRef<Set<string>>(new Set());
  const oppBidInFlightRef = useRef(false);
  const mounted = useRef(true);
  const reloadRef = useRef<(() => void) | null>(null);
  const settingsReloadRef = useRef<(() => void) | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const invokeLocalAction = useCallback(async (action: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const api = platformApi();
    if (typeof api.connectorLocalAction !== 'function') return undefined;
    try {
      const result = await api.connectorLocalAction('tender-radar', action, args);
      return result?.ok ? result.data : undefined;
    } catch { return undefined; }
  }, []);
  const showOperationError = useCallback((message: string) => setOperationError(message), []);
  const loadRemoved = useCallback(async (): Promise<RemovedRow[]> => {
    const data = await invokeLocalAction('radar.lifecycle.removed.list') as { items?: unknown } | undefined;
    const rows = Array.isArray(data?.items) ? (data!.items as RemovedRow[]).filter((row) => row && typeof row.id === 'string') : [];
    if (mounted.current) setRemovedRows(rows);
    return rows;
  }, [invokeLocalAction]);
  const acknowledgeRemoved = useCallback((id?: string) => {
    setRemovedRows((current) => current.map((row) => (!id || row.id === id ? { ...row, acknowledged: true } : row)));
    void invokeLocalAction('radar.lifecycle.removed.ack', id ? { id } : {}).then(() => { if (mounted.current) void loadRemoved(); });
  }, [invokeLocalAction, loadRemoved]);
  const recordRemoved = useCallback(async (id: string, reason: string, extra: { revision?: number; title?: string } = {}): Promise<{ recorded: boolean; reason: string | null; existing?: boolean }> => {
    const data = await invokeLocalAction('radar.lifecycle.removed.record', {
      id, reason,
      ...(extra.revision !== undefined ? { revision: extra.revision } : {}),
      ...(extra.title ? { title: extra.title } : {}),
    }) as { recorded?: unknown; reason?: unknown; existing?: unknown } | undefined;
    await loadRemoved();
    return {
      recorded: data?.recorded === true,
      reason: typeof data?.reason === 'string' ? data.reason : null,
      ...(data?.existing === true ? { existing: true } : {}),
    };
  }, [invokeLocalAction, loadRemoved]);
  useEffect(() => {
    let alive = true;
    void invokeLocalAction('radar.capabilities.get').then((data) => {
      if (!alive || !data || typeof data !== 'object') return;
      const value = data as { state?: unknown; legacy?: unknown; enabled?: unknown };
      if (typeof value.state === 'string' || typeof value.legacy === 'boolean') {
        setCapability(value as RadarCapabilitySnapshotLike);
      }
    });
    return () => { alive = false; };
  }, [invokeLocalAction]);
  const capabilityGates = useMemo(() => radarCapabilityGates(capability), [capability]);
  const capabilityGatesRef = useRef(capabilityGates);
  capabilityGatesRef.current = capabilityGates;
  const legacyMode = capabilityGates.legacy;
  const lifecycleEnabled = capabilityGates.lifecycle;
  const annotationsEnabled = capabilityGates.annotations;
  const capabilityUnknown = capabilityGates.unknown;
  const newsPagingEnabled = capabilityGates.newsPaging;
  const crmEnabled = capabilityGates.crm;
  useEffect(() => {
    if (!lifecycleEnabled && (filters.archiveState ?? 'active') !== 'active') {
      setFilters((current) => ({ ...current, archiveState: 'active' }));
    }
  }, [lifecycleEnabled, filters.archiveState]);
  const resetNewsForInactive = useCallback(() => {
    newsEpochRef.current += 1;
    newsLoadTokenRef.current += 1;
    newsLoadInFlightRef.current = false;
    newsLoadMoreTokenRef.current += 1;
    newsLoadMoreInFlightRef.current = false;
    newsDetailEpochRef.current += 1;
    newsDetailInFlightRef.current = false;
    newsOpenDetailIdRef.current = null;
    newsReadTokenRef.current += 1;
    newsReadInFlightRef.current.clear();
    setNews([]);
    setNewsFilter('all');
    newsFilterRef.current = 'all';
    setNewsPage({ hasMore: false });
    setNewsLoading(false);
    setNewsLoadingMore(false);
    setNewsLoadedOk(false);
    setNewsError(null);
    setNewsLoadMoreError(null);
    setNewsOffline(false);
    setNewsDetail(null);
    setNewsRead({});
    setNewsReadState('unknown');
    setNewsReadBusy({});
    setNewsPanelOpen(false);
  }, []);
  const applyForbiddenUiState = useCallback((code?: string, notifyMain = true, opts: { showList?: boolean } = {}) => {
    const normalizedCode = forbiddenReadCodeOf({ code }) ?? (code ? 'FORBIDDEN' : undefined);
    // §3.5/§4.2 read-403: clear every team-scoped renderer derivative; local manual rows stay.
    loadEpochRef.current += 1;
    selectionEpochRef.current += 1;
    deletedTenderIdsRef.current.clear();
    lastTeamTenderIdRef.current = undefined;
    setLoading(false);
    setLoadingMore(false);
    setNextCursor(null);
    setHasMore(false);
    setServerTotal(undefined);
    setItems(storeRef.current.snapshot().manual);
    setSearchItems([]);
    setSearchError(null);
    setSearchLoading(false);
    setSearchHasMore(false);
    setSearchCursor(null);
    searchRequestRef.current = null;
    setRemovedRows([]);
    setRemovedRowIds({});
    selectedRef.current = null;
    setSelected(null);
    if (opts.showList) { setView('list'); setLastViewedId(null); }
    setDetailRemoved(null);
    setDetailError(null);
    setDetailFailure(null);
    setDetailForbidden(true);
    setListForbidden(true);
    setConflict(null);
    setModal(null);
    setPendingWrite(null);
    setWriteValidationError(null);
    setForbiddenImported(null);
    setError(null);
    setOffline(false);
    setFilters((current) => ({ ...DEFAULT_FILTERS, scope: current.scope, sort: current.sort, archiveState: 'active' }));
    taskRuntimeRef.current?.store.resetForAccountSwitch();
    resetNewsForInactive();
    setSelectedOpportunityId(null);
    setSelectedAccountId(null);
    setBidLookups({});
    setOppBidError(null);
    setOppBidBusy(false);
    probedOppBidsRef.current.clear();
    setCrmEpoch((value) => value + 1);
    if (notifyMain) void invokeLocalAction('radar.lifecycle.forbidden', normalizedCode ? { code: normalizedCode } : {});
  }, [invokeLocalAction, resetNewsForInactive]);
  useEffect(() => {
    const api = sparkii() as { on?: (channel: string, listener: (payload: unknown) => void) => () => void };
    const off = api.on?.('radar-cache-changed', (payload) => {
      if (!mounted.current) return;
      const event = payload && typeof payload === 'object' ? payload as {
        reason?: string; tenderId?: string; removedReason?: string; code?: string; errorCode?: string;
        status?: string; sync?: { status?: string; errorCode?: string | null };
        revision?: number; detailRevision?: number | null;
      } : {};
      if (event.reason === 'tender-removed' && typeof event.tenderId === 'string') {
        const id = event.tenderId;
        const reason = event.removedReason ?? 'unknown';
        if (reason === 'archived' || reason === 'unarchived') {
          // Window-direction move only: never a content-offline page, never attachment cleanup.
          const nextState = reason === 'archived' ? 'archived' as const : 'active' as const;
          setItems((current) => current.map((item) => item.id === id && !isPrivate(item) ? { ...item, archiveState: nextState } : item));
          replaceSelected((current) => current && current.id === id && !isPrivate(current) ? { ...current, archiveState: nextState } : current);
          if (reason === 'unarchived') {
            setRemovedRowIds((current) => { if (!(id in current)) return current; const next = { ...current }; delete next[id]; return next; });
          }
        } else if (reason === 'band_reject') {
          // Hidden from default list but NOT deleted: keep detail readable, show reason-specific row state.
          setRemovedRowIds((current) => ({ ...current, [id]: reason }));
        } else if (reason === 'deleted' || reason === 'excluded') {
          setRemovedRowIds((current) => ({ ...current, [id]: reason }));
          if (selectedRef.current?.id === id) setDetailRemoved({ reason });
        } else {
          setRemovedRowIds((current) => ({ ...current, [id]: reason }));
        }
        void loadRemoved().then((rows) => {
          if (!mounted.current) return;
          if (reason === 'archived' || reason === 'unarchived') return;
          const found = rows.find((row) => row.id === id);
          if (found) {
            setRemovedRowIds((current) => ({ ...current, [id]: found.reason }));
            if (selectedRef.current?.id === id && (found.reason === 'deleted' || found.reason === 'excluded')) {
              setDetailRemoved({ reason: found.reason });
            }
          }
        });
      } else if (event.reason === 'tender-upserted' || event.reason === 'detail-cached') {
        if (typeof event.tenderId === 'string') {
          const tenderId = event.tenderId;
          // A restored/re-fetched tender is no longer known-deleted; clear stale delete memory.
          deletedTenderIdsRef.current.delete(tenderId);
          const nextRevision = typeof event.revision === 'number' && Number.isSafeInteger(event.revision) && event.revision >= 0
            ? event.revision : undefined;
          if (nextRevision !== undefined) {
            // TENDER_ARCHIVED without `current`: main auto-refreshed the detail and broadcast its revision.
            // Merge it into the selected/listed row so later writes use the fresh If-Match revision.
            const mergeRevision = (row: Opportunity): Opportunity => {
              if (row.id !== tenderId || isPrivate(row)) return row;
              const currentRevision = (row as { revision?: number }).revision;
              return typeof currentRevision === 'number' && currentRevision >= nextRevision ? row : { ...row, revision: nextRevision } as Opportunity;
            };
            setItems((current) => current.map(mergeRevision));
            replaceSelected((prev) => prev ? mergeRevision(prev) : prev);
          }
          setRemovedRowIds((current) => {
            if (!(tenderId in current)) return current;
            const next = { ...current }; delete next[tenderId]; return next;
          });
        }
      } else if (event.reason === 'forbidden' || event.reason === 'read-forbidden' || event.reason === 'permission-revoked'
        || (event.reason === 'sync-status' && (event.status === 'forbidden' || event.sync?.status === 'forbidden'))) {
        applyForbiddenUiState(event.code ?? event.errorCode ?? event.sync?.errorCode ?? undefined, false, { showList: true });
      } else if (event.reason === 'account-changed') {
        setRemovedRows([]); setRemovedRowIds({}); setDetailForbidden(false); setDetailRemoved(null);
        setListForbidden(false); setSearchItems([]); setSearchError(null); setCapability(null);
        setCapabilityLoaded(false); setAccountIdentity('unknown');
      }
    });
    void loadRemoved();
    return () => { off?.(); };
  }, [loadRemoved, applyForbiddenUiState]);
  // Main-process cache/conflict broadcasts: drop read-cache ETags and merge conflict current into UI.
  useEffect(() => {
    const api = sparkii() as { on?: (channel: string, listener: (payload: unknown) => void) => () => void };
    const off = api.on?.('radar-cache-changed', (payload) => {
      const event = payload && typeof payload === 'object' ? payload as {
        reason?: string; tenderId?: string; deleted?: boolean; code?: string; errorCode?: string; status?: string;
        sync?: { status?: string }; current?: TenderConflictCurrent;
      } : {};
      apiRef.current.client.clearReadCache();
      if (event.reason === 'account-changed') {
        // §3.8 account switch: drop every old-account view/task state immediately, invalidate in-flight
        // epochs so late responses cannot write back, then reload for the new account.
        loadEpochRef.current += 1;
        selectionEpochRef.current += 1;
        selectedRef.current = null;
        setSelected(null);
        setView('list');
        setLastViewedId(null);
        setConflict(null);
        setDetailError(null);
        setDetailFailure(null);
        setNotes({});
        setModal(null);
        setPendingWrite(null);
        setWriteValidationError(null);
        privacyChangingRef.current = false;
        deletedTenderIdsRef.current.clear();
        lastTeamTenderIdRef.current = undefined;
        gateRef.current.clear();
        submittingRef.current.clear();
        setSubmittingIds(new Set());
        cancelPendingRef.current.clear();
        loadingMoreRef.current = false;
        setLoadingMore(false);
        setNextCursor(null);
        setHasMore(false);
        lastAttachmentSyncKeyRef.current = '';
        setAttachmentWarning(null);
        setAttachmentCacheRevision(0);
        setBusy(false);
        // N-A: clear per-account usage/news immediately and reload for the new account.
        setUsage(null);
        setUsageAccess('unread');
        resetNewsForInactive();
        setSelectedOpportunityId(null);
        setSelectedAccountId(null);
        setBidLookups({});
        setOppBidError(null);
        setOppBidBusy(false);
        probedOppBidsRef.current.clear();
        setCrmTab('announcements');
        setCrmEpoch((value) => value + 1);
        setSettingsError(null);
        setAnnotationCapabilities(DISABLED_ANNOTATION_CAPABILITIES);
        taskRuntimeRef.current?.store.resetForAccountSwitch();
        // RR2: never render the previous account's manual/overlays while the new account load is pending/failed.
        storeRef.current.resetForAccountSwitch();
        setItems([]);
        setError(null);
        setOffline(false);
        setListForbidden(false);
        reloadRef.current?.();
        settingsReloadRef.current?.();
        return;
      }
      const current = event.current;
      if (current && typeof current === 'object' && typeof current.id === 'string') {
        const deleted = event.deleted === true || event.code === 'TENDER_DELETED'
          || (current.deletedAt !== null && current.deletedAt !== undefined && String(current.deletedAt).trim().length > 0);
        if (deleted) {
          const id = current.id;
          deletedTenderIdsRef.current.add(id);
          setItems((prev) => prev.filter((item) => item.id !== id));
          if (selectedRef.current?.id === id) { selectionEpochRef.current += 1; selectedRef.current = null; setSelected(null); setView('list'); }
        } else {
          deletedTenderIdsRef.current.delete(current.id);
          setItems((prev) => prev.map((item) => item.id === current.id && !isPrivate(item) ? mergeConflictCurrentIntoTender(item, current) : item));
          replaceSelected((prev) => prev && prev.id === current.id && !isPrivate(prev) ? mergeConflictCurrentIntoTender(prev, current) : prev);
        }
        setConflict((prev) => ({
          code: event.code ?? (deleted ? 'TENDER_DELETED' : 'REVISION_CONFLICT'),
          current, tenderId: current.id, ...(deleted ? { deleted: true } : {}),
          ...(prev?.action ? { action: prev.action } : {}),
        }));
      } else if (event.deleted && event.tenderId) {
        const id = event.tenderId;
        deletedTenderIdsRef.current.add(id);
        setItems((prev) => prev.filter((item) => item.id !== id));
        if (selectedRef.current?.id === id) { selectionEpochRef.current += 1; selectedRef.current = null; setSelected(null); setView('list'); }
        // B18: deleted broadcasts without current (auto detail refresh 404) still establish the offline card.
        setConflict((prev) => ({
          code: 'TENDER_DELETED', tenderId: id, deleted: true,
          ...(prev?.action ? { action: prev.action } : {}),
        }));
      }
    });
    return () => { off?.(); };
    // replaceSelected is stable (setState/refs only); listener subscribes once.
  }, []);
  const taskRuntimeRef = useRef<{ store: AnalysisTaskStore; supervisor: AnalysisSubscriptionSupervisor } | null>(null);
  if (!taskRuntimeRef.current) {
    const taskStore = new AnalysisTaskStore();
    const supervisor = new AnalysisSubscriptionSupervisor({
      store: taskStore,
      client: () => apiRef.current.client,
      onNotice: (message: string) => setNotice(message),
      onDetailError: (tenderId: string, message: string) => { if (selectedRef.current?.id === tenderId) setDetailError(message); },
      onTaskGone: (tenderId: string) => {
        const clear = (row: Opportunity): Opportunity => {
          if (isPrivate(row) || !row.analysisSummary) return row;
          return { ...row, analysisSummary: undefined, hasDetail: false } as Opportunity;
        };
        setItems((current) => {
          let changed = false;
          const next = current.map((row) => { const patched = row.id === tenderId ? clear(row) : row; if (patched !== row) changed = true; return patched; });
          return changed ? next : current;
        });
        const current = selectedRef.current;
        if (current && current.id === tenderId) {
          const next = clear(current);
          if (next !== current) { selectedRef.current = next; setSelected(next); }
        }
      },
      ...(props.analysisOptions ?? {}),
    });
    taskStore.setSupervisor(supervisor);
    taskRuntimeRef.current = { store: taskStore, supervisor };
  }
  const taskStore = taskRuntimeRef.current.store;
  const taskSupervisor = taskRuntimeRef.current.supervisor;
  const taskSnapshot = useSyncExternalStore(taskStore.subscribe, taskStore.getSnapshot, taskStore.getSnapshot);
  useEffect(() => () => { taskSupervisor.dispose(); }, [taskSupervisor]);

  // 面板头部由这个表面自己画（RadarChatSurface 拿了 hideSessionHeader），所以详略档也放在
  // 这一排会话级控件里：读一次平台设置，切换时走 saveChatDetailLevel 写回同一份设置——
  // 与平台聊天头部同一个 setter，不另存一份，也不会把 providers 丢掉。
  const [detailLevel, setDetailLevel] = useState<ChatDetailLevel>(DEFAULT_CHAT_DETAIL_LEVEL);
  const syncDetailLevel = useCallback(() => {
    const api = sparkii();
    if (typeof api.getSettings !== 'function') return;
    void api.getSettings().then(
      (raw) => {
        const level = (raw as { chatDetailLevel?: unknown } | undefined)?.chatDetailLevel;
        if (isChatDetailLevel(level)) setDetailLevel(level);
      },
      () => {},
    );
  }, []);
  // 挂载时读一次；面板重新打开时再读一次（用户可能刚在设置里改过）。
  useEffect(() => { syncDetailLevel(); }, [syncDetailLevel, chatOpen]);
  const changeDetailLevel = useCallback((next: ChatDetailLevel) => {
    setDetailLevel(next);
    const api = sparkii();
    if (typeof api.getSettings !== 'function' || typeof api.saveSettings !== 'function') return;
    void saveChatDetailLevel(api, next).then(
      (result) => { if (!result.ok) setOperationError(result.error); },
      (reason: unknown) => setOperationError(`聊天信息详细程度没有保存：${describeError(reason)}`),
    );
  }, [showOperationError]);

  // 会话的隐私账本：开/关两个标记（采用前必须核对）+ 最后用过的上下文。privacy/ 是主进程
  // owned 的保留目录，renderer 不再直接读写 agent data；一律经主进程校验过的本地 action，
  // 与 privacy/sessions/<id>.json 同层落盘。读/写失败一律按"没有记录"处理，绝不阻断对话。
  const readSessionRecord = useCallback(async (sessionId: string): Promise<ReturnType<typeof parseSessionRecord>> => {
    const api = sparkii();
    if (typeof api.connectorLocalAction !== 'function') return null;
    try {
      const result = await api.connectorLocalAction('tender-radar', 'session.flags.read', { sessionId });
      if (!result.ok || !result.data || typeof result.data !== 'object') return null;
      const record = (result.data as { record?: unknown }).record;
      return parseSessionRecord(record === null || record === undefined ? null : JSON.stringify(record));
    } catch { return null; }
  }, []);
  const readSessionFlags = useCallback(async (sessionId: string): Promise<PrivacyFlags | null> => {
    return (await readSessionRecord(sessionId))?.privacy ?? null;
  }, [readSessionRecord]);
  /**
   * 写一份账本。`lastContext` 不传 = 保留原来那条（改隐私开关不能把「最后用的上下文」顺手抹掉）；
   * 传 null = 确实没有。读不到旧记录就当没有。
   */
  const writeSessionFlags = useCallback(async (sessionId: string, next: PrivacyFlags, lastContext?: LastContext | null): Promise<void> => {
    const api = sparkii();
    if (typeof api.connectorLocalAction !== 'function') return;
    try {
      const kept = lastContext === undefined ? (await readSessionRecord(sessionId))?.lastContext ?? null : lastContext;
      await api.connectorLocalAction('tender-radar', 'session.flags.write', {
        sessionId,
        record: {
          privateModelAllowed: next.privateModelAllowed,
          personalContextAllowed: next.personalContextAllowed,
          recordedAt: new Date().toISOString(),
          ...(kept ? { lastContext: kept } : {}),
        },
      });
    } catch { /* 账本是"提个醒"用的，写不进去就下次再问 */ }
  }, [readSessionRecord]);
  const adoptSession = useCallback((sessionId: string) => {
    pendingSessionRef.current = null;
    sessionRef.current = sessionId;
    setEffectiveSessionId(sessionId);
    void writeSessionFlags(sessionId, privacyRef.current);
  }, [writeSessionFlags]);
  // 取消采用后把宿主切回原来那条会话：面板和侧栏选中的必须是同一条。
  const restoreFrame = useCallback((sessionId: string) => {
    const handlers = actionsRef.current;
    if (handlers.focusSession) handlers.focusSession(sessionId);
    else handlers.openSession(sessionId, '招标雷达');
  }, []);

  const ensureSession = useCallback(async (): Promise<string | null> => {
    if (sessionRef.current) return sessionRef.current;
    if (pendingSessionRef.current) return pendingSessionRef.current;
    const api = sparkii();
    if (typeof api.createSession !== 'function') { setOperationError('对话会话暂不可用'); return null; }
    const epoch = privacyEpochRef.current;
    const pending = (async (): Promise<string | null> => {
      try {
        const result = await api.createSession({ profileId: 'tender-radar', allowDegradedKnowledge: true });
        if (!result.ok || !result.sessionId) throw new Error('无法创建对话');
        if (epoch !== privacyEpochRef.current) {
          await sparkii().abortChat?.(result.sessionId).catch(() => undefined);
          if (typeof sparkii().isolateSession === 'function') {
            const isolated = await sparkii().isolateSession(result.sessionId);
            if (!isolated.ok) setOperationError(isolated.error?.message ?? '会话隔离失败');
          }
          return null;
        }
        sessionRef.current = result.sessionId; setEffectiveSessionId(result.sessionId);
        // 宿主已经绑在另一条（历史）会话上时，新会话必须真的切过去，否则面板和侧栏会分叉。
        if (incomingRef.current && incomingRef.current !== result.sessionId) restoreFrame(result.sessionId);
        else actionsRef.current.openSession(result.sessionId, '招标雷达');
        void writeSessionFlags(result.sessionId, privacyRef.current);
        return result.sessionId;
      } catch (reason) { setOperationError(describeError(reason)); return null; }
    })();
    pendingSessionRef.current = pending;
    try { return await pending; } finally { if (pendingSessionRef.current === pending) pendingSessionRef.current = null; }
  }, [restoreFrame, writeSessionFlags]);

  const loadSettings = useCallback(async () => {
    const client = apiRef.current.client;
    const accountGen = storeRef.current.accountGeneration();
    // settingsError belongs to quota/settings only; news has its own independent state machine.
    const [usageResult] = await Promise.allSettled([client.getUsage()]);
    if (!mounted.current || accountGen !== storeRef.current.accountGeneration()) return;
    if (usageResult.status === 'fulfilled') {
      setUsage(usageResult.value); setUsageAccess('ok');
    } else if (usageForbidden(usageResult.reason)) {
      setUsage(null); setUsageAccess('forbidden');
    } else {
      setUsage(null); setUsageAccess('unread');
    }
    if (usageResult.status === 'rejected' && !usageForbidden(usageResult.reason)) setSettingsError(`额度暂不可用：${describeError(usageResult.reason)}`);
    else setSettingsError(null);
  }, []);
  const newsRef = useRef<NewsItem[]>(news);
  newsRef.current = news;
  const loadNewsNow = useCallback(async (opts: { filter?: NewsFilter; force?: boolean } = {}) => {
    if (newsLoadInFlightRef.current && opts.force !== true) return;
    const identity = identityRef.current;
    if (identity !== 'confirmed') {
      resetNewsForInactive();
      return;
    }
    const client = apiRef.current.client;
    // B1: a new first-page load supersedes any in-flight load-more; its finally is fenced by token.
    newsLoadMoreTokenRef.current += 1;
    newsLoadMoreInFlightRef.current = false;
    setNewsLoadingMore(false);
    const epoch = ++newsEpochRef.current;
    const loadToken = ++newsLoadTokenRef.current;
    newsLoadInFlightRef.current = true;
    const accountGen = storeRef.current.accountGeneration();
    const stale = (): boolean => !mounted.current || epoch !== newsEpochRef.current || accountGen !== storeRef.current.accountGeneration();
    const pagingEnabled = capabilityGatesRef.current.newsPaging === true;
    const filter = opts.filter ?? newsFilterRef.current;
    setNewsLoading(true);
    setNewsLoadedOk(false);
    setNewsError(null);
    setNewsOffline(false);
    setNewsLoadMoreError(null);
    const readNewsRead = async (): Promise<void> => {
      if (!pagingEnabled) return;
      try {
        const map = await storeRef.current.getNewsRead();
        if (stale()) return;
        setNewsRead(map);
        setNewsReadState('ready');
      } catch {
        if (stale()) return;
        setNewsReadState('failed');
      }
    };
    try {
      if (pagingEnabled) {
        const query = { limit: NEWS_PAGE_LIMIT, ...(filter !== 'all' ? { kind: filter } : {}) };
        // Read state loads concurrently; a slow read lookup must not hide the loaded news list.
        void readNewsRead();
        const page = await client.listNewsPage(query);
        if (stale()) return;
        setNews(page.items);
        setNewsPage(page.page.hasMore === true && page.page.cursor ? { hasMore: true, cursor: page.page.cursor } : { hasMore: false });
        setNewsLoadedOk(true);
      } else {
        const items = await client.listNews();
        if (stale()) return;
        setNews(items);
        setNewsPage({ hasMore: false });
        setNewsRead({});
        setNewsReadState('unknown');
        setNewsLoadedOk(true);
      }
    } catch (reason) {
      if (stale()) return;
      const forbidden = forbiddenReadCodeOf(reason);
      if (forbidden) {
        applyForbiddenUiState(forbidden);
        return;
      }
      setNewsLoadedOk(false);
      const code = reason instanceof TenderRadarError ? reason.code : undefined;
      const message = describeError(reason);
      if (code === 'VALIDATION_ERROR') setNewsError({ kind: 'validation', code, message });
      else if (code === 'RATE_LIMITED') setNewsError({ kind: 'rate', code, message });
      else if (code === 'AUTHENTICATION_REQUIRED') setNewsError({ kind: 'auth', code, message });
      else if (code === 'TRANSPORT_ERROR' || code === 'TIMEOUT') setNewsOffline(true);
      else setNewsError({ kind: 'load', code, message });
    } finally {
      if (loadToken === newsLoadTokenRef.current) {
        newsLoadInFlightRef.current = false;
        if (!stale()) setNewsLoading(false);
      }
    }
  }, [applyForbiddenUiState, resetNewsForInactive]);
  const loadMoreNews = useCallback(async () => {
    const pagingEnabled = capabilityGatesRef.current.newsPaging === true;
    const cursor = newsPage.cursor;
    // B9: never append an old cursor page while the first-page/refresh load is in flight.
    if (!pagingEnabled || !newsPage.hasMore || !cursor || newsLoadMoreInFlightRef.current || newsLoadInFlightRef.current) return;
    const client = apiRef.current.client;
    const epoch = newsEpochRef.current;
    const accountGen = storeRef.current.accountGeneration();
    const filter = newsFilterRef.current;
    const token = ++newsLoadMoreTokenRef.current;
    newsLoadMoreInFlightRef.current = true;
    setNewsLoadingMore(true);
    setNewsLoadMoreError(null);
    client.clearReadCache('news');
    try {
      const page = await client.listNewsPage({ limit: NEWS_PAGE_LIMIT, ...(filter !== 'all' ? { kind: filter } : {}), cursor });
      if (!mounted.current || epoch !== newsEpochRef.current || accountGen !== storeRef.current.accountGeneration()) return;
      const previous = newsRef.current;
      const seen = new Set(previous.map((item) => item.id));
      const appended: NewsDetailItem[] = [];
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        appended.push(item);
      }
      if (appended.length) setNews([...previous, ...appended]);
      const nextCursor = page.page.hasMore === true && page.page.cursor && page.page.cursor !== cursor && appended.length > 0
        ? page.page.cursor : undefined;
      setNewsPage(nextCursor ? { hasMore: true, cursor: nextCursor } : { hasMore: false });
      if (appended.length) setNewsLoadedOk(true);
    } catch (reason) {
      if (!mounted.current || epoch !== newsEpochRef.current || accountGen !== storeRef.current.accountGeneration()) return;
      const forbidden = forbiddenReadCodeOf(reason);
      if (forbidden) {
        applyForbiddenUiState(forbidden);
        return;
      }
      setNewsLoadMoreError(describeError(reason));
    } finally {
      if (token === newsLoadMoreTokenRef.current) {
        newsLoadMoreInFlightRef.current = false;
        if (mounted.current && epoch === newsEpochRef.current && accountGen === storeRef.current.accountGeneration()) setNewsLoadingMore(false);
      }
    }
  }, [newsPage, applyForbiddenUiState]);
  const changeNewsFilter = useCallback((next: NewsFilter) => {
    if (next === newsFilterRef.current && newsLoadInFlightRef.current) return;
    newsFilterRef.current = next;
    setNewsFilter(next);
    apiRef.current.client.clearReadCache('news');
    newsLoadMoreTokenRef.current += 1;
    newsLoadMoreInFlightRef.current = false;
    setNewsLoadingMore(false);
    setNews([]);
    setNewsPage({ hasMore: false });
    setNewsLoadedOk(false);
    setNewsDetail(null);
    newsDetailInFlightRef.current = false;
    newsOpenDetailIdRef.current = null;
    setNewsLoadMoreError(null);
    void loadNewsNow({ filter: next, force: true });
  }, [loadNewsNow]);
  const markNewsReadForItem = useCallback(async (id: string) => {
    if (identityRef.current !== 'confirmed' || capabilityGatesRef.current.newsPaging !== true) return;
    if (newsReadInFlightRef.current.has(id)) return;
    const token = ++newsReadTokenRef.current;
    newsReadInFlightRef.current.set(id, token);
    setNewsReadBusy((previous) => ({ ...previous, [id]: true }));
    const accountGen = storeRef.current.accountGeneration();
    try {
      const map = await storeRef.current.markNewsRead(id, new Date().toISOString());
      if (!mounted.current || accountGen !== storeRef.current.accountGeneration()) return;
      setNewsRead(map);
      setNewsReadState('ready');
      setNewsError((previous) => (previous?.kind === 'readSave' ? null : previous));
    } catch (reason) {
      if (!mounted.current || accountGen !== storeRef.current.accountGeneration()) return;
      const code = reason instanceof Error && 'code' in reason ? String((reason as { code?: unknown }).code ?? '') : '';
      if (code === 'IDENTITY_UNCONFIRMED') {
        setAccountIdentity('unconfirmed');
        identityRef.current = 'unconfirmed';
      }
      setNewsError({ kind: 'readSave', message: '已读状态未保存到本机' });
    } finally {
      if (newsReadInFlightRef.current.get(id) === token) {
        newsReadInFlightRef.current.delete(id);
        if (mounted.current) {
          setNewsReadBusy((previous) => {
            if (!(id in previous)) return previous;
            const next = { ...previous };
            delete next[id];
            return next;
          });
        }
      }
    }
  }, []);
  const unmarkNewsReadForItem = useCallback(async (id: string) => {
    if (identityRef.current !== 'confirmed' || capabilityGatesRef.current.newsPaging !== true) return;
    if (newsReadInFlightRef.current.has(id)) return;
    const token = ++newsReadTokenRef.current;
    newsReadInFlightRef.current.set(id, token);
    setNewsReadBusy((previous) => ({ ...previous, [id]: true }));
    const accountGen = storeRef.current.accountGeneration();
    try {
      const map = await storeRef.current.unmarkNewsRead(id);
      if (!mounted.current || accountGen !== storeRef.current.accountGeneration()) return;
      setNewsRead(map);
      setNewsReadState('ready');
      setNewsError((previous) => (previous?.kind === 'readSave' ? null : previous));
    } catch (reason) {
      if (!mounted.current || accountGen !== storeRef.current.accountGeneration()) return;
      const code = reason instanceof Error && 'code' in reason ? String((reason as { code?: unknown }).code ?? '') : '';
      if (code === 'IDENTITY_UNCONFIRMED') {
        setAccountIdentity('unconfirmed');
        identityRef.current = 'unconfirmed';
      }
      setNewsError({ kind: 'readSave', message: '已读状态未保存到本机' });
    } finally {
      if (newsReadInFlightRef.current.get(id) === token) {
        newsReadInFlightRef.current.delete(id);
        if (mounted.current) {
          setNewsReadBusy((previous) => {
            if (!(id in previous)) return previous;
            const next = { ...previous };
            delete next[id];
            return next;
          });
        }
      }
    }
  }, []);
  const loadNewsDetail = useCallback(async (item: NewsDetailItem) => {
    if (capabilityGatesRef.current.newsPaging !== true) return;
    if (identityRef.current !== 'confirmed') return;
    if (newsDetailInFlightRef.current) return;
    newsDetailInFlightRef.current = true;
    const epoch = ++newsDetailEpochRef.current;
    const accountGen = storeRef.current.accountGeneration();
    setNewsDetail((current) => (current && current.item.id === item.id ? { ...current, loading: true, error: null } : current));
    try {
      const detail = await apiRef.current.client.getNews(item.id);
      if (!mounted.current || epoch !== newsDetailEpochRef.current || accountGen !== storeRef.current.accountGeneration()) return;
      setNewsDetail((current) => (current && current.item.id === item.id ? { ...current, loading: false, detail, error: null } : current));
    } catch (reason) {
      if (!mounted.current || epoch !== newsDetailEpochRef.current || accountGen !== storeRef.current.accountGeneration()) return;
      const forbidden = forbiddenReadCodeOf(reason);
      if (forbidden) {
        applyForbiddenUiState(forbidden);
        setNewsDetail(null);
        return;
      }
      const code = reason instanceof TenderRadarError ? reason.code : undefined;
      const message = code === 'NOT_FOUND' ? '这条动态已下线或不再可见' : describeError(reason);
      setNewsDetail((current) => (current && current.item.id === item.id ? { ...current, loading: false, error: { ...(code ? { code } : {}), message } } : current));
    } finally {
      if (epoch === newsDetailEpochRef.current) newsDetailInFlightRef.current = false;
    }
  }, [applyForbiddenUiState]);
  const openNewsDetail = useCallback((item: NewsItem) => {
    if (identityRef.current !== 'confirmed') return;
    if (newsOpenDetailIdRef.current === item.id && (newsDetailInFlightRef.current || newsDetail?.item.id === item.id)) return;
    const detailItem = item as NewsDetailItem;
    const paging = capabilityGatesRef.current.newsPaging === true;
    newsDetailEpochRef.current += 1;
    newsDetailInFlightRef.current = false;
    newsOpenDetailIdRef.current = item.id;
    setNewsDetail({ item: detailItem, loading: paging, error: null });
    if (!paging) return;
    void loadNewsDetail(detailItem);
    void markNewsReadForItem(item.id);
  }, [loadNewsDetail, markNewsReadForItem, newsDetail]);
  const closeNewsDetail = useCallback(() => {
    newsDetailEpochRef.current += 1;
    newsDetailInFlightRef.current = false;
    newsOpenDetailIdRef.current = null;
    setNewsDetail(null);
  }, []);
  useEffect(() => {
    settingsReloadRef.current = () => { void loadSettings(); };
    return () => { settingsReloadRef.current = null; };
  }, [loadSettings]);
  const readDeltaCapability = useCallback(async (): Promise<boolean> => {
    const api = platformApi();
    if (typeof api.connectorLocalAction !== 'function') return false;
    try {
      const result = await api.connectorLocalAction('tender-radar', 'radar.capabilities.get', {});
      if (!result.ok || !result.data || typeof result.data !== 'object') return false;
      const snapshot = result.data as { state?: unknown; enabled?: { delta?: unknown } };
      // Only ready capabilities with delta=true opt into delta sync; legacy / unknown / delta=false keep old list path.
      return snapshot.state === 'ready' && snapshot.enabled?.delta === true;
    } catch { return false; }
  }, []);
  const readLifecycleTeamRows = useCallback(async (): Promise<Opportunity[] | null> => {
    const api = platformApi();
    if (typeof api.connectorLocalAction !== 'function') return null;
    try {
      const result = await api.connectorLocalAction('tender-radar', 'radar.lifecycle.snapshot', {});
      if (!result.ok || !result.data || typeof result.data !== 'object') return null;
      const rows = (result.data as { rows?: unknown }).rows;
      if (!Array.isArray(rows)) return null;
      const team: Opportunity[] = [];
      for (const entry of rows) {
        if (!entry || typeof entry !== 'object') continue;
        const payload = (entry as { payload?: unknown }).payload;
        if (payload && typeof payload === 'object' && typeof (payload as { id?: unknown }).id === 'string') {
          team.push(payload as Opportunity);
        }
      }
      return team;
    } catch { return null; }
  }, []);
  const load = useCallback(async () => {
    const privacyRevision = privacyRevisionRef.current;
    const epoch = ++loadEpochRef.current;
    const stale = () => !mounted.current || epoch !== loadEpochRef.current;
    // Any list reload invalidates an in-flight loadMore from the previous account/epoch.
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setNextCursor(null);
    setHasMore(false);
    setLoading(true); setError(null); setOffline(false); setListForbidden(false);
    try {
      const recovered = await storeRef.current.recoverPrivacy();
      if (stale()) return;
      if (recovered) {
        privacyEpochRef.current += 1;
        const old = sessionRef.current;
        pendingSessionRef.current = null; sessionRef.current = null; setEffectiveSessionId(null);
        if (old) {
          await sparkii().abortChat?.(old).catch(() => undefined);
          if (stale()) return;
          if (typeof sparkii().isolateSession === 'function') await sparkii().isolateSession(old).catch(() => undefined);
          if (stale()) return;
        }
        await ensureSession();
        if (stale()) return;
      }
      const data = await storeRef.current.load();
      // RR1: every await is epoch-guarded; stale old-account responses must never write state or start requests.
      if (stale()) return;
      setAccountIdentity(storeRef.current.identity);
      setNotes(data.overlays);
      setAnnotationDrafts(data.annotationDrafts ?? {});
      if (privacyRevision === privacyRevisionRef.current) {
        setPrivacy({ privateModelAllowed: data.privacy?.privateModelAllowed === true, personalContextAllowed: data.privacy?.personalContextAllowed === true });
      }
      await apiRef.current.initialize(undefined, stale);
      if (stale()) return;
      setModeLabel(apiRef.current.mode); setOffline(false);
      const localAction = platformApi().connectorLocalAction;
      if (typeof localAction === 'function') {
        const [capabilityResult, migrationResult] = await Promise.all([
          Promise.resolve(localAction('tender-radar', 'radar.capabilities.get', {})).catch(() => null),
          Promise.resolve(localAction('tender-radar', 'personal.migration.status', {})).catch(() => null),
        ]);
        if (stale()) return;
        if (capabilityResult?.ok) {
          setAnnotationCapabilities(parseAnnotationCapabilities(capabilityResult.data));
          // Unify capability state sources: list lifecycle gate and annotation gate read the same snapshot.
          const capabilityValue = capabilityResult.data && typeof capabilityResult.data === 'object' ? capabilityResult.data as { state?: unknown; legacy?: unknown } : null;
          if (capabilityValue && (typeof capabilityValue.state === 'string' || typeof capabilityValue.legacy === 'boolean')) {
            setCapability(capabilityValue as RadarCapabilitySnapshotLike);
          }
        }
        setCapabilityLoaded(true);
        const migrationData = migrationResult?.ok && migrationResult.data && typeof migrationResult.data === 'object'
          ? migrationResult.data as { needed?: unknown; counts?: { notes?: unknown; manual?: unknown; drafts?: unknown } }
          : null;
        if (migrationData?.needed === true && migrationData.counts) {
          setMigrationPrompt({
            notes: Number(migrationData.counts.notes) || 0,
            manual: Number(migrationData.counts.manual) || 0,
            drafts: Number(migrationData.counts.drafts) || 0,
          });
        }
      } else {
        setCapabilityLoaded(true);
      }
      const deltaAllowed = apiRef.current.mode === 'live' && await readDeltaCapability();
      if (stale()) return;
      let fallbackToList = !deltaAllowed;
      if (deltaAllowed) {
        // P1-1b: mount/manual refresh drives main-process delta sync when capabilities allow it.
        type SyncFailure = { kind: 'offline' | 'forbidden' | 'auth'; code?: string; message?: string; network?: boolean };
        let syncFailure: SyncFailure | null = null;
        try {
          if (stale()) return;
          const synced = await platformApi().connectorLocalAction?.('tender-radar', 'radar.lifecycle.sync', {});
          if (stale()) return;
          if (!synced || !synced.ok) {
            const err = synced && typeof synced.error === 'object' ? synced.error : { message: typeof synced?.error === 'string' ? synced.error : '同步失败' };
            const code = String((err as { code?: unknown }).code ?? '');
            const message = (err as { message?: string }).message;
            const forbidden = forbiddenReadCodeOf({ code });
            if (forbidden) syncFailure = { kind: 'forbidden', code: forbidden };
            else if (code === 'AUTHENTICATION_REQUIRED' || code === 'PLATFORM_SESSION_EXPIRED') syncFailure = { kind: 'auth', code };
            else syncFailure = { kind: 'offline', code, message: syncFailureCopy(code, '', message), network: isNetworkSyncCode(code) };
          } else {
            const payload = synced.data as {
              ok?: boolean; status?: string; error?: { code?: string; message?: string };
              errorCode?: string | null; statusView?: { status?: string; errorCode?: string | null };
              skipped?: boolean | string; reason?: string;
            } | undefined;
            const skippedRaw = payload?.skipped;
            const skipReason = typeof skippedRaw === 'string' ? skippedRaw.toLowerCase() : (skippedRaw === true ? String(payload?.reason ?? '').toLowerCase() : '');
            const status = String(payload?.status ?? payload?.statusView?.status ?? '');
            const rawCode = String(payload?.errorCode ?? payload?.statusView?.errorCode ?? payload?.error?.code ?? '');
            const code = rawCode.toUpperCase().includes('ACCESS_DISABLED') ? 'ACCESS_DISABLED' : rawCode === 'PLATFORM_ACCESS_DISABLED' ? 'ACCESS_DISABLED' : rawCode;
            const message = payload?.error?.message;
            const fallbackReasons = new Set(['legacy', 'capability-unknown', 'capability_unknown', 'delta-disabled', 'delta_disabled', 'local']);
            const capabilitySkip = skippedRaw === true
              ? !skipReason || fallbackReasons.has(skipReason)
              : fallbackReasons.has(skipReason);
            if (capabilitySkip) {
              // N7: capability race (sync skipped legacy/unknown/delta-disabled/local) -> fall back to old list path.
              fallbackToList = true;
            } else if (payload && (payload.ok === false || skippedRaw)) {
              const forbidden = forbiddenReadCodeOf({ code, status: status === 'forbidden' || skipReason === 'forbidden' ? 403 : undefined });
              if (status === 'forbidden' || skipReason === 'forbidden' || code === 'FORBIDDEN' || code === 'ACCESS_DISABLED') {
                syncFailure = { kind: 'forbidden', code: forbidden ?? (code === 'ACCESS_DISABLED' ? 'ACCESS_DISABLED' : 'FORBIDDEN') };
              } else if (status === 'auth_required' || skipReason === 'auth_required' || code === 'AUTHENTICATION_REQUIRED' || code === 'PLATFORM_SESSION_EXPIRED') {
                syncFailure = { kind: 'auth', code };
              } else if (status === 'capability_unknown' || status === 'legacy') {
                fallbackToList = true;
              } else if (skipReason === 'fresh' || skipReason === 'cooldown' || skipReason === 'hidden' || skipReason === 'aborted') {
                // No sync failure: reuse the main-process snapshot without marking offline or falling back.
                syncFailure = null;
              } else {
                syncFailure = { kind: 'offline', code, message: syncFailureCopy(code, status || 'offline_stale', message), network: isNetworkSyncCode(code) };
              }
            }
          }
        } catch (reason) {
          syncFailure = { kind: 'offline', code: 'TRANSPORT_ERROR', message: syncFailureCopy('TRANSPORT_ERROR', 'offline_stale', describeError(reason)), network: true };
        }
        if (!fallbackToList) {
          if (stale()) return;
          const teamRows = await readLifecycleTeamRows();
          if (stale()) return;
          const local = storeRef.current.snapshot();
          const previousTeam = itemsRef.current.filter((item) => !isPrivate(item));
          // R2: forbidden must not retain old-account team rows; auth shows cached snapshot only;
          // only offline_stale/5xx/rebuild preserve previousTeam and mark offline.
          const team = syncFailure?.kind === 'forbidden'
            ? []
            : syncFailure?.kind === 'auth'
              ? (teamRows ?? [])
              : syncFailure
                ? (teamRows && teamRows.length ? teamRows : previousTeam)
                : (teamRows ?? []);
          setItems([...local.manual, ...team]);
          setNextCursor(null);
          setHasMore(false);
          setServerTotal(teamRows ? team.length : undefined);
          if (syncFailure?.kind === 'forbidden') {
            applyForbiddenUiState(syncFailure.code);
            setError('当前账号无权查看团队商机');
            setOffline(false);
          } else if (syncFailure?.kind === 'auth') {
            setError('平台登录已失效，请重新登录');
            setOffline(false);
          } else if (syncFailure) {
            const prefix = syncFailure.network ? '无法连接招标雷达' : '同步失败';
            setError(`${prefix}：${syncFailure.message ?? syncFailureCopy(syncFailure.code, 'offline_stale')}`);
            setOffline(true);
          } else {
            setError(null); setOffline(false);
          }
          void loadRemoved();
          setRemovedRowIds({});
          return;
        }
      }
      if (stale()) return;
      const response = await apiRef.current.client.listTenders({ limit: 100 });
      if (stale()) return;
      setItems([...storeRef.current.snapshot().manual, ...response.items]);
      setNextCursor(response.page?.cursor ?? null);
      setHasMore(Boolean(response.page?.hasMore));
      setServerTotal(typeof response.page?.total === 'number' ? response.page.total : undefined);
      setRemovedRowIds({});
      void loadRemoved();
    } catch (reason) {
      if (stale()) return;
      const configured = apiRef.current.configured;
      const code = reason instanceof TenderRadarError ? reason.code : undefined;
      const forbiddenCode = forbiddenReadCodeOf(reason);
      const local = storeRef.current.snapshot();
      const previousTeam = itemsRef.current.filter((item) => !isPrivate(item));
      if (configured && forbiddenCode) {
        // R2: read 403 permission revocation is not an offline/network condition.
        applyForbiddenUiState(forbiddenCode);
        setError('当前账号无权查看团队商机');
        setOffline(false);
        setHasMore(false);
        return;
      }
      if (configured && code === 'AUTHENTICATION_REQUIRED') {
        setItems([...local.manual, ...previousTeam]);
        setError('平台登录已失效，请重新登录');
        setOffline(false);
        setHasMore(false);
        return;
      }
      if (configured) {
        setError(`无法连接招标雷达：${describeError(reason)}`);
        setOffline(true);
      } else {
        setError(UNCONFIGURED_ERROR_KEY);
        setModeLabel(null);
      }
      // Sync/5xx failures must never wipe the currently displayed team rows back to manual-only
      // (offline reads keep the local cache visible); manual rows still come from the local snapshot.
      setItems([...local.manual, ...previousTeam]);
      setHasMore(false);
    } finally { if (mounted.current && epoch === loadEpochRef.current) setLoading(false); }
  }, [ensureSession, readDeltaCapability, readLifecycleTeamRows, invokeLocalAction, loadRemoved, applyForbiddenUiState]);
  useEffect(() => {
    reloadRef.current = () => { void load(); };
    return () => { reloadRef.current = null; };
  }, [load]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (modeLabel) void loadSettings();
  }, [modeLabel, loadSettings]);
  const MAX_LOADED_ITEMS = 500;
  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMoreRef.current) return;
    if (items.length >= MAX_LOADED_ITEMS) { setHasMore(false); return; }
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const epoch = loadEpochRef.current;
    try {
      const response = await apiRef.current.client.listTenders({ limit: 100, cursor: nextCursor });
      if (!mounted.current || epoch !== loadEpochRef.current) return;
      setItems((current) => {
        const seen = new Set(current.map((item) => item.id));
        return [...current, ...response.items.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(response.page?.cursor ?? null);
      setHasMore(Boolean(response.page?.hasMore));
    } catch (reason) {
      if (!mounted.current || epoch !== loadEpochRef.current) return;
      const forbiddenCode = forbiddenReadCodeOf(reason);
      if (forbiddenCode) {
        applyForbiddenUiState(forbiddenCode);
        setError('当前账号无权查看团队商机');
        setOffline(false);
      } else {
        // Failure stays persistent until manually closed (shared/feedback DecisionCard; no auto-toast).
        setError(`加载更多失败：${describeError(reason)}`);
      }
    } finally { loadingMoreRef.current = false; if (mounted.current && epoch === loadEpochRef.current) setLoadingMore(false); }
  }, [nextCursor, items.length, invokeLocalAction, applyForbiddenUiState]);

  // P1-2 server-side search mapping (design §9.3 A/§10.2 #46): independent of cache/sync token.
  const advancedSearchEnabled = capabilityGates.known && !capabilityGates.legacy;
  const p1QueryDisabled = capabilityGates.legacy || capabilityGates.unknown;
  const searchParams = useMemo(() => ({
    q: filters.q,
    category: filters.category,
    region: filters.region,
    status: filters.status,
    hasDetail: filters.hasDetail,
    buyer: advancedSearchEnabled ? filters.buyer ?? '' : '',
    deadlineFrom: advancedSearchEnabled ? filters.deadlineFrom ?? '' : '',
    deadlineTo: advancedSearchEnabled ? filters.deadlineTo ?? '' : '',
    ...(lifecycleEnabled ? { archiveState: filters.archiveState ?? 'active' as const } : {}),
    scope: filters.scope,
    legacy: p1QueryDisabled,
    sendLifecycleState: lifecycleEnabled,
    advancedFilters: advancedSearchEnabled,
  }), [filters, lifecycleEnabled, advancedSearchEnabled, p1QueryDisabled]);
  const searchCriteriaActive = useMemo(() => hasTenderServerSearchCriteria(searchParams), [searchParams]);
  const searchActive = searchCriteriaActive;
  const searchQueryKey = useMemo(() => JSON.stringify(searchParams), [searchParams]);
  const currentSearchCursorKind = useMemo(() => tenderSearchCursorKind({
    legacy: p1QueryDisabled,
    ...(searchParams.archiveState !== undefined ? { archiveState: searchParams.archiveState } : {}),
    ...(searchParams.buyer !== undefined ? { buyer: searchParams.buyer } : {}),
    ...(searchParams.deadlineFrom !== undefined ? { deadlineFrom: searchParams.deadlineFrom } : {}),
    ...(searchParams.deadlineTo !== undefined ? { deadlineTo: searchParams.deadlineTo } : {}),
  }), [p1QueryDisabled, searchParams.archiveState, searchParams.buyer, searchParams.deadlineFrom, searchParams.deadlineTo]);
  useEffect(() => {
    const epoch = ++searchEpochRef.current;
    if (!searchActive) {
      setSearchItems([]); setSearchError(null); setSearchLoading(false); setSearchHasMore(false); setSearchCursor(null);
      searchRequestRef.current = null;
      return undefined;
    }
    setSearchItems([]); setSearchLoading(true); setSearchError(null); setSearchHasMore(false); setSearchCursor(null);
    searchRequestRef.current = { key: searchQueryKey, kind: currentSearchCursorKind };
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const query = buildTenderSearchQuery(searchParams);
          const response = await apiRef.current.client.listTenders(query);
          if (!mounted.current || epoch !== searchEpochRef.current) return;
          setSearchItems(response.items.filter((item) => !isPrivate(item)));
          setSearchCursor(response.page?.cursor ?? null);
          setSearchHasMore(Boolean(response.page?.hasMore));
        } catch (reason) {
          if (!mounted.current || epoch !== searchEpochRef.current) return;
          const forbiddenCode = forbiddenReadCodeOf(reason);
          if (forbiddenCode) {
            applyForbiddenUiState(forbiddenCode);
            setError('当前账号无权查看团队商机');
          } else {
            setSearchItems([]);
            setSearchError(describeError(reason));
          }
        } finally {
          if (mounted.current && epoch === searchEpochRef.current) setSearchLoading(false);
        }
      })();
    }, 300);
    return () => clearTimeout(timer);
  }, [searchActive, searchQueryKey, searchParams, currentSearchCursorKind, applyForbiddenUiState]);
  const loadMoreSearch = useCallback(async () => {
    if (!searchActive || !searchCursor || !searchHasMore || searchLoadingMoreRef.current) return;
    const requestMeta = searchRequestRef.current;
    if (!requestMeta || requestMeta.key !== searchQueryKey || requestMeta.kind !== currentSearchCursorKind) {
      // Never mix offset and keyset cursors; a stale cursor is dropped.
      setSearchCursor(null); setSearchHasMore(false);
      return;
    }
    searchLoadingMoreRef.current = true;
    setSearchLoadingMore(true);
    const epoch = searchEpochRef.current;
    try {
      const query = buildTenderSearchQuery({ ...searchParams, cursor: searchCursor, cursorKind: requestMeta.kind });
      const response = await apiRef.current.client.listTenders(query);
      if (!mounted.current || epoch !== searchEpochRef.current) return;
      setSearchItems((current) => {
        const seen = new Set(current.map((item) => item.id));
        return [...current, ...response.items.filter((item) => !isPrivate(item) && !seen.has(item.id))];
      });
      setSearchCursor(response.page?.cursor ?? null);
      setSearchHasMore(Boolean(response.page?.hasMore));
    } catch (reason) {
      if (!mounted.current || epoch !== searchEpochRef.current) return;
      const forbiddenCode = forbiddenReadCodeOf(reason);
      if (forbiddenCode) {
        applyForbiddenUiState(forbiddenCode);
        setError('当前账号无权查看团队商机');
      } else {
        setSearchError(`加载更多失败：${describeError(reason)}`);
      }
    } finally {
      searchLoadingMoreRef.current = false;
      if (mounted.current) setSearchLoadingMore(false);
    }
  }, [searchActive, searchCursor, searchHasMore, searchQueryKey, currentSearchCursorKind, searchParams, applyForbiddenUiState]);

  // 侧栏点历史 → 面板就用这条会话：读它的条目、接着聊，不再 createSession。
  // 只有确实没有可用会话（新会话 / 无历史）时才建新的。
  // 采用前先核这条会话的隐私账本：与当前开关不同就先问（session-history.ts）。
  useEffect(() => {
    if (loading || !incomingSessionId) return undefined;
    if (sessionRef.current === incomingSessionId) return undefined;
    if (privacyChangingRef.current || privacyBlockedRef.current) return undefined;
    let cancelled = false;
    void (async () => {
      const recorded = await readSessionFlags(incomingSessionId);
      if (cancelled) return;
      const decision = adoptionPrivacy(privacyRef.current, recorded);
      if (decision.differs) {
        setAdoption({ sessionId: incomingSessionId, next: decision.next, copy: decision.copy });
        return;
      }
      adoptSession(incomingSessionId);
    })();
    return () => { cancelled = true; };
    // effectiveSessionId / privacyBlocked 是「这一拍不能采用」的解除信号：隐私轮换或墓碑恢复
    // 结束时它们会变，采用那一拍被跳过的话必须在这里重来，否则侧栏与面板会停在两条会话上。
  }, [incomingSessionId, loading, effectiveSessionId, privacyBlocked, readSessionFlags, adoptSession]);
  // 宿主把 frame 退回草稿（侧栏「新建对话」/ 面板头部的「＋」）：旧会话留在历史里可回访，面板换一条新的。
  const previousIncomingRef = useRef<string | null>(incomingSessionId);
  useEffect(() => {
    incomingRef.current = incomingSessionId;
    const previous = previousIncomingRef.current;
    previousIncomingRef.current = incomingSessionId;
    if (!previous || incomingSessionId) return;
    setAdoption(null);
    pendingSessionRef.current = null;
    sessionRef.current = null; setEffectiveSessionId(null);
    const started = newChatRef.current;
    void ensureSession().then((created) => {
      if (created || !started) return;
      // 「＋」没建出新会话：提示已经由 ensureSession 进了 setNotice，这里把宿主与面板都退回
      // 用户原来那条——失败不能让当前对话凭空消失（侧栏高亮也必须跟着回去）。
      newChatRef.current = null; setNewChatBusy(false);
      if (started.from) restoreFrame(started.from);
    });
  }, [incomingSessionId, ensureSession, restoreFrame]);
  // 新会话真被采用（effectiveSessionId 有了值）才解除「＋」的 busy。
  useEffect(() => {
    if (!newChatRef.current || !effectiveSessionId) return;
    newChatRef.current = null; setNewChatBusy(false);
  }, [effectiveSessionId]);
  // 只有没有传入会话时才建：有了历史会话就不再多产生一条「新会话」。
  useEffect(() => { if (incomingSessionId) return; void ensureSession(); }, [ensureSession, incomingSessionId]);
  // Recovery after a privacy tombstone (or any other reset) leaves the panel without a
  // session; open a fresh one so the composer cannot dead-end on "正在准备对话…".
  // 传入的历史会话在核对/确认中时不算"没有会话"，不能抢着建新的。
  useEffect(() => {
    if (incomingSessionId || loading || effectiveSessionId || privacyBlocked || privacyChangingRef.current) return;
    void ensureSession();
  }, [incomingSessionId, loading, effectiveSessionId, privacyBlocked, ensureSession]);

  const selectedId = selected?.id ?? null;
  const replaceSelected = useCallback((next: Opportunity | null | ((current: Opportunity | null) => Opportunity | null)) => {
    const value = typeof next === 'function' ? next(selectedRef.current) : next;
    selectedRef.current = value;
    setSelected(value);
  }, []);
  const selectedTaskEntry = selectedId ? taskSnapshot.entries[selectedId] ?? null : null;
  const analysis = selected && !isPrivate(selected) ? selectedTaskEntry?.report ?? null : null;
  const selectedTaskView = selectedTaskEntry
    ? taskViewOf(selectedTaskEntry, { submitting: submittingIds.has(selectedTaskEntry.tenderId) })
    : null;
  const clearSelected = useCallback(() => {
    selectionEpochRef.current += 1;
    // Returning to the list only clears the UI selection; the store entries and subscriptions stay alive.
    replaceSelected(null);
  }, [replaceSelected]);
  useEffect(() => {
    if (!selected || isPrivate(selected)) {
      if (selected && isPrivate(selected)) taskStore.setActiveTender(null);
      return undefined;
    }
    setDetailError(null);
    setDetailFailure(null);
    setDetailForbidden(false);
    setDetailRemoved(null);
    const tenderId = selected.id;
    const epoch = selectionEpochRef.current;
    let alive = true;
    const isCurrent = () => alive && epoch === selectionEpochRef.current && selectedRef.current?.id === tenderId;
    const controller = new AbortController();
    taskStore.setActiveTender(tenderId);
    // An active summary gets an immediate hydrating placeholder (never 0%); a terminal/succeeded
    // summary waits for the fresh detail + /status reconcile so existing terminal flows stay unchanged.
    if (!taskStore.getEntry(tenderId) && selected.analysisSummary?.analysisId
      && (selected.analysisSummary.status === 'queued' || selected.analysisSummary.status === 'running')) {
      taskStore.beginHydrate(tenderId, selected.analysisSummary);
    }
    const load = async () => {
      try {
        const freshDetail = await apiRef.current.client.getTender(tenderId, { signal: controller.signal });
        if (!isCurrent()) return;
        // Fresh detail without an analysisSummary.analysisId is authoritative (version bump / job
        // removed): keep it raw so hydrate releases any stale store entry/subscription instead of
        // re-injecting the old summary onto the new version.
        const detail = freshDetail.analysisSummary?.analysisId
          ? patchOpportunityWithTasks(freshDetail, taskStore.getSnapshot().entries)
          : freshDetail;
        setDetailForbidden(false); setDetailRemoved(null);
        setItems((current) => current.map((item) => item.id === tenderId ? detail : item));
        replaceSelected((current) => current?.id === tenderId ? detail : current);
        taskSupervisor.setTarget(tenderId, detail);
        await taskSupervisor.hydrate(tenderId, detail);
      } catch (reason) {
        if (isCurrent() && !(reason instanceof TenderRadarError && reason.code === 'CANCELLED')) {
          const code = reason instanceof TenderRadarError ? reason.code : undefined;
          const status = reason instanceof TenderRadarError ? reason.status : undefined;
          const forbiddenCode = forbiddenReadCodeOf(reason) ?? (code === 'FORBIDDEN' || code === 'ACCESS_DISABLED' || status === 403 ? (code === 'ACCESS_DISABLED' ? 'ACCESS_DISABLED' : 'FORBIDDEN') : undefined);
          const forbidden = Boolean(forbiddenCode);
          const notFound = code === 'NOT_FOUND' || code === 'TENDER_DELETED' || status === 404;
          setDetailFailure(
            reason instanceof TenderRadarError
              ? { code: reason.code, ...(typeof reason.status === 'number' ? { status: reason.status } : {}) }
              : null,
          );
          if (forbidden) {
            // Read 403: clear EVERY team-scoped renderer state + main metadata/token; keep login ticket.
            const fallbackItem = selected;
            applyForbiddenUiState(forbiddenCode ?? 'FORBIDDEN');
            // Keep the local imported-project fallback snapshot (§8.3), not team data.
            void platformApi().bidImportLookup?.(BID_IMPORT_AGENT, tenderId).then((hit) => {
              if (!mounted.current || !hit || !fallbackItem) return;
              setForbiddenImported({ item: fallbackItem, ...(hit.projectName ? { projectName: hit.projectName } : {}), ...(hit.snapshot ? { snapshot: hit.snapshot } : {}), ...(typeof hit.importedAt === 'number' ? { importedAt: hit.importedAt } : {}) });
            }).catch(() => undefined);
          } else if (notFound) {
            // 404 is ambiguous (deleted/excluded/invisible): never assert 'deleted' locally.
            // Main preserves any existing tombstone reason, advances tombstone revision (+1), and
            // runs shared delete cleanup; unknown ids stay untombstoned and only clean orphans.
            const requested = code === 'TENDER_DELETED' ? 'deleted' : 'unknown';
            const fallbackRevision = capturedRevisionOf(selected);
            const fallbackTitle = typeof selected.title === 'string' && selected.title.trim() ? selected.title.trim().slice(0, 200) : undefined;
            setDetailError(null);
            setDetailForbidden(false);
            setDetailRemoved({ reason: requested === 'deleted' ? 'deleted' : undefined });
            void recordRemoved(tenderId, requested, {
              ...(fallbackRevision !== undefined ? { revision: fallbackRevision } : {}),
              ...(fallbackTitle ? { title: fallbackTitle } : {}),
            }).then((result) => {
              if (!mounted.current) return;
              const finalReason = result.reason;
              if (finalReason === 'deleted' || finalReason === 'excluded') {
                setDetailRemoved({ reason: finalReason });
                setRemovedRowIds((current) => ({ ...current, [tenderId]: finalReason }));
              } else if (result.recorded && finalReason) {
                setDetailRemoved({ reason: finalReason });
                setRemovedRowIds((current) => ({ ...current, [tenderId]: finalReason }));
              } else if (finalReason) {
                // Existing tombstone reason preserved.
                setDetailRemoved({ reason: finalReason });
                setRemovedRowIds((current) => ({ ...current, [tenderId]: finalReason }));
              } else {
                // Unknown id: neutral 404 panel, no tombstone count / removedRowIds change.
                setDetailRemoved({});
              }
            });
          } else {
            const message = describeError(reason);
            setDetailError(message);
            const currentEntry = taskStore.getEntry(tenderId);
            if (currentEntry && currentEntry.status === 'hydrating' && currentEntry.phase === 'hydrating') {
              taskStore.hydrateFailed(tenderId, message, { requestEpoch: currentEntry.runEpoch });
            }
          }
        }
      }
    };
    void load();
    return () => { alive = false; controller.abort(); };
  }, [selectedId, replaceSelected, detailRevision, taskStore, taskSupervisor, invokeLocalAction, recordRemoved, applyForbiddenUiState]);
  // Terminal/new-run updates flow back into items and selected.analysisSummary so list rows, export
  // and the chat view snapshot never keep a stale analysis status/score.
  useEffect(() => {
    const entries = taskSnapshot.entries;
    if (!Object.keys(entries).length) return;
    const patch = (item: Opportunity): Opportunity => patchOpportunityWithTasks(item, entries);
    setItems((current) => {
      let changed = false;
      const next = current.map((item) => { const patched = patch(item); if (patched !== item) changed = true; return patched; });
      return changed ? next : current;
    });
    replaceSelected((current) => current ? patch(current) : current);
  }, [taskSnapshot, selectedId, replaceSelected]);
  const displayItems = searchActive
    ? searchItems.filter((item) => !isPrivate(item) && (lifecycleEnabled || item.archiveState !== 'archived'))
    : lifecycleEnabled ? items : items.filter((item) => isPrivate(item) || item.archiveState !== 'archived');
  const baseItems = useMemo(() => {
    if (searchActive) return displayItems;
    return displayItems.filter((item) => filters.scope === 'all' || (filters.scope === 'private' ? isPrivate(item) : !isPrivate(item)));
  }, [displayItems, filters.scope, searchActive]);
  // Server search is authoritative: no local band/urgent/local-only status filtering or re-sorting.
  const visibleItems = useMemo(() => searchActive ? displayItems : filterOpportunities(displayItems, filters), [displayItems, filters, searchActive]);
  const counts: RadarCounts = useMemo(() => ({
    total: baseItems.length,
    strong: baseItems.filter((item) => item.score?.band === 'strong').length,
    dueWithin7d: baseItems.filter((item) => { const left = daysLeft(item.deadline); return left !== null && left >= 0 && left <= 7; }).length,
    following: baseItems.filter((item) => isPrivate(item) ? item.status === 'following' : item.followUp?.status === 'following').length,
  }), [baseItems]);
  const facets: RadarFacets = useMemo(() => {
    const categories = [...new Set(baseItems.map((item) => item.category).filter((value): value is string => Boolean(value)))].slice(0, 200);
    const regions = [...new Set(baseItems.map((item) => item.region).filter((value): value is string => Boolean(value)))].slice(0, 200);
    // Keep the active filter selectable even when it is not in the loaded page.
    if (filters.category !== 'all' && !categories.includes(filters.category)) categories.push(filters.category);
    if (filters.region !== 'all' && !regions.includes(filters.region)) regions.push(filters.region);
    return { categories, regions };
  }, [baseItems, filters.category, filters.region]);
  // The model gets aggregates only for rows it may see; the human's KPI cards keep
  // showing the full scope (looking at "我的" locally does not grant model access).
  const modelAllowedBase = useMemo(() => baseItems.filter((item) => privacy.privateModelAllowed || !isPrivate(item)), [baseItems, privacy.privateModelAllowed]);
  const snapshotCounts = useMemo(() => ({
    visible: visibleItems.filter((item) => privacy.privateModelAllowed || !isPrivate(item)).length,
    total: modelAllowedBase.length,
    strong: modelAllowedBase.filter((item) => item.score?.band === 'strong').length,
    dueWithin7d: modelAllowedBase.filter((item) => { const left = daysLeft(item.deadline); return left !== null && left >= 0 && left <= 7; }).length,
    following: modelAllowedBase.filter((item) => isPrivate(item) ? item.status === 'following' : item.followUp?.status === 'following').length,
  }), [modelAllowedBase, visibleItems, privacy.privateModelAllowed]);
  const contextChipOptions = useMemo(
    () => contextOptions({ selectedTitle: selected?.title ?? null, count: visibleItems.length, summary: summarizeFilters(filters) }),
    [selected?.title, visibleItems.length, filters],
  );
  const contextChipLabel = contextChipOptions.find((option) => option.mode === contextMode)?.label ?? '当前列表';
  /**
   * 把「最后用的上下文」记到当前会话的账本里（写一次，不落对话行、不进 prompt）。
   * 上下文切换是它唯一的写入点：历史列表看到的是最后一次，而不是第一次。
   */
  const recordLastContext = useCallback((next: ContextMode) => {
    const sessionId = sessionRef.current;
    if (!sessionId) return;
    const tenderId = next === 'tender' ? selectedRef.current?.id : undefined;
    void writeSessionFlags(sessionId, privacyRef.current, tenderId ? { mode: next, tenderId } : { mode: next });
  }, [writeSessionFlags]);
  /**
   * 切换上下文：对话不清空、已发生的对话不改写，只在消息流里插一行界面分隔，
   * 从下一条消息起生效。分隔行不是 SessionEntry（不落库），也不进 prompt。
   */
  const changeContextMode = (next: ContextMode) => {
    if (next === contextMode) return;
    const option = contextChipOptions.find((entry) => entry.mode === next);
    if (!option || option.disabled) return;
    const entries = session.entries ?? [];
    const lastEntryId = (entries[entries.length - 1] as { id?: string } | undefined)?.id ?? null;
    const sessionId = effectiveSessionId ?? '';
    setContextMode(next);
    recordLastContext(next);
    setContextMarkers((current) => [
      ...current.filter((marker) => marker.sessionId === sessionId).slice(-19),
      { id: id('ctx'), sessionId, afterEntryId: lastEntryId, label: contextSwitchNote(option.label) },
    ]);
  };
  // 只展示当前会话的分隔行：换一条会话，上一条的分隔行不该跟着走。
  const visibleContextMarkers = useMemo(
    () => contextMarkers.filter((marker) => marker.sessionId === (effectiveSessionId ?? '')),
    [contextMarkers, effectiveSessionId],
  );
  /** 锁：窄卡片里它是两个开关的入口；两行布局里开关就在第二行，锁只送焦点。 */
  const openPrivacyDetail = () => {
    if (twoRow) {
      privacyRowRef.current?.querySelector<HTMLElement>('[data-privacy-switch]')?.focus();
      return;
    }
    setHeadMenu((current) => (current === 'privacy' ? null : 'privacy'));
  };
  /** 一行布局里历史住在 ⋯ 浮层里；两行布局是行 1 的独立「历史」按钮。两处不共存。 */
  const historyVisible = twoRow ? historyOpen : headMenu === 'settings';
  const loadHistory = useCallback(async () => {
    const api = sparkii();
    if (typeof api.listChatSessions !== 'function') {
      setHistoryRows([]); setHistoryError('历史对话暂不可用');
      return;
    }
    setHistoryLoading(true);
    try {
      // 壳层的会话目录就是真相源：展开时现读一次，不留缓存副本、也不轮询。
      const rows = sortSessionsRecentFirst(await api.listChatSessions('tender-radar'));
      if (!mounted.current) return;
      const records = await Promise.all(rows.map((row) => readSessionRecord(row.id)));
      if (!mounted.current) return;
      setHistoryRows(rows);
      setHistoryContexts(Object.fromEntries(rows.map((row, index) => [row.id, records[index]?.lastContext ?? null])));
      setHistoryError(null);
      setHistoryRead(true);
    } catch (reason) {
      if (mounted.current) { setHistoryRows([]); setHistoryError(`历史对话读取失败：${describeError(reason)}`); }
    } finally {
      if (mounted.current) setHistoryLoading(false);
    }
  }, [readSessionRecord]);
  useEffect(() => { if (historyVisible) void loadHistory(); }, [historyVisible, loadHistory]);
  const historyItems = useMemo<SessionHistoryRow[]>(() => historyRows.map((row) => ({
    id: row.id,
    title: sessionDisplayName(row),
    when: relativeTimeLabel(row.updatedAt),
    // 「最后使用的上下文」，不是「当时的」：查不到那条商机就说它不可用，不默认成当前列表。
    context: historyContextLabel(historyContexts[row.id] ?? null, (tenderId) => items.find((item) => item.id === tenderId)?.title),
    active: row.id === effectiveSessionId,
  })), [historyRows, historyContexts, items, effectiveSessionId]);
  /**
   * 点历史一条 = 点侧栏那一行：走宿主的采用路径 restoreFrame → focusSession / openSession
   * → incomingSessionId → readSessionFlags → adoptionPrivacy（隐私不一致时才弹采用确认）。
   * 这里绝不直接 setEffectiveSessionId：那等于绕过隐私账本静默采用一条旧会话。
   */
  const openHistorySession = (sessionId: string) => {
    setHistoryOpen(false); setHeadMenu(null);
    restoreFrame(sessionId);
  };
  /**
   * 「＋」新建对话：走壳层现成的 actions.newSession()（帧回到草稿），新会话由下面那条
   * 草稿 effect 经 ensureSession 建出来。busy 期间再点直接返回：连点不得开出两条会话。
   * 失败只进 setNotice，并把宿主与面板退回原来那条（见草稿 effect）。
   */
  const startNewConversation = () => {
    if (newChatRef.current) return;
    setHistoryOpen(false); setHeadMenu(null);
    const from = sessionRef.current;
    if (!from) { actionsRef.current.newSession(); return; }
    newChatRef.current = { from };
    setNewChatBusy(true);
    actionsRef.current.newSession();
  };
  const openItem = (item: Opportunity) => {
    // Survives 返回列表 (which clears `selected`) so the list can show where you were.
    if (!isPrivate(item)) lastTeamTenderIdRef.current = item.id;
    deletedTenderIdsRef.current.delete(item.id);
    setLastViewedId(item.id);
    selectionEpochRef.current += 1;
    replaceSelected(item); setView('detail'); setDetailError(null); setDetailFailure(null); setAttachmentWarning(null);
    setDetailForbidden(false); setForbiddenImported(null); setDetailRemoved(null); setWriteValidationError(null);
    // 打开商机 = 上下文从「当前列表」换成「当前商机」。用户显式选的「不带上下文」不动。
    if (contextMode !== 'none') { setContextMode('tender'); recordLastContext('tender'); }
  };
  const selectedNotes = selected ? notes[selected.id] ?? [] : [];
  const patchTender = useCallback((tenderId: string, patch: Partial<Tender>) => {
    setItems((current) => current.map((row) => row.id === tenderId && !isPrivate(row) ? { ...row, ...patch } : row));
    replaceSelected((current) => current && current.id === tenderId && !isPrivate(current) ? { ...current, ...patch } : current);
  }, [replaceSelected]);
  const completeMigrationCopy = async () => {
    if (migrationBusy) return;
    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const localAction = platformApi().connectorLocalAction;
      if (typeof localAction !== 'function') throw new Error('本地迁移暂不可用');
      const result = await localAction('tender-radar', 'personal.migration.copy', {});
      if (!result.ok) throw new Error(typeof result.error === 'string' ? result.error : result.error?.message ?? '本机数据复制失败');
      const data = await storeRef.current.load();
      if (!mounted.current) return;
      setNotes(data.overlays);
      setAnnotationDrafts(data.annotationDrafts ?? {});
      setMigrationPrompt(null);
      // Copying never sends an import request; the independent import confirm modal is the next step.
      const manualIds = new Set(data.manual.map((entry) => entry.id));
      const prep = prepareAnnotationImport(data.overlays, manualIds);
      if (prep.noteCount > 0 && annotationCapabilities.confirmed && annotationCapabilities.state === 'ready'
        && annotationCapabilities.enabled.annotations === true) {
        setMigrationImportError(null);
        setMigrationImportPrompt(true);
      }
    } catch (reason) {
      if (mounted.current) setMigrationError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (mounted.current) setMigrationBusy(false);
    }
  };
  const chooseMigrationLocalOnly = async () => {
    if (migrationBusy) return;
    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const localAction = platformApi().connectorLocalAction;
      if (typeof localAction !== 'function') throw new Error('本地迁移暂不可用');
      const result = await localAction('tender-radar', 'personal.migration.local_only', {});
      if (!result.ok) throw new Error(typeof result.error === 'string' ? result.error : result.error?.message ?? '本机保留选择保存失败');
      if (mounted.current) setMigrationPrompt(null);
    } catch (reason) {
      if (mounted.current) setMigrationError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (mounted.current) setMigrationBusy(false);
    }
  };
  const applyNotesToStore = async (
    before: Record<string, PersonalNote[]>,
    after: Record<string, PersonalNote[]>,
    changedTenderIds: string[],
  ) => {
    for (const tenderId of changedTenderIds) {
      const previous = before[tenderId] ?? [];
      const next = after[tenderId] ?? [];
      if (JSON.stringify(previous) === JSON.stringify(next)) continue;
      try {
        await storeRef.current.setNotes(tenderId, next);
      } catch {
        // Keep the previous local notes if main validation rejects the mutation.
        setNotes((current) => ({ ...current, [tenderId]: previous }));
      }
    }
  };
  const runMigrationImport = async (opts: { onlyIds?: string[]; retry?: MigrationImportRetry } = {}) => {
    const gateKey = 'annotation-import';
    if (!migrationGateRef.current.tryAcquire(gateKey)) return;
    setMigrationImportBusy(true);
    setMigrationImportError(null);
    let snapshot = '';
    let plan: MigrationImportBatch[] = [];
    let completed: AnnotationImportResult[] = [];
    let batchIndex = 0;
    let onlyIds: string[] | undefined;
    try {
      const currentNotes = notes;
      onlyIds = opts.onlyIds ?? opts.retry?.onlyIds;
      const manualIds = new Set(storeRef.current.snapshot().manual.map((entry) => entry.id));
      const prep = prepareAnnotationImport(currentNotes, manualIds, { includeSkipped: Boolean(onlyIds) });
      const only = onlyIds ? new Set(onlyIds) : null;
      const selected = only
        ? {
          valid: prep.valid.filter((entry) => only.has(entry.note.id)),
          invalid: prep.invalid.filter((entry) => only.has(entry.note.id)),
          noteCount: prep.noteCount,
        }
        : prep;
      if (selected.valid.length === 0 && selected.invalid.length === 0) {
        setMigrationImportPrompt(false);
        setMigrationImportError('没有可导入的本机批注');
        migrationImportAttemptRef.current = null;
        return;
      }
      snapshot = JSON.stringify({
        valid: selected.valid.map((entry) => [entry.tenderId, entry.note.id, entry.trimmedBody, entry.note.createdAt]),
        invalid: selected.invalid.map((entry) => [entry.tenderId, entry.note.id, entry.note.text, entry.note.createdAt]),
      });
      const reuse = opts.retry && opts.retry.snapshot === snapshot ? opts.retry : undefined;
      if (reuse) {
        plan = reuse.batches;
        completed = [...reuse.completed];
      } else {
        plan = chunkBatches(selected.valid, 200).map((batch) => ({
          key: id('import'),
          items: batch.map((entry) => ({
            tenderId: entry.tenderId, sourceLocalId: entry.note.id, body: entry.trimmedBody, createdAt: entry.note.createdAt,
          })),
        }));
        completed = [];
      }
      for (batchIndex = 0; batchIndex < plan.length; batchIndex += 1) {
        const batch = plan[batchIndex]!;
        const result = await apiRef.current.client.importAnnotations({ items: batch.items }, { idempotencyKey: batch.key });
        completed.push(result);
      }
      const aggregate: AnnotationImportResult = { imported: 0, importedItems: [], skipped: [], tenderRevisions: [], revision: 0 };
      let workingNotes = currentNotes;
      for (const result of completed) {
        aggregate.imported += result.imported;
        aggregate.importedItems.push(...result.importedItems);
        aggregate.skipped.push(...result.skipped);
        for (const revision of result.tenderRevisions) {
          const existing = aggregate.tenderRevisions.findIndex((entry) => entry.tenderId === revision.tenderId);
          if (existing === -1) aggregate.tenderRevisions.push(revision);
          else aggregate.tenderRevisions[existing] = revision;
        }
        aggregate.revision = Math.max(aggregate.revision, result.revision);
        workingNotes = applyAnnotationImportToNotes(workingNotes, result, new Date().toISOString()).overlays;
      }
      const localInvalid = invalidNotesToSkipped(selected.invalid);
      if (localInvalid.length > 0) {
        workingNotes = applyAnnotationImportToNotes(workingNotes, { importedItems: [], skipped: localInvalid }, new Date().toISOString()).overlays;
      }
      const changedIds = [...new Set([...Object.keys(currentNotes), ...Object.keys(workingNotes)])]
        .filter((tenderId) => JSON.stringify(currentNotes[tenderId] ?? []) !== JSON.stringify(workingNotes[tenderId] ?? []));
      setNotes(workingNotes);
      await applyNotesToStore(currentNotes, workingNotes, changedIds);
      for (const revision of aggregate.tenderRevisions) patchTender(revision.tenderId, { revision: revision.revision });
      setMigrationImportOutcome(annotateImportResult(aggregate, localInvalid));
      setMigrationImportPrompt(false);
      migrationImportAttemptRef.current = null;
    } catch (reason) {
      migrationImportAttemptRef.current = {
        snapshot, batches: plan.slice(batchIndex), completed,
        ...(onlyIds ? { onlyIds } : {}),
      };
      setMigrationImportError(describeError(reason));
      // Keep the modal visible for retry/close even when a result-card "重试跳过项" failed after it closed.
      if (mounted.current) setMigrationImportPrompt(true);
    } finally {
      migrationGateRef.current.release(gateKey);
      if (mounted.current) setMigrationImportBusy(false);
    }
  };
  const localContactAvailable = useMemo(() => {
    void contactRevision;
    const contact = selected ? storeRef.current.contactFor(selected.id) : undefined;
    return Boolean(contact?.name || contact?.phone);
  }, [selected, contactRevision]);

  // Tell main about the current detail's attachments/archive flags so supersede/archive copies stay honest.
  useEffect(() => {
    if (!selected || isPrivate(selected)) return;
    const localApi = platformApi();
    if (typeof localApi.connectorLocalAction !== 'function') return;
    const attachments = 'attachments' in selected && Array.isArray(selected.attachments)
      ? selected.attachments.map((entry) => entry.id)
      : undefined;
    const syncKey = JSON.stringify([
      selected.id, selected.version, selected.attachmentsVersion ?? null, selected.archiveState ?? null, attachments ?? null,
    ]);
    if (lastAttachmentSyncKeyRef.current === syncKey) return;
    lastAttachmentSyncKeyRef.current = syncKey;
    const accountGen = storeRef.current.accountGeneration();
    void localApi.connectorLocalAction('tender-radar', 'attachment.sync', {
      tender: { ...teamAttachmentTenderMeta(selected), ...(attachments ? { attachments } : {}) },
    }).then((result) => {
      if (accountGen !== storeRef.current.accountGeneration()) return;
      if (result.ok && result.data && typeof result.data === 'object') {
        const cleanup = (result.data as { cleanup?: { failedCount?: unknown } }).cleanup;
        if (typeof cleanup?.failedCount === 'number' && cleanup.failedCount > 0) {
          setAttachmentWarning('本机旧附件缓存清理失败；可稍后再次打开以重试清理。');
        }
      }
      setAttachmentCacheRevision((value) => value + 1);
    }).catch(() => {
      // Leave retry to the next selection/refresh; never fake success.
    });
  }, [selected]);
  // Push the current view to main so the model can look at it through radar.view.get.
  // Nothing here enters the user message; private rows stay in the renderer unless the
  // switch is on, and main re-checks the persisted flags before serving it.
  useEffect(() => {
    if (!effectiveSessionId || privacyBlockedRef.current || privacyChangingRef.current) return;
    const api = platformApi();
    if (typeof api.connectorLocalAction !== 'function') return;
    const push = () => {
      const payload = buildViewSnapshot({
        filters, visible: visibleItems, selected, counts: snapshotCounts, privacy: privacyRef.current,
        // 切换上下文立即重推一次（它在这句 effect 的依赖里），不等下一个心跳节拍。
        contextMode,
        selectedDetail: selected && !isPrivate(selected) ? {
          analysisVersion: selected.analysisSummary?.version,
          analysisStatus: selected.analysisSummary?.status,
          attachments: teamAttachments(selected).length,
        } : null,
        ui: { view, offline, mode: modeLabel, detailError, chatOpen },
      });
      void api.connectorLocalAction?.('tender-radar', 'view.snapshot', { snapshot: payload }, effectiveSessionId).catch(() => undefined);
    };
    const timer = setTimeout(push, 200);
    // Heartbeat: the snapshot TTL is 10 minutes, so an idle panel must refresh itself or
    // the model would be told the screen is gone while it is still on screen.
    // contextMode 在依赖里：用户切换上下文时立即重推（including 'none'，它不清空 counts、不停心跳）。
    const heartbeat = setInterval(push, 60_000);
    return () => { clearTimeout(timer); clearInterval(heartbeat); };
  }, [effectiveSessionId, filters, visibleItems, selected, snapshotCounts, privacy, view, offline, modeLabel, detailError, chatOpen, contextMode]);
  useEffect(() => () => {
    const api = platformApi();
    const sessionId = sessionRef.current;
    if (!sessionId || typeof api.connectorLocalAction !== 'function') return;
    void api.connectorLocalAction('tender-radar', 'view.clear', {}, sessionId).catch(() => undefined);
  }, []);
  // 切会话时把上一条的视图快照清掉：那个 session 已经离开屏幕，私有行列不能还在主进程里
  // 等 10 分钟 TTL 过期。
  const previousSnapshotSessionRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousSnapshotSessionRef.current;
    previousSnapshotSessionRef.current = effectiveSessionId;
    if (!previous || previous === effectiveSessionId) return;
    const api = platformApi();
    if (typeof api.connectorLocalAction !== 'function') return;
    void api.connectorLocalAction('tender-radar', 'view.clear', {}, previous).catch(() => undefined);
  }, [effectiveSessionId]);

  const saveNote = async (item: Opportunity, text: string, anchor?: string, noteId?: string): Promise<void> => {
    const accountGen = storeRef.current.accountGeneration();
    setBusy(true); setDetailError(null);
    try {
      if (containsContactData(text) || (anchor !== undefined && containsContactData(anchor))) throw new Error('个人补充不能包含联系人或电话');
      const current = notes[item.id] ?? [];
      const next = noteId ? current.map((note) => note.id === noteId ? { ...note, text, anchor } : note) : [...current, { id: id('note'), tenderId: item.id, text, anchor, createdAt: new Date().toISOString(), basedOn: isPrivate(item) ? 0 : item.analysisSummary?.version ?? 0 }];
      await storeRef.current.setNotes(item.id, next);
      if (accountGen !== storeRef.current.accountGeneration()) return;
      setNotes((value) => ({ ...value, [item.id]: next }));
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return;
      setDetailError(describeError(reason)); throw reason;
    }
    finally { if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  const deleteNote = async (item: Opportunity, noteId: string): Promise<void> => {
    const accountGen = storeRef.current.accountGeneration();
    setBusy(true);
    try {
      const next = (notes[item.id] ?? []).filter((note) => note.id !== noteId);
      await storeRef.current.setNotes(item.id, next);
      if (accountGen !== storeRef.current.accountGeneration()) return;
      setNotes((value) => ({ ...value, [item.id]: next })); setNotice('批注已删除');
    } finally { if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  const removeItemById = (id: string) => {
    setItems((current) => current.filter((item) => item.id !== id));
    if (selectedRef.current?.id === id) {
      selectionEpochRef.current += 1;
      selectedRef.current = null;
      setSelected(null);
      setView('list');
    }
  };
  const applyCurrentToLocal = (current: TenderConflictCurrent) => {
    setItems((prev) => prev.map((item) => item.id === current.id && !isPrivate(item)
      ? mergeConflictCurrentIntoTender(item, current) : item));
    replaceSelected((prev) => prev && prev.id === current.id && !isPrivate(prev)
      ? mergeConflictCurrentIntoTender(prev, current) : prev);
  };
  const handleWriteFailure = (
    reason: unknown,
    context: { action: ConflictAction; item?: Opportunity; status?: string; tenderId?: string },
  ): boolean => {
    if (!(reason instanceof TenderRadarError)) {
      setDetailError(describeError(reason));
      return false;
    }
    const code = reason.code;
    const current = reason.current;
    const contextId = context.item && !isPrivate(context.item) ? context.item.id
      : context.action.startsWith('annotation.') ? lastTeamTenderIdRef.current : undefined;
    const tenderId = current?.id ?? contextId;
    const currentDeleted = Boolean(current && current.deletedAt !== null && current.deletedAt !== undefined && String(current.deletedAt).trim());
    const knownDeleted = Boolean(tenderId && deletedTenderIdsRef.current.has(tenderId));
    // R3/N6: unified with main — only NOT_FOUND on tender-level writes deletes; analysis child 404 and
    // legacy TARGET_UNKNOWN are action-level errors (no row/cache deletion).
    const deleteByNotFound = isTenderLevelNotFound(code, context.action);
    const deleted = code === 'TENDER_DELETED' || currentDeleted || deleteByNotFound || knownDeleted;
    const displayCode = deleted ? 'TENDER_DELETED' : code;
    if (current && !deleted) applyCurrentToLocal(current);
    else if (code === 'TENDER_ARCHIVED' && tenderId) {
      setItems((prev) => prev.map((item) => item.id === tenderId && !isPrivate(item) ? { ...item, archiveState: 'archived' as const } : item));
      replaceSelected((prev) => prev && prev.id === tenderId && !isPrivate(prev) ? { ...prev, archiveState: 'archived' as const } : prev);
    }
    if (deleted && tenderId) removeItemById(tenderId);
    const handled = code === 'REVISION_CONFLICT' || code === 'TENDER_ARCHIVED' || code === 'TENDER_DELETED'
      || deleteByNotFound
      || code === 'PRECONDITION_REQUIRED' || code === 'IDEMPOTENCY_CONFLICT' || code === 'FORBIDDEN'
      || code === 'ACCESS_DISABLED' || code === 'VALIDATION_ERROR';
    if (handled) {
      // Any conflict invalidates detail completeness; the next open/refresh must be an unconditional GET.
      apiRef.current.client.clearReadCache('detail');
      setDetailError(null);
      const message = (code === 'FORBIDDEN' || code === 'ACCESS_DISABLED')
        && context.status && ['won', 'lost'].includes(context.status)
        && context.item && isArchivedTeam(context.item)
        ? '只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。'
        : reason.message;
      setConflict({
        code: displayCode,
        ...(current && !knownDeleted ? { current } : {}),
        ...(tenderId ? { tenderId } : {}),
        action: context.action,
        ...(context.status ? { status: context.status } : {}),
        message,
        ...(reason.requestId ? { requestId: reason.requestId } : {}),
        ...(deleted ? { deleted: true } : {}),
      });
      return true;
    }
    setDetailError(describeError(reason));
    return false;
  };
  const dismissConflict = () => setConflict(null);
  const refreshConflictLatest = async () => {
    const accountGen = storeRef.current.accountGeneration();
    const epoch = selectionEpochRef.current;
    const active = conflict;
    const tenderId = active?.tenderId ?? active?.current?.id;
    if (!tenderId) { setConflict(null); return; }
    // User-initiated refresh is a NEW request and must be unconditional (no If-None-Match).
    apiRef.current.client.clearReadCache('detail');
    try {
      const fresh = await apiRef.current.client.getTender(tenderId);
      if (accountGen !== storeRef.current.accountGeneration() || epoch !== selectionEpochRef.current) return;
      if (!isPrivate(fresh)) {
        setItems((prev) => prev.map((item) => item.id === fresh.id ? fresh : item));
        replaceSelected((prev) => prev && prev.id === fresh.id ? fresh : prev);
        // Explicit manual refresh syncs the annotation editor captured expectedRevision once.
        setConflictRefreshNonce((value) => value + 1);
      }
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration() || epoch !== selectionEpochRef.current) return;
      const forbidden = forbiddenReadCodeOf(reason);
      if (forbidden) {
        // R2 BLOCK 3: refreshConflictLatest is a read GET too; 403 must enter the same global
        // forbidden cleanup, clear search/selection/conflict and notify main once.
        applyForbiddenUiState(forbidden);
        return;
      }
      if (reason instanceof TenderRadarError && (reason.code === 'NOT_FOUND' || reason.code === 'TENDER_DELETED')) {
        removeItemById(tenderId);
        setConflict((prev) => prev ? { ...prev, code: 'TENDER_DELETED', deleted: true } : prev);
      } else {
        setConflict((prev) => prev ? { ...prev, message: describeError(reason) } : prev);
      }
    }
  };
  const exportOpportunity = async (item: Opportunity, opts: { expectedRevision?: number; idempotencyKey?: string } = {}) => {
    const accountGen = storeRef.current.accountGeneration();
    setBusy(true); setDetailError(null);
    const epoch = selectionEpochRef.current;
    try {
      if (isPrivate(item)) { saveText(`${safeFilename(item.title, '商机')}.txt`, localExport(item, notes[item.id] ?? [])); setNotice('已导出到本机'); return; }
      const current = selectedRef.current;
      if (!current || isPrivate(current) || current.id !== item.id) { setDetailError('团队详评尚未生成或已变更，无法导出'); return; }
      const analysisId = current.analysisSummary?.analysisId;
      if (!analysisId || !analysis || !analysisMatchesTarget(analysis, current)) { setDetailError('团队详评尚未生成或已变更，无法导出'); return; }
      const expected = opts.expectedRevision ?? capturedRevisionOf(item);
      const ifMatch = expected !== undefined ? formatIfMatch(expected) : undefined;
      const result = await apiRef.current.client.exportAnalysis(analysisId, {
        idempotencyKey: opts.idempotencyKey ?? id('export'),
        ...(ifMatch ? { ifMatch } : {}),
      });
      if (accountGen !== storeRef.current.accountGeneration() || epoch !== selectionEpochRef.current || selectedRef.current?.id !== item.id) return;
      apiRef.current.client.clearReadCache();
      if (!isPrivate(item) && !isPrivate(current)) {
        const withLifecycle = applyWriteLifecycle(current, result);
        updateItem(withLifecycle);
      }
      const url = safeExternalUrl(result.url);
      if (!url) throw new Error('导出链接无效');
      setModal({ kind: 'export', item, url, partial: partialNotice(analysis)?.badge ?? null });
    } catch (reason) {
      if (accountGen === storeRef.current.accountGeneration() && epoch === selectionEpochRef.current) {
        const handled = handleWriteFailure(reason, { action: 'export', item });
        if (!handled && !(reason instanceof TenderRadarError)) setDetailError(describeError(reason));
      }
    } finally { if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  const generate = async (item: Opportunity, opts: { expectedRevision?: number; idempotencyKey?: string } = {}) => {
    if (isPrivate(item)) return;
    const accountGen = storeRef.current.accountGeneration();
    const tenderId = item.id;
    if (submittingRef.current.has(tenderId)) return;
    if (isArchivedTeam(item)) {
      setModal(null);
      setConflict({ code: 'TENDER_ARCHIVED', tenderId, action: 'generate' });
      return;
    }
    const existing = taskStore.getEntry(tenderId);
    const latestItem = items.find((row) => row.id === tenderId) ?? (selectedRef.current?.id === tenderId ? selectedRef.current : item);
    const summary = !isPrivate(latestItem) ? latestItem.analysisSummary : undefined;
    // Reuse a known active/hydrating task or an active summary: no POST, no progress reset.
    if (existing && ['hydrating', 'queued', 'running'].includes(existing.status)) {
      setModal(null);
      if (existing.status === 'hydrating') taskSupervisor.retryHydrate(tenderId);
      else taskSupervisor.resumeEntry(tenderId);
      return;
    }
    if (!existing && summary?.analysisId && (summary.status === 'queued' || summary.status === 'running')) {
      setModal(null);
      taskSupervisor.setTarget(tenderId, latestItem);
      taskStore.beginHydrate(tenderId, summary);
      const detail = selectedRef.current?.id === tenderId ? selectedRef.current : latestItem;
      void taskSupervisor.hydrate(tenderId, detail).catch(() => undefined);
      return;
    }
    submittingRef.current.add(tenderId);
    setSubmittingIds(new Set(submittingRef.current));
    const requestEpoch = existing?.runEpoch;
    setDetailError(null);
    // Explicit generate/retry/regenerate always forces: the platform only requeues terminal jobs
    // on force=true (never double-charges an active job). Abort the old subscription before POST.
    taskSupervisor.abort(tenderId);
    try {
      const expected = opts.expectedRevision ?? capturedRevisionOf(item);
      const ifMatch = expected !== undefined ? formatIfMatch(expected) : undefined;
      const result = await apiRef.current.client.createAnalysis(tenderId, {
        type: 'team',
        tenderVersion: item.contentVersion ?? item.version,
        force: true,
        reason: item.hasDetail || existing ? 'regenerate' : undefined,
      }, {
        idempotencyKey: opts.idempotencyKey ?? id('analysis'),
        ...(ifMatch ? { ifMatch } : {}),
      });
      if (accountGen !== storeRef.current.accountGeneration()) return;
      apiRef.current.client.clearReadCache('detail');
      setModal(null);
      if (result.tenderId !== tenderId) return;
      const outcome = taskStore.beginNewRun(tenderId, result, { requestEpoch });
      if (!outcome.accepted || !outcome.entry) return;
      // Explicit create path synthesizes the summary when the list/detail row has none yet.
      const createdEntry = outcome.entry;
      const baseItem = selectedRef.current?.id === tenderId ? selectedRef.current : latestItem;
      let targetItem: Opportunity = baseItem;
      if (!isPrivate(baseItem)) {
        const summaryStatus = createdEntry.status === 'hydrating' ? 'queued' : createdEntry.status as AnalysisStatus;
        const existingSummary = baseItem.analysisSummary;
        const nextSummary = existingSummary && existingSummary.analysisId === createdEntry.analysisId && existingSummary.version === createdEntry.tenderVersion
          ? (existingSummary.status === summaryStatus ? existingSummary : { ...existingSummary, status: summaryStatus })
          : { analysisId: createdEntry.analysisId, type: 'team' as const, version: createdEntry.tenderVersion, status: summaryStatus, createdAt: new Date().toISOString() };
        const withLifecycle = applyWriteLifecycle(baseItem, result as unknown as TenderWriteLifecycle);
        const updated = { ...withLifecycle, analysisSummary: nextSummary } as Opportunity;
        targetItem = updated;
        setItems((current) => current.map((row) => row.id === tenderId ? updated : row));
        replaceSelected((current) => current && current.id === tenderId ? updated : current);
      }
      taskSupervisor.setTarget(tenderId, targetItem);
      taskSupervisor.resumeEntry(tenderId);
      if (outcome.entry?.status === 'succeeded') void loadSettings();
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return;
      const quota = reason instanceof TenderRadarError && reason.code === 'QUOTA_EXCEEDED' ? quotaFailureCopy(analysisQuota(usage)) : null;
      if (quota) {
        if (selectedRef.current?.id === tenderId) setDetailError(quota);
      } else {
        const handled = handleWriteFailure(reason, { action: 'generate', item: latestItem });
        if (handled) setModal(null);
      }
    } finally {
      if (accountGen === storeRef.current.accountGeneration()) {
        submittingRef.current.delete(tenderId);
        setSubmittingIds(new Set(submittingRef.current));
      }
    }
  };
  const cancel = async (analysisId: string, tenderIdHint?: string, opts: { expectedRevision?: number; idempotencyKey?: string } = {}) => {
    if (!analysisId || cancelPendingRef.current.has(analysisId)) return;
    const accountGen = storeRef.current.accountGeneration();
    const entry = Object.values(taskStore.getSnapshot().entries).find((candidate) => candidate.analysisId === analysisId)
      ?? (selectedRef.current && !isPrivate(selectedRef.current) && selectedRef.current.analysisSummary?.analysisId === analysisId ? taskStore.getEntry(selectedRef.current.id) : null);
    const tenderId = entry?.tenderId ?? tenderIdHint ?? selectedRef.current?.id;
    if (!tenderId) return;
    const requestEpoch = entry?.runEpoch;
    cancelPendingRef.current.add(analysisId);
    if (selectedRef.current?.id === tenderId) setDetailError(null);
    try {
      const parentItem = selectedRef.current?.id === tenderId ? selectedRef.current : items.find((row) => row.id === tenderId);
      const expected = opts.expectedRevision ?? capturedRevisionOf(parentItem);
      const ifMatch = expected !== undefined ? formatIfMatch(expected) : undefined;
      const result = await apiRef.current.client.cancelAnalysis(analysisId, {
        idempotencyKey: opts.idempotencyKey ?? id('cancel'),
        ...(ifMatch ? { ifMatch } : {}),
      });
      if (accountGen !== storeRef.current.accountGeneration()) return;
      apiRef.current.client.clearReadCache('detail');
      const cancelTargetId = result.tenderId || tenderId;
      if (typeof result.revision === 'number') {
        const parent = selectedRef.current?.id === cancelTargetId ? selectedRef.current : items.find((row) => row.id === cancelTargetId);
        if (parent && !isPrivate(parent)) updateItem(applyWriteLifecycle(parent, result));
      }
      if (result.analysisId !== analysisId) return;
      const targetTenderId = result.tenderId || tenderId;
      const currentEntry = taskStore.getEntry(targetTenderId);
      if (!currentEntry || currentEntry.analysisId !== analysisId) return;
      // Only epoch-guard the cancel response: an SSE progress update may bump revision while the
      // request is in flight and must not discard a legitimate cancellation of the same run.
      const merged = taskStore.cancelRequested(targetTenderId, result, { requestEpoch });
      if (merged.accepted && merged.entry?.status === 'cancelled') setNotice('团队详评已取消');
      else if (merged.accepted) taskSupervisor.resumeEntry(targetTenderId);
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return;
      handleWriteFailure(reason, { action: 'cancel-analysis', item: { id: tenderId } as Opportunity });
    } finally {
      if (accountGen === storeRef.current.accountGeneration()) cancelPendingRef.current.delete(analysisId);
    }
  };
  const updateItem = (next: Opportunity) => {
    setItems((current) => current.map((item) => item.id === next.id ? next : item));
    replaceSelected((current) => current?.id === next.id ? next : current);
  };
  const claim = async (item: Opportunity, opts: { expectedRevision?: number; idempotencyKey?: string; action?: 'claim' | 'release' } = {}) => {
    if (isPrivate(item)) return;
    const accountGen = storeRef.current.accountGeneration();
    const action: 'claim' | 'release' = opts.action ?? (item.claim ? 'release' : 'claim');
    if (isArchivedTeam(item)) {
      setConflict({ code: 'TENDER_ARCHIVED', tenderId: item.id, action });
      return;
    }
    setBusy(true); setDetailError(null);
    try {
      const expected = opts.expectedRevision ?? capturedRevisionOf(item);
      const ifMatch = expected !== undefined ? formatIfMatch(expected) : undefined;
      const requestOptions = {
        idempotencyKey: opts.idempotencyKey ?? id(action),
        ...(ifMatch ? { ifMatch } : {}),
      };
      if (action === 'release') {
        const result = await apiRef.current.client.releaseClaim(item.id, requestOptions);
        if (accountGen !== storeRef.current.accountGeneration()) return;
        updateItem(applyWriteLifecycle(clearReleasedOwner(item), result as unknown as TenderWriteLifecycle));
      } else {
        const result = await apiRef.current.client.claimTender(item.id, requestOptions);
        if (accountGen !== storeRef.current.accountGeneration()) return;
        updateItem(applyWriteLifecycle({ ...item, claim: result }, result));
      }
      apiRef.current.client.clearReadCache('detail');
      setDetailTimelineToken((value) => value + 1);
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return;
      handleWriteFailure(reason, { action, item });
    } finally { if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  const status = async (item: Opportunity, next: string, opts: { expectedRevision?: number; idempotencyKey?: string; note?: string } = {}) => {
    if (!isPrivate(item) && isArchivedTeam(item) && next !== 'won' && next !== 'lost') {
      setConflict({ code: 'TENDER_ARCHIVED', tenderId: item.id, action: 'status', status: next });
      return;
    }
    if (!isPrivate(item)) {
      const blocked = legacyStatusBlockedReason(item, next);
      if (blocked) { setNotice(blocked); return; }
    }
    const accountGen = storeRef.current.accountGeneration();
    setBusy(true); setDetailError(null);
    try {
      if (isPrivate(item)) {
        if (!Object.prototype.hasOwnProperty.call(LOCAL_STATUS_NAMES, next)) throw new Error('本地状态无效');
        const updated = await storeRef.current.updateStatus(item.id, next as LocalFollowUpStatus);
        if (accountGen !== storeRef.current.accountGeneration()) return;
        updateItem(updated); setNotice('本地状态已更新'); return;
      }
      const expected = opts.expectedRevision ?? capturedRevisionOf(item);
      const ifMatch = expected !== undefined ? formatIfMatch(expected) : undefined;
      const note = typeof opts.note === 'string' && opts.note.trim() ? opts.note : undefined;
      const result = await apiRef.current.client.updateTenderStatus(item.id, {
        status: next as 'new',
        ...(note !== undefined ? { note } : {}),
      }, {
        idempotencyKey: opts.idempotencyKey ?? id('status'),
        ...(ifMatch ? { ifMatch } : {}),
      });
      if (accountGen !== storeRef.current.accountGeneration()) return;
      updateItem(applyWriteLifecycle({ ...item, followUp: result }, result));
      apiRef.current.client.clearReadCache('detail');
      setDetailTimelineToken((value) => value + 1);
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return;
      handleWriteFailure(reason, { action: 'status', item, status: next });
    } finally { if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  const feedback = async (item: Opportunity, worthwhile: boolean, opts: { expectedRevision?: number; idempotencyKey?: string } = {}) => {
    const current = selectedRef.current;
    const report = analysis;
    if (isPrivate(item) || !current || current.id !== item.id || !report || !analysisMatchesTarget(report, current)) {
      setDetailError('团队详评与当前商机版本不一致，请刷新后重试'); return;
    }
    const accountGen = storeRef.current.accountGeneration();
    setBusy(true); setDetailError(null);
    try {
      const expected = opts.expectedRevision ?? capturedRevisionOf(item);
      const ifMatch = expected !== undefined ? formatIfMatch(expected) : undefined;
      const result = await apiRef.current.client.submitAnalysisFeedback(report.analysisId, {
        verdict: worthwhile ? 'worthwhile' : 'not_worthwhile', reason: worthwhile ? '值得' : '不值得',
      }, {
        idempotencyKey: opts.idempotencyKey ?? id('feedback'),
        ...(ifMatch ? { ifMatch } : {}),
      });
      if (accountGen !== storeRef.current.accountGeneration()) return;
      if (!isPrivate(current)) updateItem(applyWriteLifecycle(current, result));
      apiRef.current.client.clearReadCache('detail');
      setNotice('感谢反馈，已记录');
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return;
      handleWriteFailure(reason, { action: 'feedback', item });
    } finally { if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  /*
   * 写操作一律先走 APP 内模态（`pendingWrite`），用户点「确认」才发第一次请求。
   * 模态打开时捕获 expectedRevision 并预生成 Idempotency-Key；取消作废，重新确认生成新 key。
   */
  const requestWrite = (next: PendingWriteInput) => {
    const item = 'item' in next ? next.item : next.intent === 'cancel-analysis'
      ? selectedRef.current?.id === next.tenderId ? selectedRef.current : items.find((row) => row.id === next.tenderId)
      : undefined;
    setWriteValidationError(null);
    setPendingWrite({
      ...next,
      ...(next.intent === 'status' ? { note: next.note ?? '' } : {}),
      idempotencyKey: newIdempotencyKey(),
      ...(capturedRevisionOf(item) !== undefined ? { expectedRevision: capturedRevisionOf(item) } : {}),
      ...(item && !isPrivate(item) && item.archiveState ? { expectedArchiveState: item.archiveState } : {}),
    });
  };
  const gateKeyOf = (pending: PendingWrite): string => {
    switch (pending.intent) {
      case 'claim': case 'release': return `${pending.intent}:${pending.item.id}`;
      case 'status': return `status:${pending.item.id}`;
      case 'feedback': return `feedback:${pending.item.id}`;
      case 'export': return `export:${pending.item.id}`;
      case 'cancel-analysis': return `cancel:${pending.analysisId}`;
    }
  };
  const runWrite = async (pending: PendingWrite): Promise<void> => {
    const opts = {
      ...(pending.expectedRevision !== undefined ? { expectedRevision: pending.expectedRevision } : {}),
      idempotencyKey: pending.idempotencyKey,
    };
    switch (pending.intent) {
      case 'claim': case 'release': return claim(pending.item, { ...opts, action: pending.intent });
      case 'status': return status(pending.item, pending.next, { ...opts, ...(pending.note !== undefined ? { note: pending.note } : {}) });
      case 'feedback': return feedback(pending.item, pending.worthwhile, opts);
      case 'export': return exportOpportunity(pending.item, opts);
      case 'cancel-analysis': return cancel(pending.analysisId, pending.tenderId, opts);
    }
  };
  const recognize = async (announcement: string): Promise<Partial<PrivateOpportunity>> => {
    if (privacyBlockedRef.current) throw new Error('隐私设置尚未完成，请勿继续使用模型');
    if (!privacyRef.current.privateModelAllowed) throw new Error('请先开启“我的商机”');
    const currentSession = await ensureSession();
    const epoch = privacyEpochRef.current;
    if (!privacyRef.current.privateModelAllowed || !currentSession || typeof sparkii().completeText !== 'function') throw new Error('模型识别暂不可用');
    const parsed = parseAnnouncementLocally(announcement);
    const instruction = '从以下公告提取商机字段。只输出 JSON，键限定为 title,buyer,region,category,budget,deadline,description,sourceUrl。不得提取或输出联系人、电话、邮箱、微信。公告：';
    const result = await sparkii().completeText(currentSession, instruction + redactContactData(announcement));
    if (epoch !== privacyEpochRef.current) throw new Error('隐私设置已变更，请重新识别');
    if (!result.ok || !result.text) throw new Error('模型识别失败');
    const match = result.text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('模型识别结果无效');
    const value = JSON.parse(match[0]) as Record<string, unknown>;
    const str = (key: string) => typeof value[key] === 'string' ? redactContactData(value[key]) : undefined;
    return { ...parsed, title: str('title') ?? parsed.title, buyer: str('buyer'), region: str('region') ?? parsed.region, category: str('category') ?? parsed.category, deadline: str('deadline') ?? parsed.deadline, description: str('description') ?? parsed.description, sourceUrl: str('sourceUrl'), budget: typeof value.budget === 'number' && Number.isFinite(value.budget) ? value.budget : parsed.budget };
  };
  const saveManual = async (input: ManualInput) => {
    const accountGen = storeRef.current.accountGeneration();
    setBusy(true);
    const manualId = id('manual');
    const attachments: LocalAttachment[] = [];
    try {
      const now = new Date().toISOString();
      try {
        for (const file of input.files) {
          const attachmentId = id('file');
          const storagePath = await storeRef.current.writeAttachment(manualId, attachmentId, file);
          if (accountGen !== storeRef.current.accountGeneration()) return;
          attachments.push({ id: attachmentId, name: attachmentName(file.name, attachmentId), size: file.size, type: file.type || undefined, storagePath });
        }
      } catch (reason) {
        await Promise.all(attachments.map((file) => storeRef.current.deleteAttachment(manualId, file.id).catch(() => undefined)));
        throw reason;
      }
      if (accountGen !== storeRef.current.accountGeneration()) return;
      const item: PrivateOpportunity = {
        kind: 'private', id: manualId, title: redactContactData(input.title), buyer: input.buyer ? redactContactData(input.buyer) : undefined, region: redactContactData(input.region || '待确认'), category: redactContactData(input.category),
        budget: input.budget ? Number(input.budget) : undefined, deadline: input.deadline || undefined, description: input.description ? redactContactData(input.description) : undefined, sourceUrl: input.sourceUrl ? redactContactData(input.sourceUrl) : undefined,
        createdAt: now, updatedAt: now, status: 'new',
        attachments, timeline: [{ id: id('event'), at: now, title: '本地创建', detail: '手动录入' }],
      };
      item.score = scoreLocally(item); item.timeline.push({ id: id('event'), at: now, title: '本地快评', detail: `匹配度 ${item.score.total}` });
      if (accountGen !== storeRef.current.accountGeneration()) return;
      try {
        await storeRef.current.addManual(item, { name: input.contact, phone: input.phone });
      } catch (reason) {
        if (accountGen !== storeRef.current.accountGeneration()) return;
        await Promise.all(attachments.map((file) => storeRef.current.deleteAttachment(manualId, file.id).catch(() => undefined)));
        throw reason;
      }
      if (accountGen !== storeRef.current.accountGeneration()) return;
      setItems((current) => [item, ...current]); setManualOpen(false);
      if (input.visibility === 'team') {
        const shared = await share(item);
        if (accountGen !== storeRef.current.accountGeneration()) return;
        if (!shared) {
          setFilters({ ...DEFAULT_FILTERS, scope: 'private' });
          openItem(item);
          setDetailError('已保存到本机，共享未完成；可在详情页重试共享');
        }
      } else {
        openItem(item); setFilters(DEFAULT_FILTERS);
      }
    } finally { if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  const share = async (item: PrivateOpportunity): Promise<boolean> => {
    const gateKey = `share:${item.id}`;
    if (!gateRef.current.tryAcquire(gateKey)) return false;
    const accountGen = storeRef.current.accountGeneration();
    setBusy(true); setDetailError(null);
    try {
      const uploadIds: string[] = [];
      for (const file of item.attachments) {
        const bytes = await storeRef.current.readAttachment(item.id, file.id);
        if (accountGen !== storeRef.current.accountGeneration()) return false;
        const uploaded = await apiRef.current.client.uploadAttachment({
          filename: file.name, contentType: file.type && /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : 'application/octet-stream', bytes,
        }, { idempotencyKey: `share-${item.id}-upload-${file.id}` });
        if (accountGen !== storeRef.current.accountGeneration()) return false;
        uploadIds.push(uploaded.uploadId);
      }
      if (accountGen !== storeRef.current.accountGeneration()) return false;
      const result = await apiRef.current.client.createSharedOpportunity({ title: redactContactData(item.title), buyer: item.buyer ? redactContactData(item.buyer) : undefined, region: redactContactData(item.region ?? ''), category: redactContactData(item.category), budget: item.budget ? { amount: item.budget, currency: 'CNY' } : undefined, deadline: item.deadline, description: item.description ? redactContactData(item.description) : undefined, sourceUrl: item.sourceUrl ? redactContactData(item.sourceUrl) : undefined, uploadIds }, { idempotencyKey: `share-${item.id}` });
      if (accountGen !== storeRef.current.accountGeneration()) return false;
      await storeRef.current.archiveShared(item, result.tenderId);
      if (accountGen !== storeRef.current.accountGeneration()) return false;
      const local = storeRef.current.snapshot();
      setNotes(local.overlays);
      setItems((current) => current.filter((entry) => entry.id !== item.id)); clearSelected(); setModal(null); setView('list'); setFilters({ ...DEFAULT_FILTERS, scope: 'team' }); setNotice('已共享给团队，可在团队列表查看'); void load();
      return true;
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return false;
      handleWriteFailure(reason, { action: 'share', item }); return false;
    } finally { gateRef.current.release(gateKey); if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  /** 推一次开关到本地存储（prepare → commit）、必要时轮换会话；成功返回 true。 */
  const applyPrivacyFlags = async (next: PrivacyFlags): Promise<boolean> => {
    if (privacyChangingRef.current) return false;
    if (privacyBlockedRef.current && (next.privateModelAllowed || next.personalContextAllowed)) return false;
    const accountGen = storeRef.current.accountGeneration();
    const recoverFromBlock = privacyBlockedRef.current;
    privacyChangingRef.current = true;
    privacyRevisionRef.current += 1;
    const previous = privacyRef.current;
    const transition = privacyTransition(previous, next, Boolean(sessionRef.current));
    setBusy(true); setDetailError(null);
    let persisted = false;
    try {
      const prepared = await storeRef.current.preparePrivacy(next);
      if (accountGen !== storeRef.current.accountGeneration()) return false;
      persisted = true;
      privacyRef.current = next; setPrivacy(next);
      if (transition.isolated) {
        const old = sessionRef.current;
        if (!old) throw new Error('无法建立隐私隔离会话，请勿继续使用旧对话');
        await sparkii().abortChat?.(old).catch(() => undefined);
        if (accountGen !== storeRef.current.accountGeneration()) return false;
        privacyEpochRef.current += 1;
        pendingSessionRef.current = null;
        sessionRef.current = null; setEffectiveSessionId(null);
        if (typeof sparkii().isolateSession !== 'function') throw new Error('会话隔离暂不可用，请勿继续使用旧对话');
        const isolated = await sparkii().isolateSession(old);
        if (accountGen !== storeRef.current.accountGeneration()) return false;
        if (!isolated.ok) throw new Error(isolated.error?.message ?? '会话隔离失败，请勿继续使用旧对话');
      }
      await storeRef.current.commitPrivacy(next, prepared.revision);
      if (accountGen !== storeRef.current.accountGeneration()) return false;
      privacyBlockedRef.current = false; setPrivacyBlocked(false);
      // 开关跟着会话走：当前会话的账本要跟上，否则回访时会被当成"状态不同"再问一次。
      if (sessionRef.current) void writeSessionFlags(sessionRef.current, next);
      if (transition.isolated || recoverFromBlock) await ensureSession();
      if (accountGen !== storeRef.current.accountGeneration()) return false;
      setNotice(next.privateModelAllowed || next.personalContextAllowed ? '已允许相关内容进入对话' : '已禁止相关内容进入对话');
      return true;
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return false;
      if (!persisted) {
        privacyRef.current = previous; setPrivacy(previous);
      } else {
        privacyBlockedRef.current = true; setPrivacyBlocked(true);
      }
      // Shared feedback: one sentence must not appear in two channels (§9.2). Keep the global card only.
      setOperationError(describeError(reason));
      return false;
    } finally {
      if (accountGen === storeRef.current.accountGeneration()) {
        privacyChangingRef.current = false;
        setBusy(false);
      }
    }
  };
  const changePrivacy = (key: keyof PrivacyFlags, value: boolean) => {
    if (privacyChangingRef.current || (privacyBlockedRef.current && value)) return;
    void (async () => {
      if (!await applyPrivacyFlags({ ...privacyRef.current, [key]: value })) return;
      // 开关上的「开/关」小字对读屏用户不可见：状态变了播报一次。
      setPrivacyAnnounce(privacyAnnouncement(key, value));
      if (value && !privacyHintShownRef.current) {
        privacyHintShownRef.current = true;
        setPrivacyHint(key === 'privateModelAllowed' ? '开启后模型可读到我的商机' : '开启后模型可读到我的补充');
      }
    })();
  };
  /** 用户确认采用这条历史会话：先把开关对齐到会话记录的（只会放宽），再真的切过去。 */
  const confirmAdoption = async () => {
    const pending = adoption;
    if (!pending) return;
    setAdoption(null);
    if (!samePrivacy(privacyRef.current, pending.next)) {
      if (!await applyPrivacyFlags(pending.next)) {
        const current = sessionRef.current;
        if (current) restoreFrame(current);
        return;
      }
    }
    adoptSession(pending.sessionId);
    setNotice('已采用这条历史对话');
  };
  /** 取消采用：留在当前会话，并把宿主切回来，侧栏与面板不分叉。 */
  const cancelAdoption = () => {
    const pending = adoption;
    setAdoption(null);
    const current = sessionRef.current;
    setNotice('已留在当前对话');
    if (current) { if (current !== pending?.sessionId) restoreFrame(current); return; }
    // 还没有自己的会话（面板刚打开就从侧栏点了历史）：没有「当前对话」可留，建一条新的。
    void ensureSession();
  };
  // Sending carries no injected context: privacy is enforced by radar.view.get and the
  // personal tools on the main side. The guard only stops sends during a privacy flip.
  const { waiting } = useSessionApprovals(effectiveSessionId);
  const sendGuard = useMemo(() => createSendGuard({
    isChanging: () => privacyChangingRef.current,
    isBlocked: () => privacyBlockedRef.current,
    ensureSession,
    epoch: () => privacyEpochRef.current,
  }), [ensureSession]);
  const beforeSend = useCallback(async () => {
    const result = await sendGuard();
    if (!result.ok) throw new Error(result.reason);
  }, [sendGuard]);
  /**
   * 导入到标书写作：**一个**主进程命令（PR-2）。
   * 幂等/单飞/未知码在 `createBidImporter` 里；这里只把命令与两个会话 IPC 接上去。
   */
  const bidImporter = useMemo(() => createBidImporter({
    // PR-2：**一个**命令（主进程）做完全部事，渲染层不再预检、不再自己拼 promptContext。
    // `ok:true` 只在 `project.json` 落盘之后回来；失败已在主进程回滚（`residue` 带回残留）。
    importTender: async (targetTenderId, _action, force, opportunityId) => {
      const command = platformApi().bidImportTender;
      if (typeof command !== 'function') return { ok: false, code: 'UNAVAILABLE' };
      // `force` 只来自 F4 的「新建一份」：显式新建第二份，旧的那份不删。
      return command({
        agentId: BID_IMPORT_AGENT, targetTenderId, source: 'renderer',
        ...(opportunityId ? { opportunityId } : {}),
        ...(force ? { force: true } : {}),
      });
    },
    openSession: (sessionId) => platformApi().openAgentSession?.(BID_IMPORT_AGENT, sessionId),
    // 持久判重：surface 重挂载（Map 冷）后靠它认出「这条商机已经导入过」。
    lookup: async (targetTenderId) => platformApi().bidImportLookup?.(BID_IMPORT_AGENT, targetTenderId) ?? null,
    // 列表行（PR-4）：**一次** IPC 拿整张表（不是逐行），结果回填上面那两份缓存。
    lookupMany: async (targetTenderIds) => {
      const batch = platformApi().bidImportLookupBatch;
      if (typeof batch !== 'function') return null;
      return batch(BID_IMPORT_AGENT, targetTenderIds);
    },
  }), []);
  /**
   * 平台状态：F1 的 `[重新连接]` 只在票真的不能用时出现。
   * 这里只读主进程已有的 `platform:status`（不新开 IPC，也不跳设置页）。
   */
  const [platformStatus, setPlatformStatus] = useState<RadarPlatformStatus | null>(null);
  useEffect(() => {
    const api = sparkii() as {
      platformStatus?: () => Promise<RadarPlatformStatus | null>;
      on?: (channel: string, cb: (payload: unknown) => void) => () => void;
    };
    let alive = true;
    const resolve = (): void => { if (alive) setPlatformStatusResolved(true); };
    if (typeof api.platformStatus === 'function') {
      void api.platformStatus().then((status) => { if (alive) setPlatformStatus(status ?? null); }).catch(() => undefined).finally(resolve);
    } else {
      resolve();
    }
    const off = api.on?.('platform-status', (payload) => {
      if (!alive) return;
      setPlatformStatus((payload ?? null) as RadarPlatformStatus | null);
      setPlatformStatusResolved(true);
    });
    return () => { alive = false; off?.(); };
  }, []);
  const effectiveIdentity = platformStatus?.state === 'loggedOut'
    ? 'local'
    : platformStatus?.state === 'expired' || platformStatus?.state === 'revoked'
      ? 'expired'
      : platformStatus?.state === 'probing' ? 'unconfirmed' : accountIdentity;
  identityRef.current = effectiveIdentity;
  const crmActive = crmEnabled && effectiveIdentity === 'confirmed';
  /** Owner item 364: the default tab is always 招标公告; no forced rewrite after mount/account switch. */
  const crmEffectiveTab = crmActive ? crmTab : 'announcements';
  useEffect(() => {
    if (!crmActive) {
      setCrmTab('announcements');
      setSelectedOpportunityId(null);
      setSelectedAccountId(null);
    }
  }, [crmActive]);
  const openOpportunityById = useCallback((opportunityId: string) => {
    setSelectedOpportunityId(opportunityId);
    setCrmTab('opportunities');
  }, []);
  const openAccountById = useCallback((accountId: string) => {
    setSelectedAccountId(accountId);
    setCrmTab('accounts');
  }, []);
  const openTenderFromOpportunity = useCallback((tenderId: string) => {
    const existing = itemsRef.current.find((row) => !isPrivate(row) && row.id === tenderId);
    if (existing) { setCrmTab('announcements'); openItem(existing); return; }
    void (async () => {
      try {
        const fresh = await apiRef.current.client.getTender(tenderId);
        if (!mounted.current) return;
        setItems((current) => current.some((row) => row.id === tenderId) ? current : [...current, fresh]);
        setCrmTab('announcements');
        openItem(fresh);
      } catch (reason) {
        if (mounted.current) setOperationError(describeError(reason));
      }
    })();
  }, [openItem]);
  const probeOppBids = useCallback((tenderIds: string[]) => {
    const missing = tenderIds.filter((id) => !probedOppBidsRef.current.has(id));
    if (!missing.length) return;
    for (const id of missing) probedOppBidsRef.current.add(id);
    void bidImporter.probeMany(missing).then(async (hits) => {
      if (!mounted.current) return;
      const resolved: Array<[string, BidImportLookup]> = [...hits.entries()];
      if (resolved.length === 0 && missing.length === 1) {
        const single = await bidImporter.probe(missing[0]!);
        if (single) resolved.push([missing[0]!, single]);
      }
      if (!mounted.current || resolved.length === 0) return;
      setBidLookups((current) => {
        const next = { ...current };
        for (const [target, hit] of resolved) next[target] = hit;
        return next;
      });
    }).catch(() => undefined);
  }, [bidImporter]);
  const importOpportunityTender = useCallback(async (tenderId: string) => {
    const opportunityId = selectedOpportunityId;
    if (!opportunityId || oppBidInFlightRef.current) return;
    if (offline) {
      setOppBidError('当前离线，联网后才能提交');
      return;
    }
    oppBidInFlightRef.current = true;
    setOppBidBusy(true);
    setOppBidError(null);
    try {
      const result = await bidImporter.importOnce(tenderId, { opportunityId });
      if (!mounted.current) return;
      if (!result.ok) {
        const detail = result.failure?.detail ? `：${result.failure.detail}` : '';
        setOppBidError(`${result.failure?.message ?? '导入没有完成'}${detail}`);
        return;
      }
      setBidLookups((current) => ({
        ...current,
        [tenderId]: { ...(current[tenderId] ?? {}), sessionId: result.sessionId },
      }));
    } catch (reason) {
      if (mounted.current) setOppBidError(describeError(reason));
    } finally {
      oppBidInFlightRef.current = false;
      if (mounted.current) setOppBidBusy(false);
    }
  }, [bidImporter, offline, selectedOpportunityId]);
  const openOppBidProject = useCallback((tenderId: string) => {
    void bidImporter.openImported(tenderId);
  }, [bidImporter]);
  useEffect(() => {
    if (!modeLabel || !capabilityLoaded || !platformStatusResolved) return;
    if (effectiveIdentity !== 'confirmed') {
      resetNewsForInactive();
      return;
    }
    void loadNewsNow({ force: true });
  }, [modeLabel, capabilityLoaded, platformStatusResolved, effectiveIdentity, newsPagingEnabled, loadNewsNow, resetNewsForInactive]);
  /** 平台能力在不在：唯一命令 `bidImportTender` 在，导入入口才可用（预检已删）。 */
  const bidAvailable = typeof (platformApi() as { bidImportTender?: unknown }).bidImportTender === 'function';
  /**
   * 导入的 UI 状态机：**唯一**持有导入态的地方（三态 / F1–F5 渠道 / 只导航一次）。
   * 这里只把四个 IPC 与宿主动作接进去；文案与渠道全在 `bid-import.ts` + `use-bid-import`。
   */
  const bidImport = useBidImport({
    targetTenderId: selected && !isPrivate(selected) ? selected.id : null,
    enabled: bidAvailable,
    importer: bidImporter,
    platformStatus,
    onOpenPlatformLogin: () => actionsRef.current.openPlatformLogin?.(),
    onOpenBidWriting: () => actionsRef.current.openAgent?.(BID_IMPORT_AGENT),
    onNotice: (text) => setNotice(text),
  });
  /** 按钮那一格交给详情页渲染（方案 §5.7 的 (b)）：详情页不持有导入态。 */
  const bidSlot = selected && !isPrivate(selected) ? (
    <BidImportSlot
      view={bidImport.view}
      available={bidAvailable}
      reconnectAvailable={bidImport.reconnectAvailable}
      onImport={bidImport.start}
      onOpen={bidImport.open}
      onReconnect={bidImport.reconnect}
      onGoToBidWriting={bidImport.goToBidWriting}
      onDismissFailure={bidImport.dismiss}
      onOpenExisting={bidImport.openExisting}
      onDismissConflict={bidImport.dismissConflict}
      onNewCopy={bidImport.newCopy}
      onRequestNewCopy={bidImport.requestNewCopy}
    />
  ) : undefined;
  /**
   * 「谁在跟」里的「标书项目」一行只读导入态：只有真的知道时才给值。
   * `idle` = 确实没导入；`imported` = 已入库；`working/failed/conflict` 都属于「还不知道」，
   * 那一行就不出现（不把「正在导」或「失败了」说一下「未导入」）。
   */
  const bidImported = bidImport.view.kind === 'imported'
    ? { imported: true, ...(bidImport.view.project?.projectName ? { projectName: bidImport.view.project.projectName } : {}) }
    : bidImport.view.kind === 'idle' ? { imported: false } : null;
  /**
   * 列表行的「已导入」标记（PR-4）：**一次列表加载只发一次 IPC**（批量拿全表）。
   *
   * 为什么不是每行一个查询：列表一次最多 500 条，逐行就是 500 次 IPC，而它们跑的是**同一次**
   * 磁盘扫描——499 次只是在重复一次 mtime 比对。这里是 `probeMany(wanted)` → 一次
   * `sparkii:bidImportLookupBatch`，且只问「还不知道的」那几条（`probedTargetsRef`）。
   *
   * 与详情页同一份状态：`probeMany` 回填 importer 的缓存，详情页 `probe` 命中的就是它；
   * 反过来「导入 / 新建一份」成功后（下面的 effect）立即把详情页的那份写回列表。
   */
  const [importedRows, setImportedRows] = useState<Record<string, BidImportLookup>>({});
  const probedTargetsRef = useRef<Set<string>>(new Set());
  const bidView = bidImport.view;
  useEffect(() => {
    // 一次刷新（load）就是重新问一次：磁盘可能被另一个窗口改过，旧的「已问过」不算数。
    if (loading) {
      probedTargetsRef.current.clear();
      return;
    }
    if (typeof platformApi().bidImportLookupBatch !== 'function') return;
    const wanted: string[] = [];
    for (const item of items) {
      if (isPrivate(item)) continue;
      if (importedRows[item.id] || probedTargetsRef.current.has(item.id)) continue;
      wanted.push(item.id);
    }
    if (wanted.length === 0) return;
    // 先记账再发：重渲染不会把同一条商机变成第二次查询（一次加载只有这一次批量）。
    for (const target of wanted) probedTargetsRef.current.add(target);
    let alive = true;
    void bidImporter.probeMany(wanted).then((hits) => {
      if (!alive || hits.size === 0) return;
      setImportedRows((current) => {
        const next = { ...current };
        for (const [target, hit] of hits) next[target] = hit;
        return next;
      });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [items, loading, importedRows, bidImporter]);
  // 详情页此刻的「已导入」就是列表行的态：导入 / 「新建一份」成功后立即同步（新的一份 sessionId）。
  useEffect(() => {
    if (bidView.kind !== 'imported' || !selected || isPrivate(selected)) return;
    const sessionId = bidView.sessionId ?? bidView.project?.sessionId ?? '';
    if (!sessionId) return;
    setImportedRows((current) => (current[selected.id]?.sessionId === sessionId
      ? current
      : { ...current, [selected.id]: { ...bidView.project, sessionId } }));
  }, [bidView, selected]);
  useEffect(() => {
    const api = sparkii() as { on?: (channel: string, cb: (payload: unknown) => void) => () => void };
    const refreshLookup = () => {
      bidImporter.clearCache();
      probedTargetsRef.current.clear();
      probedOppBidsRef.current.clear();
      setImportedRows({});
      setBidLookups({});
    };
    const offProject = api.on?.('project-changed', () => refreshLookup());
    const offAccount = api.on?.('radar-cache-changed', (payload) => {
      if ((payload as { reason?: unknown } | null)?.reason === 'account-changed') refreshLookup();
    });
    return () => { offProject?.(); offAccount?.(); };
  }, [bidImporter]);
  /** 点列表行的「已导入标书 · 打开」：只打开那份（不新建、不导入）。 */
  const openImportedRow = (item: Opportunity) => { void bidImporter.openImported(item.id); };
  const selectedLocalImported = selected && !isPrivate(selected)
    ? (importedRows[selected.id] ?? (bidImport.view.kind === 'imported' && bidImport.view.project ? bidImport.view.project : null))
    : null;
  const degradedImported = Boolean(
    selected
    && selectedLocalImported
    && detailFailure
    && (detailFailure.code === 'NOT_FOUND' || detailFailure.code === 'FORBIDDEN' || detailFailure.status === 404 || detailFailure.status === 403),
  );
  const deleteLocalContact = async (ownerId: string) => {
    const accountGen = storeRef.current.accountGeneration();
    setBusy(true); setDetailError(null);
    try {
      await storeRef.current.deleteContact(ownerId);
      if (accountGen !== storeRef.current.accountGeneration()) return;
      const current = items.find((item) => item.id === ownerId);
      if (current && isPrivate(current)) updateItem({ ...current, contact: undefined });
      setContactRevision((value) => value + 1); setNotice('本地联系人已删除');
    } catch (reason) {
      if (accountGen !== storeRef.current.accountGeneration()) return;
      setDetailError(describeError(reason)); throw reason;
    }
    finally { if (accountGen === storeRef.current.accountGeneration()) setBusy(false); }
  };
  const readAttachment = useCallback(async (item: Opportunity, attachmentId: string): Promise<AttachmentBytes> => {
    if (isPrivate(item)) {
      const file = item.attachments.find((entry) => entry.id === attachmentId);
      if (!file) throw new Error('附件不存在');
      return { name: file.name, bytes: await storeRef.current.readAttachment(item.id, attachmentId), contentType: file.type };
    }
    const file = teamAttachments(item).find((entry) => entry.id === attachmentId);
    if (!file) throw new Error(item.archiveState === 'archived' ? '平台未提供该附件（已清空或已替换）' : '附件不存在');
    const api = sparkii();
    const localApi = platformApi();
    const localAction = typeof localApi.connectorLocalAction === 'function' ? localApi.connectorLocalAction.bind(localApi) : undefined;
    return readTeamAttachmentBytes({
      item,
      attachmentId,
      file,
      ...(localAction ? { localAction } : {}),
      legacyPath: legacyAttachmentCachePath(item.id, item.version, attachmentId, file.name),
      ...(typeof api.agentDataRead === 'function'
        ? { legacyRead: (path: string) => api.agentDataRead!('tender-radar', path) } : {}),
      ...(typeof api.agentDataWrite === 'function'
        ? { legacyWrite: (path: string, content: string) => api.agentDataWrite!('tender-radar', path, content) } : {}),
      getNetworkBytes: (tenderId, aid) => apiRef.current.client.getTenderAttachment(tenderId, aid),
      onCacheWritten: () => setAttachmentCacheRevision((value) => value + 1),
    });
  }, []);
  const listAttachmentCopies = useCallback(async (item: Opportunity): Promise<AttachmentCopy[]> => {
    if (isPrivate(item)) return [];
    const localApi = platformApi();
    if (typeof localApi.connectorLocalAction !== 'function') return [];
    try {
      const result = await localApi.connectorLocalAction('tender-radar', 'attachment.copies', { tenderId: item.id });
      if (!result.ok || !result.data || typeof result.data !== 'object') return [];
      const copies = (result.data as { copies?: unknown }).copies;
      if (!Array.isArray(copies)) return [];
      return copies.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const row = entry as Record<string, unknown>;
        if (typeof row.attachmentId !== 'string' || !row.attachmentId) return [];
        if (typeof row.attachmentsVersion !== 'number' || !Number.isSafeInteger(row.attachmentsVersion) || row.attachmentsVersion < -1) return [];
        if (typeof row.name !== 'string') return [];
        if (typeof row.contentType !== 'string') return [];
        if (typeof row.sizeBytes !== 'number' || !Number.isFinite(row.sizeBytes) || row.sizeBytes < 0) return [];
        if (typeof row.downloadedAt !== 'number' || !Number.isFinite(row.downloadedAt)) return [];
        if (typeof row.lastAccessAt !== 'number' || !Number.isFinite(row.lastAccessAt)) return [];
        if (row.superseded !== 0 && row.superseded !== 1) return [];
        if (row.archivedOwner !== 0 && row.archivedOwner !== 1) return [];
        return [{
          attachmentId: row.attachmentId,
          attachmentsVersion: row.attachmentsVersion,
          name: row.name,
          contentType: row.contentType,
          sizeBytes: row.sizeBytes,
          downloadedAt: row.downloadedAt,
          lastAccessAt: row.lastAccessAt,
          superseded: row.superseded,
          archivedOwner: row.archivedOwner,
        }];
      });
    } catch { return []; }
  }, []);
  const readAttachmentCopy = useCallback(async (item: Opportunity, copy: AttachmentCopy): Promise<AttachmentBytes> => {
    const localApi = platformApi();
    const localAction = typeof localApi.connectorLocalAction === 'function' ? localApi.connectorLocalAction.bind(localApi) : undefined;
    return readLocalAttachmentCopyBytes({
      tenderId: item.id,
      copy,
      ...(localAction ? { localAction } : {}),
      onCacheTouched: () => setAttachmentCacheRevision((value) => value + 1),
    });
  }, []);
  const detailActions: DetailActions = {
    generate: (item) => {
      if (isPrivate(item)) return;
      if (isArchivedTeam(item)) { setConflict({ code: 'TENDER_ARCHIVED', tenderId: item.id, action: 'generate' }); return; }
      const expectedRevision = capturedRevisionOf(item);
      setModal({ kind: 'generate', item, cost: 2, idempotencyKey: newIdempotencyKey(), ...(expectedRevision !== undefined ? { expectedRevision } : {}) });
    },
    // 取消详评、导出、反馈、认领/取消认领、改跟进状态：全部先开 APP 内模态，确认后才发请求。
    cancel: (analysisId) => requestWrite({ intent: 'cancel-analysis', analysisId, tenderId: selectedRef.current && !isPrivate(selectedRef.current) && selectedRef.current.analysisSummary?.analysisId === analysisId ? selectedRef.current.id : undefined }),
    export: (item) => isPrivate(item) ? void exportOpportunity(item) : requestWrite({ intent: 'export', item }),
    share: (item) => { if (isPrivate(item)) setModal({ kind: 'share', item }); },
    claim: (item) => {
      if (isPrivate(item)) return;
      if (isArchivedTeam(item)) { setConflict({ code: 'TENDER_ARCHIVED', tenderId: item.id, action: item.claim ? 'release' : 'claim' }); return; }
      requestWrite({ intent: item.claim ? 'release' : 'claim', item });
    },
    status: (item, next) => {
      // 私有行只改本机存储，不弹确认；团队行是写平台，先问一句。
      if (isPrivate(item)) void status(item, next);
      else if (isArchivedTeam(item) && next !== 'won' && next !== 'lost') { setConflict({ code: 'TENDER_ARCHIVED', tenderId: item.id, action: 'status', status: next }); }
      else if ((item.followUp?.status ?? 'new') !== next) requestWrite({ intent: 'status', item, next });
    },
    feedback: (item, worth) => requestWrite({ intent: 'feedback', item, worthwhile: worth }), saveNote, deleteNote,
    loadOriginal: (item) => isPrivate(item) ? Promise.reject(new Error('私有商机不请求服务器')) : apiRef.current.client.getTenderDocument(item.id),
    loadTimeline: (item) => isPrivate(item) ? Promise.reject(new Error('私有商机不请求服务器')) : apiRef.current.client.getTenderTimeline(item.id),
    loadCases: (item, cursor) => isPrivate(item) ? Promise.reject(new Error('私有商机不请求服务器')) : apiRef.current.client.getSimilarCasesPage(item.id, cursor ? { cursor } : {}),
    ...(annotationsEnabled ? { loadAnnotations: (item: Opportunity, cursor?: string) => isPrivate(item) ? Promise.reject(new Error('私有商机不请求服务器')) : apiRef.current.client.listAnnotations(item.id, { limit: 100, ...(cursor ? { cursor } : {}) }) } : {}),
    loadContact: (ownerId) => storeRef.current.readContact(ownerId), deleteContact: deleteLocalContact,
    readAttachment, listAttachmentCopies, readAttachmentCopy,
    openAttachmentCopy: async (item, copy) => { const file = await readAttachmentCopy(item, copy); await openInPlace(file.name, file.bytes); },
    saveAttachmentCopy: async (item, copy) => { const file = await readAttachmentCopy(item, copy); saveBytes(file.name, file.bytes, file.contentType); setNotice('已保存到下载目录'); },
    openAttachment: async (item, attachmentId) => {
      const file = await readAttachment(item, attachmentId);
      if (file.warning) setAttachmentWarning(file.warning);
      await openInPlace(file.name, file.bytes);
    },
    saveAttachment: async (item, attachmentId) => {
      const file = await readAttachment(item, attachmentId);
      if (file.warning) setAttachmentWarning(file.warning);
      saveBytes(file.name, file.bytes, file.contentType);
      setNotice('已保存到下载目录');
    },
  };
  const annotationsReady = annotationCapabilities.confirmed
    && annotationCapabilities.state === 'ready'
    && annotationCapabilities.enabled.annotations === true;
  const manualTenderIds = storeRef.current.snapshot().manual.map((entry) => entry.id);
  const annotationPanelScope = selected && !isPrivate(selected) && annotationsReady
    ? { accountGen: storeRef.current.accountGeneration(), selectionEpoch: selectionEpochRef.current, tenderId: selected.id }
    : null;
  const annotationPanel = selected && annotationPanelScope ? <RadarAnnotations
    key={selected.id}
    item={selected as Tender}
    notes={selectedNotes}
    allNotes={notes}
    manualTenderIds={manualTenderIds}
    draft={annotationDrafts[selected.id]}
    capabilities={annotationCapabilities}
    currentUserName={platformStatus?.displayName?.trim() || platformStatus?.email?.trim() || undefined}
    offline={offline}
    client={apiRef.current.client}
    store={storeRef.current}
    onDraftChange={(itemId, draft) => {
      if (annotationPanelScope.accountGen !== storeRef.current.accountGeneration()
        || annotationPanelScope.selectionEpoch !== selectionEpochRef.current) return;
      setAnnotationDrafts((current) => {
        const next = { ...current };
        if (draft) next[itemId] = draft; else delete next[itemId];
        return next;
      });
    }}
    onNotesChange={(next) => {
      if (annotationPanelScope.accountGen !== storeRef.current.accountGeneration()
        || annotationPanelScope.selectionEpoch !== selectionEpochRef.current) return;
      setNotes(next);
    }}
    onTenderPatch={(tenderId, patch) => {
      if (annotationPanelScope.accountGen !== storeRef.current.accountGeneration()
        || annotationPanelScope.selectionEpoch !== selectionEpochRef.current) return;
      patchTender(tenderId, patch);
    }}
    onWriteConflict={(reason, context) => {
      // Drop stale callbacks from an old account/selection: never archive or conflict-card the new account.
      if (annotationPanelScope.accountGen !== storeRef.current.accountGeneration()
        || annotationPanelScope.selectionEpoch !== selectionEpochRef.current
        || selectedRef.current?.id !== annotationPanelScope.tenderId) return;
      handleWriteFailure(reason, {
        action: context.action,
        item: selectedRef.current ?? undefined,
      });
    }}
    onReadForbidden={(code) => {
      // A stale old-account 403 must not trigger forbidden cleanup on the current account.
      if (annotationPanelScope.accountGen !== storeRef.current.accountGeneration()
        || annotationPanelScope.selectionEpoch !== selectionEpochRef.current) return;
      applyForbiddenUiState(code);
    }}
    conflictRefreshNonce={conflictRefreshNonce}
  /> : undefined;
  const platformManaged = platformStatus?.managed === true || apiRef.current.config?.managed === true;
  const listError = error === UNCONFIGURED_ERROR_KEY ? unconfiguredRadarCopy(platformManaged) : error;
  const chatDisabledReason = !loading && modeLabel === null
    ? unconfiguredChatReason(platformManaged)
    : (!effectiveSessionId ? (privacyBlocked ? '隐私设置未完成，对话已暂停；请重试后再发送。' : '正在准备对话…') : undefined);
  /** 隐私明细的完整说明：只写一份，界面上要么完整显示（浮层里换行），要么进 title / aria-describedby。 */
  const PRIVACY_DETAIL_NOTE = '「商机」让模型读到我的私有商机；「补充」让本地批注与联系线索作为上下文。两个都关时模型只读团队数据，且不会把私有内容写进快照。';
  const PRIVACY_NOTE_ID = 'radar-privacy-detail-note';
  const privacySwitches = (describedBy?: string) => <div className="chat-privacy-switches" aria-label="对话数据开关">
    {([
      ['privateModelAllowed', 'user', '商机', '允许我的私有商机进入模型答复；关闭后模型只读团队数据，私有商机不进快照。'],
      ['personalContextAllowed', 'lock', '补充', '允许本地批注与联系线索作为对话上下文；关闭后模型读不到我的补充。'],
    ] as const).map(([key, icon, label, title]) => <button key={key} data-privacy-switch={key} className={`privacy-toggle ${privacy[key] ? 'on' : ''}`} title={title} aria-label={`我的${label}`} aria-describedby={describedBy} aria-pressed={privacy[key]} disabled={busy} onClick={() => void changePrivacy(key, !privacy[key])}><Icon name={icon} size={12} /><span className="privacy-label">{label}</span><span className="privacy-state" aria-hidden="true">{privacy[key] ? '开' : '关'}</span></button>)}
  </div>;
  // 设置区只渲染一份：两行布局放第二行，一行布局放进锁/⋯的浮层——不做“CSS 藏起来的一份”，
  // 那样读屏和 Tab 序里会出现两个同名开关。
  const detailSection = <div className="chat-head-section" data-testid="chat-head-detail">
    <span className="chat-head-label">详情级别</span>
    <ChatDetailLevelMenu compact value={detailLevel} onChange={changeDetailLevel} />
  </div>;
  /**
   * 隐私明细的两种排版：
   *  - 两行布局的第二行只有一行高的位置：界面上不摆半句话，完整说明进开关的 title
   *    和一条 aria-describedby 的隐藏说明（读屏能拿到全文，界面不被截断的句子占位）；
   *  - 浮层（一行布局的锁 / ⋯）里有换行空间：把同一句完整说明直接显示出来。
   * 两处用同一个字符串：不存在“界面上是一句、title 里是另一句”的两份文案。
   */
  const privacySection = (compact: boolean) => <div className="chat-head-section chat-head-privacy" data-testid="privacy-detail">
    <span className="chat-head-label">隐私明细</span>
    {privacySwitches(PRIVACY_NOTE_ID)}
    {compact
      ? <span id={PRIVACY_NOTE_ID} className="ui-sr-only" data-testid="privacy-detail-note">{PRIVACY_DETAIL_NOTE}</span>
      : <p id={PRIVACY_NOTE_ID} className="chat-head-note" data-testid="privacy-detail-note">{PRIVACY_DETAIL_NOTE}</p>}
  </div>;
  /** 历史列表只渲染一份：一行布局在 ⋯ 里，两行布局在自己的浮层里（不会两处都有）。 */
  const historySection = <div className="chat-head-section chat-head-history-section" data-testid="chat-head-history-section">
    <SessionHistoryPanel rows={historyItems} loading={historyLoading || !historyRead} error={historyError} onPick={openHistorySession} />
  </div>;
  /**
   * 额度只当“提示”不当“门”：每日次数优先读 `dailyAnalysis`，缺失时回落 `automaticUsage`；
   * 退化数据 `0/0` 时 `quotaWarning` 返回 null（未知），按钮照常可点，让平台自己回答能不能生成。
   */
  const generateQuotaWarning = quotaWarning(analysisQuota(usage));
  const writeCopy = pendingWrite
    ? writeConfirmCopy(pendingWrite.intent, {
      ...('item' in pendingWrite ? { item: pendingWrite.item } : {}),
      ...(pendingWrite.intent === 'status' ? { status: pendingWrite.next } : {}),
    })
    : null;
  const conflictContext = conflict?.current?.id
    ? items.find((item) => item.id === conflict.current!.id) ?? (selected?.id === conflict.current!.id ? selected : undefined)
    : selected ?? undefined;
  const conflictCopy = conflict ? conflictCardCopy(conflict, conflictContext) : null;
  const newsReadyForRead = newsPagingEnabled && newsReadState === 'ready';
  const newsAllowed = effectiveIdentity === 'confirmed';
  const tickerState = newsTickerState({
    loading: newsLoading,
    offline: newsOffline,
    hasData: news.length > 0,
    errorText: newsError?.kind === 'load' ? newsError.message : null,
    errorCode: newsError?.code,
  });
  const tickerNewsError = !listForbidden && !detailForbidden && newsAllowed && newsError && !newsPanelOpen && !newsDetail
    ? (() => {
      if (newsError.kind === 'validation') return { text: `动态查询参数无效：${newsError.message}`, onClose: () => setNewsError(null) };
      if (newsError.kind === 'rate') return { text: '操作太频繁了，请稍后重试', onClose: () => setNewsError(null) };
      if (newsError.kind === 'auth') return { text: '平台登录已失效，请重新登录', onClose: () => setNewsError(null) };
      if (newsError.kind === 'readSave') return { text: '已读状态未保存到本机', onClose: () => setNewsError(null) };
      return { text: `动态暂不可用：${newsError.message}`, onRetry: () => void loadNewsNow(), onClose: () => setNewsError(null) };
    })()
    : undefined;
  const tickerNewsStatus = listForbidden || detailForbidden
    ? { text: '当前账号无权查看团队商机', tone: 'warn' as const }
    : loading
      ? { text: '同步中', tone: offline ? 'warn' as const : 'busy' as const }
      : offline || newsOffline
        ? { text: '离线', tone: 'warn' as const }
        : newsLoading || effectiveIdentity === 'unconfirmed'
          ? { text: '正在加载动态', tone: 'busy' as const }
          : { text: '已同步', tone: 'ok' as const };
  const panelNewsError = newsError && newsError.kind === 'readSave' && newsDetail ? null : newsError;
  return <main className="tender-radar" data-testid="tender-radar" data-mode={modeLabel ?? 'unconfigured'} data-news-paging={newsPagingEnabled ? 'true' : 'false'} data-crm-enabled={crmEnabled ? 'true' : 'false'}>
    <Ticker
      news={news}
      onOpen={newsAllowed ? openNewsDetail : () => undefined}
      // 顶部标题行（已同步 / 招标雷达）已删：同步健康降级成 ticker 左端一个 6px 状态点，异常才显眼；演示数据 badge 留在这条里。
      status={tickerNewsStatus}
      busy={tickerState.busy || effectiveIdentity === 'unconfirmed'}
      offline={tickerState.offline}
      offlineEmpty={tickerState.offlineEmpty}
      loaded={newsLoadedOk}
      capabilityUnknown={capabilityGates.unknown}
      unreadCount={newsReadyForRead ? unreadCount(newsRead, news) : undefined}
      onOpenAll={newsAllowed ? () => setNewsPanelOpen(true) : undefined}
      error={tickerNewsError}
      onRetry={() => void loadNewsNow()}
      badge={modeLabel === 'mock' && !newsLoading ? <span className="badge purple" data-testid="mock-badge">演示数据</span> : null}
    />
    {effectiveIdentity === 'unconfirmed' ? <div className="radar-account-confirming" role="status" data-testid="account-confirming">正在确认账号…</div> : null}
    {effectiveIdentity === 'expired' ? <div className="radar-account-confirming" role="alert" data-testid="account-login-required">平台登录已失效，请重新登录</div> : null}
    {settingsError ? <div role="alert"><DecisionCard tone="error" testId="settings-error-card" title="设置读取失败" detail={settingsError} actions={<button type="button" className="btn small ghost" onClick={() => setSettingsError(null)}>关闭</button>} /></div> : null}
    {operationError ? <div role="alert"><DecisionCard tone="error" testId="operation-error-card" title="操作失败" detail={operationError} actions={<button type="button" className="btn small ghost" data-testid="operation-error-close" onClick={() => setOperationError(null)}>关闭</button>} /></div> : null}
    {migrationImportOutcome ? <div className="radar-content" data-testid="migration-import-result">
      <DecisionCard
        title="本机批注导入结果"
        tone="info"
        testId="migration-import-result-card"
        detail={[
          `已导入 ${migrationImportOutcome.imported} 条；跳过 ${migrationImportOutcome.skipped.length} 条`,
          ...migrationImportOutcome.groups.map((group) => `${group.copy}：${group.count} 条`),
          '跳过的批注仍保留在本机，不会自动重试。',
        ].join('\n')}
        actions={<>
          {migrationImportOutcome.skipped.some((entry) => entry.reason !== 'duplicate')
            ? <button type="button" className="btn small" data-testid="migration-import-retry-skipped" disabled={migrationImportBusy} onClick={() => {
              const retryIds = migrationImportOutcome.skipped.filter((entry) => entry.reason !== 'duplicate').map((entry) => entry.sourceLocalId);
              if (retryIds.length) { setMigrationImportOutcome(null); void runMigrationImport({ onlyIds: retryIds }); }
            }}>重试跳过项</button>
            : null}
          <button type="button" className="btn small" data-testid="migration-import-result-close" onClick={() => setMigrationImportOutcome(null)}>关闭</button>
        </>}
      />
    </div> : null}
    {conflict && conflictCopy ? <div className="radar-conflict-slot" data-testid="radar-conflict-slot">
      <DecisionCard
        title={conflictCopy.title}
        detail={[conflictCopy.detail, conflictCopy.body].filter(Boolean).join(' · ')}
        tone={conflictCopy.tone}
        testId="radar-conflict-card"
        actions={<>
          {conflictCopy.showRefresh ? <button type="button" className="btn small primary" data-testid="conflict-refresh" onClick={() => void refreshConflictLatest()}>{conflictCopy.primaryLabel ?? '刷新最新'}</button> : null}
          {conflict.code === 'TENDER_ARCHIVED' ? <button type="button" className="btn small" data-testid="conflict-back-list" onClick={() => { dismissConflict(); setView('list'); clearSelected(); }}>返回列表</button> : null}
          {(conflict.code === 'TENDER_DELETED' || conflict.deleted) ? <>
            <button type="button" className="btn small" data-testid="conflict-back-list" onClick={() => { dismissConflict(); setView('list'); clearSelected(); }}>返回列表</button>
            {selectedLocalImported ? <button type="button" className="btn small primary" data-testid="conflict-open-imported" onClick={() => { const target = selected ?? conflictContext; dismissConflict(); if (target) openImportedRow(target); }}>打开标书项目（本机）</button> : null}
          </> : null}
          <button type="button" className="btn small" data-testid="conflict-close" onClick={dismissConflict}>{conflictCopy.closeLabel}</button>
        </>}
      />
    </div> : null}
    <div className="radar-workspace"><div className="radar-content">
      {(() => {
        const navTabs = crmActive ? [
          { key: 'announcements' as const, label: '招标公告', testId: 'crm-nav-announcements' },
          { key: 'opportunities' as const, label: '我的跟进', testId: 'crm-nav-opportunities' },
          { key: 'accounts' as const, label: '客户', testId: 'crm-nav-accounts' },
        ] : [{ key: 'announcements' as const, label: '招标公告', testId: 'crm-nav-announcements' }];
        if (navTabs.length <= 1) return null;
        return <div className="crm-nav" role="tablist" aria-label="招标雷达导航" data-testid="crm-nav">
          {navTabs.map((tab) => <button key={tab.key} type="button" role="tab" aria-selected={crmEffectiveTab === tab.key} className={`seg ${crmEffectiveTab === tab.key ? 'active' : ''}`} data-testid={tab.testId} onClick={() => { if (tab.key === 'announcements') { setCrmTab('announcements'); setSelectedOpportunityId(null); } else if (tab.key === 'opportunities') { setCrmTab('opportunities'); setSelectedOpportunityId(null); } else { setCrmTab('accounts'); setSelectedAccountId(null); } }}>{tab.label}</button>)}
        </div>;
      })()}
      {crmActive && crmEffectiveTab === 'opportunities' ? (selectedOpportunityId
        ? <RadarOpportunityDetail
          key={`${crmEpoch}:${selectedOpportunityId}`}
          client={apiRef.current.client}
          opportunityId={selectedOpportunityId}
          offline={offline}
          bidLookups={bidLookups}
          bidBusy={oppBidBusy}
          bidError={oppBidError}
          onProbeBids={probeOppBids}
          onImportTender={(tenderId) => { void importOpportunityTender(tenderId); }}
          onOpenBidProject={openOppBidProject}
          onDismissBidError={() => setOppBidError(null)}
          onBack={() => setSelectedOpportunityId(null)}
          onOpenAccount={openAccountById}
          onOpenTender={openTenderFromOpportunity}
          onWriteApplied={(result, detail) => {
            const ids = new Set<string>([result.tenderId, ...detail.tenders.map((tender) => tender.id)]);
            setItems((current) => current.map((row) => (!isPrivate(row) && ids.has(row.id) ? applyOpportunityWriteToTender(row as Tender, result) : row)));
            replaceSelected((current) => (current && !isPrivate(current) && ids.has(current.id) ? applyOpportunityWriteToTender(current as Tender, result) : current));
          }}
          localContactAvailable={(tenderId) => { const contact = storeRef.current.contactFor(tenderId); return Boolean(contact?.name || contact?.phone); }}
          onDeleteLocalContact={(ownerId) => { void deleteLocalContact(ownerId); }}
          onForbidden={(code) => applyForbiddenUiState(code)}
          onNotice={setNotice}
        />
        : <RadarOpportunities
          key={crmEpoch}
          client={apiRef.current.client}
          forbidden={listForbidden || detailForbidden}
          offline={offline}
          onOpenOpportunity={openOpportunityById}
          onViewAnnouncements={() => setCrmTab('announcements')}
          onForbidden={(code) => applyForbiddenUiState(code)}
          onNotice={setNotice}
        />)
        : crmActive && crmEffectiveTab === 'accounts' ? <RadarAccounts
          key={crmEpoch}
          client={apiRef.current.client}
          selectedAccountId={selectedAccountId}
          forbidden={listForbidden || detailForbidden}
          offline={offline}
          onSelectAccount={setSelectedAccountId}
          onOpenOpportunity={openOpportunityById}
          onForbidden={(code) => applyForbiddenUiState(code)}
          onNotice={setNotice}
        />
        : (view === 'list' || (!selected && !detailForbidden) ? <RadarList
        items={visibleItems} facets={facets} counts={counts}
        hasMore={searchActive ? searchHasMore : hasMore}
        serverTotal={searchActive ? undefined : serverTotal}
        loadingMore={searchActive ? searchLoadingMore : loadingMore}
        onLoadMore={() => { if (searchActive) void loadMoreSearch(); else void loadMore(); }}
        filters={filters} setFilters={setFilters} loading={searchActive ? searchLoading : loading}
        searchMode={searchActive}
        legacy={legacyMode}
        lifecycleEnabled={lifecycleEnabled}
        advancedSearchEnabled={advancedSearchEnabled}
        capabilityUnknown={capabilityUnknown}
        onClearSearch={() => { setSearchError(null); setFilters({ ...DEFAULT_FILTERS, scope: filters.scope, sort: filters.sort, archiveState: filters.archiveState }); }}
        error={searchActive ? searchError : listError}
        onDismissError={() => { if (searchActive) setSearchError(null); else setError(null); }}
        forbidden={listForbidden}
        onRecheck={() => void load()}
        offline={offline} onRefresh={() => void load()} onOpen={openItem} onManual={() => setManualOpen(true)} onNotice={setNotice} selectedId={lastViewedId}
        imported={importedRows} onOpenImported={openImportedRow}
        removed={removedRows} removedRowIds={removedRowIds} onAcknowledgeRemoved={acknowledgeRemoved}
        crmEnabled={crmActive}
        onOpenOpportunity={openOpportunityById}
      /> : <>
        <button className="back-btn" onClick={() => { setView('list'); clearSelected(); setDetailError(null); setDetailForbidden(false); setDetailRemoved(null); if (contextMode === 'tender') { setContextMode('list'); recordLastContext('list'); } }}><Icon name="arrow" style={{ transform: 'rotate(180deg)' }} />返回列表</button>
        {degradedImported && selected && selectedLocalImported ? <ImportedProjectFallback projectName={selectedLocalImported.projectName} snapshot={selectedLocalImported.snapshot} importedAt={selectedLocalImported.importedAt} error={detailError} onOpen={() => openImportedRow(selected)} />
          : detailForbidden && forbiddenImported ? <ImportedProjectFallback projectName={forbiddenImported.projectName} snapshot={forbiddenImported.snapshot} importedAt={forbiddenImported.importedAt} error={detailError} onOpen={() => openImportedRow(forbiddenImported.item)} />
          : detailForbidden ? <TenderForbiddenPanel
            onBack={() => { setView('list'); clearSelected(); setDetailForbidden(false); if (contextMode === 'tender') { setContextMode('list'); recordLastContext('list'); } }}
            onRecheck={() => { setDetailForbidden(false); setDetailError(null); setDetailRevision((revision) => revision + 1); void load(); }}
          />
            : detailRemoved ? <TenderRemovedPanel
              reason={detailRemoved.reason}
              onBack={() => { setView('list'); clearSelected(); setDetailRemoved(null); if (contextMode === 'tender') { setContextMode('list'); recordLastContext('list'); } }}
              {...(selected && selectedLocalImported ? { projectName: selectedLocalImported.projectName, onOpenImported: () => openImportedRow(selected) } : {})}
            />
              : selected ? <RadarDetail item={selected} items={visibleItems} notes={selectedNotes} analysis={analysis} progress={null} task={selectedTaskView} generating={selectedId ? submittingIds.has(selectedId) : false} busy={busy} error={detailError} attachmentWarning={attachmentWarning} attachmentCacheRevision={attachmentCacheRevision} onDismissAttachmentWarning={() => setAttachmentWarning(null)} onError={setDetailError} onSelect={openItem} actions={detailActions} localContactAvailable={localContactAvailable} onRefreshDetail={() => setDetailRevision((revision) => revision + 1)} onRetryHydrate={() => { if (selectedId) taskSupervisor.retryHydrate(selectedId); }} bidSlot={bidSlot} quota={dailyQuota(usage, usageAccess)} bidImported={bidImported} annotationPanel={annotationPanel} offline={offline} lifecycleEnabled={lifecycleEnabled} crmEnabled={crmActive} onDismissError={() => setDetailError(null)} onReadForbidden={(code) => applyForbiddenUiState(code)} timelineRefreshToken={detailTimelineToken} /> : null}
      </>)}
    </div>
    {/* 收起态不用 display:none：面板继续参与布局，聊天里的滚动/测量（自动贴底、消息高度）
        才不会因为开关而失真。可见性交给 CSS 的 visibility + 位移，交互交给 inert。 */}
    <aside
      id="radar-chat-panel"
      ref={chatPanelRef}
      className={`chat-panel ${chatOpen ? 'chat-open' : ''}`}
      aria-label="招标雷达对话"
      data-testid="radar-chat"
      data-state={chatOpen ? 'open' : 'closed'}
      inert={!chatOpen}
      tabIndex={-1}
    >
      <header className="chat-panel-head" data-testid="chat-panel-head" data-layout={twoRow ? 'two-row' : 'one-row'}>
        <div className="chat-head-row chat-head-main">
          <b>对话</b>
          {modeLabel === 'mock' ? <span className="badge purple" title="演示数据，回答不代表真实商机">演示</span> : null}
          <ContextChip value={contextMode} label={contextChipLabel} options={contextChipOptions} onSelect={changeContextMode} />
          <div className="chat-head-actions">
            {/* 锁只在窄卡片里：两行布局里两个开关就在第二行，状态由它们直接说清。 */}
            {twoRow ? null : <PrivacyLock flags={privacy} expanded={headMenu === 'privacy'} onOpen={openPrivacyDetail} buttonRef={headLockRef} />}
            {/* 「＋」两种布局都在行 1：新对话是每时每刻都可能要做的事。 */}
            <button
              type="button"
              data-testid="chat-head-new"
              className="icon-btn chat-head-new"
              aria-label="新建对话"
              title="新建对话"
              disabled={newChatBusy}
              aria-busy={newChatBusy}
              onClick={startNewConversation}
            ><Icon name="plus" size={14} /></button>
            {/* 两行布局里「历史」是行 1 的独立按钮；一行布局里它住在 ⋯ 浮层里（不两处都有）。 */}
            {twoRow ? <button ref={historyBtnRef} type="button" data-testid="chat-head-history" className="icon-btn chat-head-history" aria-label="历史对话" aria-haspopup="dialog" aria-expanded={historyOpen} onClick={() => setHistoryOpen((current) => !current)}>历史</button> : null}
            {/* ⋯ 只在一行布局里：两行布局的第二行本身就是设置区，同一个功能不留第二个入口。
                菜单是“空间不够时的降级”，空间够时设置该摊开在第二行。 */}
            {twoRow ? null : <button ref={headMenuRef} type="button" className="icon-btn chat-head-more" data-testid="chat-head-more" aria-label="对话设置" aria-haspopup="dialog" aria-expanded={headMenu === 'settings'} onClick={() => setHeadMenu((current) => (current === 'settings' ? null : 'settings'))}>⋯</button>}
            <button className="icon-btn chat-collapse" aria-label="收起聊天" onClick={() => setChatOpen(false)}><Icon name="close" /></button>
          </div>
        </div>
        {/* 两行布局的第二行：详情级别 + 两个隐私开关。这一行必须始终展开、开关常驻可见 ——
            两行布局不放锁的前提就是「状态由控件自己表达」；一旦这一行可折叠/默认收起，
            锁就必须回到行 1（「锁没了」和「设置收起来了」不能同时成立）。 */}
        {twoRow ? <div className="chat-head-row chat-head-settings" data-testid="chat-head-settings" ref={privacyRowRef}>{detailSection}{privacySection(true)}</div> : null}
        {twoRow ? <ChatHeadMenu
          open={historyOpen}
          section="history"
          label="历史对话"
          onClose={() => setHistoryOpen(false)}
          returnFocusRef={historyBtnRef}
        >{historySection}</ChatHeadMenu> : null}
        {twoRow ? null : <ChatHeadMenu
          open={headMenu !== null}
          section={headMenu === 'privacy' ? 'privacy' : 'all'}
          label={headMenu === 'privacy' ? '隐私明细' : '对话设置'}
          onClose={() => setHeadMenu(null)}
          returnFocusRef={headMenu === 'privacy' ? headLockRef : headMenuRef}
        >
          {headMenu === 'privacy' ? privacySection(false) : <>{historySection}{detailSection}{privacySection(false)}</>}
        </ChatHeadMenu>}
        {/* 开关状态变化播报一次；空着时不出声。 */}
        <div className="ui-sr-only" role="status" aria-live="polite" data-testid="privacy-announcement">{privacyAnnounce}</div>
      </header>
      {privacyHint ? <div className="chat-privacy-hint" data-testid="privacy-hint" role="status"><Icon name="lock" size={11} /><span>{privacyHint}</span><button className="icon-btn" aria-label="关闭说明" onClick={() => setPrivacyHint(null)}><Icon name="close" size={11} /></button></div> : null}
      <div className="chat-panel-body">
        {waiting.length > 0 && (
          <div className="approval-inline-stack">
            {waiting.map((proposal) => (
              <ApprovalCard key={proposal.id} proposal={proposal} claimOnMount />
            ))}
          </div>
        )}
        <RadarChatSurface
          agent={agent}
          sessionId={effectiveSessionId}
          session={session}
          actions={actions}
          mode={mode}
          title={selected ? '商机对话' : '对话'}
          active={chatOpen || mode !== 'history'}
          hideWorkspace
          hideAttachments
          hideSessionHeader
          contextMarkers={visibleContextMarkers}
          detailLevel={detailLevel}
          onDetailLevelChange={changeDetailLevel}
          promptOptions={{ allowDegradedKnowledge: true }}
          sanitizeOutgoing={redactContactData}
          disableSendReason={chatDisabledReason}
          emptyCopy={{ hint: '问我当前列表、某条商机的判断依据，或让我起草跟进话术。' }}
          suggestions={[
            { label: '解释当前匹配度', prompt: '/explain_score 解释当前匹配度', skill: 'explain_score' },
            { label: '对比列表前两个商机', prompt: '/compare_tenders 对比列表前两个商机', skill: 'compare_tenders' },
            { label: '起草团队跟进话术', prompt: '/followup_draft 起草团队跟进话术', skill: 'followup_draft' },
          ]}
          onSessionCreated={(sessionId: string) => { adoptSession(sessionId); if (incomingRef.current && incomingRef.current !== sessionId) restoreFrame(sessionId); else actionsRef.current.openSession(sessionId, '招标雷达'); }}
          onBeforeSend={beforeSend}
        />
      </div>
    </aside>
    {/* FAB 常驻渲染：它带着 aria-expanded，删掉它就读不出真实状态。展开时靠 inert 退场
        （既不在 tab 序，也点不到），收起时同一次提交里恢复，focus() 不再空转。 */}
    <button
      ref={chatLauncherRef}
      className="chat-fab"
      aria-label="打开聊天"
      aria-expanded={chatOpen}
      aria-controls="radar-chat-panel"
      inert={chatOpen}
      onClick={() => setChatOpen(true)}
    >
      <Icon name="chat" />聊天
      {chatUnread ? <span className="chat-fab-dot" data-testid="chat-unread" aria-hidden="true" /> : null}
      {chatUnread ? <span className="ui-sr-only">有新消息</span> : null}
    </button>
    {/* All transient feedback uses the shared feedback channel (design §9.2): no second toast system. */}
    {notice ? <NoticeStack testId="radar-notice-stack"><NoticeToast text={notice} tone="ok" onDismiss={() => setNotice(null)} testId="notice-toast" /></NoticeStack> : null}
    </div>
    <ManualDrawer open={manualOpen} onClose={() => setManualOpen(false)} onSave={saveManual} onRecognize={recognize} privateModelAllowed={privacy.privateModelAllowed} onPrivacyChange={(value) => void changePrivacy('privateModelAllowed', value)} busy={busy} />
    {modal?.kind === 'generate' ? <ConfirmModal title={modal.item.hasDetail ? '重新生成团队详评' : '生成团队详评'} confirmLabel="确认并生成" busy={busy || submittingIds.has(modal.item.id)} onClose={() => setModal(null)} onConfirm={() => void generate(modal.item, { ...(modal.expectedRevision !== undefined ? { expectedRevision: modal.expectedRevision } : {}), idempotencyKey: modal.idempotencyKey })}>{generateQuotaWarning ? <div className="quota-warning" data-testid="quota-warning">{generateQuotaWarning}</div> : null}<p data-testid="generate-what">{GENERATE_CONFIRM_NOTE}</p><p>预计成本 ¥{modal.cost ?? 2} · 约 1–3 分钟 · 缓存优先</p><p className="form-hint" data-testid="quota-scope">{quotaScopeNote()}取消不会发起请求。</p></ConfirmModal> : null}
    {pendingWrite && writeCopy ? <ConfirmModal
      title={writeCopy.title}
      confirmLabel={writeCopy.confirmLabel}
      busy={busy}
      onClose={() => { setPendingWrite(null); setWriteValidationError(null); }}
      onConfirm={() => {
        const pending = pendingWrite;
        if (!pending) return;
        if (pending.intent === 'status') {
          const raw = pending.note ?? '';
          const trimmed = raw.trim();
          // N1: platform validates raw note rune length (len([]rune(note)) > 4000); local also checks
          // the design's trim-then-codepoints rule. Either violation blocks before any network call.
          if ([...trimmed].length > 4000 || [...raw].length > 4000) {
            setWriteValidationError('结果说明不能超过 4000 字');
            return;
          }
        }
        const key = gateKeyOf(pending);
        // Synchronous in-flight gate: same-beat double/triple confirm sends exactly one request.
        if (!gateRef.current.tryAcquire(key)) return;
        setPendingWrite(null);
        setWriteValidationError(null);
        void runWrite(pending).finally(() => gateRef.current.release(key));
      }}
    >
      <p className="confirm-body" data-testid="write-confirm-body">{writeCopy.body}</p>
      {writeCopy.hint ? <p className="archived-result-hint" data-testid="archived-result-hint" role="status">{writeCopy.hint}</p> : null}
      {pendingWrite.intent === 'status' ? <div className="field full">
        <label htmlFor="write-status-note">结果说明（选填）</label>
        <textarea
          id="write-status-note"
          aria-label="结果说明（选填）"
          placeholder="例如：已中标 / 未中标原因、竞争对手…"
          value={pendingWrite.note ?? ''}
          rows={3}
          onChange={(event) => {
            const value = event.target.value;
            setWriteValidationError(null);
            setPendingWrite((current) => current && current.intent === 'status' ? { ...current, note: value } : current);
          }}
        />
        {writeValidationError ? <DecisionCard
          title={writeValidationError}
          tone="error"
          testId="status-note-error"
          actions={<button type="button" className="btn small ghost" data-testid="status-note-error-close" onClick={() => setWriteValidationError(null)}>关闭</button>}
        /> : null}
      </div> : null}
      <p className="form-hint" data-testid="write-confirm-hint">取消不会发起任何请求。</p>
    </ConfirmModal> : null}
    {adoption ? <ConfirmModal title="采用这条历史对话" confirmLabel="采用并继续" busy={busy} onClose={cancelAdoption} onConfirm={() => void confirmAdoption()}><p>{adoption.copy}</p><p className="form-hint"><Icon name="lock" size={11} />取消会留在当前对话；已经发生过的对话不会因采用而改写。</p></ConfirmModal> : null}
    {modal?.kind === 'share' ? <ConfirmModal title="共享给团队" confirmLabel="确认共享" busy={busy} onClose={() => setModal(null)} onConfirm={() => void share(modal.item)}><p>{modal.item.title}</p><p className="form-hint"><Icon name="lock" size={11} />联系人、电话和我的补充不会共享</p></ConfirmModal> : null}
    {modal?.kind === 'export' ? <ConfirmModal title="导出简报" confirmLabel="打开导出文件" busy={false} onClose={() => setModal(null)} onConfirm={() => { if (modal.url) window.open(modal.url, '_blank', 'noopener,noreferrer'); setModal(null); }}><p>团队详评导出已就绪。</p>{modal.partial ? <p className="form-hint" data-testid="export-partial-note">{modal.partial}。这份简报基于部分完成的分析。</p> : null}</ConfirmModal> : null}
    {newsPanelOpen && newsAllowed && !listForbidden && !detailForbidden ? <RadarNewsPanel
      open={newsPanelOpen}
      pagingEnabled={newsPagingEnabled}
      capabilityUnknown={capabilityGates.unknown}
      legacyNotice={capabilityGates.known && !newsPagingEnabled}
      loadedOk={newsLoadedOk}
      items={news as NewsDetailItem[]}
      filter={newsFilter}
      onFilter={changeNewsFilter}
      loading={newsLoading}
      loadingMore={newsLoadingMore}
      hasMore={newsPage.hasMore}
      canLoadMore={Boolean(newsPage.hasMore && newsPage.cursor)}
      error={panelNewsError}
      offline={newsOffline}
      readReady={newsReadyForRead}
      newsRead={newsRead}
      onRefresh={() => void loadNewsNow()}
      onClose={() => setNewsPanelOpen(false)}
      onOpenDetail={openNewsDetail}
      onLoadMore={() => void loadMoreNews()}
      loadMoreError={newsLoadMoreError}
      onRetryLoadMore={() => void loadMoreNews()}
      onDismissLoadMoreError={() => setNewsLoadMoreError(null)}
      onDismissError={() => setNewsError(null)}
      onDismissReadSaveError={() => setNewsError((previous) => (previous?.kind === 'readSave' ? null : previous))}
    /> : null}
    {newsDetail && newsAllowed ? <NewsDetailModal
      view={newsDetail}
      readReady={newsReadyForRead}
      isRead={Boolean(newsRead[newsDetail.item.id])}
      readBusy={Boolean(newsReadBusy[newsDetail.item.id])}
      readSaveError={newsError?.kind === 'readSave' ? '已读状态未保存到本机' : null}
      onClose={closeNewsDetail}
      onRetry={() => void loadNewsDetail(newsDetail.item)}
      onOpenOriginal={(item) => {
        const url = safeExternalUrl(item.url);
        if (url) window.open(url, '_blank', 'noopener,noreferrer');
        else setOperationError('新闻链接无效');
      }}
      onUnmark={(id) => void unmarkNewsReadForItem(id)}
      onDismissReadSave={() => setNewsError((previous) => (previous?.kind === 'readSave' ? null : previous))}
    /> : null}
    {migrationImportPrompt ? <FeedbackConfirmModal
      title="导入本机批注到团队"
      confirmLabel="导入到团队"
      cancelLabel="仅保留本机"
      busy={migrationImportBusy}
      onClose={() => setMigrationImportPrompt(false)}
      onConfirm={() => void runMigrationImport({ retry: migrationImportAttemptRef.current ?? undefined })}
      testId="migration-import-modal"
    >
      <p>{`本机有 ${prepareAnnotationImport(notes, new Set(storeRef.current.snapshot().manual.map((entry) => entry.id))).noteCount} 条可导入批注，分布在 ${prepareAnnotationImport(notes, new Set(storeRef.current.snapshot().manual.map((entry) => entry.id))).tenderIds.length} 条商机上。导入后归属当前账号${platformStatus?.email?.trim() ? `（${platformStatus.email.trim()}）` : ''}，所有团队成员可见；已导入的不会重复创建。锚点与基于版本只保留在本机。`}</p>
      <p className="form-hint">取消/仅保留本机不会发起导入请求。</p>
      {migrationImportError ? <DecisionCard
        title="导入失败"
        detail={migrationImportError}
        tone="error"
        testId="migration-import-error"
        actions={<>
          <button type="button" className="btn small" data-testid="migration-import-error-retry" disabled={migrationImportBusy} onClick={() => void runMigrationImport({ retry: migrationImportAttemptRef.current ?? undefined })}>重试</button>
          <button type="button" className="btn small" data-testid="migration-import-error-close" onClick={() => setMigrationImportError(null)}>关闭</button>
        </>}
      /> : null}
    </FeedbackConfirmModal> : null}
    {migrationPrompt ? <FeedbackConfirmModal
      title="把本机数据复制到当前账号"
      confirmLabel="归属到当前账号"
      cancelLabel="仅本机保留"
      busy={migrationBusy}
      onClose={() => setMigrationPrompt(null)}
      onCancel={() => void chooseMigrationLocalOnly()}
      onConfirm={() => void completeMigrationCopy()}
      testId="migration-modal"
    >
      <p>{`这台电脑上有 ${migrationPrompt.notes} 条本机批注、${migrationPrompt.manual} 条手动商机。要把它们复制到当前账号${platformStatus?.email?.trim() ? `（${platformStatus.email.trim()}）` : ''}吗？原数据仍保留在本机，复制失败不会删除原数据。`}</p>
      <p className="form-hint">「归属到当前账号」只复制本机数据；之后可再选择是否把本机批注导入到团队，不会自动发送导入请求。</p>
      {migrationError ? <DecisionCard
        title="复制失败，本机数据未变"
        detail={migrationError}
        tone="error"
        testId="migration-error"
        actions={<>
          <button type="button" className="btn small" data-testid="migration-error-retry" disabled={migrationBusy} onClick={() => void completeMigrationCopy()}>重试</button>
          <button type="button" className="btn small" data-testid="migration-error-close" onClick={() => setMigrationError(null)}>关闭</button>
        </>}
      /> : null}
    </FeedbackConfirmModal> : null}
  </main>;
}
