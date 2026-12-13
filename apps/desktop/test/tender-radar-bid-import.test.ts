import { describe, expect, it, vi } from 'vitest';
import { TenderRadarError } from '@sparkii/connectors/src/tender-radar/index.js';
import {
  ALREADY_IMPORTING, BID_IMPORT_ACTION, classifyImportFailure, createBidImporter, importCodeOf, type BidImportDeps,
} from '../agents/tender-radar/surface/bid-import.js';
import { ConnectorTransport, describeError } from '../agents/tender-radar/surface/api-client.js';

/** 每一次「真的建了东西」都要经过它：坏代码（每次点击都建）会让这个 spy > 1。 */
function deps(overrides: Partial<BidImportDeps> = {}) {
  const validate = vi.fn(async () => ({ ok: true }));
  const open = vi.fn(async () => ({ ok: true, sessionId: 'bid-session-1' }));
  const openSession = vi.fn(async () => ({ ok: true }));
  return { validate, open, openSession, deps: { validate, open, openSession, ...overrides } as BidImportDeps };
}

describe('bid import: idempotency and single flight', () => {
  it('creates the project once for the same tender and reuses the session afterwards', async () => {
    const { open, deps: wired } = deps();
    const importer = createBidImporter(wired);
    const first = await importer.importOnce('demo-tender-001');
    const second = await importer.importOnce('demo-tender-001');
    const third = await importer.importOnce('demo-tender-001');
    // 唯一会 allocateAutoWorkspace 的那一步只发生一次。
    expect(open).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ ok: true, sessionId: 'bid-session-1', reused: false });
    expect(second).toMatchObject({ ok: true, sessionId: 'bid-session-1', reused: true });
    expect(third).toMatchObject({ ok: true, sessionId: 'bid-session-1', reused: true });
    expect(importer.sessionFor('demo-tender-001')).toBe('bid-session-1');
    // 第二次点击打开的是刚建的那个会话，不是新建。
    expect(await importer.openImported('demo-tender-001')).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('answers ALREADY_IMPORTING to a concurrent second import and never opens a second session', async () => {
    let release!: (value: { ok: boolean; sessionId?: string }) => void;
    const { open, openSession, deps: wired } = deps();
    open.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const importer = createBidImporter(wired);
    const first = importer.importOnce('demo-tender-001');
    const second = await importer.importOnce('demo-tender-001');
    expect(second).toMatchObject({ ok: false, code: ALREADY_IMPORTING });
    expect(second.ok ? '' : second.failure.family).toBe('F2');
    // 全局一把：另一条商机也拿不到并发的第二把。
    const other = await importer.importOnce('demo-tender-002');
    expect(other).toMatchObject({ ok: false, code: ALREADY_IMPORTING });
    expect(open).toHaveBeenCalledTimes(1);
    release({ ok: true, sessionId: 'bid-session-1' });
    await expect(first).resolves.toMatchObject({ ok: true, sessionId: 'bid-session-1' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(openSession).not.toHaveBeenCalled();
  });

  it('passes bid.create_project as the action to both judgement points', async () => {
    const { validate, open, deps: wired } = deps();
    const importer = createBidImporter(wired);
    await importer.importOnce('demo-tender-001');
    expect(BID_IMPORT_ACTION).toBe('bid.create_project');
    expect(validate).toHaveBeenCalledWith('demo-tender-001', 'bid.create_project');
    expect(open).toHaveBeenCalledWith('demo-tender-001', 'bid.create_project');
  });

  it('does not cache a failed import (retry after a failure still creates exactly one project)', async () => {
    const { open, deps: wired } = deps();
    open.mockRejectedValueOnce(new Error('context file names must be unique'));
    const importer = createBidImporter(wired);
    const failed = await importer.importOnce('demo-tender-001');
    expect(failed).toMatchObject({ ok: false });
    expect(importer.sessionFor('demo-tender-001')).toBeUndefined();
    await expect(importer.importOnce('demo-tender-001')).resolves.toMatchObject({ ok: true });
    await expect(importer.importOnce('demo-tender-001')).resolves.toMatchObject({ reused: true });
    expect(open).toHaveBeenCalledTimes(2);
  });
});

describe('bid import: an unmapped code gets an honest retryable copy instead of a network failure', () => {
  it('keeps the raw code and says the project was not created', async () => {
    const { deps: wired } = deps();
    wired.validate = vi.fn(async () => ({ ok: false, error: { code: 'TARGET_QUARANTINED_V2', message: 'target is quarantined' } }));
    const result = await createBidImporter(wired).importOnce('demo-tender-001');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('TARGET_QUARANTINED_V2');
    expect(result.failure.code).toBe('TARGET_QUARANTINED_V2');
    expect(result.failure.retryable).toBe(true);
    expect(result.failure.message).toContain('项目没有建成');
    expect(result.failure.message).not.toContain('网络');
  });

  it('reads the code out of every shape main can hand back', () => {
    expect(importCodeOf({ code: 'TARGET_DENIED', message: 'x' })).toBe('TARGET_DENIED');
    expect(importCodeOf(new TenderRadarError('TRANSPORT_ERROR', 'unhandled'))).toBe('TRANSPORT_ERROR');
    expect(importCodeOf('TARGET_CHANGED')).toBe('TARGET_CHANGED');
    // 人类的句子不是码：那是「没拿到结果」，不是平台拒绝。
    expect(importCodeOf(new Error('context file names must be unique'))).toBe('');
    expect(classifyImportFailure(new Error('boom')).family).toBe('F2');
  });

  it('never borrows the word network for any mapped or unmapped code', () => {
    const codes = ['TARGET_UNKNOWN', 'TARGET_DENIED', 'TARGET_CHANGED', 'CONTEXT_FILES_DENIED', 'PRIVACY_DENIED',
      'APPROVAL_DENIED', 'ANALYSIS_DENIED', 'INVALID_ARGS', 'FORBIDDEN', 'NOT_FOUND', 'VALIDATION_ERROR',
      'PLATFORM_ACCESS_DISABLED', 'TRANSPORT_ERROR', 'CONNECTOR_IO', 'SERVICE_UNAVAILABLE', 'UNAVAILABLE', 'CONTEXT_OPEN_FAILED',
      'RATE_LIMITED', 'QUOTA_EXCEEDED', 'INTERNAL_ERROR', 'SOURCE_UNAVAILABLE', 'ALREADY_IMPORTING',
      'AUTHENTICATION_REQUIRED', 'PLATFORM_EXPIRED', 'PLATFORM_SESSION_EXPIRED', 'PLATFORM_OFFLINE',
      'TARGET_QUARANTINED_V2', 'WHATEVER_THE_SERVER_INVENTS'];
    for (const code of codes) {
      const failure = classifyImportFailure({ code });
      expect({ code, message: failure.message }).toMatchObject({ message: expect.not.stringContaining('网络') });
      expect(failure.message.trim().length).toBeGreaterThan(0);
      expect(typeof failure.retryable).toBe('boolean');
      expect(['F1', 'F2', 'F5']).toContain(failure.family);
      // 每个非「等一下」的码都要说清项目没建成（F1 说「项目还没有建」）。
      // ALREADY_IMPORTING 不是失败态（什么都没建，只是等一下），不在这条规则里。
      if (code !== 'ALREADY_IMPORTING') expect(failure.message).toMatch(/项目没有建成|项目还没有建/);
      // 未知码：保留原始码（PR-3 的 [看原因] 要展示它）。
      if (code === 'WHATEVER_THE_SERVER_INVENTS') expect(failure.code).toBe(code);
      // 未知码仍然可重试，且绝不冒充传输失败。
      if (code === 'TARGET_QUARANTINED_V2' || code === 'WHATEVER_THE_SERVER_INVENTS') expect(failure.retryable).toBe(true);
    }
  });
});

describe('api-client: an unmapped code is not a transport failure', () => {
  const transportWith = (error: unknown) => new ConnectorTransport({
    connectorRequest: async () => ({ ok: false, status: 0, headers: {}, data: null, error }),
  });

  it('maps an unmapped code to a non-transport error so the copy never says network', async () => {
    const failure = await transportWith({ code: 'SOMETHING_WE_HAVE_NOT_MAPPED', message: 'boom' })
      .request({ method: 'GET', path: '/v1/tenders/x' }).catch((reason: unknown) => reason);
    expect(failure).toBeInstanceOf(TenderRadarError);
    expect((failure as TenderRadarError).code).not.toBe('TRANSPORT_ERROR');
    expect(describeError(failure)).not.toBe('网络连接中断，请重试。');
  });

  it('still reports a transport failure when main could not name any code', async () => {
    const failure = await transportWith(undefined).request({ method: 'GET', path: '/v1/tenders/x' }).catch((reason: unknown) => reason);
    expect((failure as TenderRadarError).code).toBe('TRANSPORT_ERROR');
  });
});
