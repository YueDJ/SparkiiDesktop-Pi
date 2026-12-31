import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Shell, type ScreenId, type ShellAgent, type ShellSession, type UpdateStatusSummary } from './shell/Shell.js';
import { UpdateDialog } from './shell/UpdateDialog.js';
import { DiagnosticsExportDialog } from './diagnostics/DiagnosticsExportDialog.js';
import { ErrorProvider, useErrors, type ErrorStoreAdapter, type RuntimePoolSummary, type DocumentParseSnapshot } from '@sparkii/ui';
import type { SparkiiApi, UpdateProgress, UpdateState } from './types/sparkii-api.js';
import { SettingsView, type SettingsPaneRequest } from './shell/SettingsView.js';
import { PlatformDisconnectDialog, PlatformLlmRecoveryToast, PlatformLlmStatusStrip } from './shell/PlatformLlmFeedback.js';
import { readSavedTheme, setTheme, type ThemeChoice } from './shell/theme.js';
import { ApprovalDrawer } from './trust/ApprovalDrawer.js';
import { ApprovalCenter } from './trust/ApprovalCenter.js';
import { isIndividualOnlyApproval } from './trust/present.js';
import { HighRiskApprovalDialog } from './trust/HighRiskApprovalDialog.js';
import { ApprovalInboxProvider, useApprovalInbox } from './trust/ApprovalInbox.js';
import { HomeView } from './platform/HomeView.js';
import { LoginGate, LoginGateLoading } from './platform/LoginGate.js';
import type { PlatformStatusView } from '../electron/preload/api-types.js';
import { clearProjectListCache, dropLegacyProjectListCache } from '../shared/bid-project/project-list-cache.js';
import { useAgentSurface } from './platform/surface-registry.js';
import { SurfaceBoundary } from './shell/error-boundary.js';
import { currentThemeName, diag } from './platform/surface-diagnostics.js';
import { createAuditExporter } from './audit/audit-export.js';
import {
  bindSession,
  clearCurrentSession,
  highlightedSessionId,
  isSession,
  openHistory,
  openNew,
  openPage,
  shellActive,
  withDerivedActive,
  type CurrentWork,
} from './platform/current-work.js';
import { useAgentSession } from './surface/use-agent-session.js';
import { clearSessionErrorDismissals } from './surface/session-error-dismissals.js';
import { isSessionContentEvent } from './surface/session-events.js';
import type { AgentSession, AgentSurfaceActions } from './surface/contract.js';

// project.json 名称缓存的保底重读间隔：会话没动过时不必每次目录刷新都读盘，
// 但“只改了项目名”的项目最多一分钟后也能跟上。
const PROJECT_NAME_CACHE_TTL_MS = 60_000;

// 会话显示名只在 session-display-name.ts 定义一次，这里再导出，保持
// `import { sessionDisplayName } from './App.js'` 的老调用点不变。
// 不这样做的话，自定义 surface 为了用同一个命名规则只能反向 import App.js，
// 形成 App → surface-registry → surface → App 的模块环。
import { sessionDisplayName } from './session-display-name.js';
export { sessionDisplayName };
export type { SessionDisplayNameInput } from './session-display-name.js';

// 会话内容事件（首条消息落盘 / 一轮处理收尾）的判据住在 surface/session-events.ts：
// 侧栏与标书写作的对话记录必须用同一套，否则一边刷新、一边停在旧标题上。
// 仅用于“首次构建 / 新出现会话”的默认排序：
// 置顶会话固定在最前，其余未手动排序的(含新会话)按时间最新在前，手动拖拽的按自定义顺序在后。
// 之后的顺序完全由 sessions 数组本身决定（数组即真相源）。
export function orderSessions(sessions: ShellSession[]): ShellSession[] {
  const vis = sessions.filter((s) => !s.archived);
  const arch = sessions.filter((s) => s.archived);
  const byDefault = (a: ShellSession, b: ShellSession) => {
    const aManual = a.sortOrder != null;
    const bManual = b.sortOrder != null;
    if (aManual !== bManual) return aManual ? 1 : -1;
    if (aManual && bManual) return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  };
  const pinned = vis.filter((s) => s.pinned).sort(byDefault);
  const unpinned = vis.filter((s) => !s.pinned).sort(byDefault);
  return [...pinned, ...unpinned, ...arch];
}

// 稳定地把置顶会话挪到最前（保持各组内相对顺序），用于刷新/拖拽后维持“sticky 置顶”。
function stickyOrder(sessions: ShellSession[]): ShellSession[] {
  const arch = sessions.filter((s) => s.archived);
  const vis = sessions.filter((s) => !s.archived);
  return [...vis.filter((s) => s.pinned), ...vis.filter((s) => !s.pinned), ...arch];
}

export function mapRuntimePool(raw: any, pendingApprovals: any[]): RuntimePoolSummary {
  const pendingSessionIds = new Set(pendingApprovals.map((p: any) => p.sessionId));
  return {
    active: Number(raw?.active ?? 0),
    queued: Number(raw?.queued ?? 0),
    maxAgents: Number(raw?.maxAgents ?? 4),
    sessions: (raw?.slots ?? []).map((s: any) => ({
      sessionId: s.sessionId,
      profileId: s.profileId,
      profileName: s.profileName || s.profileId,
      label: s.label || '新会话',
      status: pendingSessionIds.has(s.sessionId)
        ? 'waiting-approval'
        : s.status === 'streaming' || s.status === 'starting'
          ? 'running'
          : 'idle',
    })),
    queue: (raw?.queue ?? []).map((q: any) => ({
      queueId: q.queueId,
      profileId: q.profileId,
      profileName: q.profileName || q.profileId,
      label: q.label || '新会话',
      position: q.position,
    })),
  };
}

/**
 * 状态栏更新 pill 的最小映射（§7.5）：只在 available / downloading / readyToInstall 出内容，
 * 其余阶段返回 null ⇒ StatusBar 完全不渲染，不抢焦点、不弹模态。
 * 文案里的版本号只来自已验签清单（Main 侧 state），绝不自己拼 URL 或加载远程内容。
 */
export function mapUpdateSummary(state: unknown): UpdateStatusSummary | null {
  const s = state as {
    phase?: string; percent?: number | null; version?: string | null;
    progress?: { percent?: number | null } | null;
    remote?: { version?: string } | null;
    local?: { version?: string } | null;
    choiceRequired?: boolean;
  } | null;
  if (!s || typeof s.phase !== 'string') return null;
  if (s.phase === 'available') {
    return {
      phase: 'available',
      percent: null,
      label: s.choiceRequired === true ? '有 2 个可选版本' : '有新版',
      version: s.remote?.version ?? s.version ?? null,
    };
  }
  if (s.phase === 'downloading') {
    const pct = Number(s.progress?.percent ?? s.percent ?? 0);
    return {
      phase: 'downloading',
      percent: Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : 0,
      label: '下载中',
      version: s.remote?.version ?? s.version ?? null,
    };
  }
  if (s.phase === 'readyToInstall') {
    return {
      phase: 'readyToInstall',
      percent: null,
      label: '已下载完，可以安装',
      version: s.local?.version ?? s.version ?? null,
    };
  }
  return null;
}

