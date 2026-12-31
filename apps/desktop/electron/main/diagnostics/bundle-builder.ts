// Diagnostics bundle schema v1 builder (shared by worker/tests; pure JS + JSZip).
import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import { constants as fsConstants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { containsWithSnapshot, redactWithSnapshot, snapshotFromParts, type RedactionSnapshot } from '@sparkii/approval';
import {
  BUNDLE_EXCLUDED, DIAGNOSTICS_SCHEMA_VERSION, ERRORS_MAX_BYTES, ERRORS_MAX_ROWS, EVENT_LINE_MAX_BYTES,
  EVENTS_MAX_BYTES, EVENTS_MAX_ROWS, MANIFEST_MAX_BYTES, MANIFEST_PROBLEMS_MAX, MANIFEST_REDACTION_TOKENS,
  SESSION_ID_RE, SESSION_MAX_LINES, SESSION_READ_MAX_BYTES, SESSION_TEXT_MAX_BYTES, SHA256_RE,
  SUMMARY_MAX_BYTES, SUMMARY_MAX_PROBLEMS, isErrorCode, isProblemCode, isValidSessionId,
} from '../../../shared/diagnostics/schema.mjs';
import { findPrivacyViolations, scrubCredentialShapes } from '../../../shared/diagnostics/privacy-rules.mjs';
import { foldSensitiveText } from '../../../shared/diagnostics/path-fold.mjs';
import type { DiagnosticsExportRequest, DiagnosticsProblemSummary, DiagnosticsRange, DiagnosticsSnapshot } from '../../../shared/diagnostics/types.js';
import type { AuditReadRow } from './audit-readonly.js';
import type { ProblemsWindowResult } from './error-store-readonly.js';
import { DiagnosticsSourceError } from './source-errors.js';
import {
  aggregateDegraded, eventPriority, projectAuditRow, projectLoggerLine, serializeEventLine, type BundleEvent,
} from './event-schema.js';

export interface BundleLogSegment { name: string; lines: string[] }
export interface BundleSessionInput {
  sessionId: string;
  filePath?: string;
  content?: string | Buffer;
  missing?: boolean;
}
export interface BundleWindow {
  from: number;
  to: number;
  range: DiagnosticsRange;
  clamped: boolean;
}
export interface BuildBundleInput {
  bundleId: string;
  generatedAt: number;
  request: DiagnosticsExportRequest;
  window: BundleWindow;
  snapshot: DiagnosticsSnapshot;
  logSegments: BundleLogSegment[];
  auditRows: AuditReadRow[];
  problems: ProblemsWindowResult;
  registrySnapshots?: RedactionSnapshot[];
  sessions?: BundleSessionInput[];
  knownPaths?: { dataDir?: string; piAgentDir?: string; homeDir?: string; workdirs?: string[] };
  degraded?: Array<{ source: 'logs' | 'audit' | 'sessions' | 'events' | 'errors'; code: string; count?: number }>;
  targetFingerprint?: string;
  logSegmentsCount?: number;
}

export interface BundleFileMeta { path: string; bytes: number; sha256: string; privacy: string }
export interface BuiltBundle {
  zip: Buffer;
  manifest: Record<string, unknown>;
  manifestText: string;
  manifestSha256: string;
  files: BundleFileMeta[];
  summaryText: string;
  eventsText: string;
  errorsText: string;
  diagnosticsText: string;
  environmentText: string;
  readmeText: string;
  sessionFiles: Array<{ sessionId: string; text: string }>;
  truncated: Record<string, boolean | number>;
  sourcesDegraded: Array<{ source: string; code: string; count: number }>;
  traceIdsByFingerprint: Record<string, string[]>;
}

function sha256Hex(data: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function emptySnapshot(): RedactionSnapshot {
  try { return snapshotFromParts([], [], false); } catch { return { patterns: [], characters: new Set(), physicalNewline: false, marker: '[已删除]' }; }
}

function unionRegistrySnapshots(snapshots: RedactionSnapshot[] | undefined): RedactionSnapshot {
  if (!snapshots || snapshots.length === 0) return emptySnapshot();
  const patterns = snapshots.flatMap((snap) => snap.patterns);
  const characters = new Set<string>(snapshots.flatMap((snap) => [...snap.characters]));
  const physicalNewline = snapshots.some((snap) => snap.physicalNewline);
  try { return snapshotFromParts(patterns, characters, physicalNewline); } catch { throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED'); }
}

function sanitizeText(
  text: unknown,
  snapshot: RedactionSnapshot,
  pathOptions: Record<string, unknown>,
  domain: 'data' | 'sessions',
  keepFileNames: boolean,
): string {
  let value = typeof text === 'string' ? text : String(text ?? '');
  try {
    value = scrubCredentialShapes(value, snapshot.marker);
    value = redactWithSnapshot(snapshot, value, snapshot.marker);
    value = foldSensitiveText(value, { ...pathOptions, domain, keepFileNames });
    value = scrubCredentialShapes(value, snapshot.marker);
  } catch (error) {
    if (error instanceof DiagnosticsSourceError) throw error;
    throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED');
  }
  if (containsWithSnapshot(snapshot, value) || findPrivacyViolations(value, { domain, keepFileNames }).length > 0) {
    throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED');
  }
  return value;
}

function sanitizeEvent(event: BundleEvent, snapshot: RedactionSnapshot, pathOptions: Record<string, unknown>): BundleEvent {
  const out: BundleEvent = { ...event };
  const scrubToken = (value: string, fallback: string): string => {
    let next = value;
    try {
      next = scrubCredentialShapes(next, snapshot.marker);
      next = redactWithSnapshot(snapshot, next, snapshot.marker);
    } catch { throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED'); }
    if (containsWithSnapshot(snapshot, next)) throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED');
    return next === value ? value : fallback;
  };
  out.component = scrubToken(out.component, 'unknown');
  if (!/^[a-z0-9-]{1,64}$/.test(out.component)) out.component = 'unknown';
  const eventName = scrubToken(out.event, 'unknown');
  out.event = /^[A-Za-z0-9_.:-]{1,80}$/.test(eventName) ? eventName : 'unknown';
  for (const key of ['traceId', 'sessionId', 'profileId', 'agentId', 'taskId', 'actionId', 'requestId'] as const) {
    const value = out[key];
    if (typeof value === 'string') {
      const next = scrubToken(value, '');
      if (next && /^[A-Za-z0-9._:-]{1,128}$/.test(next)) (out as unknown as Record<string, unknown>)[key] = next;
      else delete out[key];
    }
  }
  for (const key of ['errorCode', 'problemCode', 'fingerprint'] as const) {
    const value = out[key];
    if (typeof value === 'string') {
      const next = scrubToken(value, '');
      const ok = key === 'errorCode' ? isErrorCode(next) : key === 'problemCode' ? isProblemCode(next) : SHA256_RE.test(next);
      if (ok) (out as unknown as Record<string, unknown>)[key] = next;
      else delete out[key];
    }
  }
  if (out.attrs) {
    const attrs: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(out.attrs)) {
      if (typeof value !== 'string') { attrs[key] = value; continue; }
      const clean = sanitizeText(value, snapshot, pathOptions, 'data', false);
      if (key === 'payloadHash') {
        if (SHA256_RE.test(clean)) attrs[key] = clean;
      } else if (/^[A-Za-z0-9_.:-]{1,128}$/.test(clean)) {
        attrs[key] = clean;
      }
    }
    if (Object.keys(attrs).length > 0) out.attrs = attrs;
    else delete out.attrs;
  }
  const serialized = JSON.stringify(out);
  if (containsWithSnapshot(snapshot, serialized)) throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED');
  if (findPrivacyViolations(serialized, { domain: 'data' }).length > 0) {
    throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED');
  }
  return out;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > maxBytes) break;
    out += char;
    bytes += charBytes;
  }
  return { text: out, truncated: true };
}

export interface SessionReadResult {
  sessionId: string;
  lines: Array<{ ts: number; role: 'user' | 'assistant'; text: string }>;
  changed: boolean;
  missing: boolean;
  corrupt: number;
  truncated: boolean;
  changedAttempts: number;
}

function sessionEntryText(message: Record<string, unknown>): string | null {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string') parts.push(rec.text);
  }
  return parts.length > 0 ? parts.join('') : null;
}

