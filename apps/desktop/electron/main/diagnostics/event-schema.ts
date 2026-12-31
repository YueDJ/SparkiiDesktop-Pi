// Shared event projection/normalization for bundle-builder and verify parity.
import {
  AUDIT_ACTOR_ROLES, AUDIT_EVENT_DECISIONS, EVENT_ATTRS, EVENT_FIELDS, EVENT_KINDS, EVENT_LEVELS, EVENT_NAME_RE,
  ERROR_CODE_RE, FINGERPRINT_RE, ID_RE, PROBLEM_CODE_RE, RESOURCE_SCOPES, SECURITY_RISKS, COMPONENT_RE,
} from '../../../shared/diagnostics/schema.mjs';
import type { AuditReadRow } from './audit-readonly.js';

export interface BundleEvent {
  v: 1;
  ts: number;
  kind: 'activity' | 'log' | 'audit';
  level: 'debug' | 'info' | 'warn' | 'error';
  component: string;
  event: string;
  traceId?: string;
  sessionId?: string;
  profileId?: string;
  agentId?: string;
  taskId?: string;
  actionId?: string;
  requestId?: string;
  phase?: string;
  outcome?: 'ok' | 'fail' | 'blocked' | 'canceled' | 'truncated' | 'unknown';
  errorCode?: string;
  problemCode?: string;
  fingerprint?: string;
  durationMs?: number;
  count?: number;
  attrs?: Record<string, string | number | boolean>;
}

export interface ProjectedLogLine {
  event: BundleEvent | null;
  degraded?: { source: 'logs'; code: 'LOG_LINE_MALFORMED' | 'LOG_LINES_SKIPPED'; count: number };
}

