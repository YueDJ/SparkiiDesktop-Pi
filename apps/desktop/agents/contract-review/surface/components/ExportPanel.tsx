import { useEffect, useRef, useState } from 'react';
import type { ReviewDecision, ReviewResultPackage } from '../../../../shared/contract-review/domain.js';
import type { ContractExportKind } from '../../../../shared/contract-review/types-config.js';
import {
  deriveFindingCounts,
  exportDefaultFileName,
  humanizeExportError,
  validateExportFileName,
} from '../state/contract-view-state.js';
import type { ContractReviewWindowApi } from '../state/types.js';
import { ContractTag } from './ContractTag.js';

export interface ExportPanelProps {
  api: ContractReviewWindowApi;
  sessionId: string | null;
  reviewId: string;
  fileName: string;
  result: ReviewResultPackage | null;
  decisions: Record<string, ReviewDecision>;
  /** 部分完成时来自 progress 的失败分组（标题/错误）；未传时可回退 diagnostics.failedGroups 计数。 */
  failedGroups?: Array<{ title: string; error?: string }>;
  onClose: () => void;
  onStatusMessage: (message: string) => void;
}

const KINDS: Array<{
  id: ContractExportKind;
  title: string;
  badge?: string;
  description: string;
  testId: string;
}> = [
  {
    id: 'opinion',
    title: '审查意见书',
    badge: '默认',
    description: '按发现分组列出原文引用、理由与建议改法；可直接发给对方或内部留档。',
    testId: 'export-kind-opinion',
  },
  {
    id: 'revised',
    title: '修订版',
    badge: 'Word 修订',
    description: '始终包含完整原合同正文：已采纳项以修订模式标出增删改，需法务项保留批注，已采纳/需法务的无法定位或重叠项列入文末附录。',
    testId: 'export-kind-revised',
  },
  {
    id: 'clean',
    title: '清洁版',
    description: '始终包含完整原合同正文并接受全部已采纳改法，输出可直接签署的干净文本；已采纳/需法务的无法定位或重叠项列入文末附录。',
    testId: 'export-kind-clean',
  },
];

