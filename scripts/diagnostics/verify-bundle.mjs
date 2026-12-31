// Diagnostics bundle schema v1 verifier (read-only; never writes/executes bundle content).
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUNDLE_EXCLUDED, DIAGNOSTICS_SCHEMA_VERSION, ERROR_TEMPLATE_TOKENS, EVENT_ATTRS, EVENT_FIELDS, EVENT_KINDS,
  EVENT_LEVELS, SUMMARY_MAX_BYTES, SUMMARY_MAX_PROBLEMS, MANIFEST_MAX_BYTES, ERRORS_MAX_ROWS, ERRORS_MAX_BYTES,
  EVENTS_MAX_ROWS, EVENTS_MAX_BYTES, EVENT_LINE_MAX_BYTES, SESSION_FOLD_TOKENS, SESSION_ID_RE, ID_RE,
  ERROR_CODE_RE, PROBLEM_CODE_RE, FINGERPRINT_RE, isValidSessionId,
} from '../../apps/desktop/shared/diagnostics/schema.mjs';
import { findPrivacyViolations } from '../../apps/desktop/shared/diagnostics/privacy-rules.mjs';
import { readBundleZip } from './bundle-reader.mjs';

export class BundleVerifyError extends Error {
  constructor(message) { super(message); this.name = 'BundleVerifyError'; }
}

const REQUIRED = ['manifest.json', 'summary.md', 'events.jsonl', 'errors.jsonl', 'diagnostics.json', 'environment.txt', 'README.txt'];
const FIXED_STRUCTURAL_FILES = new Set(['manifest.json', 'summary.md', 'events.jsonl', 'errors.jsonl', 'diagnostics.json', 'environment.txt', 'README.txt', 'README', 'sessions/']);
const VALID_EVENT_FIELDS = new Set(EVENT_FIELDS);
const VALID_ATTRS = new Set(EVENT_ATTRS);
const VALID_TOKENS = new Set([...ERROR_TEMPLATE_TOKENS, ...SESSION_FOLD_TOKENS]);

function fail(message) { throw new BundleVerifyError(message); }
function isRecord(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }
function assertBytes(value, max, label) { if (value.length > max) fail(`${label} exceeds ${max} bytes`); }

function checkTokens(text, label) {
  const tokens = String(text).match(/<[A-Z][A-Z_]*>/g) ?? [];
  for (const token of tokens) {
    if (!VALID_TOKENS.has(token)) fail(`${label} contains unknown token`);
  }
}

function maskStructuralNames(text) {
  let out = String(text);
  for (const name of FIXED_STRUCTURAL_FILES) out = out.split(name).join('<STRUCTURAL>');
  out = out.replace(/sessions\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}\.jsonl/g, '<STRUCTURAL>');
  out = out.replace(/`[^`]*verify-bundle\.mjs[^`]*`/g, '<STRUCTURAL>');
  return out;
}

function checkPrivacy(text, domain, keepFileNames, label) {
  const masked = maskStructuralNames(text);
  const violations = findPrivacyViolations(masked, { domain, keepFileNames });
  if (violations.length > 0) fail(`${label} failed privacy verification (${violations.map((v) => v.rule).join(',')})`);
}

