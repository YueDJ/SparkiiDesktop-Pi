// Diagnostics P0a shared DTO types (renderer/main/preload).

export type DiagnosticsRange = '1h' | '24h' | '7d' | 'problem';

export interface DiagnosticsExportRequest {
  range: DiagnosticsRange;
  problemCode?: string;
  includeSessions?: boolean;
  sessionIds?: string[];
  keepFileNames?: boolean;
}

export interface DiagnosticsProblemSummary {
  problemCode: string;
  fingerprint?: string;
  component: string;
  errorCode: string;
  occurrences: number;
  occurrenceBasis: 'error-store-30d';
  firstSeen: number;
  lastSeen: number;
  traceIds: string[];
}

export interface DiagnosticsPreviewWindow {
  from: number;
  to: number;
  range: DiagnosticsRange;
  clamped: boolean;
}

export interface DiagnosticsSessionOption {
  sessionId: string;
  updatedAt: number;
}

export interface DiagnosticsPreview {
  previewToken: string;
  window: DiagnosticsPreviewWindow;
  counts: {
    events: number;
    problems: number;
    sessions: number;
    logSegments: number;
    estimatedBytes: number;
  };
  problems: DiagnosticsProblemSummary[];
  problemsOmitted: number;
  sessions: DiagnosticsSessionOption[];
  warnings: string[];
  blocking?: { code: string; message: string };
  containsSensitive: boolean;
  requestEcho: DiagnosticsExportRequest;
}

export interface DiagnosticsExportResult {
  ok: boolean;
  canceled?: boolean;
  bundleId?: string;
  filePath?: string;
  bytes?: number;
  manifestSha256?: string;
  error?: { code: string; message: string; retryable?: boolean; problemCode?: string };
}

export interface DiagnosticsExportRecord {
  bundleId: string;
  ts: number;
  action: 'exported' | 'failed' | 'canceled' | string;
  range: DiagnosticsRange | 'unknown';
  from: number | null;
  to: number | null;
  includeSessions: boolean;
  keepFileNames: boolean;
  fileCount: number | null;
  bytes: number | null;
  problemCount: number | null;
  problemCodes: string[];
  problemsTruncated: boolean;
  errorCode?: string;
}

export interface RecentLogRow {
  ts: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  kind: 'diag' | 'log';
  event: string;
  component: string;
  summary: string;
  errorCode?: string;
  problemCode?: string;
  durationMs?: number;
  count?: number;
  attrs?: Record<string, string | number | boolean>;
}

export type RecentLogsResult =
  | { ok: true; rows: RecentLogRow[]; truncated: boolean }
  | { ok: false; code: string; message: string };

export interface DiagnosticsSnapshot {
  app: {
    version: string;
    electron: string;
    chrome: string;
    node: string;
    platform: string;
    arch: string;
  };
  runtime: {
    ready: boolean;
    bashVersion: string | null;
    gitVersion: string | null;
    fdVersion: string | null;
    rgVersion: string | null;
    fdReady: boolean;
    rgReady: boolean;
    error: 'RUNTIME_NOT_PROVISIONED' | 'RUNTIME_PROBE_FAILED' | null;
  };
  platform: {
    state: 'loggedOut' | 'probing' | 'live' | 'degraded' | 'expired' | 'revoked' | 'unknown';
    managed: boolean;
    lastRequestId: string | null;
    managedSince: string | null;
    managedSaveFailed: boolean;
    legacyCleanupFailed: boolean;
    legacyCleanupErrorCode: 'DISK_FULL' | 'PERMISSION' | 'IO' | 'NETWORK' | 'UNKNOWN' | null;
  };
  knowledgeScrub: {
    at: number | null;
    scanned: number | null;
    scrubbed: number | null;
    failed: number;
  };
  update: {
    phase: 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'readyToInstall'
      | 'installing' | 'restarting' | 'completed' | 'rolledBack' | 'error' | 'unknown';
    currentVersion: string;
    availableVersion: string | null;
    lastReason: 'none' | 'network' | 'signature' | 'disk' | 'permission' | 'other';
  };
  settingsSafe: {
    logLevel: 'debug' | 'info' | 'warn' | 'error' | 'unknown';
    maxAgents: number | null;
    queueEnabled: boolean | null;
    chatDetailLevel: 'minimal' | 'standard' | 'debug' | 'unknown';
  };
  health: {
    logger: { ok: boolean; segments: number; rotationDegraded?: boolean; rewriteFailClosed?: boolean; lastErrorCode?: string };
    errorsDb: { ok: boolean; count?: number };
    auditDb: { ok: boolean; count?: number };
    privacyRecoveryFailed: boolean;
    privacyRecoveryCodes: Array<'logger' | 'errors' | 'audit' | 'sessions' | 'memory' | 'register'>;
  };
  environment: {
    os: string;
    locale: string;
    timezone: string;
    displayScale: number | null;
    runtimeProvisioned: boolean;
  };
}
