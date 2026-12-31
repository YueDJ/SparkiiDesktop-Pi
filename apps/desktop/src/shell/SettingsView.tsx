import { useEffect, useRef, useState } from 'react';
import {
  Button,
  ErrorNotice,
  SelectMenu,
  SettingsLayout,
  SettingsNavGroup,
  SettingsNavItem,
  SettingsPageHeader,
  SettingsRow,
  SettingsSaveBar,
  SettingsSection,
  Switch,
  TextArea,
  TextField,
  maskAccountEmail,
  useErrors,
} from '@sparkii/ui';
import { THINKING_LEVELS, thinkingLevelLabel } from '../workbench/thinking-levels.js';
import {
  CHAT_DETAIL_LEVELS,
  chatDetailLevelLabel,
  isChatDetailLevel,
  type ChatDetailLevel,
} from '../workbench/chat-detail-level.js';
import { AuditView } from '../audit/AuditView.js';
import { SettingsSkillsPane, type SkillsPaneApi } from './SettingsSkillsPane.js';
import { SettingsKnowledgePane } from './SettingsKnowledgePane.js';
import { PlatformSection } from './PlatformSection.js';
import { SettingsMemoryPane } from './SettingsMemoryPane.js';
import { SettingsDocumentParsePane } from './SettingsDocumentParsePane.js';
import { SettingsAppearancePane } from './SettingsAppearancePane.js';
import { readSavedTheme, setTheme, type ThemeChoice } from './theme.js';
import { COMPANY_NAME, PRODUCT_NAME, RELEASE_CHANNEL } from '../branding.js';
import { SettingsUpdatePane } from './SettingsUpdatePane.js';
import { SettingsPermissionsPane } from './SettingsPermissionsPane.js';
import { redactSecret } from '../surface/export-feedback.js';
import { useConfirmModal } from '../../shared/feedback/index.js';
import type {
  DiagnosticsExportRecord,
  RecentLogRow,
  KnowledgeBackendId,
  KnowledgeProbeOverride,
  KnowledgeProbeResult,
  KnowledgeSettingsPartial,
  PlatformStatusView,
  ProviderProbeOverrideInput,
  SessionApprovalView,
  SparkiiApi,
  TrustedDirView,
} from '../../electron/preload/api-types.js';

export interface ProviderEntry {
  id: string;
  name: string;
  kind: 'builtin' | 'custom';
  baseUrl: string;
  apiKeyAuth: boolean;
  oauthAuth: boolean;
  api?: 'openai-completions' | 'anthropic-messages';
}

interface CustomProvider {
  id: string;
  name: string;
  baseUrl: string;
  api: 'openai-completions' | 'anthropic-messages';
}

export interface SettingsApi {
  getSettings?(): Promise<unknown>;
  platformStatus?(): Promise<PlatformStatusView>;
  platformRefreshKnowledge?(): Promise<{ ok: boolean; error?: string }>;
  platformLlmRetry?(): Promise<{ ok: boolean }>;
  platformLlmUseLocal?(): Promise<{ ok: boolean; error?: string }>;
  platformLogout?(input?: { clearManaged?: boolean }): Promise<{ ok: boolean }>;
  on?(channel: string, cb: (payload: unknown) => void): () => void;
  saveSettings?(settings: unknown): Promise<unknown>;
  saveRagSettings?(partial: {
    baseUrl?: string;
    similarityThreshold?: number;
    vectorSimilarityWeight?: number;
    bindings?: Array<{ agentId: string; defaultDatasetId: string }>;
    apiKey?: string;
  }): Promise<{ ok: boolean; error?: string }>;
  saveKnowledgeSettings?(backend: KnowledgeBackendId, partial: KnowledgeSettingsPartial): Promise<{ ok: boolean; error?: string }>;
  testRagConnection?(apiKey?: string | null): Promise<{ ok: boolean; datasets?: Array<{ id: string; name: string }>; error?: string }>;
  listRagDatasets?(apiKey?: string | null): Promise<{ ok: boolean; datasets?: Array<{ id: string; name: string }>; error?: string }>;
  testKnowledgeConnection?(backend: KnowledgeBackendId, override?: KnowledgeProbeOverride): Promise<KnowledgeProbeResult>;
  listKnowledgeDatasets?(backend: KnowledgeBackendId, override?: KnowledgeProbeOverride): Promise<KnowledgeProbeResult>;
  listAgents?(): Promise<Array<{ id: string; name: string; displayName?: string; knowledge?: { enabled?: boolean } }>>;
  getApiKey?(provider: string): Promise<string | null>;
  listProviders?(): Promise<ProviderEntry[]>;
  listModels?(provider: string, apiKey?: string | null, override?: ProviderProbeOverrideInput): Promise<{ ok: boolean; models?: string[]; httpStatus?: number; reason?: string; error?: string }>;
  testConnection?(provider: string, apiKey?: string | null, override?: ProviderProbeOverrideInput): Promise<{ ok: boolean; latencyMs?: number; httpStatus?: number; reason?: string; error?: string }>;
  queryAudit?(filter: object): Promise<unknown[]>;
  recentLogs?(opts?: { limit?: number; from?: number; to?: number }): Promise<import('../../electron/preload/api-types.js').RecentLogsResult>;
  diagnosticsPreview?(request: import('../../electron/preload/api-types.js').DiagnosticsExportRequest): Promise<import('../../electron/preload/api-types.js').DiagnosticsPreview>;
  diagnosticsExport?(input: { request: import('../../electron/preload/api-types.js').DiagnosticsExportRequest; previewToken: string }): Promise<import('../../electron/preload/api-types.js').DiagnosticsExportResult>;
  diagnosticsListSessions?(): Promise<import('../../electron/preload/api-types.js').DiagnosticsSessionOption[]>;
  listDiagnosticsExports?(): Promise<DiagnosticsExportRecord[]>;
  showDiagnosticsInFolder?(input: { bundleId: string }): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  listUserSkills?: SkillsPaneApi['listUserSkills'];
  previewUserSkill?: SkillsPaneApi['previewUserSkill'];
  chooseSkillFolder?: SkillsPaneApi['chooseSkillFolder'];
  importUserSkill?: SkillsPaneApi['importUserSkill'];
  uninstallUserSkill?: SkillsPaneApi['uninstallUserSkill'];
  openUserSkillsDir?: SkillsPaneApi['openUserSkillsDir'];
  saveDocumentParseSettings?(partial: { idleMinutes: number; keepResident: boolean }): Promise<{ ok: true }>;
  listDocumentParseModules?(): Promise<Array<{
    id: string;
    label: string;
    bundled?: boolean;
    installed: boolean;
    canDownload: boolean;
  }>>;
  retryDocumentParse?(): Promise<{ ok: true }>;
  importDocumentParseModule?(path?: string): Promise<{ ok: boolean; error?: string }>;
  downloadDocumentParseModule?(id: string): Promise<{ ok: boolean; error?: string }>;
  getDocumentParse?(): Promise<{
    status: 'stopped' | 'starting' | 'parsing' | 'idle' | 'resident';
    waiting: unknown[];
  }>;
  // 记忆：全部可选，避免破坏既有调用方与测试 mock。
  listMemories?: SparkiiApi['listMemories'];
  addMemory?: SparkiiApi['addMemory'];
  updateMemory?: SparkiiApi['updateMemory'];
  deleteMemory?: SparkiiApi['deleteMemory'];
  resolvePending?: SparkiiApi['resolvePending'];
  archiveProject?: SparkiiApi['archiveProject'];
  getMemorySettings?: SparkiiApi['getMemorySettings'];
  saveMemorySettings?: SparkiiApi['saveMemorySettings'];
  rebuildMemoryIndex?: SparkiiApi['rebuildMemoryIndex'];
  repairProjectMemory?: SparkiiApi['repairProjectMemory'];
  searchMemory?: SparkiiApi['searchMemory'];
  // 自动更新：全部可选，避免破坏既有调用方与测试 mock。
  getAppVersion?: SparkiiApi['getAppVersion'];
  getUpdateState?: SparkiiApi['getUpdateState'];
  checkForUpdate?: SparkiiApi['checkForUpdate'];
  downloadUpdate?: SparkiiApi['downloadUpdate'];
  cancelDownload?: SparkiiApi['cancelDownload'];
  installUpdate?: SparkiiApi['installUpdate'];
  clearDownloaded?: SparkiiApi['clearDownloaded'];
  deferUpdate?: SparkiiApi['deferUpdate'];
  skipUpdate?: SparkiiApi['skipUpdate'];
  getUpdateSettings?: SparkiiApi['getUpdateSettings'];
  saveUpdateSettings?: SparkiiApi['saveUpdateSettings'];
  resetInstallId?: SparkiiApi['resetInstallId'];
  listTrustedDirs?: () => Promise<TrustedDirView[]>;
  addTrustedDir?: (path: string) => Promise<{ ok: true; entry: TrustedDirView } | { ok: false; error: { code: string; message: string } }>;
  removeTrustedDir?: (path: string) => Promise<{ ok: boolean }>;
  listSessionApprovals?: () => Promise<SessionApprovalView[]>;
  revokeSessionApproval?: (input: { sessionId: string; kind: 'shell' | 'tool'; toolName?: string; resourceKey?: string }) => Promise<{ ok: boolean; revoked?: boolean }>;
  revokeAllSessionApprovals?: (sessionId: string) => Promise<{ ok: boolean; revoked?: number }>;
  chooseWorkspace?: (opts?: { defaultPath?: string }) => Promise<{ path?: string }>;
  on?: SparkiiApi['on'];
}

