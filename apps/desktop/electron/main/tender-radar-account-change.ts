import type { AgentDataPrincipal } from './agent-data-service.js';
import type { PlatformAccountChange } from './platform-session.js';
import type { RadarCapabilityProbe } from './radar-capability-probe.js';
import type { RadarLifecycleService } from './radar-lifecycle-service.js';
import type { RadarSyncCoordinator } from './radar-sync-coordinator.js';
import type { TenderRadarAttachmentCache } from './tender-radar-attachment-cache.js';
import type { TenderRadarViewSnapshots } from './tender-radar-view-snapshot.js';

export interface RadarAccountChangeDeps {
  lifecycle?: RadarLifecycleService;
  capabilities?: RadarCapabilityProbe;
  syncCoordinator?: RadarSyncCoordinator;
  attachments?: TenderRadarAttachmentCache;
  snapshots?: TenderRadarViewSnapshots;
  principal?: AgentDataPrincipal;
  /** Optional logger; receives code/count only (never paths/account plaintext). */
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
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
  // Abort any in-flight sync/requests first so an old account's result can never land after cleanup.
  deps.syncCoordinator?.abortAll();
  deps.snapshots?.clearAll();
  deps.capabilities?.clear();
  const previous = change.previousAccountKey;
  const next = change.nextAccountKey;
  // 401/auth_failure keeps the cloud cache rows (read-only stale cache); only switch/logout clears it.
  const switching = Boolean(previous && previous !== next) && change.reason !== 'auth_failure';
  let accountAttachmentsCleared = true;
  // Delete bytes + attachment index BEFORE metadata cleanup; on byte failure keep the index
  // rows for retry and skip the lifecycle attachment-index delete for this account.
  if (deps.principal && deps.attachments && switching) {
    try {
      await deps.attachments.clearAccountAttachments(previous!, deps.principal, change.reason);
    } catch (error) {
      accountAttachmentsCleared = false;
      const code = typeof (error as { code?: unknown })?.code === 'string'
        ? (error as { code: string }).code : 'ATTACHMENT_CLEANUP_FAILED';
      deps.log?.('warn', 'radar_account_attachment_cleanup_failed', { reason: change.reason, code, count: 1 });
    }
  }
  if (switching) deps.lifecycle?.handleAccountChange(previous, next, { includeAttachmentIndex: accountAttachmentsCleared });
  else deps.lifecycle?.emitCacheChanged({ reason: 'account-changed' });
  if (deps.principal && deps.attachments && (switching || change.reason === 'logout' || change.reason === 'auth_failure')) {
    try {
      await deps.attachments.clearLegacyPaths(deps.principal);
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === 'string'
        ? (error as { code: string }).code : 'ATTACHMENT_LEGACY_CLEANUP_FAILED';
      deps.log?.('warn', 'radar_legacy_attachment_cleanup_failed', { reason: change.reason, code, count: 1 });
    }
  }
}
