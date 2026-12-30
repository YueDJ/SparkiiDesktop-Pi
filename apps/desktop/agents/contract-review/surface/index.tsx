import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentSession, AgentSurfaceProps } from '../../../src/surface/contract.js';
import { CONTRACT_IPC_CHANNELS, type ContractConfigViewState } from '../../../shared/contract-review/types-config.js';
import type { ContractProgress, ReviewDecision } from '../../../shared/contract-review/domain.js';
import { CONTRACT_REVIEW_PROGRESS_EVENT } from '../../../shared/contract-review/runtime-types.js';
import { ContractSurface as LazyContractSurface, ContractAgentLegacySurface, type ContractSurfaceProps } from './components/LazyLegacy.js';
import { ProgressView } from './components/ProgressView.js';
import { ReadonlySettings } from './components/ReadonlySettings.js';
import { ResultView } from './components/ResultView.js';
import { LegacyView } from './components/LegacyView.js';
import { WorkbenchHome, type ActiveProgressInfo } from './components/WorkbenchHome.js';
import {
  deriveConfigNotice,
  isLocalScope,
  safeHumanMessage,
  sortReviewList,
  type ConfigNotice,
} from './state/contract-view-state.js';
import {
  emptyReviewFromList,
  hasModernContractApi,
  normalizeConfigState,
  normalizeLoadedReview,
  normalizeReviewListResult,
  reviewWindowApi,
  type ContractReviewWindowApi,
  type LoadedReview,
  type ReviewListItem,
} from './state/types.js';
import './styles.css';

export { LazyContractSurface as ContractSurface };
export type { ContractSurfaceProps };

function hasLegacySessionData(session: AgentSession): boolean {
  const entries = session.entries ?? [];
  if (entries.some((entry) => entry.kind === 'custom'
    && (entry.customType === 'workflow_step_start'
      || entry.customType === 'workflow_step_end'
      || entry.customType === 'workflow_state'))) {
    return true;
  }
  const result: any = session.result;
  if (result && typeof result === 'object') {
    if (result.compare || result.review || result.report || result.workflow) return true;
  }
  return false;
}

function reviewIdFromEntries(session: AgentSession): string | null {
  for (const entry of session.entries ?? []) {
    if (entry.kind !== 'custom') continue;
    if (entry.customType === 'contract_review' || entry.customType === 'contract_owner') {
      const data: any = entry.data ?? {};
      if (typeof data.reviewId === 'string' && data.reviewId) return data.reviewId;
    }
  }
  return null;
}

function errorMessageForConfigAction(action: 'refresh' | 'update'): ConfigNotice {
  if (action === 'update') {
    return {
      tone: 'error',
      title: '更新配置失败',
      detail: '未能立即拉取最新企业配置；当前继续使用已有配置，登录状态与本机记录不受影响。请稍后重试。',
      showRetry: true,
      testId: 'contract-config-error',
    };
  }
  return {
    tone: 'error',
    title: '配置刷新失败',
    detail: '未能刷新配置；当前继续使用已有配置或通用内置清单，登录状态与本机记录不受影响。请稍后重试。',
    showRetry: true,
    testId: 'contract-config-error',
  };
}

function isAdminRole(roles: unknown): boolean {
  return Array.isArray(roles) && roles.some((role) => role === 'admin' || role === 'super_admin');
}

export function ContractAgentSurface(props: AgentSurfaceProps) {
  const api = reviewWindowApi();
  const modern = hasModernContractApi(api);
  const legacySession = hasLegacySessionData(props.session);

  // 无现代 IPC（旧宿主/旧测试）或旧数据会话：走旧版视图。
  if (!modern) {
    return <ContractAgentLegacySurface {...props} />;
  }
  if (legacySession) {
    return <LegacySessionGate {...props} api={api} />;
  }
  return <ContractReviewWorkbench {...props} api={api} />;
}

