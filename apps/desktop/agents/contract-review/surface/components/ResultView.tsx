import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentSurfaceActions } from '../../../../src/surface/contract.js';
import type {
  ReviewDecision,
  ReviewItem,
} from '../../../../shared/contract-review/domain.js';
import type { ContractConfigViewState } from '../../../../shared/contract-review/types-config.js';
import type { PreviewFocusResult } from '../document-focus.js';
import type {
  ContractReviewWindowApi,
  LoadedReview,
} from '../state/types.js';
import { normalizeDecisionSaveResult } from '../state/types.js';
import {
  concludeSummary,
  decisionFor,
  defaultDecisionFor,
  deriveFindingCounts,
  filterFindings,
  formatDateTime,
  formatElements,
  isNeutralKnowledgeNotice,
  resultKnowledgeNotice,
  type FindingFilter,
} from '../state/contract-view-state.js';
import { ContractTag } from './ContractTag.js';
import { DocumentPane } from './DocumentPane.js';
import { ExportPanel } from './ExportPanel.js';
import { FindingDetail } from './FindingDetail.js';
import { FindingList } from './FindingList.js';
import { TemplateSummary } from './TemplateSummary.js';
import type { ActiveProgressInfo } from './WorkbenchHome.js';

export interface ResultViewProps {
  api: ContractReviewWindowApi;
  actions: AgentSurfaceActions;
  sessionId: string | null;
  configState: ContractConfigViewState;
  review: LoadedReview;
  decisions: Record<string, ReviewDecision>;
  onDecisionSaved: (decision: ReviewDecision) => void;
  onBack: () => void;
  onRestarted: (info: ActiveProgressInfo) => void;
}

function firstSelectableItem(items: readonly ReviewItem[]): ReviewItem | null {
  return items.find((i) => i.severity === 'high') ?? items[0] ?? null;
}

function applyOptimisticDecision(
  item: ReviewItem,
  current: ReviewDecision,
  action: 'accept' | 'ignore' | 'use_fallback' | 'needs_legal' | 'edit_text' | 'reset',
  extra: { text?: string; needsLegal?: boolean; note?: string },
): ReviewDecision {
  const now = new Date().toISOString();
  if (action === 'reset') return { ...defaultDecisionFor(item), updatedAt: now };
  const next: ReviewDecision = { ...current, updatedAt: now };
  if (action === 'accept') {
    next.status = 'accepted';
  } else if (action === 'ignore') {
    next.status = 'ignored';
  } else if (action === 'use_fallback') {
    const concede = (item.fallbackTexts ?? []).find((f) => f.tier === 'concede');
    next.status = 'accepted';
    next.chosenTier = 'concede';
    next.finalText = concede?.text ?? current.finalText;
    next.edited = false;
  } else if (action === 'needs_legal') {
    next.needsLegal = extra.needsLegal === true;
  } else if (action === 'edit_text') {
    next.finalText = extra.text ?? current.finalText;
    next.edited = true;
  }
  if (extra.note !== undefined) next.note = extra.note;
  return next;
}

