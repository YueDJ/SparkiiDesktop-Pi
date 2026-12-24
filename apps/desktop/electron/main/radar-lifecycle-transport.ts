import type { ExternalServiceHub } from './external-service.js';
import type { RadarSyncRequester } from './radar-lifecycle-service.js';
import type { Runtime } from './runtime.js';

const SYNC_OWNER = 'system:radar-sync';

/** Route main-process delta/detail reads through the same hub as renderer reads (401/403/audit rules). */
export function hubRadarRequester(hub: ExternalServiceHub): RadarSyncRequester {
  return async (request) => {
    const response = await hub.request(SYNC_OWNER, 'tender-radar', {
      method: request.method,
      path: request.path,
      ...(request.query ? { query: request.query } : {}),
      ...(request.headers ? { headers: request.headers } : {}),
      maxRetries: 0,
    });
    if (response.ok) return { status: response.status, data: response.data, headers: response.headers };
    const rawCode = response.error.code;
    // Hub maps radar ACCESS_DISABLED to PLATFORM_ACCESS_DISABLED; restore the contract code
    // for sync state while keeping the original hub code (B7).
    const code = rawCode === 'PLATFORM_ACCESS_DISABLED' ? 'ACCESS_DISABLED' : rawCode;
    return {
      status: response.error.status ?? 0,
      data: {
        error: {
          code,
          originalCode: rawCode,
          message: response.error.message,
          ...(response.error.current !== undefined ? { current: response.error.current } : {}),
        },
      },
      headers: {},
    };
  };
}

export function wireRadarLifecycleTransport(rt: Runtime, hub: ExternalServiceHub): void {
  rt.radarLifecycle?.setSyncRequester(hubRadarRequester(hub));
  rt.radarLifecycle?.setAttachmentCleaner(async (accountKey, tenderId, reason) => {
    if (!rt.radarAttachments) return { ok: true };
    const principal = rt.agentDataSessions?.currentDesktop(rt.subject.userId);
    if (!principal) return { ok: false, failedCount: 1, failureCodes: { PRINCIPAL_UNAVAILABLE: 1 } };
    if (tenderId) {
      // P1-5 frozen protocol: delete bytes first, drop index only on success, keep rows on failure.
      return await rt.radarAttachments.clearTenderAttachments(accountKey, tenderId, principal, reason ?? 'tender-removed');
    }
    try {
      await rt.radarAttachments.clearAccountAttachments(accountKey, principal, reason ?? 'account-cleanup');
      return { ok: true };
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === 'string' && (error as { code: string }).code
        ? (error as { code: string }).code : 'ATTACHMENT_CLEANUP_FAILED';
      return { ok: false, failedCount: 1, failureCodes: { [code]: 1 } };
    }
  });
}
