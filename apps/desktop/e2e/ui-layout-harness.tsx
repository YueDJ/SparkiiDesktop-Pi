import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@sparkii/ui/styles.css';
import '../src/styles.css';
import { Drawer, ErrorCenterPanel, ErrorNotice, ErrorProvider, Shell, type ErrorRecord, type ErrorStoreAdapter } from '@sparkii/ui';
import { DiagnosticsExportDialog, type DiagnosticsExportDialogApi } from '../src/diagnostics/DiagnosticsExportDialog.js';
import { SettingsView } from '../src/shell/SettingsView.js';
import { UpdateDialog } from '../src/shell/UpdateDialog.js';
import { initTheme, setTheme } from '../src/shell/theme.js';

initTheme();
(window as unknown as { setHarnessTheme?: (choice: 'light' | 'dark' | 'system') => void }).setHarnessTheme = setTheme;

const NOW = 1_800_000_000_000;
const LONG_BODY = `${'超长无断点错误信息'.repeat(30)}${'x'.repeat(260)}`;
const LONG_CODE = `DIAG_${'UNBROKEN_CODE_'.repeat(16)}`;
const LONG_PATH = `C:\\Users\\Alice\\${'very-long-folder-name\\'.repeat(16)}Sparkii-diagnostics-${'b'.repeat(120)}.zip`;
const LONG_PROBLEM_CODE = `E-${'ABCDEF0123456789'.repeat(10)}`;

function bump(name: string) {
  const w = window as unknown as { __harnessClicks?: string[] };
  w.__harnessClicks = [...(w.__harnessClicks ?? []), name];
}

const sessions = Array.from({ length: 20 }, (_, i) => ({
  sessionId: `session-${String(i + 1).padStart(4, '0')}-abcdef12`,
  updatedAt: NOW - i * 60_000,
}));

function makeDialogApi(scene: string): DiagnosticsExportDialogApi {
  return {
    diagnosticsListSessions: async () => sessions,
    diagnosticsPreview: async () => ({
      previewToken: 'a'.repeat(32),
      window: { from: NOW - 86_400_000, to: NOW, range: '24h', clamped: false },
      counts: { events: 12, problems: 8, sessions: 0, logSegments: 3, estimatedBytes: 4096 },
      problems: Array.from({ length: 8 }, (_, i) => ({
        problemCode: i === 0 ? LONG_PROBLEM_CODE : `E-AAAAAAAA${String(i).padStart(4, '0')}`,
        component: `component-${'very-long-component-'.repeat(4)}`,
        errorCode: i === 0 ? LONG_CODE : `ERR_${i}`,
        occurrences: i + 1,
        occurrenceBasis: 'error-store-30d',
        firstSeen: NOW - 1000,
        lastSeen: NOW,
        traceIds: [],
      })),
      problemsOmitted: 1,
      sessions: [],
      warnings: [LONG_BODY],
      containsSensitive: false,
      requestEcho: { range: '24h', includeSessions: false, keepFileNames: false },
    }),
    diagnosticsExport: async () => {
      if (scene === 'dialog-failure-long') {
        return { ok: false, error: { code: LONG_CODE, message: LONG_BODY, problemCode: `E-${'F'.repeat(12)}` } };
      }
      return {
        ok: true,
        bundleId: `bundle-${'c'.repeat(180)}`,
        filePath: LONG_PATH,
        bytes: 4096,
      };
    },
    showDiagnosticsInFolder: async () => ({ ok: true as const }),
  };
}

function makeErrorStore(records: ErrorRecord[]): ErrorStoreAdapter {
  return {
    loadPage: async () => ({
      items: records,
      totalGroups: records.length,
      unreadGroups: records.filter((r) => !r.read).length,
      hasMore: false,
      nextOffset: records.length,
    }),
    append: async (r) => ({ ...r, read: false, id: r.id || 'x' }),
    clearOne: async () => {},
    clearAll: async () => {},
    markAllRead: async () => {},
  };
}

const errorRecords: ErrorRecord[] = Array.from({ length: 12 }, (_, i) => ({
  id: `e-${i}`,
  message: i === 0 ? LONG_BODY : `后台任务失败 ${i + 1}`,
  source: `来源-${'unbroken-'.repeat(4)}`,
  createdAt: NOW - i * 60_000,
  read: false,
  fingerprint: `${String(i).padStart(2, '0')}${'a'.repeat(62)}`,
  problemCode: i === 0 ? LONG_PROBLEM_CODE : `E-${String(i).padStart(12, 'B')}`,
  errorCode: i === 0 ? LONG_CODE : `ERR_${i}`,
  component: 'main',
  occurrences: 2,
  firstSeen: NOW - 120_000,
  lastSeen: NOW - 10_000,
  lastTraceId: `trace-${'z'.repeat(160)}`,
  messageTemplate: i === 0 ? LONG_BODY : `模板 ${i}`,
}));