export function projectSessionContent(
  sessionId: string,
  raw: string,
  opts: { truncatedTail?: boolean } = {},
): { lines: Array<{ ts: number; role: 'user' | 'assistant'; text: string }>; corrupt: number; truncated: boolean } {
  if (!isValidSessionId(sessionId)) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  const rawLines = raw.split(/\r\n|\n|\r/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  let corrupt = 0;
  let truncated = opts.truncatedTail === true;
  const lines: Array<{ ts: number; role: 'user' | 'assistant'; text: string }> = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index]!;
    if (!line.trim()) continue;
    if (lines.length >= SESSION_MAX_LINES) { truncated = true; break; }
    let entry: unknown;
    try { entry = JSON.parse(line); } catch {
      if (opts.truncatedTail && index === rawLines.length - 1) { truncated = true; continue; }
      corrupt += 1;
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { corrupt += 1; continue; }
    const rec = entry as Record<string, unknown>;
    if (rec.type !== 'message' || !rec.message || typeof rec.message !== 'object' || Array.isArray(rec.message)) {
      // Non-message container/header/tool entries are excluded; count unknown message kinds as degraded only if malformed.
      if (rec.type === 'message') corrupt += 1;
      continue;
    }
    const message = rec.message as Record<string, unknown>;
    const role = message.role;
    if (role !== 'user' && role !== 'assistant') continue; // toolResult/toolCall/system etc explicitly excluded
    const text = sessionEntryText(message);
    if (text === null) continue;
    const tsRaw = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : (typeof rec.ts === 'number' ? rec.ts : 0);
    const ts = Number.isFinite(tsRaw) ? Math.floor(tsRaw) : 0;
    const clipped = truncateUtf8(text, SESSION_TEXT_MAX_BYTES);
    if (clipped.truncated) truncated = true;
    lines.push({ ts, role, text: clipped.text });
  }
  return { lines, corrupt, truncated };
}

function isPathInsideDir(parent: string, child: string): boolean {
  const root = resolve(parent).toLowerCase();
  const target = resolve(child).toLowerCase();
  return target === root || target.startsWith(`${root}${sep}`);
}