function makeErrorStore(api: SparkiiApi): ErrorStoreAdapter {
  return {
    loadPage: async (opts?: { limit?: number; cursor?: number | string; offset?: number }) => {
      if (typeof api.listErrorsPage === 'function') {
        const page = await api.listErrorsPage(opts);
        return { ...page, nextOffset: typeof page.nextOffset === 'number' ? page.nextOffset : page.items.length };
      }
      return { items: [], totalGroups: 0, unreadGroups: 0, hasMore: false, nextOffset: 0 };
    },
    append: (rec) => api.appendError(rec),
    clearOne: (id) => api.clearError(id).then(() => {}),
    clearAll: () => api.clearErrors().then(() => {}),
    markAllRead: () => api.markAllErrorsRead().then(() => {}),
    subscribe: (handler) => typeof api.on === 'function' ? api.on('error-updated', (record) => handler(record as never)) : () => {},
  };
}

export function App() {
  const api = window.sparkii;
  const store = useMemo(() => makeErrorStore(api), [api]);
  return (
    <ErrorProvider store={store}>
      <ApprovalInboxProvider api={api}>
        <AppShell />
      </ApprovalInboxProvider>
    </ErrorProvider>
  );
}

/** One frame per agent. Only the current session's agent receives a sessionId; the others
 *  stay unbound. The surface renders only while this agent is the current work. */
function AgentFrame(props: {
  agent: ShellAgent;
  active: boolean;
  draft: boolean;
  sessionId: string | null;
  mode: 'live' | 'history';
  buildActions: (agentId: string, session: AgentSession) => AgentSurfaceActions;
  onSurfaceError?: (message: string, agentId: string) => void;
  title?: string;
}) {
  const { agent, active, draft, sessionId, mode, buildActions, title } = props;
  const session = useAgentSession(agent.id, sessionId, mode);
  // 切会话后新快照到达前，上一会话的 entries 仍留在 hook 里；绝不能喂给新 sessionId 的
  // surface（否则标题 effect 会拿上一条会话的文字给新会话写 session_info）。
  const surfaceSession = sessionId && session.loadedSessionId !== sessionId
    ? { ...session, entries: [], streaming: false, status: 'idle' as const, result: undefined, loading: true, meta: { currentStep: null } }
    : session;
  const { Surface } = useAgentSurface(agent.id);
  // 表面只在 active 时挂载：这一对日志就是「切智能体」的挂载/卸载时间线。
  // 带主题快照，白屏发生时能直接判断是不是刚切过外观。
  useEffect(() => {
    if (!active) return undefined;
    diag('surface-activate', { agentId: agent.id, sessionId, theme: currentThemeName(), surfaceType: agent.surfaceType });
    return () => diag('surface-deactivate', { agentId: agent.id, sessionId });
  }, [active, agent.id, agent.surfaceType, sessionId]);
  if (!Surface) return null;
  return (
    <div style={{ display: active ? 'block' : 'none', height: active ? '100%' : 'auto' }}>
      {active && (
        <SurfaceBoundary
          agentId={agent.id}
          resetKey={sessionId ?? 'draft'}
          onError={props.onSurfaceError}
        >
            {session.error && (
              <div
                className="ui-session-load-error"
                role="alert"
                data-testid="session-load-error"
                style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '0 0 8px', padding: '6px 10px', border: '1px solid var(--color-riskBorder)', borderRadius: 'var(--radius-control)', color: 'var(--color-risk)', background: 'var(--color-riskBg)' }}
              >
                <span>会话读取失败：{session.error}</span>
                <button type="button" className="ui-btn ui-btn--sm" onClick={() => session.retry?.()}>重试</button>
              </div>
            )}
            <Surface
              agent={agent}
              sessionId={sessionId}
              mode={mode}
              session={surfaceSession}
              actions={buildActions(agent.id, surfaceSession)}
              title={title}
              draft={draft}
              active
            />
        </SurfaceBoundary>
      )}
    </div>
  );
}

