// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorRequest } from '../electron/preload/api-types.js';
import { ExternalServiceHub, type ExternalServiceDefinition } from '../electron/main/external-service.js';
import { ConnectorTransport, TenderRadarError, describeFailure } from '../agents/tender-radar/surface/api-client.js';

const bases: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function fakeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.concat([Buffer.from('enc:'), Buffer.from(value).reverse()]),
    decryptString: (value: Buffer) => {
      const bytes = Buffer.from(value);
      if (!bytes.subarray(0, 4).equals(Buffer.from('enc:'))) throw new Error('corrupt credential');
      return Buffer.from(bytes.subarray(4)).reverse().toString('utf8');
    },
  };
}

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
}

function definition(): ExternalServiceDefinition {
  return {
    id: 'tender-radar',
    defaultMode: 'live',
    credentialRequired: true,
    mockTransport: async () => ({ status: 200, headers: {}, data: { mock: true } }),
  };
}

async function caught<T>(promise: Promise<T>): Promise<unknown> {
  try {
    await promise;
    throw new Error('expected rejection');
  } catch (error) {
    return error;
  }
}

function extractUiId(message: string): string | undefined {
  return /(?:请求 id|诊断 id)：([A-Za-z0-9._:-]+)/.exec(message)?.[1];
}

describe('tender-radar preflight diagnostics are traceable from UI to main logs/audit', () => {
  it('uses the main requestId as diagnostic id and keeps the cleartext preflight reason visible', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-radar-preflight-diag-'));
    bases.push(base);
    const dataDir = join(base, 'data');
    const log = vi.fn();
    const events: Array<Record<string, unknown>> = [];
    const audit = {
      append: vi.fn(async (event: Record<string, unknown>) => { events.push(event); return event; }),
    } as unknown as AuditStore;
    const fetchImpl = vi.fn(async () => json({ ok: true })) as unknown as typeof fetch;
    const hub = new ExternalServiceHub({ dataDir, audit, safeStorage: fakeStorage(), fetchImpl, log });
    hub.register(definition());
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({
      mode: 'live', baseUrl: 'http://1.94.55.61', tokenOrigin: 'http://1.94.55.61',
      tokenEncrypted: fakeStorage().encryptString('legacy-secret-token').toString('base64'),
    }));

    const transport = new ConnectorTransport({
      connectorRequest: async (service: string, request: Record<string, unknown>) => {
        const result = await hub.request('session:a', service, request as unknown as ConnectorRequest);
        if (result.ok) return result;
        return {
          ok: false,
          status: result.error.status,
          error: {
            code: result.error.code,
            status: result.error.status,
            message: result.error.message,
            ...(result.error.requestId ? { requestId: result.error.requestId } : {}),
            ...(result.error.current === undefined ? {} : { current: result.error.current }),
          },
        };
      },
    });

    const failure = await caught(transport.request({ method: 'GET', path: '/v1/opportunities' }));
    expect(failure).toBeInstanceOf(TenderRadarError);
    const radar = failure as TenderRadarError;
    expect(radar.requestId).toBeTruthy();
    expect(radar.requestId).not.toMatch(/^err-/);
    expect(radar.message).toContain('cleartext HTTP is allowed only for loopback/private development origins');

    const copy = describeFailure(radar);
    expect(copy.diagnosticId).toBe(radar.requestId);
    expect(copy.message).not.toContain('未知错误');
    expect(copy.message).toContain('配置');
    expect(copy.message).toContain('cleartext HTTP is allowed only for loopback/private development origins');
    expect(copy.message).toContain(String(radar.requestId));

    // The id a user would read off the UI must be greppable in main failure logs and audit.
    const uiId = extractUiId(copy.message);
    expect(uiId).toBe(radar.requestId);
    const failures = log.mock.calls.filter(([, msg]) => msg === 'external_request_failed');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toMatchObject({
      service: 'tender-radar', method: 'GET', path: '/v1/opportunities',
      phase: 'preflight', requestId: uiId,
    });
    expect(String((failures[0][2] as { error?: unknown }).error))
      .toContain('cleartext HTTP is allowed only for loopback/private development origins');
    expect(JSON.stringify(failures[0][2])).not.toContain('legacy-secret-token');
    expect(events.some((event) => event.action === 'connector.request.denied'
      && String(event.payloadSummary).includes(`requestId=${uiId}`)
      && String(event.payloadSummary).includes('phase=preflight'))).toBe(true);
  });

  it('maps CONNECTOR_DENIED to a concrete configuration reason with the main requestId, not a random err-id', async () => {
    const transport = new ConnectorTransport({
      connectorRequest: async () => ({
        ok: false,
        error: {
          code: 'CONNECTOR_DENIED',
          message: 'cleartext HTTP is allowed only for loopback/private development origins',
          requestId: 'req-preflight-123',
        },
      }),
    });
    const failure = await caught(transport.request({ method: 'GET', path: '/v1/opportunities' }));
    expect(failure).toBeInstanceOf(TenderRadarError);
    const radar = failure as TenderRadarError;
    expect(radar.requestId).toBe('req-preflight-123');
    const copy = describeFailure(radar);
    expect(copy.diagnosticId).toBe('req-preflight-123');
    expect(copy.diagnosticId).not.toMatch(/^err-/);
    expect(copy.message).toContain('配置');
    expect(copy.message).toContain('tender-radar');
    expect(copy.message).toContain('req-preflight-123');
    expect(copy.message).not.toContain('未知错误');
  });

  it('preserves the main message for an unmapped error code and keeps its requestId', async () => {
    const transport = new ConnectorTransport({
      connectorRequest: async () => ({
        ok: false,
        error: { code: 'CONFIG_CORRUPT', message: 'service config is corrupt', requestId: 'req-corrupt-1' },
      }),
    });
    const failure = await caught(transport.request({ method: 'GET', path: '/v1/opportunities' }));
    expect(failure).toBeInstanceOf(TenderRadarError);
    const radar = failure as TenderRadarError;
    expect(radar.message).toBe('service config is corrupt');
    expect(radar.requestId).toBe('req-corrupt-1');
    const copy = describeFailure(radar);
    expect(copy.diagnosticId).toBe('req-corrupt-1');
    expect(copy.message).toContain('诊断 id：req-corrupt-1');
  });

  it('keeps the local fallback diagnostic id deterministic instead of Date.now()+Math.random()', () => {
    const error = new Error('local renderer failure');
    const first = describeFailure(error);
    const second = describeFailure(error);
    expect(first.message).toContain('诊断 id');
    expect(first.diagnosticId).toBeTruthy();
    expect(second.diagnosticId).toBe(first.diagnosticId);
  });
});
