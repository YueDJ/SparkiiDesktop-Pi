import { ExternalServiceHub } from './external-service.js';
import { externalServicePlugins } from './external-service-plugins.js';
import type { Runtime } from './runtime.js';

/** A late read-403/401 callback is valid only for the account that issued the request. */
export function requestRadarAccountStillCurrent(
  rt: Pick<Runtime, 'platform'>,
  requestAccountKey: string | undefined,
): string | undefined {
  if (!requestAccountKey) return undefined;
  const account = rt.platform.resolveAccount();
  return account.state === 'confirmed' && account.accountKey === requestAccountKey ? requestAccountKey : undefined;
}

/**
 * Any /v1 read GET 403 cleanup (shared by real assembly and integration tests):
 * clear cloud metadata/index/bytes + reset syncToken once, NEVER clear the login ticket.
 */
export async function handleRadarReadForbidden(
  rt: Runtime,
  input: { serviceId: string; code?: string },
): Promise<void> {
  if (input.serviceId !== 'tender-radar') return;
  const resolved = rt.platform.resolveAccount();
  if (resolved.state === 'unconfirmed') return;
  const accountKey = resolved.accountKey;
  const code = input.code === 'PLATFORM_ACCESS_DISABLED' ? 'ACCESS_DISABLED' : input.code;
  // R5-2: metadata cleanup must not pre-delete attachment index rows; unified cleanup
  // deletes bytes first, deletes index only on success, and reports failures via onAttachmentCleanupError.
  rt.radarLifecycle?.ensureMetadataCleared(accountKey, code);
  if (rt.radarLifecycle) {
    await rt.radarLifecycle.cleanupAccountAttachments(accountKey, 'forbidden');
    // Broadcast the forbidden transition so every renderer clears team-scoped UI state
    // (search results, selected detail, removed rows) even when the 403 came through the hub.
    rt.radarLifecycle.emitCacheChanged({ reason: 'forbidden', ...(code ? { code } : {}) });
    return;
  }
  const principal = rt.agentDataSessions?.currentDesktop(rt.subject.userId);
  if (rt.radarAttachments && principal) {
    try { await rt.radarAttachments.clearAccountAttachments(accountKey, principal, 'forbidden'); } catch { /* best effort */ }
  }
}

/** Composition root for optional business-service adapters. */
export function assembleExternalServices(
  rt: Runtime,
  safeStorage: ConstructorParameters<typeof ExternalServiceHub>[0]['safeStorage'],
): ExternalServiceHub {
  const hub = new ExternalServiceHub({
    dataDir: rt.dataDir,
    audit: rt.audit,
    safeStorage,
    /*
     * 不提供 `confirmAction`：写操作的“问一句”已经搬进渲染层（APP 内模态），
     * 主进程不再弹原生 messagebox、也不在请求到这时再问一次。
     * 原生对话框只留给系统能力（打开/保存文件）。
     */
    // `/v1/*` 直接吃平台票：没有换票、没有 12h 票落盘。
    platformTicket: () => rt.platform.ticket(),
    /** `/v1/*` 可用的唯一判据：有票即可（不看旧闸门）。 */
    platformRoute: () => rt.platform.platformRoute(),
    /** 托管态：界面不给手填入口，雷达配置也不再从旧文件取地址。 */
    platformManaged: () => rt.platform.managedByPlatform(),
    // 来源闸门：平台托管（含 expired/revoked/回滚后的无票态）或旧连接已 superseded。
    legacyBlocked: () => rt.platform.legacyKeyBlocked(),
    ...(rt.appVersion ? { clientVersion: rt.appVersion } : {}),
    platformBaseUrl: () => rt.platform.knowledgeConnection()?.baseUrl ?? null,
    // 明文 HTTP 例外只认“与用户登录地址同源”的 origin（bootstrap 被篡改也不放行）。
    platformLoginOrigin: () => rt.platform.loginOrigin(),
    log: (level, msg, ctx) => { void rt.logger?.log({ level, msg, ...(ctx ? { ctx } : {}) }); },
    // 112 / 401 的动作顺序由 platform-session 负责；这里只报告。
    onPlatformAuthFailure: () => { void rt.platform.handleAuthFailure('expired'); },
    onPlatformAccessDisabled: () => { rt.platform.noteAccessDisabled(); },
    radarLifecycle: () => rt.radarLifecycle,
    radarAccount: () => rt.platform.resolveAccount(),
    // Read GET 403: clear cloud metadata cache + reset syncToken/attachment index+bytes, NEVER the login ticket.
    // Account-scoped (BLOCK-5): a late 403 for a previous account must never clear the new account.
    onReadForbidden: async ({ serviceId, code, accountKey }) => {
      const currentAccountKey = requestRadarAccountStillCurrent(rt, accountKey);
      if (!currentAccountKey) return;
      if (rt.radarSyncCoordinator) {
        const normalized = code === 'PLATFORM_ACCESS_DISABLED' || code === 'ACCESS_DISABLED' ? 'ACCESS_DISABLED' : 'FORBIDDEN';
        await rt.radarSyncCoordinator.handleReadForbidden(currentAccountKey, normalized);
        return;
      }
      await handleRadarReadForbidden(rt, { serviceId, ...(code ? { code } : {}) });
    },
    onRadarAuthRequired: (requestAccountKey) => {
      const currentAccountKey = requestRadarAccountStillCurrent(rt, requestAccountKey);
      if (!currentAccountKey) return;
      rt.radarSyncCoordinator?.handleAuthRequired(currentAccountKey, 'AUTHENTICATION_REQUIRED');
    },
  });
  for (const plugin of externalServicePlugins) {
    if (rt.agents.has(plugin.agentId)) plugin.register(hub, rt);
  }
  return hub;
}
