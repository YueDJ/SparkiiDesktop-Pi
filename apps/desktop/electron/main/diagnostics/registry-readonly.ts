// Read-only privacy registry loaders for diagnostics (W1).
// Never creates directories/files/tombstones and never mutates source files.
import Database from 'better-sqlite3';
import { existsSync, lstatSync, readFileSync, type BigIntStats } from 'node:fs';
import {
  mergeSnapshotParts,
  snapshotFromParts,
  type RedactionPattern,
  type RedactionSnapshot,
} from '@sparkii/approval';

export const PRIVACY_REGISTRY_ERROR_CODE = 'DIAG_PRIVACY_VERIFY_FAILED';

export class PrivacyRegistryError extends Error {
  readonly code = PRIVACY_REGISTRY_ERROR_CODE;
  constructor(domain: string) {
    super(`privacy registry unavailable or invalid (${domain})`);
    this.name = 'PrivacyRegistryError';
  }
}

function fail(domain: string): never {
  throw new PrivacyRegistryError(domain);
}

function lstatOptional(file: string): BigIntStats | undefined {
  try {
    return lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    fail('lstat');
  }
}

function assertRegularFile(info: BigIntStats): void {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) fail('unsafe-file');
}

function parsePatterns(raw: unknown): RedactionPattern[] {
  if (!Array.isArray(raw)) fail('patterns');
  const patterns: RedactionPattern[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') fail('pattern-shape');
    const rec = item as Record<string, unknown>;
    if (typeof rec.hash !== 'string' || !/^[0-9a-f]{64}$/.test(rec.hash)) fail('pattern-hash');
    if (!Number.isSafeInteger(rec.length) || (rec.length as number) <= 0) fail('pattern-length');
    if (rec.head !== undefined && (typeof rec.head !== 'string' || !/^[0-9a-f]{64}$/.test(rec.head))) fail('pattern-head');
    if (rec.tail !== undefined && (typeof rec.tail !== 'string' || !/^[0-9a-f]{64}$/.test(rec.tail))) fail('pattern-tail');
    patterns.push({ hash: rec.hash, length: rec.length as number });
  }
  return patterns;
}

function parseCharacters(raw: unknown): string[] {
  if (!Array.isArray(raw)) fail('characters');
  for (const item of raw) {
    if (typeof item !== 'string' || !/^[0-9a-f]{64}$/.test(item)) fail('character');
  }
  return raw as string[];
}

function buildSnapshot(patterns: RedactionPattern[], characters: Iterable<string>, physicalNewline: boolean): RedactionSnapshot {
  try {
    return snapshotFromParts(patterns, characters, physicalNewline);
  } catch {
    fail('snapshot');
  }
}

function readMarker(file: string): { exists: boolean } {
  const info = lstatOptional(file);
  if (!info) return { exists: false };
  assertRegularFile(info);
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    fail('marker-read');
  }
  if (content !== '{"version":1}\n') fail('marker-content');
  return { exists: true };
}

/**
 * Strict privacy-v1 registry loader (B1 six branches):
 *  1. registry missing + `.initialized` exists -> failClosed
 *  2. registry exists + patterns>0 + `.initialized` missing -> failClosed
 *  3. registry missing + no `.initialized` -> empty snapshot
 *  4. registry exists + 0 patterns + no `.initialized` -> allowed empty
 *  5. registry exists + 0 patterns + valid `.initialized` -> allowed empty
 *  6. corrupt/symlink/multi-link/invalid schema/marker -> failClosed
 */
