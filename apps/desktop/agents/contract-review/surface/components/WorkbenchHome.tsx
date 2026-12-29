import { useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import type { AgentSurfaceActions } from '../../../../src/surface/contract.js';
import {
  CONTRACT_TYPE_LABELS,
  OUR_ROLE_LABELS,
  businessLineLabel,
  contractTypeLabel,
  ourRoleLabel,
  reviewCategoryLabel,
  type BusinessLine,
  type ContractProgress,
  type ContractType,
  type OurRole,
} from '../../../../shared/contract-review/domain.js';
import type {
  ContractConfigViewState,
  ContractPreflightDraftInput,
} from '../../../../shared/contract-review/types-config.js';
import type { ConfigNotice } from '../state/contract-view-state.js';
import {
  configMetaSubtitle,
  configSourceLabel,
  formatBusinessLines,
  formatDateTime,
  formatRoleLabel,
  isLocalScope,
  knowledgeNotice,
  lawLibraryFacts,
  reviewStatusLabel,
  stageSummary,
  syncChipText,
  templateDisplayFromSummary,
} from '../state/contract-view-state.js';
import type {
  ContractReviewWindowApi,
  PreflightUiResponse,
  PreflightUiResult,
  ReviewListItem,
} from '../state/types.js';
import { contractSessionTitle } from '../title.js';
import { ContractTag } from './ContractTag.js';
import { preflightErrorMessage } from '../../../../shared/contract-review/document-errors.js';

export interface ActiveProgressInfo {
  reviewId: string;
  sessionId?: string;
  fileName: string;
  configVersion?: number | null;
  checklistLabel?: string;
  progress: ContractProgress | null;
  status: string;
  documentPath?: string;
}

export interface WorkbenchHomeProps {
  api: ContractReviewWindowApi;
  sessionId: string | null;
  actions: AgentSurfaceActions;
  configState: ContractConfigViewState;
  notice: ConfigNotice | null;
  noticeBusy: boolean;
  onRetryConfig: () => void;
  onCloseNotice: () => void;
  onUpdateNow: () => void;
  updateBusy: boolean;
  onOpenSettings: () => void;
  recent: ReviewListItem[];
  recentLoading: boolean;
  recentError: string | null;
  onRetryRecent: () => void;
  onOpenReview: (item: ReviewListItem) => void;
  legacySessions: ReviewListItem[];
  onOpenLegacySession: (sessionId: string) => void;
  activeProgress: ActiveProgressInfo | null;
  onResumeActive: () => void;
  onReviewStarted: (info: ActiveProgressInfo) => void;
}

type DraftState = {
  contractType: ContractType;
  myRole: OurRole;
  businessLines: BusinessLine[];
  templateId?: string;
};

const ALL_BUSINESS_LINES: BusinessLine[] = ['bim', 'software', 'procurement', 'subcontract', 'other'];
const ALL_CONTRACT_TYPES: ContractType[] = ['bim', 'software', 'procurement', 'subcontract', 'nda', 'service', 'sales', 'lease', 'other'];
const ALL_ROLES: OurRole[] = ['party_a', 'party_b'];

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function kindBadge(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'PDF';
  if (lower.endsWith('.docx') || lower.endsWith('.doc')) return 'DOC';
  if (lower.endsWith('.txt')) return 'TXT';
  return 'FILE';
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatShortTime(value: string | undefined): string {
  if (!value) return '';
  return formatDateTime(value);
}

function templateConfirmText(
  template: ContractConfigViewState['configSummary']['template'] | null | undefined,
  preflight: PreflightUiResult | null,
  configReason?: string,
): { headline: string; sub: string; showNameVersion: boolean; detail: string } {
  const source = preflight?.templateSummary ?? template;
  const reason = ((preflight as any)?.templateCheck?.reason as string | undefined)
    ?? configReason
    ?? ((source?.comparisonEnabled === false) ? 'comparison_disabled' : undefined);
  const display = templateDisplayFromSummary(source, { preflightReason: reason });
  if (display.access === 'forbidden' || display.access === 'missing') {
    return {
      headline: display.statusText,
      sub: `锁定条款 ${display.lockedCount} 条 · 可填字段 ${display.fillableCount} 项`,
      showNameVersion: false,
      detail: `${display.statusText}，已退回基础清单审查（未执行模板检查）`,
    };
  }
  if (display.access === 'none') {
    return {
      headline: display.statusText,
      sub: display.comparisonDisabled ? '未启用模板检查' : '未配置企业模板',
      showNameVersion: false,
      detail: display.comparisonDisabled ? '模板检查未启用' : '未配置模板，模板检查已跳过',
    };
  }
  const name = display.name ?? '企业模板';
  const version = display.version ?? '';
  if (display.comparisonDisabled) {
    return {
      headline: '模板检查未启用',
      sub: `${name}${version ? ` ${version}` : ''} · 锁定 ${display.lockedCount} · 可填 ${display.fillableCount}`,
      showNameVersion: true,
      detail: '模板检查未启用，本次只执行基础清单审查',
    };
  }
  return {
    headline: name,
    sub: `${version ? `${version} · ` : ''}锁定 ${display.lockedCount} · 可填 ${display.fillableCount}`,
    showNameVersion: true,
    detail: `${name}${version ? ` ${version}` : ''} · 锁定 ${display.lockedCount} 条 · 可填 ${display.fillableCount} 项`,
  };
}

export function WorkbenchHome(props: WorkbenchHomeProps) {
  const {
    api, sessionId, actions, configState, notice, noticeBusy,
    onRetryConfig, onCloseNotice, onUpdateNow, updateBusy, onOpenSettings,
    recent, recentLoading, recentError, onRetryRecent, onOpenReview, legacySessions, onOpenLegacySession,
    activeProgress, onResumeActive, onReviewStarted,
  } = props;
  const [recentErrorDismissed, setRecentErrorDismissed] = useState(false);
  useEffect(() => {
    if (recentError) setRecentErrorDismissed(false);
  }, [recentError]);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedName, setSelectedName] = useState('');
  const [fileSize, setFileSize] = useState<number | null>(null);
  const [ignoredCount, setIgnoredCount] = useState(0);
  const [preflight, setPreflight] = useState<PreflightUiResult | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [originalDraftKey, setOriginalDraftKey] = useState('');
  const [draftLoading, setDraftLoading] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const preflightSeq = useRef(0);
  const draftSeq = useRef(0);
  const selectedSourceRef = useRef<'chooser' | 'drop'>('chooser');
  const droppedFileRef = useRef<unknown>(null);
  const startingRef = useRef(false);
  const choosingRef = useRef(false);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef<string | null>(sessionId);
  const sessionPromiseRef = useRef<Promise<string> | null>(null);
  const workspaceReadyRef = useRef<{ sid: string; promise: Promise<void> } | null>(null);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  useEffect(() => () => { mountedRef.current = false; }, []);

  const ensureWorkspaceReady = (sid: string): Promise<void> => {
    const cached = workspaceReadyRef.current;
    if (cached && cached.sid === sid) return cached.promise;
    const promise = (async (): Promise<void> => {
      const mkdir = api.workspaceMkdir;
      if (typeof mkdir !== 'function') return;
      let res: { ok?: boolean } | undefined;
      try {
        res = await mkdir({ sessionId: sid, path: 'output/contract-review' });
      } catch {
        throw new Error('无法准备审核工作区，请稍后重试');
      }
      if (!res || res.ok !== true) throw new Error('无法准备审核工作区，请稍后重试');
    })().catch((error) => {
      if (workspaceReadyRef.current?.promise === promise) workspaceReadyRef.current = null;
      throw error;
    });
    workspaceReadyRef.current = { sid, promise };
    return promise;
  };

  // 合同审核工作面在壳层是 workflow 草稿态（sessionId 初始为 null）。preflight/startReview/导出都要求
  // 真实会话与工作区目录，所以首次上传/审核前懒创建并绑定一条空会话；并发调用共享同一 Promise，
  // 已有会话复用同一 sessionId + 同一 workspaceReady promise（不重复 mkdir，失败后重试会重新发起）。
  const ensureSessionId = async (): Promise<string> => {
    if (sessionPromiseRef.current) return sessionPromiseRef.current;
    const existing = sessionIdRef.current;
    const task = (async (): Promise<string> => {
      if (existing) {
        await ensureWorkspaceReady(existing);
        return existing;
      }
      const create = api.createSession;
      if (typeof create !== 'function') throw new Error('当前版本暂不支持创建审核会话，请更新应用后重试');
      let res: { ok?: boolean; sessionId?: string } | undefined;
      try {
        res = await create({ profileId: 'contract-review' });
      } catch {
        throw new Error('创建审核会话失败，请稍后重试');
      }
      const sid = res && res.ok !== false && typeof res.sessionId === 'string' ? res.sessionId : '';
      if (!sid) throw new Error('创建审核会话失败，请稍后重试');
      sessionIdRef.current = sid;
      try { actions.openSession(sid); } catch { /* noop */ }
      await ensureWorkspaceReady(sid);
      return sid;
    })();
    sessionPromiseRef.current = task;
    try {
      return await task;
    } finally {
      if (sessionPromiseRef.current === task) sessionPromiseRef.current = null;
    }
  };

  const sourceIsBuiltin = configState.configSummary?.source === 'builtin' || !configState.active?.configVersion || configState.phase === 'auth-required';
  const knowledgeText = knowledgeNotice(configState);
  const lawFacts = lawLibraryFacts(configState.lawLibrary);
  const templateInfo = templateConfirmText(
    configState.configSummary?.template ?? null,
    preflight,
    (configState as any).templateCheck?.reason as string | undefined,
  );
  const preflightChecklist = preflight?.checklistPreview;

  const selectFile = async (
    path: string,
    name?: string,
    source: 'chooser' | 'drop' = 'chooser',
    droppedFile?: unknown,
  ) => {
    // 新选文件时失效工作区缓存：工作区若已被外部删除，本次会重新经 workspaceMkdir 校验/补建。
    workspaceReadyRef.current = null;
    const seq = preflightSeq.current + 1;
    preflightSeq.current = seq;
    draftSeq.current += 1;
    selectedSourceRef.current = source;
    if (source === 'drop') {
      if (droppedFile !== undefined) droppedFileRef.current = droppedFile;
    } else {
      droppedFileRef.current = null;
    }
    const fileName = name || (path ? baseName(path) : '');
    setSelectedPath(path || fileName || null);
    setSelectedName(fileName);
    setFileSize(null);
    setPreflight(null);
    setPreflightError(null);
    setDraft(null);
    setDraftError(null);
    setExpanded(false);
    setStartError(null);
    setStarting(false);
    startingRef.current = false;
    setPreflightLoading(true);
    let effectivePath = path;
    // 拖拽路径没有经过系统文件对话框：路径只在 preload 内从真实拖拽 File 取得，并交由主进程校验
    // （主窗口 senderFrame / 本地非 symlink 普通文件 / 扩展名 / TTL grant）。授权失败不发起 preflight。
    if (source === 'drop') {
      if (typeof api.grantDroppedDocument !== 'function') {
        if (mountedRef.current && preflightSeq.current === seq) {
          setPreflightLoading(false);
          setPreflightError('当前版本暂不支持拖拽授权，请点击「选择合同」');
        }
        return;
      }
      const fileArg = droppedFile ?? droppedFileRef.current;
      if (!fileArg) {
        if (mountedRef.current && preflightSeq.current === seq) {
          setPreflightLoading(false);
          setPreflightError('无法读取拖入的文件路径，请点击「选择合同」');
        }
        return;
      }
      try {
        const grant = await api.grantDroppedDocument(fileArg);
        if (!mountedRef.current || preflightSeq.current !== seq) return;
        if (!grant || grant.ok !== true || typeof grant.path !== 'string' || !grant.path) {
          setPreflightLoading(false);
          setPreflightError(preflightErrorMessage(grant));
          return;
        }
        effectivePath = grant.path;
        setSelectedPath(effectivePath);
      } catch (error) {
        if (!mountedRef.current || preflightSeq.current !== seq) return;
        setPreflightLoading(false);
        setPreflightError(preflightErrorMessage(error));
        return;
      }
    }
    // 预览文件大小（失败不阻塞确认条）
    if (typeof actions.readDocumentBytes === 'function') {
      void actions.readDocumentBytes(effectivePath).then((res: any) => {
        if (!mountedRef.current || preflightSeq.current !== seq) return;
        if (res && typeof res.fileSize === 'number') setFileSize(res.fileSize);
      }).catch(() => {});
    }
    if (typeof api.contractPreflight !== 'function') {
      if (mountedRef.current && preflightSeq.current === seq) {
        setPreflightLoading(false);
        setPreflightError('当前版本暂不支持审核前识别，请更新应用后重试');
      }
      return;
    }
    let sid: string;
    try {
      sid = await ensureSessionId();
    } catch (error) {
      if (!mountedRef.current || preflightSeq.current !== seq) return;
      setPreflightLoading(false);
      setPreflightError(error instanceof Error && error.message ? error.message : '无法创建审核会话，请稍后重试');
      return;
    }
    try {
      const res: PreflightUiResponse = await api.contractPreflight({
        sessionId: sid,
        documentPath: effectivePath,
        source,
      });
      if (!mountedRef.current || preflightSeq.current !== seq) return;
      if (!res || (res as any).ok === false || (res as any).error || !('contractType' in res)) {
        setPreflightLoading(false);
        setPreflightError(preflightErrorMessage(res));
        return;
      }
      const lines = (res.businessLines && res.businessLines.length > 0)
        ? res.businessLines
        : (configState.configSummary?.businessLines ?? []);
      const templateId = (res.templateSummary ?? configState.configSummary?.template)?.templateId;
      const nextDraft: DraftState = {
        contractType: res.contractType,
        myRole: res.myRole,
        businessLines: [...lines],
        ...(templateId ? { templateId } : {}),
      };
      setPreflight(res);
      setDraft(nextDraft);
      setOriginalDraftKey(JSON.stringify(nextDraft));
      setPreflightLoading(false);
      // preflight 成功后再由 surface 立即发布标题（失败不改标题）；主进程 applyChatTitle 对同值去重。
      try {
        const titleTask = api.setChatTitle?.(sid, contractSessionTitle(fileName || baseName(effectivePath)), 'agent');
        if (titleTask && typeof (titleTask as Promise<unknown>).catch === 'function') {
          void (titleTask as Promise<unknown>).catch(() => {});
        }
      } catch { /* 标题失败不阻断审核 */ }
    } catch (error) {
      if (!mountedRef.current || preflightSeq.current !== seq) return;
      setPreflightLoading(false);
      setPreflightError(preflightErrorMessage(error));
    }
  };

  const chooseFile = async () => {
    if (choosingRef.current || startingRef.current) return;
    choosingRef.current = true;
    setChoosing(true);
    try {
      const res = await actions.chooseDocument({ extensions: ['pdf', 'docx', 'txt'] });
      if (res?.path) {
        setIgnoredCount(0);
        await selectFile(res.path, undefined, 'chooser');
      }
    } catch {
      if (mountedRef.current && !selectedPath) setPreflightError('无法打开文件选择器，请重试');
    } finally {
      choosingRef.current = false;
      if (mountedRef.current) setChoosing(false);
    }
  };

  const resetFile = () => {
    workspaceReadyRef.current = null;
    preflightSeq.current += 1;
    draftSeq.current += 1;
    setSelectedPath(null);
    setSelectedName('');
    setFileSize(null);
    setIgnoredCount(0);
    setPreflight(null);
    setPreflightLoading(false);
    setPreflightError(null);
    setDraft(null);
    setDraftError(null);
    setExpanded(false);
    setStartError(null);
    selectedSourceRef.current = 'chooser';
    droppedFileRef.current = null;
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (startingRef.current) return;
    const list = Array.from(event.dataTransfer?.files ?? []);
    if (list.length === 0) return;
    // P0 只允许单文件：仅取第一份，其余忽略（不发起多文件审核）。
    const first: any = list[0];
    // Electron 32+ 移除了 File.path：优先用 preload 的 webUtils.getPathForFile（真实路径），
    // 测试/旧宿主才回退 first.path。
    let path = '';
    try {
      if (typeof api.getPathForFile === 'function') path = api.getPathForFile(first) || '';
    } catch { path = ''; }
    if (!path && typeof first?.path === 'string' && first.path) path = first.path;
    const name = typeof first?.name === 'string' ? first.name : undefined;
    if (!path && !name) {
      setPreflightError('无法读取拖入的文件路径，请点击「选择合同」');
      return;
    }
    setIgnoredCount(Math.max(0, list.length - 1));
    // File 对象原样交给 preload（webUtils.getPathForFile 只对真实系统拖拽 File 返回路径），
    // first.path 仅作展示兜底、不参与授权。
    void selectFile(path, name, 'drop', first);
  };

  const runDraftPreflight = async (next: DraftState) => {
    if (!selectedPath || typeof api.contractPreflight !== 'function') return;
    const seq = draftSeq.current + 1;
    draftSeq.current = seq;
    setDraftLoading(true);
    setDraftError(null);
    const input: ContractPreflightDraftInput = {
      contractType: next.contractType,
      myRole: next.myRole,
      businessLines: [...next.businessLines],
      ...(next.templateId ? { templateId: next.templateId } : {}),
    };
    let sid: string;
    try {
      sid = await ensureSessionId();
    } catch (error) {
      if (!mountedRef.current || draftSeq.current !== seq) return;
      setDraftLoading(false);
      setDraftError(error instanceof Error && error.message ? error.message : '无法准备审核会话，请稍后重试');
      return;
    }
    try {
      const res = await api.contractPreflight({
        sessionId: sid,
        documentPath: selectedPath,
        draftInput: input,
        source: selectedSourceRef.current,
      });
      if (!mountedRef.current || draftSeq.current !== seq) return;
      if (!res || (res as any).ok === false || (res as any).error || !('contractType' in res)) {
        setDraftLoading(false);
        setDraftError(preflightErrorMessage(res));
        return;
      }
      const preflightRes = res as PreflightUiResult;
      setPreflight((prev) => ({
        ...(prev ?? preflightRes),
        ...preflightRes,
        businessLines: next.businessLines,
      }));
      setDraftLoading(false);
    } catch (error) {
      if (!mountedRef.current || draftSeq.current !== seq) return;
      setDraftLoading(false);
      setDraftError(preflightErrorMessage(error));
    }
  };

  const updateDraft = (patch: Partial<DraftState>) => {
    if (!draft) return;
    const next: DraftState = { ...draft, ...patch };
    setDraft(next);
    setStartError(null);
    void runDraftPreflight(next);
  };

  const toggleBusinessLine = (line: BusinessLine) => {
    if (!draft) return;
    const exists = draft.businessLines.includes(line);
    const nextLines = exists ? draft.businessLines.filter((l) => l !== line) : [...draft.businessLines, line];
    updateDraft({ businessLines: nextLines });
  };

  const startReview = async () => {
    if (!selectedPath || !draft || startingRef.current) return;
    if (typeof api.contractStartReview !== 'function') {
      setStartError('当前版本暂不支持开始审核，请更新应用后重试');
      return;
    }
    startingRef.current = true;
    setStarting(true);
    setStartError(null);
    const input = {
      contractType: draft.contractType,
      myRole: draft.myRole,
      businessLines: [...draft.businessLines],
      ...(draft.templateId ? { templateId: draft.templateId } : {}),
    };
    let sid: string;
    try {
      sid = await ensureSessionId();
    } catch (error) {
      if (!mountedRef.current) return;
      startingRef.current = false;
      setStarting(false);
      setStartError(error instanceof Error && error.message ? error.message : '创建审核会话失败，请稍后重试');
      return;
    }
    try {
      const raw = await api.contractStartReview({
        sessionId: sid,
        documentPath: selectedPath,
        input,
      });
      if (!mountedRef.current) return;
      const rec = (raw && typeof raw === 'object') ? (raw as any) : {};
      const nested = rec.review && typeof rec.review === 'object' ? rec.review : null;
      const reviewId = typeof rec.reviewId === 'string' && rec.reviewId
        ? rec.reviewId
        : nested?.reviewId ?? rec.meta?.reviewId;
      if (rec.ok === false || rec.error || !reviewId) {
        setStarting(false);
        startingRef.current = false;
        setStartError('启动审核失败，请稍后重试');
        return;
      }
      const progress = rec.progress ?? rec.review?.progress ?? null;
      const newSessionId = typeof rec.sessionId === 'string' ? rec.sessionId : undefined;
      onReviewStarted({
        reviewId,
        ...(newSessionId ? { sessionId: newSessionId } : {}),
        fileName: selectedName,
        configVersion: configState.configSummary?.source === 'enterprise' ? configState.active?.configVersion ?? null : null,
        checklistLabel: configState.configSummary?.checklistLabel ?? '通用内置清单',
        documentPath: selectedPath,
        progress,
        status: 'running',
      });
    } catch {
      if (!mountedRef.current) return;
      setStarting(false);
      startingRef.current = false;
      setStartError('启动审核失败，请稍后重试');
    }
  };

  const draftChanged = useMemo(() => {
    if (!draft) return false;
    return JSON.stringify(draft) !== originalDraftKey;
  }, [draft, originalDraftKey]);

  const preflightMeta = useMemo(() => {
    if (!preflight) return null;
    const confidence = Math.round((preflight.contractTypeConfidence ?? 0) * 100);
    const source = preflight.contractTypeSource === 'detected'
      ? `自动识别 · 置信度 ${confidence}%`
      : preflight.contractTypeSource === 'fallback'
        ? `未能识别，回退其他/通用 · 置信度 ${confidence}%`
        : `用户指定`;
    return { confidence, source };
  }, [preflight]);

  const categorySummary = useMemo(() => {
    const by = preflightChecklist?.byCategory;
    if (!by) return '';
    return Object.entries(by)
      .filter(([, count]) => typeof count === 'number' && count > 0)
      .map(([cat, count]) => `${reviewCategoryLabel(cat as any)} ${count}`)
      .join(' · ');
  }, [preflightChecklist]);

  const activeSummary = activeProgress ? stageSummary(activeProgress.progress) : null;
  const statusText = configState.newVersion ? '有新版本可立即更新' : syncChipText(configState);

  return (
    <div className="cr-page" data-testid="contract-workbench" data-view={selectedPath ? 'confirm' : 'home'}>
      <header className="cr-page-head">
        <div className="cr-page-head-main">
          {selectedPath ? (
            <h1>
              <button type="button" className="cr-back-btn" aria-label="返回工作台" onClick={resetFile}>←</button>
              审核前确认
            </h1>
          ) : (
            <h1>合同审核</h1>
          )}
          <p>
            {selectedPath
              ? `已识别合同类型与我方身份，默认继承${sourceIsBuiltin ? '通用内置清单' : `企业配置 v${configState.active?.configVersion ?? ''}`}；确认无误后开始审核。`
              : '上传合同，按公司自己的清单审一遍；每条发现都给原文位置、理由和改法。'}
          </p>
        </div>
        <div className="cr-head-right">
          <span className={`cr-sync-chip ${sourceIsBuiltin || configState.phase === 'stale' || configState.lastError ? 'cr-sync-chip--warn' : ''}`} data-testid="config-sync-chip">
            <span className="cr-dot" />
            {syncChipText(configState)}
          </span>
          {configState.newVersion ? (
            <button
              type="button"
              className="cr-btn cr-btn--accent cr-btn--sm"
              data-testid="update-now"
              disabled={updateBusy}
              onClick={onUpdateNow}
            >
              新版本 v{configState.newVersion.configVersion} · 立即更新
            </button>
          ) : null}
          <button type="button" className="cr-btn cr-btn--sm" data-testid="open-settings" onClick={onOpenSettings}>
            审核设置
          </button>
        </div>
      </header>

      {notice ? (
        <div
          className={`cr-banner ${notice.tone === 'error' ? 'cr-banner--err' : 'cr-banner--warn'}`}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          data-testid={notice.testId}
        >
          <div className="cr-banner-body">
            <b>{notice.title}</b>
            <span>{notice.detail}</span>
          </div>
          <div className="cr-banner-actions">
            {notice.showRetry ? (
              <button type="button" className="cr-btn cr-btn--sm" disabled={noticeBusy} onClick={onRetryConfig}>
                重试
              </button>
            ) : null}
            {configState.phase === 'auth-required' && actions.openPlatformLogin ? (
              <button type="button" className="cr-btn cr-btn--sm cr-btn--primary" onClick={() => actions.openPlatformLogin?.()}>
                登录并同步企业配置
              </button>
            ) : null}
            {configState.phase === 'unconfigured' ? (
              <button type="button" className="cr-btn cr-btn--sm" disabled={noticeBusy} onClick={onRetryConfig}>
                刷新
              </button>
            ) : null}
            <button
              type="button"
              className="cr-icon-btn"
              aria-label="关闭错误提示"
              data-testid="close-config-notice"
              onClick={onCloseNotice}
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {selectedPath ? (
        <div className="cr-upgrid">
          <div className="cr-stack">
            <section className="cr-card cr-filecard">
              <span className="cr-file-ic">{kindBadge(selectedName)}</span>
              <div className="cr-file-body">
                <b>{selectedName}</b>
                <span>
                  {fileSize != null ? `${formatFileSize(fileSize)} · ` : ''}
                  {sourceIsBuiltin ? '通用内置清单 · 单文件审核' : `企业配置 v${configState.active?.configVersion ?? ''}`}
                </span>
              </div>
              <button type="button" className="cr-btn cr-btn--sm" onClick={() => { void chooseFile(); }} disabled={choosing || starting}>
                更换文件
              </button>
            </section>

            {ignoredCount > 0 ? (
              <div className="cr-hint cr-inline-note" data-testid="ignored-multi-files">
                仅支持单文件审核，已忽略其余 {ignoredCount} 个文件。
              </div>
            ) : null}

            {preflightLoading ? (
              <section className="cr-card cr-card-pad" role="status" aria-live="polite">
                <span className="cr-spinner" aria-hidden="true" /> 正在识别合同类型与我方身份…
              </section>
            ) : preflightError ? (
              <section className="cr-card cr-card-pad cr-error-box" role="alert" data-testid="preflight-error">
                <div className="cr-error-body">
                  <b>无法完成审核前识别</b>
                  <p>{preflightError}</p>
                  <div className="cr-row-actions">
                    <button type="button" className="cr-btn cr-btn--sm" onClick={() => { if (selectedPath) void selectFile(selectedPath, selectedName, selectedSourceRef.current, selectedSourceRef.current === 'drop' ? droppedFileRef.current : undefined); }}>重试</button>
                    <button type="button" className="cr-btn cr-btn--sm" onClick={resetFile}>取消</button>
                  </div>
                </div>
              </section>
            ) : preflight && draft && preflightMeta ? (
              <>
                <section className="cr-card">
                  <header className="cr-card-head">
                    <h3>本次审核使用</h3>
                    <span className="cr-meta">
                      {sourceIsBuiltin ? '通用内置清单（不含企业模板与知识库）' : `默认继承企业配置 v${configState.active?.configVersion ?? ''}`}
                    </span>
                  </header>
                  <div className="cr-card-pad">
                    {!expanded ? (
                      <div className="cr-confirm-grid">
                        <div className="cr-cfield">
                          <div className="cr-cfield-k">
                            合同类型 <ContractTag tone="accent">{draftChanged ? '已调整' : preflight.contractTypeSource === 'detected' ? '自动识别' : '回退通用'}</ContractTag>
                          </div>
                          <div className="cr-cfield-v" data-testid="confirm-contract-type">
                            {contractTypeLabel(draft.contractType)}
                            <small>{preflightMeta.source}</small>
                          </div>
                        </div>
                        <div className="cr-cfield">
                          <div className="cr-cfield-k">
                            我方身份 <ContractTag tone="accent">{draftChanged ? '已调整' : '自动识别'}</ContractTag>
                          </div>
                          <div className="cr-cfield-v" data-testid="confirm-my-role">
                            {ourRoleLabel(draft.myRole)}
                            <small>{preflight.myRoleLabel && preflight.myRoleLabel !== ourRoleLabel(draft.myRole) ? preflight.myRoleLabel : '可调整'}</small>
                          </div>
                        </div>
                        <div className="cr-cfield">
                          <div className="cr-cfield-k">业务线</div>
                          <div className="cr-cfield-v" data-testid="confirm-business-lines">
                            {formatBusinessLines(draft.businessLines)}
                            <small>影响专项审查规则</small>
                          </div>
                        </div>
                        <div className="cr-cfield">
                          <div className="cr-cfield-k">使用清单</div>
                          <div className="cr-cfield-v" data-testid="confirm-checklist">
                            {preflightChecklist?.checklistLabel || configState.configSummary?.checklistLabel || '通用内置清单'}
                            <small>{preflightChecklist ? `${preflightChecklist.enabledCount} 条启用` : sourceIsBuiltin ? '通用内置规则' : '企业审查清单'}</small>
                          </div>
                        </div>
                        <div className="cr-cfield">
                          <div className="cr-cfield-k">合同模板</div>
                          <div className="cr-cfield-v" data-testid="confirm-template">
                            {templateInfo.headline}
                            <small>{templateInfo.sub}</small>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="cr-form2">
                        <div className="cr-field">
                          <label htmlFor="cr-contract-type">合同类型 <span className="cr-field-note">（自动识别，可改）</span></label>
                          <select
                            id="cr-contract-type"
                            className="cr-select"
                            data-testid="select-contract-type"
                            value={draft.contractType}
                            onChange={(e) => updateDraft({ contractType: e.target.value as ContractType })}
                          >
                            {ALL_CONTRACT_TYPES.map((type) => (
                              <option key={type} value={type}>{CONTRACT_TYPE_LABELS[type]}</option>
                            ))}
                          </select>
                        </div>
                        <div className="cr-field">
                          <label htmlFor="cr-my-role">我方身份 <span className="cr-field-note">（自动识别，可改）</span></label>
                          <select
                            id="cr-my-role"
                            className="cr-select"
                            data-testid="select-my-role"
                            value={draft.myRole}
                            onChange={(e) => updateDraft({ myRole: e.target.value as OurRole })}
                          >
                            {ALL_ROLES.map((role) => (
                              <option key={role} value={role}>{OUR_ROLE_LABELS[role]}</option>
                            ))}
                          </select>
                        </div>
                        <div className="cr-field cr-field--wide">
                          <div className="cr-field-label">业务线 <span className="cr-field-note">（影响专项审查规则）</span></div>
                          <div className="cr-check-row" role="group" aria-label="业务线">
                            {ALL_BUSINESS_LINES.map((line) => {
                              const checked = draft.businessLines.includes(line);
                              return (
                                <label key={line} className={`cr-check ${checked ? 'on' : ''}`}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    aria-label={businessLineLabel(line)}
                                    onChange={() => toggleBusinessLine(line)}
                                  />
                                  {businessLineLabel(line)}
                                </label>
                              );
                            })}
                          </div>
                        </div>
                        <div className="cr-field">
                          <label htmlFor="cr-checklist-readonly">使用清单</label>
                          <input
                            id="cr-checklist-readonly"
                            className="cr-input"
                            readOnly
                            value={configState.configSummary?.checklistLabel || '通用内置清单'}
                          />
                        </div>
                        <div className="cr-field">
                          <label>合同模板</label>
                          <div className="cr-readonly-value" data-testid="expanded-template">
                            {templateInfo.detail}
                          </div>
                        </div>
                      </div>
                    )}

                    {draftLoading ? (
                      <div className="cr-hint cr-inline-note" role="status" aria-live="polite">
                        正在按调整后的条件重新计算审查范围…
                      </div>
                    ) : null}
                    {draftError ? (
                      <div className="cr-error-box cr-inline-error" role="alert">
                        <div className="cr-error-body"><b>{draftError}</b></div>
                        <div className="cr-row-actions">
                          <button type="button" className="cr-btn cr-btn--sm" onClick={() => { if (draft) void runDraftPreflight(draft); }}>重试</button>
                          <button type="button" className="cr-icon-btn" aria-label="关闭错误提示" onClick={() => setDraftError(null)}>×</button>
                        </div>
                      </div>
                    ) : null}

                    <div className="cr-confirm-foot">
                      <span className="cr-hint">
                        {expanded
                          ? '仅本次生效，不修改企业配置；下次审核仍使用默认值。'
                          : '点「调整」可修改合同类型、我方身份、业务线；仅影响本次审核。'}
                      </span>
                      <div className="cr-row-actions">
                        <button type="button" className="cr-btn" data-testid="toggle-adjust" onClick={() => setExpanded((v) => !v)}>
                          {expanded ? '收起调整' : '调整'}
                        </button>
                        <button type="button" className="cr-btn" onClick={resetFile} disabled={starting}>取消</button>
                        <button
                          type="button"
                          className="cr-btn cr-btn--primary"
                          data-testid="start-review"
                          disabled={starting || draftLoading}
                          onClick={() => { void startReview(); }}
                        >
                          {starting ? '启动中…' : '开始审核'}
                        </button>
                      </div>
                    </div>
                    {startError ? (
                      <div className="cr-error-box cr-inline-error" role="alert" data-testid="start-error">
                        <div className="cr-error-body"><b>{startError}</b></div>
                        <div className="cr-row-actions">
                          <button type="button" className="cr-btn cr-btn--sm" onClick={() => { startingRef.current = false; void startReview(); }}>重试</button>
                          <button type="button" className="cr-icon-btn" aria-label="关闭错误提示" onClick={() => setStartError(null)}>×</button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                </section>
                <div className="cr-banner cr-banner--info">
                  <div className="cr-banner-body">
                    <b>约 1–2 分钟</b>
                    <span>审核在后台运行，可离开此页；进度会自动保存，回来后继续显示。审核结果会标注所用清单与模板版本。</span>
                  </div>
                </div>
              </>
            ) : null}
          </div>

          <aside className="cr-card cr-side-card" aria-label="将使用的审查范围">
            <header className="cr-card-head">
              <h3>将使用的审查范围</h3>
            </header>
            <div className="cr-card-pad cr-tpl-list">
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">审查规则</span>
                <span className="cr-tpl-r" data-testid="range-rules">
                  {preflightChecklist ? `${preflightChecklist.enabledCount} 条启用` : '—'}
                  <span>{preflightChecklist?.checklistLabel || configState.configSummary?.checklistLabel || '通用内置清单'}</span>
                  {categorySummary ? <span>{categorySummary}</span> : null}
                </span>
              </div>
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">合同模板</span>
                <span className="cr-tpl-r" data-testid="range-template">
                  {templateInfo.headline}
                  <span>{templateInfo.sub}</span>
                </span>
              </div>
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">知识库</span>
                <span className="cr-tpl-r">
                  {sourceIsBuiltin
                    ? '不可用（通用内置清单）'
                    : configState.knowledge?.datasets?.length
                      ? `${configState.knowledge.datasets.length} 个可用`
                      : '未绑定知识库'}
                  {!sourceIsBuiltin && configState.knowledge?.datasets?.length ? (
                    <span>{configState.knowledge.datasets.map((d) => `${d.name} ${d.docCount}`).join(' · ')}</span>
                  ) : null}
                </span>
              </div>
              {(configState.knowledge?.missingDatasetCount ?? 0) > 0 && !sourceIsBuiltin ? (
                <div className="cr-tpl-row">
                  <span className="cr-tpl-l">无权限</span>
                  <span className="cr-tpl-r cr-warn-text">
                    {configState.knowledge.missingDatasetCount} 个库不参与
                    <span>审核时不会引用这些库</span>
                  </span>
                </div>
              ) : null}
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">法规库</span>
                <span className="cr-tpl-r">
                  {lawFacts.unavailable ? '无法条可用' : `v${lawFacts.version}`}
                  <span>{lawFacts.sourceLabel}</span>
                </span>
              </div>
            </div>
            <div className="cr-side-foot">
              <div className="cr-hint-box">
                {expanded
                  ? '想长期改清单或模板？请管理员在平台管理台修改并发布新版本。'
                  : '审核时引用不到法规库条目会写「未在法规库找到对应依据」，不凭记忆引法条。'}
              </div>
              {knowledgeText ? <div className="cr-hint cr-warn-text" data-testid="confirm-knowledge-notice">{knowledgeText}</div> : null}
            </div>
          </aside>
        </div>
      ) : (
        <>
          {activeProgress ? (
            <div className="cr-resume-strip" data-testid="resume-strip">
              <span className="cr-spinner" aria-hidden="true" />
              <div className="cr-resume-body">
                <b>审核进行中 · {activeProgress.fileName}</b>
                <span>
                  阶段 {activeSummary?.currentIndex ?? 1}/4 {activeSummary?.currentLabel ?? '解析合同'} · {activeSummary?.percent ?? 0}% · 进度已自动保存，离开不会中断
                </span>
              </div>
              <div className="cr-rbar" aria-hidden="true"><i style={{ width: `${activeSummary?.percent ?? 0}%` }} /></div>
              <button type="button" className="cr-btn cr-btn--sm cr-btn--primary" data-testid="resume-review" onClick={onResumeActive}>
                继续查看
              </button>
            </div>
          ) : null}

          <div
            className={`cr-dropzone ${dragging ? 'dragging' : ''}`}
            data-testid="dropzone"
            role="button"
            tabIndex={0}
            aria-label="上传合同文件"
            onClick={() => { void chooseFile(); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void chooseFile();
              }
            }}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            <div className="cr-dz-ic" aria-hidden="true">⇧</div>
            <div className="cr-dz-title">把合同拖到这里，或点击选择</div>
            <div className="cr-dz-sub">支持 .docx / .pdf / .doc · 单文件 ≤ 50 MB · 扫描件自动识别</div>
            <button
              type="button"
              className="cr-btn cr-btn--primary"
              data-testid="upload"
              disabled={choosing}
              onClick={(e) => { e.stopPropagation(); void chooseFile(); }}
            >
              选择合同
            </button>
            <div className="cr-dz-foot">
              {sourceIsBuiltin ? (
                <>
                  <span>当前清单：通用内置清单</span>
                  <span className="cr-sep" />
                  <span>不含企业模板与知识库</span>
                </>
              ) : (
                <>
                  <span>当前清单：{configState.configSummary?.checklistLabel || '企业审查清单'}</span>
                  <span className="cr-sep" />
                  <span>
                    {configState.configSummary?.template?.templateAccess === 'ok' && configState.configSummary.template.comparisonEnabled === false
                      ? '模板检查未启用'
                      : configState.configSummary?.template?.templateAccess === 'ok' && configState.configSummary.template.documentName
                        ? `模板 ${configState.configSummary.template.documentName}`
                        : configState.configSummary?.template?.templateAccess === 'forbidden' || configState.configSummary?.template?.templateAccess === 'missing'
                          ? '模板不可用'
                          : '未配置模板'}
                  </span>
                  <span className="cr-sep" />
                  <span>{configState.knowledge?.datasets?.length ? `知识库 ${configState.knowledge.datasets.length} 个可用` : '未绑定知识库'}</span>
                </>
              )}
            </div>
          </div>

          <section className="cr-card cr-recent">
            <header className="cr-card-head">
              <h3>最近审核</h3>
              <span className="cr-meta">{sourceIsBuiltin ? '本机记录 · 未登录也保留' : '本机保存 · 合同原文不上传'}</span>
            </header>
            {recentLoading ? (
              <div className="cr-card-pad cr-hint" role="status">正在加载最近审核…</div>
            ) : (
              <>
                {recentError && !recentErrorDismissed ? (
                  <div className="cr-card-pad" role="alert" data-testid="recent-error">
                    <b>最近审核读取失败：{recentError}</b>
                    <div className="cr-row-actions" style={{ marginTop: 8 }}>
                      <button type="button" className="cr-btn cr-btn--sm" data-testid="recent-error-retry" onClick={onRetryRecent}>重试</button>
                      <button type="button" className="cr-btn cr-btn--sm" data-testid="recent-error-dismiss" onClick={() => setRecentErrorDismissed(true)}>关闭</button>
                    </div>
                  </div>
                ) : null}
                {recent.length === 0 && legacySessions.length === 0 ? (
                  recentError ? (
                    recentErrorDismissed ? (
                      <div className="cr-card-pad cr-hint" data-testid="recent-error-dismissed">最近审核读取失败，已隐藏错误提示。</div>
                    ) : null
                  ) : (
                    <div className="cr-card-pad cr-empty" data-testid="recent-empty">暂无最近审核；上传一份合同开始第一次审核。</div>
                  )
                ) : (
              <div className="cr-recent-list">
                {recent.map((item) => {
                  const running = item.status === 'running' || item.progress?.status === 'running';
                  const summary = item.progress ? stageSummary(item.progress) : null;
                  const counts = item.summary;
                  return (
                    <div className="cr-rrow" key={item.reviewId} data-testid="recent-row">
                      <span className="cr-r-ic" aria-hidden="true">▤</span>
                      <div className="cr-r-body">
                        <b>{item.fileName}</b>
                        <span>
                          {formatShortTime(item.updatedAt ?? item.createdAt) || '—'} ·{' '}
                          {running
                            ? `审核中 · 阶段 ${summary?.currentIndex ?? 1}/4 ${summary?.currentLabel ?? '解析合同'}`
                            : `${item.configSource === 'enterprise' && item.configVersion != null ? `企业配置 v${item.configVersion}` : item.checklistLabel || '通用内置清单'}${counts?.total != null ? ` · ${counts.total} 条发现` : ''}`}
                        </span>
                      </div>
                      <div className="cr-r-tags">
                        {running && summary ? (
                          <>
                            <span className="cr-r-prog"><i style={{ width: `${summary.percent}%` }} /></span>
                            <span className="cr-num">{summary.percent}%</span>
                          </>
                        ) : counts ? (
                          <>
                            {typeof counts.mustFix === 'number' && counts.mustFix > 0 ? <ContractTag tone="risk">必改 {counts.mustFix}</ContractTag> : null}
                            {typeof counts.negotiate === 'number' && counts.negotiate > 0 ? <ContractTag tone="warn">建议 {counts.negotiate}</ContractTag> : null}
                            {typeof counts.lowConfirm === 'number' && counts.lowConfirm > 0 ? <ContractTag tone="accent">需确认 {counts.lowConfirm}</ContractTag> : null}
                          </>
                        ) : null}
                      </div>
                      <div className="cr-r-right">
                        <span className={`cr-chip ${running
                          ? 'cr-chip--accent'
                          : item.status === 'completed'
                            ? 'cr-chip--ok'
                            : item.status === 'partial'
                              ? 'cr-chip--warn'
                              : item.status === 'failed' || item.status === 'cancelled'
                                ? 'cr-chip--risk'
                                : 'cr-chip--warn'}`}>{reviewStatusLabel(item.status)}</span>
                        <button
                          type="button"
                          className="cr-btn cr-btn--sm"
                          data-testid="open-review"
                          onClick={() => onOpenReview(item)}
                        >
                          {running ? '继续查看' : '打开'}
                        </button>
                      </div>
                    </div>
                  );
                })}
                {legacySessions.map((item) => (
                  <div className="cr-rrow" key={item.reviewId} data-testid="legacy-row">
                    <span className="cr-r-ic" aria-hidden="true">▤</span>
                    <div className="cr-r-body">
                      <b>{item.fileName}</b>
                      <span>{formatShortTime(item.updatedAt ?? item.createdAt) || '—'} · 旧版本地记录</span>
                    </div>
                    <div className="cr-r-tags">
                      <ContractTag data-testid="legacy-badge">旧版本地会话</ContractTag>
                    </div>
                    <div className="cr-r-right">
                      <button
                        type="button"
                        className="cr-btn cr-btn--sm"
                        onClick={() => onOpenLegacySession(item.sessionId ?? item.reviewId)}
                      >
                        打开
                      </button>
                    </div>
                  </div>
                ))}
              </div>
                )}
              </>
            )}
          </section>
        </>
      )}
      <footer className="cr-statusbar" data-testid="contract-status-bar">
        <span>合同审核 · {selectedPath ? '审核前确认' : sourceIsBuiltin ? '工作台 · 通用内置清单' : `工作台 · ${configSourceLabel(configState)}`}</span>
        <span className="cr-statusbar-right">{statusText}{configState.lastCheckedAt ? ` · 上次检查 ${formatDateTime(configState.lastCheckedAt)}` : ''}</span>
      </footer>
      <span className="cr-sr-only" data-testid="contract-workbench-meta">
        {configMetaSubtitle(configState)} {formatRoleLabel(configState.configSummary?.role?.defaultOurRole)}
        {isLocalScope(configState) ? ' 通用内置清单' : ''}
      </span>
    </div>
  );
}
