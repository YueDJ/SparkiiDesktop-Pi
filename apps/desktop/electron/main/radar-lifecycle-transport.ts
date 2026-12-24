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
    return {
      status: response.error.status ?? 0,
      data: {
        error: {
          code: response.error.code,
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
  rt.radarLifecycle?.setAttachmentCleaner(async (accountKey, tenderId) => {
    if (!rt.radarAttachments) return;
    const principal = rt.agentDataSessions?.currentDesktop(rt.subject.userId);
    if (!principal) return;
    if (tenderId) await rt.radarAttachments.clearTenderAttachments(accountKey, tenderId, principal);
    else await rt.radarAttachments.clearAccountAttachments(accountKey, principal);
  });
}
