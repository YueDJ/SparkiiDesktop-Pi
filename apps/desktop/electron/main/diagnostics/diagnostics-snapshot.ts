// W4: main-process read-only diagnostics snapshot adapter (no path/free-text leakage).
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ID_RE, MANAGED_SINCE_RE, PLATFORM_STATES, TIMEZONE_RE, UPDATE_PHASES, VERSION_RE, LOCALE_RE,
} from '../../../shared/diagnostics/schema.mjs';
import type { DiagnosticsSnapshot } from '../../../shared/diagnostics/types.js';
import { getCachedRuntimeVerification, type RuntimeVerification } from '../runtime-provision.js';
import { readAuditHealth } from './audit-readonly.js';
import { readErrorStoreHealth } from './error-store-readonly.js';

export interface DiagnosticsSnapshotContext {
  dataDir: string;
  appVersion?: string;
  appLocale?: string;
  timezone?: string;
  displayScale?: number | null;
  errorsDbPath?: string;
  auditDbPath?: string;
  runtimeVerification?: Partial<RuntimeVerification> | null;
  runtimeEnv?: NodeJS.ProcessEnv;
  platform?: {
    status?(): unknown;
    managedByPlatform?(): boolean;
    diagnostics?(): { legacyCleanupFailure?: string; lastRequestId?: string; managedSince?: string; managedSaveFailed?: boolean };
  } | null;
  knowledgeScrub?: { diagnostics?(): { at?: number; scanned?: number; scrubbed?: number; failed: number } } | null;
  updateService?: { getState?(): Promise<unknown> | unknown } | null;
  logger?: {
    privacyHealth?(): {
      ok: boolean; segments: number; pending?: boolean; blocking?: boolean;
      rotationDegraded?: boolean; rewriteFailClosed?: boolean; lastErrorCode?: string;
    };
    hasPendingScrub?(): boolean;
    hasBlockingPrivacyCorruption?(): boolean;
  } | null;
  errors?: {
    hasPendingScrub?(): boolean;
    hasBlockingPrivacyCorruption?(): boolean;
  } | null;
  audit?: {
    hasPendingBackfill?(): boolean;
    hasBlockingPrivacyCorruption?(): boolean;
  } | null;
  memory?: {
    privacyHealthSnapshot?(): {
      privacyJournalFailure: string;
      pendingPrivacy: boolean;
      truthBlocked: boolean;
      privacyRecoveryWarnings: string[];
      recoveryWarnings: string[];
      privacyRecoveryFailed: boolean;
    };
  } | null;
  settings?: Record<string, unknown> | (() => Promise<Record<string, unknown>> | Record<string, unknown>);
  updateState?: unknown;
}

function pendingScrubFiles(base: string): boolean {
  return [
    '-pending.marker', '-pending.json', '-journal.json', '-pending.prev.json',
  ].some((suffix) => existsSync(`${base}${suffix}`));
}

function safeCall<T>(fn: (() => T) | undefined, fallback: T): T {
  try { return typeof fn === 'function' ? fn() : fallback; } catch { return fallback; }
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function safeVersion(value: unknown): string {
  return typeof value === 'string' && VERSION_RE.test(value) ? value : 'unknown';
}

function extractedVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /(\d+(?:\.\d+)+[A-Za-z0-9.+-]*|\d+(?:\.\d+)*)/.exec(value);
  if (!match) return null;
  const v = match[1]!;
  return v.length <= 64 && VERSION_RE.test(v) ? v : null;
}

function classifyLegacyCleanupFailure(text: string | undefined): 'DISK_FULL' | 'PERMISSION' | 'IO' | 'NETWORK' | 'UNKNOWN' | null {
  if (!text || !text.trim()) return null;
  if (/disk|enospc|space|quota|磁盘|空间|满/i.test(text)) return 'DISK_FULL';
  if (/permission|eacces|eperm|denied|权限|拒绝/i.test(text)) return 'PERMISSION';
  if (/network|fetch|http|econn|timeout|网络|连接/i.test(text)) return 'NETWORK';
  if (/io|eio|enoent|eexist|read|write|读写|文件/i.test(text)) return 'IO';
  return 'UNKNOWN';
}

