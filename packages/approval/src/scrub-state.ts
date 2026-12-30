import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, closeSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  fingerprintText, patternKey, type RedactionPattern, type RedactionSnapshot,
  redactWithSnapshot,
} from './redaction-core.js';

export interface PendingData {
  v: 1;
  generation: number;
  freezeCount: number;
  operations: string[];
  pendingPatterns: RedactionPattern[];
  pendingCharacters: string[];
  pendingPhysicalNewline: boolean;
  sessionIdHashes: string[];
  startedAt: number;
}

export interface ScrubMarker {
  v: 1;
  generation: number;
  freezeCount: number;
}

export interface LogSegmentCheckpoint {
  size: number;
  prefixHash: string;
}

export interface ScrubState {
  v: 2;
  completedGeneration: number;
  registryFingerprint: string;
  completedAt: number;
  corruptRecovery?: boolean;
  logCheckpoints?: Record<string, LogSegmentCheckpoint>;
}

export interface ScrubPaths {
  basePath: string;
  dir: string;
  prefix: string;
  marker: string;
  pending: string;
  journal: string;
  prev: string;
  state: string;
}

export function scrubPaths(basePath: string): ScrubPaths {
  return {
    basePath,
    dir: dirname(basePath),
    prefix: basename(basePath),
    marker: `${basePath}-pending.marker`,
    pending: `${basePath}-pending.json`,
    journal: `${basePath}-journal.json`,
    prev: `${basePath}-pending.prev.json`,
    state: `${basePath}-state.json`,
  };
}

export function privacyPendingUnknownError(detail = '隐私脱敏挂起状态未知'): Error & { code: string } {
  const error = new Error(`PRIVACY_PENDING_UNKNOWN: ${detail}`) as Error & { code: string };
  error.code = 'PRIVACY_PENDING_UNKNOWN';
  return error;
}

export function privacyJournalCorruptError(detail = '隐私脱敏挂起副本损坏'): Error & { code: string } {
  const error = new Error(`PRIVACY_SCRUB_JOURNAL_CORRUPT: ${detail}`) as Error & { code: string };
  error.code = 'PRIVACY_SCRUB_JOURNAL_CORRUPT';
  return error;
}

export function isPrivacyPendingUnknown(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'PRIVACY_PENDING_UNKNOWN');
}

export function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function lstatOptional(file: string): BigIntStats | undefined {
  try {
    return lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function assertSafeRegular(info: BigIntStats, message: string): void {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error(message);
}

interface ReadResult {
  exists: boolean;
  safe: boolean;
  content?: string;
  info?: BigIntStats;
}

function readOptionalFile(file: string, _unsafeMessage: string): ReadResult {
  const info = lstatOptional(file);
  if (!info) return { exists: false, safe: true };
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) return { exists: true, safe: false, info };
  return { exists: true, safe: true, content: readFileSync(file, 'utf8'), info };
}

export function atomicWritePrivate(file: string, content: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const existing = lstatOptional(file);
  if (existing) assertSafeRegular(existing, '隐私脱敏挂起文件不安全');
  const temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
    const info = lstatSync(file, { bigint: true });
    assertSafeRegular(info, '隐私脱敏挂起文件不安全');
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(content: string | undefined): unknown {
  if (content === undefined) return undefined;
  try { return JSON.parse(content); } catch { return undefined; }
}

export function parseMarker(raw: unknown): ScrubMarker | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.v !== 1) return undefined;
  if (!Number.isSafeInteger(raw.generation) || (raw.generation as number) < 0) return undefined;
  const freezeCount = raw.freezeCount === undefined ? 0 : raw.freezeCount;
  if (!Number.isSafeInteger(freezeCount) || (freezeCount as number) < 0) return undefined;
  return { v: 1, generation: raw.generation as number, freezeCount: freezeCount as number };
}