export interface SettingsViewProps {
  api?: SettingsApi;
  onExportAudit?(jsonl: string): void;
  /**
   * 首次挂载时落在哪个 pane。状态栏更新徽标的落点是「软件更新」，
   * 若只是跳到设置页却停在「大模型连接」，用户还得自己找一遍。
   * 非法值一律忽略并回到默认 pane，绝不因为外部传了个怪字符串就白屏。
   */
  initialPane?: string;
  /**
   * 已挂载时的「打开某个 pane」请求（命令面板的审计、状态栏更新 pill）。
   * `initialPane` 只在 useState 初始化时读一次，人已经在设置里时再请求不会生效 ——
   * 所以这里带一个自增的 `nonce`：同一个 pane 连请两次也算两次新请求。
   */
  paneRequest?: SettingsPaneRequest;
  /**
   * 审计数据的版本号：审批决定后由 App 自增，审计 pane 据此重拉
   * （正停在审计页时也要看到新记录，不能指望用户离开再进）。
   */
  auditRevision?: number;
  /**
   * 主题选择。真源在宿主 App（themeChoice + setTheme），抽屉与这里显示同一份；
   * 不传时（单测 / 单独渲染）才自己读一次存档，避免外观 pane 变成死控件。
   */
  themeChoice?: ThemeChoice;
  onThemeChange?(choice: ThemeChoice): void;
  /** 登录门的入口：由宿主 App 控制（设置里的「登录 / 重新登录」）。 */
  onOpenPlatformLogin?(): void;
  /** 打开诊断包导出对话框（关于 / 账号与平台入口）。 */
  onOpenDiagnosticsExport?(opts?: { problemCode?: string }): void;
}

/** 一次「打开设置并落到某页」的请求：`nonce` 自增，重复请求同一个 pane 也再生效。 */
export interface SettingsPaneRequest {
  pane?: string;
  nonce: number;
}

const PANE_GROUPS = [
  { label: '账号与平台', panes: ['account'] as const },
  { label: '模型与知识', panes: ['llm', 'knowledge', 'memory', 'documentParse'] as const },
  { label: '运行', panes: ['runtime', 'skills', 'permissions'] as const },
  { label: '记录与更新', panes: ['audit', 'update'] as const },
  { label: '外观与关于', panes: ['appearance', 'about'] as const },
];

const PANES = PANE_GROUPS.flatMap((group) => group.panes);
type Pane = (typeof PANES)[number];

const PANE_LABELS: Record<Pane, string> = {
  account: '账号与平台',
  llm: '大模型连接',
  knowledge: '知识与数据',
  memory: '记忆',
  documentParse: '文档解析',
  runtime: '智能体与运行',
  skills: '技能',
  permissions: '权限与审批',
  audit: '审计',
  update: '软件更新',
  appearance: '外观',
  about: '关于',
};

const DEFAULT_PANE: Pane = 'llm';
const isKnownPane = (v: unknown): v is Pane =>
  typeof v === 'string' && (PANES as readonly string[]).includes(v);

const ROUTE_TASKS = [
  { key: 'chat', label: '对话' },
  { key: 'extract', label: '抽取' },
  { key: 'report', label: '报告' },
  { key: 'default', label: '默认' },
  { key: 'memory', label: '记忆' },
] as const;

type ConnStatus = { cls: '' | 'ok' | 'fail' | 'wait'; text: string };
type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface LlmState {
  providerId: string;
  customProviders: CustomProvider[];
  customBaseUrl: string;
  customApi: 'openai-completions' | 'anthropic-messages';
  apiKey: string;
  defaultModel: string;
  defaultThinkingLevel: string;
  routes: Record<string, string>;
}