const VALID_LEVELS = new Set(EVENT_LEVELS as readonly string[]);
const VALID_OUTCOMES = new Set(['ok', 'fail', 'blocked', 'canceled', 'truncated', 'unknown']);
const VALID_ATTRS = new Set(EVENT_ATTRS as readonly string[]);
const VALID_FIELDS = new Set(EVENT_FIELDS as readonly string[]);
const AUDIT_DECISIONS = new Set(AUDIT_EVENT_DECISIONS as readonly string[]);
const RESOURCE_SCOPE_SET = new Set(RESOURCE_SCOPES as readonly string[]);
const RISK_SET = new Set(SECURITY_RISKS as readonly string[]);
const ATTR_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validTs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function safeAttrs(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!VALID_ATTRS.has(key)) continue;
    if (typeof value === 'boolean') { out[key] = value; continue; }
    if (typeof value === 'number') {
      if (Number.isFinite(value) && value >= 0) out[key] = value;
      continue;
    }
    if (typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\r\n\u0000-\u001f]/.test(value)) {
      if (key === 'payloadHash') {
        if (/^[0-9a-f]{64}$/.test(value)) out[key] = value;
      } else if (ATTR_ID_RE.test(value)) {
        out[key] = value;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function copyCommonFields(source: Record<string, unknown>, target: BundleEvent): void {
  for (const key of ['traceId', 'sessionId', 'profileId', 'agentId', 'taskId', 'actionId', 'requestId']) {
    const value = source[key];
    if (typeof value === 'string' && ID_RE.test(value)) (target as unknown as Record<string, unknown>)[key] = value;
  }
  if (typeof source.phase === 'string' && /^[A-Za-z0-9_.:-]{1,32}$/.test(source.phase)) target.phase = source.phase;
  if (typeof source.outcome === 'string' && VALID_OUTCOMES.has(source.outcome)) target.outcome = source.outcome as BundleEvent['outcome'];
  if (typeof source.errorCode === 'string' && ERROR_CODE_RE.test(source.errorCode)) target.errorCode = source.errorCode;
  if (typeof source.problemCode === 'string' && PROBLEM_CODE_RE.test(source.problemCode)) target.problemCode = source.problemCode;
  if (typeof source.fingerprint === 'string' && FINGERPRINT_RE.test(source.fingerprint)) target.fingerprint = source.fingerprint;
  if (typeof source.durationMs === 'number' && Number.isFinite(source.durationMs) && source.durationMs >= 0) target.durationMs = source.durationMs;
  if (typeof source.count === 'number' && Number.isFinite(source.count) && source.count >= 0) target.count = source.count;
  const attrs = safeAttrs(source.attrs);
  if (attrs) target.attrs = attrs;
}

export function projectLoggerLine(line: string): ProjectedLogLine {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return { event: null, degraded: { source: 'logs', code: 'LOG_LINES_SKIPPED', count: 1 } };
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return { event: null, degraded: { source: 'logs', code: 'LOG_LINE_MALFORMED', count: 1 } }; }
  if (!isRecord(parsed)) return { event: null, degraded: { source: 'logs', code: 'LOG_LINE_MALFORMED', count: 1 } };
  const ts = validTs(parsed.ts);
  if (ts === null) return { event: null, degraded: { source: 'logs', code: 'LOG_LINE_MALFORMED', count: 1 } };
  const level = typeof parsed.level === 'string' && VALID_LEVELS.has(parsed.level)
    ? parsed.level as BundleEvent['level'] : 'info';

  if (parsed.kind === 'diag' || (parsed.v === 1 && typeof parsed.event === 'string')) {
    const eventName = typeof parsed.event === 'string' && EVENT_NAME_RE.test(parsed.event) ? parsed.event : 'unknown';
    const component = typeof parsed.component === 'string' && COMPONENT_RE.test(parsed.component)
      ? parsed.component : 'unknown';
    const event: BundleEvent = { v: 1, ts, kind: 'activity', level, component, event: eventName };
    copyCommonFields(parsed, event);
    return { event };
  }

  // Legacy Logger.log line: never output msg/ctx; lift only safe whitelist ctx fields.
  const ctx = isRecord(parsed.ctx) ? parsed.ctx : {};
  const event: BundleEvent = { v: 1, ts, kind: 'log', level, component: 'unknown', event: 'legacy.unclassified' };
  for (const key of ['sessionId', 'profileId', 'agentId', 'taskId', 'actionId', 'requestId']) {
    const value = ctx[key];
    if (typeof value === 'string' && ID_RE.test(value)) (event as unknown as Record<string, unknown>)[key] = value;
  }
  if (typeof ctx.errorCode === 'string' && ERROR_CODE_RE.test(ctx.errorCode)) event.errorCode = ctx.errorCode;
  if (typeof ctx.durationMs === 'number' && Number.isFinite(ctx.durationMs) && ctx.durationMs >= 0) event.durationMs = ctx.durationMs;
  if (typeof ctx.count === 'number' && Number.isFinite(ctx.count) && ctx.count >= 0) event.count = ctx.count;
  return { event };
}

export function actorRoleOf(actor: unknown): 'agent' | 'system' | 'local' | 'other' {
  const value = String(actor ?? '').trim();
  if (value === 'agent') return 'agent';
  if (value === 'system') return 'system';
  if (value === 'local' || value === 'main' || value === 'renderer') return 'local';
  return 'other';
}

export function projectAuditRow(row: AuditReadRow): BundleEvent {
  const ts = validTs(row.ts) ?? 0;
  const action = EVENT_NAME_RE.test(row.action) ? row.action : 'unknown';
  const event: BundleEvent = { v: 1, ts, kind: 'audit', level: 'info', component: 'audit', event: action };
  if (row.sessionId && ID_RE.test(row.sessionId)) event.sessionId = row.sessionId;
  if (row.taskId && ID_RE.test(row.taskId)) event.taskId = row.taskId;
  if (row.actionId && ID_RE.test(row.actionId)) event.actionId = row.actionId;
  const attrs: Record<string, string | number | boolean> = {};
  const decision = row.decision === null || row.decision === undefined ? 'unknown' : String(row.decision);
  attrs.decision = AUDIT_DECISIONS.has(decision) ? decision : (decision.trim() ? 'other' : 'unknown');
  const risk = row.risk === null || row.risk === undefined ? 'unknown' : String(row.risk);
  attrs.risk = RISK_SET.has(risk) ? risk : (risk.trim() ? 'other' : 'unknown');
  const scope = row.scope === null || row.scope === undefined ? 'unknown' : String(row.scope);
  attrs.scopeKind = RESOURCE_SCOPE_SET.has(scope) ? scope : (scope.trim() ? 'other' : 'unknown');
  attrs.actorRole = actorRoleOf(row.actor);
  if (row.ruleId && /^[A-Za-z0-9_.:-]{1,64}$/.test(row.ruleId)) attrs.ruleId = row.ruleId;
  if (row.capability && /^[A-Za-z0-9_.:-]{1,64}$/.test(row.capability)) attrs.capability = row.capability;
  if (row.payloadHash && /^[0-9a-f]{64}$/.test(row.payloadHash)) attrs.payloadHash = row.payloadHash;
  const count = Number.isInteger(row.eventCount) && row.eventCount >= 1 ? row.eventCount : 1;
  attrs.eventCount = count;
  if (count >= 2) attrs.firstTs = Number.isFinite(row.firstTs) ? Number(row.firstTs) : ts;
  event.attrs = attrs;
  return event;
}

export function normalizeEventForOutput(raw: unknown): BundleEvent | null {
  if (!isRecord(raw)) return null;
  const ts = validTs(raw.ts);
  if (ts === null) return null;
  const kind = typeof raw.kind === 'string' && (EVENT_KINDS as readonly string[]).includes(raw.kind)
    ? raw.kind as BundleEvent['kind'] : null;
  const level = typeof raw.level === 'string' && VALID_LEVELS.has(raw.level)
    ? raw.level as BundleEvent['level'] : 'info';
  const component = typeof raw.component === 'string' && COMPONENT_RE.test(raw.component) ? raw.component : 'unknown';
  const eventName = typeof raw.event === 'string' && EVENT_NAME_RE.test(raw.event) ? raw.event : null;
  if (!kind || !eventName) return null;
  const event: BundleEvent = { v: 1, ts, kind, level, component, event: eventName };
  copyCommonFields(raw, event);
  for (const key of Object.keys(raw)) {
    if (!VALID_FIELDS.has(key)) continue;
  }
  return event;
}

export function serializeEventLine(event: BundleEvent): string {
  const normalized = normalizeEventForOutput(event);
  if (!normalized) throw new Error('invalid event');
  return JSON.stringify(normalized);
}

export function eventPriority(event: BundleEvent): 1 | 2 {
  return event.level === 'error' || event.level === 'warn' || Boolean(event.problemCode) || Boolean(event.fingerprint) ? 1 : 2;
}

export function aggregateDegraded(
  entries: Array<{ source: 'logs' | 'audit' | 'sessions' | 'events' | 'errors'; code: string; count?: number }>,
): Array<{ source: 'logs' | 'audit' | 'sessions' | 'events' | 'errors'; code: string; count: number }> {
  const map = new Map<string, { source: 'logs' | 'audit' | 'sessions' | 'events' | 'errors'; code: string; count: number }>();
  for (const entry of entries) {
    const count = Number.isFinite(Number(entry.count)) && Number(entry.count) > 0 ? Math.floor(Number(entry.count)) : 1;
    const key = `${entry.source}\u0000${entry.code}`;
    const existing = map.get(key);
    if (existing) existing.count += count;
    else map.set(key, { source: entry.source, code: entry.code, count });
  }
  return [...map.values()].sort((a, b) => a.source.localeCompare(b.source) || a.code.localeCompare(b.code));
}
