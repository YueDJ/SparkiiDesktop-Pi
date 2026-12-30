import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  containsAcrossRecordsWithSnapshot,
  containsWithSnapshot,
  fingerprintText,
  registryFingerprint,
  redactWithSnapshot,
  registerTexts,
  snapshotFromParts,
  solveMarker,
  type RedactionPattern,
  type RedactionSnapshot,
  type RegisterResult,
} from '@sparkii/approval';
import {
  finalizeScrubGeneration,
  inspectScrub,
  lstatOptional,
  mergePendingData,
  privacyJournalCorruptError,
  privacyPendingUnknownError,
  quarantineResidualFiles,
  scrubPaths,
  sessionIdHashForms,
  withPendingGeneration,
  writePendingSequence,
  writeScrubState,
  type PendingData,
  type ScrubInspection,
  type ScrubState,
} from '@sparkii/approval';

interface RedactionFile {
  version: 1;
  patterns: RedactionPattern[];
  characters: string[];
  physicalNewline: boolean;
}

export interface PrivacyRefreshResult {
  snapshot: RedactionSnapshot;
  diskSnapshot: RedactionSnapshot;
  diskFingerprint: string;
  pending: PendingData | null;
  pendingUnknown: boolean;
  journalCorrupt: boolean;
  pendingCopyCorrupt: boolean;
  pendingActive: boolean;
  pendingWork: boolean;
  completionMarkerMatches: boolean;
  registryHasPatterns: boolean;
  state?: ScrubState;
  stateExists: boolean;
  stateMtimeNs?: bigint;
  inspection: ScrubInspection;
}

export interface PrivacyRedactionsOptions {
  scrubBase?: string | null;
  onWarning?: (error: Error & { code?: string }) => void;
}

const EMPTY_SNAPSHOT: RedactionSnapshot = {
  patterns: [],
  characters: new Set<string>(),
  physicalNewline: false,
  marker: '[已删除]',
};

function snapshotFromDisk(patterns: RedactionPattern[], characters: Iterable<string>, physicalNewline: boolean): RedactionSnapshot {
  return snapshotFromParts(patterns, characters, physicalNewline);
}

export class PrivacyRedactions {
  private diskSnapshot: RedactionSnapshot = EMPTY_SNAPSHOT;
  private signature = '';
  private initialized = false;
  private readonly scrubBase: string | null;
  private readonly onWarning?: (error: Error & { code?: string }) => void;
  private memoryPending: PendingData | null = null;
  private lastInspection: ScrubInspection | null = null;
  private reportedWarningKey = '';
  private lastRefreshResult: PrivacyRefreshResult | null = null;
  private initializedSignature = '';
  private diskFingerprintCache = '';
  private inspectionCache: { dirKey: string; stateKey: string; inspection: ScrubInspection } | null = null;

  constructor(private readonly file: string, options: PrivacyRedactionsOptions = {}) {
    this.scrubBase = options.scrubBase !== undefined ? options.scrubBase : `${file}.scrub`;
    this.onWarning = options.onWarning;
    this.refresh();
  }

  private get initializedFile(): string {
    return `${this.file}.initialized`;
  }