const EMPTY_LLM: LlmState = {
  providerId: '',
  customProviders: [],
  customBaseUrl: '',
  customApi: 'openai-completions',
  apiKey: '',
  defaultModel: '',
  defaultThinkingLevel: '',
  routes: {},
};

interface RuntimeState {
  maxAgents: number;
  queueEnabled: boolean;
  chatDetailLevel: ChatDetailLevel;
  logLevel: LogLevel;
}

const DEFAULT_RUNTIME: RuntimeState = {
  maxAgents: 4,
  queueEnabled: true,
  chatDetailLevel: 'standard',
  logLevel: 'info',
};

function probeError(r: { reason?: string; error?: string }): string {
  if (r.reason === 'unauthorized') return r.error ?? 'API Key 无效或未授权';
  if (r.reason === 'unreachable') return `网络不可达：${r.error ?? '未知错误'}`;
  if (r.reason === 'unsupported') return r.error ?? '该服务商未提供 /models 端点';
  return r.error ?? '连接失败';
}

/**
 * IPC reject（路由没注册、主进程抛异常）和「服务商回了错」是两件事：
 * 前者以前根本没人接，于是按钮永远转不停。这里把异常也转成同样可读的原因，
 * 顺手把可能混进来的凭据片段脱敏。
 */
function probeFailureText(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const text = redactSecret(raw).trim();
  return text || '无法连接到主进程，请重试';
}