export function ExportPanel(props: ExportPanelProps) {
  const { api, sessionId, reviewId, fileName, result, decisions, failedGroups = [], onClose, onStatusMessage } = props;
  const [kind, setKind] = useState<ContractExportKind>('opinion');
  const [name, setName] = useState(() => exportDefaultFileName(fileName, 'opinion'));
  const [nameEdited, setNameEdited] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  const [success, setSuccess] = useState<{ fileName: string; targetPath?: string; warnings?: string[] } | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<Element | null>(null);
  const counts = deriveFindingCounts(result?.items ?? [], decisions);
  const failedGroupCount = Math.max(failedGroups.length, result?.diagnostics?.failedGroups ?? 0);
  const partial = result?.status === 'partial' || failedGroupCount > 0;
  const validation = validateExportFileName(name);
  const showNameError = !validation.ok && (nameEdited || submitAttempted || name.length > 0);

  useEffect(() => {
    mountedRef.current = true;
    previousFocusRef.current = typeof document !== 'undefined' ? document.activeElement : null;
    const focusTimer = setTimeout(() => {
      try { inputRef.current?.focus(); } catch { /* noop */ }
    }, 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!submittingRef.current) onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const nodes = dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (nodes.length === 0) return;
        const first = nodes[0]!;
        const last = nodes[nodes.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      mountedRef.current = false;
      clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown);
      const prev = previousFocusRef.current as HTMLElement | null;
      if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
        try { prev.focus(); } catch { /* noop */ }
      }
    };
  }, []);

  const selectKind = (next: ContractExportKind) => {
    if (submittingRef.current) return;
    setKind(next);
    setError(null);
    if (!nameEdited) {
      const nextName = exportDefaultFileName(fileName, next);
      setName(nextName);
    }
  };

  const submit = async () => {
    if (submittingRef.current) return;
    setSubmitAttempted(true);
    const checked = validateExportFileName(name);
    if (!checked.ok) return;
    if (typeof api.contractExport !== 'function') {
      const err = { title: '导出失败', detail: '当前版本暂不支持导出，请更新应用后重试。' };
      setError(err);
      onStatusMessage(`导出失败：${err.title}`);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.contractExport({
        sessionId: sessionId ?? '',
        reviewId,
        kind,
        fileName: checked.fileName,
      });
      if (!mountedRef.current) return;
      if (res && res.ok === true) {
        const outName = res.fileName ?? checked.fileName;
        const targetPath = res.targetPath;
        const warnings = Array.isArray(res.warnings) ? res.warnings.filter((w) => typeof w === 'string' && w.trim()) : [];
        setSuccess({ fileName: outName, ...(targetPath ? { targetPath } : {}), ...(warnings.length ? { warnings } : {}) });
        onStatusMessage(`已导出：${targetPath ?? outName}`);
      } else {
        const err = humanizeExportError(res && typeof res === 'object' ? (res.error ?? res) : res);
        setError(err);
        onStatusMessage(`导出失败：${err.title}`);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const mapped = humanizeExportError(err);
      setError(mapped);
      onStatusMessage(`导出失败：${mapped.title}`);
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const openDirectory = () => {
    const target = success?.targetPath ?? success?.fileName ?? '';
    if (!target) return;
    // openWorkspace 是工作区/目录打开入口（会确保目录存在再 shell.openPath）；
    // 不能把文件路径交给它（否则会尝试把文件名当目录）。这里取固定导出目录。
    const dir = target.replace(/[\\/][^\\/]*$/, '');
    if (dir && dir !== target && typeof api.openWorkspace === 'function') {
      void api.openWorkspace(dir);
    } else if (typeof api.openWorkspace === 'function') {
      void api.openWorkspace(target);
    } else if (typeof api.openPath === 'function') {
      void api.openPath(dir || target);
    }
  };

  return (
    <div
      className="cr-modal-layer"
      data-testid="export-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submittingRef.current) onClose();
      }}
    >
      <div
        className="cr-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cr-export-title"
        data-testid="export-panel"
        ref={dialogRef}
      >
        <header className="cr-modal-head">
          <div>
            <h2 id="cr-export-title">导出审核结果</h2>
            <p>
              {result?.document?.fileName ?? fileName} · {result?.configSource === 'enterprise' && result?.configVersion != null ? `企业配置 v${result.configVersion}` : result?.input?.checklistLabel ?? '通用内置清单'} · {counts.total} 条发现
            </p>
          </div>
          <button type="button" className="cr-icon-btn" aria-label="关闭导出面板" onClick={() => { if (!submittingRef.current) onClose(); }}>×</button>
        </header>
        <div className="cr-modal-body">
          {partial ? (
            <div className="cr-banner cr-banner--warn" role="status" data-testid="export-partial-notice">
              <div className="cr-banner-body">
                <b>部分完成：{failedGroupCount} 个分组未完成</b>
                {failedGroups.length > 0 ? (
                  <ul>
                    {failedGroups.map((group, index) => (
                      <li key={`${group.title}-${index}`}>{group.title}：{group.error ?? '未完成'}</li>
                    ))}
                  </ul>
                ) : null}
                <span>导出仅包含已完成部分，未完成分组的规则未审核，请人工核对。</span>
              </div>
            </div>
          ) : null}
          {success ? (
            <div className="cr-export-success" data-testid="export-success" role="status">
              <b>导出成功</b>
              <p>已保存到当前工作区 output/contract-review/。</p>
              <div className="cr-hint-box" data-testid="export-target">
                {success.targetPath ?? success.fileName}
              </div>
              {success.warnings && success.warnings.length > 0 ? (
                <div className="cr-banner cr-banner--warn" role="status" data-testid="export-warnings">
                  <div className="cr-banner-body">
                    <b>导出提示（{success.warnings.length} 条）</b>
                    {success.warnings.map((warning, index) => (
                      <span key={index}>{warning}</span>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="cr-row-actions">
                <button type="button" className="cr-btn cr-btn--sm" data-testid="open-export-folder" onClick={openDirectory}>
                  打开文件夹
                </button>
                <button type="button" className="cr-btn cr-btn--sm cr-btn--primary" onClick={onClose}>完成</button>
              </div>
            </div>
          ) : (
            <>
              {error ? (
                <div className="cr-error-box cr-export-error" role="alert" data-testid="export-error">
                  <div className="cr-error-body">
                    <b>{error.title}</b>
                    <p>{error.detail}</p>
                    <div className="cr-row-actions">
                      <button
                        type="button"
                        className="cr-btn cr-btn--sm"
                        data-testid="export-retry"
                        disabled={submitting}
                        onClick={() => { void submit(); }}
                      >
                        重试
                      </button>
                      <button
                        type="button"
                        className="cr-btn cr-btn--sm"
                        data-testid="export-change-name"
                        disabled={submitting}
                        onClick={() => { inputRef.current?.focus(); inputRef.current?.select(); }}
                      >
                        换文件名
                      </button>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="cr-icon-btn"
                    aria-label="关闭错误提示"
                    data-testid="export-error-close"
                    onClick={() => setError(null)}
                  >
                    ×
                  </button>
                </div>
              ) : null}

              <div className="cr-field">
                <div className="cr-field-label">导出格式</div>
                <div className="cr-export-options" role="radiogroup" aria-label="导出格式">
                  {KINDS.map((item) => {
                    const active = kind === item.id;
                    const desc = item.id === 'clean'
                      ? counts.accepted > 0
                        ? `应用已采纳的改法（${counts.accepted} 条），输出可直接签署的干净文本（保留完整原合同正文）。`
                        : '当前已采纳 0 条：输出完整原合同正文（未采纳任何修改），可直接签署或继续人工批注。'
                      : item.id === 'revised' && counts.accepted === 0
                        ? '当前已采纳 0 条：输出完整原合同正文，需法务确认项以批注标出，无法定位或重叠项列入文末附录。'
                        : item.description;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        aria-label={item.title}
                        data-testid={item.testId}
                        className={`cr-opt ${active ? 'on' : ''}`}
                        disabled={submitting}
                        onClick={() => selectKind(item.id)}
                      >
                        <span className="cr-radio" aria-hidden="true" />
                        <span className="cr-opt-body">
                          <b>
                            {item.title}
                            {item.badge ? <ContractTag tone={item.badge === '默认' ? 'accent' : 'neutral'}>{item.badge}</ContractTag> : null}
                          </b>
                          <span>{desc}</span>
                        </span>
                        <span className="cr-opt-ext">.docx</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="cr-export-row">
                <div className="cr-field cr-export-scope">
                  <span className="cr-field-label">导出范围</span>
                  <div className="cr-readonly-value" data-testid="export-scope-summary">
                    全部发现 {counts.total} 条 · 已采纳 {counts.accepted} 条 · 需法务确认 {counts.needsLegal} 条 · 原文锚点降级 {counts.unlocated} 条
                  </div>
                  <div className="cr-hint" data-testid="export-gate-hint">
                    修订版/清洁版始终输出完整原合同正文；导出时会按合同结构重新定位：无法定位或与其他修改重叠的已采纳/需法务项会列入文末「未自动应用的建议」，实际数量以导出结果提示为准。
                  </div>
                </div>
                <div className="cr-field cr-export-name-field">
                  <label htmlFor="cr-export-filename">文件名</label>
                  <input
                    id="cr-export-filename"
                    ref={inputRef}
                    className={`cr-input ${showNameError ? 'is-invalid' : ''}`}
                    data-testid="export-filename"
                    value={name}
                    disabled={submitting}
                    onChange={(e) => {
                      setName(e.target.value);
                      setNameEdited(true);
                    }}
                  />
                  {showNameError && !validation.ok ? (
                    <div className="cr-field-error" role="alert" data-testid="filename-error">
                      {validation.message}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="cr-hint-box cr-approval-hint">
                <b>导出需经现有审批门</b>：提交后进入审批中心，审批人批准后文件会在本机生成并保存到导出目录。文件在本机生成，合同原文不上传。
              </div>
              <div className="cr-hint">固定导出目录：当前工作区 output/contract-review/（不弹出系统保存框）。</div>
            </>
          )}
        </div>
        {!success ? (
          <footer className="cr-modal-foot">
            <span className="cr-hint">
              {error
                ? '仅本机写入失败 · 重试（如审批已过期，会再次提示）'
                : '审批人：商务负责人 / 法务（按现有审批设置）'}
            </span>
            <div className="cr-row-actions">
              <button type="button" className="cr-btn" disabled={submitting} onClick={onClose}>取消</button>
              <button
                type="button"
                className="cr-btn cr-btn--primary"
                data-testid="export-submit"
                disabled={submitting || !validation.ok}
                onClick={() => { void submit(); }}
              >
                {submitting ? '提交中…' : error ? '重试' : '提交导出'}
              </button>
            </div>
          </footer>
        ) : null}
      </div>
    </div>
  );
}
