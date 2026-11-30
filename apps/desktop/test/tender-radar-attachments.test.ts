// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPENABLE_EXTENSIONS, isTrustedAttachmentSender, openableExtension, sanitizeAttachmentName, writeAttachmentForOpen } from '../electron/main/open-attachment.js';
import { OPENABLE_ATTACHMENT_EXTENSIONS, openableInPlace } from '../agents/tender-radar/surface/model.js';
import { previewKindOf } from '../agents/tender-radar/surface/components/document-preview.js';
import { TenderRadarViewSnapshots, sanitizeViewSnapshot } from '../electron/main/tender-radar-view-snapshot.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-attach-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('open attachment in place', () => {
  it('writes the bytes with their real name and hands the file to the OS', async () => {
    const root = tempDir();
    const open = vi.fn(async () => '');
    const result = await writeAttachmentForOpen({ name: '需求 说明.pdf', bytes: new Uint8Array([1, 2, 3]) }, root, open);
    expect(result.ok).toBe(true);
    const path = (result as { ok: true; path: string }).path;
    expect(path.endsWith('需求 说明.pdf')).toBe(true);
    expect([...readFileSync(path)]).toEqual([1, 2, 3]);
    // Windows does not honour POSIX mode bits; the 0600 write option still applies on macOS/Linux.
    expect(statSync(path).isFile()).toBe(true);
    expect(open).toHaveBeenCalledWith(path);
  });
  it('accepts ArrayBuffer payloads and rejects empty ones', async () => {
    const root = tempDir();
    const open = vi.fn(async () => '');
    await expect(writeAttachmentForOpen({ name: 'a.txt', bytes: new Uint8Array([9]).buffer }, root, open)).resolves.toMatchObject({ ok: true });
    await expect(writeAttachmentForOpen({ name: 'a.txt', bytes: new Uint8Array([]) }, root, open)).resolves.toMatchObject({ ok: false });
  });
  it('refuses executables, path tricks and oversized files', async () => {
    const root = tempDir();
    const open = vi.fn(async () => '');
    await expect(writeAttachmentForOpen({ name: 'setup.exe', bytes: new Uint8Array([1]) }, root, open)).resolves.toMatchObject({ ok: false });
    await expect(writeAttachmentForOpen({ name: '..\\..\\evil.pdf', bytes: new Uint8Array([1]) }, root, open)).resolves.toMatchObject({ ok: true });
    const opened = open.mock.calls.at(-1)?.[0] ?? '';
    expect(opened.startsWith(root)).toBe(true);
    await expect(writeAttachmentForOpen({ name: 'big.pdf', bytes: new Uint8Array(33 * 1024 * 1024) }, root, open)).resolves.toMatchObject({ ok: false });
    expect(open).toHaveBeenCalledTimes(1);
  });
  it('only accepts the app window as the attachment opener', () => {
    expect(isTrustedAttachmentSender(7, 7)).toBe(true);
    expect(isTrustedAttachmentSender(7, 8)).toBe(false);
    expect(isTrustedAttachmentSender(undefined, 7)).toBe(false);
    expect(isTrustedAttachmentSender(7, undefined)).toBe(false);
  });
  it('keeps long but valid names openable', () => {
    expect(sanitizeAttachmentName(`${'a'.repeat(200)}.pdf`)?.endsWith('.pdf')).toBe(true);
  });
  it('sanitizes display names and extensions', () => {
    expect(sanitizeAttachmentName(' a:b*c?.pdf ')).toBe('a b c .pdf');
    expect(sanitizeAttachmentName('..')).toBeNull();
    expect(sanitizeAttachmentName(42)).toBeNull();
    expect(openableExtension('x.PDF')).toBe('pdf');
    expect(openableExtension('x.exe')).toBeNull();
  });
});

describe('attachment capability parity', () => {
  it('keeps the renderer allowlist identical to the main-process one', () => {
    expect([...OPENABLE_ATTACHMENT_EXTENSIONS].sort()).toEqual([...OPENABLE_EXTENSIONS].sort());
    expect(openableInPlace('需求.pdf')).toBe(true);
    expect(openableInPlace('setup.exe')).toBe(false);
    expect(openableInPlace('archive.rar')).toBe(false);
  });
  it('maps previews without pretending rtf is a Word document', () => {
    expect(previewKindOf('a.pdf')).toBe('pdf');
    expect(previewKindOf('a.DOCX')).toBe('docx');
    expect(previewKindOf('a.rtf')).toBe('txt');
    expect(previewKindOf('a.txt')).toBe('txt');
    expect(previewKindOf('a.png')).toBe('image');
    expect(previewKindOf('a.xlsx')).toBeNull();
  });
});

