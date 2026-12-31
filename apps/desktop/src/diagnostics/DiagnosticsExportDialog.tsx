import { useEffect, useMemo, useState } from 'react';
import { Button, Modal } from '@sparkii/ui';
import type {
  DiagnosticsExportRecord, DiagnosticsExportRequest, DiagnosticsExportResult, DiagnosticsPreview,
  DiagnosticsRange, DiagnosticsSessionOption,
} from '../../electron/preload/api-types.js';

const PROBLEM_CODE_RE = /^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$/;

export interface DiagnosticsExportDialogApi {
  diagnosticsPreview?: (request: DiagnosticsExportRequest) => Promise<DiagnosticsPreview>;
  diagnosticsExport?: (input: { request: DiagnosticsExportRequest; previewToken: string }) => Promise<DiagnosticsExportResult>;
  diagnosticsListSessions?: () => Promise<DiagnosticsSessionOption[]>;
  showDiagnosticsInFolder?: (input: { bundleId: string }) => Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  listDiagnosticsExports?: () => Promise<DiagnosticsExportRecord[]>;
}

const RANGES: Array<{ value: DiagnosticsRange; label: string }> = [
  { value: '1h', label: '最近 1 小时' },
  { value: '24h', label: '最近 24 小时' },
  { value: '7d', label: '最近 7 天' },
  { value: 'problem', label: '按问题编号' },
];

function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(ts: number | null | undefined): string {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? new Date(ts).toLocaleString('zh-CN') : '—';
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  const text = error instanceof Error ? error.message : String(error ?? '');
  const m = /\b(E-[0-9A-F]{12,16}|DIAG_[A-Z0-9_]+|[A-Z][A-Z0-9_]{5,})\b/.exec(text);
  return m ? m[1]! : 'DIAG_WORKER_FAILED';
}

export interface DiagnosticsExportDialogProps {
  open: boolean;
  onClose(): void;
  api?: DiagnosticsExportDialogApi;
  initialProblemCode?: string;
  onViewNotifications?(): void;
  onExported?(result: DiagnosticsExportResult): void;
}