function validateEventLine(line, index, window) {
  if (Buffer.byteLength(line, 'utf8') > EVENT_LINE_MAX_BYTES) fail(`events.jsonl line ${index} too large`);
  let event;
  try { event = JSON.parse(line); } catch { fail(`events.jsonl line ${index} invalid JSON`); }
  if (!isRecord(event)) fail(`events.jsonl line ${index} not an object`);
  if (event.v !== 1) fail(`events.jsonl line ${index} invalid v`);
  if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) fail(`events.jsonl line ${index} invalid ts`);
  if (!EVENT_KINDS.includes(event.kind)) fail(`events.jsonl line ${index} invalid kind`);
  if (!EVENT_LEVELS.includes(event.level)) fail(`events.jsonl line ${index} invalid level`);
  if (typeof event.component !== 'string' || !/^[a-z0-9-]{1,64}$/.test(event.component)) fail(`events.jsonl line ${index} invalid component`);
  if (typeof event.event !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(event.event)) fail(`events.jsonl line ${index} invalid event`);
  for (const key of Object.keys(event)) {
    if (!VALID_EVENT_FIELDS.has(key)) fail(`events.jsonl line ${index} has disallowed field ${key}`);
  }
  if ('msg' in event || 'ctx' in event) fail(`events.jsonl line ${index} must not contain msg/ctx`);
  for (const key of ['traceId', 'sessionId', 'profileId', 'agentId', 'taskId', 'actionId', 'requestId']) {
    if (event[key] !== undefined && (typeof event[key] !== 'string' || !ID_RE.test(event[key]))) fail(`events.jsonl line ${index} invalid ${key}`);
  }
  if (event.phase !== undefined && (typeof event.phase !== 'string' || !/^[A-Za-z0-9_.:-]{1,32}$/.test(event.phase))) fail(`events.jsonl line ${index} invalid phase`);
  if (event.outcome !== undefined && !['ok', 'fail', 'blocked', 'canceled', 'truncated', 'unknown'].includes(event.outcome)) fail(`events.jsonl line ${index} invalid outcome`);
  if (event.errorCode !== undefined && !ERROR_CODE_RE.test(String(event.errorCode))) fail(`events.jsonl line ${index} invalid errorCode`);
  if (event.problemCode !== undefined && !PROBLEM_CODE_RE.test(String(event.problemCode))) fail(`events.jsonl line ${index} invalid problemCode`);
  if (event.fingerprint !== undefined && !FINGERPRINT_RE.test(String(event.fingerprint))) fail(`events.jsonl line ${index} invalid fingerprint`);
  if (event.durationMs !== undefined && (typeof event.durationMs !== 'number' || !Number.isFinite(event.durationMs) || event.durationMs < 0)) fail(`events.jsonl line ${index} invalid durationMs`);
  if (event.count !== undefined && (typeof event.count !== 'number' || !Number.isFinite(event.count) || event.count < 0)) fail(`events.jsonl line ${index} invalid count`);
  if (event.attrs !== undefined) {
    if (!isRecord(event.attrs)) fail(`events.jsonl line ${index} invalid attrs`);
    for (const [key, value] of Object.entries(event.attrs)) {
      if (!VALID_ATTRS.has(key)) fail(`events.jsonl line ${index} unknown attr`);
      const ok = typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        || (typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\r\n\u0000-\u001f]/.test(value)
          && (key === 'payloadHash' ? /^[0-9a-f]{64}$/.test(value) : /^[A-Za-z0-9_.:/-]{1,128}$/.test(value)));
      if (!ok) fail(`events.jsonl line ${index} invalid attr value`);
    }
  }
  // Events must be within the manifest window.
  if (event.ts < window.from || event.ts > window.to) fail(`events.jsonl line ${index} outside window`);
}

