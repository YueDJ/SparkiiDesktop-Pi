import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {
  appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, rmSync, writeFileSync, writeSync, type BigIntStats,
} from 'node:fs';
import { open, readFile as readFileAsync, rm as rmAsync, type FileHandle } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PrivacyRedactions, type PrivacyRefreshResult } from './privacy-redactions.js';
import {
  containsAcrossRecordsWithSnapshot,
  containsWithSnapshot,
  fingerprintText,
  redactWithSnapshot,
  registerTexts,
  registryFingerprintParts,
  snapshotFromParts,
  type RedactionPattern,
  type RedactionSnapshot,
} from '@sparkii/approval';
import {
  finalizeScrubGeneration,
  privacyJournalCorruptError,
  privacyPendingUnknownError,
  quarantineResidualFiles,
  scrubPaths,
  sessionIdHashForms,
  sessionIdMatchesSnapshotHashes,
  updatePendingFreezeCount,
  withPendingGeneration,
  writePendingSequence,
  writeScrubState,
  yieldToMain,
  type PendingData,
  type ScrubInspection,
} from '@sparkii/approval';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LoggerWriteErrorOp = 'append' | 'rotate' | 'scrub';

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const SCHEMA_KEYS = new Set([
  'ts', 'level', 'msg', 'ctx',
  'sessionId', 'profileId', 'agentId', 'taskId', 'actionId', 'requestId',
]);
const PROMPT_MARKER = 'memory prompt block appended to saddle';
const ACTIVE_FILE = 'sparkii.log.jsonl';
const HISTORICAL_RE = /^sparkii\.log\.(\d+)\.jsonl$/;
const LEGACY_RE = /^sparkii\.log\.([1-4])$/;

const afterPaintQueue: Array<() => void> = [];
let firstPaintReached = false;
let firstPaintFallback: ReturnType<typeof setTimeout> | null = null;

export function markFirstPaint(): void {
  if (firstPaintReached) return;
  firstPaintReached = true;
  if (firstPaintFallback) {
    clearTimeout(firstPaintFallback);
    firstPaintFallback = null;
  }
  const tasks = afterPaintQueue.splice(0);
  if (!tasks.length) return;
  setImmediate(() => {
    for (const task of tasks) {
      try { task(); } catch { /* scheduled cleanup failures are reported by the task itself */ }
    }
  });
}

function enqueueAfterFirstPaint(task: () => void): void {
  if (firstPaintReached) {
    setImmediate(() => { try { task(); } catch { /* reported by task */ } });
    return;
  }
  afterPaintQueue.push(task);
  if (!firstPaintFallback) {
    const electronMain = Boolean((process as unknown as { versions?: { electron?: string } }).versions?.electron);
    firstPaintFallback = setTimeout(() => {
      firstPaintFallback = null;
      markFirstPaint();
    }, electronMain ? 60_000 : 0);
    firstPaintFallback.unref?.();
  }
}

export const MAX_LOG_BYTES = 16 * 1024 * 1024;
export const MAX_LOG_SEGMENTS = 5;
export const MAX_EXPORT_BYTES = 4 * 1024 * 1024;

function physicalLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

