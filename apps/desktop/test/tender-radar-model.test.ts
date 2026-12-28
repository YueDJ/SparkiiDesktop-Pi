import { describe, expect, it, vi } from 'vitest';
import { TenderRadarClient, TenderRadarMockTransport, type Tender } from '../../../packages/connectors/src/tender-radar/index.js';
import { attachmentName, buildViewSnapshot, containsContactData, formatWhen, openableInPlace, safeFilename, unconfiguredChatReason, unconfiguredRadarCopy, DEFAULT_FILTERS, filterOpportunities, localExport, parseAnnouncementLocally, privateTabs, redactContactData, scoreLocally, type PersonalNote, type PrivateOpportunity } from '../agents/tender-radar/surface/model.js';
import { money } from '../agents/tender-radar/surface/components/radar-list.js';
import { privacyTransition } from '../agents/tender-radar/surface/privacy-session.js';
import { PersonalStore } from '../agents/tender-radar/surface/personal-store.js';
import { ConnectorTransport, RadarApi, describeError, describeFailure } from '../agents/tender-radar/surface/api-client.js';

const team: Tender = { id: 'T1', title: '团队直饮水', kind: 'announcement', buyer: '采购单位', region: '广州', category: '直饮水', publishedAt: '2026-11-01', updatedAt: '2026-11-01', version: 1, sources: [], summary: '团队', hasDetail: false, privacy: 'team', score: { type: 'quick', total: 85, band: 'strong', confidence: 'high', dimensions: [], reasons: [], risks: [], blockers: [], rubricVersion: 'v', modelVersion: 'v' } };
const manual: PrivateOpportunity = { kind: 'private', id: 'M1', title: '我的商机', region: '深圳', category: '商用净水', createdAt: '2026-11-01', updatedAt: '2026-11-01', attachments: [], timeline: [] };
describe('Tender Radar privacy and scope', () => {
  it('keeps 我的 limited to private manual opportunities and supports only three scopes', () => {
    expect(filterOpportunities([team, manual], { ...DEFAULT_FILTERS, scope: 'private' })).toEqual([manual]);
    expect(filterOpportunities([team, manual], { ...DEFAULT_FILTERS, scope: 'team' })).toEqual([team]);
    expect(filterOpportunities([team, manual], DEFAULT_FILTERS)).toHaveLength(2);
    expect(privateTabs()).toEqual(['team', 'personal', 'attachments', 'timeline']);
  });
  it('sorts opportunities by the selected server or local fact', () => {
    const later = { ...team, id: 'T2', title: '较新', publishedAt: '2026-11-20', budget: { amount: 200, currency: 'CNY' as const } };
    const nearer = { ...team, id: 'T3', title: '截止更近', publishedAt: '2026-10-01', deadline: '2026-11-30', budget: { amount: 50, currency: 'CNY' as const } };
    expect(filterOpportunities([team, later, nearer], { ...DEFAULT_FILTERS, sort: 'latest' })[0].id).toBe('T2');
    expect(filterOpportunities([team, later, nearer], { ...DEFAULT_FILTERS, sort: 'deadline' })[0].id).toBe('T3');
    expect(filterOpportunities([team, later, nearer], { ...DEFAULT_FILTERS, sort: 'budget' })[0].id).toBe('T2');
  });
  it('filters private opportunities by their local follow-up status', () => {
    const following: PrivateOpportunity = { ...manual, status: 'following' };
    expect(filterOpportunities([team, following], { ...DEFAULT_FILTERS, status: 'following' })).toEqual([following]);
    expect(filterOpportunities([team, manual], { ...DEFAULT_FILTERS, status: 'viewed' })).toEqual([]);
  });
  it('keeps private rows out of the view snapshot by default', () => {
    const countOf = { visible: 2, total: 2, strong: 1, dueWithin7d: 0, following: 0 };
    const snapshot = buildViewSnapshot({
      filters: DEFAULT_FILTERS, items: [team, manual], visible: [team, manual], selected: manual, counts: countOf,
      privacy: { privateModelAllowed: false, personalContextAllowed: false },
      ui: { view: 'list', offline: false, mode: 'live', chatOpen: false },
    });
    expect(snapshot.visible.map((row) => row.id)).toEqual(['T1']);
    expect(snapshot.selected).toBeNull();
    expect(snapshot.privacy).toEqual({ privateModelAllowed: false, personalContextAllowed: false });
    expect(JSON.stringify(snapshot)).not.toContain('M1');
    expect(redactContactData('联系人：王主任；手机 010-12345678')).not.toMatch(/王主任|12345678/);
  });
  it('includes a private selection only when the switch is on and never ships notes or descriptions', () => {
    const detailed: PrivateOpportunity = {
      ...manual, buyer: '私人采购单位', description: '私人描述', sourceUrl: 'https://private.example/source',
      budget: 123456, status: 'following', score: { total: 99 } as never,
    };
    const snapshot = buildViewSnapshot({
      filters: DEFAULT_FILTERS, items: [detailed], visible: [detailed], selected: detailed,
      counts: { visible: 1, total: 1, strong: 0, dueWithin7d: 0, following: 1 },
      privacy: { privateModelAllowed: true, personalContextAllowed: true },
      selectedDetail: { analysisVersion: 2, attachments: 1 },
      ui: { view: 'detail', offline: false, mode: 'live', chatOpen: true, detailError: '链接 13800138000 失败' },
    });
    expect(snapshot.visible.map((row) => row.id)).toEqual(['M1']);
    expect(snapshot.selected).toMatchObject({ id: 'M1', title: '我的商机', buyer: '私人采购单位', budget: 123456, analysisVersion: 2 });
    expect(snapshot.selected).not.toHaveProperty('description');
    expect(snapshot.selected).not.toHaveProperty('sourceUrl');
    expect(JSON.stringify(snapshot)).not.toContain('私人描述');
    expect(JSON.stringify(snapshot)).not.toContain('private.example');
    expect(JSON.stringify(snapshot)).not.toContain('13800138000');
  });
  it('caps the renderer payload at 60 rows so main can trim to 30', () => {
    const many = Array.from({ length: 80 }, (_, index) => ({ ...team, id: `T-${index}`, title: `商机 ${index}` }));
    const snapshot = buildViewSnapshot({
      filters: DEFAULT_FILTERS, items: many, visible: many, selected: null,
      counts: { visible: 80, total: 80, strong: 0, dueWithin7d: 0, following: 0 },
      privacy: { privateModelAllowed: false, personalContextAllowed: false },
      ui: { view: 'list', offline: false, mode: 'live', chatOpen: false },
    });
    expect(snapshot.visible).toHaveLength(60);
    expect(snapshot.counts.visible).toBe(80);
  });
  it('keeps unselected team list content out of the snapshot beyond its factual projection', () => {
    const unselected = { ...team, id: 'T-2', title: '未选中机密标题', buyer: '未选中采购人', summary: '未选中完整摘要' };
    const snapshot = buildViewSnapshot({
      filters: DEFAULT_FILTERS, items: [team, unselected], visible: [team, unselected], selected: team,
      counts: { visible: 2, total: 2, strong: 0, dueWithin7d: 0, following: 0 },
      privacy: { privateModelAllowed: false, personalContextAllowed: false },
      ui: { view: 'list', offline: false, mode: 'live', chatOpen: false },
    });
    expect(JSON.stringify(snapshot)).not.toContain('未选中完整摘要');
  });
  it('formats timestamps and sanitizes download names for the current locale', () => {
    // `formatWhen` 印的是**本机时区**的墙上时间（用户看到的就是他自己那块的钟）。
    // 断言原来写死 +08:00，CI 跑在 UTC 上就会差 8 小时——那是断言绑了时区，
    // 不是产品算错。这里改用不带偏移量的本地时间字符串：在 +08:00 和 UTC 上，
    // 输入与期望的墙上时间都一致，语义也没被放宽（今天/昨天/跨月仍按自然日判定）。
    const now = Date.parse('2026-11-30T10:00:00');
    expect(formatWhen('2026-11-30T09:30:00', now)).toBe('今天 09:30');
    expect(formatWhen('2026-11-29T18:05:00', now)).toBe('昨天 18:05');
    expect(formatWhen('2026-11-01T08:00:00', now)).toBe('11-01 08:00');
    // 跨年日期带年份：同一台机器上换了年就必须能看出来。
    expect(formatWhen('2025-12-31T23:59:00', now)).toBe('2025-12-31 23:59');
    expect(safeFilename('某集团：净水/采购*合同?.txt')).toBe('某集团：净水 采购 合同 .txt');
    expect(safeFilename('a:b/c*d?e|f.txt')).toBe('a b c d e f.txt');
    expect(safeFilename('  ...  ')).toBe('下载');
  });
  it('rotates and isolates a session when either privacy gate closes', () => {
    expect(privacyTransition({ privateModelAllowed: true, personalContextAllowed: false }, { privateModelAllowed: false, personalContextAllowed: false }, true)).toEqual({ isolated: true, next: { privateModelAllowed: false, personalContextAllowed: false }, clearPromptContext: true });
    expect(privacyTransition({ privateModelAllowed: false, personalContextAllowed: true }, { privateModelAllowed: false, personalContextAllowed: false }, true).isolated).toBe(true);
    expect(privacyTransition({ privateModelAllowed: false, personalContextAllowed: false }, { privateModelAllowed: true, personalContextAllowed: false }, true).isolated).toBe(false);
  });
  it('normalizes malformed renderer store payloads without retaining crash-prone entries', async () => {
    const store = new PersonalStore({
      connectorLocalAction: async () => ({
        ok: true,
        data: {
          manual: [{ ...manual, timeline: [null], attachments: [null] }],
          shared: [], isolatedSessions: [], overlays: { T1: 'bad', T2: [null] },
          cachedTenders: [{ id: 'T-bad', privacy: 'team' }],
        },
      }),
    });
    const data = await store.load();
    expect(data.manual).toEqual([]);
    expect(data.overlays).toEqual({ T2: [] });
    expect('cachedTenders' in data).toBe(false);
  });
  it('includes the current opportunity notes in local exports', () => {
    const notes: PersonalNote[] = [{ id: 'n', tenderId: 'M1', text: '本地批注文本', anchor: 'announcement:p1', createdAt: '2026-12-16T08:00:00.000Z', basedOn: 0 }];
    const withoutNotes = localExport(manual);
    const withNotes = localExport(manual, notes);
    expect(withoutNotes).toContain('我的商机');
    expect(withoutNotes).not.toContain('我的补充');
    expect(withNotes).not.toBe(withoutNotes);
    expect(withNotes).toContain('我的补充');
    expect(withNotes).toContain('本地批注文本');
    expect(withNotes).toContain('announcement:p1');
    expect(withNotes).toContain('2026-12-16T08:00:00.000Z');
  });
  it('parses pasted announcements and scores them locally without model or network', () => {
    const parsed = parseAnnouncementLocally('某校园直饮水采购\n预算 80 万元，截止 2026-12-20，地区：广州市');
    expect(parsed.category).toBe('直饮水');
    expect(parsed.budget).toBe(800_000);
    expect(parsed.region).toBe('广州市');
    const score = scoreLocally({ ...manual, ...parsed });
    expect(score.modelVersion).toBe('rules');
    expect(score.total).toBeGreaterThan(0);
  });
});
describe('connector fail-closed behavior', () => {
  it('does not export without analysis id before transport', async () => {
    const transport = new TenderRadarMockTransport();
    const client = new TenderRadarClient({ transport });
    expect(() => client.exportAnalysis(undefined)).toThrow('analysis id');
    expect(transport.requests).toHaveLength(0);
    const result = await client.exportAnalysis('demo-analysis-001');
    expect(result.exportId).toBe('demo-export-001');
    expect(transport.requests[0]).toMatchObject({ method: 'POST', path: '/v1/analyses/demo-analysis-001/export' });
  });
  it('rejects contact-bearing attachment filenames before transport', async () => {
    const transport = new TenderRadarMockTransport();
    const client = new TenderRadarClient({ transport });
    expect(() => client.uploadAttachment({ filename: '13800138000-王主任.pdf', contentType: 'application/pdf', bytes: new Uint8Array([1]) }))
      .toThrow('附件文件名无效');
    expect(transport.requests).toHaveLength(0);
    // 旧回退名「附件-<attachmentId>」会把 UUID 里的 0 开头长数字串当座机号，被上传校验拒绝。
    const attachmentId = 'file-056749417436-4a0a-9594-07935261638a';
    const legacyFallback = `附件-${attachmentId}`;
    expect(containsContactData(legacyFallback)).toBe(true);
    expect(() => client.uploadAttachment({ filename: legacyFallback, contentType: 'application/pdf', bytes: new Uint8Array([1]) }))
      .toThrow('附件文件名无效');
    const fallback = attachmentName('13800138000-王主任-需求.pdf', attachmentId);
    expect(fallback).not.toBe(legacyFallback);
    expect(fallback.endsWith('.pdf')).toBe(true);
    expect(/\d/.test(fallback)).toBe(false);
    expect(openableInPlace(fallback)).toBe(true);
    expect(safeFilename(fallback)).toBe(fallback);
    expect(containsContactData(fallback)).toBe(false);
    await expect(client.uploadAttachment({ filename: fallback, contentType: 'application/pdf', bytes: new Uint8Array([1]) }))
      .resolves.toMatchObject({ uploadId: 'demo-upload-001' });
    await expect(client.uploadAttachment({ filename: 'neutral.bin', contentType: 'application/pdf', bytes: new Uint8Array([1]) }))
      .resolves.toMatchObject({ uploadId: 'demo-upload-001' });
    expect(transport.requests.filter((request) => request.path === '/v1/uploads')).toHaveLength(2);
  });
  it('never falls back to mock after a live configuration failure', async () => {
    const request = vi.fn(async () => ({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'offline' } }));
    const radar = new RadarApi({ connectorGetConfig: async () => ({ ok: true, configured: true, mode: 'live' }), connectorRequest: request });
    await expect(radar.initialize()).resolves.toBe('live');
    await expect(radar.client.listTenders()).rejects.toThrow();
    expect(request).toHaveBeenCalled();
    expect(radar.mode).toBe('live');
    expect(request.mock.calls[0][1].path).toBe('/v1/tenders');
  });
  it('fails closed when transport is unavailable', async () => {
    const transport = new ConnectorTransport({});
    await expect(transport.request({ method: 'GET', path: '/v1/tenders' })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
  it('buffers early matching events and ignores other subscriptions', async () => {
    let listener: ((payload: { subscriptionId: string; event: { id: string; data: string } }) => void) | undefined;
    let resolveSubscription!: (value: { ok: true; subscriptionId: string }) => void;
    const connectorUnsubscribe = vi.fn(async () => ({ ok: true }));
    const transport = new ConnectorTransport({
      on: (_event, next) => { listener = next; return () => { listener = undefined; }; },
      connectorSubscribe: vi.fn(() => new Promise((resolve) => { resolveSubscription = resolve; })),
      connectorUnsubscribe,
    });
    const iterator = transport.subscribe<string>({ method: 'GET', path: '/v1/analyses/a1/events' })[Symbol.asyncIterator]();
    const first = iterator.next();
    listener?.({ subscriptionId: 'other-subscription', event: { id: 'wrong', data: 'wrong' } });
    listener?.({ subscriptionId: 'sub-1', event: { id: 'early', data: 'kept' } });
    resolveSubscription({ ok: true, subscriptionId: 'sub-1' });
    await expect(first).resolves.toMatchObject({ value: { id: 'early', data: 'kept' } });
    listener?.({ subscriptionId: 'other-subscription', event: { id: 'wrong-2', data: 'wrong' } });
    listener?.({ subscriptionId: 'sub-1', event: { id: 'late', data: 'also-kept' } });
    await expect(iterator.next()).resolves.toMatchObject({ value: { id: 'late', data: 'also-kept' } });
    await iterator.return?.();
    expect(connectorUnsubscribe).toHaveBeenCalledWith('sub-1');
  });
  it('maps renderer abort signals to main-process operation cancellation', async () => {
    const connectorRequest = vi.fn((_service: string, _request: unknown) => new Promise<never>(() => undefined));
    const connectorCancel = vi.fn(async () => ({ ok: true as const }));
    const transport = new ConnectorTransport({ connectorRequest, connectorCancel });
    const controller = new AbortController();
    const pending = transport.request({ method: 'GET', path: '/v1/tenders', signal: controller.signal });
    const request = connectorRequest.mock.calls[0][1] as { signalId?: string; signal?: unknown };
    expect(request.signal).toBeUndefined();
    expect(request.signalId).toEqual(expect.any(String));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(connectorCancel).toHaveBeenCalledWith('tender-radar', request.signalId);
  });
});

describe('list formatting edge cases', () => {
  it('shows an explicitly zero budget instead of calling it unknown', () => {
    expect(money(undefined)).toBe('待确认');
    expect(money(Number.NaN)).toBe('待确认');
    expect(money(0)).toBe('¥0');
    expect(money(2_500_000)).toBe('¥250 万');
  });
});

describe('radar transport internal platform codes', () => {
  const transportFor = (error: { code: string; message: string; status?: number }) => new ConnectorTransport({
    connectorRequest: async () => ({ ok: false, status: error.status ?? 403, error }),
  } as never);

  it('shows the access-disabled copy instead of a network retry loop', async () => {
    let caught: unknown;
    try {
      await transportFor({ code: 'PLATFORM_ACCESS_DISABLED', message: '该部署未开放客户端接入', status: 403 })
        .request({ method: 'GET', path: '/v1/tenders' });
    } catch (error) { caught = error; }
    expect(describeError(caught)).toBe('该部署未开放客户端接入');
    expect(describeError(caught)).not.toContain('重新登录');
  });

  it('shows the session-expired copy for a platform 112/401', async () => {
    let caught: unknown;
    try {
      await transportFor({ code: 'PLATFORM_SESSION_EXPIRED', message: '平台登录已失效，请重新登录', status: 401 })
        .request({ method: 'GET', path: '/v1/tenders' });
    } catch (error) { caught = error; }
    expect(describeError(caught)).toBe('平台登录已失效，请重新登录');
  });
});

/**
 * 主进程的写操作闸门（目标/权限/参数）没有 HTTP status，旧实现把它们全部落到
 * TRANSPORT_ERROR，于是「生成团队详评被拒」显示成「网络连接中断」。这里逐条钉住文案。
 */
describe('main-process gate denials never read as a network failure', () => {
  const transportFor = (error: { code: string; message: string; status?: number }) => new ConnectorTransport({
    connectorRequest: async () => ({ ok: false, error }),
  } as never);
  const catchWrite = async (error: { code: string; message: string; status?: number }) => {
    try {
      await transportFor(error).request({ method: 'POST', path: '/v1/tenders/T-1/analyses', json: { type: 'team' } });
    } catch (reason) { return reason as { code?: string; message?: string }; }
    throw new Error('expected the gate to reject');
  };
  const GATES: Array<[string, RegExp, string]> = [
    ['TARGET_UNKNOWN', /团队商机列表/, 'NOT_FOUND'],
    ['TARGET_DENIED', /不是团队商机/, 'FORBIDDEN'],
    ['TARGET_CHANGED', /校验过程中被改动/, 'CONFLICT'],
    ['TARGET_CATALOG_UNAVAILABLE', /团队商机列表读不出来/, 'SERVICE_UNAVAILABLE'],
    ['APPROVAL_DENIED', /取消了这次操作/, 'CANCELLED'],
    ['ANALYSIS_DENIED', /详评和当前商机对不上/, 'CONFLICT'],
    ['INVALID_ARGS', /不符合要求/, 'VALIDATION_ERROR'],
    ['PRIVACY_DENIED', /私人联系方式/, 'VALIDATION_ERROR'],
    ['ROLE_DENIED', /没有操作团队商机的权限/, 'FORBIDDEN'],
    ['ROLE_UNAVAILABLE', /无法确认当前账号的权限/, 'SERVICE_UNAVAILABLE'],
    ['ANALYSIS_UNAVAILABLE', /还没有可用的团队详评/, 'NOT_FOUND'],
  ];

  it.each(GATES)('explains %s instead of blaming the network', async (code, copy, expected) => {
    const caught = await catchWrite({ code, message: 'main-process gate message' });
    const text = describeError(caught);
    expect(text).toMatch(copy);
    expect(text).not.toContain('网络连接中断');
    expect(text).not.toContain(code);
    expect(caught.code).toBe(expected);
    expect(caught.code).not.toBe('TRANSPORT_ERROR');
  });

  it('still reports a real no-response failure as a transport problem', async () => {
    const caught = await catchWrite({ code: 'CONNECTOR_IO', message: 'external service request failed' });
    expect(caught.code).toBe('TRANSPORT_ERROR');
    const copy = describeFailure(caught);
    // 这一句确实在说“没拿到响应”，并给了下一步；不再借用“网络连接中断”这种诊断口吻。
    expect(copy.message).toContain('连不上招标雷达平台');
    expect(copy.retryable).toBe(true);
  });

  it('speaks by status when the server answered without a radar envelope', async () => {
    expect(describeError(await catchWrite({ code: 'HTTP_ERROR', message: 'external service returned an error', status: 400 })))
      .toBe('提交的内容不符合要求，请检查后重试。');
    expect((await catchWrite({ code: 'HTTP_ERROR', message: 'external service returned an error', status: 404 })).code).toBe('NOT_FOUND');
    expect((await catchWrite({ code: 'HTTP_ERROR', message: 'external service returned an error', status: 503 })).code).toBe('SERVICE_UNAVAILABLE');
  });
});

describe('Tender Radar unconfigured copy', () => {
  it('points platform-managed installs to the administrator and keeps the settings entry only for local installs', () => {
    expect(unconfiguredRadarCopy(true)).toContain('管理员');
    expect(unconfiguredRadarCopy(true)).not.toContain('知识与数据');
    expect(unconfiguredRadarCopy(true)).not.toContain('设置');
    expect(unconfiguredChatReason(true)).toContain('管理员');
    expect(unconfiguredChatReason(true)).not.toContain('知识与数据');
    expect(unconfiguredRadarCopy(false)).toContain('设置 → 知识与数据');
    expect(unconfiguredChatReason(false)).toContain('设置 → 知识与数据');
  });
});