function validateErrorsLine(line, index) {
  let row;
  try { row = JSON.parse(line); } catch { fail(`errors.jsonl line ${index} invalid JSON`); }
  if (!isRecord(row)) fail(`errors.jsonl line ${index} not object`);
  if (row.v !== 1) fail(`errors.jsonl line ${index} invalid v`);
  const allowed = new Set(['v', 'fingerprint', 'problemCode', 'component', 'errorCode', 'messageTemplate', 'occurrences', 'occurrenceBasis', 'firstSeen', 'lastSeen', 'lastTraceId']);
  for (const key of Object.keys(row)) if (!allowed.has(key)) fail(`errors.jsonl line ${index} disallowed field ${key}`);
  if (typeof row.fingerprint !== 'string' || !FINGERPRINT_RE.test(row.fingerprint)) fail(`errors.jsonl line ${index} invalid fingerprint`);
  if (!PROBLEM_CODE_RE.test(String(row.problemCode))) fail(`errors.jsonl line ${index} invalid problemCode`);
  if (typeof row.component !== 'string' || !/^[a-z0-9-]{1,64}$/.test(row.component)) fail(`errors.jsonl line ${index} invalid component`);
  if (!ERROR_CODE_RE.test(String(row.errorCode))) fail(`errors.jsonl line ${index} invalid errorCode`);
  if (typeof row.messageTemplate !== 'string' || row.messageTemplate.length > 512) fail(`errors.jsonl line ${index} invalid messageTemplate`);
  checkTokens(row.messageTemplate, `errors.jsonl line ${index}`);
  if (!Number.isFinite(row.occurrences) || row.occurrences < 1) fail(`errors.jsonl line ${index} invalid occurrences`);
  if (row.occurrenceBasis !== 'error-store-30d') fail(`errors.jsonl line ${index} invalid occurrenceBasis`);
  if (!Number.isFinite(row.firstSeen) || !Number.isFinite(row.lastSeen)) fail(`errors.jsonl line ${index} invalid times`);
  if (row.lastTraceId !== undefined && (typeof row.lastTraceId !== 'string' || !ID_RE.test(row.lastTraceId))) fail(`errors.jsonl line ${index} invalid lastTraceId`);
}

function validateSummary(summaryText, manifest) {
  assertBytes(Buffer.from(summaryText, 'utf8'), SUMMARY_MAX_BYTES, 'summary.md');
  const lines = summaryText.split('\n');
  if (lines[0] !== '# Sparkii Diagnostics Summary') fail('summary.md invalid header');
  const listed = lines.filter((line) => /^- E-(?:[0-9A-F]{12}|[0-9A-F]{16}) /.test(line));
  if (listed.length > SUMMARY_MAX_PROBLEMS) fail('summary.md too many problems');
  const omittedExpected = manifest.truncated?.summaryProblemsOmitted;
  if (!Number.isInteger(omittedExpected) || omittedExpected < 0) fail('manifest summaryProblemsOmitted invalid');
  const omittedActual = Math.max(0, Number(manifest.counts?.problems ?? 0) - listed.length);
  if (omittedActual !== omittedExpected) fail('summaryProblemsOmitted mismatch');
  const omittedLines = lines.filter((line) => /^\.\.\. \d+ more problems not listed; see manifest\.json \/ errors\.jsonl$/.test(line));
  if (omittedExpected === 0) {
    if (omittedLines.length !== 0) fail('summary.md must not include omitted line when omitted=0');
  } else {
    if (omittedLines.length !== 1 || !omittedLines[0].startsWith(`... ${omittedExpected} more problems`)) fail('summary.md omitted line mismatch');
  }
  if (!summaryText.includes('## Notice') || !summaryText.includes('本诊断包未加密')) fail('summary.md missing notice');
}