export function DiagnosticsExportDialog({ open, onClose, api, initialProblemCode, onViewNotifications, onExported }: DiagnosticsExportDialogProps) {
  const [range, setRange] = useState<DiagnosticsRange>('24h');
  const [problemCode, setProblemCode] = useState('');
  const [includeSessions, setIncludeSessions] = useState(false);
  const [keepFileNames, setKeepFileNames] = useState(false);
  const [sessions, setSessions] = useState<DiagnosticsSessionOption[]>([]);
  const [selectedSessions, setSelectedSessions] = useState<string[]>([]);
  const [sessionsError, setSessionsError] = useState('');
  const [inlineError, setInlineError] = useState('');
  const [preview, setPreview] = useState<DiagnosticsPreview | null>(null);
  const [previewKey, setPreviewKey] = useState('');
  const [phase, setPhase] = useState<'config' | 'exporting' | 'result'>('config');
  const [failure, setFailure] = useState<{ code: string; message: string; problemCode?: string; targetProblemCode?: string } | null>(null);
  const [result, setResult] = useState<DiagnosticsExportResult | null>(null);

  const reset = () => {
    const prefilled = initialProblemCode && PROBLEM_CODE_RE.test(initialProblemCode) ? initialProblemCode : '';
    setRange(prefilled ? 'problem' : '24h');
    setProblemCode(prefilled);
    setIncludeSessions(false);
    setKeepFileNames(false);
    setSessions([]);
    setSelectedSessions([]);
    setSessionsError('');
    setInlineError('');
    setPreview(null);
    setPreviewKey('');
    setPhase('config');
    setFailure(null);
    setResult(null);
  };

  useEffect(() => {
    if (open) reset();
  }, [open, initialProblemCode]);

  useEffect(() => {
    if (!open || !includeSessions) return undefined;
    if (!api?.diagnosticsListSessions) { setSessionsError('会话列表接口不可用'); return undefined; }
    let cancelled = false;
    setSessionsError('');
    void api.diagnosticsListSessions().then((rows) => {
      if (!cancelled) setSessions(Array.isArray(rows) ? rows : []);
    }).catch(() => {
      if (!cancelled) setSessionsError('会话列表读取失败');
    });
    return () => { cancelled = true; };
  }, [open, includeSessions, api]);

  const buildRequest = (): DiagnosticsExportRequest => {
    const req: DiagnosticsExportRequest = {
      range,
      includeSessions,
      ...(includeSessions && selectedSessions.length > 0 ? { sessionIds: selectedSessions } : {}),
      ...(includeSessions && keepFileNames ? { keepFileNames: true } : {}),
    };
    if (range === 'problem') req.problemCode = problemCode.trim();
    return req;
  };
  const request = buildRequest();
  const requestKey = useMemo(() => JSON.stringify({
    range: request.range,
    problemCode: request.problemCode ?? null,
    includeSessions: request.includeSessions === true,
    sessionIds: [...(request.sessionIds ?? [])].sort(),
    keepFileNames: request.keepFileNames === true,
  }), [request.range, request.problemCode, request.includeSessions, request.keepFileNames, (request.sessionIds ?? []).join(',')]);

  const clearPreview = () => {
    setPreview(null);
    setPreviewKey('');
  };

  const validate = (): string => {
    if (range === 'problem' && !PROBLEM_CODE_RE.test(problemCode.trim())) {
      return '问题编号格式无效，请输入 E- 开头的 12 或 16 位大写十六进制编号';
    }
    if (includeSessions) {
      if (selectedSessions.length < 1) return '请选择 1–5 个会话';
      if (selectedSessions.length > 5) return '最多选择 5 个会话';
    }
    if (!includeSessions && keepFileNames) return '仅在包含会话时可选择保留文件名';
    return '';
  };

  const setConfig = (fn: () => void) => {
    clearPreview();
    setInlineError('');
    setFailure(null);
    fn();
  };

  const fetchPreview = async (): Promise<DiagnosticsPreview | null> => {
    const problem = validate();
    if (problem) { setInlineError(problem); return null; }
    if (!api?.diagnosticsPreview) { setInlineError('诊断预览接口不可用'); return null; }
    setInlineError('');
    try {
      const next = await api.diagnosticsPreview(request);
      setPreview(next);
      setPreviewKey(requestKey);
      if (next.blocking) setInlineError(`${next.blocking.code}：${next.blocking.message}`);
      return next;
    } catch (error) {
      const code = errorCodeOf(error);
      setInlineError(`${code}：诊断预览失败`);
      return null;
    }
  };

  const runPreview = async () => {
    if (phase === 'exporting') return;
    setPhase('config');
    await fetchPreview();
  };

  const runExport = async (useExistingPreview: boolean) => {
    if (phase === 'exporting') return;
    const problem = validate();
    if (problem) { setInlineError(problem); return; }
    if (!api?.diagnosticsExport) { setInlineError('诊断导出接口不可用'); return; }
    let activePreview = useExistingPreview && preview && previewKey === requestKey ? preview : null;
    if (!activePreview) activePreview = await fetchPreview();
    if (!activePreview) return;
    if (activePreview.blocking) {
      setInlineError(`${activePreview.blocking.code}：${activePreview.blocking.message}`);
      return;
    }
    if (!activePreview.previewToken) {
      setInlineError('预览未生成有效令牌，请重试');
      return;
    }
    setFailure(null);
    setInlineError('');
    setPhase('exporting');
    try {
      const res = await api.diagnosticsExport({ request, previewToken: activePreview.previewToken });
      if (res?.ok) {
        setResult(res);
        setPhase('result');
        onExported?.(res);
        return;
      }
      if (res?.canceled || res?.error?.code === 'DIAG_CANCELED') {
        setPhase('config');
        return;
      }
      const code = res?.error?.code ?? 'DIAG_WORKER_FAILED';
      const message = res?.error?.message ?? '诊断包导出失败，请重试';
      setPhase('config');
      setFailure({
        code, message,
        ...(res?.error?.problemCode ? { problemCode: res.error.problemCode } : {}),
        ...(request.range === 'problem' && request.problemCode ? { targetProblemCode: request.problemCode } : {}),
      });
    } catch (error) {
      const code = errorCodeOf(error);
      setPhase('config');
      setFailure({
        code, message: '诊断包导出失败，请重试',
        ...(request.range === 'problem' && request.problemCode ? { targetProblemCode: request.problemCode } : {}),
      });
    }
  };

  const close = () => {
    if (phase === 'exporting') return;
    onClose();
  };

  const toggleSession = (sessionId: string, checked: boolean) => {
    setConfig(() => {
      setSelectedSessions((prev) => {
        if (checked) return prev.includes(sessionId) ? prev : [...prev, sessionId].slice(0, 5);
        return prev.filter((id) => id !== sessionId);
      });
    });
  };

  const previewMismatch = preview !== null && previewKey !== requestKey;
  const canInteract = phase !== 'exporting';
  const problemFormatInvalid = range === 'problem' && !PROBLEM_CODE_RE.test(problemCode.trim());
  const configBlocked = problemFormatInvalid || inlineError.includes('问题编号') || inlineError.includes('DIAG_UNKNOWN_PROBLEM');

  return (
    <Modal open={open} title="导出诊断包" onClose={close} className="ui-modal--diagnostics">
      <div className="diagnostics-dialog" data-testid="diagnostics-export-dialog">
        {phase === 'result' && result ? (
          <>
            <div className="diagnostics-dialog-scroll" data-testid="diagnostics-dialog-scroll">
              <div className="diagnostics-dialog-result" data-testid="diagnostics-export-result">
                <div className="diagnostics-dialog-title" role="status">导出成功</div>
                <div className="diagnostics-dialog-meta">编号：<code data-testid="diagnostics-result-bundle-id">{result.bundleId ?? '—'}</code></div>
                <div className="diagnostics-dialog-meta">大小：{formatBytes(result.bytes)}</div>
                <div className="diagnostics-dialog-meta">保存位置：{result.filePath ?? '—'}</div>
              </div>
            </div>
            <div className="settings-actions diagnostics-dialog-actions" data-testid="diagnostics-dialog-actions">
              <Button
                size="sm"
                data-testid="diagnostics-show-in-folder"
                onClick={() => { if (result.bundleId) void api?.showDiagnosticsInFolder?.({ bundleId: result.bundleId }); }}
              >在文件夹中显示</Button>
              <Button size="sm" data-testid="diagnostics-export-again" onClick={reset}>再导一份</Button>
              <Button size="sm" variant="ghost" onClick={close}>关闭</Button>
            </div>
          </>
        ) : (
          <>
            <div className="diagnostics-dialog-scroll" data-testid="diagnostics-dialog-scroll">
            <div className="diagnostics-dialog-section" aria-label="范围">
              <div className="diagnostics-dialog-label">范围</div>
              <div className="diagnostics-dialog-ranges" role="radiogroup" aria-label="诊断范围">
                {RANGES.map((item) => (
                  <label key={item.value} className="diagnostics-dialog-radio">
                    <input
                      type="radio"
                      name="diagnostics-range"
                      value={item.value}
                      checked={range === item.value}
                      disabled={!canInteract}
                      onChange={() => setConfig(() => setRange(item.value))}
                    />
                    {item.label}
                  </label>
                ))}
              </div>
              {range === 'problem' && (
                <div className="diagnostics-dialog-field">
                  <label htmlFor="diagnostics-problem-code">问题编号</label>
                  <input
                    id="diagnostics-problem-code"
                    className="ui-field"
                    data-testid="diagnostics-problem-code"
                    value={problemCode}
                    placeholder="E-XXXXXXXXXXXXXXXX"
                    disabled={!canInteract}
                    onChange={(e) => setConfig(() => setProblemCode(e.target.value.toUpperCase()))}
                  />
                  {problemCode.trim() && !PROBLEM_CODE_RE.test(problemCode.trim()) && (
                    <div className="diagnostics-dialog-inline-error" role="alert">问题编号格式无效</div>
                  )}
                </div>
              )}
            </div>

            <div className="diagnostics-dialog-section" aria-label="包含项">
              <div className="diagnostics-dialog-label">包含项</div>
              <label className="diagnostics-dialog-check">
                <input
                  type="checkbox"
                  data-testid="diagnostics-include-sessions"
                  checked={includeSessions}
                  disabled={!canInteract}
                  onChange={(e) => setConfig(() => {
                    const checked = e.target.checked;
                    setIncludeSessions(checked);
                    if (!checked) { setKeepFileNames(false); setSelectedSessions([]); }
                  })}
                />
                包含选中会话的已脱敏对话
              </label>
              <label className="diagnostics-dialog-check">
                <input
                  type="checkbox"
                  data-testid="diagnostics-keep-filenames"
                  checked={keepFileNames}
                  disabled={!canInteract || !includeSessions}
                  onChange={(e) => setConfig(() => setKeepFileNames(e.target.checked))}
                />
                在会话内容中保留文件名
              </label>
              <p className="ui-muted">「保留文件名」仅影响会话正文；events/errors/summary/manifest/diagnostics 仍不含文件名。</p>
              {includeSessions && (
                <div className="diagnostics-dialog-sessions" data-testid="diagnostics-session-picker">
                  {sessionsError && <div className="diagnostics-dialog-inline-error" role="alert">{sessionsError}</div>}
                  {!sessionsError && sessions.length === 0 && <div className="ui-muted">暂无可选会话</div>}
                  {!sessionsError && sessions.map((item) => {
                    const checked = selectedSessions.includes(item.sessionId);
                    const atLimit = selectedSessions.length >= 5 && !checked;
                    return (
                      <label key={item.sessionId} className="diagnostics-dialog-check" data-testid="diagnostics-session-option">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!canInteract || atLimit}
                          onChange={(e) => toggleSession(item.sessionId, e.target.checked)}
                        />
                        {`会话 ${item.sessionId.slice(0, 8)} · ${formatTime(item.updatedAt)}`}
                      </label>
                    );
                  })}
                  <div className="ui-muted">最多选择 5 个会话</div>
                </div>
              )}
            </div>

            <div className="diagnostics-dialog-section diagnostics-dialog-exclusions" aria-label="默认排除项">
              <div className="diagnostics-dialog-label">只读排除声明</div>
              <p className="ui-muted">
                诊断包默认排除对话内容、文档正文与文件名、平台票、API Key、密码、Cookie、钥匙串、连接器凭据，以及默认排除项（运行环境与私有数据文件）。
              </p>
              <p className="ui-muted">诊断包保存在本机，需要你自行发给支持；不会自动上传。</p>
            </div>

            {inlineError && <div className="diagnostics-dialog-inline-error" role="alert" data-testid="diagnostics-dialog-inline-error">{inlineError}</div>}

            {failure && (
              <div className="diagnostics-dialog-failure" role="alert" aria-live="assertive" data-testid="diagnostics-export-error">
                <div className="diagnostics-dialog-failure-title">诊断包导出失败</div>
                <div>错误码：<code>{failure.code}</code></div>
                {(failure.problemCode ?? failure.targetProblemCode) && (
                  <div>问题编号：<code data-testid="diagnostics-export-problem-code">{failure.problemCode ?? failure.targetProblemCode}</code></div>
                )}
                {failure.problemCode && failure.targetProblemCode && failure.problemCode !== failure.targetProblemCode && (
                  <div>目标问题编号：<code>{failure.targetProblemCode}</code></div>
                )}
                <div>{failure.message}</div>
                <div className="settings-actions">
                  <Button size="sm" data-testid="diagnostics-export-retry" onClick={() => void runExport(false)}>重试</Button>
                  <Button size="sm" onClick={() => setFailure(null)}>关闭提示</Button>
                  <Button size="sm" variant="ghost" onClick={() => onViewNotifications?.()}>查看通知</Button>
                </div>
              </div>
            )}

            {preview && !previewMismatch && (
              <div className="diagnostics-dialog-preview" data-testid="diagnostics-preview">
                <div className="diagnostics-dialog-label">预览</div>
                <div>时间窗：{formatTime(preview.window.from)} — {formatTime(preview.window.to)}{preview.window.clamped ? '（已截断到 7 天）' : ''}</div>
                <div>问题 {preview.counts.problems} 组 · 事件约 {preview.counts.events} 条 · 日志段 {preview.counts.logSegments} · 会话 {preview.counts.sessions} · 预计 {formatBytes(preview.counts.estimatedBytes)}</div>
                {preview.problems.length > 0 && (
                  <div className="diagnostics-dialog-problems" data-testid="diagnostics-preview-problems">
                    {preview.problems.map((p) => (
                      <div key={`${p.problemCode}-${p.fingerprint ?? ''}`}>{p.problemCode} × {p.occurrences} · {p.component} · {p.errorCode}</div>
                    ))}
                    {preview.problemsOmitted > 0 && <div>另有 {preview.problemsOmitted} 个问题未列出</div>}
                  </div>
                )}
                {preview.warnings.length > 0 && <div className="ui-muted">{preview.warnings.join('；')}</div>}
                {preview.blocking && <div className="diagnostics-dialog-inline-error" role="alert">{preview.blocking.code}：{preview.blocking.message}</div>}
                {preview.containsSensitive && <div className="ui-muted">本次包含会话内容（将标记为含敏感内容）</div>}
              </div>
            )}
            </div>

            <div className="settings-actions diagnostics-dialog-actions" data-testid="diagnostics-dialog-actions">
              <Button size="sm" disabled={!canInteract} onClick={() => void runPreview()}>预览</Button>
              <Button size="sm" variant="primary" loading={phase === 'exporting'} disabled={!canInteract || configBlocked} onClick={() => void runExport(true)}>
                {phase === 'exporting' ? '正在导出…' : '导出诊断包'}
              </Button>
              <Button size="sm" variant="ghost" disabled={phase === 'exporting'} onClick={close}>取消</Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