function settingsApiMock() {
  return {
    getSettings: async () => ({ activeProviderId: 'deepseek' }),
    saveSettings: async () => ({}),
    listProviders: async () => [],
    getApiKey: async () => '',
    listModels: async () => ({ ok: true, models: [] }),
    testConnection: async () => ({ ok: true, latencyMs: 1 }),
    queryAudit: async () => [],
    getAppVersion: async () => '0.2.6',
    getUpdateState: async () => ({ phase: 'idle', currentVersion: '0.2.6' }),
    getUpdateSettings: async () => ({ baseUrl: '', autoCheck: false }),
    on: () => () => {},
    recentLogs: async () => ({ ok: true as const, truncated: false, rows: [] }),
    listDiagnosticsExports: async () => Array.from({ length: 5 }, (_, i) => ({
      bundleId: `bundle-${i}-${'d'.repeat(90)}`,
      ts: NOW - i * 1000,
      action: 'exported',
      range: 'problem',
      from: NOW - 86_400_000,
      to: NOW,
      includeSessions: false,
      keepFileNames: false,
      fileCount: 7,
      bytes: 4096,
      problemCount: 1,
      problemCodes: [i === 0 ? LONG_PROBLEM_CODE : `E-${String(i).padStart(12, 'C')}`],
      problemsTruncated: false,
      errorCode: i === 0 ? LONG_CODE : undefined,
    })),
  };
}

function AccountDrawerHarness({ params }: { params: URLSearchParams }) {
  const state = params.get('state') ?? 'live';
  const longHost = params.get('long') === '1';
  const baseUrl = longHost
    ? `http://${'very-long-platform-host-'.repeat(10)}company.example:9380/api`
    : state === 'local' ? 'https://platform.company.example' : 'http://10.0.0.12:9380';
  const [platform, setPlatform] = useState<any>(() => state === 'local'
    ? { state: 'loggedOut', managed: false, baseUrl, source: 'local' }
    : {
      state,
      managed: true,
      baseUrl,
      displayName: '陈伟',
      email: 'chenwei@yuyuexs.com',
      source: 'platform',
    });
  return (
    <Shell
      active="home"
      agents={[{ id: 'general', name: '通用智能体', status: 'idle' }]}
      sessions={{}}
      pendingApprovals={0}
      statusText=""
      userName="陈伟"
      userRole="审核员"
      platform={platform}
      themeChoice={(params.get('theme') ?? (document.documentElement.classList.contains('dark') ? 'dark' : 'light')) === 'dark' ? 'dark' : 'light'}
      onThemeChange={(choice) => setTheme(choice)}
      onPlatformLogin={() => bump('platform-login')}
      onPlatformLogout={async () => {
        bump('platform-logout');
        setPlatform({ state: 'loggedOut', managed: false, baseUrl, source: 'local' });
        return { ok: true };
      }}
      onOpenSettings={() => bump('settings-open')}
      onOpenDiagnosticsExport={() => bump('feedback-open')}
      onNavigate={() => {}}
      onNewSession={() => {}}
    >
      <div />
    </Shell>
  );
}

