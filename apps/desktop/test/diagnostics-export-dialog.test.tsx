import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { DiagnosticsExportDialog, type DiagnosticsExportDialogApi } from '../src/diagnostics/DiagnosticsExportDialog.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOW = 1_800_000_000_000;

function preview(over: Record<string, unknown> = {}) {
  return {
    previewToken: 'a'.repeat(32),
    window: { from: NOW - 86_400_000, to: NOW, range: '24h', clamped: false },
    counts: { events: 12, problems: 2, sessions: 0, logSegments: 3, estimatedBytes: 4096 },
    problems: [
      { problemCode: 'E-AAAAAAAAAAAA', component: 'main', errorCode: 'MAIN_ERROR', occurrences: 2, occurrenceBasis: 'error-store-30d', firstSeen: NOW - 1000, lastSeen: NOW, traceIds: [] },
    ],
    problemsOmitted: 1,
    sessions: [],
    warnings: [],
    containsSensitive: false,
    requestEcho: { range: '24h', includeSessions: false, keepFileNames: false },
    ...over,
  };
}

function makeApi(over: Partial<DiagnosticsExportDialogApi> = {}) {
  const api: DiagnosticsExportDialogApi = {
    diagnosticsPreview: vi.fn(async () => preview()),
    diagnosticsExport: vi.fn(async () => ({ ok: true, bundleId: 'bundle-1234567890', filePath: 'C:/tmp/Sparkii-diagnostics.zip', bytes: 4096 })),
    diagnosticsListSessions: vi.fn(async () => [
      { sessionId: 'session-abcdef12', updatedAt: NOW - 1000 },
      { sessionId: 'session-99999999', updatedAt: NOW - 2000 },
    ]),
    showDiagnosticsInFolder: vi.fn(async () => ({ ok: true as const })),
    ...over,
  };
  return api;
}