export function readSessionFileForBundle(
  filePath: string,
  sessionId: string,
  sessionsRootDir: string,
): SessionReadResult {
  if (!isValidSessionId(sessionId)) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  const rootReal = realpathSync(sessionsRootDir);
  let attempts = 0;
  let changedAttempts = 0;
  for (attempts = 0; attempts < 3; attempts += 1) {
    try {
      const pre = lstatSync(filePath, { bigint: true });
      if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1n) {
        return { sessionId, lines: [], changed: false, missing: true, corrupt: 0, truncated: false, changedAttempts };
      }
      const real = realpathSync(filePath);
      if (!isPathInsideDir(rootReal, real)) return { sessionId, lines: [], changed: false, missing: true, corrupt: 0, truncated: false, changedAttempts };
      const noFollow = (fsConstants as unknown as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
      const fd = openSync(filePath, fsConstants.O_RDONLY | noFollow);
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== pre.dev || opened.ino !== pre.ino) {
          changedAttempts += 1;
          continue;
        }
        const size = Number(opened.size);
        const readLen = Math.min(size, SESSION_READ_MAX_BYTES);
        const buffer = Buffer.allocUnsafe(readLen);
        let offset = 0;
        while (offset < readLen) {
          const read = readSync(fd, buffer, offset, readLen - offset, offset);
          if (read <= 0) break;
          offset += read;
        }
        const post = fstatSync(fd, { bigint: true });
        if (post.size !== opened.size || post.mtimeMs !== opened.mtimeMs || post.ino !== opened.ino || post.dev !== opened.dev) {
          changedAttempts += 1;
          continue;
        }
        const realAfter = realpathSync(filePath);
        if (!isPathInsideDir(rootReal, realAfter)) {
          return { sessionId, lines: [], changed: false, missing: true, corrupt: 0, truncated: false, changedAttempts };
        }
        const projected = projectSessionContent(sessionId, buffer.subarray(0, offset).toString('utf8'), { truncatedTail: size > SESSION_READ_MAX_BYTES });
        const truncated = projected.truncated || size > SESSION_READ_MAX_BYTES;
        return { sessionId, lines: projected.lines, changed: false, missing: false, corrupt: projected.corrupt, truncated, changedAttempts };
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { sessionId, lines: [], changed: false, missing: true, corrupt: 0, truncated: false, changedAttempts };
      }
      changedAttempts += 1;
    }
  }
  return { sessionId, lines: [], changed: true, missing: false, corrupt: 0, truncated: true, changedAttempts };
}


const STRUCTURAL_MASK_NAMES = [
  'manifest.json', 'summary.md', 'events.jsonl', 'errors.jsonl', 'diagnostics.json', 'environment.txt',
  'README.txt', 'README', 'sessions/',
];
function maskStructuralForPrivacy(text: string): string {
  let out = text;
  for (const name of STRUCTURAL_MASK_NAMES) out = out.split(name).join('<STRUCTURAL>');
  out = out.replace(/sessions\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}\.jsonl/g, '<STRUCTURAL>');
  return out;
}
function assertPrivacyClean(text: string, domain: 'data' | 'sessions', keepFileNames: boolean, snapshot: RedactionSnapshot): void {
  if (containsWithSnapshot(snapshot, text) || findPrivacyViolations(maskStructuralForPrivacy(text), { domain, keepFileNames }).length > 0) {
    throw new DiagnosticsSourceError('DIAG_PRIVACY_VERIFY_FAILED');
  }
}
function buildEnvironmentText(snapshot: DiagnosticsSnapshot): string {
  const lines = [
    'Sparkii Diagnostics Environment',
    `schemaVersion: ${DIAGNOSTICS_SCHEMA_VERSION}`,
    `os: ${snapshot.environment.os}`,
    `platform: ${snapshot.app.platform}`,
    `arch: ${snapshot.app.arch}`,
    `appVersion: ${snapshot.app.version}`,
    `electron: ${snapshot.app.electron}`,
    `chrome: ${snapshot.app.chrome}`,
    `node: ${snapshot.app.node}`,
    `locale: ${snapshot.environment.locale}`,
    `timezone: ${snapshot.environment.timezone}`,
    `displayScale: ${snapshot.environment.displayScale === null ? 'unknown' : String(snapshot.environment.displayScale)}`,
    `runtimeProvisioned: ${snapshot.environment.runtimeProvisioned ? 'true' : 'false'}`,
    `pathFolding: <USER>/<DATA>/<WORKDIR>/<PATH>/<FILE> (real paths intentionally omitted; <DATA>/runtime is folded)`,
  ];
  let text = `${lines.join('\n')}\n`;
  if (Buffer.byteLength(text, 'utf8') > 16 * 1024) text = `${text.slice(0, 15 * 1024)}\n`;
  return text;
}

const README_TEXT = `Sparkii Diagnostics Bundle (schema ${DIAGNOSTICS_SCHEMA_VERSION})

Files:
- manifest.json: bundle metadata, counts, file hashes, truncated/degraded markers
- summary.md: human-readable problem summary (no raw messages or file names)
- events.jsonl: allowlisted diagnostics/audit activity events (no raw msg/ctx)
- errors.jsonl: aggregated problems (message templates only, 30-day basis)
- diagnostics.json: environment and health snapshot (no local paths)
- environment.txt: environment summary
- sessions/<sessionId>.jsonl: optional redacted conversation projection selected by the user

Problem identity: stable fingerprint with display code E-<12 hex> (expanded to 16 hex on collision).
Privacy: default bundle excludes conversation content and file names; credentials, absolute paths, user directories and file names are redacted/folded. The zip is NOT encrypted; review before sending.
Verify (from repository root):
  pnpm install
  node scripts/diagnostics/verify-bundle.mjs <bundle.zip>
`;
function buildReadmeText(): string {
  return Buffer.byteLength(README_TEXT, 'utf8') <= 8 * 1024 ? README_TEXT : README_TEXT.slice(0, 8 * 1024);
}