export async function verifyBundle(zipPath, opts = {}) {
  const { entries, warnings } = await readBundleZip(zipPath, { allowUnknown: opts.allowUnknown === true });
  for (const required of REQUIRED) if (!entries.has(required)) fail(`missing required file: ${required}`);
  const manifestBuf = entries.get('manifest.json');
  assertBytes(manifestBuf, MANIFEST_MAX_BYTES, 'manifest.json');
  let manifest;
  try { manifest = JSON.parse(manifestBuf.toString('utf8')); } catch { fail('manifest.json invalid JSON'); }
  if (!isRecord(manifest)) fail('manifest.json not object');
  if (typeof manifest.schemaVersion !== 'string') fail('manifest schemaVersion missing');
  const [major, minor] = manifest.schemaVersion.split('.').map(Number);
  if (!Number.isInteger(major) || major !== 1) fail('unsupported schema major version');
  if (!Number.isInteger(minor)) fail('invalid schema minor version');
  if (typeof manifest.bundleId !== 'string' || !manifest.bundleId) fail('manifest bundleId missing');
  if (!Number.isFinite(manifest.generatedAt)) fail('manifest generatedAt invalid');
  if (!isRecord(manifest.app) || !isRecord(manifest.window) || !isRecord(manifest.scope) || !isRecord(manifest.counts) || !isRecord(manifest.truncated)) fail('manifest fields missing');
  if (typeof manifest.window.from !== 'number' || typeof manifest.window.to !== 'number' || manifest.window.to < manifest.window.from) fail('manifest window invalid');
  if (!Array.isArray(manifest.files) || !Array.isArray(manifest.problems) || !Array.isArray(manifest.sourcesDegraded) || !Array.isArray(manifest.excluded)) fail('manifest arrays invalid');
  if (manifest.redaction?.verified !== true) fail('manifest redaction.verified must be true');
  if ((manifest.redaction?.tokens ?? []).some((token) => token === '<TS>')) fail('manifest contains invalid <TS> token');
  for (const key of BUNDLE_EXCLUDED) if (!manifest.excluded.includes(key)) fail('manifest excluded list incomplete');

  for (const [path, data] of entries) {
    if (path === 'manifest.json') continue;
    const meta = manifest.files.find((item) => item && item.path === path);
    if (!meta) fail(`manifest.files missing ${path}`);
    if (meta.bytes !== data.length) fail(`file bytes mismatch: ${path}`);
    if (meta.sha256 !== sha256(data)) fail(`file sha256 mismatch: ${path}`);
  }
  for (const meta of manifest.files) {
    if (!isRecord(meta) || typeof meta.path !== 'string' || !entries.has(meta.path)) fail('manifest.files lists missing file');
  }
  if (manifest.files.length !== entries.size - 1) fail('manifest.files count mismatch');

  // events.jsonl
  const eventsBuf = entries.get('events.jsonl');
  assertBytes(eventsBuf, EVENTS_MAX_BYTES, 'events.jsonl');
  const eventLines = eventsBuf.toString('utf8').split('\n').filter((line) => line.length > 0);
  if (eventLines.length > EVENTS_MAX_ROWS) fail('events.jsonl too many rows');
  eventLines.forEach((line, index) => validateEventLine(line, index + 1, manifest.window));
  if (manifest.counts.events !== eventLines.length) fail('manifest events count mismatch');
  if (manifest.truncated.events !== (manifest.truncated.events === true)) fail('manifest truncated.events invalid');

  // errors.jsonl
  const errorsBuf = entries.get('errors.jsonl');
  assertBytes(errorsBuf, ERRORS_MAX_BYTES, 'errors.jsonl');
  const errorLines = errorsBuf.toString('utf8').split('\n').filter((line) => line.length > 0);
  if (errorLines.length > ERRORS_MAX_ROWS) fail('errors.jsonl too many rows');
  errorLines.forEach((line, index) => validateErrorsLine(line, index + 1));
  if (manifest.problems.length > errorLines.length) fail('manifest problems exceed errors rows');
  for (const problem of manifest.problems) {
    if (!isRecord(problem) || !PROBLEM_CODE_RE.test(String(problem.problemCode)) || !FINGERPRINT_RE.test(String(problem.fingerprint))) fail('manifest problem invalid');
    if (problem.occurrenceBasis !== 'error-store-30d') fail('manifest problem occurrenceBasis invalid');
    if (!Array.isArray(problem.traceIds) || problem.traceIds.length > 5 || problem.traceIds.some((id) => !ID_RE.test(String(id)))) fail('manifest problem traceIds invalid');
  }
  if (manifest.truncated.manifestProblemsOmitted !== Math.max(0, errorLines.length - manifest.problems.length)) {
    fail('manifest manifestProblemsOmitted mismatch');
  }

  // summary / diagnostics / environment / README
  validateSummary(entries.get('summary.md').toString('utf8'), manifest);
  const diagnosticsBuf = entries.get('diagnostics.json');
  assertBytes(diagnosticsBuf, 256 * 1024, 'diagnostics.json');
  let diagnostics;
  try { diagnostics = JSON.parse(diagnosticsBuf.toString('utf8')); } catch { fail('diagnostics.json invalid JSON'); }
  if (!isRecord(diagnostics)) fail('diagnostics.json not object');
  assertBytes(entries.get('environment.txt'), 16 * 1024, 'environment.txt');
  assertBytes(entries.get('README.txt'), 8 * 1024, 'README.txt');
  if (/Node 22 .*零依赖|Node22 零依赖/.test(entries.get('README.txt').toString('utf8'))) fail('README must not claim Node 22 zero deps');

  // Sessions entries
  const keepFileNames = manifest.scope?.keepFileNames === true;
  const includeSessions = manifest.scope?.includeSessions === true;
  const sessionPaths = [...entries.keys()].filter((path) => path.startsWith('sessions/')).sort();
  if (sessionPaths.length > 5) fail('too many session files');
  if (!includeSessions && sessionPaths.length > 0) fail('sessions included while includeSessions=false');
  const sessionProps = new Set(manifest.scope?.sessionIds ?? []);
  for (const path of sessionPaths) {
    const sessionId = path.slice('sessions/'.length, -'.jsonl'.length);
    if (!SESSION_ID_RE.test(sessionId) || !isValidSessionId(sessionId)) fail('invalid sessionId in bundle path');
    if (includeSessions && Array.isArray(manifest.scope?.sessionIds) && !sessionProps.has(sessionId)) fail('session not declared in scope');
    const buf = entries.get(path);
    assertBytes(buf, 32 * 1024 * 1024, path);
    for (const line of buf.toString('utf8').split('\n').filter(Boolean)) {
      let rec;
      try { rec = JSON.parse(line); } catch { fail(`${path} invalid JSONL`); }
      if (!isRecord(rec) || rec.v !== 1 || rec.sessionId !== sessionId || !['user', 'assistant'].includes(rec.role) || typeof rec.text !== 'string') {
        fail(`${path} invalid session row`);
      }
    }
  }

  // Privacy scans by semantic domain; structural fixed schema names are masked first.
  checkPrivacy(manifestBuf.toString('utf8'), 'data', false, 'manifest.json');
  checkPrivacy(entries.get('summary.md').toString('utf8'), 'data', false, 'summary.md');
  checkPrivacy(eventsBuf.toString('utf8'), 'data', false, 'events.jsonl');
  checkPrivacy(errorsBuf.toString('utf8'), 'data', false, 'errors.jsonl');
  checkPrivacy(diagnosticsBuf.toString('utf8'), 'data', false, 'diagnostics.json');
  checkPrivacy(entries.get('environment.txt').toString('utf8'), 'data', false, 'environment.txt');
  checkPrivacy(entries.get('README.txt').toString('utf8'), 'data', false, 'README.txt');
  for (const path of sessionPaths) {
    checkPrivacy(entries.get(path).toString('utf8'), 'sessions', keepFileNames, path);
  }
  // Token checks on templates/summary/manifest token lists.
  for (const line of errorLines) {
    const rec = JSON.parse(line);
    checkTokens(rec.messageTemplate, 'errors.jsonl template');
  }
  return { ok: true, manifest, warnings };
}

const isMain = (() => {
  try { return process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) {
  const args = process.argv.slice(2);
  const allowUnknown = args.includes('--allow-unknown');
  const positional = args.filter((arg) => !arg.startsWith('--'));
  if (!positional[0]) {
    console.error('usage: node scripts/diagnostics/verify-bundle.mjs <bundle.zip> [--allow-unknown]');
    process.exit(1);
  }
  try {
    const result = await verifyBundle(positional[0], { allowUnknown });
    for (const warning of result.warnings) console.error(`WARNING: ${warning}`);
    console.log(`VERIFY_OK ${positional[0]}`);
  } catch (error) {
    console.error(`VERIFY_FAILED: ${error instanceof Error ? error.message : 'invalid bundle'}`);
    process.exit(1);
  }
}
