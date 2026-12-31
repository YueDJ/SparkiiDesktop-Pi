// Shared diagnostics schema constants (source of truth for main/worker/verify).
// Keep this module dependency-free so Node scripts and Vite/renderer can import it.

export const DIAGNOSTICS_SCHEMA_VERSION = '1.0';

export const DIAGNOSTICS_REQUIRED_FILES = Object.freeze([
  'manifest.json',
  'summary.md',
  'events.jsonl',
  'errors.jsonl',
  'diagnostics.json',
  'environment.txt',
  'README.txt',
]);
export const DIAGNOSTICS_FIXED_FILES = Object.freeze([
  'README.txt',
  'summary.md',
  'events.jsonl',
  'errors.jsonl',
  'diagnostics.json',
  'environment.txt',
]);

export const ERROR_TEMPLATE_TOKENS = Object.freeze([
  '<PATH>', '<FILE>', '<URL>', '<EMAIL>', '<QUOTED>', '<TIME>', '<ID>', '<HEX>', '<REDACTED>', '<TEXT>', '<N>',
]);
export const SESSION_FOLD_TOKENS = Object.freeze([
  '<USER>', '<DATA>', '<WORKDIR>', ...ERROR_TEMPLATE_TOKENS,
]);
export const MANIFEST_REDACTION_TOKENS = Object.freeze([
  '<DATA>', '<EMAIL>', '<FILE>', '<HEX>', '<ID>', '<N>', '<PATH>', '<QUOTED>', '<REDACTED>',
  '<TEXT>', '<TIME>', '<URL>', '<USER>', '<WORKDIR>',
]);

export const EVENT_KINDS = Object.freeze(['activity', 'log', 'audit']);
export const EVENT_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
export const EVENT_OUTCOMES = Object.freeze(['ok', 'fail', 'blocked', 'canceled', 'truncated', 'unknown']);
export const EVENT_FIELDS = Object.freeze([
  'v', 'ts', 'kind', 'level', 'component', 'event', 'traceId', 'sessionId', 'profileId', 'agentId', 'taskId',
  'actionId', 'requestId', 'phase', 'outcome', 'errorCode', 'problemCode', 'fingerprint', 'durationMs', 'count', 'attrs',
]);
export const EVENT_ATTRS = Object.freeze([
  'status', 'httpStatus', 'code', 'bytes', 'retries', 'queueDepth', 'version', 'stage', 'mode', 'decision',
  'ruleId', 'capability', 'risk', 'actorRole', 'scopeKind', 'eventCount', 'firstTs', 'payloadHash', 'route',
  'fileCount', 'sessionCount', 'outcomeCode',
]);

export const SECURITY_RISKS = Object.freeze(['read', 'write', 'high-risk']);
export const RESOURCE_SCOPES = Object.freeze([
  'workspace', 'input', 'scratch', 'external', 'critical', 'trusted', 'high-risk', 'plugin',
]);
export const PLATFORM_STATES = Object.freeze([
  'loggedOut', 'probing', 'live', 'degraded', 'expired', 'revoked', 'unknown',
]);
export const UPDATE_PHASES = Object.freeze([
  'disabled', 'idle', 'checking', 'available', 'downloading', 'readyToInstall', 'installing', 'restarting',
  'completed', 'rolledBack', 'error',
]);
export const AUDIT_DECISIONS = Object.freeze(['approved', 'denied', 'expired', 'allowed', 'auto-approved', 'failed', 'other', 'unknown']);
export const AUDIT_ACTOR_ROLES = Object.freeze(['agent', 'system', 'local', 'other']);
export const AUDIT_EVENT_DECISIONS = Object.freeze(['approved', 'denied', 'expired', 'allowed', 'auto-approved', 'failed']);

export const ERRORS_MAX_ROWS = 5000;
export const ERRORS_MAX_BYTES = 2 * 1024 * 1024;
export const MANIFEST_MAX_BYTES = 256 * 1024;
export const MANIFEST_PROBLEMS_MAX = 500;
export const SUMMARY_MAX_PROBLEMS = 100;
export const SUMMARY_MAX_BYTES = 256 * 1024;
export const EVENTS_MAX_ROWS = 50000;
export const EVENTS_MAX_BYTES = 15 * 1024 * 1024;
export const EVENT_LINE_MAX_BYTES = 8192;
export const SESSION_READ_MAX_BYTES = 5 * 1024 * 1024;
export const SESSION_MAX_LINES = 20000;
export const SESSION_TEXT_MAX_BYTES = 16 * 1024;
export const DIAGNOSTICS_JSON_MAX_BYTES = 256 * 1024;
export const ENVIRONMENT_MAX_BYTES = 16 * 1024;
export const README_MAX_BYTES = 8 * 1024;
export const ZIP_MAX_ENTRIES = 64;
export const ZIP_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
export const ZIP_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const ZIP_MAX_COMPRESSION_RATIO = 100;

export const PREVIEW_TOKEN_TTL_MS = 10 * 60 * 1000;
export const PREVIEW_TOKEN_MAX = 64;
export const PREVIEW_PROBLEMS_MAX = 50;
export const PROBLEM_TRACE_IDS_MAX = 5;
export const PROBLEM_WINDOW_PAD_MS = 5 * 60 * 1000;
export const PROBLEM_WINDOW_MAX_MS = 7 * 24 * 60 * 60 * 1000;
export const RECENT_LOG_LIMIT_MAX = 200;
export const RECENT_LOG_BYTES_MAX = 1024 * 1024;
export const RECENT_LOG_LINE_MAX_BYTES = 64 * 1024;
export const SESSION_FILES_MAX = 5;
export const LOG_FILES_MAX_SEGMENTS = 5;

export const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const TRACE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const EVENT_NAME_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
export const COMPONENT_RE = /^[a-z0-9-]{1,64}$/;
export const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const PROBLEM_CODE_RE = /^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$/;
export const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
export const VERSION_RE = /^[0-9A-Za-z.+-]{1,64}$/;
export const LOCALE_RE = /^[A-Za-z0-9_-]{2,32}$/;
export const TIMEZONE_RE = /^[A-Za-z0-9_+./-]{1,64}$/;
export const MANAGED_SINCE_RE = /^[0-9T:.+\-Z]{4,40}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;

export const BUNDLE_EXCLUDED = Object.freeze([
  'platform-ticket', 'api-key', 'password', 'cookie', 'keyring', 'session-content-by-default',
  'document-filename-by-default', 'tool-output', 'document-body', 'audit-payload-summary',
]);

export const REDACTION_TOKENS_RE = /<[A-Z]+>/g;

export function isValidSessionId(value) {
  if (typeof value !== 'string' || value === '.' || value === '..') return false;
  return SESSION_ID_RE.test(value);
}

export function isProblemCode(value) {
  return typeof value === 'string' && PROBLEM_CODE_RE.test(value);
}

export function isErrorCode(value) {
  return typeof value === 'string' && ERROR_CODE_RE.test(value);
}
