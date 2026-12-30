import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { schedulePrivacyRecovery } from '../electron/main/runtime.js';
import { Logger, markFirstPaint } from '../electron/main/logger.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

describe('P0-A privacy recovery scheduling', () => {
  it('uses async flushPendingScrub and never sync recoverPendingScrub during scheduled recovery', async () => {
    let flushCalls = 0;
    let recoverCalls = 0;
    const logger = {
      hasPendingScrub: () => true,
      flushPendingScrub: async () => { flushCalls += 1; },
      recoverPendingScrub: () => { recoverCalls += 1; },
    };
    const cancel = schedulePrivacyRecovery({ logger }, { delayMs: 0, retryIntervalMs: 60_000 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(flushCalls).toBe(1);
      expect(recoverCalls).toBe(0);
    } finally {
      cancel();
    }
  });

  it('schedules main-process recovery only after window show and first paint mark', () => {
    const source = readFileSync(join(process.cwd(), 'apps/desktop/electron/main/index.ts'), 'utf8');
    const showIndex = source.indexOf('win.show()');
    const paintIndex = source.indexOf('markFirstPaint()');
    const scheduleIndex = source.indexOf('schedulePrivacyRecovery(');
    expect(showIndex).toBeGreaterThan(0);
    expect(paintIndex).toBeGreaterThan(showIndex);
    expect(scheduleIndex).toBeGreaterThan(paintIndex);
    expect(source.match(/schedulePrivacyRecovery\(/g)).toHaveLength(1);
  });
  it('scheduleMemoryPromptLogCleanup defers actual runMemoryPromptCleanupAsync chain until markFirstPaint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'privacy-schedule-log-'));
    const logger = new Logger(dir, false);
    let calls = 0;
    (logger as unknown as { runMemoryPromptCleanupAsync: () => Promise<void> }).runMemoryPromptCleanupAsync = async () => {
      calls += 1;
    };
    logger.scheduleMemoryPromptLogCleanup();
    expect(calls).toBe(0);
    markFirstPaint();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
  });

});
