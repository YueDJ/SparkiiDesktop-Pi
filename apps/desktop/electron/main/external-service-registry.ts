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
    onRadarReadForbidden: async (code, requestAccountKey) => {
      const currentAccountKey = requestRadarAccountStillCurrent(rt, requestAccountKey);
      if (!currentAccountKey) return;
      await rt.radarSyncCoordinator?.handleReadForbidden(currentAccountKey, code);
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
