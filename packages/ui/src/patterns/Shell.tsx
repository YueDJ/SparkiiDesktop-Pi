import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Button } from '../primitives/Button.js';
import { IconButton } from '../primitives/IconButton.js';
import { Badge } from '../primitives/Badge.js';
import { Drawer } from '../primitives/Drawer.js';
import { AgentNav } from './AgentNav.js';
import { SessionList, type SessionGroup, type SessionListItem } from './SessionList.js';
import { StatusBar, type UpdateStatusSummary } from './StatusBar.js';
import { EMPTY_DOCUMENT_PARSE, RuntimeCenter, type DocumentParseSnapshot, type RuntimePoolSummary } from './RuntimeCenter.js';
import { ErrorCenterPanel, useErrors } from './ErrorCenter.js';
import { maskAccountEmail } from './platform-source.js';
import { TextField } from '../primitives/TextField.js';
import { UserIcon, ShieldIcon, ChevronRightIcon, SearchIcon, BellIcon, SparkiiMark } from '../icons/index.js';
import { WindowControls, useWindowControls } from './WindowChrome.js';

export type PlatformScreen = 'home' | 'approvals' | 'settings';
/** 主题三档：与宿主 `apps/desktop/src/shell/theme.ts` 的 ThemeChoice 值域一致。 */
export type ShellThemeChoice = 'light' | 'dark' | 'system';
export type ScreenId = PlatformScreen | string;
export type AgentStatus = 'running' | 'idle' | 'queued';

export interface ShellAgent {
  id: string;
  name: string;
  status: AgentStatus;
  surfaceType?: string;
  /** Sessions sharing a workspace collapse into one project row. */
  projectScoped?: boolean;
  queuePosition?: number;
  knowledge?: {
    enabled: boolean;
    picker: 'hidden' | 'session';
    backend: 'bm25' | 'sparkiirag';
  };
}

export interface ShellSession {
  id: string;
  name: string;
  state: string;
  time?: string;
  active?: boolean;
  pinned?: boolean;
  archived?: boolean;
  updatedAt?: number;
  sortOrder?: number | null;
  /** Workspace root from listChatSessions; used to derive project groups. */
  workspacePath?: string;
  /** Read-only project.json.name for project-scoped surfaces (group label). */
  workspaceName?: string;
  /** listChatSessions 的「还没有任何消息」标记；首页据此跳过空会话。 */
  empty?: boolean;
}

export interface ShellProps {
  active: ScreenId;
  agents: ShellAgent[];
  sessions: Record<string, ShellSession[]>;
  pendingApprovals: number;
  /** 运行时事实；空串表示没有需要常驻展示的状态，不占位也不写静态信任文案。 */
  statusText?: string;
  runtimePool?: RuntimePoolSummary;
  documentParse?: DocumentParseSnapshot;
  userName?: string;
  userRole?: string;
  /**
   * 平台身份（真源 = `platformStatus()`）。托管态抽屉只认它：
   * 不读 `settings.rag`、不显示 API Key 状态（B4 / S2）。
   */
  platform?: ShellPlatformIdentity;
  /** 未托管时「登录」入口（打开平台登录门）。 */
  onPlatformLogin?(): void;
  /**
   * 托管态抽屉的「退出登录」。宿主负责带 `clearManaged: true` 调主进程（清票 + 清托管标记）。
   * 成功与否以返回值判断：`platform-status` 事件把 `managed` 翻成 false 后，抽屉就地变未登录视图，
   * 所以这里不关抽屉、不导航；失败只回一行行内错误。
   */
  onPlatformLogout?(): Promise<PlatformLogoutResult>;
  /** 打开设置页并落到指定分组（外观 / 知识库 / 审计）；缺省回落到设置首页。 */
  onOpenSettings?(pane?: string): void;
  /** 账号抽屉「遇到问题？→反馈问题」/错误中心：打开诊断包导出对话框。 */
  onOpenDiagnosticsExport?(opts?: { problemCode?: string }): void;
  /** 外部请求打开通知抽屉（诊断失败提示里的「查看通知」）。 */
  openNotificationsSignal?: number;
  /**
   * 账号抽屉「外观」三段控件的当前选择。真源在宿主（App），这里只负责显示；
   * 缺省按浅色高亮，保证不传也能渲染。
   */
  themeChoice?: ShellThemeChoice;
  /** 抽屉里点了三档中的一档：立即生效，不关抽屉、不导航。 */
  onThemeChange?(choice: ShellThemeChoice): void;
  /**
   * 外部请求聚焦左栏会话搜索（首页「查看全部」）。每条自增信号触发一次打开 + 聚焦，
   * 首页因此不用另造第二个会话管理页面。
   */
  railSearchSignal?: number;
  onNavigate(screen: ScreenId): void;
  onNewSession(agentId: string): void;
  onOpenSession?(agentId: string, sessionId: string): void;
  onRenameSession?(agentId: string, sessionId: string, title: string): void;
  onDeleteSession?(agentId: string, sessionId: string): void;
  onPinSession?(agentId: string, sessionId: string, pinned: boolean): void;
  onArchiveSession?(agentId: string, sessionId: string, archived: boolean): void;
  onReorderSession?(agentId: string, orderedSessionIds: string[]): void;
  onStopSession?(sessionId: string): Promise<void> | void;
  onReleaseSession?(sessionId: string): Promise<void> | void;
  onCancelQueuedSession?(queueId: string): Promise<void> | void;
  onStopParse?(): Promise<void> | void;
  onReleaseParse?(): Promise<void> | void;
  onCancelLoad?(): Promise<void> | void;
  /** 状态栏更新 pill（§7.5）：宿主给数据才显示，缺省时 StatusBar 完全保持现状。 */
  update?: UpdateStatusSummary;
  onUpdateClick?(): void;
  children?: ReactNode;
}