function validTraceId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

function buildTraceMap(rows: ProblemsWindowResult['rows'], events: BundleEvent[]): Map<string, Array<{ traceId: string; ts: number }>> {
  const byFp = new Map<string, Map<string, number>>();
  const add = (fp: string, traceId: string, ts: number) => {
    if (!SHA256_RE.test(fp) || !validTraceId(traceId)) return;
    const map = byFp.get(fp) ?? new Map<string, number>();
    const existing = map.get(traceId);
    if (existing === undefined || ts > existing) map.set(traceId, ts);
    byFp.set(fp, map);
  };
  for (const row of rows) {
    if (row.lastTraceId && validTraceId(row.lastTraceId)) add(row.fingerprint, row.lastTraceId, row.lastSeen);
  }
  for (const event of events) {
    if (event.event === 'error.recorded' && event.fingerprint && event.traceId && validTraceId(event.traceId)) {
      add(event.fingerprint, event.traceId, event.ts);
    }
  }
  const out = new Map<string, Array<{ traceId: string; ts: number }>>();
  for (const [fp, map] of byFp) {
    const list = [...map.entries()].map(([traceId, ts]) => ({ traceId, ts }))
      .sort((a, b) => b.ts - a.ts || a.traceId.localeCompare(b.traceId)).slice(0, 5);
    out.set(fp, list);
  }
  return out;
}

function renderSummary(input: {
  bundleId: string;
  generatedAt: number;
  window: BundleWindow;
  request: DiagnosticsExportRequest;
  counts: { events: number; problems: number; sessions: number };
  containsSensitive: boolean;
  degraded: Array<{ source: string; code: string; count: number }>;
  rows: Array<{
    problemCode: string; occurrences: number; firstSeen: number; lastSeen: number; traceIds: string[];
  }>;
}): { text: string; listed: number; omitted: number } {
  const degradedText = input.degraded.length === 0
    ? 'none'
    : `${input.degraded.slice(0, 20).map((item) => `${item.source}:${item.code}:${item.count}`).join(', ')}${input.degraded.length > 20 ? ', ...' : ''}`;
  const headerLines = [
    '# Sparkii Diagnostics Summary',
    `schemaVersion: ${DIAGNOSTICS_SCHEMA_VERSION}`,
    `bundleId: ${input.bundleId}`,
    `generatedAt: ${input.generatedAt}`,
    `window: ${input.window.from}..${input.window.to} (${input.window.range}, clamped=${input.window.clamped ? 'true' : 'false'})`,
    `scope: problemCode=${input.request.problemCode ?? 'none'} includeSessions=${input.request.includeSessions === true ? 'true' : 'false'} keepFileNames=${input.request.keepFileNames === true ? 'true' : 'false'}`,
    `counts: events=${input.counts.events} problems=${input.counts.problems} sessions=${input.counts.sessions}`,
    `containsSensitive: ${input.containsSensitive ? 'true' : 'false'}`,
    `sourcesDegraded: ${degradedText}`,
    `excluded: ${BUNDLE_EXCLUDED.join(',')}`,
    '',
    '## Problems',
  ];
  const footer = [
    '',
    '## Notice',
    '本诊断包未加密；请谨慎发送。',
    '',
  ];
  const entries = input.rows.map((row) => {
    const ids = row.traceIds.filter(validTraceId).slice(0, 3);
    return `- ${row.problemCode} occurrences=${row.occurrences} firstSeen=${row.firstSeen} lastSeen=${row.lastSeen} traceIds=${ids.length ? ids.join('|') : '-'}`;
  });
  const render = (listed: number) => {
    const omitted = Math.max(0, input.counts.problems - listed);
    const omittedLine = omitted > 0 ? [`... ${omitted} more problems not listed; see manifest.json / errors.jsonl`, ''] : [];
    return [...headerLines, ...entries.slice(0, listed), ...omittedLine, ...footer].join('\n');
  };
  let listed = 0;
  while (listed < entries.length && listed < SUMMARY_MAX_PROBLEMS) {
    const candidate = render(listed + 1);
    if (Buffer.byteLength(candidate, 'utf8') > SUMMARY_MAX_BYTES) break;
    listed += 1;
  }
  let text = render(listed);
  if (Buffer.byteLength(text, 'utf8') > SUMMARY_MAX_BYTES) {
    // Header/footer alone oversized: trim degraded list and retry.
    headerLines[8] = 'sourcesDegraded: ...';
    text = render(listed);
  }
  if (Buffer.byteLength(text, 'utf8') > SUMMARY_MAX_BYTES) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  return { text, listed, omitted: Math.max(0, input.counts.problems - listed) };
}

