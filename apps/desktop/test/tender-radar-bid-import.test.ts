import { describe, expect, it, vi } from 'vitest';
import { TenderRadarError } from '@sparkii/connectors/src/tender-radar/index.js';
import {
  ALREADY_IMPORTING, BID_IMPORT_ACTION, classifyImportFailure, createBidImporter, importCodeOf, type BidImportDeps,
} from '../agents/tender-radar/surface/bid-import.js';
import { ConnectorTransport, describeError, describeFailure } from '../agents/tender-radar/surface/api-client.js';

/** 每一次「真的建了东西」都要经过它：坏代码（每次点击都建）会让这个 spy > 1。
 *  PR-2 之后渲染层只有一个命令可调（`bidImportTender`），预检已删。 */
function deps(overrides: Partial<BidImportDeps> = {}) {
  const importTender = vi.fn(async () => ({ ok: true, sessionId: 'bid-session-1' }));
  const openSession = vi.fn(async () => ({ ok: true }));
  return { importTender, openSession, deps: { importTender, openSession, ...overrides } as BidImportDeps };
}

describe('bid import: idempotency and single flight', () => {
  it('creates the project once for the same tender and reuses the session afterwards', async () => {
    const { importTender: open, deps: wired } = deps();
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
    const { importTender: open, openSession, deps: wired } = deps();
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

  it('passes bid.create_project as the action and never preflights', async () => {
    const { importTender, deps: wired } = deps();
    const importer = createBidImporter(wired);
    await importer.importOnce('demo-tender-001');
    expect(BID_IMPORT_ACTION).toBe('bid.create_project');
    // 渲染层不做预检（plan §6-C1-4）：它只把一个命令调一次，动作名一直传下去。
    expect(importTender).toHaveBeenCalledTimes(1);
    expect(importTender).toHaveBeenCalledWith('demo-tender-001', 'bid.create_project', undefined);
  });

  it('does not cache a failed import (retry after a failure still creates exactly one project)', async () => {
    const { importTender: open, deps: wired } = deps();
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

describe('bid import: the “already imported” state survives a surface remount (PR-4a)', () => {
  /**
   * 真机场景：导入成功就切到标书写作 → 雷达 surface 卸载、进程内 `Map` 随之清空 →
   * 切回雷达再点同一条商机。旧代码在这里会再建一份项目 + 一条会话（实测 2 份）。
   */
  it('finds the existing project on disk even when the in-process map is cold', async () => {
    // 第二次点击看到的是一个**新** importer 实例：`Map` 是空的，只有盘上判重能救。
    const lookup = vi.fn(async (targetTenderId: string) => (targetTenderId === 'demo-tender-001'
      ? { sessionId: 'bid-session-1', projectName: '某园区直饮水设备采购', status: 'setup', importedAt: 1 } 
      : null));
    const { importTender: open, openSession, deps: wired } = deps({ lookup });
    const remounted = createBidImporter(wired);
    const result = await remounted.importOnce('demo-tender-001');
    // 命中：只切开已有会话，**一次**都不调导入命令（不会多一份项目/一条会话）。
    expect(result).toEqual({ ok: true, sessionId: 'bid-session-1', reused: true });
    expect(open).not.toHaveBeenCalled();
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith('bid-session-1');
    // 按钮的次行要用到它们（项目名/状态）。
    await expect(remounted.probe('demo-tender-001')).resolves.toMatchObject({ projectName: '某园区直饮水设备采购' });
  });

  it('does not treat a hand-made project (no source) as an imported tender', async () => {
    // 主进程只认 `source.targetTenderId`：手动新建的项目没有 source，判重必须是 null。
    const lookup = vi.fn(async () => null);
    const { importTender: open, openSession, deps: wired } = deps({ lookup });
    const importer = createBidImporter(wired);
    await expect(importer.probe('demo-tender-001')).resolves.toBeNull();
    await expect(importer.importOnce('demo-tender-001')).resolves.toEqual({ ok: true, sessionId: 'bid-session-1', reused: false });
    expect(open).toHaveBeenCalledTimes(1);
    expect(openSession).not.toHaveBeenCalled();
  });

  it('shares one lookup between the detail-page probe and the click', async () => {
    const lookup = vi.fn(async () => null);
    const { deps: wired } = deps({ lookup });
    const importer = createBidImporter(wired);
    // 详情页 effect 与紧接着的点击拿到的是同一次查询（单飞 + 缓存）。
    const [, result] = await Promise.all([importer.probe('demo-tender-001'), importer.importOnce('demo-tender-001')]);
    expect(result).toMatchObject({ ok: true, reused: false });
    expect(lookup).toHaveBeenCalledTimes(1);
    await importer.importOnce('demo-tender-001');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('falls back to a normal import when the lookup itself fails', async () => {
    const lookup = vi.fn(async () => { throw new Error('main is not ready'); });
    const { importTender: open, deps: wired } = deps({ lookup });
    const importer = createBidImporter(wired);
    await expect(importer.importOnce('demo-tender-001')).resolves.toMatchObject({ ok: true, reused: false });
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('bid import: F4 「新建一份」 = one explicit force import (supersede, PR-4)', () => {
  it('skips both dedupe layers and really calls the command with force, pointing at the new session', async () => {
    // 盘上已有一份（写作中）：普通点击会复用/进 F4；显式新建必须真的走一次命令。
    const lookup = vi.fn(async () => ({ sessionId: 'bid-old', projectName: '旧的那份', status: 'drafting', importedAt: 1000 }));
    const { importTender: open, openSession, deps: wired } = deps({ lookup });
    open.mockResolvedValue({ ok: true, sessionId: 'bid-new' });
    const importer = createBidImporter(wired);
    const result = await importer.importOnce('demo-tender-001', { force: true });
    expect(result).toEqual({ ok: true, sessionId: 'bid-new', reused: false });
    // 不查盘上判重（不复用），命令收到 force，只建这一份。
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('demo-tender-001', 'bid.create_project', true);
    expect(openSession).not.toHaveBeenCalled();
    // 之后判重（与列表行同一份缓存）指向新的一份；旧的那份仍在盘上（由主进程 supersede 规则保证）。
    expect(importer.sessionFor('demo-tender-001')).toBe('bid-new');
  });

  it('a forced import is not short-circuited by the in-process cache', async () => {
    const { importTender: open, deps: wired } = deps();
    const importer = createBidImporter(wired);
    // 第一条：缓存热了。
    await expect(importer.importOnce('demo-tender-001')).resolves.toMatchObject({ ok: true, sessionId: 'bid-session-1' });
    open.mockResolvedValueOnce({ ok: true, sessionId: 'bid-session-2' });
    // 显式新建不能被 `imported` 快路径拦下来。
    await expect(importer.importOnce('demo-tender-001', { force: true })).resolves.toEqual({ ok: true, sessionId: 'bid-session-2', reused: false });
    expect(open).toHaveBeenCalledTimes(2);
    expect(importer.sessionFor('demo-tender-001')).toBe('bid-session-2');
  });

  it('lists look the whole table up with one IPC and warm the same cache the detail page reads', async () => {
    const lookupMany = vi.fn(async (targets: string[]) => Object.fromEntries(targets
      .filter((target) => target === 'demo-tender-002')
      .map((target) => [target, { sessionId: 'bid-2', projectName: '某医院直饮水', status: 'drafting', importedAt: 2000 }])));
    const lookup = vi.fn(async () => null);
    const { importTender: open, deps: wired } = deps({ lookup, lookupMany });
    const importer = createBidImporter(wired);
    const hits = await importer.probeMany(['demo-tender-001', 'demo-tender-002', 'demo-tender-003', 'demo-tender-002']);
    // 一次批量，而不是四条（重复 id 也去掉）。
    expect(lookupMany).toHaveBeenCalledTimes(1);
    expect(lookupMany.mock.calls[0][0]).toEqual(['demo-tender-001', 'demo-tender-002', 'demo-tender-003']);
    expect([...hits.keys()]).toEqual(['demo-tender-002']);
    // 详情页的 `probe` 与点击都吃同一份缓存：不再单独发命令/查询。
    await expect(importer.probe('demo-tender-002')).resolves.toMatchObject({ sessionId: 'bid-2', status: 'drafting' });
    await expect(importer.importOnce('demo-tender-002')).resolves.toEqual({ ok: true, sessionId: 'bid-2', reused: true });
    expect(lookup).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('never falls back to one IPC per row when the batch channel is missing', async () => {
    // 旧部署 / 测试替身没有 `lookupMany`：列表行就不显示标记，绝不退回逐行查询。
    const lookup = vi.fn(async () => null);
    const { deps: wired } = deps({ lookup });
    const importer = createBidImporter(wired);
    await expect(importer.probeMany(['demo-tender-001', 'demo-tender-002'])).resolves.toEqual(new Map());
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('bid import: an unmapped code gets an honest retryable copy instead of a network failure', () => {
  it('maps IDENTITY_UNCONFIRMED to the account confirmation copy (not unknown F5) and keeps the raw code', () => {
    const failure = classifyImportFailure({ code: 'IDENTITY_UNCONFIRMED', message: '当前账号尚未确认，请联网后重试。' });
    expect(failure.code).toBe('IDENTITY_UNCONFIRMED');
    expect(failure.family).toBe('F2');
    expect(failure.channel).toBe('card');
    expect(failure.message).toBe('当前账号尚未确认，请联网后重试。');
    expect(failure.detail).toContain('当前账号尚未确认，请联网后重试');
    expect(failure.message).not.toContain('平台没有接受');
    expect(failure.message).not.toContain('网络');
  });

  it('keeps the raw code and says the project was not created', async () => {
    const { importTender, deps: wired } = deps();
    importTender.mockResolvedValueOnce({ ok: false, code: 'TARGET_QUARANTINED_V2', message: 'target is quarantined', retryable: true });
    const result = await createBidImporter(wired).importOnce('demo-tender-001');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('TARGET_QUARANTINED_V2');
    expect(result.failure.code).toBe('TARGET_QUARANTINED_V2');
    expect(result.failure.retryable).toBe(true);
    // 「项目没有建成」这一句在码表里：F5 的次行（主行只说平台没有接受）。
    expect(`${result.failure.message}${result.failure.detail}`).toContain('项目没有建成');
    expect(result.failure.message).not.toContain('网络');
  });

  it('keeps the attachment failure reason, honest copy and real requestId through the importer', async () => {
    const { importTender, deps: wired } = deps();
    importTender.mockResolvedValueOnce({
      ok: false, code: 'ATTACHMENT_TOO_LARGE', message: '附件合计超过 16 MB，项目没有建成。',
      retryable: true, requestId: 'req-attach-123',
    });
    const result = await createBidImporter(wired).importOnce('demo-tender-001');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('ATTACHMENT_TOO_LARGE');
    expect(result.failure.code).toBe('ATTACHMENT_TOO_LARGE');
    expect(result.failure.detail).toBe('附件合计超过 16 MB，项目没有建成。');
    expect(result.failure.requestId).toBe('req-attach-123');
    expect(result.failure.message).not.toContain('网络');
  });

  it('maps every attachment failure sub-code to its own honest reason (never all compressed into one)', () => {
    const expected: Record<string, string> = {
      ATTACHMENT_TOO_LARGE: '附件合计超过 16 MB，项目没有建成。',
      ATTACHMENT_UNREADABLE: '商机附件回包无法读取，项目没有建成。',
      ATTACHMENT_METADATA_INVALID: '商机附件信息不合法，项目没有建成。',
      ATTACHMENT_DOWNLOAD_FAILED: '商机附件下载失败，项目没有建成。',
    };
    for (const [code, detail] of Object.entries(expected)) {
      const failure = classifyImportFailure({ code, requestId: 'req-1' });
      expect(failure.code).toBe(code);
      expect(failure.family).toBe('F2');
      expect(failure.channel).toBe('card');
      expect(failure.detail).toBe(detail);
      expect(failure.requestId).toBe('req-1');
      expect(importCodeOf({ code })).toBe(code);
    }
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
      expect({ code, detail: failure.detail }).toMatchObject({ detail: expect.not.stringContaining('网络') });
      expect(failure.message.trim().length).toBeGreaterThan(0);
      expect(typeof failure.retryable).toBe('boolean');
      expect(['F1', 'F2', 'F5']).toContain(failure.family);
      // 每个非「等一下」的码都要说清项目没建成（F1 说「项目还没有建」）。
      // ALREADY_IMPORTING 不是失败态（什么都没建，只是等一下），不在这条规则里。
      if (code !== 'ALREADY_IMPORTING') expect(`${failure.message}${failure.detail}`).toMatch(/项目没有建成|项目还没建|项目还没有建/);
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

  it('treats a code-less rejection as unknown, never as a transport failure', async () => {
    const failure = await transportWith(undefined).request({ method: 'GET', path: '/v1/tenders/x' }).catch((reason: unknown) => reason);
    // 空码 = 不知道发生了什么：既不冒充网络，也不透传英文。
    expect((failure as TenderRadarError).code).toBe('INTERNAL_ERROR');
    const copy = describeFailure(failure);
    expect(copy.message).toContain('未知错误');
    expect(copy.message).toContain('诊断 id');
    expect(copy.message).not.toContain('网络');
    expect(copy.retryable).toBe(false);
  });
});
