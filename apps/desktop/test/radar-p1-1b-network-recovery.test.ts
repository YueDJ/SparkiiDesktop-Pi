// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { RADAR_NETWORK_POLL_MS, startRadarNetworkRecovery } from '../electron/main/radar-network-recovery.js';

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimer: (ms: number, fn: () => void) => {
      seq += 1;
      timers.set(seq, { at: now + ms, fn });
      return seq;
    },
    clearTimer: (handle: unknown) => { if (typeof handle === 'number') timers.delete(handle); },
    pending: () => timers.size,
    advance: (ms: number) => {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.fn();
      }
    },
  };
}

describe('P1-1b production network recovery wiring', () => {
  it('polls net.online and calls coordinator.notifyOnline exactly once per offline→online edge; stop clears polling', async () => {
    const timers = fakeTimers();
    const net = { online: false };
    const notifyOnline = vi.fn(async () => ({ ok: true }));
    const recovery = startRadarNetworkRecovery({ net, coordinator: { notifyOnline }, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    expect(timers.pending()).toBe(1);
    timers.advance(RADAR_NETWORK_POLL_MS);
    expect(notifyOnline).not.toHaveBeenCalled();
    net.online = true;
    timers.advance(RADAR_NETWORK_POLL_MS);
    await Promise.resolve();
    expect(notifyOnline).toHaveBeenCalledTimes(1);
    // Staying online does not re-trigger.
    timers.advance(RADAR_NETWORK_POLL_MS);
    expect(notifyOnline).toHaveBeenCalledTimes(1);
    // Offline again, then online edge triggers once more.
    net.online = false;
    timers.advance(RADAR_NETWORK_POLL_MS);
    expect(notifyOnline).toHaveBeenCalledTimes(1);
    net.online = true;
    timers.advance(RADAR_NETWORK_POLL_MS);
    await Promise.resolve();
    expect(notifyOnline).toHaveBeenCalledTimes(2);
    recovery.stop();
    expect(timers.pending()).toBe(0);
    net.online = false;
    timers.advance(RADAR_NETWORK_POLL_MS);
    net.online = true;
    timers.advance(RADAR_NETWORK_POLL_MS);
    expect(notifyOnline).toHaveBeenCalledTimes(2);
  });

  it('trigger failure in notifyOnline never stops subsequent polling; no net schedules nothing', async () => {
    const timers = fakeTimers();
    const net = { online: false };
    const notifyOnline = vi.fn(async () => { throw new Error('sync failed'); });
    const recovery = startRadarNetworkRecovery({ net, coordinator: { notifyOnline }, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    net.online = true;
    timers.advance(RADAR_NETWORK_POLL_MS);
    await Promise.resolve();
    expect(notifyOnline).toHaveBeenCalledTimes(1);
    expect(timers.pending()).toBe(1);
    net.online = false;
    timers.advance(RADAR_NETWORK_POLL_MS);
    net.online = true;
    timers.advance(RADAR_NETWORK_POLL_MS);
    await Promise.resolve();
    expect(notifyOnline).toHaveBeenCalledTimes(2);
    recovery.stop();
    const noNetTimers = fakeTimers();
    const noNet = startRadarNetworkRecovery({ coordinator: { notifyOnline }, setTimer: noNetTimers.setTimer, clearTimer: noNetTimers.clearTimer });
    expect(noNetTimers.pending()).toBe(0);
    noNet.stop();
  });
});