export async function buildBundle(input: BuildBundleInput): Promise<BuiltBundle> {
  const { request, window, snapshot } = input;
  const includeSessions = request.includeSessions === true;
  const keepFileNames = includeSessions && request.keepFileNames === true;
  const sessionIds = includeSessions ? [...(request.sessionIds ?? [])] : [];
  if (includeSessions && (sessionIds.length === 0 || sessionIds.length > 5)) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  if (!includeSessions && sessionIds.length > 0) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  if (sessionIds.length > 5) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  for (const id of sessionIds) if (!isValidSessionId(id)) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  if (keepFileNames && !includeSessions) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  const snapshotUnion = unionRegistrySnapshots(input.registrySnapshots);
  const pathOptions = {
    ...(input.knownPaths?.dataDir ? { dataDir: input.knownPaths.dataDir } : {}),
    ...(input.knownPaths?.piAgentDir ? { piAgentDir: input.knownPaths.piAgentDir } : {}),
    ...(input.knownPaths?.homeDir ? { homeDir: input.knownPaths.homeDir } : {}),
    ...(input.knownPaths?.workdirs ? { workdirs: input.knownPaths.workdirs } : {}),
  };

  const degraded: Array<{ source: 'logs' | 'audit' | 'sessions' | 'events' | 'errors'; code: string; count?: number }> = [
    ...(input.degraded ?? []),
  ];

  // 1) Project log + audit lines with stable global seq (logs old->new first, then audit ts asc/id).
  const candidates: Array<{ event: BundleEvent; seq: number }> = [];
  let seq = 0;
  for (const segment of input.logSegments) {
    for (const line of segment.lines) {
      seq += 1;
      const projected = projectLoggerLine(line);
      if (projected.degraded) degraded.push(projected.degraded);
      if (!projected.event) continue;
      if (projected.event.ts < window.from || projected.event.ts > window.to) continue;
      candidates.push({ event: projected.event, seq });
    }
  }
  for (const row of input.auditRows) {
    seq += 1;
    const event = projectAuditRow(row);
    if (event.ts < window.from || event.ts > window.to) continue;
    candidates.push({ event, seq });
  }

  // 2) Sanitize candidate events and apply single-line sizing.
  let eventLinesTruncated = 0;
  const lineDegradedCounts = new Map<string, number>();
  const sized: Array<{ event: BundleEvent; line: string; bytes: number; priority: 1 | 2; seq: number }> = [];
  for (const candidate of candidates) {
    let event = sanitizeEvent(candidate.event, snapshotUnion, pathOptions);
    let line = serializeEventLine(event);
    if (Buffer.byteLength(line, 'utf8') > EVENT_LINE_MAX_BYTES) {
      const withoutAttrs = { ...event };
      delete withoutAttrs.attrs;
      line = serializeEventLine(withoutAttrs);
      if (Buffer.byteLength(line, 'utf8') > EVENT_LINE_MAX_BYTES) {
        event = {
          v: 1, ts: event.ts, kind: event.kind, level: event.level, component: 'unknown',
          event: 'event.omitted.oversized', outcome: 'truncated',
        };
        line = serializeEventLine(event);
        eventLinesTruncated += 1;
        lineDegradedCounts.set('LINE_TRUNCATED', (lineDegradedCounts.get('LINE_TRUNCATED') ?? 0) + 1);
      } else {
        event = withoutAttrs;
      }
    }
    sized.push({ event, line, bytes: Buffer.byteLength(`${line}\n`, 'utf8'), priority: eventPriority(event), seq: candidate.seq });
  }
  for (const [code, count] of lineDegradedCounts) degraded.push({ source: 'events', code, count });

  // 3) Errors window + trace map seed (trace map also incorporates events error.recorded).
  let problemRows = input.problems.rows;
  let totalGroups = input.problems.totalGroups;
  let totalOccurrences = input.problems.totalOccurrences;
  const targetFingerprint = request.range === 'problem' ? input.targetFingerprint : undefined;
  if (request.range === 'problem' && targetFingerprint) {
    problemRows = problemRows.filter((row) => row.fingerprint === targetFingerprint);
    totalGroups = problemRows.length;
    totalOccurrences = problemRows.reduce((sum, row) => sum + row.occurrences, 0);
  }
  const traceMap = buildTraceMap(problemRows, sized.map((item) => item.event));
  const traceIdsFor = (fp: string): string[] => (traceMap.get(fp) ?? []).map((item) => item.traceId);

  // 4) Select events per budget (window vs problem trace groups).
  let traceGroupsDropped = 0;
  let traceGroupsPartial = 0;
  let eventsTruncated = false;
  let selected: Array<{ line: string; event: BundleEvent; seq: number }> = [];
  if (request.range === 'problem') {
    const targetCode = request.problemCode ?? '';
    const targetTraceIds = new Set(targetFingerprint ? traceIdsFor(targetFingerprint) : []);
    const filtered = sized.filter((item) => {
      const e = item.event;
      if (targetFingerprint && e.fingerprint === targetFingerprint) return true;
      if (targetCode && e.problemCode === targetCode) return true;
      if (e.traceId && targetTraceIds.has(e.traceId)) return true;
      return false;
    });
    const groups = new Map<string, typeof filtered>();
    for (const item of filtered) {
      const key = item.event.traceId ? `t:${item.event.traceId}` : `s:${item.seq}`;
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }
    const groupList = [...groups.values()].map((items) => {
      const containsTarget = items.some((item) => (targetFingerprint && item.event.fingerprint === targetFingerprint)
        || (targetCode && item.event.problemCode === targetCode));
      const hasP1 = items.some((item) => item.priority === 1);
      const earliest = Math.min(...items.map((item) => item.event.ts));
      return { items, containsTarget, hasP1, earliest };
    }).sort((a, b) => Number(b.containsTarget) - Number(a.containsTarget)
      || Number(b.hasP1) - Number(a.hasP1) || a.earliest - b.earliest);
    let rowCount = 0;
    let byteCount = 0;
    for (const group of groupList) {
      const ordered = group.items.slice().sort((a, b) => a.event.ts - b.event.ts || a.seq - b.seq);
      const groupRows = ordered.length;
      const groupBytes = ordered.reduce((sum, item) => sum + item.bytes, 0);
      const fits = rowCount + groupRows <= EVENTS_MAX_ROWS && byteCount + groupBytes <= EVENTS_MAX_BYTES;
      if (fits) {
        selected.push(...ordered.map((item) => ({ line: item.line, event: item.event, seq: item.seq })));
        rowCount += groupRows;
        byteCount += groupBytes;
        continue;
      }
      if (group.containsTarget) {
        const p1 = ordered.filter((item) => item.priority === 1);
        const fallback = p1.length > 0 ? p1 : ordered;
        for (const item of fallback) {
          if (rowCount >= EVENTS_MAX_ROWS || byteCount + item.bytes > EVENTS_MAX_BYTES) break;
          selected.push({ line: item.line, event: item.event, seq: item.seq });
          rowCount += 1;
          byteCount += item.bytes;
        }
        if (fallback.length < ordered.length || fallback.some((item) => !selected.some((s) => s.seq === item.seq))) {
          traceGroupsPartial += 1;
          eventsTruncated = true;
        }
      } else {
        traceGroupsDropped += 1;
        eventsTruncated = true;
      }
    }
  } else {
    const sorted = sized.slice().sort((a, b) => a.priority - b.priority || b.event.ts - a.event.ts || b.seq - a.seq);
    let rowCount = 0;
    let byteCount = 0;
    for (const item of sorted) {
      if (rowCount + 1 > EVENTS_MAX_ROWS || byteCount + item.bytes > EVENTS_MAX_BYTES) {
        eventsTruncated = true;
        continue;
      }
      selected.push({ line: item.line, event: item.event, seq: item.seq });
      rowCount += 1;
      byteCount += item.bytes;
    }
  }
  selected = selected.sort((a, b) => a.event.ts - b.event.ts || a.seq - b.seq);
  const eventsText = selected.length > 0 ? `${selected.map((item) => item.line).join('\n')}\n` : '';
  if (eventLinesTruncated > 0 || traceGroupsDropped > 0 || traceGroupsPartial > 0) eventsTruncated = true;

  // 5) errors.jsonl (rows + byte budget).
  const keptErrors: Array<{
    fingerprint: string; problemCode: string; component: string; errorCode: string; messageTemplate: string;
    occurrences: number; firstSeen: number; lastSeen: number; traceIds: string[]; lastTraceId?: string;
    line: string;
  }> = [];
  let keptBytes = 0;
  let keptOccurrences = 0;
  let errorsTruncated = false;
  for (const row of problemRows) {
    const template = sanitizeText(row.messageTemplate, snapshotUnion, pathOptions, 'data', false);
    const componentRaw = scrubCredentialShapes(String(row.component ?? 'unknown'), snapshotUnion.marker);
    const component = /^[a-z0-9-]{1,64}$/.test(componentRaw) && !containsWithSnapshot(snapshotUnion, componentRaw) ? componentRaw : 'unknown';
    const errorCodeRaw = scrubCredentialShapes(String(row.errorCode ?? 'UNKNOWN_ERROR'), snapshotUnion.marker);
    const errorCode = isErrorCode(errorCodeRaw) && !containsWithSnapshot(snapshotUnion, errorCodeRaw) ? errorCodeRaw : 'UNKNOWN_ERROR';
    const problemCode = isProblemCode(row.problemCode) ? row.problemCode : (row.problemCode || 'E-000000000000');
    const traceIds = traceIdsFor(row.fingerprint);
    const lastTraceId = row.lastTraceId && validTraceId(row.lastTraceId) ? row.lastTraceId : traceIds[0];
    const lineObj: Record<string, unknown> = {
      v: 1,
      fingerprint: row.fingerprint,
      problemCode,
      component,
      errorCode,
      messageTemplate: template,
      occurrences: row.occurrences,
      occurrenceBasis: 'error-store-30d',
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
      ...(lastTraceId ? { lastTraceId } : {}),
    };
    const line = JSON.stringify(lineObj);
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    if (keptErrors.length + 1 > ERRORS_MAX_ROWS || keptBytes + lineBytes > ERRORS_MAX_BYTES) {
      errorsTruncated = true;
      break;
    }
    keptErrors.push({
      fingerprint: row.fingerprint, problemCode, component, errorCode, messageTemplate: template,
      occurrences: row.occurrences, firstSeen: row.firstSeen, lastSeen: row.lastSeen, traceIds, lastTraceId, line,
    });
    keptBytes += lineBytes;
    keptOccurrences += row.occurrences;
  }
  const errorsText = keptErrors.length > 0 ? `${keptErrors.map((row) => row.line).join('\n')}\n` : '';
  const problemsOmitted = Math.max(0, totalGroups - keptErrors.length);
  const problemsOmittedOccurrences = Math.max(0, totalOccurrences - keptOccurrences);
  if (problemsOmitted > 0) errorsTruncated = true;

  // 6) Sessions projection.
  const sessionOutputs: Array<{ sessionId: string; text: string }> = [];
  let sessionsTruncated = false;
  if (includeSessions && sessionIds.length > 0) {
    const byId = new Map<string, BundleSessionInput>();
    for (const session of input.sessions ?? []) byId.set(session.sessionId, session);
    let allMissing = true;
    let anyMissing = false;
    for (const sessionId of [...new Set(sessionIds)].sort()) {
      const spec = byId.get(sessionId);
      if (!spec || spec.missing) {
        anyMissing = true;
        degraded.push({ source: 'sessions', code: 'SESSION_MISSING', count: 1 });
        sessionsTruncated = true;
        continue;
      }
      let result: { lines: Array<{ ts: number; role: 'user' | 'assistant'; text: string }>; corrupt: number; truncated: boolean; changed?: boolean };
      if (spec.content !== undefined) {
        result = projectSessionContent(sessionId, Buffer.isBuffer(spec.content) ? spec.content.toString('utf8') : spec.content);
      } else if (spec.filePath) {
        if (!input.knownPaths?.piAgentDir) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
        const read = readSessionFileForBundle(spec.filePath, sessionId, join(input.knownPaths.piAgentDir, 'sessions'));
        if (read.missing) {
          anyMissing = true;
          degraded.push({ source: 'sessions', code: 'SESSION_MISSING', count: 1 });
          sessionsTruncated = true;
          continue;
        }
        if (read.changed) {
          degraded.push({ source: 'sessions', code: 'SESSION_CHANGED', count: 1 });
          sessionsTruncated = true;
          continue;
        }
        result = { lines: read.lines, corrupt: read.corrupt, truncated: read.truncated };
      } else {
        anyMissing = true;
        degraded.push({ source: 'sessions', code: 'SESSION_MISSING', count: 1 });
        sessionsTruncated = true;
        continue;
      }
      allMissing = false;
      if (result.corrupt > 0) degraded.push({ source: 'sessions', code: 'SESSION_CORRUPT', count: result.corrupt });
      if (result.truncated) {
        sessionsTruncated = true;
        degraded.push({ source: 'sessions', code: 'SESSION_TRUNCATED', count: 1 });
      }
      const lines = result.lines.map((entry) => {
        const text = sanitizeText(entry.text, snapshotUnion, pathOptions, 'sessions', keepFileNames);
        return JSON.stringify({ v: 1, ts: entry.ts, role: entry.role, sessionId, text });
      });
      sessionOutputs.push({ sessionId, text: lines.length > 0 ? `${lines.join('\n')}\n` : '' });
    }
    if (anyMissing && allMissing) throw new DiagnosticsSourceError('DIAG_SESSION_NOT_FOUND');
  }

  // 7) Summary + diagnostics/environment/readme.
  const aggregatedDegraded = aggregateDegraded(degraded);
  const summaryResult = renderSummary({
    bundleId: input.bundleId,
    generatedAt: input.generatedAt,
    window,
    request,
    counts: { events: selected.length, problems: totalGroups, sessions: sessionOutputs.length },
    containsSensitive: includeSessions,
    degraded: aggregatedDegraded,
    rows: keptErrors.map((row) => ({
      problemCode: row.problemCode, occurrences: row.occurrences, firstSeen: row.firstSeen, lastSeen: row.lastSeen,
      traceIds: row.traceIds,
    })),
  });
  const diagnosticsText = JSON.stringify(snapshot);
  if (Buffer.byteLength(diagnosticsText, 'utf8') > 256 * 1024) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  const environmentText = buildEnvironmentText(snapshot);
  const readmeText = buildReadmeText();

  const nonManifestFiles: Array<{ path: string; data: Buffer; privacy: string }> = [
    { path: 'README.txt', data: Buffer.from(readmeText, 'utf8'), privacy: 'metadata' },
    { path: 'summary.md', data: Buffer.from(summaryResult.text, 'utf8'), privacy: 'metadata' },
    { path: 'events.jsonl', data: Buffer.from(eventsText, 'utf8'), privacy: 'metadata' },
    { path: 'errors.jsonl', data: Buffer.from(errorsText, 'utf8'), privacy: 'metadata' },
    { path: 'diagnostics.json', data: Buffer.from(diagnosticsText, 'utf8'), privacy: 'metadata' },
    { path: 'environment.txt', data: Buffer.from(environmentText, 'utf8'), privacy: 'metadata' },
    ...sessionOutputs.map((session) => ({
      path: `sessions/${session.sessionId}.jsonl`, data: Buffer.from(session.text, 'utf8'), privacy: 'sessions',
    })),
  ];
  const fileMetas: BundleFileMeta[] = nonManifestFiles.map((file) => ({
    path: file.path, bytes: file.data.length, sha256: sha256Hex(file.data), privacy: file.privacy,
  }));

  const truncated: Record<string, boolean | number> = {
    events: eventsTruncated,
    errors: errorsTruncated,
    sessions: sessionsTruncated,
    windowClamped: window.clamped === true,
    problemsOmitted,
    problemsOmittedOccurrences,
    manifestProblemsOmitted: 0,
    summaryProblemsOmitted: summaryResult.omitted,
    traceGroupsDropped,
    traceGroupsPartial,
    eventLinesTruncated,
  };

  const makeProblemSummary = (row: typeof keptErrors[number]): DiagnosticsProblemSummary => ({
    problemCode: row.problemCode,
    fingerprint: row.fingerprint,
    component: row.component,
    errorCode: row.errorCode,
    occurrences: row.occurrences,
    occurrenceBasis: 'error-store-30d',
    firstSeen: row.firstSeen,
    lastSeen: row.lastSeen,
    traceIds: row.traceIds,
  });
  const baseManifest = (problems: DiagnosticsProblemSummary[], manifestProblemsOmitted: number) => ({
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    bundleId: input.bundleId,
    generatedAt: input.generatedAt,
    app: {
      version: snapshot.app.version,
      channel: 'release',
      platform: snapshot.app.platform,
      arch: snapshot.app.arch,
    },
    window: { from: window.from, to: window.to, range: window.range, clamped: window.clamped },
    scope: {
      problemCode: request.problemCode ?? null,
      includeSessions,
      keepFileNames,
      sessionIds: [...new Set(sessionIds)].sort(),
      eventsFilter: 'window',
    },
    containsSensitive: includeSessions,
    counts: { events: selected.length, problems: totalGroups, sessions: sessionOutputs.length, logSegments: input.logSegmentsCount ?? input.logSegments.length },
    problems,
    files: fileMetas,
    redaction: {
      engine: 'sparkii-diag-redaction-v2',
      markers: [snapshotUnion.marker || '[已删除]'],
      tokens: [...MANIFEST_REDACTION_TOKENS],
      policies: ['allowlist-v1', 'credential-v1', 'path-fold-v1', 'template-tokenizer-v1', 'privacy-redactions-v2'],
      verified: true,
    },
    truncated: { ...truncated, manifestProblemsOmitted },
    sourcesDegraded: aggregatedDegraded,
    excluded: [...BUNDLE_EXCLUDED],
  });

  // 8) Select manifest problems deterministically within 256KiB/500.
  let selectedProblems: DiagnosticsProblemSummary[] = [];
  for (const row of keptErrors) {
    if (selectedProblems.length >= MANIFEST_PROBLEMS_MAX) break;
    const candidate = [...selectedProblems, makeProblemSummary(row)];
    const omitted = keptErrors.length - candidate.length;
    const serialized = JSON.stringify(baseManifest(candidate, omitted));
    if (Buffer.byteLength(serialized, 'utf8') > MANIFEST_MAX_BYTES) break;
    selectedProblems = candidate;
  }
  let manifestProblemsOmitted = keptErrors.length - selectedProblems.length;
  let manifest = baseManifest(selectedProblems, manifestProblemsOmitted);
  let manifestText = JSON.stringify(manifest);
  while (Buffer.byteLength(manifestText, 'utf8') > MANIFEST_MAX_BYTES && selectedProblems.length > 0) {
    selectedProblems = selectedProblems.slice(0, -1);
    manifestProblemsOmitted = keptErrors.length - selectedProblems.length;
    manifest = baseManifest(selectedProblems, manifestProblemsOmitted);
    manifestText = JSON.stringify(manifest);
  }
  if (Buffer.byteLength(manifestText, 'utf8') > MANIFEST_MAX_BYTES) throw new DiagnosticsSourceError('DIAG_INVALID_REQUEST');
  if (manifestProblemsOmitted > 0) {
    (truncated as Record<string, boolean | number>).manifestProblemsOmitted = manifestProblemsOmitted;
    manifest = baseManifest(selectedProblems, manifestProblemsOmitted);
    manifestText = JSON.stringify(manifest);
  }
  const manifestSha256 = sha256Hex(manifestText);

  // 8b) Final fail-closed privacy verification across every bundle text entry (incl. manifest/snapshot/README).
  assertPrivacyClean(manifestText, 'data', false, snapshotUnion);
  for (const file of nonManifestFiles) {
    const text = file.data.toString('utf8');
    if (file.privacy === 'sessions') assertPrivacyClean(text, 'sessions', keepFileNames, snapshotUnion);
    else assertPrivacyClean(text, 'data', false, snapshotUnion);
  }

  // 9) Zip generation (createFolders:false; no directory entries).
  const zip = new JSZip();
  zip.file('manifest.json', manifestText, { createFolders: false });
  for (const file of nonManifestFiles) zip.file(file.path, file.data, { createFolders: false });
  const generated = await zip.generateAsync({
    type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 }, platform: 'UNIX', createFolders: false,
  } as Parameters<typeof zip.generateAsync>[0] & { createFolders: boolean });
  const zipBuffer = Buffer.isBuffer(generated) ? generated : Buffer.from(generated as Uint8Array);
  // Self-check entries via a fresh zip parse? JSZip files map is enough for generated object.
  for (const name of Object.keys(zip.files)) {
    if (name.endsWith('/') || name.includes('\\') || name.startsWith('/') || name.includes('..')) {
      throw new DiagnosticsSourceError('DIAG_WRITE_FAILED');
    }
  }
  return {
    zip: zipBuffer,
    manifest,
    manifestText,
    manifestSha256,
    files: fileMetas,
    summaryText: summaryResult.text,
    eventsText,
    errorsText,
    diagnosticsText,
    environmentText,
    readmeText,
    sessionFiles: sessionOutputs,
    truncated,
    sourcesDegraded: aggregatedDegraded,
    traceIdsByFingerprint: Object.fromEntries([...traceMap.entries()].map(([fp, list]) => [fp, list.map((item) => item.traceId)])),
  };
}
