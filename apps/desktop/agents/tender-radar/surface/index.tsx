import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentSurfaceProps } from '../../../src/surface/contract.js';
import { useAgentSession } from '../../../src/surface/use-agent-session.js';
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';
import { TenderRadarError } from '@sparkii/connectors/src/tender-radar/index.js';
import type { Analysis, AnalysisProgress, CurrentUser, NewsItem, SourceHealth, Tender, TenantConfig, Usage } from '@sparkii/connectors';
import { Icon } from './components/icons.js';
import { RadarList } from './components/radar-list.js';
import { RadarDetail, type DetailActions } from './components/radar-detail.js';
import { RadarChat } from './components/radar-chat.js';
import { ConfirmModal, ManualDrawer, SettingsDrawer, Ticker, type ManualInput, type SettingsTab } from './components/radar-forms.js';
import { SERVICE, messageOf, platformApi, RadarApi, type ConnectorSaveInput } from './api-client.js';
import { PersonalStore } from './personal-store.js';
import { DEFAULT_FILTERS, LOCAL_STATUS_NAMES, buildContextPack, buildModelPrompt, containsContactData, filterOpportunities, isPrivate, localExport, parseAnnouncementLocally, redactContactData, scoreLocally, teamAttachments, type Filters, type LocalAttachment, type LocalFollowUpStatus, type Opportunity, type PersonalNote, type PrivacyFlags, type PrivateOpportunity } from './model.js';
import { privacyTransition } from './privacy-session.js';
import './radar.css';

