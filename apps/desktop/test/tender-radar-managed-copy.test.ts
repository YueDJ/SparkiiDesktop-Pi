import { describe, expect, it } from 'vitest';
import { ConnectorTransport, describeError, describeFailure } from '../agents/tender-radar/surface/api-client.js';

function managedTransport(managed: boolean) {
  const transport = new ConnectorTransport({
    connectorRequest: async () => ({ ok: false, error: { code: 'TARGET_CATALOG_UNAVAILABLE', message: 'main-process gate message' } }),
  } as never);
  transport.platformManaged = managed;
  return transport;
}

async function catchGate(managed: boolean) {
  try {
    await managedTransport(managed).request({ method: 'POST', path: '/v1/tenders/T-1/analyses', json: { type: 'team' } });
  } catch (reason) {
    return reason as { code?: string; message?: string };
  }
  throw new Error('expected the gate to reject');
}

describe('B-03 tender radar managed error copy', () => {
  it('keeps 设置 → 知识与数据 for local installs', async () => {
    const caught = await catchGate(false);
    expect(caught.message).toContain('设置 → 知识与数据');
    expect(describeError(caught)).toContain('设置 → 知识与数据');
  });

  it('routes TARGET_CATALOG_UNAVAILABLE to the platform administrator when managed', async () => {
    const caught = await catchGate(true);
    const text = describeError(caught);
    expect(text).toContain('管理员');
    expect(text).not.toContain('知识与数据');
    expect(text).not.toContain('设置');
    expect(caught.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('routes the unhandled token to the platform side when managed and keeps local copy otherwise', () => {
    const local = describeFailure('unhandled');
    expect(local.message).toContain('设置 → 知识与数据');
    const managed = describeFailure('unhandled', { platformManaged: true });
    expect(managed.message).toContain('管理员');
    expect(managed.message).not.toContain('知识与数据');
    expect(managed.message).not.toContain('设置');
  });
});