export function readPrivacyV1Registry(file: string): RedactionSnapshot {
  const markerFile = `${file}.initialized`;
  const marker = readMarker(markerFile);
  const info = lstatOptional(file);
  if (!info) {
    if (marker.exists) fail('missing-registry-with-marker');
    return buildSnapshot([], [], false);
  }
  assertRegularFile(info);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail('registry-json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('registry-shape');
  const rec = parsed as Record<string, unknown>;
  if (rec.version !== 1) fail('registry-version');
  const patterns = parsePatterns(rec.patterns);
  const characters = parseCharacters(rec.characters);
  if (typeof rec.physicalNewline !== 'boolean') fail('registry-physical-newline');
  if (patterns.length > 0 && !marker.exists) fail('missing-marker-with-patterns');
  return buildSnapshot(patterns, characters, rec.physicalNewline);
}

interface AuditRegistryFile {
  patterns: RedactionPattern[];
  characters: string[];
  physicalNewline: boolean;
}

function readAuditRegistryFile(file: string): AuditRegistryFile {
  const info = lstatOptional(file);
  if (!info) return { patterns: [], characters: [], physicalNewline: false };
  assertRegularFile(info);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail('audit-registry-json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('audit-registry-shape');
  const rec = parsed as Record<string, unknown>;
  if (rec.version !== undefined && rec.version !== 1) fail('audit-registry-version');
  const patterns = parsePatterns(rec.patterns);
  const characters = parseCharacters(rec.characters);
  if (rec.physicalNewline !== undefined && typeof rec.physicalNewline !== 'boolean') {
    fail('audit-registry-physical-newline');
  }
  return {
    patterns,
    characters,
    physicalNewline: rec.physicalNewline === true,
  };
}

function sleepSync(ms: number): void {
  try {
    const buffer = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(buffer), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* short bounded retry wait */ }
  }
}

function isTransientAuditDbError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code === 'SQLITE_READONLY' || code === 'SQLITE_CANTOPEN';
}

function readAuditDbPatterns(dbPath: string | undefined): { patterns: RedactionPattern[]; characters: string[] } {
  if (!dbPath || !existsSync(dbPath)) return { patterns: [], characters: [] };
  let lastError: unknown;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    let db: Database.Database | undefined;
    try {
      const info = lstatSync(dbPath, { bigint: true });
      assertRegularFile(info);
      db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
      db.pragma('query_only = ON');
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>)
          .map((row) => String(row.name ?? '')),
      );
      const patterns = tables.has('audit_redactions')
        ? parsePatterns(db.prepare('SELECT hash, length FROM audit_redactions ORDER BY length DESC').all())
        : [];
      const rawCharacters = tables.has('audit_redaction_characters')
        ? db.prepare('SELECT hash FROM audit_redaction_characters').all()
        : [];
      const characters = parseCharacters((rawCharacters as Array<{ hash?: unknown }>).map((row) => row.hash));
      return { patterns, characters };
    } catch (error) {
      lastError = error;
      if (error instanceof PrivacyRegistryError) throw error;
      if (!isTransientAuditDbError(error) || attempt === 2) break;
      sleepSync(attempt === 0 ? 50 : 100);
    } finally {
      try { db?.close(); } catch { /* ignore close errors */ }
    }
  }
  void lastError;
  throw new PrivacyRegistryError('audit-db');
}

/** Read-only audit adapter: audit-legacy/v1 registry + audit_redactions/audit_redaction_characters union. */
export function readAuditPatternSet(
  registryFile: string,
  auditDbOrSnapshotPath?: string | null,
): RedactionSnapshot {
  const file = readAuditRegistryFile(registryFile);
  const db = readAuditDbPatterns(auditDbOrSnapshotPath ?? undefined);
  return buildSnapshot(
    [...file.patterns, ...db.patterns],
    [...file.characters, ...db.characters],
    file.physicalNewline,
  );
}

export function unionSnapshots(...snapshots: RedactionSnapshot[]): RedactionSnapshot {
  let merged = { patterns: [] as RedactionPattern[], characters: new Set<string>(), physicalNewline: false };
  for (const snapshot of snapshots) {
    merged = mergeSnapshotParts(merged, snapshot);
  }
  return buildSnapshot(merged.patterns, merged.characters, merged.physicalNewline);
}