export function SettingsView(props: SettingsViewProps) {
  const { api, onExportAudit } = props;
  const { reportError } = useErrors();
  const [pane, setPane] = useState<Pane>(isKnownPane(props.initialPane) ? props.initialPane : DEFAULT_PANE);
  // 宿主没接线时的兑底：读一次存档、写回同一份 localStorage。
  const [standaloneTheme, setStandaloneTheme] = useState<ThemeChoice>(() => readSavedTheme());
  const themeChoice = props.themeChoice ?? standaloneTheme;
  const changeTheme = (next: ThemeChoice) => {
    if (props.onThemeChange) {
      props.onThemeChange(next);
      return;
    }
    setTheme(next);
    setStandaloneTheme(next);
  };
  const [entries, setEntries] = useState<ProviderEntry[]>([]);
  // 平台模型路由：只读展示，空串表示平台未提供、继续用本机手配（不阻断登录）。
  const [platformGateway, setPlatformGateway] = useState<PlatformStatusView | null>(null);
  useEffect(() => {
    let cancelled = false;
    void api?.platformStatus?.().then((value) => { if (!cancelled) setPlatformGateway(value); }).catch(() => undefined);
    const off = api?.on?.('platform-status', (payload) => {
      if (!cancelled) setPlatformGateway(payload as PlatformStatusView);
    });
    return () => { cancelled = true; off?.(); };
  }, [api]);
  const retryPlatformLlm = async () => {
    try { await api?.platformLlmRetry?.(); }
    finally {
      try {
        const next = await api?.platformStatus?.();
        if (next) setPlatformGateway(next);
      } catch { /* ignore */ }
    }
  };
  const configureLocalModel = async () => {
    try { await api?.platformLlmUseLocal?.(); }
    finally {
      try {
        const next = await api?.platformStatus?.();
        if (next) setPlatformGateway(next);
      } catch { /* ignore */ }
    }
  };
  const [llm, setLlm] = useState<LlmState>(EMPTY_LLM);
  const [llmSaved, setLlmSaved] = useState<LlmState>(EMPTY_LLM);
  const [llmDirty, setLlmDirty] = useState(false);
  const [llmSaving, setLlmSaving] = useState(false);
  const [llmError, setLlmError] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [info, setInfo] = useState('尚未连接 IPC');
  const [connStatus, setConnStatus] = useState<ConnStatus>({ cls: '', text: '未测试' });
  const [fetching, setFetching] = useState(false);
  const [testing, setTesting] = useState(false);
  // 拉模型 / 测试连接共用一个代际计数器：切服务商就作废在飞的旧请求，
  // 否则旧响应回来会把新服务商的状态盖掉。
  const probeGen = useRef(0);
  const [probeErrorText, setProbeErrorText] = useState('');
  const [runtime, setRuntime] = useState<RuntimeState>(DEFAULT_RUNTIME);
  const [runtimeSaved, setRuntimeSaved] = useState<RuntimeState>(DEFAULT_RUNTIME);
  const [runtimeDirty, setRuntimeDirty] = useState(false);
  const [runtimeSaving, setRuntimeSaving] = useState(false);
  const [runtimeError, setRuntimeError] = useState('');
  const [runtimeInfo, setRuntimeInfo] = useState('');
  const [settingsNotice, setSettingsNotice] = useState<{ message: string; errorCode?: string; retry?: () => void } | null>(null);
  const [logRows, setLogRows] = useState<RecentLogRow[]>([]);
  const [logError, setLogError] = useState<{ code: string; message: string } | null>(null);
  const [logLoaded, setLogLoaded] = useState(false);
  const [exportHistory, setExportHistory] = useState<DiagnosticsExportRecord[]>([]);
  const [exportHistoryError, setExportHistoryError] = useState('');
  const [appVersion, setAppVersion] = useState('');
  const [childDirty, setChildDirty] = useState<Record<string, boolean>>({});
  const [managedKnowledgeNotice, setManagedKnowledgeNotice] = useState(false);
  const confirm = useConfirmModal();

  const active = entries.find((e) => e.id === llm.providerId);
  const platformLlm = platformGateway?.platformLlm;
  const platformState = platformLlm?.state;
  const localFallback = platformGateway?.localFallback ?? 'on';
  const isPlatformA = platformState === 'A' && platformLlm?.localMode !== true;
  const platformManagedA = platformGateway?.managed === true && isPlatformA;
  const localFallbackOff = (platformState === 'B' || platformState === 'D') && localFallback === 'off';
  const showLocalControls = !platformManagedA && !localFallbackOff;

  useEffect(() => {
    if (!api?.getSettings || !api?.listProviders) return;
    Promise.all([api.getSettings(), api.listProviders(), api.getAppVersion?.()])
      .then(([raw, providerEntries, version]) => {
        setEntries(providerEntries);
        const s = (raw ?? {}) as Record<string, unknown>;
        const providerId = typeof s.activeProviderId === 'string' ? s.activeProviderId : (providerEntries[0]?.id ?? '');
        const activeEntry = providerEntries.find((e) => e.id === providerId);
        const nextLlm: LlmState = {
          providerId,
          customProviders: Array.isArray(s.providers) ? (s.providers as CustomProvider[]) : [],
          customBaseUrl: activeEntry?.kind === 'custom' ? activeEntry.baseUrl : '',
          customApi: activeEntry?.api ?? 'openai-completions',
          apiKey: typeof s.apiKey === 'string' ? s.apiKey : '',
          defaultModel: typeof s.defaultModel === 'string' ? s.defaultModel : '',
          defaultThinkingLevel: typeof s.defaultThinkingLevel === 'string' ? s.defaultThinkingLevel : '',
          routes: s.routes && typeof s.routes === 'object' ? (s.routes as Record<string, string>) : {},
        };
        setLlm(nextLlm);
        setLlmSaved(nextLlm);
        setLlmDirty(false);
        const rawMaxAgents = typeof s.maxAgents === 'number' && Number.isFinite(s.maxAgents) ? s.maxAgents : 4;
        const nextRuntime: RuntimeState = {
          maxAgents: rawMaxAgents,
          queueEnabled: typeof s.queueEnabled === 'boolean' ? s.queueEnabled : true,
          chatDetailLevel: isChatDetailLevel(s.chatDetailLevel) ? s.chatDetailLevel : 'standard',
          logLevel: typeof s.logLevel === 'string' && ['debug', 'info', 'warn', 'error'].includes(s.logLevel)
            ? s.logLevel as LogLevel
            : 'info',
        };
        setRuntime(nextRuntime);
        setRuntimeSaved(nextRuntime);
        setRuntimeDirty(false);
        if (typeof version === 'string') setAppVersion(version);
        setInfo('已加载本机配置');
      })
      .catch(() => {
        setInfo('配置加载失败');
        reportError('配置加载失败', { source: '系统设置' });
      });
  }, [api]);

  const patchLlm = (patch: Partial<LlmState>) => {
    setLlm((prev) => ({ ...prev, ...patch }));
    setLlmDirty(true);
    setLlmError('');
  };

  const patchRuntime = (patch: Partial<RuntimeState>) => {
    setRuntime((prev) => ({ ...prev, ...patch }));
    setRuntimeDirty(true);
    setRuntimeError('');
  };

  const switchProvider = (id: string) => {
    const next = entries.find((e) => e.id === id);
    // 旧一代的拉取/测试还在飞：直接作废，连按钮忙态一起清掉。
    probeGen.current += 1;
    setFetching(false);
    setTesting(false);
    setProbeErrorText('');
    setLlm((prev) => ({
      ...prev,
      providerId: id,
      apiKey: '',
      ...(next?.kind === 'custom' ? { customBaseUrl: next.baseUrl, customApi: next.api ?? 'openai-completions' } : {}),
    }));
    setLlmDirty(true);
    setLlmError('');
    setModels([]);
    setConnStatus({ cls: '', text: '未测试' });
    setInfo(`当前节点：${id}`);
    api?.getApiKey?.(id)
      .then((k) => setLlm((prev) => (prev.providerId === id ? { ...prev, apiKey: k ?? '' } : prev)))
      .catch(() => setLlm((prev) => (prev.providerId === id ? { ...prev, apiKey: '' } : prev)));
  };

  /**
   * 测试与拉模型都打**当前表单值**：地址、API 类型、Key 都取本页输入，
   * 这样「新填了地址/Key 但还没保存」也能测。Key 为空时传 null，
   * 由主进程回退到已保存的 Key（不会把 Keyring 里的内容读到 renderer）。
   */
  const probeTarget = () => {
    const apiKey = llm.apiKey.trim();
    const override = active?.kind === 'custom' && llm.customBaseUrl.trim()
      ? { baseUrl: llm.customBaseUrl.trim(), api: llm.customApi }
      : undefined;
    return { providerId: llm.providerId, apiKey: apiKey || null, override };
  };

  const fetchModels = async () => {
    if (!api?.listModels) { setInfo('IPC 未连接，无法拉取模型'); reportError('IPC 未连接，无法拉取模型', { source: '系统设置' }); return; }
    const gen = ++probeGen.current;
    const target = probeTarget();
    setFetching(true);
    setProbeErrorText('');
    setModels([]);
    setConnStatus({ cls: '', text: '未测试' });
    try {
      const r = await api.listModels(target.providerId, target.apiKey, target.override);
      if (gen !== probeGen.current) return;
      if (r.ok && r.models) {
        setModels(r.models);
        setInfo(`已联网拉取 ${r.models.length} 个模型`);
      } else {
        const reason = probeError(r);
        setModels([]);
        setInfo(`拉取失败：${reason}`);
        setProbeErrorText(`拉取失败：${reason}`);
        reportError(`拉取失败：${reason}`, { source: '系统设置' });
      }
    } catch (e) {
      if (gen !== probeGen.current) return;
      const reason = probeFailureText(e);
      setModels([]);
      setInfo(`拉取失败：${reason}`);
      setProbeErrorText(`拉取失败：${reason}`);
      reportError(`拉取失败：${reason}`, { source: '系统设置' });
    } finally {
      // 只有当代请求才复位忙态；旧一代早就被 switchProvider 清过了。
      if (gen === probeGen.current) setFetching(false);
    }
  };

  const testConnection = async () => {
    if (!api?.testConnection) { setInfo('IPC 未连接，无法测试'); reportError('IPC 未连接，无法测试', { source: '系统设置' }); return; }
    const gen = ++probeGen.current;
    const target = probeTarget();
    setTesting(true);
    setProbeErrorText('');
    setConnStatus({ cls: 'wait', text: '连接中…' });
    try {
      const r = await api.testConnection(target.providerId, target.apiKey, target.override);
      if (gen !== probeGen.current) return;
      if (r.ok) {
        setConnStatus({ cls: 'ok', text: `已连接 · ${r.latencyMs ?? 0}ms` });
        setInfo('测试完成：端点可达，Key 有效');
      } else {
        const reason = probeError(r);
        setConnStatus({ cls: 'fail', text: reason });
        setInfo('测试失败');
        setProbeErrorText(reason);
        reportError(reason, { source: '系统设置' });
      }
    } catch (e) {
      if (gen !== probeGen.current) return;
      const reason = probeFailureText(e);
      setConnStatus({ cls: 'fail', text: reason });
      setInfo('测试失败');
      setProbeErrorText(reason);
      reportError(reason, { source: '系统设置' });
    } finally {
      if (gen === probeGen.current) setTesting(false);
    }
  };

  const notifySettingsFailure = (raw: string, retry: () => void) => {
    setSettingsNotice({ message: `设置保存失败：${raw}`, errorCode: 'SETTINGS_SAVE_FAILED', retry });
  };

  const saveLlm = async () => {
    if (!api?.saveSettings) { setLlmError('IPC 未连接，无法保存'); reportError('IPC 未连接，无法保存', { source: '系统设置' }); notifySettingsFailure('IPC 未连接，无法保存', () => { void saveLlm(); }); return; }
    const nextCustom = active?.kind === 'custom'
      ? [...llm.customProviders.filter((p) => p.id !== llm.providerId), { id: llm.providerId, name: active.name, baseUrl: llm.customBaseUrl, api: llm.customApi }]
      : llm.customProviders;
    setLlmSaving(true);
    setLlmError('');
    try {
      const result = await api.saveSettings({
        activeProviderId: llm.providerId,
        providers: nextCustom,
        defaultModel: llm.defaultModel,
        defaultThinkingLevel: llm.defaultThinkingLevel,
        routes: llm.routes,
        apiKey: llm.apiKey,
      }) as { ok?: boolean; error?: string } | undefined;
      if (result && result.ok === false) {
        setLlmError(result.error ?? '设置未保存');
        setInfo('设置未保存');
        reportError(result.error ?? '设置未保存', { source: '系统设置' });
        notifySettingsFailure(result.error ?? '设置未保存', () => { void saveLlm(); });
        return;
      }
      const saved: LlmState = { ...llm, customProviders: nextCustom };
      setLlm(saved);
      setLlmSaved(saved);
      setLlmDirty(false);
      setSettingsNotice(null);
      setInfo('设置已保存');
    } catch (e) {
      setLlmError('保存失败，请稍后重试');
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
      notifySettingsFailure(e instanceof Error ? e.message : '保存失败，请稍后重试', () => { void saveLlm(); });
    } finally {
      setLlmSaving(false);
    }
  };

  const saveRuntime = async () => {
    if (!api?.saveSettings) { setRuntimeError('IPC 未连接，无法保存'); reportError('IPC 未连接，无法保存', { source: '系统设置' }); notifySettingsFailure('IPC 未连接，无法保存', () => { void saveRuntime(); }); return; }
    setRuntimeSaving(true);
    setRuntimeError('');
    try {
      const result = await api.saveSettings({
        maxAgents: runtime.maxAgents,
        queueEnabled: runtime.queueEnabled,
        chatDetailLevel: runtime.chatDetailLevel,
        logLevel: runtime.logLevel,
      }) as { ok?: boolean; error?: string } | undefined;
      if (result && result.ok === false) {
        setRuntimeError(result.error ?? '设置未保存');
        setRuntimeInfo('设置未保存');
        reportError(result.error ?? '设置未保存', { source: '系统设置' });
        notifySettingsFailure(result.error ?? '设置未保存', () => { void saveRuntime(); });
        return;
      }
      setRuntimeSaved(runtime);
      setRuntimeDirty(false);
      setSettingsNotice(null);
      setRuntimeInfo('设置已保存');
    } catch (e) {
      setRuntimeError('保存失败，请稍后重试');
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
      notifySettingsFailure(e instanceof Error ? e.message : '保存失败，请稍后重试', () => { void saveRuntime(); });
    } finally {
      setRuntimeSaving(false);
    }
  };

  const refreshLogs = async () => {
    setLogLoaded(true);
    if (!api?.recentLogs) {
      setLogRows([]);
      setLogError({ code: 'DIAG_ERROR_STORE_UNAVAILABLE', message: '日志暂时不可读取' });
      return;
    }
    try {
      const result = await api.recentLogs({ limit: 100 });
      if (result && result.ok === true && Array.isArray(result.rows)) {
        setLogRows(result.rows);
        setLogError(null);
      } else if (result && result.ok === false) {
        setLogRows([]);
        setLogError({ code: String(result.code ?? 'DIAG_ERROR_STORE_UNAVAILABLE'), message: String(result.message ?? '日志暂时不可读取') });
      } else {
        setLogRows([]);
        setLogError(null);
      }
    } catch (e) {
      setLogRows([]);
      setLogError({ code: 'DIAG_ERROR_STORE_UNAVAILABLE', message: e instanceof Error ? e.message : '日志暂时不可读取' });
    }
  };

  const paneDirty = (p: Pane): boolean => {
    if (p === 'llm') return llmDirty;
    if (p === 'runtime') return runtimeDirty;
    return childDirty[p] === true;
  };

  // 平台托管时本机没有可配置的知识库/数据项：导航与渲染都隐藏该页，
  // 任何入口（initialPane / paneRequest / 状态切换）落到 knowledge 都落「账号与平台」并解释原因。
  const platformManaged = platformGateway?.managed === true;
  const divertedFromKnowledge = platformManaged && pane === 'knowledge';
  const activePane: Pane = divertedFromKnowledge ? 'account' : pane;
  useEffect(() => {
    if (activePane !== 'runtime' || !api?.listDiagnosticsExports) return undefined;
    let cancelled = false;
    setExportHistoryError('');
    void api.listDiagnosticsExports().then((rows) => {
      if (!cancelled) setExportHistory(Array.isArray(rows) ? rows : []);
    }).catch((e) => {
      if (!cancelled) setExportHistoryError(e instanceof Error ? e.message : '导出历史读取失败');
    });
    return () => { cancelled = true; };
  }, [activePane, api]);

  const feedbackCard = (testId: string, title = '反馈与支持') => (
    <SettingsSection title={title}>
      <div className="settings-actions" data-testid={testId}>
        <Button variant="primary" size="sm" data-testid={`${testId}-report`} onClick={() => props.onOpenDiagnosticsExport?.()}>反馈问题</Button>
        <Button variant="secondary" size="sm" data-testid={`${testId}-export`} onClick={() => props.onOpenDiagnosticsExport?.()}>导出诊断包</Button>
      </div>
      <p className="ui-muted">遇到问题可导出诊断包发给支持。诊断包保存在本机，需要你自行发给支持，不会自动上传；默认不含对话内容和文件名。</p>
    </SettingsSection>
  );

  // 跳转与解释提示必须同一次 render 出现：pane 归一化到 account 由 effect 完成，
  // 若只等 effect 里的 state 置位，中间会闪出一帧「已是账号页却无解释」。
  const showManagedKnowledgeNotice = platformManaged && (managedKnowledgeNotice || divertedFromKnowledge);

  useEffect(() => {
    if (platformManaged && pane === 'knowledge') {
      setManagedKnowledgeNotice(true);
      setPane('account');
    } else if (!platformManaged) {
      setManagedKnowledgeNotice(false);
    }
  }, [platformManaged, pane]);

  const goPane = (next: Pane) => {
    const diverted = platformManaged && next === 'knowledge';
    const target: Pane = diverted ? 'account' : next;
    if (target === pane) {
      if (diverted) setManagedKnowledgeNotice(true);
      return;
    }
    const from = pane;
    const perform = () => {
      if (from === 'llm') { setLlm(llmSaved); setLlmDirty(false); setLlmError(''); }
      if (from === 'runtime') { setRuntime(runtimeSaved); setRuntimeDirty(false); setRuntimeError(''); }
      setChildDirty((prev) => ({ ...prev, [from]: false }));
      if (diverted) setManagedKnowledgeNotice(true);
      else if (target === 'account') setManagedKnowledgeNotice(false);
      setPane(target);
    };
    if (!paneDirty(from)) {
      perform();
      return;
    }
    void confirm.ask({
      title: '放弃未保存的更改？',
      confirmLabel: '放弃更改',
      danger: true,
      children: <p>当前页面有未保存的更改，离开将丢弃这些更改。</p>,
    }).then((ok) => { if (ok) perform(); });
  };

  /**
   * 已挂载时的深链：命令面板「打开审计记录」（pane=audit）、状态栏更新 pill（pane=update）
   * 在设置页已经打开时也必须落到位。initialPane 只在 useState 初始化时读一次，管不到这种情况。
   * 请求号自增，所以重复请求同一个 pane 也算新请求；非法 pane 回默认页，与 initialPane 同语义。
   * 走 goPane 而不是直接 setPane：脏页仍然先问一句，不悄悄丢掉未保存的改动。
   */
  const consumedPaneRequest = useRef(0);
  useEffect(() => {
    const request = props.paneRequest;
    if (!request || request.nonce === consumedPaneRequest.current) return;
    consumedPaneRequest.current = request.nonce;
    goPane(isKnownPane(request.pane) ? request.pane : DEFAULT_PANE);
  }, [props.paneRequest]);

  const accountLive = platformGateway?.state === 'live';
  const accountEmail = platformGateway?.email?.trim() ?? '';
  const accountFullIdentity = accountEmail || platformGateway?.displayName?.trim() || '已登录';
  const accountIdentity = accountLive
    ? (accountEmail ? maskAccountEmail(accountEmail) : (platformGateway?.displayName?.trim() || '已登录'))
    : '未登录';
  const nav = (
    <>
      {PANE_GROUPS.map((group) => {
        const panes = group.panes.filter((p) => !(platformManaged && p === 'knowledge'));
        if (panes.length === 0) return null;
        return (
          <SettingsNavGroup key={group.label} label={group.label}>
            {panes.map((p) => (
              <SettingsNavItem
                key={p}
                label={PANE_LABELS[p]}
                active={activePane === p}
                onClick={() => goPane(p)}
                meta={p === 'account' ? (
                  <span
                    data-testid="settings-nav-account-meta"
                    className={accountLive ? 'settings-nav-account-id' : 'settings-nav-account-badge'}
                    title={accountLive ? accountFullIdentity : accountIdentity}
                  >
                    {accountIdentity}
                  </span>
                ) : undefined}
              />
            ))}
          </SettingsNavGroup>
        );
      })}
    </>
  );

  return (
    <>
    {settingsNotice && (
      <ErrorNotice
        message={settingsNotice.message}
        errorCode={settingsNotice.errorCode}
        onClose={() => setSettingsNotice(null)}
        onRetry={settingsNotice.retry}
        testId="settings-error-notice"
      />
    )}
    <SettingsLayout nav={nav}>
      {activePane === 'llm' && (
        <>
          <SettingsPageHeader title="大模型连接" />
          {platformManagedA && (
            <SettingsSection title="平台模型">
              <SettingsRow label="平台模型">
                <span className="ui-kv" data-testid="platform-model-name">{platformLlm?.model}</span>
              </SettingsRow>
              <SettingsRow label="任务路由">
                <span className="ui-muted" data-testid="platform-routing-readonly">
                  由平台统一提供，本机任务路由与模型配置不生效
                </span>
              </SettingsRow>
              {platformLlm?.http && (
                <SettingsRow label="传输提示">
                  <span className="ui-muted" data-testid="platform-http-warning">平台模型路由未加密（http）</span>
                </SettingsRow>
              )}
            </SettingsSection>
          )}
          {!isPlatformA && platformLlm && (platformState === 'B' || platformState === 'D' || platformState === 'unavailable') && (
            <SettingsSection title="平台模型路由">
              {platformState === 'B' && (
                <SettingsRow label="平台模型路由">
                  <span data-testid="platform-llm-b-message">平台未提供模型路由</span>
                </SettingsRow>
              )}
              {platformState === 'D' && (
                <SettingsRow label="平台模型路由">
                  <span data-testid="platform-llm-d-message">平台连接已断开</span>
                </SettingsRow>
              )}
              {platformState === 'unavailable' && (
                <SettingsRow label="平台模型路由">
                  <span data-testid="platform-llm-unavailable-message">
                    {platformLlm.error?.code === 'desktop_key_revoked' || platformLlm.error?.code === 'client_api_key_decrypt_failed'
                      ? (platformLlm.error.message ?? '配置暂不可用，重试')
                      : '配置暂不可用，重试'}
                  </span>
                </SettingsRow>
              )}
              {platformLlm.http && (
                <SettingsRow label="传输提示">
                  <span className="ui-muted" data-testid="platform-http-warning">平台模型路由未加密（http）</span>
                </SettingsRow>
              )}
              {localFallbackOff ? (
                <SettingsRow label="本地模型后备">
                  <span className="ui-muted" data-testid="platform-llm-fallback-off">
                    管理员已关闭本地模型后备，请稍后重试或联系管理员
                  </span>
                </SettingsRow>
              ) : (
                <SettingsRow label="本地模型后备">
                  <div className="settings-actions">
                    {platformState !== 'B' && (
                      <Button size="sm" onClick={() => void retryPlatformLlm()} data-testid="platform-llm-retry">重试</Button>
                    )}
                    {(platformState === 'B' || platformState === 'D' || platformState === 'unavailable') && (
                      <Button size="sm" onClick={() => void configureLocalModel()} data-testid="platform-configure-local">配置本地模型</Button>
                    )}
                  </div>
                </SettingsRow>
              )}
              {localFallbackOff && (
                <SettingsRow label="重试">
                  <Button size="sm" onClick={() => void retryPlatformLlm()} data-testid="platform-llm-retry">重试</Button>
                </SettingsRow>
              )}
            </SettingsSection>
          )}
          {showLocalControls && (
          <SettingsSection title="连接">
            <SettingsRow label="服务商">
              <SelectMenu
                data-testid="provider-select"
                aria-label="服务商"
                value={llm.providerId}
                options={entries.map((e) => ({ value: e.id, label: e.name }))}
                onChange={switchProvider}
              />
            </SettingsRow>
            {active?.kind === 'custom' && (
              <>
                <SettingsRow label="接口地址(Base URL)">
                  <TextArea data-testid="base-url-input" className="settings-url" rows={2} spellCheck={false} value={llm.customBaseUrl} onChange={(e) => patchLlm({ customBaseUrl: e.target.value })} />
                </SettingsRow>
                <SettingsRow label="API 类型">
                  <SelectMenu
                    aria-label="API 类型"
                    value={llm.customApi}
                    options={[
                      { value: 'openai-completions', label: 'openai-completions' },
                      { value: 'anthropic-messages', label: 'anthropic-messages' },
                    ]}
                    onChange={(next) => patchLlm({ customApi: next as LlmState['customApi'] })}
                  />
                </SettingsRow>
              </>
            )}
            <SettingsRow label="API Key">
              <TextField
                data-testid="api-key-input"
                type="password"
                value={llm.apiKey}
                onChange={(e) => patchLlm({ apiKey: e.target.value })}
                placeholder="本地端点可留空"
              />
            </SettingsRow>
          </SettingsSection>
          )}

          {!platformManagedA && (
          <SettingsSection title="模型与路由">
            {platformGateway?.managed && !platformLlm && (
              <SettingsRow label="平台模型路由">
                <span className="ui-muted" data-testid="platform-model-routing">
                  {platformGateway.gatewayBaseUrl
                    ? '由平台提供'
                    : '平台未提供模型路由，使用本机配置'}
                </span>
              </SettingsRow>
            )}
            {showLocalControls && (
            <SettingsRow label="默认模型">
              <SelectMenu
                data-testid="default-model-select"
                aria-label="默认模型"
                value={llm.defaultModel}
                options={[
                  { value: '', label: '未设置（使用路由“默认”）' },
                  ...(llm.defaultModel && !models.includes(llm.defaultModel) ? [{ value: llm.defaultModel, label: llm.defaultModel }] : []),
                  ...models.map((m) => ({ value: m, label: m })),
                ]}
                onChange={(next) => patchLlm({ defaultModel: next })}
              />
            </SettingsRow>
            )}
            <SettingsRow label="默认思考强度">
              <SelectMenu
                data-testid="default-thinking-select"
                aria-label="默认思考强度"
                value={llm.defaultThinkingLevel}
                options={[
                  { value: '', label: '跟随 SDK 默认（中）' },
                  ...THINKING_LEVELS.map((l) => ({ value: l, label: thinkingLevelLabel(l) })),
                ]}
                onChange={(next) => patchLlm({ defaultThinkingLevel: next })}
              />
            </SettingsRow>
            {!localFallbackOff && (
            <SettingsRow label="任务路由" description="未指定的任务跟随默认模型。">
              <div className="settings-routes">
                {ROUTE_TASKS.map(({ key, label }) => (
                  <div key={key} className="settings-route-row">
                    <span className="settings-route-label">{label}</span>
                    <SelectMenu
                      className="route-select"
                      data-testid={`route-select-${key}`}
                      aria-label={label}
                      value={llm.routes[key] ?? ''}
                      options={[
                        { value: '', label: '跟随默认模型' },
                        ...models.map((m) => ({ value: m, label: m })),
                      ]}
                      onChange={(next) => patchLlm({ routes: { ...llm.routes, [key]: next } })}
                    />
                  </div>
                ))}
              </div>
            </SettingsRow>
            )}
          </SettingsSection>
          )}

          {showLocalControls && (
          <>
          <SettingsSection title="连接状态">
            <div className="settings-diagnostic-row">
              <div className="settings-actions">
                <Button onClick={testConnection} disabled={testing || fetching}>{testing ? '测试中…' : '测试连接'}</Button>
                <Button onClick={fetchModels} disabled={fetching || testing}>{fetching ? '拉取中…' : '拉取模型列表（联网）'}</Button>
              </div>
              <span className={`settings-conn settings-conn-${connStatus.cls || 'muted'}`}>{connStatus.text}</span>
            </div>
            {/* 说明清楚：测的是本页填写值，不是磁盘上那份旧配置。 */}
            <p className="ui-muted" data-testid="probe-target-note">
              {active?.kind === 'custom'
                ? '测试与拉取按本页的接口地址、API类型与 Key 发起（改完未保存也能测）；'
                : '测试与拉取按本页的 Key 与当前服务商发起；'}
              {llm.apiKey.trim() ? 'Key 取自上方的输入框。' : 'Key 留空时使用已保存的 Key。'}
            </p>
            {probeErrorText ? (
              <p className="settings-probe-error" role="alert" data-testid="probe-error">{probeErrorText}</p>
            ) : null}
          </SettingsSection>

          <SettingsSection title="模型列表">
            <div className="settings-models">
              {models.length === 0 && <div className="ui-muted">尚未拉取模型</div>}
              {models.map((m) => <div key={m} className="settings-model">{m}</div>)}
            </div>
          </SettingsSection>
          </>
          )}

          {!platformManagedA && (
          <SettingsSaveBar
            dirty={llmDirty}
            saving={llmSaving}
            status={info}
            error={llmError}
            onSave={() => void saveLlm()}
          />
          )}
        </>
      )}

      {activePane === 'account' && (
        <>
          <SettingsPageHeader title="账号与平台" />
          {feedbackCard('account-feedback-card')}
          {showManagedKnowledgeNotice && (
            <p className="ui-muted" role="status" data-testid="managed-knowledge-notice">
              当前由平台管理员统一管理知识与数据，本机无需配置；如需调整请联系平台管理员。
            </p>
          )}
          <PlatformSection api={api} onOpenLogin={props.onOpenPlatformLogin} />
        </>
      )}
      {activePane === 'knowledge' && (
        <SettingsKnowledgePane
          api={api}
          onDirtyChange={(dirty) => setChildDirty((prev) => (prev.knowledge === dirty ? prev : { ...prev, knowledge: dirty }))}
        />
      )}
      {activePane === 'memory' && <SettingsMemoryPane api={api} />}
      {activePane === 'documentParse' && (
        <SettingsDocumentParsePane
          api={api}
          onDirtyChange={(dirty) => setChildDirty((prev) => (prev.documentParse === dirty ? prev : { ...prev, documentParse: dirty }))}
        />
      )}

      {activePane === 'runtime' && (
        <>
          <SettingsPageHeader title="智能体与运行" />
          <SettingsSection title="并发">
            <SettingsRow label="并行智能体上限" description="只约束智能体，不约束文档解析。">
              <SelectMenu
                className="settings-compact"
                aria-label="并行智能体上限"
                value={String(runtime.maxAgents)}
                options={[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ value: String(n), label: String(n) }))}
                onChange={(next) => patchRuntime({ maxAgents: Number(next) })}
              />
            </SettingsRow>
            <SettingsRow label="超出上限时排队">
              <Switch
                checked={runtime.queueEnabled}
                onCheckedChange={(next) => patchRuntime({ queueEnabled: next })}
                label="超出上限时排队"
              />
            </SettingsRow>
          </SettingsSection>

          <SettingsSection title="对话">
            <SettingsRow label="聊天信息详细程度">
              <SelectMenu
                data-testid="chat-detail-level-select"
                aria-label="聊天信息详细程度"
                value={runtime.chatDetailLevel}
                options={CHAT_DETAIL_LEVELS.map((level) => ({ value: level, label: chatDetailLevelLabel(level) }))}
                onChange={(next) => patchRuntime({ chatDetailLevel: next as ChatDetailLevel })}
              />
            </SettingsRow>
          </SettingsSection>

          <SettingsSection title="诊断">
            <SettingsRow label="日志级别">
              <SelectMenu
                data-testid="log-level-select"
                aria-label="日志级别"
                value={runtime.logLevel}
                options={[
                  { value: 'debug', label: '调试' },
                  { value: 'info', label: '信息' },
                  { value: 'warn', label: '警告' },
                  { value: 'error', label: '错误' },
                ]}
                onChange={(next) => patchRuntime({ logLevel: next as LogLevel })}
              />
            </SettingsRow>
            <SettingsRow label="诊断包" description="导出诊断包发给支持；默认不含对话内容和文件名。">
              <div className="settings-actions">
                <Button size="sm" data-testid="runtime-export-diagnostics" onClick={() => props.onOpenDiagnosticsExport?.()}>导出诊断包…</Button>
              </div>
            </SettingsRow>
            {(exportHistory.length > 0 || exportHistoryError) && (
              <div className="settings-diagnostics-history" data-testid="diagnostics-export-history">
                <div className="settings-update-records-title">最近导出</div>
                {exportHistoryError && <div className="ui-muted" role="alert">{exportHistoryError}</div>}
                {!exportHistoryError && exportHistory.slice(0, 5).map((rec, idx) => (
                  <div key={`${rec.bundleId || 'bundle'}-${idx}`} className="settings-diagnostic-row" data-testid="diagnostics-export-history-row">
                    <span>{new Date(rec.ts || 0).toLocaleString('zh-CN')}</span>
                    <span>{rec.action} · {rec.range}</span>
                    {typeof rec.bytes === 'number' && <span>{Math.max(1, Math.round(rec.bytes / 1024))} KB</span>}
                    {rec.problemCodes.length > 0 && <span>{rec.problemCodes.join(' ')}</span>}
                    {rec.errorCode && <span>{rec.errorCode}</span>}
                  </div>
                ))}
              </div>
            )}
            <details className="settings-advanced">
              <summary>高级选项</summary>
              <div className="settings-advanced-body">
                <div className="settings-actions">
                  <Button data-testid="refresh-recent-logs" onClick={() => void refreshLogs()}>刷新运行日志</Button>
                </div>
                {logError && (
                  <div className="settings-logs-error" role="alert" data-testid="recent-logs-error">
                    {logError.code} · {logError.message}
                  </div>
                )}
                {!logError && (logLoaded || logRows.length > 0) && logRows.length === 0 && (
                  <div className="ui-muted" data-testid="recent-logs-empty">暂无日志</div>
                )}
                {!logError && logRows.length > 0 && (
                  <div className="settings-logs" data-testid="recent-logs-list">
                    {logRows.map((r, i) => (
                      <div key={i} className={`settings-log-row settings-log-row--${r.kind}`} data-testid="recent-log-row">
                        <span className="settings-log-time">{new Date(r.ts).toLocaleString('zh-CN')}</span>
                        <span className={`settings-log-level settings-log-level-${r.level}`}>{r.level}</span>
                        <span className="settings-log-msg">
                          {r.kind === 'diag'
                            ? `${r.event} · ${r.component}${r.errorCode ? ` · ${r.errorCode}` : ''}${r.problemCode ? ` · ${r.problemCode}` : ''}${r.summary ? ` · ${r.summary}` : ''}`
                            : r.summary}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </details>
          </SettingsSection>

          <SettingsSaveBar
            dirty={runtimeDirty}
            saving={runtimeSaving}
            status={runtimeInfo}
            error={runtimeError}
            onSave={() => void saveRuntime()}
          />
        </>
      )}

      {activePane === 'skills' && <SettingsSkillsPane api={api} />}

      {activePane === 'permissions' && <SettingsPermissionsPane api={api} />}

      {activePane === 'appearance' && <SettingsAppearancePane choice={themeChoice} onChange={changeTheme} />}

      {activePane === 'audit' && (
        <>
          <SettingsPageHeader title="审计" />
          {(() => {
            const queryAudit = api?.queryAudit;
            return queryAudit
              ? <AuditView api={{ queryAudit }} onExport={onExportAudit} revision={props.auditRevision} />
              : <div className="ui-muted">审计接口不可用</div>;
          })()}
        </>
      )}

      {activePane === 'update' && (
        <SettingsUpdatePane
          api={api}
          onDirtyChange={(dirty) => setChildDirty((prev) => (prev.update === dirty ? prev : { ...prev, update: dirty }))}
        />
      )}

      {activePane === 'about' && (
        <>
          <SettingsPageHeader title="关于" />
          <SettingsSection>
            <SettingsRow label="产品"><span className="ui-kv">{PRODUCT_NAME}</span></SettingsRow>
            <SettingsRow label="公司"><span className="ui-kv">{COMPANY_NAME}</span></SettingsRow>
            <SettingsRow label="发布渠道"><span className="ui-kv">{RELEASE_CHANNEL}</span></SettingsRow>
            <SettingsRow label="版本"><span className="ui-kv">{appVersion || '—'}</span></SettingsRow>
          </SettingsSection>
          {feedbackCard('about-feedback-card', '反馈与支持')}
        </>
      )}
    </SettingsLayout>
    {confirm.modal}
    </>
  );
}