function Harness() {
  const params = new URLSearchParams(location.search);
  const scene = params.get('scene') ?? 'dialog-config';
  if (scene === 'account-drawer') return <AccountDrawerHarness params={params} />;
  if (scene === 'error-notice') {
    return (
      <ErrorNotice
        message={`${LONG_BODY} ${LONG_BODY}`}
        problemCode={LONG_PROBLEM_CODE}
        errorCode={LONG_CODE}
        onRetry={() => bump('retry')}
        onExport={() => bump('export')}
        onViewNotifications={() => bump('notifications')}
        onClose={() => bump('close')}
        testId="error-notice"
      />
    );
  }
  if (scene === 'error-center') {
    return (
      <ErrorProvider store={makeErrorStore(errorRecords)}>
        <Drawer open title="通知" onClose={() => {}}>
          <ErrorCenterPanel onExportDiagnostics={(opts) => bump(opts?.problemCode ? `export-${opts.problemCode.slice(0, 8)}` : 'export-all')} />
        </Drawer>
      </ErrorProvider>
    );
  }
  if (scene === 'settings-history') {
    return (
      <div className="ui-surface" style={{ height: '100vh' }}>
        <div className="ui-surface-body">
          <SettingsView api={settingsApiMock() as never} initialPane="runtime" />
        </div>
      </div>
    );
  }
  if (scene === 'settings-update') {
    const longUrl = `https://example.com/releases/${'verylongsegment'.repeat(60)}?sha512=${'f'.repeat(200)}`;
    const base = settingsApiMock();
    const api = {
      ...base,
      getUpdateState: async () => ({
        phase: 'available',
        currentVersion: '0.2.6',
        baseUrl: `https://example.com/${'verylongsegment'.repeat(40)}`,
        autoCheck: true,
        lastCheckedAt: null,
        lastSuccessAt: null,
        remote: {
          version: '0.2.7',
          sequence: 7,
          nonce: 'harness',
          publishedAt: '2026-12-31T00:00:00.000Z',
          expiresAt: '2027-12-31T00:00:00.000Z',
          summary: `修复诊断包导出布局；发布说明地址 ${longUrl} ${'超长连续说明文本'.repeat(20)}`,
          highlights: [
            `下载地址 ${longUrl}`,
            `SHA512 ${'f'.repeat(220)}`,
            `本地路径 C:\\Users\\Alice\\${'very-long-folder-name\\'.repeat(20)}notes.txt`,
          ],
          bytes: 430_618_928,
          minSupportedVersion: '0.1.0',
          allowDowngrade: false,
        },
        local: null,
        progress: null,
        choiceRequired: false,
        errorCode: null,
        stateTampered: false,
        httpWarning: false,
        pendingApprovals: 0,
        activeSessions: 0,
      }),
      getUpdateSettings: async () => ({
        baseUrl: `https://example.com/${'verylongsegment'.repeat(40)}`,
        autoCheck: true,
        checkIntervalHours: 6,
        checkOnStartup: true,
        startupDelaySeconds: 10,
        checkOnNetworkResume: true,
        checkOnSystemResume: true,
        remindIntervalHours: 24,
        requestTimeoutMs: 15000,
        autoDownload: false,
        isHttp: false,
        source: 'manual',
      }),
    };
    return (
      <div className="ui-surface" style={{ height: '100vh' }}>
        <div className="ui-surface-body">
          <SettingsView api={api as never} initialPane="update" />
        </div>
      </div>
    );
  }
  if (scene === 'update-notes') {
    const longUrl = `https://example.com/releases/${'verylongsegment'.repeat(60)}?sha512=${'f'.repeat(200)}`;
    const state = {
      phase: 'available',
      currentVersion: '0.2.6',
      baseUrl: 'https://example.com/sparkii-updates/',
      autoCheck: true,
      lastCheckedAt: null,
      lastSuccessAt: null,
      remote: {
        version: '0.2.7',
        sequence: 7,
        nonce: 'harness',
        publishedAt: '2026-12-31T00:00:00.000Z',
        expiresAt: '2027-12-31T00:00:00.000Z',
        summary: `修复诊断包导出布局；发布说明地址 ${longUrl} ${'超长连续说明文本'.repeat(20)}`,
        highlights: [
          `下载地址 ${longUrl}`,
          `SHA512 ${'f'.repeat(220)}`,
          `本地路径 C:\\Users\\Alice\\${'very-long-folder-name\\'.repeat(20)}notes.txt`,
          '修复诊断包导出对话框横向溢出与会话列表撑满屏幕',
        ],
        bytes: 430_618_928,
        minSupportedVersion: '0.1.0',
        allowDowngrade: false,
      },
      local: null,
      progress: null,
      choiceRequired: false,
      errorCode: null,
      stateTampered: false,
      httpWarning: false,
      pendingApprovals: 0,
      activeSessions: 0,
    };
    return (
      <UpdateDialog
        open
        state={state as never}
        onClose={() => bump('update-close')}
        api={{
          checkForUpdate: async () => { bump('update-check'); return { ok: true }; },
          downloadUpdate: async () => { bump('update-download'); return { ok: true }; },
          deferUpdate: async () => { bump('update-defer'); return { ok: true }; },
          skipUpdate: async () => { bump('update-skip'); return { ok: true }; },
        }}
      />
    );
  }
  return <DialogHarness scene={scene} />;
}

function DialogHarness({ scene }: { scene: string }) {
  const [open, setOpen] = useState(true);
  return (
    <DiagnosticsExportDialog
      open={open}
      onClose={() => {
        bump('close-dialog');
        setOpen(false);
      }}
      api={makeDialogApi(scene)}
      onViewNotifications={() => bump('view-notifications')}
    />
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