  private lstat(file: string): BigIntStats | undefined {
    try {
      return lstatSync(file, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private requireRegularFile(info: BigIntStats): void {
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error('隐私脱敏登记文件不安全');
  }

  private ensureInitialized(): void {
    mkdirSync(dirname(this.initializedFile), { recursive: true });
    try {
      writeFileSync(this.initializedFile, '{"version":1}\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const info = this.lstat(this.initializedFile);
    if (!info) throw new Error('隐私脱敏初始化标记缺失');
    this.requireRegularFile(info);
    if (readFileSync(this.initializedFile, 'utf8') !== '{"version":1}\n') throw new Error('隐私脱敏初始化标记损坏');
    this.initializedSignature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
    this.initialized = true;
  }

  private refreshRegistry(): void {
    const initializedInfo = this.lstat(this.initializedFile);
    if (initializedInfo) {
      this.requireRegularFile(initializedInfo);
      const initializedSignature = `${initializedInfo.dev}:${initializedInfo.ino}:${initializedInfo.size}:${initializedInfo.mtimeNs}`;
      if (initializedSignature !== this.initializedSignature || !this.initialized) {
        if (readFileSync(this.initializedFile, 'utf8') !== '{"version":1}\n') throw new Error('隐私脱敏初始化标记损坏');
        this.initializedSignature = initializedSignature;
      }
      this.initialized = true;
    } else if (this.initialized) {
      throw new Error('隐私脱敏初始化标记缺失');
    }
    const info = this.lstat(this.file);
    if (!info) {
      if (initializedInfo || this.signature) throw new Error('隐私脱敏登记文件缺失');
      this.initialized = false;
      this.diskSnapshot = EMPTY_SNAPSHOT;
      this.signature = '';
      this.diskFingerprintCache = registryFingerprint(EMPTY_SNAPSHOT);
      return;
    }
    this.requireRegularFile(info);
    const signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
    if (signature === this.signature) return;
    const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<RedactionFile>;
    if (parsed.version !== 1 || !Array.isArray(parsed.patterns) || !Array.isArray(parsed.characters)
      || typeof parsed.physicalNewline !== 'boolean'
      || parsed.patterns.some((pattern) => !pattern || typeof pattern.hash !== 'string'
        || !/^[0-9a-f]{64}$/.test(pattern.hash) || !Number.isSafeInteger(pattern.length) || pattern.length <= 0)
      || parsed.characters.some((character) => typeof character !== 'string' || !/^[0-9a-f]{64}$/.test(character))) {
      throw new Error('隐私脱敏登记文件损坏');
    }
    this.diskSnapshot = snapshotFromDisk(parsed.patterns, parsed.characters, parsed.physicalNewline);
    this.diskFingerprintCache = registryFingerprint(this.diskSnapshot);
    this.signature = signature;
    if (!initializedInfo && this.diskSnapshot.patterns.length > 0) this.ensureInitialized();
  }

  private reportWarningOnce(error: Error & { code?: string }): void {
    const key = `${error.code ?? ''}:${error.message}`;
    if (key === this.reportedWarningKey) return;
    this.reportedWarningKey = key;
    try { this.onWarning?.(error); } catch { /* warning sink must not break read path */ }
  }

  private inspectionFingerprint(): string {
    if (!this.diskFingerprintCache) this.diskFingerprintCache = registryFingerprint(this.diskSnapshot);
    return this.diskFingerprintCache;
  }

  private buildLiveSnapshot(pending: PendingData | null): RedactionSnapshot {
    if (!pending) return this.diskSnapshot;
    const parts = {
      patterns: [...this.diskSnapshot.patterns, ...pending.pendingPatterns],
      characters: new Set<string>([...this.diskSnapshot.characters, ...pending.pendingCharacters]),
      physicalNewline: this.diskSnapshot.physicalNewline || pending.pendingPhysicalNewline,
    };
    return snapshotFromParts(parts.patterns, parts.characters, parts.physicalNewline);
  }

  private mergeInspectionPending(inspection: ScrubInspection): PendingData | null {
    let pending = inspection.case === 'B' ? inspection.pending ?? null : null;
    if (!pending && inspection.case === 'C' && inspection.validCopies.length > 0) {
      for (const copy of inspection.validCopies) pending = mergePendingData(pending, copy);
    }
    if (this.memoryPending) {
      const memoryHasParts = this.memoryPending.pendingPatterns.length > 0
        || this.memoryPending.pendingCharacters.length > 0
        || this.memoryPending.pendingPhysicalNewline
        || this.memoryPending.operations.length > 0
        || this.memoryPending.sessionIdHashes.length > 0;
      if (memoryHasParts) pending = mergePendingData(pending, this.memoryPending);
    }
    return pending;
  }

  private clearCoveredMemoryPending(diskSnapshot: RedactionSnapshot, diskPending: PendingData | null): void {
    if (!this.memoryPending || diskPending) return;
    const patternKeys = new Set(diskSnapshot.patterns.map((pattern) => `${pattern.length}:${pattern.hash}`));
    const covered = this.memoryPending.pendingPatterns.every((pattern) => patternKeys.has(`${pattern.length}:${pattern.hash}`))
      && this.memoryPending.pendingCharacters.every((character) => diskSnapshot.characters.has(character))
      && (!this.memoryPending.pendingPhysicalNewline || diskSnapshot.physicalNewline)
      && this.memoryPending.operations.length === 0
      && this.memoryPending.sessionIdHashes.length === 0;
    if (covered) this.memoryPending = null;
  }

  refreshResult(): PrivacyRefreshResult {
    this.refreshRegistry();
    const diskSnapshot = this.diskSnapshot;
    const diskFingerprint = this.inspectionFingerprint();
    let inspection: ScrubInspection;
    if (this.scrubBase) {
      const paths = scrubPaths(this.scrubBase);
      let dirKey = 'none';
      let stateKey = 'none';
      try {
        const dirInfo = lstatOptional(paths.dir);
        dirKey = dirInfo ? `${dirInfo.dev}:${dirInfo.ino}:${dirInfo.mtimeNs}` : 'none';
        const stateInfo = lstatOptional(paths.state);
        stateKey = stateInfo ? `${stateInfo.dev}:${stateInfo.ino}:${stateInfo.size}:${stateInfo.mtimeNs}` : 'none';
      } catch { /* fall through to full inspection */ }
      const cached = this.inspectionCache;
      if (cached && !cached.inspection.pendingFilesExist && cached.inspection.residualFiles.length === 0
        && cached.dirKey === dirKey && cached.stateKey === stateKey) {
        inspection = cached.inspection;
      } else {
        inspection = inspectScrub(this.scrubBase, diskFingerprint, {
          cleanupCompletionResidual: true,
          onCleanupError: (error) => {
            const wrapped = new Error('隐私脱敏完成残留清理失败') as Error & { code?: string };
            wrapped.code = 'PRIVACY_SCRUB_CLEANUP_FAILED';
            void error;
            this.reportWarningOnce(wrapped);
          },
        });
        this.inspectionCache = !inspection.pendingFilesExist && inspection.residualFiles.length === 0
          ? { dirKey, stateKey, inspection }
          : null;
      }
    } else {
      inspection = {
        case: 'none',
        pendingFilesExist: false,
        completionResidual: false,
        completionCleanupFailed: false,
        pendingUnknown: false,
        journalCorrupt: false,
        pendingCopyCorrupt: false,
        markerPresent: false,
        validCopies: [],
        stateExists: false,
        residuals: [],
        residualFiles: [],
        maxGeneration: 0,
        nextGeneration: 1,
      };
    }
    this.lastInspection = inspection;
    let diskPending: PendingData | null = inspection.case === 'B' ? inspection.pending ?? null : null;
    if (!diskPending && inspection.case === 'C' && inspection.validCopies.length > 0) {
      for (const copy of inspection.validCopies) diskPending = mergePendingData(diskPending, copy);
    }
    this.clearCoveredMemoryPending(diskSnapshot, diskPending);
    const pending = this.mergeInspectionPending(inspection);
    const pendingUnknown = inspection.pendingUnknown;
    const journalCorrupt = inspection.journalCorrupt;
    if (journalCorrupt && !pendingUnknown) {
      const error = privacyJournalCorruptError(inspection.pendingCopyCorrupt ? '隐私脱敏挂起副本损坏' : '隐私脱敏挂起状态损坏') as Error & { code?: string };
      this.reportWarningOnce(error);
    }
    if (pendingUnknown) {
      const error = privacyPendingUnknownError();
      this.reportWarningOnce(error);
    }
    const snapshot = this.buildLiveSnapshot(pending);
    const registryHasPatterns = diskSnapshot.patterns.length > 0
      || diskSnapshot.characters.size > 0
      || diskSnapshot.physicalNewline;
    const completionMarkerMatches = !registryHasPatterns || Boolean(
      inspection.state
      && inspection.state.registryFingerprint === diskFingerprint
      && inspection.state.completedGeneration >= inspection.maxGeneration,
    );
    const pendingActive = inspection.case === 'B' && !inspection.pendingUnknown;
    const pendingWork = pendingActive
      || pendingUnknown
      || inspection.journalCorrupt
      || (registryHasPatterns && !completionMarkerMatches);
    const result: PrivacyRefreshResult = {
      snapshot,
      diskSnapshot,
      diskFingerprint,
      pending,
      pendingUnknown,
      journalCorrupt,
      pendingCopyCorrupt: inspection.pendingCopyCorrupt,
      pendingActive,
      pendingWork,
      completionMarkerMatches,
      registryHasPatterns,
      ...(inspection.state ? { state: inspection.state } : {}),
      stateExists: inspection.stateExists,
      ...(inspection.stateMtimeNs !== undefined ? { stateMtimeNs: inspection.stateMtimeNs } : {}),
      inspection,
    };
    this.lastRefreshResult = result;
    return result;
  }

  refresh(): void {
    this.refreshResult();
  }

  private batchSnapshot(): RedactionSnapshot {
    this.refreshRegistry();
    if (!this.memoryPending && this.scrubBase) {
      const paths = scrubPaths(this.scrubBase);
      let entries: string[] = [];
      try { entries = readdirSync(paths.dir); } catch { entries = []; }
      const prefix = `${paths.prefix}-`;
      const stateName = basename(paths.state);
      const hasPendingEntry = entries.some((entry) => entry.startsWith(prefix) && entry !== stateName);
      if (!hasPendingEntry) return this.diskSnapshot;
    }
    const result = this.refreshResult();
    return this.ensureReadable(result);
  }

  refreshOnce(): RedactionSnapshot {
    return this.batchSnapshot();
  }

  private ensureReadable(result: PrivacyRefreshResult): RedactionSnapshot {
    if (result.pendingUnknown) throw privacyPendingUnknownError();
    return result.snapshot;
  }

  get size(): number {
    const result = this.refreshResult();
    return this.ensureReadable(result).patterns.length;
  }

  get hasPhysicalNewlineSecret(): boolean {
    const result = this.refreshResult();
    return this.ensureReadable(result).physicalNewline;
  }

  usesCharacter(character: string): boolean {
    const result = this.refreshResult();
    return this.ensureReadable(result).characters.has(fingerprintText(character));
  }

  usesCharacterWithSnapshot(snapshot: RedactionSnapshot, character: string): boolean {
    return snapshot.characters.has(fingerprintText(character));
  }

  registryFingerprint(): string {
    this.refreshRegistry();
    return this.inspectionFingerprint();
  }

  snapshot(): RedactionSnapshot {
    return this.ensureReadable(this.refreshResult());
  }

  liveSnapshot(): RedactionSnapshot {
    return this.snapshot();
  }

  pendingSnapshot(): RedactionSnapshot {
    const result = this.refreshResult();
    if (!result.pending) return snapshotFromParts([], [], false);
    return snapshotFromParts(result.pending.pendingPatterns, result.pending.pendingCharacters, result.pending.pendingPhysicalNewline);
  }

  withSnapshot<T>(fn: (snapshot: RedactionSnapshot) => T): T {
    return fn(this.batchSnapshot());
  }

  redactLines(lines: string[]): string[] {
    const snapshot = this.batchSnapshot();
    return lines.map((line) => redactWithSnapshot(snapshot, line));
  }

  persistRegistry(snapshot: RedactionSnapshot): void {
    const content: RedactionFile = {
      version: 1,
      patterns: [...snapshot.patterns],
      characters: [...snapshot.characters].sort(),
      physicalNewline: snapshot.physicalNewline,
    };
    mkdirSync(dirname(this.file), { recursive: true });
    if (!this.initialized) this.ensureInitialized();
    const temp = join(dirname(this.file), `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, `${JSON.stringify(content)}\n`, { flag: 'wx', mode: 0o600 });
      renameSync(temp, this.file);
      const info = lstatSync(this.file, { bigint: true });
      this.requireRegularFile(info);
      this.signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
      this.diskSnapshot = snapshotFromDisk(content.patterns, content.characters, content.physicalNewline);
      this.diskFingerprintCache = registryFingerprint(this.diskSnapshot);
      this.inspectionCache = null;
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }

  mergePendingRegistration(
    pendingPatterns: RedactionPattern[],
    pendingCharacters: Iterable<string>,
    pendingPhysicalNewline: boolean,
  ): void {
    const generation = this.memoryPending?.generation ?? 1;
    this.memoryPending = withPendingGeneration(this.memoryPending, generation, {
      patterns: pendingPatterns,
      characters: [...pendingCharacters],
      physicalNewline: pendingPhysicalNewline,
    });
  }

  setMemoryPending(pending: PendingData | null): void {
    this.memoryPending = pending;
  }

  getMemoryPending(): PendingData | null {
    return this.memoryPending;
  }

  clearMemoryPending(generation?: number): void {
    if (generation === undefined) {
      this.memoryPending = null;
      return;
    }
    if (this.memoryPending && this.memoryPending.generation <= generation) this.memoryPending = null;
  }

  private nextGenerationFor(result: PrivacyRefreshResult, existingPending: PendingData | null): number {
    const inspectionNext = result.inspection.nextGeneration;
    const memoryNext = existingPending ? existingPending.generation + 1 : 1;
    const stateNext = (result.state?.completedGeneration ?? 0) + 1;
    return Math.max(inspectionNext, memoryNext, stateNext);
  }

  registerWithResult(texts: string[]): RegisterResult {
    const result = this.refreshResult();
    if (result.pendingUnknown) throw privacyPendingUnknownError();
    if (result.journalCorrupt) throw privacyJournalCorruptError();
    const effective = result.snapshot;
    const registration = registerTexts(effective, texts);
    const noChange = !registration.patternsChanged && !registration.charactersChanged && !registration.physicalNewlineChanged;
    if (noChange) {
      if (result.pending && this.scrubBase) {
        const target = snapshotFromParts(
          [...result.diskSnapshot.patterns, ...result.pending.pendingPatterns],
          [...result.diskSnapshot.characters, ...result.pending.pendingCharacters],
          result.diskSnapshot.physicalNewline || result.pending.pendingPhysicalNewline,
        );
        if (registryFingerprint(target) !== result.diskFingerprint) this.persistRegistry(target);
        const finalized = finalizeScrubGeneration(
          this.scrubBase,
          result.pending.generation,
          registryFingerprint(target),
          () => this.registryFingerprint() === registryFingerprint(target),
        );
        if (finalized) this.clearMemoryPending(result.pending.generation);
      }
      return registration;
    }

    const previousPending = result.pending;
    let pending: PendingData | null = null;
    if (this.scrubBase) {
      const paths = scrubPaths(this.scrubBase);
      const generation = this.nextGenerationFor(result, previousPending);
      pending = withPendingGeneration(previousPending, generation, {
        operation: 'secrets',
        patterns: registration.snapshot.patterns,
        characters: [...registration.snapshot.characters],
        physicalNewline: registration.snapshot.physicalNewline,
        freezeCount: previousPending?.freezeCount ?? 0,
      });
      writePendingSequence(paths, pending, previousPending);
      this.memoryPending = pending;
    }
    this.persistRegistry(registration.snapshot);
    if (this.scrubBase && pending) {
      finalizeScrubGeneration(this.scrubBase, pending.generation, registryFingerprint(registration.snapshot));
      this.clearMemoryPending(pending.generation);
    }
    return registration;
  }

  register(texts: string[]): void {
    const values = texts.filter((text) => typeof text === 'string' && text.length > 0);
    if (!values.length) return;
    this.registerWithResult(values);
  }

  contains(text: string): boolean {
    const result = this.refreshResult();
    const snapshot = this.ensureReadable(result);
    return containsWithSnapshot(snapshot, text);
  }

  containsAcrossRecords(text: string): boolean {
    const result = this.refreshResult();
    const snapshot = this.ensureReadable(result);
    return containsAcrossRecordsWithSnapshot(snapshot, text);
  }

  marker(candidates?: readonly string[]): string {
    const result = this.refreshResult();
    const snapshot = this.ensureReadable(result);
    if (!candidates) return snapshot.marker;
    return solveMarker(snapshot.patterns, snapshot.characters, candidates);
  }

  redact(text: string, marker?: string): string {
    const result = this.refreshResult();
    const snapshot = this.ensureReadable(result);
    return redactWithSnapshot(snapshot, text, marker ?? snapshot.marker);
  }

  // ── 恢复/变更入口（供 Logger/ErrorStore 编排使用）──────────────────────────

  preparePendingForNewGeneration(
    texts: string[],
    options: {
      operation?: string;
      sessionId?: string;
      forceNewGeneration?: boolean;
      sessionIdHashes?: string[];
    } = {},
  ): {
    result: PrivacyRefreshResult;
    registration: RegisterResult;
    pending: PendingData | null;
    changed: boolean;
    generation?: number;
  } {
    const result = this.refreshResult();
    if (result.pendingUnknown) throw privacyPendingUnknownError();
    if (result.journalCorrupt) throw privacyJournalCorruptError();
    const registration = registerTexts(result.snapshot, texts);
    const changed = registration.patternsChanged || registration.charactersChanged || registration.physicalNewlineChanged;
    const sessionHashes = options.sessionId !== undefined
      ? sessionIdHashForms(options.sessionId, registration.snapshot)
      : [];
    const mergedSessionHashes = [...new Set([...(options.sessionIdHashes ?? []), ...sessionHashes])];
    const newSessionOperation = Boolean(options.operation) && options.operation !== 'secrets' && options.operation !== 'migration';
    const needNew = changed || options.forceNewGeneration || newSessionOperation || !result.pending;
    if (!needNew) {
      return { result, registration, pending: result.pending, changed, ...(result.pending ? { generation: result.pending.generation } : {}) };
    }
    const previousPending = result.pending;
    const generation = this.nextGenerationFor(result, previousPending);
    const pending = withPendingGeneration(previousPending, generation, {
      operation: options.operation ?? 'secrets',
      patterns: registration.snapshot.patterns,
      characters: [...registration.snapshot.characters],
      physicalNewline: registration.snapshot.physicalNewline,
      sessionIdHashes: mergedSessionHashes,
      freezeCount: previousPending?.freezeCount ?? 0,
    });
    if (!this.scrubBase) {
      throw new Error('隐私脱敏未配置挂起日志目录');
    }
    writePendingSequence(scrubPaths(this.scrubBase), pending, previousPending);
    this.memoryPending = pending;
    return { result, registration, pending, changed, generation };
  }

  registerAndPersist(texts: string[]): RegisterResult {
    const result = this.refreshResult();
    if (result.pendingUnknown) throw privacyPendingUnknownError();
    if (result.journalCorrupt) throw privacyJournalCorruptError();
    const registration = registerTexts(result.snapshot, texts);
    const changed = registration.patternsChanged || registration.charactersChanged || registration.physicalNewlineChanged;
    if (changed) this.persistRegistry(registration.snapshot);
    return registration;
  }

  finalizePending(generation: number, fingerprint: string, checkFingerprint?: () => boolean): boolean {
    if (!this.scrubBase) return true;
    const completed = finalizeScrubGeneration(this.scrubBase, generation, fingerprint, checkFingerprint);
    if (completed) this.clearMemoryPending(generation);
    return completed;
  }

  recoverPendingScrub(opts: { confirmCorrupt?: boolean; warnings?: (error: Error) => void } = {}): void {
    this.recoverPending(opts);
  }

  recoverPending(opts: { confirmCorrupt?: boolean; warnings?: (error: Error) => void } = {}): void {
    if (!this.scrubBase) return;
    const result = this.refreshResult();
    const inspection = result.inspection;
    if (!inspection.pendingFilesExist && !inspection.pendingUnknown) return;
    if ((inspection.pendingUnknown || inspection.journalCorrupt) && opts.confirmCorrupt !== true) {
      throw inspection.pendingUnknown ? privacyPendingUnknownError() : privacyJournalCorruptError();
    }
    if (opts.confirmCorrupt === true && (inspection.pendingUnknown || inspection.journalCorrupt)) {
      const paths = scrubPaths(this.scrubBase);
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
      opts.warnings?.(new Error(warnings.join('；')));
      const mergedSnapshot = snapshotFromParts(
        [...result.diskSnapshot.patterns, ...result.snapshot.patterns],
        [...result.diskSnapshot.characters, ...result.snapshot.characters],
        result.diskSnapshot.physicalNewline || result.snapshot.physicalNewline,
      );
      if (registryFingerprint(mergedSnapshot) !== result.diskFingerprint) this.persistRegistry(mergedSnapshot);
      writeScrubState(paths, {
        v: 2,
        completedGeneration,
        registryFingerprint: registryFingerprint(mergedSnapshot),
        completedAt: Date.now(),
        corruptRecovery: true,
      });
      quarantineResidualFiles(paths, inspection.residualFiles, {
        warnings: [
          { type: 'lost_pending_patterns', message: warnings[0]! },
          { type: 'lost_pending_sessions', message: warnings[1]! },
        ],
      });
      this.memoryPending = null;
      this.refreshResult();
      return;
    }
    // 正常 pending/migration：由上层 store 执行回填与完成写序。
  }
}
