import { dialog } from 'electron';
import { userInfo } from 'node:os';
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
    desktopUser: () => userInfo().username,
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
  });
  for (const plugin of externalServicePlugins) {
    if (rt.agents.has(plugin.agentId)) plugin.register(hub, rt);
  }
  return hub;
}
