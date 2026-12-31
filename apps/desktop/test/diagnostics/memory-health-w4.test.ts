// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryService } from '../../electron/main/memory/service.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-memory-health-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('W4 MemoryService.privacyHealthSnapshot + deferred logger sink', () => {
  it('returns clean snapshot with array copies; non-privacy recoveryWarnings do not fail privacy health', () => {
    const dataDir = tempDir();
    const service = new MemoryService({ dataDir });
    try {
      const clean = service.privacyHealthSnapshot();
      expect(clean).toEqual({
        privacyJournalFailure: '', pendingPrivacy: false, truthBlocked: false,
        privacyRecoveryWarnings: [], recoveryWarnings: [], privacyRecoveryFailed: false,
      });
      clean.privacyRecoveryWarnings.push('external mutate');
      clean.recoveryWarnings.push('external mutate');
      const again = service.privacyHealthSnapshot();
      expect(again.privacyRecoveryWarnings).toEqual([]);
      expect(again.recoveryWarnings).toEqual([]);
      // Simulate only non-privacy MemoryStore warnings.
      (service as unknown as { recoveryWarnings: string[] }).recoveryWarnings.push('MemoryStore index rebuilt');
      const withNonPrivacy = service.privacyHealthSnapshot();
      expect(withNonPrivacy.recoveryWarnings).toContain('MemoryStore index rebuilt');
      expect(withNonPrivacy.privacyRecoveryFailed).toBe(false);
    } finally {
      service.close();
    }
  });

  it('persisted privacy write-block fails closed even without pending journals', () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, 'memory'), { recursive: true });
    writeFileSync(join(dataDir, 'memory', '.privacy-write-block.json'), JSON.stringify({ version: 1, reason: 'test' }));
    const service = new MemoryService({ dataDir });
    try {
      const snap = service.privacyHealthSnapshot();
      expect(snap.privacyJournalFailure).not.toBe('');
      expect(snap.privacyRecoveryWarnings.length).toBeGreaterThan(0);
      expect(snap.privacyRecoveryFailed).toBe(true);
    } finally {
      service.close();
    }
  });

  it('startup pending privacy recovery uses logger.redactSessionDeferred when available', () => {
    const dataDir = tempDir();
    const seed = new MemoryService({ dataDir });
    seed.addMemory({ scope: 'user', text: 'startup privacy secret', sessionId: 'sess-deferred' });
    seed.close();
    const dir = join(dataDir, 'memory', 'privacy-pending');
    mkdirSync(dir, { recursive: true });
    const digest = createHash('sha256').update('sess-deferred').digest('hex');
    writeFileSync(join(dir, `${digest}.json`), JSON.stringify({
      version: 1, sessionId: 'sess-deferred', texts: ['startup privacy secret'], memoryIds: [], workspacePaths: [],
    }));
    const redactSession = vi.fn();
    const redactSessionDeferred = vi.fn();
    const service = new MemoryService({
      dataDir,
      logger: { redactSession, redactSessionDeferred } as any,
      audit: { redactTexts: vi.fn() },
      gate: { redactTexts: vi.fn() },
      errors: { redactTexts: vi.fn() } as any,
    });
    try {
      expect(redactSessionDeferred).toHaveBeenCalledWith('sess-deferred', ['startup privacy secret']);
      expect(redactSession).not.toHaveBeenCalled();
      expect(service.privacyHealthSnapshot().pendingPrivacy).toBe(false);
    } finally {
      service.close();
    }
  });
});