export interface TenderRadarSurfaceProps extends AgentSurfaceProps { radarApi?: RadarApi; personalStore?: PersonalStore }
interface OpenAgentApi { openAgentWithContext?(agentId: string, context: Record<string, unknown>, files?: unknown[]): Promise<{ ok: boolean; error?: string }> }
type ModalState = { kind: 'generate'; item: Tender; cost?: number; quota?: boolean } | { kind: 'share'; item: PrivateOpportunity } | { kind: 'export'; item: Opportunity; url?: string } | null;
function analysisMatchesTarget(report: Analysis, item: Opportunity): boolean {
  if (isPrivate(item)) return false;
  const summary = item.analysisSummary;
  return report.analysisId === summary?.analysisId && report.tenderId === item.id
    && report.type === 'team' && report.visibility === 'team' && report.version === summary?.version;
}
function sparkii(): SparkiiApi { return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi; }
function id(prefix: string): string { return `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`; }
function attachmentName(name: string, attachmentId: string): string {
  return containsContactData(name) || /(?:\+?86[-\s]?)?1[3-9]\d{9}/.test(name) ? `附件-${attachmentId}` : name;
}
function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename; anchor.click(); URL.revokeObjectURL(url);
}
function downloadBytes(filename: string, bytes: Uint8Array, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename; anchor.click(); URL.revokeObjectURL(url);
}
function safeExternalUrl(value: string): string | null {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; }
  catch { return null; }
}
export default function TenderRadarSurface(props: TenderRadarSurfaceProps) {
  const { agent, mode } = props;
  const actionsRef = useRef(props.actions);
  useEffect(() => { actionsRef.current = props.actions; }, [props.actions]);
  const apiRef = useRef<RadarApi>(props.radarApi ?? new RadarApi());
  const storeRef = useRef<PersonalStore>(props.personalStore ?? new PersonalStore());
  const [effectiveSessionId, setEffectiveSessionId] = useState<string | null>(null);
  const session = useAgentSession(agent.id, effectiveSessionId, mode);
  const sessionRef = useRef<string | null>(null);
  const pendingSessionRef = useRef<Promise<string | null> | null>(null);
  const privacyEpochRef = useRef(0);
  useEffect(() => { sessionRef.current = effectiveSessionId; }, [effectiveSessionId]);
  const [items, setItems] = useState<Opportunity[]>([]);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [selected, setSelected] = useState<Opportunity | null>(null);
  const selectedRef = useRef<Opportunity | null>(null);
  const selectionEpochRef = useRef(0);
  const generationControllerRef = useRef<AbortController | null>(null);
  const cancelledAnalysisIdsRef = useRef(new Set<string>());
  const cancelPendingRef = useRef(false);
  useEffect(() => () => generationControllerRef.current?.abort(), []);
  const [view, setView] = useState<'list' | 'detail'>('list');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [modeLabel, setModeLabel] = useState<'mock' | 'live' | null>(null);
  const [news, setNews] = useState<NewsItem[]>([]);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [tenantConfig, setTenantConfig] = useState<TenantConfig | null>(null);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [me, setMe] = useState<CurrentUser | null>(null);
  const [sources, setSources] = useState<SourceHealth[]>([]);
  const [settings, setSettings] = useState<{ tab: SettingsTab; open: boolean }>({ tab: 'sources', open: false });
  const [settingsLoading, setSettingsLoading] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [connectorConfig, setConnectorConfig] = useState<RadarApi['config']>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [modal, setModal] = useState<ModalState>(null);
  const [busy, setBusy] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [progress, setProgress] = useState<AnalysisProgress | null>(null);
  const [notes, setNotes] = useState<Record<string, PersonalNote[]>>({});
  const [contactRevision, setContactRevision] = useState(0);
  const [chatOpen, setChatOpen] = useState(false);
  const [privacy, setPrivacy] = useState<PrivacyFlags>({ privateModelAllowed: false, personalContextAllowed: false });
  const privacyRef = useRef(privacy);
  const privacyChangingRef = useRef(false);
  const privacyRevisionRef = useRef(0);
  const privacyBlockedRef = useRef(false);
  const [privacyBlocked, setPrivacyBlocked] = useState(false);
  useEffect(() => { privacyRef.current = privacy; }, [privacy]);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [newsItem, setNewsItem] = useState<NewsItem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const loadSettings = useCallback(async () => {
    const client = apiRef.current.client;
    setSettingsLoading(true); setSettingsError(null);
    try {
      const [nextMe, nextUsage, nextSources, nextNews, nextConfig] = await Promise.all([client.getMe(), client.getUsage(), client.getSourceHealth(), client.listNews(), client.getTenantConfig()]);
      if (!mounted.current) return;
      setMe(nextMe); setUsage(nextUsage); setSources(nextSources); setNews(nextNews); setTenantConfig(nextConfig);
    } catch (reason) { if (mounted.current) setSettingsError(messageOf(reason)); }
    finally { if (mounted.current) setSettingsLoading(false); }
  }, []);
  const saveAutomaticAnalysis = async (enabled: boolean) => {
    if (!tenantConfig || !me?.roles.includes('admin') || settingsSaving) return;
    setSettingsSaving(true); setSettingsError(null);
    try {
      const updated = await apiRef.current.client.updateTenantConfig({
        ...tenantConfig,
        automaticAnalysis: { ...tenantConfig.automaticAnalysis, enabled },
      }, { idempotencyKey: id('tenant-config') });
      setTenantConfig(updated);
      setNotice(enabled ? '自动详评已开启' : '自动详评已关闭');
    } catch (reason) {
      if (mounted.current) setSettingsError(messageOf(reason));
    } finally {
      if (mounted.current) setSettingsSaving(false);
    }
  };
  const saveServiceConfig = async (input: ConnectorSaveInput) => {
    if (settingsSaving) return;
    setSettingsSaving(true); setSettingsError(null);
    try {
      const sessionId = effectiveSessionId ?? await ensureSession();
      await apiRef.current.saveConfig(input, sessionId ?? undefined);
      if (!mounted.current) return;
      setModeLabel(apiRef.current.mode); setConnectorConfig(apiRef.current.config);
      setNotice('连接配置已保存');
      await load();
      if (mounted.current) await loadSettings();
    } catch (reason) {
      if (mounted.current) setSettingsError(messageOf(reason));
    } finally {
      if (mounted.current) setSettingsSaving(false);
    }
  };
  const load = useCallback(async () => {
    const privacyRevision = privacyRevisionRef.current;
    setLoading(true); setError(null);
    try {
      const recovered = await storeRef.current.recoverPrivacy();
      if (recovered && mounted.current) {
        privacyEpochRef.current += 1;
        const old = sessionRef.current;
        pendingSessionRef.current = null; sessionRef.current = null; setEffectiveSessionId(null);
        if (old) {
          await sparkii().abortChat?.(old).catch(() => undefined);
          if (typeof sparkii().isolateSession === 'function') await sparkii().isolateSession(old).catch(() => undefined);
        }
      }
      const data = await storeRef.current.load();
      if (!mounted.current) return;
      setNotes(data.overlays);
      if (privacyRevision === privacyRevisionRef.current) {
        setPrivacy({ privateModelAllowed: data.privacy?.privateModelAllowed === true, personalContextAllowed: data.privacy?.personalContextAllowed === true });
      }
      await apiRef.current.initialize();
      if (!mounted.current) return;
      setModeLabel(apiRef.current.mode); setConnectorConfig(apiRef.current.config); setOffline(false);
      const response = await apiRef.current.client.listTenders({ limit: 100 });
      if (!mounted.current) return;
      setItems([...storeRef.current.snapshot().manual, ...response.items]);
      await storeRef.current.cacheTenders(response.items);
    } catch (reason) {
      if (!mounted.current) return;
      setError(messageOf(reason)); setOffline(true);
      const local = storeRef.current.snapshot();
      setItems([...local.manual, ...(local.cachedTenders ?? [])]);
    } finally { if (mounted.current) setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (modeLabel) void loadSettings();
  }, [modeLabel, loadSettings]);

  const ensureSession = useCallback(async (): Promise<string | null> => {
    if (sessionRef.current) return sessionRef.current;
    if (pendingSessionRef.current) return pendingSessionRef.current;
    const api = sparkii();
    if (typeof api.createSession !== 'function') { setNotice('对话会话暂不可用'); return null; }
    const epoch = privacyEpochRef.current;
    const pending = (async (): Promise<string | null> => {
      try {
        const result = await api.createSession({ profileId: 'tender-radar', allowDegradedKnowledge: true });
        if (!result.ok || !result.sessionId) throw new Error('无法创建对话');
        if (epoch !== privacyEpochRef.current) {
          await sparkii().abortChat?.(result.sessionId).catch(() => undefined);
          if (typeof sparkii().isolateSession === 'function') {
            const isolated = await sparkii().isolateSession(result.sessionId);
            if (!isolated.ok) setNotice(isolated.error?.message ?? '会话隔离失败');
          }
          return null;
        }
        sessionRef.current = result.sessionId; setEffectiveSessionId(result.sessionId); actionsRef.current.openSession(result.sessionId, '招标雷达');
        return result.sessionId;
      } catch (reason) { setNotice(messageOf(reason)); return null; }
    })();
    pendingSessionRef.current = pending;
    try { return await pending; } finally { if (pendingSessionRef.current === pending) pendingSessionRef.current = null; }
  }, []);
  // Never adopt an incoming historical session: unknown history may contain private context.
  useEffect(() => { void ensureSession(); }, [ensureSession]);

  const selectedId = selected?.id ?? null;
  const replaceSelected = useCallback((next: Opportunity | null | ((current: Opportunity | null) => Opportunity | null)) => {
    const value = typeof next === 'function' ? next(selectedRef.current) : next;
    selectedRef.current = value;
    setSelected(value);
  }, []);
  const clearSelected = useCallback(() => {
    selectionEpochRef.current += 1;
    generationControllerRef.current?.abort();
    replaceSelected(null);
    setAnalysis(null);
    setProgress(null);
  }, [replaceSelected]);
  useEffect(() => {
    setAnalysis(null); setProgress(null); setDetailError(null);
    if (!selected || isPrivate(selected)) return;
    const tenderId = selected.id;
    const epoch = selectionEpochRef.current;
    let alive = true;
    const isCurrent = () => alive && epoch === selectionEpochRef.current && selectedRef.current?.id === tenderId;
    const controller = new AbortController();
    const load = async () => {
      try {
        const detail = await apiRef.current.client.getTender(tenderId, { signal: controller.signal });
        if (!isCurrent()) return;
        setItems((current) => current.map((item) => item.id === tenderId ? detail : item));
        replaceSelected((current) => current?.id === tenderId ? detail : current);
        const analysisId = detail.analysisSummary?.analysisId;
        if (!analysisId) return;
        const result = await apiRef.current.client.getAnalysis(analysisId, { signal: controller.signal });
        if (!isCurrent()) return;
        if (!analysisMatchesTarget(result, detail)) {
          setAnalysis(null);
          setDetailError('团队详评与当前商机版本不一致，请刷新后重试');
          return;
        }
        setAnalysis(result);
        if (['queued', 'running'].includes(result.status)) setProgress({ analysisId, tenderId, status: result.status, stage: 'queued', progress: 0, updatedAt: result.createdAt });
      } catch (reason) {
        if (isCurrent() && !(reason instanceof TenderRadarError && reason.code === 'CANCELLED')) setDetailError(messageOf(reason));
      }
    };
    void load();
    return () => { alive = false; controller.abort(); };
  }, [selectedId, replaceSelected]);
  const visibleItems = useMemo(() => filterOpportunities(items, filters), [items, filters]);
  const openItem = (item: Opportunity) => {
    selectionEpochRef.current += 1;
    replaceSelected(item); setView('detail'); setDetailError(null);
    if (isPrivate(item)) { setAnalysis(null); setProgress(null); }
  };
  const selectedNotes = selected ? notes[selected.id] ?? [] : [];
  const localContactAvailable = useMemo(() => {
    void contactRevision;
    const contact = selected ? storeRef.current.contactFor(selected.id) : undefined;
    return Boolean(contact?.name || contact?.phone);
  }, [selected, contactRevision]);
  const saveNote = async (item: Opportunity, text: string, anchor?: string, noteId?: string): Promise<void> => {
    setBusy(true); setDetailError(null);
    try {
      if (containsContactData(text) || (anchor !== undefined && containsContactData(anchor))) throw new Error('个人补充不能包含联系人或电话');
      const current = notes[item.id] ?? [];
      const next = noteId ? current.map((note) => note.id === noteId ? { ...note, text, anchor, createdAt: new Date().toISOString() } : note) : [...current, { id: id('note'), tenderId: item.id, text, anchor, createdAt: new Date().toISOString(), basedOn: isPrivate(item) ? 0 : item.analysisSummary?.version ?? 0 }];
      await storeRef.current.setNotes(item.id, next); setNotes((value) => ({ ...value, [item.id]: next }));
    } catch (reason) { setDetailError(messageOf(reason)); throw reason; }
    finally { setBusy(false); }
  };
  const deleteNote = async (item: Opportunity, noteId: string): Promise<void> => {
    setBusy(true); try { const next = (notes[item.id] ?? []).filter((note) => note.id !== noteId); await storeRef.current.setNotes(item.id, next); setNotes((value) => ({ ...value, [item.id]: next })); } finally { setBusy(false); }
  };
  const exportOpportunity = async (item: Opportunity) => {
    setBusy(true); setDetailError(null);
    const epoch = selectionEpochRef.current;
    try {
      if (isPrivate(item)) { downloadText(`${item.title}.txt`, localExport(item)); setNotice('已导出到本机'); return; }
      const current = selectedRef.current;
      if (!current || isPrivate(current) || current.id !== item.id) { setNotice('团队详评尚未生成或已变更，无法导出'); return; }
      const analysisId = current.analysisSummary?.analysisId;
      if (!analysisId || !analysis || !analysisMatchesTarget(analysis, current)) { setNotice('团队详评尚未生成或已变更，无法导出'); return; }
      const result = await apiRef.current.client.exportAnalysis(analysisId);
      if (epoch !== selectionEpochRef.current || selectedRef.current?.id !== item.id) return;
      const url = safeExternalUrl(result.url);
      if (!url) throw new Error('导出链接无效');
      setModal({ kind: 'export', item, url });
    } catch (reason) { if (epoch === selectionEpochRef.current) setDetailError(messageOf(reason)); } finally { setBusy(false); }
  };
  const generate = async (item: Opportunity) => {
    if (isPrivate(item)) return;
    const epoch = selectionEpochRef.current;
    const isCurrent = () => epoch === selectionEpochRef.current && selectedRef.current?.id === item.id;
    setBusy(true); setDetailError(null);
    try {
      const result = await apiRef.current.client.createAnalysis(item.id, { type: 'team', tenderVersion: item.version, force: item.hasDetail, reason: item.hasDetail ? 'regenerate' : undefined }, { idempotencyKey: id('analysis') });
      if (!isCurrent()) return;
      setModal(null); setProgress({ analysisId: result.analysisId, tenderId: item.id, status: result.status, stage: 'queued', progress: 0, updatedAt: new Date().toISOString() });
      updateItem({ ...item, hasDetail: true, analysisSummary: { analysisId: result.analysisId, type: 'team', version: result.tenderVersion, status: result.status, createdAt: new Date().toISOString() } });
      cancelledAnalysisIdsRef.current.delete(result.analysisId);
      const controller = new AbortController();
      generationControllerRef.current = controller;
      const isActive = () => isCurrent() && !cancelledAnalysisIdsRef.current.has(result.analysisId) && !controller.signal.aborted;
      let progress: AnalysisProgress | undefined;
      try {
        try {
          for await (const event of apiRef.current.client.subscribeAnalysisEvents(result.analysisId, { signal: controller.signal })) {
            if (!isActive()) return;
            if (!event.data || event.data.analysisId !== result.analysisId || event.data.tenderId !== item.id) continue;
            progress = event.data;
            setProgress(event.data);
            if (['succeeded', 'failed', 'cancelled'].includes(event.data.status)) break;
          }
        } catch {
          if (!isActive()) return;
          setNotice('实时进度已断开，正在轮询');
          for (let attempt = 0; attempt < 90 && isActive(); attempt += 1) {
            progress = await apiRef.current.client.getAnalysisStatus(result.analysisId, { signal: controller.signal });
            if (!isActive() || progress.analysisId !== result.analysisId || progress.tenderId !== item.id) return;
            setProgress(progress);
            if (['succeeded', 'failed', 'cancelled'].includes(progress.status)) break;
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(done, 2000);
              const onAbort = () => { clearTimeout(timer); reject(new TenderRadarError('CANCELLED', '请求已取消')); };
              function done(): void { controller.signal.removeEventListener('abort', onAbort); resolve(); }
              controller.signal.addEventListener('abort', onAbort, { once: true });
            });
          }
        }
      } finally {
        controller.abort();
        if (generationControllerRef.current === controller) generationControllerRef.current = null;
      }
      if (!isCurrent() || cancelledAnalysisIdsRef.current.has(result.analysisId)) return;
      const status = progress ?? await apiRef.current.client.getAnalysisStatus(result.analysisId);
      if (!isCurrent() || cancelledAnalysisIdsRef.current.has(result.analysisId) || status.analysisId !== result.analysisId || status.tenderId !== item.id) return;
      setProgress(status);
      if (status.status === 'succeeded') {
        const report = await apiRef.current.client.getAnalysis(result.analysisId);
        if (!isCurrent() || cancelledAnalysisIdsRef.current.has(result.analysisId)) return;
        const current = selectedRef.current;
        if (!current || isPrivate(current) || !analysisMatchesTarget(report, current)) {
          if (isCurrent()) setDetailError('团队详评与当前商机版本不一致，请刷新后重试');
          return;
        }
        setAnalysis(report);
        updateItem({ ...current, score: report.score ?? current.score, analysisSummary: { analysisId: report.analysisId, type: 'team', version: report.version, status: report.status, createdAt: report.createdAt } });
      } else if (status.status === 'failed') setDetailError(status.error?.message ?? '团队详评生成失败');
      else if (status.status === 'cancelled') setNotice('团队详评已取消');
    } catch (reason) { if (isCurrent() && !cancelledAnalysisIdsRef.current.has(progress?.analysisId ?? '')) setDetailError(messageOf(reason)); } finally { if (!cancelPendingRef.current) setBusy(false); }
  };
  const cancel = async (analysisId: string) => {
    if (cancelPendingRef.current) return;
    const epoch = selectionEpochRef.current;
    const itemId = selectedRef.current?.id;
    cancelPendingRef.current = true;
    setBusy(true); setDetailError(null);
    try {
      const result = await apiRef.current.client.cancelAnalysis(analysisId, { idempotencyKey: id('cancel') });
      if (epoch !== selectionEpochRef.current || itemId !== selectedRef.current?.id || result.analysisId !== analysisId || result.tenderId !== itemId) return;
      setProgress(result);
      if (result.status === 'cancelled') {
        cancelledAnalysisIdsRef.current.add(analysisId);
        generationControllerRef.current?.abort();
        setNotice('团队详评已取消');
      }
    } catch (reason) { if (epoch === selectionEpochRef.current) setDetailError(messageOf(reason)); }
    finally { cancelPendingRef.current = false; setBusy(false); }
  };
  const updateItem = (next: Opportunity) => {
    setItems((current) => current.map((item) => item.id === next.id ? next : item));
    replaceSelected((current) => current?.id === next.id ? next : current);
  };
  const claim = async (item: Opportunity) => {
    if (isPrivate(item)) return; setBusy(true);
    try { if (item.claim) { await apiRef.current.client.releaseClaim(item.id, { idempotencyKey: id('release') }); const { claim: _claim, ...rest } = item; updateItem(rest); } else { const result = await apiRef.current.client.claimTender(item.id, { idempotencyKey: id('claim') }); updateItem({ ...item, claim: result }); } } catch (reason) { setDetailError(messageOf(reason)); } finally { setBusy(false); }
  };
  const status = async (item: Opportunity, next: string) => {
    setBusy(true); setDetailError(null);
    try {
      if (isPrivate(item)) {
        if (!Object.prototype.hasOwnProperty.call(LOCAL_STATUS_NAMES, next)) throw new Error('本地状态无效');
        const updated = await storeRef.current.updateStatus(item.id, next as LocalFollowUpStatus);
        updateItem(updated); setNotice('本地状态已更新'); return;
      }
      const result = await apiRef.current.client.updateTenderStatus(item.id, { status: next as 'new' }, { idempotencyKey: id('status') }); updateItem({ ...item, followUp: result });
    } catch (reason) { setDetailError(messageOf(reason)); } finally { setBusy(false); }
  };
  const feedback = async (item: Opportunity, worthwhile: boolean) => {
    const current = selectedRef.current;
    const report = analysis;
    if (isPrivate(item) || !current || current.id !== item.id || !report || !analysisMatchesTarget(report, current)) {
      setDetailError('团队详评与当前商机版本不一致，请刷新后重试'); return;
    }
    setBusy(true);
    try { await apiRef.current.client.submitAnalysisFeedback(report.analysisId, { verdict: worthwhile ? 'worthwhile' : 'not_worthwhile', reason: worthwhile ? '值得' : '不值得' }, { idempotencyKey: id('feedback') }); setNotice('反馈已提交'); } catch (reason) { setDetailError(messageOf(reason)); } finally { setBusy(false); }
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
    setBusy(true);
    try {
      const now = new Date().toISOString();
      const manualId = id('manual');
      const attachments: LocalAttachment[] = [];
      try {
        for (const file of input.files) {
          const attachmentId = id('file');
          const storagePath = await storeRef.current.writeAttachment(manualId, attachmentId, file);
          attachments.push({ id: attachmentId, name: attachmentName(file.name, attachmentId), size: file.size, type: file.type || undefined, storagePath });
        }
      } catch (reason) {
        await Promise.all(attachments.map((file) => storeRef.current.deleteAttachment(manualId, file.id).catch(() => undefined)));
        throw reason;
      }
      const item: PrivateOpportunity = {
        kind: 'private', id: manualId, title: redactContactData(input.title), buyer: input.buyer ? redactContactData(input.buyer) : undefined, region: redactContactData(input.region || '待确认'), category: redactContactData(input.category),
        budget: input.budget ? Number(input.budget) : undefined, deadline: input.deadline || undefined, description: input.description ? redactContactData(input.description) : undefined, sourceUrl: input.sourceUrl ? redactContactData(input.sourceUrl) : undefined,
        createdAt: now, updatedAt: now, status: 'new',
        attachments, timeline: [{ id: id('event'), at: now, title: '本地创建', detail: '手动录入' }],
      };
      item.score = scoreLocally(item); item.timeline.push({ id: id('event'), at: now, title: '本地快评', detail: `匹配度 ${item.score.total}` });
      try {
        await storeRef.current.addManual(item, { name: input.contact, phone: input.phone });
      } catch (reason) {
        await Promise.all(attachments.map((file) => storeRef.current.deleteAttachment(manualId, file.id).catch(() => undefined)));
        throw reason;
      }
      setItems((current) => [item, ...current]); setManualOpen(false);
      if (input.visibility === 'team') {
        const shared = await share(item);
        if (!shared) { openItem(item); setFilters({ ...DEFAULT_FILTERS, scope: 'private' }); }
      } else {
        openItem(item); setFilters(DEFAULT_FILTERS);
      }
    } finally { setBusy(false); }
  };
  const share = async (item: PrivateOpportunity): Promise<boolean> => {
    setBusy(true); setDetailError(null);
    try {
      const uploadIds: string[] = [];
      for (const file of item.attachments) {
        const bytes = await storeRef.current.readAttachment(item.id, file.id);
        const uploaded = await apiRef.current.client.uploadAttachment({
          filename: `${file.id}.bin`, contentType: file.type && /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : 'application/octet-stream', bytes,
        }, { idempotencyKey: `share-${item.id}-upload-${file.id}` });
        uploadIds.push(uploaded.uploadId);
      }
      const result = await apiRef.current.client.createSharedOpportunity({ title: redactContactData(item.title), buyer: item.buyer ? redactContactData(item.buyer) : undefined, region: redactContactData(item.region ?? ''), category: redactContactData(item.category), budget: item.budget ? { amount: item.budget, currency: 'CNY' } : undefined, deadline: item.deadline, description: item.description ? redactContactData(item.description) : undefined, sourceUrl: item.sourceUrl ? redactContactData(item.sourceUrl) : undefined, uploadIds }, { idempotencyKey: `share-${item.id}` });
      await storeRef.current.archiveShared(item, result.tenderId);
      const local = storeRef.current.snapshot();
      setNotes(local.overlays);
      setItems((current) => current.filter((entry) => entry.id !== item.id)); clearSelected(); setModal(null); setView('list'); setFilters({ ...DEFAULT_FILTERS, scope: 'team' }); setNotice(`已共享给团队：${result.tenderId}`); void load();
      return true;
    } catch (reason) { setDetailError(messageOf(reason)); return false; } finally { setBusy(false); }
  };
  const changePrivacy = async (key: keyof PrivacyFlags, value: boolean) => {
    if (privacyChangingRef.current || (privacyBlockedRef.current && value)) return;
    const recoverFromBlock = privacyBlockedRef.current;
    privacyChangingRef.current = true;
    privacyRevisionRef.current += 1;
    const previous = privacyRef.current;
    const next = { ...previous, [key]: value };
    const transition = privacyTransition(previous, next, Boolean(sessionRef.current));
    setBusy(true); setDetailError(null);
    let persisted = false;
    try {
      const prepared = await storeRef.current.preparePrivacy(next);
      persisted = true;
      privacyRef.current = next; setPrivacy(next);
      if (transition.isolated) {
        const old = sessionRef.current;
        if (!old) throw new Error('无法建立隐私隔离会话，请勿继续使用旧对话');
        await sparkii().abortChat?.(old).catch(() => undefined);
        privacyEpochRef.current += 1;
        pendingSessionRef.current = null;
        sessionRef.current = null; setEffectiveSessionId(null);
        if (typeof sparkii().isolateSession !== 'function') throw new Error('会话隔离暂不可用，请勿继续使用旧对话');
        const isolated = await sparkii().isolateSession(old);
        if (!isolated.ok) throw new Error(isolated.error?.message ?? '会话隔离失败，请勿继续使用旧对话');
      }
      await storeRef.current.commitPrivacy(next, prepared.revision);
      privacyBlockedRef.current = false; setPrivacyBlocked(false);
      if (transition.isolated || recoverFromBlock) await ensureSession();
    } catch (reason) {
      if (!persisted) {
        privacyRef.current = previous; setPrivacy(previous);
      } else {
        privacyBlockedRef.current = true; setPrivacyBlocked(true);
      }
      const message = messageOf(reason);
      setDetailError(message);
      setNotice(message);
    } finally {
      privacyChangingRef.current = false;
      setBusy(false);
    }
  };
  const send = async (text: string) => {
    if (privacyChangingRef.current || privacyBlockedRef.current) return;
    if (selected && isPrivate(selected) && !privacyRef.current.privateModelAllowed) { setNotice('我的商机未允许进入对话'); return; }
    const epoch = privacyEpochRef.current;
    const currentSession = await ensureSession();
    if (!currentSession || epoch !== privacyEpochRef.current) return;
    const pack = buildContextPack({ filters, items, selectedId, notes: Object.values(notes).flat(), privacy: privacyRef.current, analysis: selected && !isPrivate(selected) ? analysis : null });
    try { await sparkii().promptSession(currentSession, buildModelPrompt(text, pack), undefined, undefined, { allowDegradedKnowledge: true }); } catch (reason) { setNotice(messageOf(reason)); }
  };
  const createBid = async (item: Opportunity) => {
    if (isPrivate(item)) return;
    const api = platformApi();
    const open = (api as OpenAgentApi).openAgentWithContext;
    if (typeof api.connectorValidateTarget !== 'function' || typeof open !== 'function') { setNotice('创建投标项目暂不可用'); return; }
    try {
      const checked = await api.connectorValidateTarget(SERVICE, item.id, 'button');
      if (!checked.ok) { setNotice(messageOf(checked.error ?? '目标校验失败')); return; }
      const result = await open('bid-writing', {
        promptContext: {
          tenderId: item.id, title: item.title, tenderVersion: item.version,
          buyer: item.buyer, region: item.region, category: item.category,
          budget: item.budget, deadline: item.deadline, summary: item.summary,
          sources: item.sources, attachments: teamAttachments(item),
        },
        externalTarget: { service: SERVICE, targetTenderId: item.id, action: 'button' },
      }, []);
      if (!result.ok) setNotice(result.error ?? '创建投标项目暂不可用');
    } catch (reason) { setNotice(messageOf(reason)); }
  };
  const deleteLocalContact = async (ownerId: string) => {
    setBusy(true); setDetailError(null);
    try {
      await storeRef.current.deleteContact(ownerId);
      const current = items.find((item) => item.id === ownerId);
      if (current && isPrivate(current)) updateItem({ ...current, contact: undefined });
      setContactRevision((value) => value + 1); setNotice('本地联系人已删除');
    } catch (reason) { setDetailError(messageOf(reason)); throw reason; }
    finally { setBusy(false); }
  };
  const detailActions: DetailActions = {
    generate: (item) => { if (!isPrivate(item)) setModal({ kind: 'generate', item, cost: 2, quota: usage ? usage.automaticUsage.used >= usage.automaticUsage.limit : false }); },
    cancel, export: (item) => void exportOpportunity(item), share: (item) => { if (isPrivate(item)) setModal({ kind: 'share', item }); }, claim: (item) => void claim(item),
    status: (item, next) => void status(item, next), feedback: (item, worth) => void feedback(item, worth), createBid: (item) => void createBid(item), saveNote, deleteNote,
    loadOriginal: (item) => isPrivate(item) ? Promise.reject(new Error('私有商机不请求服务器')) : apiRef.current.client.getTenderDocument(item.id),
    loadTimeline: (item) => isPrivate(item) ? Promise.reject(new Error('私有商机不请求服务器')) : apiRef.current.client.getTenderTimeline(item.id),
    loadCases: (item) => isPrivate(item) ? Promise.reject(new Error('私有商机不请求服务器')) : apiRef.current.client.getSimilarCases(item.id),
    loadContact: (ownerId) => storeRef.current.readContact(ownerId), deleteContact: deleteLocalContact,
    downloadAttachment: async (item, attachmentId) => {
      if (isPrivate(item)) {
        const file = item.attachments.find((entry) => entry.id === attachmentId);
        if (!file) return;
        const bytes = await storeRef.current.readAttachment(item.id, attachmentId);
        downloadBytes(file.name, bytes, file.type);
        return;
      }
      const result = await apiRef.current.client.getTenderAttachment(item.id, attachmentId);
      const file = teamAttachments(item).find((entry) => entry.id === attachmentId);
      const bytes = new Uint8Array(result.byteLength); bytes.set(result);
      downloadBytes(file?.name ?? 'attachment', bytes, file?.contentType);
    },
    openBidAvailable: typeof (platformApi() as OpenAgentApi).openAgentWithContext === 'function',
  };
  return <main className={`tender-radar ${theme === 'dark' ? 'theme-dark' : ''}`} data-testid="tender-radar" data-mode={modeLabel ?? 'unconfigured'}>
    <header className="radar-topbar"><div className="sync-status"><span className={`sync-dot ${offline ? 'offline' : ''}`} /><span>{loading ? '同步中' : offline ? '离线' : '已同步'}</span></div><div className="topbar-center"><span>招标雷达</span>{modeLabel === 'mock' ? <span className="badge purple" data-testid="mock-badge">Mock 数据</span> : null}</div><div className="topbar-actions"><button className="icon-btn" aria-label="切换主题" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}><Icon name="moon" /></button><button className="icon-btn" aria-label="设置" onClick={() => setSettings({ tab: 'sources', open: true })}><Icon name="settings" /></button></div></header>
    <Ticker news={news} onOpen={setNewsItem} />
    <div className="radar-workspace"><div className="radar-content">
      {view === 'list' || !selected ? <RadarList items={visibleItems} filters={filters} setFilters={setFilters} loading={loading} error={error} offline={offline} onRefresh={() => void load()} onOpen={openItem} onManual={() => setManualOpen(true)} /> : <><button className="back-btn" onClick={() => { setView('list'); clearSelected(); }}><Icon name="arrow" style={{ transform: 'rotate(180deg)' }} />返回列表</button><RadarDetail item={selected} items={visibleItems} notes={selectedNotes} analysis={analysis} progress={progress} busy={busy} error={detailError} onError={setDetailError} onSelect={openItem} actions={detailActions} localContactAvailable={localContactAvailable} /></>}
    </div><RadarChat item={selected} session={session} open={chatOpen} onToggle={() => setChatOpen(!chatOpen)} onSend={send} onStop={() => { if (effectiveSessionId) void sparkii().abortChat(effectiveSessionId); }} privacy={privacy} onPrivacy={(key, value) => void changePrivacy(key, value)} busy={busy} disabledReason={privacyBlocked ? '隐私设置尚未完成，请刷新后再试' : modeLabel === 'mock' ? 'Mock 模式不调用模型' : undefined} /></div>
    {notice ? <div className="toast" role="status">{notice}<button aria-label="关闭提示" onClick={() => setNotice(null)}><Icon name="close" size={12} /></button></div> : null}
    <ManualDrawer open={manualOpen} onClose={() => setManualOpen(false)} onSave={saveManual} onRecognize={recognize} privateModelAllowed={privacy.privateModelAllowed} busy={busy} />
    {settings.open ? <SettingsDrawer tab={settings.tab} setTab={(tab) => setSettings({ tab, open: true })} onClose={() => setSettings((value) => ({ ...value, open: false }))} me={me} usage={usage} tenantConfig={tenantConfig} connectorConfig={connectorConfig} items={items} sources={sources} news={news} loading={settingsLoading} saving={settingsSaving} error={settingsError} onRetry={() => void loadSettings()} onAutomaticAnalysis={(enabled) => void saveAutomaticAnalysis(enabled)} onSaveService={saveServiceConfig} /> : null}
    {modal?.kind === 'generate' ? <ConfirmModal title={modal.item.hasDetail ? '重新生成团队详评' : '生成团队详评'} confirmLabel="确认并生成" busy={busy} onClose={() => setModal(null)} onConfirm={() => void generate(modal.item)}>{modal.quota ? <div className="quota-warning">额度已用完，继续生成可能产生超额费用。</div> : null}<p>预计成本 ¥{modal.cost ?? 2} · 约 1–3 分钟 · 缓存优先</p><p className="form-hint">本次操作将消耗团队详评额度，取消不会发起请求。</p></ConfirmModal> : null}
    {modal?.kind === 'share' ? <ConfirmModal title="共享给团队" confirmLabel="确认共享" busy={busy} onClose={() => setModal(null)} onConfirm={() => void share(modal.item)}><p>{modal.item.title}</p><p className="form-hint"><Icon name="lock" size={11} />联系人、电话和我的补充不会共享</p></ConfirmModal> : null}
    {modal?.kind === 'export' ? <ConfirmModal title="导出简报" confirmLabel="打开导出文件" busy={false} onClose={() => setModal(null)} onConfirm={() => { if (modal.url) window.open(modal.url, '_blank', 'noopener,noreferrer'); setModal(null); }}><p>团队详评导出已就绪。</p></ConfirmModal> : null}
    {newsItem ? <ConfirmModal title={newsItem.title} confirmLabel="打开原文" busy={false} onClose={() => setNewsItem(null)} onConfirm={() => { const url = safeExternalUrl(newsItem.url); if (url) window.open(url, '_blank', 'noopener,noreferrer'); else setNotice('新闻链接无效'); setNewsItem(null); }}><p>{newsItem.summary}</p><p className="form-hint">{newsItem.source} · {newsItem.publishedAt}</p></ConfirmModal> : null}
  </main>;
}