function AppShell() {
  const api = window.sparkii;
  const { reportError } = useErrors();
  const [diagnosticsDialog, setDiagnosticsDialog] = useState<{ open: boolean; initialProblemCode?: string }>({ open: false });
  const [notificationsSignal, setNotificationsSignal] = useState(0);
  const openDiagnosticsExport = useCallback((opts?: { problemCode?: string }) => {
    setDiagnosticsDialog({ open: true, ...(opts?.problemCode ? { initialProblemCode: opts.problemCode } : {}) });
  }, []);
  // 会话删除/隐私擦除时清 renderer 本地错误条关闭记录（即使当前未挂载聊天 surface）。
  useEffect(() => {
    if (typeof api?.on !== 'function') return undefined;
    return api.on('session-deleted', (payload) => {
      const rec = payload && typeof payload === 'object' ? payload as { sessionId?: unknown } : {};
      if (typeof rec.sessionId === 'string' && rec.sessionId) clearSessionErrorDismissals(rec.sessionId);
    });
  }, [api]);
  const [userName, setUserName] = useState('');
  // 平台登录门：本机状态先读、网络探测在 Main 后台跑（启动路径不 await 网络）。
  const [platformStatus, setPlatformStatus] = useState<PlatformStatusView | null>(null);
  const [platformGateOpen, setPlatformGateOpen] = useState(false);
  const [platformGateDismissed, setPlatformGateDismissed] = useState(false);
  const [platformChecked, setPlatformChecked] = useState(false);
  const [appVersion, setAppVersion] = useState('');
  // 平台模型 D 态：同一断连事件只弹一次，关闭后只留状态条 + 手动入口。
  const [dismissedDisconnectId, setDismissedDisconnectId] = useState<number | null>(null);
  const [platformLlmBusy, setPlatformLlmBusy] = useState(false);
  const [recoveryToast, setRecoveryToast] = useState(false);
  const recoveryBaseline = useRef<{ seen: boolean; seq: number | undefined }>({ seen: false, seq: undefined });
  useEffect(() => {
    if (!platformStatus) return;
    const seq = platformStatus.platformLlm?.recoverySeq;
    if (!recoveryBaseline.current.seen) {
      recoveryBaseline.current = { seen: true, seq };
      return;
    }
    if (seq !== undefined && seq !== recoveryBaseline.current.seq) {
      recoveryBaseline.current = { seen: true, seq };
      setRecoveryToast(true);
    }
  }, [platformStatus]);
  useEffect(() => {
    let cancelled = false;
    // 单测 / 旧 preload 没有平台通道时按「未登录但不出门」渲染，不上登录门。
    const status = (api as { platformStatus?: () => Promise<PlatformStatusView> }).platformStatus;
    if (typeof status !== 'function') {
      setPlatformChecked(true);
    } else {
      void status().then((value) => { if (!cancelled) setPlatformStatus(value); })
        .catch(() => undefined)
        .finally(() => { if (!cancelled) setPlatformChecked(true); });
    }
    const version = (api as { getAppVersion?: () => Promise<string> }).getAppVersion;
    if (typeof version === 'function') {
      void version().then((value) => { if (!cancelled) setAppVersion(value); }).catch(() => undefined);
    }
    dropLegacyProjectListCache();
    const off = typeof api.on === 'function'
      ? api.on('platform-status', (payload) => {
        const next = payload as PlatformStatusView;
        if (!cancelled) setPlatformStatus(next);
        if (next?.state === 'loggedOut' || next?.state === 'revoked') clearProjectListCache();
      })
      : undefined;
    const offRadarCache = typeof api.on === 'function'
      ? api.on('radar-cache-changed', (payload) => {
        const reason = (payload as { reason?: unknown } | null)?.reason;
        if (reason === 'account-changed') clearProjectListCache();
      })
      : undefined;
    return () => { cancelled = true; off?.(); offRadarCache?.(); };
  }, [api]);
  const dismissPlatformGate = useCallback(() => {
    setPlatformGateDismissed(true);
    setPlatformGateOpen(false);
    const dismiss = (api as { platformDismiss?: () => Promise<unknown> }).platformDismiss;
    if (typeof dismiss === 'function') void dismiss.call(api).catch(() => undefined);
  }, [api]);
  const openPlatformLogin = useCallback(() => {
    setPlatformGateDismissed(false);
    setPlatformGateOpen(true);
  }, []);
  /**
   * 抽屉「退出登录」：一次调用两件事——撤销服务端会话（清票）与清掉平台托管标记。
   * 退出后要停在原地（抽屉不关、就地变未登录视图），所以成功后把整页登录门压住：
   * 否则 `state` 变 `loggedOut` 会立刻让 LoginGate 盖掉刚才那次点击的结果。
   * 出口仍在抽屉里——点那里的「登录」会走 openPlatformLogin 重新开门。
   */
  const logoutPlatform = useCallback(async () => {
    const logout = (api as { platformLogout?: (input?: { clearManaged?: boolean }) => Promise<{ ok: boolean; error?: string }> }).platformLogout;
    if (typeof logout !== 'function') return { ok: false, error: 'PLATFORM_LOGOUT_UNAVAILABLE' };
    const result = await logout.call(api, { clearManaged: true });
    if (result?.ok) {
      setPlatformGateDismissed(true);
      // 事件（platform-status）是主通路；这里再拉一次，保证丢一次事件也不会停在登录态。
      const status = (api as { platformStatus?: () => Promise<PlatformStatusView> }).platformStatus;
      if (typeof status === 'function') {
        void status().then((value) => setPlatformStatus(value)).catch(() => undefined);
      }
    }
    return { ok: result?.ok === true, ...(result?.error ? { error: result.error } : {}) };
  }, [api]);
  // 主题的唯一状态：抽屉三档控件与设置页外观 pane 都读它、写它，存储仍是 localStorage['sparkii-theme']。
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readSavedTheme());
  const changeTheme = useCallback((choice: ThemeChoice) => {
    setTheme(choice);
    setThemeChoice(choice);
  }, []);
  const [current, setCurrent] = useState<CurrentWork>(() => openPage('home'));
  const [roles, setRoles] = useState<string[]>([]);
  const [agents, setAgents] = useState<ShellAgent[]>([]);
  // 目录读取失败要单独可重试，不能和“本机身份”串成一条链，更不能伪装成“没有安装智能体”。
  const [agentsError, setAgentsError] = useState<string | null>(null);
  // surface 抛错时写进错误中心：白屏的现场证据必须能在「通知」里回看，而不是只在 console。
  const reportSurfaceError = useCallback((message: string, agentId: string) => {
    const name = agents.find((agent) => agent.id === agentId)?.name ?? agentId;
    reportError(message, { source: name, component: 'ui', errorCode: 'AGENT_ERROR' });
  }, [agents, reportError]);
  const [sessions, setSessions] = useState<Record<string, ShellSession[]>>({});
  // 会话目录是否已首次返回：首页靠它区分「加载中」与「确实没有会话」。
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [drawerDismissed, setDrawerDismissed] = useState(false);
  const [approvalPopupPaused, setApprovalPopupPaused] = useState(false);
  const { proposals, claimed, onDecided } = useApprovalInbox();
  const [runtimePool, setRuntimePool] = useState<RuntimePoolSummary>({
    active: 0,
    queued: 0,
    maxAgents: 4,
    sessions: [],
    queue: [],
  });
  const [documentParse, setDocumentParse] = useState<DocumentParseSnapshot>({ status: 'stopped', waiting: [] });
  // 会话目录需要重取的信号（每次自增）。只在收到会话内容事件时变，见 isSessionContentEvent()。
  const [sessionListDirty, setSessionListDirty] = useState(0);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const updateSummary = useMemo(() => mapUpdateSummary(updateState), [updateState]);
  /**
   * 设置页的落点请求：`{ pane, nonce }`。nonce 每次自增，所以「人已经在设置里」时再请求
   * （命令面板的审计、状态栏更新 pill）也会生效，连点同一个 pane 也算新请求。
   * 首次进入设置时它同时充当 initialPane（见 `<SettingsView>` 的调用处）。
   */
  const [settingsPane, setSettingsPane] = useState<SettingsPaneRequest | undefined>(undefined);
  // 审计数据的版本号：审批决定后自增，正停在 设置 → 审计 时也要看到新记录。
  const [auditRevision, setAuditRevision] = useState(0);
  // 首页「查看全部」只是把焦点交回左栏会话搜索（不新造页面），用自增信号驱动 Shell。
  const [railSearchSignal, setRailSearchSignal] = useState(0);
  // 本地尚未被后端确认的会话状态（名称 / 最近活动时间 / 所属智能体）。
  // 新会话、重命名、正在运行的会话在刷新时用这份覆盖值穿透滞后的后端快照，
  // 一旦后端确认(名称与时间一致/会话出现)即清除，避免多个各自为政的缓存。
  const sessionOverridesRef = useRef<Map<string, { name?: string; updatedAt?: number; agentId?: string }>>(new Map());
  // project.json 的名称按工作区缓存：启动时的全量目录只读一次盘，之后的刷新只要
  // 该工作区的会话没动过（mtime 代理）就不重读；TTL 兜住"只改了项目名"的情况。
  const projectNameCacheRef = useRef<Map<string, { stamp: number; at: number; name?: string }>>(new Map());
  // 启动只拉一次全量会话目录（不按智能体数量各拉一次）。
  const catalogRefreshedRef = useRef(false);
  const currentRef = useRef<CurrentWork>(current);
  const commitCurrent = (next: CurrentWork) => {
    currentRef.current = next;
    setCurrent(next);
  };
  const stampSessionOwner = (sessionId: string, agentId: string) => {
    const prev = sessionOverridesRef.current.get(sessionId) ?? {};
    sessionOverridesRef.current.set(sessionId, { ...prev, agentId, updatedAt: Date.now() });
  };
  const bindCurrentSession = (agentId: string, sessionId: string) => {
    stampSessionOwner(sessionId, agentId);
    const work = currentRef.current;
    if (isSession(work) && work.agentId === agentId) commitCurrent(bindSession(work, sessionId));
  };
  const currentSessionId = (agentId: string) => {
    const work = currentRef.current;
    return isSession(work) && work.agentId === agentId ? work.sessionId : null;
  };
  const surfaceTypeOf = (agentId: string) => agents.find((agent) => agent.id === agentId)?.surfaceType;

  const unclaimedRoutine = useMemo(
    () => [...proposals.values()].filter((p) => p.risk !== 'high-risk' && !isIndividualOnlyApproval(p) && !claimed.has(p.id)),
    [proposals, claimed],
  );
  const unclaimedIndividual = useMemo(
    () => [...proposals.values()].filter((p) => p.risk !== 'high-risk' && isIndividualOnlyApproval(p) && !claimed.has(p.id)),
    [proposals, claimed],
  );
  const pendingList = useMemo(() => [...proposals.values()], [proposals]);

  // 审批决定（允许 / 拒绝 / 超时）后审计数据会变：把版本号推给审计 pane。
  // 这是事件驱动的自增，不是轮询；没开设置页时只是多一个数字，不拉任何数据。
  useEffect(() => onDecided(() => setAuditRevision((v) => v + 1)), [onDecided]);

  // Main emits the result only to the invoking window, so every caller of the
  // generic API navigates without a surface-local DOM event convention.
  useEffect(() => api.on('agent-context-opened', (payload: unknown) => {
    const result = payload as { ok?: unknown; agentId?: unknown; sessionId?: unknown } | null;
    if (!result || result.ok !== true || typeof result.agentId !== 'string' || typeof result.sessionId !== 'string') return;
    stampSessionOwner(result.sessionId, result.agentId);
    commitCurrent(openHistory(result.agentId, result.sessionId, surfaceTypeOf(result.agentId)));
    refreshSessions(result.agentId);
  }), [api, agents, reportError]);


  useEffect(() => api.on('chat-event', (p: any) => {
    if (p?.sessionId) {
      const ov = sessionOverridesRef.current.get(p.sessionId);
      if (ov) ov.updatedAt = Date.now();
    }
    // 内容事件 = 磁盘上的会话长出了新东西。通知目录重取（防抖在下面的 effect 里），
    // 侧栏那个「聊过天但看起来没聊过」的空行才不会一直停在 `(no messages)`。
    if (p?.sessionId && isSessionContentEvent(p)) {
      setSessionListDirty((n) => n + 1);
    }
    // 主进程已经把这条写进 errors.db 并给了 id；用同一个 id 上报，错误中心只会有一行。
    if (p?.type === 'runtime_error' && typeof p?.errorId === 'string') {
      reportError(typeof p?.message === 'string' ? p.message : '运行时错误', {
        source: typeof p?.source === 'string' ? p.source : undefined,
        id: p.errorId,
      });
    }
    if (p?.type === 'session_title' && p?.sessionId) {
      const title = String(p.title ?? '');
      const prevOv = sessionOverridesRef.current.get(p.sessionId) ?? {};
      sessionOverridesRef.current.set(p.sessionId, { ...prevOv, name: title, updatedAt: Date.now() });
      setSessions((prev) => {
        const next = { ...prev };
        let found = false;
        for (const k of Object.keys(next)) {
          if (next[k].some((s) => s.id === p.sessionId)) {
            found = true;
            next[k] = next[k].map((s) => (s.id === p.sessionId ? { ...s, name: title } : s));
          }
        }
        if (!found) {
          const work = currentRef.current;
          const owner =
            sessionOverridesRef.current.get(p.sessionId)?.agentId
            ?? (isSession(work) && work.sessionId === p.sessionId ? work.agentId : undefined);
          if (owner) {
            const list = next[owner] ?? [];
            const pinned = list.filter((s) => s.pinned);
            const unpinned = list.filter((s) => !s.pinned && !s.archived);
            const arch = list.filter((s) => s.archived);
            const sessionItem: ShellSession = { id: p.sessionId, name: title, state: '', updatedAt: Date.now() };
            next[owner] = [...pinned, sessionItem, ...unpinned, ...arch];
          }
        }
        return next;
      });
    }
  }), [api, reportError]);
  useEffect(() => {
    const off = api.on('runtime-pool', (p: any) => setRuntimePool(mapRuntimePool(p, pendingList)));
    api.getRuntimePool?.().then((p: any) => setRuntimePool(mapRuntimePool(p, pendingList))).catch(() => {});
    return off;
  }, [api, pendingList]);
  // 状态栏更新徽标：订阅 Main 推来的 update-state / update-progress，并在挂载时取一次初值。
  useEffect(() => {
    const onState = (p: unknown) => {
      setUpdateState(p && typeof p === 'object' ? p as UpdateState : null);
    };
    const onProgress = (p: unknown) => {
      if (!p || typeof p !== 'object') return;
      setUpdateState((prev) => (prev ? { ...prev, progress: p as UpdateProgress } : prev));
    };
    const off = api.on?.('update-state', onState);
    const offProgress = api.on?.('update-progress', onProgress);
    const pending = api.getUpdateState?.();
    if (pending) {
      pending.then((s: any) => onState(s)).catch(() => {});
    }
    return () => {
      if (typeof off === 'function') off();
      if (typeof offProgress === 'function') offProgress();
    };
  }, [api]);
  useEffect(() => {
    const off = api.on?.('document-parse', (p: any) => {
      if (p && typeof p === 'object') setDocumentParse(p as DocumentParseSnapshot);
    });
    const pending = api.getDocumentParse?.();
    if (pending) {
      pending.then((p: any) => {
        if (p && typeof p === 'object') setDocumentParse(p as DocumentParseSnapshot);
      }).catch(() => {});
    }
    return () => { off?.(); };
  }, [api]);

  const loadAgents = useCallback(() => {
    setAgentsError(null);
    const pending = api.listAgents?.();
    if (!pending?.then) return;
    pending.then((list: Array<{ id: string; name: string; surfaceType?: string; projectScoped?: boolean; knowledge?: ShellAgent['knowledge'] }>) => {
      if (!Array.isArray(list) || !list.length) return;
      setAgents(list.map((a) => ({
        id: a.id,
        name: a.name,
        status: 'idle' as const,
        surfaceType: a.surfaceType,
        projectScoped: a.projectScoped,
        knowledge: a.knowledge,
      })));
    }).catch((e: any) => {
      setAgentsError(String(e?.message ?? e ?? '智能体目录读取失败'));
    });
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    // 身份与目录并行、各自独立 catch：身份失败只影响姓名/角色。
    api.getLocalSubject().then((subject) => {
      if (cancelled) return;
      setUserName(subject.userId);
      setRoles(subject.roles ?? []);
    }).catch(() => {
      // 本地主体初始化失败时仍保留默认壳，不阻塞目录。
    });
    loadAgents();
    return () => { cancelled = true; };
  }, [api, loadAgents]);

  const downloadText = (filename: string, text: string) => {
    const blob = new Blob([text], { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportAudit = createAuditExporter(downloadText);

  const refreshSessions = (agentId?: string) => {
    // 目录只更新元数据 / 补行 / 删行，不写 active。高亮在传给 Shell 前从 current 派生。
    // includeEmpty：工作区绑定的自定义智能体（如标书写作）在首条消息落盘前
    // 就已经是一个真实的、用户可见的项目会话；空会话对 chat 类智能体仍不可见。
    // 传 agentId 时主进程只回该 profile 的行（+ 尚未认领的孤儿行），单智能体操作
    // 不再付全量目录的代价；启动时传 undefined 一次拿全。
    const listing = api.listChatSessions?.(agentId, { includeEmpty: true });
    // 没有目录 API 或目录读取失败时，也把首页从骨架切到真实的空态，不永远加载中。
    if (!listing) {
      setSessionsLoaded(true);
      return;
    }
    listing.then(async (list: any[]) => {
      setSessionsLoaded(true);
      const customAgents = new Set(
        agents.filter((a) => a.surfaceType === 'custom').map((a) => a.id),
      );
      const projectAgents = new Set(
        agents.filter((a) => a.projectScoped).map((a) => a.id),
      );
      const fetchedById: Record<string, ShellSession & { profileId: string; empty?: boolean }> = {};
      const fetchedByProfile: Record<string, Array<ShellSession & { profileId: string; empty?: boolean }>> = {};
      // Group labels come from project.json.name via the same fenced P1 read
      // path used by the surface — never from a bare filesystem path. Cached
      // per workspace so a multi-session project is only read once per refresh.
      const workspaceNames = new Map<string, string | undefined>();
      // 每个工作区在本次目录里的最新活跃时间，用作名称缓存的失效戳。
      const workspaceStamps = new Map<string, number>();
      for (const s of list ?? []) {
        if (!s.workspacePath) continue;
        const key = String(s.workspacePath);
        workspaceStamps.set(key, Math.max(workspaceStamps.get(key) ?? 0, Number(s.updatedAt) || 0));
      }
      const work = currentRef.current;
      for (const s of list ?? []) {
        let profileId = s.profileId ?? sessionOverridesRef.current.get(s.id)?.agentId ?? '';
        if (!profileId && isSession(work) && work.sessionId === s.id) profileId = work.agentId;
        // 空会话只对 custom（工作区绑定）智能体可见：chat 类保持"空草稿不进历史"。
        if (s.empty && !customAgents.has(profileId)) continue;
        const diskName = sessionDisplayName({
          title: s.title,
          firstMessage: s.firstMessage,
          updatedAt: s.updatedAt,
          empty: s.empty === true,
        });
        const override = sessionOverridesRef.current.get(s.id);
        const name = override?.name ?? diskName;
        if (override && diskName === override.name) sessionOverridesRef.current.delete(s.id);
        let workspaceName: string | undefined;
        if (projectAgents.has(profileId) && s.workspacePath) {
          const key = String(s.workspacePath);
          if (!workspaceNames.has(key)) {
            const stamp = workspaceStamps.get(key) ?? 0;
            const cached = projectNameCacheRef.current.get(key);
            const stale = !cached || stamp > cached.stamp || Date.now() - cached.at > PROJECT_NAME_CACHE_TTL_MS;
            if (stale) {
              let nameFromProject: string | undefined;
              try {
                const read = await api.workspaceRead?.({ sessionId: s.id, path: 'project.json' });
                if (read?.ok && typeof read.content === 'string') {
                  const parsed = JSON.parse(read.content) as { name?: unknown };
                  if (typeof parsed?.name === 'string' && parsed.name.trim()) nameFromProject = parsed.name.trim();
                }
              } catch { /* keep the display-name fallback */ }
              projectNameCacheRef.current.set(key, { stamp, at: Date.now(), name: nameFromProject });
            }
            workspaceNames.set(key, projectNameCacheRef.current.get(key)?.name);
          }
          workspaceName = workspaceNames.get(key);
        }
        const item: ShellSession & { profileId: string; empty?: boolean } = {
          id: s.id,
          name,
          workspacePath: s.workspacePath ? String(s.workspacePath) : undefined,
          workspaceName,
          state: '',
          pinned: s.pinned ?? false,
          archived: s.archived ?? false,
          empty: s.empty === true,
          updatedAt: Math.max(Number(s.updatedAt) || 0, override?.updatedAt ?? 0),
          sortOrder: s.sortOrder ?? null,
          profileId,
        };
        fetchedById[s.id] = item;
        (fetchedByProfile[profileId] ??= []).push(item);
      }
      setSessions((prev) => {
        if (agentId) {
          // 按智能体刷新只替换那一桶：响应里本来就只有这个 profile 的行，
          // 其它智能体的行没被覆盖，不能因为不在响应里就被当成已删除。
          const kept: ShellSession[] = [];
          const placed = new Set<string>();
          for (const s of prev[agentId] ?? []) {
            const f = fetchedById[s.id];
            if (f) {
              const { profileId: _pid, ...meta } = f;
              kept.push({ ...s, ...meta });
              placed.add(s.id);
            } else if (sessionOverridesRef.current.has(s.id)) {
              kept.push(s);
              placed.add(s.id);
            }
          }
          const fresh = (fetchedByProfile[agentId] ?? []).filter((f) => !placed.has(f.id));
          const mapped = fresh.map(({ profileId: _pid, ...meta }) => meta);
          const next = { ...prev };
          const rows = stickyOrder([...orderSessions(mapped), ...kept]);
          if (rows.length) next[agentId] = rows;
          else delete next[agentId];
          return next;
        }
        const next: Record<string, ShellSession[]> = {};
        const placed = new Set<string>();

        for (const [profileId, rows] of Object.entries(prev)) {
          const kept: ShellSession[] = [];
          for (const s of rows) {
            const f = fetchedById[s.id];
            if (f) {
              const { profileId: _pid, ...meta } = f;
              kept.push({ ...s, ...meta });
              placed.add(s.id);
            } else if (sessionOverridesRef.current.has(s.id)) {
              kept.push(s);
              placed.add(s.id);
            }
          }
          if (kept.length) next[profileId] = kept;
        }

        for (const [profileId, rows] of Object.entries(fetchedByProfile)) {
          const fresh = rows.filter((f) => !placed.has(f.id));
          if (fresh.length) {
            const mapped = fresh.map(({ profileId: _pid, ...meta }) => meta);
            next[profileId] = [...orderSessions(mapped), ...(next[profileId] ?? [])];
            for (const f of fresh) placed.add(f.id);
          }
        }

        for (const profileId of Object.keys(next)) if (!next[profileId].length) delete next[profileId];
        for (const profileId of Object.keys(next)) next[profileId] = stickyOrder(next[profileId]);
        return next;
      });
    }).catch(() => setSessionsLoaded(true));
  };

  // 会话内容一变（首条消息落盘 / 一轮结束）就重取目录：标题、首条消息、活跃时间、
  // 排序全在 listChatSessions 里，事件到了不重取就会停住旧快照。300ms 防抖把一轮对话
  // 里的多个事件合并成一次读盘，不轮询。
  useEffect(() => {
    if (!sessionListDirty) return;
    if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
    sessionRefreshTimerRef.current = setTimeout(() => {
      sessionRefreshTimerRef.current = null;
      refreshSessions();
    }, 300);
  }, [sessionListDirty]);

  useEffect(() => () => {
    if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
  }, []);

  const onNewSession = (agentId: string) => {
    commitCurrent(openNew(agentId));
  };

  const onOpenSession = (agentId: string, sessionId: string) => {
    commitCurrent(openHistory(agentId, sessionId, surfaceTypeOf(agentId)));
    refreshSessions(agentId);
  };

  const onRenameSession = (agentId: string, sessionId: string, title: string) => {
    const prevOverride = sessionOverridesRef.current.get(sessionId) ?? {};
    sessionOverridesRef.current.set(sessionId, { ...prevOverride, name: title });
    setSessions((prev) => {
      const list = prev[agentId] ?? [];
      return { ...prev, [agentId]: list.map((s) => (s.id === sessionId ? { ...s, name: title } : s)) };
    });
    api.setChatTitle?.(sessionId, title, 'user')?.then(() => refreshSessions(agentId));
  };

  const onDeleteSession = (agentId: string, sessionId: string) => {
    const job = api.deleteChatSession?.(sessionId);
    if (!job?.then) return;
    job.then(() => {
      // 主进程确实删掉了才动本地状态：失败时假名字、行、当前会话都原样留着。
      sessionOverridesRef.current.delete(sessionId);
      const work = currentRef.current;
      if (isSession(work) && work.sessionId === sessionId) commitCurrent(clearCurrentSession(work));
      refreshSessions(agentId);
    }).catch((e: any) => {
      reportError(`删除会话失败：${String(e?.message ?? e)}`, {
        source: agents.find((a) => a.id === agentId)?.name ?? agentId,
      });
    });
  };

  const onPinSession = (agentId: string, sessionId: string, pinned: boolean) => {
    const cur = sessions[agentId] ?? [];
    const session = cur.find((s) => s.id === sessionId);
    if (!session) return;
    const others = cur.filter((s) => s.id !== sessionId);
    const othersPinned = others.filter((s) => s.pinned);
    const othersUnpinned = others.filter((s) => !s.pinned && !s.archived);
    const arch = others.filter((s) => s.archived);
    // 置顶 → 移到置顶块最前；取消置顶 → 移到未置顶块最前
    const next = pinned
      ? [{ ...session, pinned: true }, ...othersPinned, ...othersUnpinned, ...arch]
      : [...othersPinned, { ...session, pinned: false }, ...othersUnpinned, ...arch];
    const visCount = next.filter((s) => !s.archived).length;
    const renumbered = next.map((s, i) => ({ ...s, sortOrder: i < visCount ? i : s.sortOrder }));
    setSessions((prev) => ({ ...prev, [agentId]: renumbered }));
    next.filter((s) => !s.archived).forEach((s, i) => api.setSessionOrder?.(s.id, i, agentId));
    api.setSessionPinned?.(sessionId, pinned, agentId);
  };

  const onArchiveSession = (agentId: string, sessionId: string, archived: boolean) => {
    api.setSessionArchived?.(sessionId, archived, agentId)?.then(() => refreshSessions(agentId));
  };

  const onReorderSession = (agentId: string, orderedIds: string[]) => {
    // 拖拽后仍保持“置顶在最前”：先按拖拽结果排列，再用 stickyOrder 把置顶项稳定地挪到最前
    const cur = sessions[agentId] ?? [];
    const byId = new Map(cur.map((s) => [s.id, s]));
    const visSet = new Set(cur.filter((s) => !s.archived).map((s) => s.id));
    const orderedVis = orderedIds.filter((id) => visSet.has(id)).map((id) => byId.get(id)!);
    const arch = cur.filter((s) => s.archived);
    const sticky = stickyOrder([...orderedVis, ...arch]);
    const visCount = sticky.filter((s) => !s.archived).length;
    const next = sticky.map((s, i) => ({ ...s, sortOrder: i < visCount ? i : s.sortOrder }));
    setSessions((prev) => ({ ...prev, [agentId]: next }));
    sticky.filter((s) => !s.archived).forEach((s, i) => api.setSessionOrder?.(s.id, i, agentId));
  };

  // 启动只拉一次全量目录：以前是 agents.map 逐个 refreshSessions，6 个智能体就是
  // 6 轮全量 IPC（每轮还各读一遍 project.json）。会话数/智能体数量不影响启动代价。
  useEffect(() => {
    if (!agents.length || catalogRefreshedRef.current) return;
    catalogRefreshedRef.current = true;
    refreshSessions();
  }, [agents]);

  const derivedAgents = agents.map((a) => {
    const profileId = a.id;
    const running = runtimePool.sessions.some((s) => s.profileId === profileId);
    const queued = runtimePool.queue.some((q) => q.profileId === profileId);
    return { ...a, status: running ? 'running' : queued ? 'queued' : 'idle' } as ShellAgent;
  });

  const stopRuntimeSession = async (sessionId: string) => {
    await api.abortChat(sessionId);
  };

  const releaseRuntimeSession = async (sessionId: string) => {
    await api.releaseSessionSlot(sessionId);
    const work = currentRef.current;
    if (isSession(work) && work.sessionId === sessionId) {
      commitCurrent(clearCurrentSession(work));
      refreshSessions(work.agentId);
    }
  };

  const cancelQueuedSession = async (queueId: string) => {
    await api.cancelQueuedSession(queueId);
  };

  // 账号抽屉的导出已删除：导出与读审计同屏，只留在 设置 → 记录与更新 → 审计 的页头。
  const statusText = '';

  const navigate = (s: ScreenId) => {
    if (s === 'approvals') {
      // 顶部「审批」入口真正打开审批中心页面（不再只重置 dismissed 的空操作）。
      setDrawerDismissed(true);
      commitCurrent(openPage('approvals'));
      return;
    }
    const isAgent = agents.some((a) => a.id === s);
    if (isAgent) {
      commitCurrent(openNew(s));
      refreshSessions(s);
      return;
    }
    // 常规入口进设置 ⇒ 回到默认 pane，不让上一次的落点粘住。
    if (s === 'settings') setSettingsPane((prev) => ({ nonce: (prev?.nonce ?? 0) + 1 }));
    commitCurrent(openPage(s));
  };

  // 聊天区的"发不出去"提示靠它一步跳到对应设置页（大模型连接 / 知识库）；
  // 命令面板的「打开审计记录」、状态栏更新 pill 也走它 —— 已经停在设置页时同样生效。
  const openSettings = (pane?: string) => {
    setSettingsPane((prev) => ({ pane, nonce: (prev?.nonce ?? 0) + 1 }));
    commitCurrent(openPage('settings'));
  };

  const platformLlmView = platformStatus?.platformLlm;
  const platformLocalFallback = platformStatus?.localFallback ?? 'on';
  const disconnectId = platformLlmView?.state === 'D' ? platformLlmView.disconnectId : undefined;
  const disconnectDialogOpen = disconnectId !== undefined && dismissedDisconnectId !== disconnectId;
  const retryPlatformLlm = async () => {
    const retry = (api as { platformLlmRetry?: () => Promise<{ ok: boolean }> }).platformLlmRetry;
    if (typeof retry !== 'function') return;
    setPlatformLlmBusy(true);
    try { await retry.call(api); } catch { /* 状态由 platform-status 事件驱动 */ }
    finally { setPlatformLlmBusy(false); }
  };
  const useLocalModel = async () => {
    if (disconnectId !== undefined) setDismissedDisconnectId(disconnectId);
    const useLocal = (api as { platformLlmUseLocal?: () => Promise<{ ok: boolean; error?: string }> }).platformLlmUseLocal;
    if (typeof useLocal === 'function') {
      try { await useLocal.call(api); } catch { /* ignore */ }
    }
    openSettings('llm');
  };
  const dismissRecoveryToast = useCallback(() => setRecoveryToast(false), []);

  /**
   * surface 里的「打开某条会话」有两种语义，壳层必须分开：
   * - `openSession`：绑定刚建出来的会话（只跟随草稿）。首条 prompt、工作流结果
   *   这类异步回来的 id 走它 —— 晚到一步不能把用户从正在看的会话拖走。
   * - `focusSession`：用户自己点的导航（对话记录一行 / 新建对话之后）。它等于点
   *   侧栏那一行，必须真的切过去；靠 `bindSession` 的“只绑定草稿”语义，已经绑着
   *   旧会话时它就原样返回，于是 surface 建出了真会话却仍渲染上一条的 entries。
   */
  const focusSessionFromSurface = (agentId: string, sessionId: string) => {
    onOpenSession(agentId, sessionId);
  };

  const buildActions = (agentId: string, _session: AgentSession): AgentSurfaceActions => {
    const isChat = surfaceTypeOf(agentId) === 'chat';
    if (isChat) {
      return {
        newSession: () => onNewSession(agentId),
        openSession: (sessionId) => {
          bindCurrentSession(agentId, sessionId);
          refreshSessions(agentId);
        },
        focusSession: (sessionId) => focusSessionFromSurface(agentId, sessionId),
        startWorkflow: () => {},
        review: () => {},
        requestExport: () => {},
        openSettings,
        openAgent: (agentId) => { if (agents.some((agent) => agent.id === agentId)) navigate(agentId); },
        openPlatformLogin,
        chooseDocument: async () => ({}),
        readDocumentBytes: async () => ({ error: 'denied' }),
      };
    }
    return {
      newSession: () => onNewSession(agentId),
      openSession: (id) => {
        bindCurrentSession(agentId, id);
        refreshSessions(agentId);
      },
      focusSession: (id) => focusSessionFromSurface(agentId, id),
      startWorkflow: (payload) => {
        return api.runWorkflow(agentId, payload).then((res) => {
          if (res?.sessionId) bindCurrentSession(agentId, res.sessionId);
          return res;
        }).catch((e: any) => {
          reportError(String(e?.message ?? e), { source: agents.find((a) => a.id === agentId)?.name ?? agentId });
          return {};
        });
      },
      review: (action, payload) => {
        const sid = currentSessionId(agentId);
        if (!sid) return;
        api.updateWorkflowState(sid, { action, ...payload }).catch((e) => reportError(String(e?.message ?? e), { source: agentId }));
      },
      requestExport: (payload) => {
        const sid = currentSessionId(agentId);
        if (!sid) { setDrawerDismissed(false); return; }
        // 失败必须 reject 回给 surface：它负责 busy/error 三态与重试；
        // 报错中心由 surface 侧的 useExportFeedback 统一写一条，避免重复。
        return api.requestExportReport(sid, payload ?? {}).then((res) => {
          if (res && res.ok === false) throw new Error(res.error?.message ?? '导出未获批准或写入失败');
          if (res && res.approved === false) throw new Error('导出未获批准');
        });
      },
      openSettings,
      openAgent: (agentId) => { if (agents.some((agent) => agent.id === agentId)) navigate(agentId); },
      openPlatformLogin,
      chooseDocument: (opts) => api.chooseDocument(opts),
      readDocumentBytes: (path) => api.readDocumentBytes(path, currentSessionId(agentId)),
    };
  };

  const highlightApprovalUiAction = (action: 'pause-auto-popup' | 'resume-auto-popup' | 'dismiss-drawer') => {
    const audit = (api as { auditApprovalUiAction?: (a: string) => Promise<unknown> }).auditApprovalUiAction;
    if (typeof audit === 'function') void audit.call(api, action).catch(() => undefined);
  };
  const toggleApprovalPopupPaused = (paused: boolean) => {
    setApprovalPopupPaused(paused);
    if (paused) setDrawerDismissed(true);
    else setDrawerDismissed(false);
    highlightApprovalUiAction(paused ? 'pause-auto-popup' : 'resume-auto-popup');
  };

  const surfaces: Partial<Record<ScreenId, ReactNode>> = {
    home: (
      <HomeView
        userName={userName}
        agents={derivedAgents}
        sessions={sessions}
        sessionsLoaded={sessionsLoaded}
        runtimePool={runtimePool}
        pendingApprovals={pendingList}
        onNavigate={navigate}
        onOpenSession={onOpenSession}
        onFocusSessionSearch={() => setRailSearchSignal((n) => n + 1)}
        onOpenApprovals={() => navigate('approvals')}
      />
    ),
    approvals: (
      <ApprovalCenter
        currentSessionId={isSession(current) ? current.sessionId ?? '' : ''}
        paused={approvalPopupPaused}
        onPauseToggle={toggleApprovalPopupPaused}
        onOpenPermissions={() => openSettings('permissions')}
      />
    ),
    settings: (
      <SettingsView
        api={api}
        onExportAudit={exportAudit}
        initialPane={settingsPane?.pane}
        paneRequest={settingsPane}
        auditRevision={auditRevision}
        themeChoice={themeChoice}
        onThemeChange={changeTheme}
        onOpenPlatformLogin={openPlatformLogin}
        onOpenDiagnosticsExport={openDiagnosticsExport}
      />
    ),
  };

  const highlightedId = highlightedSessionId(current);
  const sessionsView = useMemo(
    () => withDerivedActive(sessions, highlightedId),
    [sessions, highlightedId],
  );
  const agentFrames = derivedAgents.map((a) => {
    const mine = isSession(current) && current.agentId === a.id ? current : null;
    const sid = mine?.sessionId ?? null;
    return (
      <AgentFrame
        key={a.id}
        agent={a}
        active={Boolean(mine)}
        draft={(a.surfaceType === 'chat' || a.surfaceType === 'custom') && Boolean(mine) && sid == null}
        sessionId={sid}
        mode={mine?.mode ?? 'live'}
        buildActions={buildActions}
        onSurfaceError={reportSurfaceError}
        title={sid ? (sessions[a.id] ?? []).find((s) => s.id === sid)?.name : undefined}
      />
    );
  });
  const surfaceNode = current.type === 'page' ? (surfaces[current.page] ?? null) : null;

  // 登录门只在这三种情形出现：首启无票、用户主动点登录、平台侧整页阻断（115 / 不支持登录）。
  // 后续启动无票不出门（D9）；112/401 只在就地降级，不弹整页。
  // 登录门只在这三种情形出现：无票启动（首启与回访一致）、用户主动点登录、平台侧整页阻断
  // （115 / 不支持登录）。「先不登录」只记录 skippedLoginAt，不抑制下次启动的门；
  // 112/401 只在就地降级，不弹整页。
  const gateVisible = Boolean(platformStatus) && !platformGateDismissed && (
    Boolean(platformStatus?.blocked)
    || platformGateOpen
    || platformStatus?.state === 'loggedOut'
  );

  if (!platformChecked) {
    return <LoginGateLoading />;
  }

  if (gateVisible) {
    return (
      <LoginGate
        status={platformStatus as PlatformStatusView}
        appVersion={appVersion}
        onSubmit={async (input) => {
          const result = await api.platformLogin(input);
          if (result.ok) {
            setPlatformGateOpen(false);
            setPlatformGateDismissed(true);
          }
          return result;
        }}
        onDismiss={dismissPlatformGate}
        onOpenUpdate={() => {
          dismissPlatformGate();
          openSettings('update');
        }}
      />
    );
  }

  return (
    <>
      <Shell
        active={shellActive(current)}
        agents={derivedAgents}
        sessions={sessionsView}
        pendingApprovals={pendingList.length}
        statusText={statusText}
        runtimePool={runtimePool}
        userName={userName}
        userRole={roles.length ? roles.join(' · ') : '审核员'}
        platform={platformStatus ?? undefined}
        onPlatformLogin={openPlatformLogin}
        onPlatformLogout={logoutPlatform}
        onOpenSettings={openSettings}
        onOpenDiagnosticsExport={openDiagnosticsExport}
        openNotificationsSignal={notificationsSignal}
        themeChoice={themeChoice}
        onThemeChange={changeTheme}
        railSearchSignal={railSearchSignal}
        onNavigate={navigate}
        onNewSession={onNewSession}
        onOpenSession={onOpenSession}
        onRenameSession={onRenameSession}
        onDeleteSession={onDeleteSession}
        onPinSession={onPinSession}
        onArchiveSession={onArchiveSession}
        onReorderSession={onReorderSession}
        onStopSession={stopRuntimeSession}
        onReleaseSession={releaseRuntimeSession}
        onCancelQueuedSession={cancelQueuedSession}
        documentParse={documentParse}
        onStopParse={() => { void api.stopDocumentParse?.(); }}
        onReleaseParse={() => { void api.releaseDocumentParse?.(); }}
        onCancelLoad={() => { void api.cancelDocumentParseLoad?.(); }}
        update={updateSummary ?? undefined}
        onUpdateClick={() => setUpdateDialogOpen(true)}
      >
        {agentsError && (
          <div className="ui-agent-catalog-error" role="alert" data-testid="agent-catalog-error" style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '0 0 12px', padding: '8px 12px', border: '1px solid var(--color-riskBorder)', borderRadius: 'var(--radius-control)', color: 'var(--color-risk)', background: 'var(--color-riskBg)' }}>
            <span>智能体目录读取失败：{agentsError}</span>
            <button type="button" className="ui-btn ui-btn--sm" onClick={loadAgents}>重试</button>
          </div>
        )}
        {surfaceNode}
        {agentFrames}
      </Shell>
      <UpdateDialog
        open={updateDialogOpen}
        state={updateState}
        api={api}
        onClose={() => setUpdateDialogOpen(false)}
      />
      <DiagnosticsExportDialog
        open={diagnosticsDialog.open}
        initialProblemCode={diagnosticsDialog.initialProblemCode}
        api={api}
        onClose={() => setDiagnosticsDialog({ open: false })}
        onViewNotifications={() => {
          setDiagnosticsDialog({ open: false });
          setNotificationsSignal((n) => n + 1);
        }}
      />
      <ApprovalDrawer
        open={(unclaimedRoutine.length > 0 && !drawerDismissed && !approvalPopupPaused) || unclaimedIndividual.length > 0}
        currentSessionId={isSession(current) ? current.sessionId ?? '' : ''}
        onClose={() => {
          setDrawerDismissed(true);
          highlightApprovalUiAction('dismiss-drawer');
        }}
        paused={approvalPopupPaused}
        onPauseToggle={toggleApprovalPopupPaused}
      />
      <HighRiskApprovalDialog />
      <PlatformLlmStatusStrip
        view={platformLlmView}
        localFallback={platformLocalFallback}
        onOpenSettings={() => openSettings('llm')}
        onRetry={() => void retryPlatformLlm()}
        onUseLocal={() => void useLocalModel()}
      />
      <PlatformDisconnectDialog
        open={disconnectDialogOpen}
        localFallback={platformLocalFallback}
        busy={platformLlmBusy}
        onRetry={() => void retryPlatformLlm()}
        onUseLocal={() => void useLocalModel()}
        onClose={() => { if (disconnectId !== undefined) setDismissedDisconnectId(disconnectId); }}
      />
      <PlatformLlmRecoveryToast show={recoveryToast} onDismiss={dismissRecoveryToast} />
    </>
  );
}