function LegacySessionGate(props: AgentSurfaceProps & { api: ContractReviewWindowApi }) {
  const { api, ...surfaceProps } = props;
  const [forceNew, setForceNew] = useState(false);
  const [localScope, setLocalScope] = useState(true);
  useEffect(() => {
    let cancelled = false;
    void api.contractConfigState?.().then((raw) => {
      if (!cancelled) setLocalScope(isLocalScope(normalizeConfigState(raw)));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [api]);
  if (forceNew) {
    return <ContractReviewWorkbench {...surfaceProps} api={api} />;
  }
  return (
    <LegacyView
      {...surfaceProps}
      localScope={localScope}
      onRereview={() => {
        try { surfaceProps.actions.newSession(); } catch { /* noop */ }
        setForceNew(true);
      }}
    />
  );
}

function ContractReviewWorkbench(props: AgentSurfaceProps & { api: ContractReviewWindowApi }) {
  const { api, sessionId, session, actions } = props;
  const [configState, setConfigState] = useState<ContractConfigViewState>(() => normalizeConfigState(null));
  const [configLoaded, setConfigLoaded] = useState(false);
  const [actionError, setActionError] = useState<ConfigNotice | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [configBusy, setConfigBusy] = useState<'refresh' | 'update' | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [view, setView] = useState<'workbench' | 'progress' | 'result' | 'settings'>('workbench');
  const [recent, setRecent] = useState<ReviewListItem[]>([]);
  const [legacySessions, setLegacySessions] = useState<ReviewListItem[]>([]);
  const [recentLoading, setRecentLoading] = useState(true);
  const [recentError, setRecentError] = useState<string | null>(null);
  const [activeProgress, setActiveProgress] = useState<ActiveProgressInfo | null>(null);
  const [loadedReview, setLoadedReview] = useState<LoadedReview | null>(null);
  const [decisions, setDecisions] = useState<Record<string, ReviewDecision>>({});
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewLoadError, setReviewLoadError] = useState<string | null>(null);
  const configBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const pollBusyRef = useRef(false);
  const activeRef = useRef<ActiveProgressInfo | null>(null);
  const pendingProgressRef = useRef<{ reviewId: string; progress: ContractProgress } | null>(null);
  activeRef.current = activeProgress;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // ── 配置加载 + 事件订阅 ─────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        if (typeof api.contractConfigState === 'function') {
          const raw = await api.contractConfigState();
          if (cancelled || !mountedRef.current) return;
          setConfigState(normalizeConfigState(raw));
        }
      } catch {
        if (cancelled || !mountedRef.current) return;
        setActionError({
          tone: 'error',
          title: '配置读取失败',
          detail: '未能读取企业配置，当前使用通用内置清单；你仍然可以直接审核。请稍后重试。',
          showRetry: true,
          testId: 'contract-config-error',
        });
      } finally {
        if (!cancelled && mountedRef.current) setConfigLoaded(true);
      }
    };
    void load();
    let off: (() => void) | undefined;
    try {
      off = api.on?.(CONTRACT_IPC_CHANNELS.configEvent, (payload) => {
        if (!mountedRef.current) return;
        setConfigState(normalizeConfigState(payload));
        setConfigLoaded(true);
      });
    } catch { /* noop */ }
    return () => {
      cancelled = true;
      try { off?.(); } catch { /* noop */ }
    };
  }, [api]);

  // ── 管理员身份（仅管理员显示平台设置入口；以平台会话 roles 为准）────────
  // 说明：Main 的 openPlatformContractSettings 独立校验平台角色（同一 admin/super_admin 口径），
  // 这里只决定入口可见性；平台未登录/无角色时不显示。
  useEffect(() => {
    let cancelled = false;
    const fromState = (configState as any).roles ?? (configState as any).currentUserRoles;
    if ((configState as any).isAdmin === true || isAdminRole(fromState)) { setIsAdmin(true); return; }
    const applyStatus = (status: any) => {
      if (cancelled || !mountedRef.current) return;
      if (!status || typeof status !== 'object') return;
      setIsAdmin(status.isAdmin === true || isAdminRole(status.roles ?? status.userRoles ?? status.currentUserRoles));
    };
    let offStatus: (() => void) | undefined;
    try {
      if (typeof api.on === 'function') {
        offStatus = api.on('platform-status', (payload) => applyStatus(payload));
      }
    } catch { /* noop */ }
    const read = async () => {
      try {
        if (typeof api.platformStatus === 'function') {
          const status: any = await api.platformStatus();
          if (status && (Array.isArray(status.roles) || Array.isArray(status.userRoles) || typeof status.isAdmin === 'boolean')) {
            applyStatus(status);
            return;
          }
        }
        // 仅当平台状态没有 roles 字段（旧宿主/测试桩）时才回退本地 subject。
        if (typeof api.getLocalSubject === 'function') {
          const subject = await api.getLocalSubject();
          if (!cancelled && mountedRef.current) setIsAdmin(isAdminRole(subject?.roles));
        }
      } catch { /* 未登录/读取失败按非管理员处理 */ }
    };
    void read();
    return () => {
      cancelled = true;
      try { offStatus?.(); } catch { /* noop */ }
    };
  }, [api, configState]);

  // ── 最近审核列表（按 userKey 过滤；local 范围合并旧版本地会话）──────────
  const loadRecent = useCallback(async () => {
    if (!mountedRef.current) return;
    setRecentLoading(true);
    setRecentError(null);
    try {
      if (typeof api.contractListReviews === 'function') {
        // 最近审核按当前用户维度拉取（不按当前草稿 session 过滤），否则绑定新会话后列表只剩新会话。
        const raw = await api.contractListReviews();
        if (!mountedRef.current) return;
        // 主进程失败不是 reject，而是 resolve `{ok:false, error:{code,message}}`（UNAVAILABLE/LIST_FAILED）；
        // 不先判 ok:false 的话会被 normalize 当空列表，清掉旧记录并伪装成「暂无最近审核」。
        if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === false) {
          const failure = (raw as { error?: unknown }).error;
          const message = failure && typeof failure === 'object' && typeof (failure as { message?: unknown }).message === 'string'
            ? (failure as { message: string }).message
            : (typeof failure === 'string' ? failure : '');
          throw new Error(message || '最近审核列表读取失败，请稍后重试');
        }
        const currentUserKey = configState.configSummary?.source === 'enterprise' ? configState.userKey : undefined;
        const list = sortReviewList(normalizeReviewListResult(raw, currentUserKey));
        const localScope = isLocalScope(configState);
        const visible = list.filter((item) => !item.legacy || localScope);
        setRecent(visible.filter((item) => !item.legacy));
        if (localScope) {
          setLegacySessions(visible.filter((item) => item.legacy));
        } else {
          setLegacySessions([]);
        }
      } else {
        setRecent([]);
        setLegacySessions([]);
      }
      if (isLocalScope(configState) && typeof api.listChatSessions === 'function') {
        try {
          const sessions: any = await api.listChatSessions('contract-review');
          if (!mountedRef.current) return;
          const list = (Array.isArray(sessions) ? sessions : []).filter((s: any) => s && s.legacy === true);
          const legacyItems: ReviewListItem[] = list.map((s: any) => ({
            reviewId: `legacy:${String(s.id ?? '')}`,
            sessionId: typeof s.id === 'string' ? s.id : undefined,
            fileName: typeof s.title === 'string' && s.title.trim() ? s.title : '旧版本地会话',
            status: 'completed',
            configVersion: null,
            configSource: 'builtin',
            checklistLabel: '通用内置清单',
            ...(typeof s.updatedAt === 'number' ? { updatedAt: new Date(s.updatedAt).toISOString() } : {}),
            legacy: true,
          }));
          setLegacySessions((prev) => {
            const seen = new Set(prev.map((p) => p.sessionId ?? p.reviewId));
            return [...prev, ...legacyItems.filter((item) => !seen.has(item.sessionId ?? item.reviewId))];
          });
        } catch { /* 旧会话列表失败不影响主流程 */ }
      }
    } catch (reason) {
      if (mountedRef.current) {
        // 失败保留旧列表（若有），只把错误说清楚；不把失败伪装成「暂无最近审核」。
        const raw = reason instanceof Error
          ? reason.message
          : (typeof reason === 'string' ? reason : '');
        setRecentError(safeHumanMessage(raw, '请稍后重试或检查平台连接'));
      }
    } finally {
      if (mountedRef.current) setRecentLoading(false);
    }
  }, [api, configState.userKey, configState.configSummary?.source, configState.phase]);

  useEffect(() => {
    if (!configLoaded) return;
    void loadRecent();
  }, [configLoaded, loadRecent]);

  // 从持久化 progress / 列表恢复进行中审核（离开再回来 / 重开智能体）
  const recoveredRef = useRef(false);
  useEffect(() => {
    if (!configLoaded || recentLoading || recoveredRef.current || view !== 'workbench') return;
    recoveredRef.current = true;
    const runningItem = recent.find((item) => item.status === 'running' || item.progress?.status === 'running');
    const entryReviewId = reviewIdFromEntries(session);
    const targetId = runningItem?.reviewId ?? entryReviewId;
    if (!targetId) return;
    if (runningItem) {
      setActiveProgress({
        reviewId: runningItem.reviewId,
        ...(runningItem.sessionId ? { sessionId: runningItem.sessionId } : {}),
        fileName: runningItem.fileName,
        configVersion: runningItem.configVersion,
        checklistLabel: runningItem.checklistLabel,
        documentPath: runningItem.documentPath,
        progress: runningItem.progress ?? null,
        status: runningItem.status === 'running' ? 'running' : runningItem.status,
      });
    }
    if (typeof api.contractGetReview === 'function') {
      void api.contractGetReview({ sessionId: runningItem?.sessionId ?? sessionId ?? '', reviewId: targetId }).then((raw) => {
        if (!mountedRef.current) return;
        const loaded = normalizeLoadedReview(raw, targetId);
        const status = loaded.status ?? loaded.progress?.status ?? (runningItem?.status ?? 'running');
        if (status === 'running' || status === 'completed' || status === 'partial' || status === 'cancelled' || status === 'failed') {
          setActiveProgress((prev) => ({
            reviewId: loaded.reviewId || targetId,
            ...(prev?.sessionId ? { sessionId: prev.sessionId } : {}),
            fileName: loaded.fileName ?? prev?.fileName ?? runningItem?.fileName ?? '合同审核',
            configVersion: loaded.result?.configVersion ?? prev?.configVersion ?? runningItem?.configVersion ?? null,
            checklistLabel: loaded.result?.input?.checklistLabel ?? prev?.checklistLabel ?? runningItem?.checklistLabel ?? '通用内置清单',
            documentPath: loaded.documentPath ?? prev?.documentPath ?? runningItem?.documentPath,
            progress: loaded.progress ?? prev?.progress ?? null,
            status,
          }));
        }
      }).catch(() => {});
    }
  }, [configLoaded, recentLoading, recent, session, api, sessionId, view]);

  // ── 进行中审核进度事件（真实频道 sparkii:event:contract-review-progress；挂载即订阅）─
  useEffect(() => {
    let off: (() => void) | undefined;
    try {
      off = api.on?.(CONTRACT_REVIEW_PROGRESS_EVENT, (payload) => {
        if (!mountedRef.current) return;
        const rec = payload && typeof payload === 'object' ? (payload as any) : {};
        const pid = rec.reviewId ?? rec.progress?.reviewId;
        const progressCandidate = rec.progress ?? rec;
        const current = activeRef.current;
        if (!current) {
          // 启动响应未返回/跨页恢复前到达的事件：先缓存，等 activeProgress 建立后补应用。
          if (typeof pid === 'string' && pid) {
            const loaded = normalizeLoadedReview({ progress: progressCandidate, reviewId: pid }, pid);
            if (loaded.progress) pendingProgressRef.current = { reviewId: pid, progress: loaded.progress };
          }
          return;
        }
        if (typeof pid === 'string' && pid && pid !== current.reviewId) return;
        const loaded = normalizeLoadedReview({ progress: progressCandidate, reviewId: current.reviewId }, current.reviewId);
        if (!loaded.progress) return;
        setActiveProgress((prev) => {
          if (!prev || prev.reviewId !== current.reviewId) return prev;
          return { ...prev, progress: loaded.progress, status: loaded.progress?.status ?? prev.status };
        });
      });
    } catch { /* noop */ }
    return () => {
      try { off?.(); } catch { /* noop */ }
    };
  }, [api]);

  // ── 进行中审核进度轮询（事件为主，1.5s 轮询兜底/跨页恢复）────────────
  const runningReviewId = activeProgress?.status === 'running' ? activeProgress.reviewId : null;
  useEffect(() => {
    const getReview = api.contractGetReview;
    if (!runningReviewId || typeof getReview !== 'function') return;
    let cancelled = false;
    const tick = async () => {
      if (pollBusyRef.current || cancelled) return;
      pollBusyRef.current = true;
      try {
        const raw = await getReview({ sessionId: activeProgress?.sessionId ?? sessionId ?? '', reviewId: runningReviewId });
        if (cancelled || !mountedRef.current) return;
        const loaded = normalizeLoadedReview(raw, runningReviewId);
        const nextStatus = (loaded.progress?.status ?? loaded.status ?? 'running') as ActiveProgressInfo['status'];
        setActiveProgress((prev) => {
          if (!prev || prev.reviewId !== runningReviewId) return prev;
          return {
            ...prev,
            progress: loaded.progress ?? prev.progress,
            status: nextStatus,
            fileName: loaded.fileName ?? prev.fileName,
            configVersion: loaded.result?.configVersion ?? prev.configVersion,
            checklistLabel: loaded.result?.input?.checklistLabel ?? prev.checklistLabel,
          };
        });
        if (loaded.result && view === 'result' && loadedReview?.reviewId === runningReviewId) {
          setLoadedReview((prev) => prev ? { ...prev, result: loaded.result, progress: loaded.progress } : prev);
          setDecisions((prev) => ({ ...prev, ...loaded.decisions }));
        }
      } catch {
        // 轮询失败不自动清除进度；下一次轮询/事件再试。
      } finally {
        pollBusyRef.current = false;
      }
    };
    const interval = setInterval(() => { void tick(); }, 1500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [runningReviewId, api, sessionId, activeProgress?.sessionId, view, loadedReview?.reviewId]);

  const noticeCandidate: ConfigNotice | null = useMemo(() => {
    if (actionError) return actionError;
    return deriveConfigNotice(configState);
  }, [actionError, configState]);
  const noticeKey = noticeCandidate
    ? `${noticeCandidate.testId}:${configState.lastError?.kind ?? ''}:${configState.lastError?.at ?? ''}:${configState.phase}:${actionError?.title ?? ''}:${configState.active?.configVersion ?? ''}`
    : '';
  const notice = noticeCandidate && dismissedKey !== noticeKey ? noticeCandidate : null;

  const closeNotice = () => {
    setDismissedKey(noticeKey);
    setActionError(null);
  };

  const refreshConfig = async (kind: 'refresh' | 'update' = 'refresh') => {
    if (configBusyRef.current) return;
    configBusyRef.current = true;
    setConfigBusy(kind);
    setActionError(null);
    try {
      let next: unknown;
      if (kind === 'update' && typeof api.contractConfigUpdateNow === 'function') {
        next = await api.contractConfigUpdateNow();
      } else if (typeof api.contractConfigRefresh === 'function') {
        next = await api.contractConfigRefresh({ forceAcl: true });
      } else if (typeof api.contractConfigState === 'function') {
        next = await api.contractConfigState();
      }
      if (!mountedRef.current) return;
      if (next) setConfigState(normalizeConfigState(next));
      setDismissedKey(null);
    } catch {
      if (!mountedRef.current) return;
      setActionError(errorMessageForConfigAction(kind));
      setDismissedKey(null);
    } finally {
      configBusyRef.current = false;
      if (mountedRef.current) setConfigBusy(null);
    }
  };

  const updateNow = () => { void refreshConfig('update'); };

  const loadAndShowReview = async (reviewId: string, fallbackItem?: ReviewListItem | null) => {
    setReviewLoading(true);
    setReviewLoadError(null);
    try {
      let loaded: LoadedReview;
      const requestSessionId = fallbackItem?.sessionId ?? sessionId ?? '';
      if (typeof api.contractGetReview === 'function' && !reviewId.startsWith('legacy:')) {
        const raw: any = await api.contractGetReview({ sessionId: requestSessionId, reviewId });
        if (raw && typeof raw === 'object' && raw.ok === false) {
          if (!mountedRef.current) return;
          setReviewLoadError(safeHumanMessage(raw.error?.message, '审核记录读取失败，请返回工作台重试'));
          setLoadedReview(null);
          setView('result');
          return;
        }
        loaded = normalizeLoadedReview(raw, reviewId);
      } else if (fallbackItem) {
        loaded = emptyReviewFromList(fallbackItem);
      } else {
        loaded = {
          reviewId,
          meta: null,
          result: null,
          progress: null,
          decisions: {},
        };
      }
      let loadedSessionId: string | undefined;
      if (fallbackItem?.sessionId) loadedSessionId = fallbackItem.sessionId;
      else if (sessionId) loadedSessionId = sessionId;
      else if (typeof loaded.meta?.sessionId === 'string' && loaded.meta.sessionId) loadedSessionId = loaded.meta.sessionId;
      loaded = {
        ...loaded,
        ...(loadedSessionId ? { sessionId: loadedSessionId } : {}),
      };
      if (!loaded.fileName && fallbackItem) loaded = { ...loaded, fileName: fallbackItem.fileName };
      if (!loaded.documentPath && fallbackItem?.documentPath) loaded = { ...loaded, documentPath: fallbackItem.documentPath };
      if (!mountedRef.current) return;
      const resultUnavailable = loaded.resultState === 'invalid' || loaded.resultState === 'missing';
      const status = resultUnavailable
        ? 'completed'
        : (loaded.status ?? loaded.progress?.status ?? fallbackItem?.status ?? 'completed');
      setLoadedReview(loaded);
      setDecisions(loaded.decisions);
      if (!resultUnavailable && (status === 'running' || status === 'cancelled' || status === 'failed')) {
        setActiveProgress({
          reviewId: loaded.reviewId || reviewId,
          ...(fallbackItem?.sessionId ? { sessionId: fallbackItem.sessionId } : {}),
          fileName: loaded.fileName ?? fallbackItem?.fileName ?? '合同审核',
          configVersion: loaded.result?.configVersion ?? fallbackItem?.configVersion ?? null,
          checklistLabel: loaded.result?.input?.checklistLabel ?? fallbackItem?.checklistLabel ?? '通用内置清单',
          documentPath: loaded.documentPath ?? fallbackItem?.documentPath,
          progress: loaded.progress ?? fallbackItem?.progress ?? null,
          status,
        });
        setView('progress');
      } else {
        setActiveProgress((prev) => (prev?.reviewId === reviewId ? { ...prev, status } : prev));
        setView('result');
      }
    } catch {
      if (!mountedRef.current) return;
      setReviewLoadError('审核记录读取失败，请返回工作台重试');
      setLoadedReview(null);
      setView('result');
    } finally {
      if (mountedRef.current) setReviewLoading(false);
    }
  };

  const openReview = (item: ReviewListItem) => {
    void loadAndShowReview(item.reviewId, item);
  };

  // 历史会话：从 session 自定义条目 / 最近列表恢复该 review（contractGetReview）。
  // 用 handled sessionId 跟踪（不是一次性 boolean）：切换不同历史会话仍会加载；离开 history 模式重置。
  const historyHandledRef = useRef<string | null>(null);
  useEffect(() => {
    if (props.mode !== 'history') {
      historyHandledRef.current = null;
      return;
    }
    const historyKey = sessionId ?? '__no_session__';
    if (historyHandledRef.current === historyKey) return;
    const entryReviewId = reviewIdFromEntries(session);
    if (entryReviewId) {
      historyHandledRef.current = historyKey;
      void loadAndShowReview(entryReviewId, null);
      return;
    }
    if (recentLoading || recent.length === 0) return;
    const match = recent.find((item) => item.sessionId && item.sessionId === sessionId);
    if (match) {
      historyHandledRef.current = historyKey;
      void loadAndShowReview(match.reviewId, match);
    }
  }, [props.mode, session, sessionId, recent, recentLoading]);

  const handleReviewStarted = (info: ActiveProgressInfo) => {
    // 只有真正要切到另一个会话（focusSession 进 history 模式）时才把目标会话标记为已处理，
    // 防止 BLOCK C 的历史恢复 effect 覆盖刚启动的进度页；同会话 live 起审不置位，避免永久跳过后续历史加载。
    if (info.sessionId && info.sessionId !== sessionId) {
      try {
        if (typeof actions.focusSession === 'function') {
          // 只有真正切成 history 模式成功后才抑制该会话的历史恢复；focusSession 抛错/旧宿主
          // 仅用 openSession 绑定时不置位，避免该会话以后首次 history 加载被误跳过。
          actions.focusSession(info.sessionId);
          historyHandledRef.current = info.sessionId;
        } else {
          actions.openSession(info.sessionId);
        }
      } catch { /* noop */ }
    }
    // 补应用在 startReview 响应返回前已到达的进度事件（避免丢第一帧）。
    const pending = pendingProgressRef.current;
    const merged = pending && pending.reviewId === info.reviewId
      ? { ...info, progress: pending.progress, status: pending.progress.status ?? info.status }
      : info;
    pendingProgressRef.current = null;
    setLoadedReview(null);
    setDecisions({});
    setReviewLoadError(null);
    setActiveProgress(merged);
    setView('progress');
  };

  const openActiveResult = () => {
    if (!activeProgress) return;
    const latest = activeProgress;
    setReviewLoading(true);
    setReviewLoadError(null);
    const activeSessionId = latest.sessionId ?? sessionId ?? '';
    const fetchReview = typeof api.contractGetReview === 'function'
      ? api.contractGetReview({ sessionId: activeSessionId, reviewId: latest.reviewId })
      : Promise.resolve(null);
    void fetchReview.then((raw) => {
      if (!mountedRef.current) return;
      let loaded: LoadedReview = raw
        ? normalizeLoadedReview(raw, latest.reviewId)
        : {
          reviewId: latest.reviewId,
          meta: { document: { fileName: latest.fileName, ...(latest.documentPath ? { path: latest.documentPath } : {}) } },
          result: null,
          progress: latest.progress,
          decisions: {},
          ...(latest.documentPath ? { documentPath: latest.documentPath } : {}),
          fileName: latest.fileName,
        } as LoadedReview;
      if (!loaded.fileName) loaded = { ...loaded, fileName: latest.fileName };
      const resolvedActiveSessionId = latest.sessionId ?? sessionId ?? (typeof loaded.meta?.sessionId === 'string' ? loaded.meta.sessionId : undefined);
      if (resolvedActiveSessionId) loaded = { ...loaded, sessionId: resolvedActiveSessionId };
      setLoadedReview(loaded);
      setDecisions(loaded.decisions);
      setView('result');
    }).catch(() => {
      if (!mountedRef.current) return;
      setReviewLoadError('审核结果读取失败，请稍后重试');
      setLoadedReview({
        reviewId: latest.reviewId,
        ...(latest.sessionId ? { sessionId: latest.sessionId } : {}),
        meta: null,
        result: null,
        progress: latest.progress,
        decisions: {},
        fileName: latest.fileName,
        ...(latest.documentPath ? { documentPath: latest.documentPath } : {}),
      });
      setView('result');
    }).finally(() => {
      if (mountedRef.current) setReviewLoading(false);
    });
  };

  const openLegacySession = (legacySessionId: string) => {
    const realId = legacySessionId.startsWith('legacy:') ? legacySessionId.slice('legacy:'.length) : legacySessionId;
    try {
      if (typeof actions.focusSession === 'function') actions.focusSession(realId);
      else actions.openSession(realId);
    } catch { /* noop */ }
  };

  const onDecisionSaved = (decision: ReviewDecision) => {
    setDecisions((prev) => ({ ...prev, [decision.reviewPointId]: decision }));
  };

  if (view === 'settings') {
    return (
      <ReadonlySettings
        api={api}
        configState={configState}
        notice={notice}
        noticeBusy={configBusy !== null}
        refreshBusy={configBusy === 'refresh'}
        updateBusy={configBusy === 'update'}
        isAdmin={isAdmin}
        onBack={() => { setView('workbench'); void loadRecent(); }}
        onRetryConfig={() => { void refreshConfig('refresh'); }}
        onRefresh={() => { void refreshConfig('refresh'); }}
        onUpdateNow={updateNow}
        onCloseNotice={closeNotice}
      />
    );
  }

  if (view === 'progress' && activeProgress) {
    return (
      <ProgressView
        api={api}
        sessionId={activeProgress.sessionId ?? sessionId}
        active={activeProgress}
        configState={configState}
        onBack={() => { setView('workbench'); void loadRecent(); }}
        onOpenResult={openActiveResult}
        onProgressChanged={(progress: ContractProgress) => {
          setActiveProgress((prev) => {
            if (!prev) return prev;
            const status = (progress.status ?? prev.status) as ActiveProgressInfo['status'];
            return { ...prev, progress, status };
          });
        }}
        onStatusChanged={(status) => {
          setActiveProgress((prev) => (prev ? { ...prev, status } : prev));
        }}
      />
    );
  }

  if (view === 'result') {
    if (reviewLoading && !loadedReview) {
      return (
        <div className="cr-page" data-testid="contract-result-loading" role="status">
          <div className="cr-card cr-card-pad"><span className="cr-spinner" /> 正在读取审核结果…</div>
        </div>
      );
    }
    if (reviewLoadError && !loadedReview) {
      return (
        <div className="cr-page" data-testid="contract-result-error">
          <div className="cr-card cr-card-pad cr-error-box" role="alert">
            <b>{reviewLoadError}</b>
            <div className="cr-row-actions">
              <button type="button" className="cr-btn" onClick={() => { setView('workbench'); setReviewLoadError(null); }}>返回工作台</button>
            </div>
          </div>
        </div>
      );
    }
    if (loadedReview) {
      const loadedSessionId = loadedReview.sessionId
        ?? (typeof loadedReview.meta?.sessionId === 'string' ? loadedReview.meta.sessionId : undefined)
        ?? sessionId;
      return (
        <ResultView
          api={api}
          actions={actions}
          sessionId={loadedSessionId}
          configState={configState}
          review={loadedReview}
          decisions={decisions}
          onDecisionSaved={onDecisionSaved}
          onBack={() => { setView('workbench'); void loadRecent(); }}
          onRestarted={handleReviewStarted}
        />
      );
    }
  }

  return (
    <WorkbenchHome
      api={api}
      sessionId={sessionId}
      actions={actions}
      configState={configState}
      notice={notice}
      noticeBusy={configBusy !== null}
      onRetryConfig={() => { void refreshConfig('refresh'); }}
      onCloseNotice={closeNotice}
      onUpdateNow={updateNow}
      updateBusy={configBusy === 'update'}
      onOpenSettings={() => { setView('settings'); setActionError(null); }}
      recent={recent}
      recentLoading={recentLoading}
      recentError={recentError}
      onRetryRecent={() => { void loadRecent(); }}
      onOpenReview={openReview}
      legacySessions={legacySessions}
      onOpenLegacySession={openLegacySession}
      activeProgress={activeProgress?.status === 'running' ? activeProgress : null}
      onResumeActive={() => { setView('progress'); }}
      onReviewStarted={handleReviewStarted}
    />
  );
}

export default ContractAgentSurface;
