import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeScrubber } from '../electron/main/knowledge-scrub.js';

let root: string;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('P1-4 KnowledgeScrubber sweep cooperative behavior', () => {
  it('yields between files, preserves result counts and failure reporting/path', async () => {
    root = mkdtempSync(join(tmpdir(), 'sparkii-scrub-p1-'));
    const sessions = join(root, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const total = 206;
    for (let i = 0; i < total; i += 1) {
      writeFileSync(join(sessions, `s-${i}.jsonl`), JSON.stringify({
        type: 'message',
        id: `m-${i}`,
        timestamp: new Date(2027, 0, 1).toISOString(),
        message: { role: 'user', content: `knowledge body secret ${i}` },
      }) + '\n', 'utf8');
    }
    const failFile = join(sessions, 's-3.jsonl');
    const registerError = vi.fn();
    let last = performance.now();
    let maxLag = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxLag = Math.max(maxLag, now - last - 5);
      last = now;
    }, 5);
    const scrubber = new KnowledgeScrubber({
      dirs: [sessions],
      registerError,
      scrubFile: (path) => path === failFile
        ? Promise.resolve({ ok: false, changed: false, error: 'injected failure' })
        : Promise.resolve({ ok: true, changed: false }),
    });
    const result = await scrubber.sweep();
    clearInterval(timer);
    expect(result.scanned).toBe(total);
    expect(result.failed).toEqual([{ path: failFile, error: 'injected failure' }]);
    expect(result.scrubbed).toBe(0);
    expect(registerError).toHaveBeenCalledWith(expect.objectContaining({ source: 'knowledge-scrub.sweep' }));
    expect(maxLag).toBeLessThan(100);
    expect(scrubber.diagnostics()).toMatchObject({ scanned: total, failed: 1 });
  });
});
