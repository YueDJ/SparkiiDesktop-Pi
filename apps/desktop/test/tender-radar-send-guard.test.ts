import { describe, expect, it, vi } from 'vitest';
import { createSendGuard } from '../agents/tender-radar/surface/send-guard.js';

function guard(overrides: Partial<Parameters<typeof createSendGuard>[0]> = {}) {
  let epoch = 4;
  const input = {
    isChanging: () => false,
    isBlocked: () => false,
    ensureSession: vi.fn(async () => 'session-1'),
    epoch: () => epoch,
    ...overrides,
  };
  return { run: createSendGuard(input), input, bump: () => { epoch += 1; } };
}

describe('radar chat send guard', () => {
  it('sends into the session that the guard opened', async () => {
    const { run, input } = guard();
    await expect(run()).resolves.toEqual({ ok: true, sessionId: 'session-1' });
    expect(input.ensureSession).toHaveBeenCalledTimes(1);
  });
  it('refuses while a privacy flip is in flight', async () => {
    const { run, input } = guard({ isChanging: () => true });
    await expect(run()).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('切换') });
    expect(input.ensureSession).not.toHaveBeenCalled();
  });
  it('refuses after a failed revocation until the user fixes the privacy state', async () => {
    const { run, input } = guard({ isBlocked: () => true });
    await expect(run()).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('未完成') });
    expect(input.ensureSession).not.toHaveBeenCalled();
  });
  it('refuses when no session can be opened', async () => {
    const { run } = guard({ ensureSession: async () => null });
    await expect(run()).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('暂不可用') });
  });
  it('refuses when the privacy epoch changed while the session was opening', async () => {
    let changed = false;
    let epoch = 4;
    const run = createSendGuard({
      isChanging: () => false,
      isBlocked: () => false,
      ensureSession: async () => { changed = true; epoch += 1; return 'session-1'; },
      epoch: () => (changed ? epoch + 1 : epoch),
    });
    await expect(run()).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('已变更') });
  });
});