export function parsePendingData(raw: unknown): PendingData | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.v !== 1) return undefined;
  if (!Number.isSafeInteger(raw.generation) || (raw.generation as number) < 1) return undefined;
  const freezeCount = raw.freezeCount === undefined ? 0 : raw.freezeCount;
  if (!Number.isSafeInteger(freezeCount) || (freezeCount as number) < 0) return undefined;
  if (!Array.isArray(raw.operations) || raw.operations.some((item) => typeof item !== 'string')) return undefined;
  if (!Array.isArray(raw.pendingPatterns)) return undefined;
  const pendingPatterns: RedactionPattern[] = [];
  for (const item of raw.pendingPatterns) {
    if (!isRecord(item) || typeof item.hash !== 'string' || !/^[0-9a-f]{64}$/.test(item.hash)
      || !Number.isSafeInteger(item.length) || (item.length as number) <= 0) return undefined;
    pendingPatterns.push({ hash: item.hash, length: item.length as number });
  }
  if (!Array.isArray(raw.pendingCharacters)
    || raw.pendingCharacters.some((item) => typeof item !== 'string' || !/^[0-9a-f]{64}$/.test(item))) return undefined;
  if (typeof raw.pendingPhysicalNewline !== 'boolean') return undefined;
  if (!Array.isArray(raw.sessionIdHashes) || raw.sessionIdHashes.some((item) => typeof item !== 'string')) return undefined;
  if (typeof raw.startedAt !== 'number' || !Number.isFinite(raw.startedAt)) return undefined;
  return {
    v: 1,
    generation: raw.generation as number,
    freezeCount: freezeCount as number,
    operations: [...new Set(raw.operations as string[])],
    pendingPatterns: [...new Map(pendingPatterns.map((pattern) => [patternKey(pattern), pattern])).values()],
    pendingCharacters: [...new Set(raw.pendingCharacters as string[])],
    pendingPhysicalNewline: raw.pendingPhysicalNewline,
    sessionIdHashes: [...new Set(raw.sessionIdHashes as string[])],
    startedAt: raw.startedAt,
  };
}

export function parseScrubState(raw: unknown): ScrubState | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.v === 1) {
    return { v: 2, completedGeneration: 0, registryFingerprint: '', completedAt: 0, corruptRecovery: false };
  }
  if (raw.v !== 2) return undefined;
  if (!Number.isSafeInteger(raw.completedGeneration) || (raw.completedGeneration as number) < 0) return undefined;
  if (typeof raw.registryFingerprint !== 'string') return undefined;
  if (typeof raw.completedAt !== 'number' || !Number.isFinite(raw.completedAt)) return undefined;
  if (raw.corruptRecovery !== undefined && typeof raw.corruptRecovery !== 'boolean') return undefined;
  let logCheckpoints: Record<string, LogSegmentCheckpoint> | undefined;
  if (raw.logCheckpoints !== undefined) {
    if (!isRecord(raw.logCheckpoints)) return undefined;
    logCheckpoints = {};
    for (const [name, value] of Object.entries(raw.logCheckpoints)) {
      if (!isRecord(value) || typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0
        || typeof value.prefixHash !== 'string') return undefined;
      logCheckpoints[name] = { size: value.size, prefixHash: value.prefixHash };
    }
  }
  return {
    v: 2,
    completedGeneration: raw.completedGeneration as number,
    registryFingerprint: raw.registryFingerprint,
    completedAt: raw.completedAt,
    ...(raw.corruptRecovery !== undefined ? { corruptRecovery: raw.corruptRecovery as boolean } : {}),
    ...(logCheckpoints ? { logCheckpoints } : {}),
  };
}

export interface StateReadResult {
  state?: ScrubState;
  exists: boolean;
  mtimeNs?: bigint;
}

export function readScrubState(paths: ScrubPaths): StateReadResult {
  const file = readOptionalFile(paths.state, '隐私脱敏状态文件不安全');
  if (!file.exists) return { exists: false };
  if (!file.safe) return { exists: true };
  return { state: parseScrubState(parseJson(file.content)), exists: true, mtimeNs: file.info?.mtimeNs };
}