interface CommandPaletteApi {
  isOpen: boolean;
  open(): void;
  close(): void;
  toggle(): void;
}

const CommandPaletteContext = createContext<CommandPaletteApi | null>(null);

/** 面板本体在 Shell（全局可用）；首页只借这个句柄打开同一个面板。 */
export function useCommandPalette(): CommandPaletteApi | null {
  return useContext(CommandPaletteContext);
}

type PaletteEntry = {
  key: string;
  kind: 'command' | 'agent' | 'session';
  label: string;
  hint: string;
  run(): void;
};

const MAX_AGENTS = 4;
const TITLES: Partial<Record<ScreenId, string>> = {
  home: '工作台',
  approvals: '审批中心',
  settings: '设置',
};

/** 抽屉「外观」的三档：控件反映的是选择，不是当前实际生效的浅 / 深。 */
const THEME_CHOICES: ReadonlyArray<{ value: ShellThemeChoice; label: string }> = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

type DrawerKind = 'queue' | 'account' | 'errors' | null;

/** 抽屉只需要的平台身份字段（来自 `PlatformStatusView`，不引入 Main 的类型）。 */
/** 退出登录的返回值：只关心成功与否，失败文案由 Shell 就地写（不弹整页）。 */
export type PlatformLogoutResult = { ok: boolean; error?: string };

export interface ShellPlatformIdentity {
  state: 'loggedOut' | 'probing' | 'live' | 'degraded' | 'expired' | 'revoked';
  /** 托管 = 票未清（含 expired/revoked/回滚后的无票态）；决定是否给手填入口。 */
  managed: boolean;
  baseUrl?: string;
  displayName?: string;
  email?: string;
  source?: 'platform' | 'local';
  notice?: 'access_disabled' | 'account_disabled' | 'auth_not_active' | 'server_error';
  blocked?: 'version' | 'unsupported' | 'access';
  revokedAt?: string;
  managedSaveFailed?: boolean;
}

function platformStateLabel(platform: ShellPlatformIdentity): string {
  if (platform.blocked === 'access' || platform.notice === 'access_disabled') return '未开放接入';
  switch (platform.state) {
    case 'live': return '已连接';
    case 'probing': return '正在连接';
    case 'degraded': return '未连接';
    case 'expired': return '已过期';
    case 'revoked': return '已被注销';
    default: return '未登录';
  }
}

/** 服务地址只展示 host（保留端口），协议与路径不进抽屉；完整 URL 放在 title。 */
function platformHost(baseUrl?: string): string {
  const raw = (baseUrl ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.host) return parsed.host;
  } catch { /* 没写协议的地址走下面的纯文本回退 */ }
  return raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[/?#].*$/, '');
}

function platformAddressText(platform: ShellPlatformIdentity): string {
  const host = platformHost(platform.baseUrl);
  const base = host ? `平台 · ${host}` : '未配置';
  const offline = platform.state !== 'live' && platform.state !== 'probing';
  return offline ? `${base}（连接已过期）` : base;
}

function isRunningStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'waiting-approval' || status === 'streaming' || status === 'starting';
}

export function Shell(props: ShellProps) {
  const { active, agents, sessions, pendingApprovals, statusText = '', runtimePool, documentParse = EMPTY_DOCUMENT_PARSE, userName = 'admin', platform, themeChoice = 'light', onNavigate, onNewSession, onOpenSession, children } = props;
  const { unreadCount, totalGroups, toast, dismissToast } = useErrors();
  const [drawer, setDrawer] = useState<DrawerKind>(null);
  const [renaming, setRenaming] = useState<{ agentId: string; sessionId: string } | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState('');
  const { maximized, minimize, toggleMaximize, close } = useWindowControls();
  // 退出登录的一次性本地状态：成功不留痕（视图随 platform.managed 翻转），失败只回一行行内错误。
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  // 退出登录两段式确认：第一次点击只把 footer 换成确认区，确认后才调宿主入口。
  const [logoutConfirm, setLogoutConfirm] = useState(false);
  const logoutButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelLogoutButtonRef = useRef<HTMLButtonElement | null>(null);
  const confirmLogoutButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasLogoutConfirmingRef = useRef(false);
  // 命令面板挂在 Shell 上，所有表面（首页 / 合同 / 标书 / 雷达 / 采购）共用。
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteIndex, setPaletteIndex] = useState(0);
  const paletteInputRef = useRef<HTMLInputElement | null>(null);
  const paletteReturnRef = useRef<HTMLElement | null>(null);
  // 首页「查看全部」把焦点交给左栏的会话搜索，不新造页面。
  useEffect(() => {
    if ((props.railSearchSignal ?? 0) > 0) setSearchOpen(true);
  }, [props.railSearchSignal]);

  const openPalette = () => {
    paletteReturnRef.current = (document.activeElement as HTMLElement | null) ?? null;
    setPaletteQuery('');
    setPaletteIndex(0);
    setPaletteOpen(true);
  };
  const closePalette = () => setPaletteOpen(false);
  const paletteApi = useMemo<CommandPaletteApi>(() => ({
    isOpen: paletteOpen,
    open: openPalette,
    close: closePalette,
    toggle: () => (paletteOpen ? closePalette() : openPalette()),
  }), [paletteOpen]);

  // Ctrl/Cmd+K 打开；Escape 关闭。放在 Shell 后，输入框里按 Ctrl+K 也照样打开，
  // 其它按键原样放行，不吞普通输入。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (paletteOpen) closePalette();
        else openPalette();
        return;
      }
      if (paletteOpen && event.key === 'Escape') {
        event.preventDefault();
        closePalette();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen]);

  // 打开时焦点进搜索框；关闭后还给触发前的元素。
  useEffect(() => {
    if (!paletteOpen) return;
    paletteInputRef.current?.focus();
    return () => paletteReturnRef.current?.focus?.();
  }, [paletteOpen]);

  // 搜索范围保持不变：固定命令、已安装智能体、已加载到目录里的会话标题。
  const paletteEntries = useMemo<PaletteEntry[]>(() => {
    const list: PaletteEntry[] = [
      { key: 'cmd-approvals', kind: 'command', label: '打开审批中心', hint: '命令', run: () => onNavigate('approvals') },
      // 审计只在「设置 → 记录与更新 → 审计」有一个家：命令面板直接落到那个 pane，
      // 宿主没接线时才退回设置首页。
      { key: 'cmd-audit', kind: 'command', label: '打开审计记录', hint: '命令', run: () => (props.onOpenSettings ? props.onOpenSettings('audit') : onNavigate('settings')) },
      { key: 'cmd-settings', kind: 'command', label: '打开设置', hint: '命令', run: () => onNavigate('settings') },
    ];
    for (const agent of agents) {
      list.push({
        key: `agent-${agent.id}`,
        kind: 'agent',
        label: agent.name,
        hint: agent.surfaceType === 'chat' ? '对话工作面 · 新建' : '平台工作面 · 新建',
        run: () => onNavigate(agent.id),
      });
    }
    const agentIds = [...agents.map((a) => a.id), ...Object.keys(sessions).filter((id) => !agents.some((a) => a.id === id))];
    for (const agentId of agentIds) {
      const agentName = agents.find((a) => a.id === agentId)?.name ?? agentId;
      for (const session of sessions[agentId] ?? []) {
        if (session.archived || session.empty || !session.name?.trim()) continue;
        list.push({
          key: `session-${agentId}-${session.id}`,
          kind: 'session',
          label: session.name,
          hint: `${agentName} · 会话`,
          run: () => (onOpenSession ? onOpenSession(agentId, session.id) : onNavigate(agentId)),
        });
      }
    }
    return list;
  }, [agents, sessions, onNavigate, onOpenSession, props.onOpenSettings]);

  const paletteNeedle = paletteQuery.trim().toLowerCase();
  const paletteMatches = paletteNeedle
    ? paletteEntries.filter((entry) => `${entry.label} ${entry.hint}`.toLowerCase().includes(paletteNeedle))
    : paletteEntries;

  const runPaletteEntry = (entry: PaletteEntry) => {
    closePalette();
    entry.run();
  };

  const onPaletteKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setPaletteIndex((i) => Math.min(paletteMatches.length - 1, i + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setPaletteIndex((i) => Math.max(0, i - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const entry = paletteMatches[paletteIndex] ?? paletteMatches[0];
      if (entry) runPaletteEntry(entry);
    }
  };

  const activeAgent = agents.find((a) => a.id === active);
  const runningCount = agents.filter((a) => a.status === 'running').length;
  const queueCount = agents.filter((a) => a.status === 'queued').length;
  const title = activeAgent?.name ?? TITLES[active] ?? '工作台';
  const fallbackRuntimePool: RuntimePoolSummary = runtimePool ?? {
    active: runningCount,
    queued: queueCount,
    maxAgents: MAX_AGENTS,
    sessions: agents
      .filter((a) => a.status === 'running')
      .map((a) => ({ sessionId: a.id, profileId: a.id, profileName: a.name, label: a.name, status: 'running' as const })),
    queue: agents
      .filter((a) => a.status === 'queued')
      .map((a, i) => ({ queueId: a.id, profileId: a.id, profileName: a.name, label: a.name, position: a.queuePosition ?? i + 1 })),
  };

  // 每个会话的运行状态：idle 不显示，running 显示旋转圆环
  const runningSessionIds = useMemo(() => {
    const pool = runtimePool ?? fallbackRuntimePool;
    return new Set((pool.sessions ?? []).filter((s) => isRunningStatus(s.status)).map((s) => s.sessionId));
  }, [runtimePool, fallbackRuntimePool]);

  // 按智能体分组会话历史；没有历史记录的智能体不显示分组。
  // projectScoped 智能体按 workspacePath 派生项目行：一个项目一行，行名固定取
  // project.json.name（不随单条会话改名漂移）；点击行打开 updatedAt 最新会话。
  // 这些项目行仍然挂在「智能体」这一个分组头下面（可收起）：项目名只说"哪个项目"，
  // 分组头才让用户在侧栏找得到这个智能体，两者缺一不可 —— 早期把每个项目做成
  // hideHeader 的独立分组，侧栏里就只剩一行行项目名，「标书写作」这个类别彻底消失。
  const groups = useMemo<SessionGroup[]>(() => {
    const agentIds = [...agents.map((a) => a.id), ...Object.keys(sessions).filter((id) => !agents.some((a) => a.id === id))];
    const built: SessionGroup[] = [];
    for (const agentId of agentIds.filter((id, i, arr) => arr.indexOf(id) === i)) {
      const agent = agents.find((a) => a.id === agentId);
      const rows = sessions[agentId] ?? [];
      if (agent?.projectScoped) {
        const byWorkspace = new Map<string, ShellSession[]>();
        for (const row of rows) {
          const key = row.workspacePath || row.id;
          byWorkspace.set(key, [...(byWorkspace.get(key) ?? []), row]);
        }
        const projectRows: SessionListItem[] = [];
        for (const [, bucket] of byWorkspace) {
          const ordered = [...bucket].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
          const live = ordered.filter((s) => !s.archived);
          const latest = (live.length ? live : ordered)[0];
          if (!latest) continue;
          const projectName = bucket.find((s) => s.workspaceName)?.workspaceName ?? latest.name;
          projectRows.push({
            id: latest.id,
            name: projectName,
            active: bucket.some((s) => s.active),
            pinned: bucket.some((s) => s.pinned),
            archived: live.length === 0,
            running: runningSessionIds.has(latest.id),
            updatedAt: latest.updatedAt,
            sortOrder: latest.sortOrder,
          });
        }
        // 一个智能体一个分组头（可收起、带 AgentGlyph），项目行只是它下面的子行。
        if (projectRows.length > 0) {
          built.push({
            agentId,
            groupKey: agentId,
            agentName: agent?.name ?? agentId,
            noReorder: true,
            sessions: projectRows,
          });
        }
        continue;
      }
      const list: SessionListItem[] = rows.map((s) => ({
        id: s.id,
        name: s.name,
        active: s.active,
        pinned: s.pinned,
        archived: s.archived,
        running: runningSessionIds.has(s.id),
        updatedAt: s.updatedAt,
        sortOrder: s.sortOrder,
      }));
      built.push({ agentId, agentName: agent?.name ?? agentId, sessions: list });
    }
    return built.filter((group) => group.sessions.length > 0);
  }, [agents, sessions, runningSessionIds]);

  const closeDrawer = () => setDrawer(null);

  useEffect(() => {
    setLogoutBusy(false);
    setLogoutError('');
    setLogoutConfirm(false);
  }, [platform?.managed, drawer]);

  // 确认态：焦点默认落在「取消」；退出确认时（取消 / Esc）焦点回到「退出登录」。
  useLayoutEffect(() => {
    if (drawer !== 'account' || !platform?.managed) {
      wasLogoutConfirmingRef.current = false;
      return;
    }
    if (logoutConfirm) {
      cancelLogoutButtonRef.current?.focus();
    } else if (wasLogoutConfirmingRef.current) {
      logoutButtonRef.current?.focus();
    }
    wasLogoutConfirmingRef.current = logoutConfirm;
  }, [drawer, logoutConfirm, platform?.managed]);

  // 确认态捕获 Esc 与 Tab：Esc 只回退确认（不关抽屉），Tab 在 取消 ⇄ 退出登录 间循环。
  // 用 window 捕获阶段，确保先于 Drawer 的 document Esc 监听处理。
  useEffect(() => {
    if (drawer !== 'account' || !logoutConfirm) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setLogoutConfirm(false);
        setLogoutError('');
        return;
      }
      if (event.key !== 'Tab') return;
      const cancelButton = cancelLogoutButtonRef.current;
      const confirmButton = confirmLogoutButtonRef.current;
      if (!cancelButton || !confirmButton) return;
      event.preventDefault();
      event.stopPropagation();
      const active = document.activeElement;
      if (event.shiftKey) {
        (active === confirmButton ? cancelButton : confirmButton).focus();
      } else {
        (active === cancelButton ? confirmButton : cancelButton).focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [drawer, logoutConfirm]);

  const logoutPlatform = async () => {
    if (!props.onPlatformLogout || logoutBusy) return;
    setLogoutBusy(true);
    setLogoutError('');
    try {
      const result = await props.onPlatformLogout();
      // 成功什么都不用做：platform-status 会把 managed 翻成 false，抽屉原地换成未登录视图。
      if (!result?.ok) setLogoutError('退出登录失败，请重试');
    } catch {
      setLogoutError('退出登录失败，请重试');
    } finally {
      setLogoutBusy(false);
    }
  };

  const openDrawer = (kind: Exclude<DrawerKind, null>) => {
    setDrawer((cur) => (cur === kind ? null : kind));
    if (toast) dismissToast(toast.id);
  };
  useEffect(() => {
    if ((props.openNotificationsSignal ?? 0) > 0) openDrawer('errors');
  }, [props.openNotificationsSignal]);


  const startNewSession = (agentId: string) => {
    onNewSession(agentId);
    if (agents.some((a) => a.id === agentId)) onNavigate(agentId);
  };

  const startRename = (agentId: string, sessionId: string) => {
    const session = (sessions[agentId] ?? []).find((s) => s.id === sessionId);
    setRenaming({ agentId, sessionId });
    setRenameDraft(session?.name ?? '');
  };

  const commitRename = (agentId: string, sessionId: string) => {
    const title = renameDraft.trim();
    setRenaming(null);
    if (title) props.onRenameSession?.(agentId, sessionId, title);
  };

  return (
    <CommandPaletteContext.Provider value={paletteApi}>
    <div className={`ui-shell${drawer === 'account' ? ' ui-shell--account-open' : ''}`}>
      <header
        className="ui-topbar"
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          toggleMaximize();
        }}
      >
        <div className="ui-topbar-left">
          <Button variant="ghost" onClick={() => onNavigate('home')} icon={<SparkiiMark />}>Sparkii</Button>
          <span className="ui-topbar-title">{title}</span>
        </div>
        <div className="ui-topbar-right">
          <Button
            variant="ghost"
            size="sm"
            className="ui-approval-trigger"
            aria-label={`审批${pendingApprovals > 0 ? ` · ${pendingApprovals} 条待审批` : ''}`}
            onClick={() => onNavigate('approvals')}
          >
            <ShieldIcon /> 审批 {pendingApprovals > 0 && <Badge>{pendingApprovals > 99 ? '99+' : pendingApprovals}</Badge>}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="ui-error-trigger"
            aria-label={unreadCount > 0 ? `通知 · 未读问题组 ${unreadCount}（共 ${totalGroups} 组）` : '通知'}
            title={unreadCount > 0 ? `通知 · 未读问题组 ${unreadCount}（共 ${totalGroups} 组）` : '通知'}
            onClick={() => openDrawer('errors')}
          >
            <span className="ui-error-trigger-icon">
              <BellIcon />
              {unreadCount > 0 && <span className="ui-error-trigger-badge">{unreadCount > 99 ? '99+' : unreadCount}</span>}
            </span>
          </Button>
          <IconButton label="账号" onClick={() => openDrawer('account')}><UserIcon /></IconButton>
          <span className="ui-topbar-divider" aria-hidden="true" />
          <WindowControls
            maximized={maximized}
            onMinimize={minimize}
            onToggleMaximize={toggleMaximize}
            onClose={close}
          />
        </div>
      </header>

      <div className="ui-shell-main">
        <aside className="ui-rail">
          <nav className="ui-rail-group" aria-label="智能体">
            <AgentNav agents={agents} active={active} onNavigate={(id) => startNewSession(id)} />
          </nav>
          {groups.length > 0 && (
            <>
              <div className="ui-rail-section-row">
                <span className="ui-rail-section-label">会话历史</span>
                <IconButton label="搜索会话" size="sm" onClick={() => {
                  if (searchOpen) { setSearch(''); setSearchOpen(false); }
                  else setSearchOpen(true);
                }}><SearchIcon /></IconButton>
              </div>
              {searchOpen && (
                <div className="ui-rail-search-field">
                  <TextField
                    autoFocus
                    value={search}
                    placeholder="搜索会话…"
                    onChange={(e) => setSearch(e.target.value)}
                    onBlur={() => { if (!search.trim()) setSearchOpen(false); }}
                    onKeyDown={(e) => { if (e.key === 'Escape') { setSearch(''); setSearchOpen(false); } }}
                  />
                </div>
              )}
              <div className="ui-rail-sessions">
                <SessionList
                  groups={groups}
                  filter={search}
                  onOpen={(agentId, id) => (onOpenSession ? onOpenSession(agentId, id) : onNavigate(agentId))}
                  onRename={props.onRenameSession ? (agentId, id) => startRename(agentId, id) : undefined}
                  onDelete={props.onDeleteSession ? (agentId, id) => props.onDeleteSession!(agentId, id) : undefined}
                  onPin={props.onPinSession ? (agentId, id, pinned) => props.onPinSession!(agentId, id, pinned) : undefined}
                  onArchive={props.onArchiveSession ? (agentId, id, archived) => props.onArchiveSession!(agentId, id, archived) : undefined}
                  onReorder={props.onReorderSession ? (agentId, ids) => props.onReorderSession!(agentId, ids) : undefined}
                  onStop={props.onStopSession ? (id) => props.onStopSession!(id) : undefined}
                  onRelease={props.onReleaseSession ? (id) => props.onReleaseSession!(id) : undefined}
                  renaming={renaming}
                  renameDraft={renameDraft}
                  onRenameChange={setRenameDraft}
                  onRenameCommit={commitRename}
                  onRenameCancel={() => setRenaming(null)}
                />
              </div>
            </>
          )}
        </aside>
        <main className="ui-surface">
          <div className="ui-surface-body">{children}</div>
        </main>
      </div>

      <StatusBar statusText={statusText} runtimePool={fallbackRuntimePool} documentParse={documentParse} onOpenQueue={() => openDrawer('queue')} update={props.update} onUpdateClick={props.onUpdateClick} />

      <Drawer open={drawer === 'queue'} title="运行中心" onClose={closeDrawer}>
        <RuntimeCenter
          snapshot={fallbackRuntimePool}
          documentParse={documentParse}
          onStop={(id) => props.onStopSession?.(id) ?? Promise.resolve()}
          onRelease={(id) => props.onReleaseSession?.(id) ?? Promise.resolve()}
          onCancelQueue={(id) => props.onCancelQueuedSession?.(id) ?? Promise.resolve()}
          onStopParse={() => props.onStopParse?.() ?? Promise.resolve()}
          onReleaseParse={() => props.onReleaseParse?.() ?? Promise.resolve()}
          onCancelLoad={() => props.onCancelLoad?.() ?? Promise.resolve()}
        />
      </Drawer>

      <Drawer open={drawer === 'account'} title="账号" size="sm" onClose={closeDrawer} className="ui-account-drawer">
        <div className="ui-account">
          <div className="ui-account-body">
            {platform?.managed ? (
              <section className="ui-account-ident" aria-label="账号">
                <div className="ui-account-identity">
                  <div className="ui-account-avatar" aria-hidden="true">
                    {(platform.displayName || platform.email || '平').trim().slice(0, 1) || '?'}
                  </div>
                  <div className="ui-account-identity-copy">
                    <div
                      className="ui-account-name"
                      data-testid="platform-identity-name"
                      title={!platform.displayName && platform.email ? platform.email : undefined}
                    >
                      {platform.displayName || '平台账号'}
                    </div>
                    {platform.email && (
                      <span className="ui-account-role" data-testid="platform-identity-email" title={platform.email}>
                        {maskAccountEmail(platform.email)}
                      </span>
                    )}
                  </div>
                  <span className={`ui-account-state ${platform.state === 'live' ? 'is-ok' : 'is-idle'}`} data-testid="platform-identity-state">
                    {platformStateLabel(platform)}
                  </span>
                </div>
                <div className="ui-account-addr" title={platform.baseUrl || undefined}>
                  <span className={`ui-account-addr-dot${platform.state === 'live' ? '' : ' is-off'}`} aria-hidden="true" />
                  <span className="ui-account-addr-txt" data-testid="platform-identity-address">{platformAddressText(platform)}</span>
                </div>
                {platform.state !== 'live' && props.onPlatformLogin && (
                  <div className="ui-account-ident-acts">
                    <Button variant="ghost" size="sm" onClick={() => props.onPlatformLogin?.()}>
                      重新登录
                    </Button>
                  </div>
                )}
                {platform.managedSaveFailed && (
                  <p className="ui-account-error" role="alert">登录状态无法保存，重启后可能需要重新登录。</p>
                )}
              </section>
            ) : (
              <section className="ui-account-ident" aria-label="账号">
                <div className="ui-account-identity">
                  <div className="ui-account-avatar is-local" aria-hidden="true">{userName.trim().slice(0, 1) || '?'}</div>
                  <div className="ui-account-identity-copy">
                    <div className="ui-account-name">{userName}</div>
                    <span className="ui-account-role">本机账号</span>
                  </div>
                  <span className="ui-account-state is-idle" data-testid="platform-identity-state">未登录</span>
                </div>
                <div className="ui-account-addr">
                  <span className="ui-account-addr-dot is-off" aria-hidden="true" />
                  <span className="ui-account-addr-txt" data-testid="platform-identity-address">未登录到平台</span>
                </div>
                {props.onPlatformLogin && (
                  <div className="ui-account-ident-acts">
                    <Button variant="primary" size="sm" onClick={() => props.onPlatformLogin?.()}>
                      登录
                    </Button>
                  </div>
                )}
              </section>
            )}

            <section className="ui-account-list" aria-label="外观与入口">
              {/*
                外观是控件，不是入口：外形（三档控件、没有 ›）必须等于行为（点了就地生效）。
                不关抽屉、不导航 —— 改完就想看到结果，跳页只会让人改完再退回来。
              */}
              <div className="ui-account-theme">
                <span className="ui-account-theme-label">外观</span>
                <div className="ui-seg" role="radiogroup" aria-label="外观">
                  {THEME_CHOICES.map((choice) => (
                    <button
                      key={choice.value}
                      type="button"
                      role="radio"
                      aria-checked={themeChoice === choice.value}
                      className={`ui-seg-btn${themeChoice === choice.value ? ' is-on' : ''}`}
                      onClick={() => props.onThemeChange?.(choice.value)}
                    >
                      {choice.label}
                    </button>
                  ))}
                </div>
              </div>
              {/* 设置只有一个门：门上的名字就是页面的名字。导出审计记录只在 设置 → 审计。 */}
              <button
                type="button"
                className="ui-account-row"
                data-testid="account-settings-row"
                onClick={() => {
                  closeDrawer();
                  if (props.onOpenSettings) props.onOpenSettings();
                  else onNavigate('settings');
                }}
              >
                <span className="ui-account-row-label">设置</span>
                <ChevronRightIcon />
              </button>
              <button
                type="button"
                className="ui-account-row"
                data-testid="account-feedback-open"
                onClick={() => {
                  closeDrawer();
                  props.onOpenDiagnosticsExport?.();
                }}
              >
                <span className="ui-account-row-label">反馈问题</span>
                <ChevronRightIcon />
              </button>
            </section>
          </div>

          {logoutError && <p className="ui-account-error" role="alert" data-testid="platform-logout-error">{logoutError}</p>}
          {(platform?.managed ?? false) && props.onPlatformLogout && (
            <div className="ui-account-foot">
              {logoutConfirm ? (
                <div className="ui-account-confirm">
                  <div className="ui-account-confirm-q" aria-live="polite">确定退出登录？</div>
                  <div className="ui-account-confirm-why" id="account-logout-confirm-why" data-testid="platform-logout-note">
                    知识库与招标雷达需重新登录
                  </div>
                  <div className="ui-account-confirm-actions">
                    <button
                      ref={cancelLogoutButtonRef}
                      type="button"
                      className="ui-btn ui-btn--secondary ui-btn--sm"
                      onClick={() => {
                        setLogoutConfirm(false);
                        setLogoutError('');
                      }}
                    >
                      取消
                    </button>
                    <button
                      ref={confirmLogoutButtonRef}
                      type="button"
                      className="ui-btn ui-btn--danger ui-btn--sm"
                      data-testid="platform-logout-confirm"
                      aria-describedby="account-logout-confirm-why"
                      disabled={logoutBusy}
                      onClick={() => void logoutPlatform()}
                    >
                      {logoutBusy ? '退出中…' : '退出登录'}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  ref={logoutButtonRef}
                  type="button"
                  className="ui-account-logout"
                  data-testid="platform-logout"
                  onClick={() => {
                    setLogoutError('');
                    setLogoutConfirm(true);
                  }}
                >
                  退出登录
                </button>
              )}
            </div>
          )}
        </div>
      </Drawer>

      {/* 铃铛叫「通知」，面板标题也必须是「通知」：条目仍按错误呈现，等有非错误通知再分类。 */}
      <Drawer open={drawer === 'errors'} title="通知" onClose={closeDrawer}>
        <ErrorCenterPanel onExportDiagnostics={props.onOpenDiagnosticsExport} />
      </Drawer>

      {paletteOpen && (
        <div
          className="ui-palette-mask"
          onClick={(e) => { if (e.target === e.currentTarget) closePalette(); }}
        >
          <div className="ui-palette" role="dialog" aria-modal="true" aria-label="命令面板">
            <input
              ref={paletteInputRef}
              className="ui-field ui-palette-input"
              value={paletteQuery}
              placeholder="搜索命令、智能体或会话标题…"
              aria-label="搜索命令、智能体或会话标题"
              onChange={(e) => { setPaletteQuery(e.target.value); setPaletteIndex(0); }}
              onKeyDown={onPaletteKeyDown}
            />
            <div className="ui-palette-list" role="listbox" aria-label="命令面板结果">
              {paletteMatches.length === 0 && <p className="ui-palette-empty">没有匹配的命令、智能体或会话</p>}
              {paletteMatches.map((entry, index) => (
                <button
                  key={entry.key}
                  type="button"
                  role="option"
                  aria-selected={index === paletteIndex}
                  className={`ui-palette-item${index === paletteIndex ? ' is-active' : ''}`}
                  onMouseEnter={() => setPaletteIndex(index)}
                  onClick={() => runPaletteEntry(entry)}
                >
                  <span className="ui-palette-label">{entry.label}</span>
                  <span className="ui-palette-hint">{entry.hint}</span>
                </button>
              ))}
            </div>
            <p className="ui-palette-foot">只搜索命令、智能体与已加载的会话标题</p>
          </div>
        </div>
      )}
    </div>
    </CommandPaletteContext.Provider>
  );
}
