import { dialog } from 'electron';
import { userInfo } from 'node:os';
import { loadSettings } from './settings.js';
import { ExternalServiceHub } from './external-service.js';
import { externalServicePlugins } from './external-service-plugins.js';
import type { Runtime } from './runtime.js';

/** Composition root for optional business-service adapters. */
export function assembleExternalServices(
  rt: Runtime,
  safeStorage: ConstructorParameters<typeof ExternalServiceHub>[0]['safeStorage'],
): ExternalServiceHub {
  const hub = new ExternalServiceHub({
    dataDir: rt.dataDir,
    audit: rt.audit,
    safeStorage,
    // 认领判据以平台 `user.id` 为准（设计 v1.2 §0.2 / M5），不再用 OS 用户名。
    desktopUser: () => rt.platform.platformUserId() ?? userInfo().username,
    confirmAction: async (_owner, _serviceId, _action, summary) => {
      const result = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['取消', '确认'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: '确认操作',
        detail: `${summary}\n\n该操作会写入团队数据，并记录到审计。`,
      });
      return result.response === 1;
    },
    // `/v1/*` 直接吃平台票：没有换票、没有 12h 票落盘。
    platformTicket: () => rt.platform.ticket(),
    // 来源闸门：平台登录存在或旧连接已 superseded 时，旧 Key 取不出来。
    legacyBlocked: async () => rt.platform.platformSessionExists()
      || Boolean((await loadSettings(rt.dataDir)).legacy?.supersededAt),
    ...(rt.appVersion ? { clientVersion: rt.appVersion } : {}),
    platformBaseUrl: () => rt.platform.knowledgeConnection()?.baseUrl ?? null,
    // 112 / 401 的动作顺序由 platform-session 负责；这里只报告。
    onPlatformAuthFailure: () => { void rt.platform.handleAuthFailure('expired'); },
    onPlatformAccessDisabled: () => { rt.platform.noteAccessDisabled(); },
  });
  for (const plugin of externalServicePlugins) {
    if (rt.agents.has(plugin.agentId)) plugin.register(hub, rt);
  }
  return hub;
}