function classifyUpdateReason(errorCode: unknown): DiagnosticsSnapshot['update']['lastReason'] {
  if (errorCode === null || errorCode === undefined || errorCode === '') return 'none';
  const code = String(errorCode).toUpperCase();
  if (/NETWORK|TIMEOUT|OFFLINE|FETCH|HTTP/.test(code)) return 'network';
  if (/SIGNATURE|VERIFY|MANIFEST|POINTER|NONCE|SEQUENCE|HASH|EXPIRED|VERSION|AUTH/.test(code)) return 'signature';
  if (/DISK|ENOSPC|FULL/.test(code)) return 'disk';
  if (/PERMISSION|EACCES|EPERM/.test(code)) return 'permission';
  return 'other';
}

function validateLocale(value: unknown): string {
  return typeof value === 'string' && LOCALE_RE.test(value) ? value : 'unknown';
}
function validateTimezone(value: unknown): string {
  return typeof value === 'string' && TIMEZONE_RE.test(value) ? value : 'UTC';
}
function resolveDisplayScale(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.5 && value <= 10 ? value : null;
}

export async function collectDiagnosticsSnapshot(ctx: DiagnosticsSnapshotContext): Promise<DiagnosticsSnapshot> {
  const dataDir = ctx.dataDir;
  const errorsDbPath = ctx.errorsDbPath ?? join(dataDir, 'errors.db');
  const auditDbPath = ctx.auditDbPath ?? join(dataDir, 'audit.db');
  const logsDir = join(dataDir, 'logs');
  const memoryDir = join(dataDir, 'memory');
  const sessionsDbPath = join(dataDir, 'sessions.db');

  const appVersion = safeVersion(ctx.appVersion);
  const versions = process.versions as Record<string, string | undefined>;
  const runtimeRaw = ctx.runtimeVerification
    ?? safeCall(() => getCachedRuntimeVerification(ctx.runtimeEnv ?? process.env), null as unknown as RuntimeVerification);
  const runtimeReady = runtimeRaw?.ready === true;
  const runtimeError = runtimeReady
    ? null
    : (runtimeRaw?.error && /provision/i.test(String(runtimeRaw.error)) ? 'RUNTIME_NOT_PROVISIONED' : 'RUNTIME_PROBE_FAILED');
  const runtime: DiagnosticsSnapshot['runtime'] = {
    ready: runtimeReady,
    bashVersion: extractedVersion(runtimeRaw?.bashVersion),
    gitVersion: extractedVersion(runtimeRaw?.gitVersion),
    fdVersion: extractedVersion(runtimeRaw?.fdVersion),
    rgVersion: extractedVersion(runtimeRaw?.rgVersion),
    fdReady: runtimeRaw?.fdReady === true,
    rgReady: runtimeRaw?.rgReady === true,
    error: runtimeError,
  };

  const status = (safeCall(() => ctx.platform?.status?.(), null) ?? {}) as Record<string, unknown>;
  const pdiag = safeCall(() => ctx.platform?.diagnostics?.(), {}) as {
    legacyCleanupFailure?: string; lastRequestId?: string; managedSince?: string; managedSaveFailed?: boolean;
  };
  const stateRaw = typeof status.state === 'string' ? status.state : 'unknown';
  const platformState = (PLATFORM_STATES as readonly string[]).includes(stateRaw)
    ? stateRaw as DiagnosticsSnapshot['platform']['state'] : 'unknown';
  const managed = Boolean(safeCall(() => ctx.platform?.managedByPlatform?.(), false) || status.managed === true);
  const lastRequestId = typeof pdiag.lastRequestId === 'string' && ID_RE.test(pdiag.lastRequestId) ? pdiag.lastRequestId : null;
  const managedSince = typeof pdiag.managedSince === 'string' && MANAGED_SINCE_RE.test(pdiag.managedSince)
    ? pdiag.managedSince : (typeof status.managedSince === 'string' && MANAGED_SINCE_RE.test(status.managedSince) ? status.managedSince : null);
  const platform: DiagnosticsSnapshot['platform'] = {
    state: platformState,
    managed,
    lastRequestId,
    managedSince,
    managedSaveFailed: pdiag.managedSaveFailed === true || status.managedSaveFailed === true,
    legacyCleanupFailed: Boolean(pdiag.legacyCleanupFailure),
    legacyCleanupErrorCode: classifyLegacyCleanupFailure(pdiag.legacyCleanupFailure),
  };

  const ksRaw = (safeCall(() => ctx.knowledgeScrub?.diagnostics?.(), { failed: 0 }) ?? { failed: 0 }) as {
    at?: number; scanned?: number; scrubbed?: number; failed?: number;
  };
  const knowledgeScrub: DiagnosticsSnapshot['knowledgeScrub'] = {
    at: typeof ksRaw.at === 'number' && Number.isFinite(ksRaw.at) ? ksRaw.at : null,
    scanned: asNonNegativeInt(ksRaw.scanned),
    scrubbed: asNonNegativeInt(ksRaw.scrubbed),
    failed: asNonNegativeInt(ksRaw.failed) ?? 0,
  };

  let updateRaw: Record<string, unknown> = {};
  if (ctx.updateState && typeof ctx.updateState === 'object') {
    updateRaw = ctx.updateState as Record<string, unknown>;
  } else if (ctx.updateService && typeof ctx.updateService.getState === 'function') {
    try {
      const value = await ctx.updateService.getState();
      if (value && typeof value === 'object') updateRaw = value as Record<string, unknown>;
    } catch { updateRaw = {}; }
  }
  let settingsRaw: Record<string, unknown> = {};
  try {
    if (typeof ctx.settings === 'function') settingsRaw = await ctx.settings();
    else if (ctx.settings && typeof ctx.settings === 'object') settingsRaw = ctx.settings;
    else settingsRaw = (await import('../settings.js')).loadSettings(dataDir) as unknown as Record<string, unknown>;
  } catch { settingsRaw = {}; }
  const phaseRaw = typeof updateRaw.phase === 'string' ? updateRaw.phase : 'unknown';
  const phase = (UPDATE_PHASES as readonly string[]).includes(phaseRaw)
    ? phaseRaw as DiagnosticsSnapshot['update']['phase'] : 'unknown';
  const currentVersion = safeVersion(updateRaw.currentVersion ?? appVersion);
  const remote = updateRaw.remote && typeof updateRaw.remote === 'object' ? updateRaw.remote as { version?: unknown } : null;
  const local = updateRaw.local && typeof updateRaw.local === 'object' ? updateRaw.local as { version?: unknown } : null;
  const availableVersionRaw = remote?.version ?? local?.version;
  const availableVersion = typeof availableVersionRaw === 'string' && VERSION_RE.test(availableVersionRaw)
    ? availableVersionRaw : null;
  const update: DiagnosticsSnapshot['update'] = {
    phase,
    currentVersion,
    availableVersion,
    lastReason: classifyUpdateReason(updateRaw.errorCode),
  };

  const logLevelRaw = settingsRaw.logLevel;
  const settingsSafe: DiagnosticsSnapshot['settingsSafe'] = {
    logLevel: ['debug', 'info', 'warn', 'error'].includes(String(logLevelRaw)) ? logLevelRaw as 'debug' | 'info' | 'warn' | 'error' : 'unknown',
    maxAgents: typeof settingsRaw.maxAgents === 'number' && Number.isFinite(settingsRaw.maxAgents) && settingsRaw.maxAgents > 0
      ? Math.floor(settingsRaw.maxAgents) : null,
    queueEnabled: typeof settingsRaw.queueEnabled === 'boolean' ? settingsRaw.queueEnabled : null,
    chatDetailLevel: ['minimal', 'standard', 'debug'].includes(String(settingsRaw.chatDetailLevel))
      ? settingsRaw.chatDetailLevel as 'minimal' | 'standard' | 'debug' : 'unknown',
  };

  const loggerHealthRaw = safeCall(() => ctx.logger?.privacyHealth?.(), null);
  const loggerPending = Boolean(loggerHealthRaw?.pending) || safeCall(() => ctx.logger?.hasPendingScrub?.(), false);
  const loggerBlocking = Boolean(loggerHealthRaw?.blocking) || safeCall(() => ctx.logger?.hasBlockingPrivacyCorruption?.(), false);
  const loggerFilesPending = pendingScrubFiles(join(logsDir, '.scrub')) || existsSync(join(logsDir, '.rewrite-journal.json'));
  const loggerHealth: DiagnosticsSnapshot['health']['logger'] = {
    ok: loggerHealthRaw ? Boolean(loggerHealthRaw.ok) && !loggerPending && !loggerBlocking && !loggerFilesPending : !loggerPending && !loggerBlocking && !loggerFilesPending,
    segments: asNonNegativeInt(loggerHealthRaw?.segments) ?? 0,
    ...(loggerHealthRaw?.rotationDegraded ? { rotationDegraded: true } : {}),
    ...(loggerHealthRaw?.rewriteFailClosed ? { rewriteFailClosed: true } : {}),
    ...(loggerHealthRaw?.lastErrorCode ? { lastErrorCode: String(loggerHealthRaw.lastErrorCode).slice(0, 64) } : {}),
  };

  const errorsRead = readErrorStoreHealth(errorsDbPath);
  const auditRead = readAuditHealth(auditDbPath);
  const errorsPending = safeCall(() => ctx.errors?.hasPendingScrub?.(), false)
    || safeCall(() => ctx.errors?.hasBlockingPrivacyCorruption?.(), false)
    || pendingScrubFiles(`${errorsDbPath}.scrub`) || existsSync(`${errorsDbPath}.redaction-pending.json`);
  const auditPending = safeCall(() => ctx.audit?.hasPendingBackfill?.(), false)
    || safeCall(() => ctx.audit?.hasBlockingPrivacyCorruption?.(), false)
    || pendingScrubFiles(`${auditDbPath}.scrub`) || existsSync(`${auditDbPath}.redaction-pending.json`);
  const sessionsPending = existsSync(`${sessionsDbPath}.redaction-pending.json`);

  let memoryPending = existsSync(join(memoryDir, '.privacy-write-block.json'))
    || existsSync(join(memoryDir, '.truth-write-block.json'))
    || existsSync(join(memoryDir, '.redaction-pending.json'));
  try {
    const journalDir = join(memoryDir, 'privacy-pending');
    if (existsSync(journalDir) && readdirSync(journalDir).length > 0) memoryPending = true;
  } catch { /* unreadable directory is handled by service health */ }
  const memoryHealth = safeCall(() => ctx.memory?.privacyHealthSnapshot?.(), null);
  if (memoryHealth) {
    if (memoryHealth.privacyJournalFailure || memoryHealth.pendingPrivacy || memoryHealth.truthBlocked
      || memoryHealth.privacyRecoveryWarnings.length > 0 || memoryHealth.privacyRecoveryFailed) {
      memoryPending = true;
    }
  }
  const registerPending = existsSync(join(dataDir, 'privacy-register-journal.json'));

  const privacyRecoveryCodes: DiagnosticsSnapshot['health']['privacyRecoveryCodes'] = [];
  if (!loggerHealth.ok || loggerPending || loggerBlocking || loggerFilesPending) privacyRecoveryCodes.push('logger');
  if (errorsPending) privacyRecoveryCodes.push('errors');
  if (auditPending) privacyRecoveryCodes.push('audit');
  if (sessionsPending) privacyRecoveryCodes.push('sessions');
  if (memoryPending) privacyRecoveryCodes.push('memory');
  if (registerPending) privacyRecoveryCodes.push('register');

  const health: DiagnosticsSnapshot['health'] = {
    logger: loggerHealth,
    errorsDb: { ok: errorsRead.ok, ...(errorsRead.count !== null ? { count: errorsRead.count } : {}) },
    auditDb: { ok: auditRead.ok, ...(auditRead.count !== undefined ? { count: auditRead.count } : {}) },
    privacyRecoveryFailed: privacyRecoveryCodes.length > 0,
    privacyRecoveryCodes,
  };

  const timezoneDefault = safeCall(() => Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC');
  const environment: DiagnosticsSnapshot['environment'] = {
    os: `${process.platform}-${process.arch}`,
    locale: validateLocale(ctx.appLocale),
    timezone: validateTimezone(ctx.timezone ?? timezoneDefault),
    displayScale: resolveDisplayScale(ctx.displayScale),
    runtimeProvisioned: runtimeReady,
  };

  return {
    app: {
      version: appVersion,
      electron: safeVersion(versions.electron),
      chrome: safeVersion(versions.chrome),
      node: safeVersion(versions.node),
      platform: process.platform,
      arch: process.arch,
    },
    runtime,
    platform,
    knowledgeScrub,
    update,
    settingsSafe,
    health,
    environment,
  };
}