export function writeScrubState(paths: ScrubPaths, state: ScrubState): void {
  const content = `${JSON.stringify(state)}\n`;
  atomicWritePrivate(paths.state, content);
  const verify = readScrubState(paths).state;
  if (!verify || verify.v !== 2 || verify.completedGeneration !== state.completedGeneration
    || verify.registryFingerprint !== state.registryFingerprint
    || Boolean(verify.corruptRecovery) !== Boolean(state.corruptRecovery)) {
    throw new Error('隐私脱敏状态文件回读校验失败');
  }
}

export function writeMarker(paths: ScrubPaths, marker: ScrubMarker): void {
  atomicWritePrivate(paths.marker, JSON.stringify({ v: 1, generation: marker.generation, freezeCount: marker.freezeCount }));
}

export function writePendingCopy(paths: ScrubPaths, which: 'pending' | 'journal' | 'prev', pending: PendingData): void {
  atomicWritePrivate(paths[which], JSON.stringify({
    v: 1,
    generation: pending.generation,
    freezeCount: pending.freezeCount,
    operations: pending.operations,
    pendingPatterns: pending.pendingPatterns,
    pendingCharacters: pending.pendingCharacters,
    pendingPhysicalNewline: pending.pendingPhysicalNewline,
    sessionIdHashes: pending.sessionIdHashes,
    startedAt: pending.startedAt,
  }));
}

/**
 * 登记写序：pending sidecar -> marker -> journal（上一代有效备份在登记前写 prev）。
 */
export function writePendingSequence(paths: ScrubPaths, pending: PendingData, previousValid: PendingData | null): void {
  if (previousValid) writePendingCopy(paths, 'prev', previousValid);
  writePendingCopy(paths, 'pending', pending);
  writeMarker(paths, { v: 1, generation: pending.generation, freezeCount: pending.freezeCount });
  writePendingCopy(paths, 'journal', pending);
}

export function updatePendingFreezeCount(paths: ScrubPaths, pending: PendingData, freezeCount: number): PendingData {
  if (freezeCount === pending.freezeCount) return pending;
  const next: PendingData = { ...pending, freezeCount };
  writePendingCopy(paths, 'pending', next);
  writeMarker(paths, { v: 1, generation: next.generation, freezeCount });
  writePendingCopy(paths, 'journal', next);
  return next;
}

export function mergePendingData(left: PendingData | null | undefined, right: PendingData | null | undefined): PendingData | null {
  if (!left && !right) return null;
  if (!left) return right!;
  if (!right) return left;
  return {
    v: 1,
    generation: Math.max(left.generation, right.generation),
    freezeCount: Math.max(left.freezeCount, right.freezeCount),
    operations: [...new Set([...left.operations, ...right.operations])],
    pendingPatterns: [...new Map([...left.pendingPatterns, ...right.pendingPatterns]
      .map((pattern) => [patternKey(pattern), pattern])).values()],
    pendingCharacters: [...new Set([...left.pendingCharacters, ...right.pendingCharacters])],
    pendingPhysicalNewline: left.pendingPhysicalNewline || right.pendingPhysicalNewline,
    sessionIdHashes: [...new Set([...left.sessionIdHashes, ...right.sessionIdHashes])],
    startedAt: Math.min(left.startedAt, right.startedAt),
  };
}

export function emptyPending(generation: number): PendingData {
  return {
    v: 1,
    generation,
    freezeCount: 0,
    operations: [],
    pendingPatterns: [],
    pendingCharacters: [],
    pendingPhysicalNewline: false,
    sessionIdHashes: [],
    startedAt: Date.now(),
  };
}

