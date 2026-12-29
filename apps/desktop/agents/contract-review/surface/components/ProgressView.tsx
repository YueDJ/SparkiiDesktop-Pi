import { useRef, useState } from 'react';
import type { ContractConfigViewState } from '../../../../shared/contract-review/types-config.js';
import type { ContractProgress } from '../../../../shared/contract-review/domain.js';
import {
  formatBusinessLines,
  isNeutralKnowledgeNotice,
  knowledgeNotice,
  lawLibraryFacts,
  reviewStatusLabel,
  safeHumanMessage,
  stageSummary,
  templateDisplayFromSummary,
} from '../state/contract-view-state.js';
import type { ContractReviewWindowApi } from '../state/types.js';
import type { ActiveProgressInfo } from './WorkbenchHome.js';

export interface ProgressViewProps {
  api: ContractReviewWindowApi;
  sessionId: string | null;
  active: ActiveProgressInfo;
  configState: ContractConfigViewState;
  onBack: () => void;
  onOpenResult: () => void;
  onProgressChanged: (progress: ContractProgress) => void;
  onStatusChanged: (status: ActiveProgressInfo['status']) => void;
}

export function ProgressView(props: ProgressViewProps) {
  const { api, sessionId, active, configState, onBack, onOpenResult, onProgressChanged, onStatusChanged } = props;
  const summary = stageSummary(active.progress);
  const [cancelling, setCancelling] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failureDismissed, setFailureDismissed] = useState(false);
  const cancelRef = useRef(false);
  const resumeRef = useRef(false);
  const cancelled = active.status === 'cancelled' || active.progress?.status === 'cancelled';
  const partial = active.status === 'partial' || active.progress?.status === 'partial';
  const completed = !partial && (active.status === 'completed' || active.progress?.status === 'completed');
  const failed = active.status === 'failed' || active.progress?.status === 'failed';
  const running = !cancelled && !partial && !completed && !failed;
  const resultAvailable = partial || completed;
  const failedGroups = (active.progress?.groups ?? []).filter((group) => group.state === 'failed');
  const terminalStatusText = partial
    ? reviewStatusLabel('partial')
    : completed
      ? reviewStatusLabel('completed')
      : cancelled
        ? '已取消'
        : failed
          ? '审核失败'
          : '审核中';

  const versionLabel = active.configVersion != null
    ? `企业配置 v${active.configVersion}`
    : '通用内置清单';
  const checklistLabel = active.checklistLabel || configState.configSummary?.checklistLabel || '通用内置清单';
  const template = templateDisplayFromSummary(configState.configSummary?.template ?? null);
  const lawFacts = lawLibraryFacts(configState.lawLibrary);
  const knowledgeText = knowledgeNotice(configState);
  const currentGroup = active.progress?.groups?.find((g) => g.state === 'running')
    ?? active.progress?.groups?.find((g) => g.state === 'failed');

  const cancelReview = async () => {
    if (cancelRef.current) return;
    cancelRef.current = true;
    setCancelling(true);
    setError(null);
    try {
      if (typeof api.contractCancelReview === 'function') {
        const res: any = await api.contractCancelReview({
          sessionId: sessionId ?? active.sessionId ?? '',
          reviewId: active.reviewId,
        });
        if (res && res.ok === false) {
          setError(safeHumanMessage(res.error?.message, '取消审核失败，请稍后重试'));
          return;
        }
        if (res && res.cancelled === false) {
          // 主进程未找到进行中的审核（可能已完成/已取消）：不伪造 cancelled，交给轮询/结果页刷新。
          setError('当前审核已结束或无法取消，请稍后查看结果');
          return;
        }
      }
      onStatusChanged('cancelled');
      onProgressChanged({
        ...(active.progress ?? {
          reviewId: active.reviewId,
          sessionId: sessionId ?? '',
          runId: '',
          status: 'cancelled',
          phase: 'parse',
          stages: [],
          groups: [],
          startedAt: '',
          updatedAt: '',
        }),
        status: 'cancelled',
      });
    } catch {
      setError('取消审核失败，请稍后重试');
    } finally {
      cancelRef.current = false;
      setCancelling(false);
    }
  };

  const resumeReview = async () => {
    if (resumeRef.current) return;
    resumeRef.current = true;
    setResuming(true);
    setError(null);
    try {
      if (typeof api.contractStartReview !== 'function') {
        setError('当前版本暂不支持继续审核');
        return;
      }
      const payload: any = {
        sessionId: sessionId ?? active.sessionId ?? '',
        resume: true,
        reviewId: active.reviewId,
        ...(active.documentPath ? { documentPath: active.documentPath } : {}),
      };
      const raw: any = await api.contractStartReview(payload);
      if (raw?.ok === false || raw?.error) {
        setError(failed ? '重试审核失败，请稍后重试' : '继续审核失败，请稍后重试');
        return;
      }
      onStatusChanged('running');
      onProgressChanged({
        ...(active.progress ?? {
          reviewId: active.reviewId,
          sessionId: sessionId ?? '',
          runId: '',
          status: 'running',
          phase: 'parse',
          stages: [],
          groups: [],
          startedAt: '',
          updatedAt: '',
        }),
        status: 'running',
      });
    } catch {
      setError(failed ? '重试审核失败，请稍后重试' : '继续审核失败，请稍后重试');
    } finally {
      resumeRef.current = false;
      setResuming(false);
    }
  };

  return (
    <div className="cr-page" data-testid="contract-progress" data-view="progress">
      <header className="cr-page-head">
        <div className="cr-page-head-main">
          <h1>
            <button type="button" className="cr-back-btn" aria-label="返回工作台" onClick={onBack}>←</button>
            {active.fileName}
            <span className={`cr-chip ${partial ? 'cr-chip--warn' : completed ? 'cr-chip--ok' : cancelled || failed ? 'cr-chip--risk' : 'cr-chip--accent'}`}>
              <span className="cr-dot" />
              {terminalStatusText}
            </span>
          </h1>
          <p>
            正在按{checklistLabel} 审核 · 本次使用{versionLabel}（固定不随新版本变化）。
          </p>
        </div>
        <div className="cr-head-right">
          <span className="cr-sync-chip">
            <span className="cr-dot" />
            {running ? `进度已保存${active.progress?.updatedAt ? ` · ${String(active.progress.updatedAt).slice(11, 16)}` : ''}` : terminalStatusText}
          </span>
        </div>
      </header>

      {error ? (
        <div className="cr-banner cr-banner--err" role="alert" data-testid="progress-error">
          <div className="cr-banner-body"><b>{error}</b></div>
          <div className="cr-banner-actions">
            <button type="button" className="cr-icon-btn" aria-label="关闭错误提示" onClick={() => setError(null)}>×</button>
          </div>
        </div>
      ) : null}
      {partial ? (
        <div className="cr-banner cr-banner--warn" role="status" data-testid="progress-partial-notice">
          <div className="cr-banner-body">
            <b>部分完成：{failedGroups.length} 个分组未完成</b>
            {failedGroups.length > 0 ? (
              <ul>
                {failedGroups.map((group) => (
                  <li key={group.id}>{group.title}：{group.error ?? '未完成'}</li>
                ))}
              </ul>
            ) : (
              <span>部分分组失败，未完成分组的模型发现缺失。</span>
            )}
            <span>这些分组的规则未完成审核，导出仅包含已完成部分；请人工核对缺失分组。</span>
          </div>
        </div>
      ) : null}
      {failed && !failureDismissed ? (
        <div className="cr-banner cr-banner--err" role="alert" data-testid="progress-failed-error">
          <div className="cr-banner-body">
            <b>审核失败</b>
            <span>本次审核未能完成，已完成的部分会保留。可重试本次审核（从已完成的阶段继续），或返回工作台重新审核。</span>
          </div>
          <div className="cr-banner-actions">
            <button type="button" className="cr-icon-btn" aria-label="关闭错误提示" onClick={() => setFailureDismissed(true)}>×</button>
          </div>
        </div>
      ) : null}

      <div className="cr-prog-grid">
        <section className="cr-card cr-prog-card" role="status" aria-live="polite">
          <div className="cr-prog-top">
            {running ? <span className="cr-spinner" aria-hidden="true" /> : null}
            <div className="cr-prog-title">{partial ? '部分完成' : completed ? '审核完成' : cancelled ? '审核已取消' : failed ? '审核失败' : '正在审核'}</div>
            <div className="cr-prog-eta">阶段 {summary.currentIndex} / 4 · {summary.percent}%</div>
          </div>
          <div className="cr-bar" aria-hidden="true"><i style={{ width: `${summary.percent}%` }} /></div>
          <ol className="cr-stages">
            {summary.stages.map((stage, index) => (
              <li key={stage.id} className={`cr-stage ${stage.state}`} data-stage={stage.id} data-state={stage.state}>
                <span className="cr-st-ic" aria-hidden="true">
                  {stage.state === 'done' ? '✓' : stage.state === 'active' ? <span className="cr-spinner cr-spinner--sm" /> : stage.state === 'failed' ? '!' : index + 1}
                </span>
                <div className="cr-st-body">
                  <b>{stage.label}</b>
                  <span>{stage.detail}</span>
                </div>
                <span className="cr-st-right">
                  {stage.state === 'done' ? '完成' : stage.state === 'active' ? '进行中' : stage.state === 'failed' ? '失败' : '等待'}
                </span>
              </li>
            ))}
          </ol>
          {currentGroup ? (
            <div className="cr-hint cr-inline-note" data-testid="progress-current-group">
              当前分组：{currentGroup.title}（{currentGroup.state === 'running' ? `第 ${currentGroup.attempts ?? 1} 次尝试` : currentGroup.state === 'failed' ? '失败' : '处理中'}）
            </div>
          ) : null}
          <div className="cr-slot-note">
            <span>
              <b>可以离开此页。</b>审核在后台继续，进度自动保存；回到工作台或重新打开智能体时会回到这里。
            </span>
          </div>
          <div className="cr-prog-foot">
            <span className="cr-hint">按钮已锁定：审核完成前不能重复提交或导出</span>
            <div className="cr-row-actions">
              <button type="button" className="cr-btn" onClick={onBack}>返回工作台</button>
              {cancelled ? (
                <button
                  type="button"
                  className="cr-btn cr-btn--primary"
                  data-testid="resume-cancelled-review"
                  disabled={resuming}
                  onClick={() => { void resumeReview(); }}
                >
                  {resuming ? '继续中…' : '继续审核'}
                </button>
              ) : failed ? (
                <>
                  <button
                    type="button"
                    className="cr-btn cr-btn--primary"
                    data-testid="retry-failed-review"
                    disabled={resuming}
                    onClick={() => { void resumeReview(); }}
                  >
                    {resuming ? '重试中…' : '重试本次审核'}
                  </button>
                  <button type="button" className="cr-btn" onClick={onBack}>返回工作台重新审核</button>
                </>
              ) : (
                <button
                  type="button"
                  className="cr-btn cr-btn--primary"
                  data-testid="open-result"
                  disabled={!resultAvailable}
                  onClick={onOpenResult}
                >
                  {resultAvailable ? '查看结果' : '查看结果（完成后可用）'}
                </button>
              )}
            </div>
          </div>
          {running ? (
            <div className="cr-prog-foot cr-prog-foot--cancel">
              <span className="cr-hint">取消后已完成的部分会保留，可在进度页继续审核。</span>
              <button
                type="button"
                className="cr-btn cr-btn--sm cr-btn--danger"
                data-testid="cancel-review"
                disabled={cancelling}
                onClick={() => { void cancelReview(); }}
              >
                {cancelling ? '取消中…' : '取消审核'}
              </button>
            </div>
          ) : null}
        </section>

        <div className="cr-stack">
          <section className="cr-card">
            <header className="cr-card-head">
              <h3>本次使用</h3>
              <span className="cr-chip">{versionLabel}</span>
            </header>
            <div className="cr-card-pad cr-tpl-list">
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">审查清单</span>
                <span className="cr-tpl-r">{checklistLabel}<span>配置版本固定</span></span>
              </div>
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">合同模板</span>
                <span className="cr-tpl-r">
                  {template.access === 'ok' && !template.comparisonDisabled
                    ? `${template.name ?? '企业模板'}${template.version ? ` ${template.version}` : ''}`
                    : template.statusText}
                  <span>{template.access === 'ok' ? `锁定 ${template.lockedCount} · 可填 ${template.fillableCount}` : `锁定条款 ${template.lockedCount} · 可填字段 ${template.fillableCount}`}</span>
                </span>
              </div>
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">业务线</span>
                <span className="cr-tpl-r">{formatBusinessLines(configState.configSummary?.businessLines)}</span>
              </div>
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">知识库</span>
                <span className="cr-tpl-r">
                  {active.configVersion == null ? '不可用（通用内置清单）' : configState.knowledge?.datasets?.length ? `${configState.knowledge.datasets.length} 个可用` : '未绑定知识库'}
                </span>
              </div>
              <div className="cr-tpl-row">
                <span className="cr-tpl-l">法规库</span>
                <span className="cr-tpl-r">{lawFacts.unavailable ? '无法条可用' : `v${lawFacts.version}`}<span>{lawFacts.sourceLabel}</span></span>
              </div>
            </div>
            {knowledgeText ? <div className={`cr-card-pad cr-hint${isNeutralKnowledgeNotice(knowledgeText) ? '' : ' cr-warn-text'}`}>{knowledgeText}</div> : null}
            <div className="cr-card-pad cr-side-foot">
              <div className="cr-hint-box">
                <b>版本固定</b>：进行中的审核使用开始时的配置{active.configVersion != null ? ` v${active.configVersion}` : '（通用内置清单）'}；期间管理员发布新版本不会打断本次审核，并在新审核生效。
              </div>
            </div>
          </section>
          <section className="cr-card">
            <header className="cr-card-head"><h3>网络与离开</h3></header>
            <div className="cr-card-pad cr-kv-list">
              <div className="cr-kv"><span>审核位置</span><b>本机运行</b></div>
              <div className="cr-kv"><span>合同原文</span><b>不上传</b></div>
              <div className="cr-kv"><span>进度保存</span><b>自动</b></div>
              <div className="cr-hint">关闭窗口后再打开，会从已保存的阶段继续显示。</div>
            </div>
          </section>
        </div>
      </div>
      <footer className="cr-statusbar" data-testid="contract-status-bar">
        <span>合同审核 · {terminalStatusText} · {active.fileName}</span>
        <span className="cr-statusbar-right">
          阶段 {summary.currentIndex}/4 {summary.currentLabel} · {summary.percent}% · {versionLabel}
        </span>
      </footer>
    </div>
  );
}
