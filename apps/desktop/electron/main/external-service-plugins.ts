import type { ExternalServiceHub } from './external-service.js';
import { registerTenderRadarExternalService } from './external-service-registration.js';
import type { Runtime } from './runtime.js';

export const externalServicePlugins: Array<{
  agentId: string;
  register(hub: ExternalServiceHub, runtime: Runtime): void;
}> = [
  { agentId: 'tender-radar', register: registerTenderRadarExternalService },
];