export function withPendingGeneration(
  existing: PendingData | null,
  generation: number,
  additions: {
    operation?: string;
    patterns?: RedactionPattern[];
    characters?: string[];
    physicalNewline?: boolean;
    sessionIdHashes?: string[];
    freezeCount?: number;
  } = {},
): PendingData {
  const base = existing ?? emptyPending(generation);
  return {
    v: 1,
    generation,
    freezeCount: additions.freezeCount ?? base.freezeCount,
    operations: [...new Set([...base.operations, ...(additions.operation ? [additions.operation] : [])])],
    pendingPatterns: [...new Map([...base.pendingPatterns, ...(additions.patterns ?? [])]
      .map((pattern) => [patternKey(pattern), pattern])).values()],
    pendingCharacters: [...new Set([...base.pendingCharacters, ...(additions.characters ?? [])])],
    pendingPhysicalNewline: base.pendingPhysicalNewline || Boolean(additions.physicalNewline),
    sessionIdHashes: [...new Set([...base.sessionIdHashes, ...(additions.sessionIdHashes ?? [])])],
    startedAt: existing?.startedAt ?? Date.now(),
  };
}

export interface ResidualRecord {
  file: string;
  kind: 'marker' | 'pending' | 'journal' | 'prev' | 'unknown';
  parseableWithGeneration: boolean;
  generation?: number;
  marker?: ScrubMarker;
  pending?: PendingData;
  exists: boolean;
  named: boolean;
}

export interface ScrubInspection {
  case: 'none' | 'B' | 'C';
  pendingFilesExist: boolean;
  completionResidual: boolean;
  completionCleanupFailed: boolean;
  pendingUnknown: boolean;
  journalCorrupt: boolean;
  pendingCopyCorrupt: boolean;
  markerPresent: boolean;
  marker?: ScrubMarker;
  pending?: PendingData;
  validCopies: PendingData[];
  state?: ScrubState;
  stateExists: boolean;
  stateMtimeNs?: bigint;
  residuals: ResidualRecord[];
  residualFiles: string[];
  maxGeneration: number;
  nextGeneration: number;
}

export interface InspectOptions {
  cleanupCompletionResidual?: boolean;
  onCleanupError?: (error: unknown) => void;
}

function parseResidual(file: string, kind: ResidualRecord['kind'], named: boolean, unsafeMessage: string): ResidualRecord {
  const fileRead = readOptionalFile(file, unsafeMessage);
  if (!fileRead.exists) {
    return { file, kind, named, exists: false, parseableWithGeneration: false };
  }
  if (!fileRead.safe) {
    return { file, kind, named, exists: true, parseableWithGeneration: false };
  }
  const raw = parseJson(fileRead.content);
  const record: ResidualRecord = { file, kind, named, exists: true, parseableWithGeneration: false };
  if (isRecord(raw) && typeof raw.generation === 'number' && Number.isSafeInteger(raw.generation) && raw.generation >= 0) {
    record.parseableWithGeneration = true;
    record.generation = raw.generation;
  }
  if (kind === 'marker') {
    const marker = parseMarker(raw);
    if (marker) {
      record.marker = marker;
      record.parseableWithGeneration = true;
      record.generation = marker.generation;
    }
  } else if (kind === 'pending' || kind === 'journal' || kind === 'prev') {
    const pending = parsePendingData(raw);
    if (pending) {
      record.pending = pending;
      record.parseableWithGeneration = true;
      record.generation = pending.generation;
    }
  }
  return record;
}

function readDirEntries(paths: ScrubPaths): string[] {
  try { return readdirSync(paths.dir); } catch { return []; }
}

function listUnknownResiduals(paths: ScrubPaths, entries: string[], known: Set<string>): string[] {
  const prefix = `${paths.prefix}-`;
  return entries
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => join(paths.dir, entry))
    .filter((file) => !known.has(file) && file !== paths.state)
    .filter((file) => {
      try {
        const info = lstatSync(file);
        return info.isFile() || info.isSymbolicLink();
      } catch { return false; }
    });
}

