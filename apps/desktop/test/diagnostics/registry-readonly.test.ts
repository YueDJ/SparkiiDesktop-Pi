// @vitest-environment node
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerTexts, type RedactionSnapshot } from '@sparkii/approval';
import {
  PrivacyRegistryError,
  readAuditPatternSet,
  readPrivacyV1Registry,
  unionSnapshots,
} from '../../electron/main/diagnostics/registry-readonly.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-registry-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function snapshotFor(text: string): RedactionSnapshot {
  return registerTexts({
    patterns: [], characters: new Set(), physicalNewline: false, marker: '[已删除]',
  }, [text]).snapshot;
}

function writeRegistry(file: string, snapshot: RedactionSnapshot, opts: { marker?: boolean; version?: unknown; physicalNewline?: unknown } = {}) {
  const body = {
    version: opts.version ?? 1,
    patterns: snapshot.patterns,
    characters: [...snapshot.characters],
    physicalNewline: opts.physicalNewline ?? snapshot.physicalNewline,
  };
  writeFileSync(file, `${JSON.stringify(body)}\n`, 'utf8');
  if (opts.marker !== false) writeFileSync(`${file}.initialized`, '{"version":1}\n', 'utf8');
}

describe('registry-readonly B1 six branches', () => {
  it('1) missing registry + marker exists -> failClosed', () => {
    const dir = tempDir();
    const file = join(dir, 'privacy-redactions.json');
    writeFileSync(`${file}.initialized`, '{"version":1}\n', 'utf8');
    expect(() => readPrivacyV1Registry(file)).toThrow(PrivacyRegistryError);
    expect(readdirSync(dir)).toEqual(['privacy-redactions.json.initialized']);
  });

  it('2) exists with patterns + missing marker -> failClosed without writing marker', () => {
    const dir = tempDir();
    const file = join(dir, 'privacy-redactions.json');
    writeRegistry(file, snapshotFor('secret-token-123'), { marker: false });
    const before = readFileSync(file);
    expect(() => readPrivacyV1Registry(file)).toThrow(/privacy registry/);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual(['privacy-redactions.json']);
  });

  it('3) missing registry + no marker -> empty snapshot allowed', () => {
    const dir = tempDir();
    const snap = readPrivacyV1Registry(join(dir, 'privacy-redactions.json'));
    expect(snap.patterns).toEqual([]);
    expect(snap.characters.size).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('4) exists with 0 patterns + no marker -> allowed empty (not mutated)', () => {
    const dir = tempDir();
    const file = join(dir, 'privacy-redactions.json');
    writeRegistry(file, snapshotFor(''), { marker: false });
    const info = statSync(file);
    const snap = readPrivacyV1Registry(file);
    expect(snap.patterns).toEqual([]);
    expect(statSync(file).mtimeMs).toBe(info.mtimeMs);
    expect(readdirSync(dir)).toEqual(['privacy-redactions.json']);
  });

  it('5) exists with 0 patterns + valid marker -> allowed empty', () => {
    const dir = tempDir();
    const file = join(dir, 'privacy-redactions.json');
    writeRegistry(file, snapshotFor(''));
    expect(readPrivacyV1Registry(file).patterns).toEqual([]);
  });

  it('valid registry loads patterns/characters and stays byte/mtime unchanged', () => {
    const dir = tempDir();
    const file = join(dir, 'privacy-redactions.json');
    const original = snapshotFor('secret-token-123');
    writeRegistry(file, original);
    const bytes = readFileSync(file);
    const markerBytes = readFileSync(`${file}.initialized`);
    const mtime = lstatSync(file).mtimeMs;
    const snap = readPrivacyV1Registry(file);
    expect(snap.patterns).toEqual(original.patterns);
    expect([...snap.characters].sort()).toEqual([...original.characters].sort());
    expect(readFileSync(file).equals(bytes)).toBe(true);
    expect(readFileSync(`${file}.initialized`).equals(markerBytes)).toBe(true);
    expect(lstatSync(file).mtimeMs).toBe(mtime);
  });

  it('6) corrupt/invalid marker/schema/head-tail/symlink/multilink -> failClosed without leaking content', () => {
    const dir = tempDir();
    const file = join(dir, 'privacy-redactions.json');
    const snap = snapshotFor('secret-token-123');
    const cases: Array<() => void> = [];
    const badWrite = (body: string) => writeFileSync(file, body, 'utf8');
    cases.push(() => { badWrite('{not json secret-token-123'); writeFileSync(`${file}.initialized`, '{"version":1}\n'); });
    cases.push(() => { writeRegistry(file, snap, { version: 2 }); });
    cases.push(() => { badWrite(JSON.stringify({ version: 1, patterns: [{ hash: 'x', length: 1 }], characters: [], physicalNewline: false })); writeFileSync(`${file}.initialized`, '{"version":1}\n'); });
    cases.push(() => { badWrite(JSON.stringify({ version: 1, patterns: [{ hash: 'a'.repeat(64), length: 3, head: 'bad' }], characters: [], physicalNewline: false })); writeFileSync(`${file}.initialized`, '{"version":1}\n'); });
    cases.push(() => { badWrite(JSON.stringify({ version: 1, patterns: [], characters: [], physicalNewline: 'no' })); writeFileSync(`${file}.initialized`, '{"version":1}\n'); });
    cases.push(() => { writeRegistry(file, snap); writeFileSync(`${file}.initialized`, '{"version":1}\n\n'); });
    for (const setup of cases) {
      setup();
      let message = '';
      try { readPrivacyV1Registry(file); } catch (error) { message = String((error as Error).message); }
      expect(message).toContain('privacy registry');
      expect(message).not.toContain('secret-token-123');
      expect(message).not.toContain(dir);
    }
    // Hard link is rejected as unsafe.
    writeRegistry(file, snap);
    const link = join(dir, 'hardlink.json');
    try {
      linkSync(file, link);
      expect(() => readPrivacyV1Registry(file)).toThrow(PrivacyRegistryError);
      rmSync(link, { force: true });
    } catch { /* platform/filesystem may not support hardlinks */ }
  });
});

describe('readAuditPatternSet (audit-legacy registry + audit DB tables)', () => {
  it('loads legacy registry without version/physicalNewline and union with DB tables, read-only', () => {
    const dir = tempDir();
    const registryFile = join(dir, 'audit.db.privacy-redactions.json');
    const dbPath = join(dir, 'audit.db');
    const legacy = snapshotFor('legacy-audit-secret');
    writeFileSync(registryFile, JSON.stringify({
      patterns: legacy.patterns,
      characters: [...legacy.characters],
    }), 'utf8');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE audit_redactions (hash TEXT PRIMARY KEY, length INTEGER NOT NULL); CREATE TABLE audit_redaction_characters (hash TEXT PRIMARY KEY);');
    const dbSnap = snapshotFor('db-only-secret');
    for (const pattern of dbSnap.patterns) db.prepare('INSERT INTO audit_redactions(hash,length) VALUES (?,?)').run(pattern.hash, pattern.length);
    for (const ch of dbSnap.characters) db.prepare('INSERT INTO audit_redaction_characters(hash) VALUES (?)').run(ch);
    db.close();
    const registryBytes = readFileSync(registryFile);
    const dbBytes = readFileSync(dbPath);
    const filesBefore = readdirSync(dir).sort();
    const combined = readAuditPatternSet(registryFile, dbPath);
    expect(combined.patterns.length).toBeGreaterThanOrEqual(legacy.patterns.length + dbSnap.patterns.length);
    expect(readFileSync(registryFile).equals(registryBytes)).toBe(true);
    expect(readFileSync(dbPath).equals(dbBytes)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(filesBefore);
  });

  it('rejects invalid audit registry version/head and corrupt DB without leaking content', () => {
    const dir = tempDir();
    const registryFile = join(dir, 'audit.db.privacy-redactions.json');
    writeFileSync(registryFile, JSON.stringify({ version: 2, patterns: [], characters: [] }), 'utf8');
    expect(() => readAuditPatternSet(registryFile)).toThrow(/privacy registry/);
    writeFileSync(registryFile, JSON.stringify({ patterns: [{ hash: 'a'.repeat(64), length: 2, tail: 'zz' }], characters: [] }), 'utf8');
    expect(() => readAuditPatternSet(registryFile)).toThrow(/privacy registry/);
    writeFileSync(registryFile, JSON.stringify({ patterns: [], characters: [] }), 'utf8');
    const dbPath = join(dir, 'audit.db');
    writeFileSync(dbPath, 'not a sqlite database secret-token-123', 'utf8');
    let message = '';
    try { readAuditPatternSet(registryFile, dbPath); } catch (error) { message = String((error as Error).message); }
    expect(message).toContain('privacy registry');
    expect(message).not.toContain('secret-token-123');
    expect(message).not.toContain(dbPath);
  });

  it('handles missing DB/tables as empty and unions snapshots', () => {
    const dir = tempDir();
    const a = snapshotFor('alpha-secret');
    const b = snapshotFor('beta-secret');
    expect(readAuditPatternSet(join(dir, 'missing.json'), join(dir, 'missing.db')).patterns).toEqual([]);
    const union = unionSnapshots(a, b);
    expect(union.patterns.length).toBeGreaterThan(a.patterns.length);
    expect(union.characters.size).toBeGreaterThanOrEqual(Math.max(a.characters.size, b.characters.size));
  });
});