export function ResultView(props: ResultViewProps) {
  const {
    api, actions, sessionId, configState, review, decisions,
    onDecisionSaved, onBack, onRestarted,
  } = props;
  const result = review.result;
  const items = result?.items ?? [];
  const counts = useMemo(() => deriveFindingCounts(items, decisions), [items, decisions]);
  const [filter, setFilter] = useState<FindingFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(() => firstSelectableItem(items)?.reviewPointId ?? null);
  const [draftText, setDraftText] = useState(() => {
    const first = firstSelectableItem(items);
    if (!first) return '';
    const { decision } = decisionFor(first, decisions);
    return decision.finalText || first.proposedText || '';
  });
  const [pending, setPending] = useState<{ pointId: string; action: string } | null>(null);
  const [decisionErrors, setDecisionErrors] = useState<Record<string, string>>({});
  const [focusTarget, setFocusTarget] = useState<any>(null);
  const [focusResult, setFocusResult] = useState<PreviewFocusResult | null>(null);
  const [showExport, setShowExport] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [showRereview, setShowRereview] = useState(false);
  const [rereviewBusy, setRereviewBusy] = useState(false);
  const [rereviewError, setRereviewError] = useState<string | null>(null);
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1400);
  const savingRef = useRef(false);
  const rereviewRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setWide(window.innerWidth >= 1400);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const filtered = useMemo(() => filterFindings(items, decisions, filter), [items, decisions, filter]);
  const selectedItem = useMemo(
    () => filtered.find((item) => item.reviewPointId === selectedId)
      ?? items.find((item) => item.reviewPointId === selectedId)
      ?? null,
    [filtered, items, selectedId],
  );

  useEffect(() => {
    if (selectedId && filtered.some((i) => i.reviewPointId === selectedId)) return;
    const next = filtered[0] ?? null;
    setSelectedId(next?.reviewPointId ?? null);
  }, [filtered, selectedId]);

  // 草稿同步键：只在切换发现或该发现保存后的 finalText 变化时重置草稿。
  // 首次渲染的草稿已由 useState 初始化，挂载后的首个 effect 不得再无条件覆盖输入，
  // 否则与用户输入（或测试里的 fireEvent.change）竞态时会把刚改的文本冲回建议改法，
  // 导致“保存改法”按钮重新变回 disabled。
  const draftSyncKey = selectedItem
    ? `${selectedItem.reviewPointId}\u0000${selectedItem.proposedText ?? ''}\u0000${decisionFor(selectedItem, decisions).decision.finalText ?? ''}`
    : '';
  const lastDraftSyncKeyRef = useRef(draftSyncKey);

  useEffect(() => {
    if (lastDraftSyncKeyRef.current === draftSyncKey) return;
    lastDraftSyncKeyRef.current = draftSyncKey;
    if (!selectedItem) {
      setDraftText('');
      return;
    }
    const { decision } = decisionFor(selectedItem, decisions);
    setDraftText(decision.finalText || selectedItem.proposedText || '');
  }, [draftSyncKey, selectedItem, decisions]);

  const selectedDecisionView = selectedItem ? decisionFor(selectedItem, decisions) : null;
  const selectedDecisionStatus = selectedDecisionView?.decision.status ?? 'pending';
  const selectedDecisionTone = selectedDecisionStatus === 'accepted' ? 'accepted' : 'review';

  useEffect(() => {
    if (!selectedItem) {
      setFocusTarget(null);
      setFocusResult(null);
      return;
    }
    setFocusTarget({
      quote: selectedItem.quote,
      anchor: selectedItem.anchor,
      tone: selectedDecisionTone,
    });
    setFocusResult(null);
  }, [selectedItem?.reviewPointId, selectedDecisionTone, selectedItem?.quote]);

  const commit = async (
    item: ReviewItem,
    steps: Array<{
      action: 'accept' | 'ignore' | 'use_fallback' | 'needs_legal' | 'edit_text' | 'reset';
      extra?: { text?: string; needsLegal?: boolean; note?: string };
    }>,
  ) => {
    if (savingRef.current) return;
    if (typeof api.contractSaveDecision !== 'function') {
      setDecisionErrors((prev) => ({ ...prev, [item.reviewPointId]: '当前版本暂不支持保存复核决策' }));
      return;
    }
    savingRef.current = true;
    setPending({ pointId: item.reviewPointId, action: steps[0]?.action ?? 'accept' });
    setDecisionErrors((prev) => {
      if (!(item.reviewPointId in prev)) return prev;
      const next = { ...prev };
      delete next[item.reviewPointId];
      return next;
    });
    try {
      let current = decisionFor(item, decisions).decision;
      for (const step of steps) {
        const extra = step.extra ?? {};
        const optimistic = applyOptimisticDecision(item, current, step.action, extra);
        const raw = await api.contractSaveDecision({
          sessionId: sessionId ?? '',
          reviewId: review.reviewId,
          reviewPointId: item.reviewPointId,
          action: step.action,
          ...(step.action === 'edit_text' ? { finalText: extra.text } : {}),
          ...(step.action === 'needs_legal' ? { needsLegal: extra.needsLegal } : {}),
          ...(extra.note ? { note: extra.note } : {}),
        });
        const rec = raw && typeof raw === 'object' ? (raw as any) : null;
        if (rec && (rec.ok === false || rec.error)) {
          throw new Error('decision_failed');
        }
        const parsed = normalizeDecisionSaveResult(raw, item.reviewPointId);
        current = parsed
          ? {
            ...optimistic,
            ...parsed,
            finalText: parsed.finalText || optimistic.finalText,
            reviewPointId: item.reviewPointId,
          }
          : optimistic;
      }
      if (mountedRef.current) onDecisionSaved(current);
    } catch {
      if (mountedRef.current) {
        setDecisionErrors((prev) => ({
          ...prev,
          [item.reviewPointId]: '保存失败：未能保存本次修改，请稍后重试',
        }));
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setPending(null);
    }
  };

  const acceptSelected = () => {
    if (!selectedItem || !selectedDecisionView) return;
    const current = selectedDecisionView.decision;
    const dirty = draftText !== current.finalText;
    const steps: Array<{ action: 'accept' | 'edit_text'; extra?: { text?: string } }> = dirty
      ? [{ action: 'edit_text', extra: { text: draftText } }, { action: 'accept' }]
      : [{ action: 'accept' }];
    void commit(selectedItem, steps);
  };

  const saveEdit = () => {
    if (!selectedItem) return;
    void commit(selectedItem, [{ action: 'edit_text', extra: { text: draftText } }]);
  };

  const useFallback = () => {
    if (!selectedItem) return;
    void commit(selectedItem, [{ action: 'use_fallback' }]);
  };

  const toggleLegal = () => {
    if (!selectedItem || !selectedDecisionView) return;
    void commit(selectedItem, [{
      action: 'needs_legal',
      extra: { needsLegal: !selectedDecisionView.decision.needsLegal },
    }]);
  };

  const ignoreSelected = () => {
    if (!selectedItem) return;
    void commit(selectedItem, [{ action: 'ignore' }]);
  };

  const resetSelected = () => {
    if (!selectedItem) return;
    void commit(selectedItem, [{ action: 'reset' }]);
  };

  const startRereview = async () => {
    if (rereviewRef.current || !result) return;
    if (typeof api.contractStartReview !== 'function') {
      setRereviewError('当前版本暂不支持重新审核');
      return;
    }
    rereviewRef.current = true;
    setRereviewBusy(true);
    setRereviewError(null);
    const docPath = review.documentPath ?? review.meta?.document?.path ?? '';
    const templateId = result.input.template?.templateAccess === 'ok'
      ? result.input.template.templateId
      : (configState.configSummary?.template?.templateAccess === 'ok' ? configState.configSummary.template.templateId : undefined);
    try {
      const raw: any = await api.contractStartReview({
        sessionId: sessionId ?? '',
        documentPath: docPath,
        input: {
          contractType: result.input.contractType,
          myRole: result.input.myRole,
          businessLines: [...(result.input.businessLines ?? [])],
          ...(templateId ? { templateId } : {}),
        },
      });
      if (!mountedRef.current) return;
      const rec = raw && typeof raw === 'object' ? raw : {};
      const nested = rec.review && typeof rec.review === 'object' ? rec.review : null;
      const reviewId = typeof rec.reviewId === 'string' && rec.reviewId
        ? rec.reviewId
        : nested?.reviewId ?? rec.meta?.reviewId;
      if (rec.ok === false || rec.error || !reviewId) {
        setRereviewError('重新审核启动失败，请稍后重试');
        return;
      }
      setShowRereview(false);
      onRestarted({
        reviewId,
        ...(typeof rec.sessionId === 'string' ? { sessionId: rec.sessionId } : {}),
        fileName: result.document?.fileName ?? review.fileName ?? '合同',
        configVersion: configState.configSummary?.source === 'enterprise' ? configState.active?.configVersion ?? null : null,
        checklistLabel: configState.configSummary?.checklistLabel ?? '通用内置清单',
        documentPath: docPath,
        progress: rec.progress ?? null,
        status: 'running',
      });
    } catch {
      if (mountedRef.current) setRereviewError('重新审核启动失败，请稍后重试');
    } finally {
      rereviewRef.current = false;
      if (mountedRef.current) setRereviewBusy(false);
    }
  };

  if (!result) {
    const invalid = review.resultState === 'invalid';
    const cancelled = review.resultState === 'cancelled';
    const failed = review.resultState === 'failed';
    const heading = invalid
      ? '审查结果无法读取（格式无效）'
      : cancelled
        ? '审核已取消'
        : failed
          ? '审核未完成'
          : '审核结果暂不可用';
    const detail = invalid
      ? '本机结果文件格式无效，已隐藏原始内容；请返回工作台重新审核。'
      : failed
        ? '本次审核未能完成，已完成的部分会保留；可返回工作台重新审核。'
        : cancelled
          ? '本次审核已取消，可返回工作台重新审核。'
          : (review.resultError ?? '未读取到结果文件；记录可能仍在生成，或本机结果文件缺失。可返回工作台重新审核。');
    return (
      <div className="cr-page" data-testid="contract-result" data-view="result">
        <header className="cr-page-head">
          <div className="cr-page-head-main">
            <h1><button type="button" className="cr-back-btn" aria-label="返回工作台" onClick={onBack}>←</button>{review.fileName ?? '审核结果'}</h1>
          </div>
        </header>
        <div className="cr-card cr-card-pad cr-error-box" role="alert" data-testid="result-missing" data-result-state={review.resultState ?? 'missing'}>
          <b>{heading}</b>
          <p>{detail}</p>
          <div className="cr-row-actions">
            <button type="button" className="cr-btn" onClick={onBack}>返回工作台</button>
            <button
              type="button"
              className="cr-btn cr-btn--primary"
              data-testid="result-rereview"
              onClick={() => { try { actions.newSession(); } catch { /* noop */ } }}
            >
              重新审核
            </button>
          </div>
        </div>
      </div>
    );
  }

  const docPath = review.documentPath ?? review.meta?.document?.path ?? '';
  const fileName = result.document?.fileName ?? review.fileName ?? '合同';
  const elements = formatElements(result);
  const knowledgeNotice = resultKnowledgeNotice(result);
  const law = configState.lawLibrary;
  const lawMismatch = law?.versionAligned === false;
  const configuredVersion = law?.configuredVersion ?? null;
  const snapshotVersion = law?.snapshotVersion ?? null;
  const lawUpdate = Boolean(configuredVersion && snapshotVersion && configuredVersion > snapshotVersion);
  const sourceVersion = result.configSource === 'enterprise' && result.configVersion != null
    ? `企业配置 v${result.configVersion}`
    : '通用内置清单';
  const latestVersion = configState.active?.configVersion;
  const versionDiffText = result.configSource === 'enterprise' && result.configVersion != null && typeof latestVersion === 'number'
    ? (latestVersion !== result.configVersion
      ? `当前结果基于企业配置 v${result.configVersion}；最新企业配置为 v${latestVersion}，重新审核会使用最新配置并新建记录。`
      : `当前结果基于企业配置 v${result.configVersion}；最新企业配置同为 v${latestVersion}，重新审核会新建记录且不覆盖旧结果。`)
    : `当前结果基于${sourceVersion}；重新审核会按最新配置新建记录，旧结果与决策保留。`;

  const unlocatedCount = items.filter((item) => item.unlocated === true || !item.quote.trim()).length;
  const resultStatus = review.status ?? review.meta?.status ?? result.status;
  const failedGroups = (review.progress?.groups ?? []).filter((group) => group.state === 'failed');
  const failedGroupCount = Math.max(failedGroups.length, result.diagnostics?.failedGroups ?? 0);
  const partial = resultStatus === 'partial' || result.status === 'partial' || failedGroupCount > 0;
  const selectedPending = selectedItem ? pending?.pointId === selectedItem.reviewPointId : false;
  const selectedError = selectedItem ? decisionErrors[selectedItem.reviewPointId] ?? null : null;
  const selectedDecision = selectedItem ? decisionFor(selectedItem, decisions).decision : null;

  return (
    <div className={`cr-page cr-result-page ${wide ? 'is-wide' : ''}`} data-testid="contract-result" data-view="result" data-wide={wide ? 'true' : 'false'}>
      <div className="cr-filebar">
        <div className="cr-fb-left">
          <button type="button" className="cr-btn cr-btn--sm cr-btn--ghost" data-testid="result-back" onClick={onBack}>← 工作台</button>
          <span className="cr-sep" />
          <b className="cr-fname">{fileName}</b>
          <span className={`cr-chip ${partial ? 'cr-chip--warn' : 'cr-chip--ok'}`}><span className="cr-dot" />{partial ? '部分完成' : '审核完成'}</span>
          <span className="cr-fb-meta">{formatDateTime(review.meta?.updatedAt ?? result.generatedAt)} · {sourceVersion}</span>
        </div>
        <div className="cr-fb-right">
          <button type="button" className="cr-btn cr-btn--sm" data-testid="rereview" onClick={() => { setShowRereview((v) => !v); setRereviewError(null); }}>
            重新审核
          </button>
          <button type="button" className="cr-btn cr-btn--sm cr-btn--primary" data-testid="open-export" onClick={() => setShowExport(true)}>
            导出
          </button>
        </div>
      </div>

      {showRereview ? (
        <div className="cr-rereview-panel" data-testid="rereview-panel">
          <div className="cr-banner-body">
            <b>重新审核（新建记录，不覆盖旧结果）</b>
            <span>{versionDiffText}</span>
            {configState.newVersion ? (
              <span>检测到平台新版本 v{configState.newVersion.configVersion}，重新审核前可先「立即更新」。</span>
            ) : null}
          </div>
          <div className="cr-row-actions">
            <button type="button" className="cr-btn cr-btn--sm" disabled={rereviewBusy} onClick={() => setShowRereview(false)}>取消</button>
            <button
              type="button"
              className="cr-btn cr-btn--sm cr-btn--primary"
              data-testid="confirm-rereview"
              disabled={rereviewBusy}
              onClick={() => { void startRereview(); }}
            >
              {rereviewBusy ? '启动中…' : '开始重新审核'}
            </button>
          </div>
          {rereviewError ? (
            <div className="cr-error-box cr-inline-error" role="alert">
              <b>{rereviewError}</b>
              <button type="button" className="cr-icon-btn" aria-label="关闭错误提示" onClick={() => setRereviewError(null)}>×</button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="cr-res-body">
        <section className="cr-resultsum" data-testid="result-summary">
          <div className="cr-rs-top">
            <div className="cr-rs-copy">
              <div className="cr-rs-title" data-testid="summary-line">{concludeSummary(counts)}</div>
              <div className="cr-rs-sub">
                需确认 {counts.lowConfirm} 条为人工确认项（low / 原文定位不确定），不等于需法务确认；需法务确认只来自规则或手动标记。
              </div>
            </div>
            <div className="cr-rs-counts">
              <ContractTag tone="risk" count={counts.mustFix} data-testid="count-mustFix">必改</ContractTag>
              <ContractTag tone="warn" count={counts.negotiate} data-testid="count-negotiate">建议争取</ContractTag>
              <ContractTag tone="accent" count={counts.lowConfirm} data-testid="count-lowConfirm">需确认</ContractTag>
              <ContractTag tone="accent" count={counts.needsLegal} data-testid="count-needsLegal">需法务确认</ContractTag>
              {counts.accepted > 0 ? <ContractTag tone="ok" count={counts.accepted} data-testid="count-accepted">已采纳</ContractTag> : null}
            </div>
          </div>
          <div className="cr-elems" data-testid="contract-elements">
            {elements.map((el) => (
              <div className="cr-elem" key={el.label}>
                <div className="cr-elem-k">{el.label}</div>
                <div className="cr-elem-v" title={el.value}>{el.value}</div>
              </div>
            ))}
          </div>
          <TemplateSummary check={result.templateCheck} />
          {partial ? (
            <div className="cr-inline-note cr-warn-text" role="status" data-testid="result-partial-notice">
              <b>部分完成：{failedGroupCount} 个分组未完成。</b>
              {failedGroups.length > 0 ? (
                <ul>
                  {failedGroups.map((group) => (
                    <li key={group.id}>{group.title}：{group.error ?? '未完成'}</li>
                  ))}
                </ul>
              ) : (
                <span>有 {failedGroupCount} 个分组失败（分组详情暂不可用）。</span>
              )}
              <span>这些分组的规则未完成审核，导出不包含缺失部分；请人工核对，不要视为全量完成。</span>
            </div>
          ) : null}
          {unlocatedCount > 0 ? (
            <div className="cr-inline-note cr-warn-text" data-testid="result-unlocated-notice">
              有 {unlocatedCount} 条发现原文未定位（未生成原文引用），审核不视为干净通过，请人工核对合同原文；导出时不会对其应用原文替换。
            </div>
          ) : null}
          {knowledgeNotice ? (
            <div
              className={`cr-inline-note${isNeutralKnowledgeNotice(knowledgeNotice) ? '' : ' cr-warn-text'}`}
              data-testid="result-knowledge-notice"
              data-tone={isNeutralKnowledgeNotice(knowledgeNotice) ? 'neutral' : 'warn'}
            >{knowledgeNotice}{(knowledgeNotice === '企业未绑定知识库' || knowledgeNotice === '未绑定知识库')
              ? '（当前企业配置未启用知识库，本次仅使用企业清单与法规库）'
              : ''}</div>
          ) : null}
          {lawMismatch || lawUpdate ? (
            <div className="cr-inline-note cr-warn-text" data-testid="result-law-notice">
              {lawMismatch ? '快照版本 ≠ 平台版本（引用按实际快照版本标注）' : ''}{lawMismatch && lawUpdate ? ' · ' : ''}{lawUpdate ? '法规库有新版本快照可更新' : ''}
            </div>
          ) : null}
        </section>

        <div className={`cr-panes ${wide ? 'cr-panes--wide' : ''}`}>
          <FindingList
            items={items}
            decisions={decisions}
            counts={counts}
            filter={filter}
            onFilterChange={setFilter}
            selectedId={selectedId}
            onSelect={(item) => { setSelectedId(item.reviewPointId); }}
          />
          <DocumentPane
            api={api}
            actions={actions}
            sessionId={sessionId}
            documentPath={docPath}
            fileName={fileName}
            focusTarget={focusTarget}
            focusResult={focusResult}
            onFocusResult={(res) => setFocusResult(res)}
          />
          {selectedItem && selectedDecision ? (
            <FindingDetail
              item={selectedItem}
              decisions={decisions}
              draftText={draftText}
              onDraftChange={setDraftText}
              onAccept={acceptSelected}
              onIgnore={ignoreSelected}
              onUseFallback={useFallback}
              onToggleLegal={toggleLegal}
              onSaveEdit={saveEdit}
              onReset={resetSelected}
              pending={selectedPending}
              pendingLabel={pending && pending.pointId === selectedItem.reviewPointId ? pending.action : null}
              error={selectedError}
              onCloseError={() => {
                setDecisionErrors((prev) => {
                  const next = { ...prev };
                  delete next[selectedItem.reviewPointId];
                  return next;
                });
              }}
            />
          ) : (
            <section className="cr-pane cr-detail-pane" data-testid="finding-detail-empty">
              <div className="cr-empty">选择左侧一条发现查看原文、理由与改法。</div>
            </section>
          )}
        </div>
      </div>

      <footer className="cr-statusbar" data-testid="contract-status-bar">
        <span>
          合同审核 · {partial ? '部分完成' : '审核结果'} · 发现 {counts.total} 处（必改 {counts.mustFix} · 建议争取 {counts.negotiate} · 需确认 {counts.lowConfirm} · 需法务 {counts.needsLegal}）
        </span>
        <span className="cr-statusbar-right" data-testid="result-status-right">
          {exportStatus ? exportStatus : `${sourceVersion} · ${result.input?.checklistLabel ?? '通用内置清单'} · ${formatDateTime(result.generatedAt)}`}
        </span>
      </footer>

      {showExport ? (
        <ExportPanel
          api={api}
          sessionId={sessionId}
          reviewId={review.reviewId}
          fileName={fileName}
          result={result}
          decisions={decisions}
          failedGroups={failedGroups}
          onClose={() => setShowExport(false)}
          onStatusMessage={setExportStatus}
        />
      ) : null}
    </div>
  );
}