function listCorruptDirs(paths: ScrubPaths): string[] {
  try {
    return readdirSync(paths.dir)
      .filter((entry) => entry.startsWith('.corrupt-'))
      .map((entry) => join(paths.dir, entry))
      .filter((dir) => { try { return lstatSync(dir).isDirectory(); } catch { return false; } })
      .sort();
  } catch { return []; }
}

function moveFilePreserveEvidence(source: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameSync(source, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    copyFileSync(source, dest);
    try {
      const fd = openSync(dest, 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    } catch { /* best effort fsync */ }
    unlinkSync(source);
  }
}

function recoveryWarnings(): Array<{ type: string; message: string }> {
  return [
    { type: 'lost_pending_patterns', message: '已丢失尚未完成回填的脱敏模式登记（pending patterns）' },
    { type: 'lost_pending_sessions', message: '已丢失尚未完成的待删除会话登记（pending session deletions）' },
  ];
}

export function quarantineResidualFiles(
  paths: ScrubPaths,
  files: string[],
  options: { recoverDir?: string; warnings?: Array<{ type: string; message: string }> } = {},
): string {
  let target = options.recoverDir;
  if (!target) {
    const existing = listCorruptDirs(paths).filter((dir) => existsSync(join(dir, 'recovery.json')));
    target = existing.length ? existing[existing.length - 1]! : join(paths.dir, `.corrupt-${Date.now()}`);
  }
  mkdirSync(target, { recursive: true });
  const recoveryFile = join(target, 'recovery.json');
  if (!existsSync(recoveryFile)) {
    atomicWritePrivate(recoveryFile, `${JSON.stringify({
      v: 1,
      createdAt: Date.now(),
      warnings: options.warnings ?? recoveryWarnings(),
    }, null, 2)}\n`);
  }
  for (const file of files) {
    if (!existsSync(file)) continue;
    const safeName = basename(file);
    let dest = join(target, safeName);
    if (existsSync(dest)) dest = join(target, `${safeName}.${randomUUID()}`);
    moveFilePreserveEvidence(file, dest);
  }
  return target;
}

function deleteResidualFile(file: string): void {
  try { rmSync(file, { force: true }); } catch { /* reported by caller through cleanup failure */ }
}

export function inspectScrub(
  basePath: string,
  registryFingerprintValue: string,
  options: InspectOptions = {},
): ScrubInspection {
  const paths = scrubPaths(basePath);
  const dirEntries = readDirEntries(paths);
  const entrySet = new Set(dirEntries);
  const stateRead = entrySet.has(basename(paths.state))
    ? readScrubState(paths)
    : { exists: false } as StateReadResult;
  const state = stateRead.state;
  const namedFiles = new Map<string, ResidualRecord['kind']>([
    [paths.marker, 'marker'],
    [paths.pending, 'pending'],
    [paths.journal, 'journal'],
    [paths.prev, 'prev'],
  ]);
  const residuals: ResidualRecord[] = [];
  for (const [file, kind] of namedFiles) {
    if (!entrySet.has(basename(file))) {
      residuals.push({ file, kind, named: true, exists: false, parseableWithGeneration: false });
    } else {
      residuals.push(parseResidual(file, kind, true, '隐私脱敏挂起文件不安全'));
    }
  }
  const known = new Set<string>([...namedFiles.keys(), paths.state]);
  for (const file of listUnknownResiduals(paths, dirEntries, known)) {
    residuals.push(parseResidual(file, 'unknown', false, '隐私脱敏挂起文件不安全'));
  }
  const existingResiduals = residuals.filter((residual) => residual.exists);
  const pendingFilesExist = existingResiduals.length > 0;
  const markerRecord = residuals.find((residual) => residual.kind === 'marker' && residual.exists);
  const marker = markerRecord?.marker;
  const markerPresent = Boolean(markerRecord);
  const validCopies = residuals
    .filter((residual) => residual.kind !== 'marker' && residual.named && residual.pending)
    .map((residual) => residual.pending!);

  let maxGeneration = Math.max(state?.completedGeneration ?? 0, 0);
  for (const residual of existingResiduals) {
    if (residual.parseableWithGeneration && residual.generation !== undefined) {
      maxGeneration = Math.max(maxGeneration, residual.generation);
    }
  }
  const nextGeneration = (() => {
    let max = Math.max(state?.completedGeneration ?? 0, 0);
    for (const residual of existingResiduals) {
      if (residual.parseableWithGeneration && residual.generation !== undefined) {
        max = Math.max(max, residual.generation);
      }
    }
    return max + 1;
  })();

  let completionResidual = false;
  let completionCleanupFailed = false;
  if (pendingFilesExist && state && state.registryFingerprint === registryFingerprintValue) {
    const allParseable = existingResiduals.every((residual) =>
      residual.parseableWithGeneration && residual.generation !== undefined && residual.generation <= state.completedGeneration);
    const anyHigher = existingResiduals.some((residual) =>
      residual.parseableWithGeneration && residual.generation !== undefined && residual.generation > state.completedGeneration);
    const parseableMax = existingResiduals.reduce((max, residual) =>
      residual.parseableWithGeneration && residual.generation !== undefined ? Math.max(max, residual.generation) : max, 0);
    if (!anyHigher && parseableMax <= state.completedGeneration) {
      if (state.corruptRecovery === true) {
        if (options.cleanupCompletionResidual !== false) {
          try {
            const recoverDir = listCorruptDirs(paths).filter((dir) => existsSync(join(dir, 'recovery.json'))).pop();
            quarantineResidualFiles(paths, existingResiduals.map((residual) => residual.file), { recoverDir });
          } catch (error) {
            completionCleanupFailed = true;
            options.onCleanupError?.(error);
          }
        }
        completionResidual = true;
      } else if (allParseable) {
        if (options.cleanupCompletionResidual !== false) {
          try {
            // 副本先删，marker 最后删。
            const ordered = existingResiduals
              .filter((residual) => residual.kind !== 'marker')
              .map((residual) => residual.file)
              .concat(existingResiduals.filter((residual) => residual.kind === 'marker').map((residual) => residual.file));
            for (const file of ordered) deleteResidualFile(file);
            if (ordered.some((file) => existsSync(file))) {
              completionCleanupFailed = true;
              options.onCleanupError?.(new Error('隐私脱敏完成残留清理失败'));
            }
          } catch (error) {
            completionCleanupFailed = true;
            options.onCleanupError?.(error);
          }
        }
        completionResidual = true;
      }
    }
  }

  if (completionResidual) {
    return {
      case: 'none',
      pendingFilesExist: completionCleanupFailed ? true : pendingFilesExist,
      completionResidual: true,
      completionCleanupFailed,
      pendingUnknown: false,
      journalCorrupt: false,
      pendingCopyCorrupt: false,
      markerPresent: completionCleanupFailed ? markerPresent : false,
      ...(completionCleanupFailed && marker ? { marker } : {}),
      validCopies: [],
      ...(state ? { state } : {}),
      stateExists: stateRead.exists,
      ...(stateRead.mtimeNs !== undefined ? { stateMtimeNs: stateRead.mtimeNs } : {}),
      residuals: completionCleanupFailed ? existingResiduals : [],
      residualFiles: completionCleanupFailed ? existingResiduals.map((residual) => residual.file) : [],
      maxGeneration,
      nextGeneration,
    };
  }

  if (!pendingFilesExist) {
    return {
      case: 'none',
      pendingFilesExist: false,
      completionResidual: false,
      completionCleanupFailed: false,
      pendingUnknown: false,
      journalCorrupt: false,
      pendingCopyCorrupt: false,
      markerPresent: false,
      validCopies: [],
      ...(state ? { state } : {}),
      stateExists: stateRead.exists,
      ...(stateRead.mtimeNs !== undefined ? { stateMtimeNs: stateRead.mtimeNs } : {}),
      residuals: [],
      residualFiles: [],
      maxGeneration,
      nextGeneration,
    };
  }

  const maxValidGeneration = validCopies.reduce((max, pending) => Math.max(max, pending.generation), 0);
  const markerParseable = markerRecord ? Boolean(markerRecord.marker) : true;
  const markerInvalid = markerPresent && !markerParseable;
  const hasUnknownResidual = residuals.some((residual) => residual.exists && !residual.named);
  const anyInvalidNamedCopy = residuals.some((residual) =>
    residual.exists && residual.kind !== 'marker' && residual.named && !residual.pending);
  const anyUnparseableResidual = existingResiduals.some((residual) => !residual.parseableWithGeneration)
    || anyInvalidNamedCopy || markerInvalid || hasUnknownResidual;
  const maxParseableResidual = existingResiduals.reduce((max, residual) =>
    residual.parseableWithGeneration && residual.generation !== undefined ? Math.max(max, residual.generation) : max, 0);
  const stateProvenOldWithCorrupt = Boolean(
    state && state.registryFingerprint === registryFingerprintValue && state.corruptRecovery !== true
    && anyUnparseableResidual && maxValidGeneration <= state.completedGeneration,
  );
  const reachesMarker = validCopies.length > 0
    && (!markerPresent ? true : markerParseable ? maxValidGeneration >= marker!.generation : false);
  const caseBAllowed = reachesMarker
    && !hasUnknownResidual
    && !markerInvalid
    && !stateProvenOldWithCorrupt
    && maxParseableResidual <= maxValidGeneration;

  if (caseBAllowed) {
    let merged: PendingData | null = null;
    for (const copy of validCopies) merged = mergePendingData(merged, copy);
    const pending = merged!;
    const anyInvalidCopy = residuals.some((residual) =>
      residual.exists && residual.kind !== 'marker' && residual.named && !residual.pending);
    const pendingCopyCorrupt = anyInvalidCopy;
    const journalCorrupt = anyInvalidCopy;
    return {
      case: 'B',
      pendingFilesExist: true,
      completionResidual: false,
      completionCleanupFailed: false,
      pendingUnknown: false,
      journalCorrupt,
      pendingCopyCorrupt,
      markerPresent,
      ...(marker ? { marker } : {}),
      pending,
      validCopies,
      ...(state ? { state } : {}),
      stateExists: stateRead.exists,
      ...(stateRead.mtimeNs !== undefined ? { stateMtimeNs: stateRead.mtimeNs } : {}),
      residuals: existingResiduals,
      residualFiles: existingResiduals.map((residual) => residual.file),
      maxGeneration,
      nextGeneration,
    };
  }

  return {
    case: 'C',
    pendingFilesExist: true,
    completionResidual: false,
    completionCleanupFailed: false,
    pendingUnknown: true,
    journalCorrupt: true,
    pendingCopyCorrupt: true,
    markerPresent,
    ...(marker ? { marker } : {}),
    validCopies,
    ...(state ? { state } : {}),
    stateExists: stateRead.exists,
    ...(stateRead.mtimeNs !== undefined ? { stateMtimeNs: stateRead.mtimeNs } : {}),
    residuals: existingResiduals,
    residualFiles: existingResiduals.map((residual) => residual.file),
    maxGeneration,
    nextGeneration,
  };
}

function readCurrentMarker(paths: ScrubPaths): ScrubMarker | undefined {
  const file = readOptionalFile(paths.marker, '隐私脱敏挂起文件不安全');
  if (!file.exists || !file.safe) return undefined;
  return parseMarker(parseJson(file.content));
}

function deleteCopyIfGenerationAtMost(paths: ScrubPaths, file: string, generation: number): void {
  const fileRead = readOptionalFile(file, '隐私脱敏挂起文件不安全');
  if (!fileRead.exists) return;
  if (!fileRead.safe) return;
  const raw = parseJson(fileRead.content);
  if (!isRecord(raw) || !Number.isSafeInteger(raw.generation)) return;
  if ((raw.generation as number) > generation) return;
  const trash = join(paths.dir, `${paths.prefix}-cleanup-${randomUUID()}.tmp`);
  try {
    renameSync(file, trash);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  // 并发新 generation 可能在删除步骤之间写入同名文件；rename 后若发现更高代，完整恢复新文件。
  const moved = readOptionalFile(trash, '隐私脱敏挂起文件不安全');
  if (moved.exists && moved.safe && moved.content !== undefined) {
    const movedRaw = parseJson(moved.content);
    if (isRecord(movedRaw) && typeof movedRaw.generation === 'number'
      && Number.isSafeInteger(movedRaw.generation) && movedRaw.generation > generation) {
      atomicWritePrivate(file, moved.content);
      rmSync(trash, { force: true });
      return;
    }
  }
  rmSync(trash, { force: true });
}

/**
 * 完成写序：复核 marker.generation===G -> 原子写 state 并回读 -> 逐份删 generation<=G 的副本 -> 最后删 marker。
 * 返回 false 表示期间有新 generation 介入或 marker 不匹配，由调用方让位给新 pending。
 */
export function finalizeScrubGeneration(
  basePath: string,
  generation: number,
  registryFingerprintValue: string,
  checkFingerprint?: () => boolean,
  extraState?: { logCheckpoints?: Record<string, LogSegmentCheckpoint> },
): boolean {
  const paths = scrubPaths(basePath);
  const marker = readCurrentMarker(paths);
  if (!marker || marker.generation !== generation) return false;
  if (checkFingerprint && !checkFingerprint()) return false;
  writeScrubState(paths, {
    v: 2,
    completedGeneration: generation,
    registryFingerprint: registryFingerprintValue,
    completedAt: Date.now(),
    ...(extraState?.logCheckpoints ? { logCheckpoints: extraState.logCheckpoints } : {}),
  });
  const stillCurrent = (): boolean => {
    const current = readCurrentMarker(paths);
    return Boolean(current && current.generation === generation);
  };
  for (const file of [paths.pending, paths.journal, paths.prev]) {
    if (!stillCurrent()) return false;
    deleteCopyIfGenerationAtMost(paths, file, generation);
  }
  if (!stillCurrent()) return false;
  const currentMarker = readCurrentMarker(paths);
  if (currentMarker && currentMarker.generation === generation) deleteCopyIfGenerationAtMost(paths, paths.marker, generation);
  return true;
}

export function scrubStateIsCorruptRecovery(inspection: ScrubInspection): boolean {
  return inspection.state?.corruptRecovery === true;
}

export function maxGenerationFromResiduals(inspection: ScrubInspection): number {
  let max = Math.max(inspection.state?.completedGeneration ?? 0, 0);
  for (const residual of inspection.residuals) {
    if (residual.parseableWithGeneration && residual.generation !== undefined) {
      max = Math.max(max, residual.generation);
    }
  }
  return max;
}

export function sessionIdHashForms(sessionId: string, snapshot: RedactionSnapshot): string[] {
  const forms = new Set<string>();
  forms.add(fingerprintText(sessionId));
  forms.add(fingerprintText(JSON.stringify(sessionId).slice(1, -1)));
  forms.add(fingerprintText(redactWithSnapshot(snapshot, sessionId)));
  return [...forms];
}

export function sessionIdMatchesSnapshotHashes(
  rawSessionId: string,
  hashes: ReadonlySet<string>,
  snapshot: RedactionSnapshot,
): boolean {
  if (hashes.size === 0) return false;
  if (hashes.has(fingerprintText(rawSessionId))) return true;
  if (hashes.has(fingerprintText(JSON.stringify(rawSessionId).slice(1, -1)))) return true;
  try {
    if (hashes.has(fingerprintText(redactWithSnapshot(snapshot, rawSessionId)))) return true;
  } catch { /* output verification failure: fail closed on raw hash only */ }
  return false;
}