function lstatOptional(file: string): BigIntStats | undefined {
  try { return lstatSync(file, { bigint: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function safeWriteError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(String(error));
}

function catCategoryError(code: string): Error & { code: string } {
  const error = new Error(code) as Error & { code: string };
  error.code = code;
  return error;
}

function snapshotPartsEqual(a: RedactionSnapshot, b: RedactionSnapshot): boolean {
  return registryFingerprintParts(a.patterns, a.characters, a.physicalNewline)
    === registryFingerprintParts(b.patterns, b.characters, b.physicalNewline);
}

export class Logger {
  level: LogLevel = 'info';
  consoleEcho: boolean;
  onWriteError?: (op: LoggerWriteErrorOp, error: unknown) => void;
  maxExportBytes = MAX_EXPORT_BYTES;
  private readonly dir: string;
  private readonly redactions: PrivacyRedactions;
  private readonly scrubBase: string;
  private readonly paths: ReturnType<typeof scrubPaths>;
  private legacyMigrated = false;
  private pendingScrubPromise: Promise<void> | null = null;
  private backgroundRequestedRemovePrompt = false;
  private memoryCleanupScheduled = false;
  private readonly frozenGenerations = new Set<number>();
  private reportedMaskedKey = '';
  private readonly reportedScrubKeys = new Set<string>();
  private activeFd: number | null = null;
  private activeFdPath = '';
  private activeFdIdentity = '';
  private dirEnsured = false;

  constructor(dir: string, consoleEcho = true, opts?: { onWriteError?: (op: LoggerWriteErrorOp, error: unknown) => void; maxExportBytes?: number }) {
    this.dir = dir;
    this.consoleEcho = consoleEcho;
    this.onWriteError = opts?.onWriteError;
    if (opts?.maxExportBytes !== undefined) this.maxExportBytes = opts.maxExportBytes;
    this.scrubBase = join(dir, '.scrub');
    this.paths = scrubPaths(this.scrubBase);
    this.redactions = new PrivacyRedactions(join(dir, 'privacy-redactions.json'), {
      scrubBase: this.scrubBase,
      onWarning: (error) => this.reportScrubOnce(error.code ?? 'privacy_scrub_warning', catCategoryError(error.code ?? 'privacy_scrub_warning')),
    });
  }

  // ── 段模型 ──────────────────────────────────────────────────────────────

  private file(): string { return join(this.dir, ACTIVE_FILE); }

  private resetActiveFd(): void {
    if (this.activeFd !== null) {
      try { closeSync(this.activeFd); } catch { /* best effort */ }
      this.activeFd = null;
      this.activeFdPath = '';
      this.activeFdIdentity = '';
    }
  }

  private ensureDir(): void {
    if (this.dirEnsured) return;
    mkdirSync(this.dir, { recursive: true });
    this.dirEnsured = true;
  }

  private appendLineSync(line: string, info?: BigIntStats): void {
    this.ensureDir();
    const active = this.file();
    const currentInfo = info ?? lstatOptional(active);
    if (currentInfo && !currentInfo.isFile()) {
      appendFileSync(active, `${line}\n`, 'utf8');
      return;
    }
    const identity = currentInfo ? `${currentInfo.dev}:${currentInfo.ino}` : '';
    if (this.activeFd === null || this.activeFdPath !== active || (identity && this.activeFdIdentity !== identity)) {
      this.resetActiveFd();
      this.activeFd = openSync(active, 'a', 0o600);
      const fdInfo = fstatSync(this.activeFd, { bigint: true });
      this.activeFdIdentity = `${fdInfo.dev}:${fdInfo.ino}`;
      this.activeFdPath = active;
    }
    writeSync(this.activeFd, `${line}\n`);
  }

  private historicalPath(seq: number): string { return join(this.dir, `sparkii.log.${seq}.jsonl`); }

  private migrateLegacySegments(): void {
    if (this.legacyMigrated) return;
    this.legacyMigrated = true;
    let entries: string[];
    try { entries = readdirSync(this.dir); } catch { return; }
    const existingSeqs = entries
      .map((entry) => HISTORICAL_RE.exec(entry)?.[1])
      .filter((seq): seq is string => Boolean(seq))
      .map((seq) => Number(seq));
    let nextSeq = (existingSeqs.length ? Math.max(...existingSeqs) : 0) + 1;
    const legacy = entries
      .map((entry) => ({ entry, match: LEGACY_RE.exec(entry) }))
      .filter((item): item is { entry: string; match: RegExpExecArray } => Boolean(item.match))
      .sort((a, b) => Number(b.match[1]) - Number(a.match[1])); // .4 oldest -> .1 newest
    for (const { entry, match } of legacy) {
      const n = Number(match[1]);
      const targetSeq = 5 - n;
      const source = join(this.dir, entry);
      const target = this.historicalPath(targetSeq);
      try {
        if (existsSync(target)) {
          renameSync(source, this.historicalPath(nextSeq));
          nextSeq += 1;
        } else {
          renameSync(source, target);
        }
      } catch { /* migration failure leaves legacy file; listLogFiles still includes named historical */ }
    }
    const freezeEntries = entries
      .map((entry) => ({ entry, match: /^sparkii\.log\.freeze-(\d+)\.jsonl$/.exec(entry) }))
      .filter((item): item is { entry: string; match: RegExpExecArray } => Boolean(item.match))
      .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
    for (const { entry } of freezeEntries) {
      try {
        renameSync(join(this.dir, entry), this.historicalPath(nextSeq));
        nextSeq += 1;
      } catch { /* keep original if migration fails */ }
    }
  }

  listLogFiles(): Array<{ path: string; seq: number; kind: 'active' | 'historical' }> {
    this.migrateLegacySegments();
    let entries: string[];
    try { entries = readdirSync(this.dir); } catch { entries = []; }
    const historical: Array<{ path: string; seq: number; kind: 'historical' }> = [];
    for (const entry of entries) {
      const match = HISTORICAL_RE.exec(entry);
      if (!match) continue;
      const file = join(this.dir, entry);
      try {
        const info = lstatSync(file);
        if (!info.isFile() && !info.isSymbolicLink()) continue;
      } catch { continue; }
      historical.push({ path: file, seq: Number(match[1]), kind: 'historical' });
    }
    historical.sort((a, b) => a.seq - b.seq);
    const activePath = this.file();
    const activeInfo = lstatOptional(activePath);
    const active: Array<{ path: string; seq: number; kind: 'active' }> = activeInfo
      ? [{ path: activePath, seq: (historical.at(-1)?.seq ?? 0) + 1, kind: 'active' }]
      : [];
    return [...historical, ...active];
  }

  private nextHistoricalSeq(): number {
    const files = this.listLogFiles().filter((segment) => segment.kind === 'historical');
    return (files.reduce((max, segment) => Math.max(max, segment.seq), 0)) + 1;
  }

  // ── 脱敏核心与快照（批量一次 refresh，内部不再 refresh）──────────────────

  private reportWriteError(op: LoggerWriteErrorOp, error: unknown): void {
    try { this.onWriteError?.(op, error); } catch { /* error sink must not break logging */ }
  }

  private reportScrubOnce(key: string, error: unknown): void {
    if (!this.onWriteError) return;
    if (this.reportedScrubKeys.has(key)) return;
    this.reportedScrubKeys.add(key);
    this.reportWriteError('scrub', error);
  }

  private getRefresh(): PrivacyRefreshResult {
    const refresh = this.redactions.refreshResult();
    if (refresh.pendingUnknown) this.reportScrubOnce('PRIVACY_PENDING_UNKNOWN', privacyPendingUnknownError());
    else if (refresh.journalCorrupt) this.reportScrubOnce('PRIVACY_SCRUB_JOURNAL_CORRUPT', privacyJournalCorruptError());
    return refresh;
  }

  private currentSnapshot(): RedactionSnapshot {
    const refresh = this.getRefresh();
    if (refresh.pendingUnknown) throw privacyPendingUnknownError();
    return refresh.snapshot;
  }

  private containsRegisteredSecret(text: string, snapshot: RedactionSnapshot): boolean {
    return containsWithSnapshot(snapshot, text);
  }

  private containsRegisteredValue(value: unknown, snapshot: RedactionSnapshot): boolean {
    if (typeof value === 'string') return this.containsRegisteredSecret(value, snapshot);
    if (Array.isArray(value)) return value.some((item) => this.containsRegisteredValue(item, snapshot));
    if (value !== null && typeof value === 'object') {
      return Object.entries(value).some(([key, item]) =>
        (!SCHEMA_KEYS.has(key) && this.containsRegisteredSecret(key, snapshot))
        || this.containsRegisteredValue(item, snapshot));
    }
    return false;
  }

  private serializeVerified(value: unknown, snapshot: RedactionSnapshot): string {
    return this.containsRegisteredValue(value, snapshot) ? this.malformedPlaceholder(snapshot) : JSON.stringify(value);
  }

  private malformedLineContainsPhysicalSecret(line: string, snapshot: RedactionSnapshot): boolean {
    return snapshot.physicalNewline && !line.trimStart().startsWith('{');
  }

  private verifiedOutput(text: string, snapshot: RedactionSnapshot): string {
    return this.containsRegisteredSecret(text, snapshot) ? this.malformedPlaceholder(snapshot) : text;
  }

  private scrubCredentials(text: string, snapshot: RedactionSnapshot): string {
    const marker = snapshot.marker;
    return text
      .replace(/sk-spk-[A-Za-z0-9_-]+/g, marker)
      .replace(/spk_[A-Za-z0-9_-]+/g, marker)
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, (_match, prefix: string) => `${prefix}${marker}`);
  }

  private redactText(text: string, snapshot: RedactionSnapshot): string {
    return redactWithSnapshot(snapshot, this.scrubCredentials(text, snapshot), snapshot.marker);
  }

  private redactValue(value: unknown, snapshot: RedactionSnapshot): unknown {
    if (typeof value === 'string') return this.redactText(value, snapshot);
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item, snapshot));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.redactValue(item, snapshot)]));
    }
    return value;
  }

  private malformedPlaceholder(snapshot?: RedactionSnapshot): string {
    if (!snapshot) return JSON.stringify({ level: 'error', msg: '[redacted]', ctx: {} });
    const marker = snapshot.marker;
    const level = (['error', 'warn', 'info', 'debug'] as const)
      .find((candidate) => !this.containsRegisteredSecret(candidate, snapshot)) ?? marker;
    return JSON.stringify({ level, msg: marker, ctx: {} });
  }

  private redactMalformedLine(line: string, snapshot: RedactionSnapshot): string {
    if (snapshot.patterns.length === 0) return line;
    let output = '';
    let offset = 0;
    let index = 0;
    while (index < line.length) {
      const quote = line.indexOf('"', index);
      if (quote < 0) break;
      const prefix = line.slice(offset, quote);
      if (prefix.includes('\\')) return this.malformedPlaceholder(snapshot);
      output += this.redactText(prefix, snapshot);
      let end = quote + 1;
      while (end < line.length) {
        if (line[end] === '\\') { end += 2; continue; }
        if (line[end] === '"') break;
        end += 1;
      }
      if (end >= line.length) return this.malformedPlaceholder(snapshot);
      const token = line.slice(quote, end + 1);
      let decoded: unknown;
      try { decoded = JSON.parse(token); } catch { return this.malformedPlaceholder(snapshot); }
      if (typeof decoded !== 'string') return this.malformedPlaceholder(snapshot);
      if (/^\s*:/.test(line.slice(end + 1))) {
        const schemaKey = SCHEMA_KEYS.has(decoded);
        if (!schemaKey && this.containsRegisteredSecret(decoded, snapshot)) return this.malformedPlaceholder(snapshot);
        output += token;
      } else {
        output += JSON.stringify(this.redactText(decoded, snapshot));
      }
      offset = end + 1;
      index = offset;
    }
    const suffix = line.slice(offset);
    if (suffix.includes('\\')) return this.malformedPlaceholder(snapshot);
    return output + this.redactText(suffix, snapshot);
  }

  private redactLine(line: string, snapshot: RedactionSnapshot): string {
    if (!line) return line;
    try {
      return this.serializeVerified(this.redactValue(JSON.parse(line), snapshot), snapshot);
    } catch {
      if (this.malformedLineContainsPhysicalSecret(line, snapshot)) return this.malformedPlaceholder(snapshot);
      return this.verifiedOutput(this.redactMalformedLine(line, snapshot), snapshot);
    }
  }

  redactLines(lines: string[]): string[] {
    const snapshot = this.currentSnapshot();
    return lines.map((line) => this.redactLine(line, snapshot));
  }

  private outputPreservesSecret(text: string, snapshot: RedactionSnapshot): boolean {
    if (snapshot.physicalNewline && containsAcrossRecordsWithSnapshot(snapshot, text)) return true;
    return physicalLines(text).some((line) => {
      if (!line) return false;
      try { return this.containsRegisteredValue(JSON.parse(line), snapshot); } catch { return this.containsRegisteredSecret(line, snapshot); }
    });
  }

  private rewrite(lines: string[], target = this.file(), snapshot?: RedactionSnapshot): void {
    const ctx = snapshot ?? this.currentSnapshot();
    const output = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    if (this.outputPreservesSecret(output, ctx)) throw new Error('log redaction verification failed');
    this.ensureDir();
    if (target === this.file()) this.resetActiveFd();
    const temp = join(this.dir, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, output, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      renameSync(temp, target);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }

  // ── 段内容变换与同步回填 ────────────────────────────────────────────────

  private transformLines(
    text: string,
    snapshot: RedactionSnapshot,
    options: { sessionIdHashes?: Set<string>; removePrompt?: boolean },
  ): string[] {
    const lines = physicalLines(text);
    const output: string[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      if (options.removePrompt) {
        try {
          const parsed = JSON.parse(line) as { msg?: unknown };
          if (parsed.msg === PROMPT_MARKER) continue;
        } catch { /* malformed history is kept (only redacted) */ }
      }
      if (options.sessionIdHashes && options.sessionIdHashes.size > 0) {
        try {
          const parsed = JSON.parse(line) as { ctx?: { sessionId?: unknown } };
          const rawSession = parsed.ctx?.sessionId;
          if (typeof rawSession === 'string'
            && sessionIdMatchesSnapshotHashes(rawSession, options.sessionIdHashes, snapshot)) {
            continue;
          }
        } catch { /* malformed lines are not session-deleted */ }
      }
      output.push(this.redactLine(line, snapshot));
    }
    return output;
  }

  private transformSegmentText(
    text: string,
    snapshot: RedactionSnapshot,
    options: { sessionIdHashes?: Set<string>; removePrompt?: boolean },
  ): string {
    const lines = this.transformLines(text, snapshot, options);
    return lines.length > 0 ? `${lines.join('\n')}\n` : '';
  }

  private applyBackfillSync(
    snapshot: RedactionSnapshot,
    options: { sessionIdHashes?: Set<string>; removePrompt?: boolean } = {},
    segments = this.listLogFiles(),
  ): void {
    for (const segment of segments) {
      let text: string;
      try { text = readFileSync(segment.path, 'utf8'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const transformed = this.transformSegmentText(text, snapshot, options);
      const needsRewrite = transformed !== text || (text.length > 0 && !text.endsWith('\n'));
      if (!needsRewrite) continue;
      const lines = transformed.length > 0 ? transformed.slice(0, -1).split('\n') : [];
      this.rewrite(lines, segment.path, snapshot);
    }
  }

  // ── pending/generation 模型 ─────────────────────────────────────────────

  private pendingFromRefresh(refresh: PrivacyRefreshResult): PendingData | null {
    return refresh.pending;
  }

  private persistRegistryForSnapshot(snapshot: RedactionSnapshot): void {
    this.redactions.persistRegistry(snapshot);
  }

  private targetSnapshotForPending(refresh: PrivacyRefreshResult, pending: PendingData | null, proposed?: RedactionSnapshot): RedactionSnapshot {
    const patterns: RedactionPattern[] = [
      ...refresh.diskSnapshot.patterns,
      ...(pending?.pendingPatterns ?? []),
      ...(proposed?.patterns ?? []),
    ];
    const characters = new Set<string>([
      ...refresh.diskSnapshot.characters,
      ...(pending?.pendingCharacters ?? []),
      ...(proposed?.characters ?? []),
    ]);
    const physicalNewline = Boolean(refresh.diskSnapshot.physicalNewline || pending?.pendingPhysicalNewline || proposed?.physicalNewline);
    return snapshotFromParts(patterns, characters, physicalNewline);
  }

  private ensureRegistryCoversPending(refresh: PrivacyRefreshResult, pending: PendingData | null): RedactionSnapshot {
    const target = this.targetSnapshotForPending(refresh, pending);
    if (!snapshotPartsEqual(target, refresh.diskSnapshot)) {
      this.persistRegistryForSnapshot(target);
    }
    return target;
  }

  private initialFreezeCount(existing: PendingData | null): number {
    const segments = this.listLogFiles().length;
    return Math.max(existing?.freezeCount ?? 0, Math.max(0, segments - MAX_LOG_SEGMENTS));
  }

  private buildPending(
    refresh: PrivacyRefreshResult,
    options: {
      operation: string;
      registration?: RedactionSnapshot;
      sessionIdHashes?: string[];
      forceNew: boolean;
    },
  ): { pending: PendingData | null; generation?: number; created: boolean } {
    const existing = this.pendingFromRefresh(refresh);
    if (!options.forceNew && existing) {
      return { pending: existing, generation: existing.generation, created: false };
    }
    const baseSnapshot = options.registration ?? refresh.snapshot;
    const diskPatternKeys = new Set(refresh.diskSnapshot.patterns.map((pattern) => `${pattern.length}:${pattern.hash}`));
    const deltaPatterns = baseSnapshot.patterns.filter((pattern) => !diskPatternKeys.has(`${pattern.length}:${pattern.hash}`));
    const deltaCharacters = [...baseSnapshot.characters].filter((character) => !refresh.diskSnapshot.characters.has(character));
    const generation = Math.max(
      refresh.inspection.nextGeneration,
      (existing?.generation ?? 0) + 1,
      (refresh.state?.completedGeneration ?? 0) + 1,
    );
    const pending = withPendingGeneration(existing, generation, {
      operation: options.operation,
      patterns: deltaPatterns,
      characters: deltaCharacters,
      physicalNewline: baseSnapshot.physicalNewline,
      sessionIdHashes: options.sessionIdHashes ?? [],
      freezeCount: this.initialFreezeCount(existing),
    });
    writePendingSequence(this.paths, pending, existing);
    this.redactions.setMemoryPending(pending);
    return { pending, generation, created: true };
  }

  private captureLogCheckpoints(): Record<string, { size: number; prefixHash: string }> {
    const result: Record<string, { size: number; prefixHash: string }> = {};
    for (const segment of this.listLogFiles()) {
      let info: BigIntStats;
      try { info = lstatSync(segment.path, { bigint: true }); } catch { continue; }
      if (!info.isFile()) continue;
      const size = Number(info.size);
      const length = Math.min(256, size);
      let prefix = '';
      if (length > 0) {
        let fd: number | null = null;
        try {
          fd = openSync(segment.path, 'r');
          const buffer = Buffer.allocUnsafe(length);
          const bytes = readSync(fd, buffer, 0, length, 0);
          prefix = buffer.subarray(0, bytes).toString('latin1');
        } catch { prefix = ''; } finally {
          if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
        }
      }
      result[basename(segment.path)] = { size, prefixHash: fingerprintText(prefix) };
    }
    return result;
  }

  private finalizeGeneration(generation: number, expectedFingerprint: string): boolean {
    const completed = finalizeScrubGeneration(
      this.scrubBase,
      generation,
      expectedFingerprint,
      () => this.redactions.registryFingerprint() === expectedFingerprint,
      { logCheckpoints: this.captureLogCheckpoints() },
    );
    if (completed) {
      this.redactions.clearMemoryPending(generation);
      this.frozenGenerations.delete(generation);
      const removed = this.pruneToCap();
      if (removed > 0) {
        writeScrubState(this.paths, {
          v: 2,
          completedGeneration: generation,
          registryFingerprint: expectedFingerprint,
          completedAt: Date.now(),
          logCheckpoints: this.captureLogCheckpoints(),
        });
      }
    }
    return completed;
  }

  private recoverPendingSync(refresh: PrivacyRefreshResult, options: { removePrompt?: boolean } = {}): void {
    if (refresh.pendingUnknown) throw privacyPendingUnknownError();
    if (refresh.journalCorrupt) throw privacyJournalCorruptError();
    const migrationNeeded = refresh.registryHasPatterns && !refresh.completionMarkerMatches;
    let pending = refresh.pending;
    let generation: number;
    if (!pending) {
      if (!migrationNeeded) return;
      const created = this.buildPending(refresh, {
        operation: 'migration',
        registration: refresh.diskSnapshot,
        forceNew: true,
      });
      pending = created.pending!;
      generation = created.generation!;
    } else {
      generation = pending.generation;
    }
    const target = this.ensureRegistryCoversPending(refresh, pending);
    const fingerprint = registryFingerprintParts(target.patterns, target.characters, target.physicalNewline);
    const sessionHashes = new Set(pending.sessionIdHashes);
    const removePrompt = options.removePrompt ?? pending.operations.includes('migration');
    try {
      this.applyBackfillSync(target, { sessionIdHashes: sessionHashes, removePrompt });
    } catch (error) {
      this.redactions.setMemoryPending(pending);
      throw error;
    }
    const finalized = this.finalizeGeneration(generation, fingerprint);
    if (!finalized) throw new Error('日志隐私回填期间出现新登记，请重试');
  }

  private confirmCorruptSync(inspection: ScrubInspection, diskSnapshot: RedactionSnapshot, cleanSnapshot: RedactionSnapshot = diskSnapshot): void {
    const sessionHashes = new Set<string>();
    const mergedSnapshot = snapshotFromParts(
      [...diskSnapshot.patterns, ...cleanSnapshot.patterns],
      [...diskSnapshot.characters, ...cleanSnapshot.characters],
      diskSnapshot.physicalNewline || cleanSnapshot.physicalNewline,
    );
    const mergedFingerprint = registryFingerprintParts(mergedSnapshot.patterns, mergedSnapshot.characters, mergedSnapshot.physicalNewline);
    if (!snapshotPartsEqual(mergedSnapshot, diskSnapshot)) this.redactions.persistRegistry(mergedSnapshot);
    this.applyBackfillSync(mergedSnapshot, { sessionIdHashes: sessionHashes, removePrompt: true });
    const completedGeneration = Math.max(
      inspection.state?.completedGeneration ?? 0,
      inspection.marker?.generation ?? 0,
      ...inspection.residuals
        .filter((residual) => residual.parseableWithGeneration && residual.generation !== undefined)
        .map((residual) => residual.generation!),
      0,
    );
    const warnings = [
      '丢失 pending patterns（挂起脱敏模式登记）',
      '丢失 pending session 删除（待删除会话登记）',
    ];
    this.reportScrubOnce('PRIVACY_CORRUPT_RECOVERY_LOST_PENDING', new Error('lost_pending_patterns; lost_pending_sessions'));
    try { console.error(`[logger-private] ${warnings.join('；')}`); } catch { /* best effort */ }
    writeScrubState(this.paths, {
      v: 2,
      completedGeneration,
      registryFingerprint: mergedFingerprint,
      completedAt: Date.now(),
      corruptRecovery: true,
      logCheckpoints: this.captureLogCheckpoints(),
    });
    quarantineResidualFiles(this.paths, inspection.residualFiles, {
      warnings: [
        { type: 'lost_pending_patterns', message: warnings[0]! },
        { type: 'lost_pending_sessions', message: warnings[1]! },
      ],
    });
    this.redactions.clearMemoryPending();
    this.frozenGenerations.clear();
  }

  recoverPendingScrub(opts: { confirmCorrupt?: boolean } = {}): void {
    const refresh = this.getRefresh();
    if (refresh.pendingUnknown || refresh.journalCorrupt) {
      if (opts.confirmCorrupt !== true) {
        throw refresh.pendingUnknown ? privacyPendingUnknownError() : privacyJournalCorruptError();
      }
      this.confirmCorruptSync(refresh.inspection, refresh.diskSnapshot, refresh.snapshot);
      return;
    }
    if (!refresh.pending && !refresh.inspection.pendingFilesExist
      && !(refresh.registryHasPatterns && !refresh.completionMarkerMatches)) {
      return;
    }
    this.recoverPendingSync(refresh, { removePrompt: true });
  }

  // ── 轮转与裁剪 ──────────────────────────────────────────────────────────

  pruneToCap(): number {
    const refresh = this.getRefresh();
    if (refresh.pendingUnknown || refresh.journalCorrupt || refresh.pending
      || refresh.inspection.pendingFilesExist
      || (refresh.registryHasPatterns && !refresh.completionMarkerMatches)) {
      return 0;
    }
    const segments = this.listLogFiles();
    const historical = segments.filter((segment) => segment.kind === 'historical');
    let total = segments.length;
    let removed = 0;
    while (total > MAX_LOG_SEGMENTS && historical.length > 0) {
      const oldest = historical.shift()!;
      try {
        rmSync(oldest.path, { force: true });
        total -= 1;
        removed += 1;
      } catch (error) {
        this.reportWriteError('rotate', safeWriteError(error));
        break;
      }
    }
    return removed;
  }

  private rotateActiveSync(refresh: PrivacyRefreshResult, reason: 'size' | 'freeze'): boolean {
    const active = this.file();
    const activeInfo = lstatOptional(active);
    if (!activeInfo || !activeInfo.isFile() || activeInfo.size === 0n) return false;
    const pendingActive = refresh.pendingUnknown
      || refresh.journalCorrupt
      || Boolean(refresh.pending)
      || refresh.inspection.case === 'B'
      || refresh.inspection.pendingFilesExist
      || (refresh.registryHasPatterns && !refresh.completionMarkerMatches);
    const nextRefresh = refresh;
    let pending = refresh.pending;
    const corrected = pending
      ? Math.max(pending.freezeCount, Math.max(0, this.listLogFiles().length - MAX_LOG_SEGMENTS))
      : 0;
    const seq = this.nextHistoricalSeq();
    const target = this.historicalPath(seq);
    this.resetActiveFd();
    renameSync(active, target);
    try { writeFileSync(active, '', { flag: 'a', mode: 0o600 }); } catch { /* next append creates active */ }
    if (pendingActive && pending && !refresh.journalCorrupt && !refresh.pendingUnknown) {
      const freezeCount = corrected + 1;
      pending = updatePendingFreezeCount(this.paths, pending, freezeCount);
      this.redactions.setMemoryPending(pending);
    }
    if (!pendingActive) {
      const segments = this.listLogFiles();
      const historical = segments.filter((segment) => segment.kind === 'historical');
      let total = segments.length;
      while (total > MAX_LOG_SEGMENTS && historical.length > 0) {
        const oldest = historical.shift()!;
        try { rmSync(oldest.path, { force: true }); total -= 1; } catch (error) {
          this.reportWriteError('rotate', safeWriteError(error));
          break;
        }
      }
    }
    void reason;
    void nextRefresh;
    return true;
  }

  // ── 日志写入 ────────────────────────────────────────────────────────────

  private safeContext(ctx: Record<string, unknown> | undefined): unknown {
    if (ctx === undefined) return undefined;
    try {
      const serialized = JSON.stringify(ctx);
      return serialized === undefined ? { serialization: 'failed' } : JSON.parse(serialized);
    } catch {
      return { serialization: 'failed' };
    }
  }

  private rotateActiveUnmanaged(): boolean {
    const active = this.file();
    const info = lstatOptional(active);
    if (!info || !info.isFile() || info.size === 0n) return false;
    const seq = this.nextHistoricalSeq();
    this.resetActiveFd();
    renameSync(active, this.historicalPath(seq));
    try { writeFileSync(active, '', { flag: 'a', mode: 0o600 }); } catch { /* next append creates active */ }
    return true;
  }

  private writeMaskedPlaceholder(entry: { level: LogLevel; msg: string; ctx?: Record<string, unknown> }, errorKey: string): void {
    const key = errorKey;
    if (this.reportedMaskedKey !== key) {
      this.reportedMaskedKey = key;
      this.reportScrubOnce(key, catCategoryError(key));
    }
    const placeholder = JSON.stringify({ level: 'error', msg: '[redacted]', ctx: {} });
    if (this.consoleEcho) {
      try { console.error('[redacted]'); } catch { /* ignore */ }
    }
    try {
      this.ensureDir();
      const incomingBytes = Buffer.byteLength(`${placeholder}\n`, 'utf8');
      let activeInfo: BigIntStats | undefined = lstatOptional(this.file());
      if (activeInfo && activeInfo.isFile() && activeInfo.size > 0n
        && Number(activeInfo.size) + incomingBytes > MAX_LOG_BYTES) {
        try {
          this.rotateActiveUnmanaged();
          activeInfo = undefined;
        } catch (error) {
          this.reportWriteError('rotate', safeWriteError(error));
        }
      }
      this.appendLineSync(placeholder, activeInfo);
      if (incomingBytes > MAX_LOG_BYTES) {
        try { this.rotateActiveUnmanaged(); } catch (error) {
          this.reportWriteError('rotate', safeWriteError(error));
        }
      }
    } catch (error) {
      this.reportWriteError('append', safeWriteError(error));
    }
    void entry;
  }

  async log(entry: { level: LogLevel; msg: string; ctx?: Record<string, unknown> }): Promise<void> {
    if (LEVEL_RANK[entry.level] < LEVEL_RANK[this.level]) return;
    let refresh: PrivacyRefreshResult;
    try {
      refresh = this.getRefresh();
    } catch {
      this.writeMaskedPlaceholder(entry, 'PRIVACY_REGISTRY_UNAVAILABLE');
      return;
    }
    if (refresh.pendingUnknown) {
      this.writeMaskedPlaceholder(entry, 'PRIVACY_PENDING_UNKNOWN');
      return;
    }
    const snapshot = refresh.snapshot;
    const pendingHashes = new Set(refresh.pending?.sessionIdHashes ?? []);
    const rawSessionId = entry.ctx && typeof entry.ctx.sessionId === 'string' ? entry.ctx.sessionId : undefined;
    if (rawSessionId !== undefined && pendingHashes.size > 0
      && sessionIdMatchesSnapshotHashes(rawSessionId, pendingHashes, snapshot)) {
      return;
    }
    const ctx = this.safeContext(entry.ctx);
    try {
      if (this.consoleEcho) {
        const message = this.verifiedOutput(this.redactText(entry.msg, snapshot), snapshot);
        const context = this.serializeVerified(this.redactValue(ctx ?? '', snapshot), snapshot);
        if (entry.level === 'error') console.error(message, context);
        else if (entry.level === 'warn') console.warn(message, context);
        else console.log(message, context);
      }
    } catch {
      this.writeMaskedPlaceholder(entry, 'PRIVACY_LOG_REDACTION_FAILED');
      return;
    }
    let line: string;
    try {
      line = this.serializeVerified(this.redactValue({ ts: Date.now(), ...entry, ctx }, snapshot), snapshot);
    } catch {
      this.writeMaskedPlaceholder(entry, 'PRIVACY_LOG_REDACTION_FAILED');
      return;
    }
    try {
      this.ensureDir();
      const incomingBytes = Buffer.byteLength(`${line}\n`, 'utf8');
      const active = this.file();
      let activeStat: BigIntStats | undefined;
      try { activeStat = lstatSync(active, { bigint: true }); } catch { activeStat = undefined; }
      if (activeStat && activeStat.isFile() && activeStat.size > 0n && Number(activeStat.size) + incomingBytes > MAX_LOG_BYTES) {
        try {
          this.rotateActiveSync(this.getRefresh(), 'size');
          activeStat = undefined;
        } catch (error) {
          this.reportWriteError('rotate', safeWriteError(error));
        }
      }
      this.appendLineSync(line, activeStat);
      if (incomingBytes > MAX_LOG_BYTES) {
        try { this.rotateActiveSync(this.getRefresh(), 'size'); } catch (error) {
          this.reportWriteError('rotate', safeWriteError(error));
        }
      }
    } catch (error) {
      this.reportWriteError('append', safeWriteError(error));
    }
  }

  // ── 注册/会话/记忆提示清理 ──────────────────────────────────────────────

  registerSecret(texts: string[]): void {
    const values = [...new Set(texts.filter((text) => typeof text === 'string' && text.length > 0))];
    if (!values.length) return;
    const refresh = this.getRefresh();
    if (refresh.pendingUnknown) throw privacyPendingUnknownError();
    if (refresh.journalCorrupt) throw privacyJournalCorruptError();
    const registration = registerTexts(refresh.snapshot, values);
    const changed = registration.patternsChanged || registration.charactersChanged || registration.physicalNewlineChanged;
    const existingPending = refresh.pending;
    const migrationNeeded = refresh.registryHasPatterns && !refresh.completionMarkerMatches;
    if (!changed && !existingPending && !migrationNeeded && refresh.completionMarkerMatches) return;
    let pending: PendingData;
    let generation: number;
    if (existingPending && !changed) {
      pending = existingPending;
      generation = pending.generation;
      const target = this.ensureRegistryCoversPending(refresh, pending);
      const fingerprint = registryFingerprintParts(target.patterns, target.characters, target.physicalNewline);
      const sessionHashes = new Set(pending.sessionIdHashes);
      this.applyBackfillSync(target, {
        sessionIdHashes: sessionHashes,
        removePrompt: pending.operations.includes('migration'),
      });
      if (!this.finalizeGeneration(generation, fingerprint)) throw new Error('日志隐私回填期间出现新登记，请重试');
      return;
    }
    const created = this.buildPending(refresh, {
      operation: changed ? 'secrets' : 'migration',
      registration: registration.snapshot,
      forceNew: true,
    });
    pending = created.pending!;
    generation = created.generation!;
    this.redactions.setMemoryPending(pending);
    const target = this.ensureRegistryCoversPending(refresh, pending);
    const fingerprint = registryFingerprintParts(target.patterns, target.characters, target.physicalNewline);
    const sessionHashes = new Set(pending.sessionIdHashes);
    try {
      this.applyBackfillSync(target, {
        sessionIdHashes: sessionHashes,
        removePrompt: pending.operations.includes('migration'),
      });
    } catch (error) {
      this.redactions.setMemoryPending(pending);
      throw error;
    }
    if (!this.finalizeGeneration(generation, fingerprint)) throw new Error('日志隐私回填期间出现新登记，请重试');
  }

  registerSecretWithJournal(texts: string[]): { ok: boolean; pending?: string[]; failed?: string[] } {
    try {
      const refresh = this.getRefresh();
      if (refresh.pendingUnknown || refresh.journalCorrupt) {
        return { ok: false, failed: ['logger'] };
      }
      const values = [...new Set(texts.filter((text) => typeof text === 'string' && text.length > 0))];
      const registration = registerTexts(refresh.snapshot, values);
      const changed = registration.patternsChanged || registration.charactersChanged || registration.physicalNewlineChanged;
      const existingPending = refresh.pending;
      const migrationNeeded = refresh.registryHasPatterns && !refresh.completionMarkerMatches;
      if (!changed && existingPending) {
        const target = this.ensureRegistryCoversPending(refresh, existingPending);
        void target;
        this.ensureBackgroundScrub(false);
        return { ok: true, pending: ['logger'], failed: [] };
      }
      if (!changed && !existingPending && !migrationNeeded && refresh.completionMarkerMatches) {
        return { ok: true, pending: [], failed: [] };
      }
      const activeInfo = lstatOptional(this.file());
      const activeHasBytes = Boolean(activeInfo && activeInfo.isFile() && activeInfo.size > 0n);
      const correctedBeforeFreeze = this.initialFreezeCount(existingPending);
      const created = this.buildPending(refresh, {
        operation: changed ? 'secrets' : 'migration',
        registration: registration.snapshot,
        forceNew: true,
      });
      let pending = created.pending!;
      const target = this.ensureRegistryCoversPending(refresh, pending);
      void target;
      const activePending = !this.frozenGenerations.has(pending.generation);
      if (activePending) {
        if (activeHasBytes) {
          try {
            const seq = this.nextHistoricalSeq();
            this.resetActiveFd();
            renameSync(this.file(), this.historicalPath(seq));
            try { writeFileSync(this.file(), '', { flag: 'a', mode: 0o600 }); } catch { /* next append */ }
          } catch (error) {
            this.reportWriteError('rotate', safeWriteError(error));
            this.ensureBackgroundScrub(false);
            return { ok: true, pending: ['logger'], failed: [] };
          }
          const freezeCount = Math.max(correctedBeforeFreeze, pending.freezeCount) + 1;
          pending = updatePendingFreezeCount(this.paths, pending, freezeCount);
          this.redactions.setMemoryPending(pending);
          this.frozenGenerations.add(pending.generation);
        } else {
          this.frozenGenerations.add(pending.generation);
        }
      }
      this.ensureBackgroundScrub(false);
      return { ok: true, pending: ['logger'], failed: [] };
    } catch (error) {
      this.reportWriteError('scrub', safeWriteError(error));
      return { ok: false, failed: ['logger'] };
    }
  }

  redactSession(sessionId: string, texts: string[]): void {
    const refresh = this.getRefresh();
    if (refresh.pendingUnknown) throw privacyPendingUnknownError();
    if (refresh.journalCorrupt) throw privacyJournalCorruptError();
    const values = [...new Set(texts.filter((text) => typeof text === 'string' && text.length > 0))];
    const registration = registerTexts(refresh.snapshot, values);
    const sessionHashes = sessionIdHashForms(sessionId, registration.snapshot);
    const created = this.buildPending(refresh, {
      operation: 'sessions',
      registration: registration.snapshot,
      sessionIdHashes: sessionHashes,
      forceNew: true,
    });
    const pending = created.pending!;
    const generation = created.generation!;
    const target = this.ensureRegistryCoversPending(refresh, pending);
    const fingerprint = registryFingerprintParts(target.patterns, target.characters, target.physicalNewline);
    const hashes = new Set(pending.sessionIdHashes);
    try {
      this.applyBackfillSync(target, { sessionIdHashes: hashes, removePrompt: false });
    } catch (error) {
      this.redactions.setMemoryPending(pending);
      throw error;
    }
    if (!this.finalizeGeneration(generation, fingerprint)) throw new Error('日志隐私回填期间出现新登记，请重试');
  }

  redactMemoryPromptLogs(): void {
    let refresh = this.getRefresh();
    if (refresh.pendingUnknown) throw privacyPendingUnknownError();
    if (refresh.journalCorrupt) throw privacyJournalCorruptError();
    const migrationNeeded = refresh.registryHasPatterns && !refresh.completionMarkerMatches;
    if (refresh.pending || refresh.inspection.pendingFilesExist || migrationNeeded) {
      this.recoverPendingSync(refresh, { removePrompt: true });
      return;
    }
    if (this.listLogFiles().length > MAX_LOG_SEGMENTS) {
      const removed = this.pruneToCap();
      if (removed > 0) {
        const afterPrune = this.getRefresh();
        writeScrubState(this.paths, {
          v: 2,
          completedGeneration: afterPrune.state?.completedGeneration ?? 0,
          registryFingerprint: afterPrune.diskFingerprint,
          completedAt: Date.now(),
          ...(afterPrune.state?.corruptRecovery !== undefined ? { corruptRecovery: afterPrune.state.corruptRecovery } : {}),
          logCheckpoints: this.captureLogCheckpoints(),
        });
        refresh = this.getRefresh();
      }
    }
    const segments = this.listLogFiles();
    if (!segments.length) return;
    let rewritten = false;
    let checkpointsNeedUpdate = false;
    const snapshot = refresh.snapshot;
    const checkpoints = refresh.state?.logCheckpoints ?? {};
    for (const segment of segments) {
      let text: string;
      let info: BigIntStats;
      try {
        info = lstatSync(segment.path, { bigint: true });
        text = readFileSync(segment.path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const hasPrompt = text.includes(PROMPT_MARKER);
      const missingNewline = text.length > 0 && !text.endsWith('\n');
      if (!hasPrompt && !missingNewline) {
        const checkpoint = checkpoints[basename(segment.path)];
        let normalContinuation = false;
        if (checkpoint && Number(info.size) >= checkpoint.size) {
          const prefixLength = Math.min(256, checkpoint.size);
          if (prefixLength === 0) {
            normalContinuation = true;
          } else {
            const prefixBuffer = Buffer.from(text.slice(0, 256), 'utf8').subarray(0, prefixLength);
            if (prefixBuffer.length === prefixLength
              && fingerprintText(prefixBuffer.toString('latin1')) === checkpoint.prefixHash) {
              normalContinuation = true;
            }
          }
        }
        if (normalContinuation) continue;
        checkpointsNeedUpdate = true;
      }
      const transformed = this.transformSegmentText(text, snapshot, { removePrompt: true });
      const needsRewrite = transformed !== text || missingNewline;
      if (!needsRewrite) continue;
      const lines = transformed.length > 0 ? transformed.slice(0, -1).split('\n') : [];
      this.rewrite(lines, segment.path, snapshot);
      rewritten = true;
    }
    if (rewritten || checkpointsNeedUpdate) {
      writeScrubState(this.paths, {
        v: 2,
        completedGeneration: refresh.state?.completedGeneration ?? 0,
        registryFingerprint: refresh.diskFingerprint,
        completedAt: Date.now(),
        ...(refresh.state?.corruptRecovery !== undefined ? { corruptRecovery: refresh.state.corruptRecovery } : {}),
        logCheckpoints: this.captureLogCheckpoints(),
      });
    }
  }

  // ── 后台冻结段清洗 ──────────────────────────────────────────────────────

  private hasPendingWorkFromRefresh(refresh: PrivacyRefreshResult): boolean {
    return refresh.pendingUnknown
      || refresh.journalCorrupt
      || Boolean(refresh.pending)
      || refresh.inspection.pendingFilesExist
      || (refresh.registryHasPatterns && !refresh.completionMarkerMatches);
  }

  private freezeActiveForPending(refresh: PrivacyRefreshResult, pending: PendingData): PendingData {
    if (this.frozenGenerations.has(pending.generation)) return pending;
    const activeInfo = lstatOptional(this.file());
    if (!activeInfo || !activeInfo.isFile() || activeInfo.size === 0n) {
      this.frozenGenerations.add(pending.generation);
      return pending;
    }
    const corrected = Math.max(pending.freezeCount, Math.max(0, this.listLogFiles().length - MAX_LOG_SEGMENTS));
    const seq = this.nextHistoricalSeq();
    this.resetActiveFd();
    renameSync(this.file(), this.historicalPath(seq));
    try { writeFileSync(this.file(), '', { flag: 'a', mode: 0o600 }); } catch { /* next append */ }
    const freezeCount = corrected + 1;
    const updated = updatePendingFreezeCount(this.paths, pending, freezeCount);
    this.redactions.setMemoryPending(updated);
    this.frozenGenerations.add(pending.generation);
    void refresh;
    return updated;
  }

  private async scrubSegmentAsync(
    path: string,
    snapshot: RedactionSnapshot,
    options: { sessionIdHashes?: Set<string>; removePrompt?: boolean },
  ): Promise<void> {
    const before = lstatOptional(path);
    if (!before || !before.isFile() || before.isSymbolicLink()) return;
    const temp = join(this.dir, `.${randomUUID()}.tmp`);
    let tempHandle: FileHandle | null = null;
    try {
      tempHandle = await open(temp, 'wx', 0o600);
      let carry = '';
      let wroteAny = false;
      let changed = false;
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const decoder = new StringDecoder('utf8');
      const transformLine = (line: string): string | null => {
        if (!line.trim()) {
          changed = true;
          return null;
        }
        if (options.removePrompt) {
          try {
            const parsed = JSON.parse(line) as { msg?: unknown };
            if (parsed.msg === PROMPT_MARKER) {
              changed = true;
              return null;
            }
          } catch { /* keep */ }
        }
        if (options.sessionIdHashes && options.sessionIdHashes.size > 0) {
          try {
            const parsed = JSON.parse(line) as { ctx?: { sessionId?: unknown } };
            const rawSession = parsed.ctx?.sessionId;
            if (typeof rawSession === 'string'
              && sessionIdMatchesSnapshotHashes(rawSession, options.sessionIdHashes, snapshot)) {
              changed = true;
              return null;
            }
          } catch { /* keep */ }
        }
        const output = this.redactLine(line, snapshot);
        if (output !== line) changed = true;
        return output;
      };
      const pendingLines: string[] = [];
      const verifyTailLength = Math.max(1, snapshot.patterns.reduce((max, pattern) => Math.max(max, pattern.length), 0));
      let verifyTail = '';
      const flushBatch = async (): Promise<void> => {
        if (!pendingLines.length) return;
        const lines = pendingLines.splice(0, 100);
        const batch: string[] = [];
        for (const line of lines) {
          const output = transformLine(line);
          if (output !== null) {
            batch.push(output);
            wroteAny = true;
          }
        }
        if (batch.length) {
          const batchStream = batch.map((line) => `${line}\n`).join('');
          const verifyText = verifyTail + batchStream;
          if (this.outputPreservesSecret(verifyText, snapshot)) {
            throw new Error('log background redaction verification failed');
          }
          verifyTail = verifyText.slice(-verifyTailLength);
          await tempHandle!.appendFile(batchStream, 'utf8');
        }
        await yieldToMain();
      };
      let position = 0;
      for (;;) {
        const fd = openSync(path, 'r');
        let bytesRead = 0;
        try {
          bytesRead = readSync(fd, buffer, 0, buffer.length, position);
        } finally {
          try { closeSync(fd); } catch { /* ignore */ }
        }
        if (bytesRead <= 0) break;
        position += bytesRead;
        const chunk = decoder.write(buffer.subarray(0, bytesRead));
        carry += chunk;
        const parts = carry.split(/\r\n|\r|\n/);
        carry = parts.pop() ?? '';
        for (const part of parts) pendingLines.push(part);
        while (pendingLines.length >= 100) await flushBatch();
      }
      carry += decoder.end();
      if (carry.length > 0) {
        pendingLines.push(carry);
        changed = true;
      }
      while (pendingLines.length) await flushBatch();
      if (!wroteAny && before.size > 0n && !changed) changed = true;
      await tempHandle.close();
      tempHandle = null;
      if (!changed) {
        await rmAsync(temp, { force: true });
        return;
      }
      const after = lstatOptional(path);
      if (!after || after.dev !== before.dev || after.ino !== before.ino
        || after.size !== before.size || after.mtimeNs !== before.mtimeNs) {
        await rmAsync(temp, { force: true });
        return;
      }
      const finalIdentity = lstatOptional(path);
      if (!finalIdentity || finalIdentity.dev !== before.dev || finalIdentity.ino !== before.ino
        || finalIdentity.size !== before.size || finalIdentity.mtimeNs !== before.mtimeNs) {
        await rmAsync(temp, { force: true });
        return;
      }
      renameSync(temp, path);
    } catch (error) {
      try { await tempHandle?.close(); } catch { /* ignore */ }
      try { await rmAsync(temp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  private async runBackgroundScrub(removePrompt: boolean): Promise<void> {
    let guard = 0;
    while (guard < 8) {
      guard += 1;
      const refresh = this.getRefresh();
      if (refresh.pendingUnknown || refresh.journalCorrupt) return;
      let pending = refresh.pending;
      const migrationNeeded = refresh.registryHasPatterns && !refresh.completionMarkerMatches;
      if (!pending && !migrationNeeded && !removePrompt) return;
      if (!pending && migrationNeeded) {
        const created = this.buildPending(refresh, {
          operation: 'migration',
          registration: refresh.diskSnapshot,
          forceNew: true,
        });
        pending = created.pending!;
      }
      if (!pending) {
        if (!removePrompt) return;
        const snapshot = refresh.snapshot;
        let mutated = false;
        const activePath = this.file();
        const activeInfo = lstatOptional(activePath);
        if (activeInfo && activeInfo.isFile() && activeInfo.size > 0n) {
          let activeText = '';
          try { activeText = readFileSync(activePath, 'utf8'); } catch { activeText = ''; }
          if (activeText.includes(PROMPT_MARKER) || (activeText.length > 0 && !activeText.endsWith('\n'))) {
            try {
              this.rotateActiveUnmanaged();
              mutated = true;
            } catch (error) {
              this.reportWriteError('rotate', safeWriteError(error));
              return;
            }
          }
        }
        for (const segment of this.listLogFiles().filter((item) => item.kind === 'historical')) {
          let text: string;
          try { text = await readFileAsync(segment.path, 'utf8'); } catch { continue; }
          if (!text.includes(PROMPT_MARKER) && text.endsWith('\n')) continue;
          try {
            await this.scrubSegmentAsync(segment.path, snapshot, { removePrompt: true });
            mutated = true;
          } catch (error) {
            this.reportWriteError('scrub', safeWriteError(error));
            return;
          }
          await yieldToMain();
        }
        {
          const after = this.getRefresh();
          if (after.pendingUnknown || after.journalCorrupt) return;
          if (after.pending || after.inspection.pendingFilesExist) continue;
          if (after.state && after.state.registryFingerprint !== after.diskFingerprint) return;
          // prompt-only 冻结/遗留段在清理成功后按正常 5 段硬上限裁剪，再写 checkpoint state。
          const removed = this.listLogFiles().length > MAX_LOG_SEGMENTS ? this.pruneToCap() : 0;
          if (mutated || removed > 0) {
            writeScrubState(this.paths, {
              v: 2,
              completedGeneration: Math.max(after.state?.completedGeneration ?? 0, refresh.state?.completedGeneration ?? 0),
              registryFingerprint: after.diskFingerprint,
              completedAt: Date.now(),
              ...(after.state?.corruptRecovery !== undefined ? { corruptRecovery: after.state.corruptRecovery } : {}),
              logCheckpoints: this.captureLogCheckpoints(),
            });
          }
        }
        return;
      }
      const refreshedWithPending = this.getRefresh();
      if (refreshedWithPending.pendingUnknown || refreshedWithPending.journalCorrupt) return;
      const currentPending = refreshedWithPending.pending ?? pending;
      let activePending = currentPending;
      try {
        activePending = this.freezeActiveForPending(refreshedWithPending, currentPending);
      } catch (error) {
        this.reportWriteError('rotate', safeWriteError(error));
        return;
      }
      const target = this.ensureRegistryCoversPending(refreshedWithPending, activePending);
      const fingerprint = registryFingerprintParts(target.patterns, target.characters, target.physicalNewline);
      const sessionHashes = new Set(activePending.sessionIdHashes);
      const shouldRemovePrompt = removePrompt || activePending.operations.includes('migration');
      for (const segment of this.listLogFiles().filter((item) => item.kind === 'historical')) {
        const latest = this.getRefresh();
        if (latest.pendingUnknown || latest.journalCorrupt) return;
        if (latest.pending && latest.pending.generation !== activePending.generation) break;
        try {
          await this.scrubSegmentAsync(segment.path, target, {
            sessionIdHashes: sessionHashes,
            removePrompt: shouldRemovePrompt,
          });
        } catch (error) {
          this.reportWriteError('scrub', safeWriteError(error));
          return;
        }
        await yieldToMain();
      }
      const latest = this.getRefresh();
      if (latest.pendingUnknown || latest.journalCorrupt) return;
      if (latest.pending && latest.pending.generation !== activePending.generation) continue;
      let finalized = false;
      try {
        finalized = this.finalizeGeneration(activePending.generation, fingerprint);
      } catch (error) {
        this.reportWriteError('scrub', safeWriteError(error));
        return;
      }
      if (!finalized && this.hasPendingScrub() && this.getRefresh().pending) continue;
      if (!finalized) return;
      const afterRefresh = this.getRefresh();
      if (!afterRefresh.pending && !afterRefresh.inspection.pendingFilesExist
        && (afterRefresh.completionMarkerMatches || !afterRefresh.registryHasPatterns)) {
        return;
      }
    }
  }

  private ensureBackgroundScrub(removePrompt: boolean): Promise<void> {
    if (removePrompt) this.backgroundRequestedRemovePrompt = true;
    if (this.pendingScrubPromise) return this.pendingScrubPromise;
    const task = (async () => {
      try {
        await this.runBackgroundScrub(removePrompt || this.backgroundRequestedRemovePrompt);
      } catch (error) {
        this.reportWriteError('scrub', safeWriteError(error));
      } finally {
        this.backgroundRequestedRemovePrompt = false;
      }
    })();
    const wrapped = task.finally(() => {
      if (this.pendingScrubPromise === wrapped) this.pendingScrubPromise = null;
    });
    this.pendingScrubPromise = wrapped;
    return wrapped;
  }

  async flushPendingScrub(): Promise<void> {
    if (this.memoryCleanupScheduled) {
      this.memoryCleanupScheduled = false;
      await this.runMemoryPromptCleanupAsync().catch((error) => {
        this.reportWriteError('scrub', safeWriteError(error));
      });
    }
    let guard = 0;
    while (guard < 8) {
      guard += 1;
      if (this.pendingScrubPromise) {
        await this.pendingScrubPromise.catch(() => undefined);
      }
      if (!this.hasPendingScrub()) return;
      await this.ensureBackgroundScrub(false).catch(() => undefined);
      if (!this.hasPendingScrub()) return;
    }
  }

  hasBlockingPrivacyCorruption(): boolean {
    try {
      const refresh = this.getRefresh();
      return refresh.pendingUnknown || refresh.journalCorrupt;
    } catch {
      return true;
    }
  }

  hasPendingScrub(): boolean {
    try {
      const refresh = this.getRefresh();
      return this.hasPendingWorkFromRefresh(refresh)
        || this.refreshHasWork(refresh)
        || Boolean(this.pendingScrubPromise);
    } catch {
      return true;
    }
  }

  private refreshHasWork(refresh: PrivacyRefreshResult): boolean {
    return refresh.pendingUnknown || refresh.journalCorrupt
      || refresh.inspection.case === 'B'
      || refresh.inspection.pendingFilesExist
      || (refresh.registryHasPatterns && !refresh.completionMarkerMatches);
  }

  scheduleMemoryPromptLogCleanup(): void {
    // 同步轻量路径校验：日志路径为目录等读失败必须在当前栈抛错（MemoryService 构造器记录 repair warning）。
    for (const segment of this.listLogFiles()) {
      const info = lstatOptional(segment.path);
      if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n)) {
        throw new Error('日志路径不是普通文件');
      }
    }
    const activeInfo = lstatOptional(this.file());
    if (activeInfo && (!activeInfo.isFile() || activeInfo.isSymbolicLink() || activeInfo.nlink !== 1n)) {
      throw new Error('日志路径不是普通文件');
    }
    if (this.memoryCleanupScheduled) return;
    this.memoryCleanupScheduled = true;
    enqueueAfterFirstPaint(() => {
      this.memoryCleanupScheduled = false;
      void this.runMemoryPromptCleanupAsync().catch((error) => {
        this.reportWriteError('scrub', safeWriteError(error));
      });
    });
  }

  private async runMemoryPromptCleanupAsync(): Promise<void> {
    const refresh = this.getRefresh();
    if (refresh.pendingUnknown || refresh.journalCorrupt) return;
    await this.ensureBackgroundScrub(true);
  }

  // ── 导出 ────────────────────────────────────────────────────────────────

  async export(): Promise<string> {
    let refresh: PrivacyRefreshResult;
    try {
      refresh = this.getRefresh();
    } catch {
      return '';
    }
    if (refresh.pendingUnknown) throw privacyPendingUnknownError();
    if (refresh.journalCorrupt) throw privacyJournalCorruptError();
    const snapshot = refresh.snapshot;
    const segments = this.listLogFiles();
    const parts: string[] = [];
    for (const segment of segments) {
      let text: string;
      try {
        text = readFileSync(segment.path, 'utf8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue;
        if (code === 'EISDIR') return '';
        return '';
      }
      if (!text) continue;
      parts.push(text);
    }
    let combined = '';
    for (const part of parts) {
      if (combined && !combined.endsWith('\n')) combined += '\n';
      combined += part;
    }
    if (!combined) return '';
    const lines = physicalLines(combined).map((line) => this.redactLine(line, snapshot));
    const output = lines.join('\n');
    if (this.outputPreservesSecret(output, snapshot)) return this.malformedPlaceholder(snapshot);
    const maxBytes = this.maxExportBytes;
    if (Buffer.byteLength(output, 'utf8') <= maxBytes) return output;
    const trailingNewline = combined.endsWith('\n');
    const contentLines = lines.length > 0 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
    const truncLine = this.redactLine(JSON.stringify({
      level: 'warn', msg: '[export-truncated]', ctx: { maxBytes },
    }), snapshot);
    const selected: string[] = [];
    for (let index = contentLines.length - 1; index >= 0; index -= 1) {
      const line = contentLines[index]!;
      const candidate = [line, ...selected];
      const candidateOutput = `${truncLine}\n${candidate.join('\n')}${trailingNewline ? '\n' : ''}`;
      if (Buffer.byteLength(candidateOutput, 'utf8') <= maxBytes) selected.unshift(line);
      else break;
    }
    let truncated = selected.length > 0
      ? `${truncLine}\n${selected.join('\n')}${trailingNewline ? '\n' : ''}`
      : truncLine;
    if (Buffer.byteLength(truncLine, 'utf8') > maxBytes) {
      truncated = '';
      return truncated;
    }
    if (this.outputPreservesSecret(truncated, snapshot)) return this.malformedPlaceholder(snapshot);
    return truncated;
  }
}
