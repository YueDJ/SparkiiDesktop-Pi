import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_AUDIT_EVENTS,
  type ConnectorActionExecutor,
  type ConnectorExportRequest,
  type ConnectorExportResult,
} from '../src/security/index.js';

describe('P0b connector action contract', () => {
  it('business-proposal never emits any action.* event', () => {
    const events = Object.values(CONNECTOR_AUDIT_EVENTS['business-proposal']).flat();
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => !event.startsWith('action.'))).toBe(true);
    expect(events).toContain('proposal.denied');
    expect(events).toContain('proposal.expired');
    expect(events).toContain('execution.blocked');
    expect(events).toContain('proposal.failed');
    expect(events).toContain('connector.export.failed');
  });

  it('engine-action emits action.denied/failed and never connector.export.failed', () => {
    const events = Object.values(CONNECTOR_AUDIT_EVENTS['engine-action']).flat();
    expect(events).toContain('action.denied');
    expect(events).toContain('action.failed');
    expect(events).not.toContain('connector.export.failed');
    expect(CONNECTOR_AUDIT_EVENTS['engine-action'].succeeded).toEqual([]);
  });

  it('ConnectorActionExecutor exposes a typed executeApprovedExport method', async () => {
    const executor: ConnectorActionExecutor = {
      executeApprovedExport: async (request: ConnectorExportRequest): Promise<ConnectorExportResult> =>
        request.auditMode === 'engine-action' ? { ok: true } : { ok: true },
    };
    expect(typeof executor.executeApprovedExport).toBe('function');
  });
});