describe('W6 DiagnosticsExportDialog', () => {
  it('defaults to 24h and options OFF, shows privacy exclusions and uses previewToken for export', async () => {
    const api = makeApi();
    const onExported = vi.fn();
    render(<DiagnosticsExportDialog open initialProblemCode={undefined} api={api} onClose={() => {}} onExported={onExported} />);
    expect((screen.getByRole('radio', { name: '最近 24 小时' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: '包含选中会话的已脱敏对话' }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: '在会话内容中保留文件名' }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: '在会话内容中保留文件名' }) as HTMLInputElement).disabled).toBe(true);
    const text = document.body.textContent ?? '';
    expect(text).toContain('平台票');
    expect(text).toContain('API Key');
    expect(text).toContain('诊断包保存在本机');
    expect(text).toContain('不会自动上传');
    expect(api.diagnosticsListSessions).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    const previewBox = await screen.findByTestId('diagnostics-preview');
    expect(previewBox.textContent).toContain('问题 2 组');
    expect(previewBox.textContent).toContain('E-AAAAAAAAAAAA');
    expect(api.diagnosticsPreview).toHaveBeenCalledWith({ range: '24h', includeSessions: false });

    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }));
    await screen.findByTestId('diagnostics-export-result');
    expect(api.diagnosticsExport).toHaveBeenCalledWith({
      request: { range: '24h', includeSessions: false },
      previewToken: 'a'.repeat(32),
    });
    expect(onExported).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('diagnostics-export-result').textContent).toContain('bundle-1234567890');
    expect(screen.getByTestId('diagnostics-export-result').textContent).toContain('4.0 KB');
    fireEvent.click(screen.getByTestId('diagnostics-show-in-folder'));
    await waitFor(() => expect(api.showDiagnosticsInFolder).toHaveBeenCalledWith({ bundleId: 'bundle-1234567890' }));
    fireEvent.click(screen.getByTestId('diagnostics-export-again'));
    expect((screen.getByRole('radio', { name: '最近 24 小时' }) as HTMLInputElement).checked).toBe(true);
  });

  it('session selection requires list, displays session id prefix + time, allows 1–5 and keepFileNames', async () => {
    const api = makeApi();
    render(<DiagnosticsExportDialog open api={api} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('checkbox', { name: '包含选中会话的已脱敏对话' }));
    await waitFor(() => expect(api.diagnosticsListSessions).toHaveBeenCalled());
    const options = await screen.findAllByTestId('diagnostics-session-option');
    expect(options).toHaveLength(2);
    expect(options[0]!.textContent).toMatch(/会话 session- · /);
    expect(options[0]!.textContent).not.toContain('SECRET');
    const keep = screen.getByRole('checkbox', { name: '在会话内容中保留文件名' }) as HTMLInputElement;
    expect(keep.disabled).toBe(false);
    // 0 selected -> blocked
    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }));
    expect((await screen.findByTestId('diagnostics-dialog-inline-error')).textContent).toContain('请选择 1–5 个会话');
    expect(api.diagnosticsPreview).not.toHaveBeenCalled();
    // select one + keep names
    fireEvent.click(options[0]!.querySelector('input')!);
    fireEvent.click(keep);
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    await waitFor(() => expect(api.diagnosticsPreview).toHaveBeenCalledWith({
      range: '24h', includeSessions: true, sessionIds: ['session-abcdef12'], keepFileNames: true,
    }));
  });

  it('initialProblemCode prefills problem range and validates code; unknown problem blocks export', async () => {
    const api = makeApi({
      diagnosticsPreview: vi.fn(async () => { throw Object.assign(new Error('DIAG_UNKNOWN_PROBLEM'), { code: 'DIAG_UNKNOWN_PROBLEM' }); }),
    });
    render(<DiagnosticsExportDialog open initialProblemCode="E-BBBBBBBBBBBB" api={api} onClose={() => {}} />);
    expect((screen.getByRole('radio', { name: '按问题编号' }) as HTMLInputElement).checked).toBe(true);
    const input = screen.getByTestId('diagnostics-problem-code') as HTMLInputElement;
    expect(input.value).toBe('E-BBBBBBBBBBBB');
    fireEvent.change(input, { target: { value: 'BAD' } });
    expect(await screen.findByText('问题编号格式无效')).toBeTruthy();
    expect((screen.getByRole('button', { name: '导出诊断包' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'E-000000000000' } });
    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }));
    expect((await screen.findByTestId('diagnostics-dialog-inline-error')).textContent).toContain('DIAG_UNKNOWN_PROBLEM');
    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }));
    expect(api.diagnosticsExport).not.toHaveBeenCalled();
  });

  it('cancel returns to config silently; failure alert is persistent, closable and retryable with problem code', async () => {
    let exportCall = 0;
    const api = makeApi({
      diagnosticsExport: vi.fn(async () => {
        exportCall += 1;
        if (exportCall === 1) return { ok: false, canceled: true, error: { code: 'DIAG_CANCELED', message: '已取消' } };
        if (exportCall === 2) return { ok: false, error: { code: 'DIAG_WORKER_FAILED', message: '诊断包生成失败', retryable: true } };
        return { ok: true, bundleId: 'bundle-ok', filePath: 'C:/tmp/ok.zip', bytes: 1024 };
      }),
    });
    render(<DiagnosticsExportDialog open initialProblemCode="E-CCCCCCCCCCCC" api={api} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }));
    await waitFor(() => expect(api.diagnosticsExport).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('diagnostics-export-error')).toBeNull();
    expect(screen.getByRole('radio', { name: '按问题编号' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }));
    const alert = await screen.findByTestId('diagnostics-export-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.getAttribute('aria-live')).toBe('assertive');
    expect(alert.textContent).toContain('DIAG_WORKER_FAILED');
    expect(alert.textContent).toContain('E-CCCCCCCCCCCC');
    vi.useFakeTimers();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByTestId('diagnostics-export-error')).toBeTruthy();
    vi.useRealTimers();
    fireEvent.click(screen.getByTestId('diagnostics-export-retry'));
    await screen.findByTestId('diagnostics-export-result');
    expect(screen.getByTestId('diagnostics-export-result').textContent).toContain('bundle-ok');
  });

  it('B4: export failure shows new recorded problemCode (and distinguishes target problemCode)', async () => {
    const api = makeApi({
      diagnosticsExport: vi.fn(async () => ({
        ok: false,
        error: { code: 'DIAG_WORKER_FAILED', message: '诊断包生成失败', retryable: true, problemCode: 'E-DDDDDDDDDDDD' },
      })),
    });
    render(<DiagnosticsExportDialog open initialProblemCode="E-AAAAAAAAAAAA" api={api} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }));
    const alert = await screen.findByTestId('diagnostics-export-error');
    expect(alert.textContent).toContain('DIAG_WORKER_FAILED');
    expect(alert.textContent).toContain('E-DDDDDDDDDDDD');
    expect(alert.textContent).toContain('目标问题编号');
    expect(alert.textContent).toContain('E-AAAAAAAAAAAA');
    expect(screen.getByTestId('diagnostics-export-problem-code').textContent).toBe('E-DDDDDDDDDDDD');
  });

  it('keeps scrollable content separate from fixed footer and renders long result path without truncation', async () => {
    const longPath = `C:\\Users\\Alice\\${'very-long-folder-name\\'.repeat(20)}Sparkii-diagnostics-${'b'.repeat(120)}.zip`;
    const api = makeApi({
      diagnosticsExport: vi.fn(async () => ({ ok: true, bundleId: `bundle-${'c'.repeat(160)}`, filePath: longPath, bytes: 4096 })),
    });
    render(<DiagnosticsExportDialog open api={api} onClose={() => {}} />);
    const configScroll = screen.getByTestId('diagnostics-dialog-scroll');
    const configActions = screen.getByTestId('diagnostics-dialog-actions');
    expect(configScroll.contains(configActions)).toBe(false);
    expect(configScroll.textContent).toContain('只读排除声明');
    expect(configActions.textContent).toContain('取消');

    fireEvent.click(screen.getByRole('button', { name: '导出诊断包' }));
    const result = await screen.findByTestId('diagnostics-export-result');
    expect(result.textContent).toContain(longPath);
    const resultScroll = screen.getByTestId('diagnostics-dialog-scroll');
    const resultActions = screen.getByTestId('diagnostics-dialog-actions');
    expect(resultScroll.contains(result)).toBe(true);
    expect(resultScroll.contains(resultActions)).toBe(false);
    expect(resultActions.textContent).toContain('在文件夹中显示');
  });

  it('preview blocking disables export and surfaces error; result and cancel callbacks behave', async () => {
    const api = makeApi({
      diagnosticsPreview: vi.fn(async () => preview({ previewToken: '', blocking: { code: 'DIAG_SESSION_NOT_FOUND', message: '所选会话不存在或不可读取' } })),
    });
    const onClose = vi.fn();
    render(<DiagnosticsExportDialog open api={api} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    await waitFor(() => expect(api.diagnosticsPreview).toHaveBeenCalled());
    expect((await screen.findByTestId('diagnostics-dialog-inline-error')).textContent).toContain('DIAG_SESSION_NOT_FOUND');
    expect(api.diagnosticsExport).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
