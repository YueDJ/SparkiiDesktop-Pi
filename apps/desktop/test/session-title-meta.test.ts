import { describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteSessionTitleFallback,
  readSessionTitleFallback,
  writeSessionTitleFallback,
} from '../electron/main/contract-review/session-title-meta.js';

describe('contract session title fallback metadata', () => {
  it('persists and reads a lightweight title per session without touching content', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'title-meta-'));
    expect(await readSessionTitleFallback(dataDir, 'session-1')).toBeNull();
    await writeSessionTitleFallback(dataDir, 'session-1', '  采购合同（2026）  ');
    expect(await readSessionTitleFallback(dataDir, 'session-1')).toBe('采购合同（2026）');
    await writeSessionTitleFallback(dataDir, 'session-1', '销售合同');
    expect(await readSessionTitleFallback(dataDir, 'session-1')).toBe('销售合同');
    await deleteSessionTitleFallback(dataDir, 'session-1');
    expect(await readSessionTitleFallback(dataDir, 'session-1')).toBeNull();
  });

  it('rejects traversal/invalid session ids and empty titles', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'title-meta-safe-'));
    await expect(writeSessionTitleFallback(dataDir, '../escape', 'x')).resolves.toBeUndefined();
    await expect(writeSessionTitleFallback(dataDir, 'a/b', 'x')).resolves.toBeUndefined();
    await expect(writeSessionTitleFallback(dataDir, 'session-2', '   ')).resolves.toBeUndefined();
    expect(await readSessionTitleFallback(dataDir, '../escape')).toBeNull();
    expect(await readSessionTitleFallback(dataDir, 'session-2')).toBeNull();
  });
});