describe('tender radar view snapshots', () => {
  it('requires a session owner and bounded payloads', () => {
    const snapshots = new TenderRadarViewSnapshots();
    expect(snapshots.set('desktop:user', {})).toMatchObject({ ok: false });
    expect(snapshots.set('session:s1', null)).toMatchObject({ ok: false });
    expect(snapshots.set('session:s1', { blob: 'x'.repeat(65 * 1024) })).toMatchObject({ ok: false });
    expect(snapshots.set('session:s1', { visible: [] })).toMatchObject({ ok: true });
    expect(snapshots.size).toBe(1);
  });
  it('evicts the oldest projections once the per-principal cap is reached', () => {
    const snapshots = new TenderRadarViewSnapshots();
    for (let index = 0; index < 70; index += 1) snapshots.set(`session:s${index}`, { visible: [] });
    expect(snapshots.size).toBeLessThanOrEqual(64);
    expect(snapshots.get('session:s69')).toBeTruthy();
    expect(snapshots.get('session:s0')).toBeUndefined();
  });
  it('expires snapshots after ten minutes and clears everything on demand', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T10:00:00Z'));
    const snapshots = new TenderRadarViewSnapshots();
    snapshots.set('session:s1', { visible: [] });
    expect(snapshots.get('session:s1')).toBeTruthy();
    vi.setSystemTime(new Date('2026-11-30T10:11:00Z'));
    expect(snapshots.get('session:s1')).toBeUndefined();
    snapshots.set('session:s2', { visible: [] });
    snapshots.clearAll();
    expect(snapshots.size).toBe(0);
  });
  it('never ships aggregates for a private-only scope while the switch is off', () => {
    const snapshot = sanitizeViewSnapshot(
      { scope: 'private', counts: { visible: 12, total: 12, strong: 4, dueWithin7d: 2, following: 5 }, visible: [], hiddenPrivateItems: 12 },
      { privateModelAllowed: false, personalContextAllowed: false },
    );
    expect(snapshot?.counts).toEqual({ visible: 0, total: 0, strong: 0, dueWithin7d: 0, following: 0 });
    expect(snapshot?.hiddenPrivateItems).toBe(12);
  });
  it('keeps aggregates for allowed rows and reports withheld rows', () => {
    const snapshot = sanitizeViewSnapshot(
      { scope: 'all', counts: { visible: 2, total: 2, strong: 1, dueWithin7d: 0, following: 0 }, visible: [{ id: 'T-1', title: '团队', hasDetail: false }], hiddenPrivateItems: 3 },
      { privateModelAllowed: false, personalContextAllowed: false },
    );
    expect(snapshot?.counts.total).toBe(2);
    expect(snapshot?.counts.visible).toBe(2);
    expect(snapshot?.hiddenPrivateItems).toBe(3);
  });
  it('trims to 30 rows and reports truncation against the reported total', () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({ id: `T-${index}`, title: `商机 ${index}`, hasDetail: false }));
    const snapshot = sanitizeViewSnapshot(
      { visible: rows, counts: { visible: 40, total: 40, strong: 0, dueWithin7d: 0, following: 0 } },
      { privateModelAllowed: false, personalContextAllowed: false },
    );
    expect(snapshot?.visible).toHaveLength(30);
    expect(snapshot?.truncated).toBe(true);
    expect(snapshot?.counts.visible).toBe(40);
  });
  it('recomputes age and echoes the persisted privacy flags instead of the renderer claim', () => {
    const snapshot = sanitizeViewSnapshot(
      {
        visible: [{ id: 'T-1', title: '团队商机', hasDetail: false }, { id: 'M-1', title: '我的商机', hasDetail: false, private: true }],
        privacy: { privateModelAllowed: true, personalContextAllowed: true },
        ui: { view: 'list' },
        notes: ['ignored'],
      },
      { privateModelAllowed: false, personalContextAllowed: false },
      { revision: 3, capturedAt: Date.now() - 5_000 },
    );
    expect(snapshot?.revision).toBe(3);
    expect(snapshot?.ageMs).toBeGreaterThanOrEqual(5_000);
    expect(snapshot?.privacy).toEqual({ privateModelAllowed: false, personalContextAllowed: false });
    expect(snapshot?.visible.map((row) => row.id)).toEqual(['T-1']);
    expect(snapshot).not.toHaveProperty('notes');
  });
});
