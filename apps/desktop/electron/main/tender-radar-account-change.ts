import type { AgentDataPrincipal } from './agent-data-service.js';
import type { PlatformAccountChange } from './platform-session.js';
import type { RadarCapabilityProbe } from './radar-capability-probe.js';
import type { RadarLifecycleService } from './radar-lifecycle-service.js';
import type { TenderRadarAttachmentCache } from './tender-radar-attachment-cache.js';
import type { TenderRadarViewSnapshots } from './tender-radar-view-snapshot.js';

export interface RadarAccountChangeDeps {
  lifecycle?: RadarLifecycleService;
  capabilities?: RadarCapabilityProbe;
  attachments?: TenderRadarAttachmentCache;
  snapshots?: TenderRadarViewSnapshots;
  principal?: AgentDataPrincipal;
}

/**
 * Account switch / logout cleanup (desktop design §3.8):
 *  - never touches user buckets or project.json / privacy;
 *  - clears view snapshots and per-account capability state;
 *  - clears the previous account's rebuildable cloud cache + attachment bytes/index;
 *  - clears unowned legacy attachment paths on logout/switch.
 * Emits `radar-cache-changed` with `reason: 'account-changed'` (no userId). The
 * renderer clears its account-scoped project-list cache on that event.
 */
export async function handleRadarAccountChange(
  deps: RadarAccountChangeDeps,
  change: PlatformAccountChange,
): Promise<void> {
  deps.snapshots?.clearAll();
  deps.capabilities?.clear();
  const previous = change.previousAccountKey;
  const next = change.nextAccountKey;
  const switching = Boolean(previous && previous !== next);
  if (switching) deps.lifecycle?.handleAccountChange(previous, next);
  else deps.lifecycle?.emitCacheChanged({ reason: 'account-changed' });
  if (deps.principal && deps.attachments) {
    if (switching) {
      await deps.attachments.clearAccountAttachments(previous!, deps.principal).catch(() => undefined);
    }
    if (switching || change.reason === 'logout' || change.reason === 'auth_failure') {
      await deps.attachments.clearLegacyPaths(deps.principal).catch(() => undefined);
    }
  }
}
