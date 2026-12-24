/**
 * Main-process network-recovery trigger wiring (desktop design §3.2 / §3.7).
 *
 * Electron's `net` module has no online event; poll `net.online` and detect the
 * offline→online edge (same pattern as update-bootstrap.ts), then ask the radar
 * sync coordinator to run its online recovery trigger exactly once.
 */
export interface RadarNetworkProbe {
  readonly online: boolean;
}

export interface RadarNetworkRecoveryOptions {
  net?: RadarNetworkProbe;
  coordinator?: { notifyOnline(): Promise<unknown> | unknown };
  pollMs?: number;
  setTimer?: (ms: number, fn: () => void) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export const RADAR_NETWORK_POLL_MS = 30_000;

export function startRadarNetworkRecovery(options: RadarNetworkRecoveryOptions): { stop(): void; pollNow(): void } {
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? RADAR_NETWORK_POLL_MS));
  const setTimer = options.setTimer ?? ((ms, fn) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  });
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let stopped = false;
  let timer: unknown;
  let lastOnline = options.net?.online ?? true;

  const schedule = (): void => {
    if (stopped || !options.net) return;
    timer = setTimer(pollMs, () => { timer = undefined; poll(); });
  };
  const poll = (): void => {
    if (stopped || !options.net) return;
    const online = options.net.online;
    if (online && !lastOnline) {
      try { void Promise.resolve(options.coordinator?.notifyOnline()).catch(() => undefined); }
      catch { /* trigger failure must not stop network polling */ }
    }
    lastOnline = online;
    schedule();
  };

  if (options.net) lastOnline = options.net.online;
  schedule();
  return {
    stop(): void {
      stopped = true;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
    },
    pollNow(): void { poll(); },
  };
}
