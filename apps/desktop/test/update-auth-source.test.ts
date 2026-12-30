/**
 * R1：登录态自动更新走平台鉴权镜像端点（spk_ 票 + 严格 401/403 + 不跟随重定向），
 * 未登录不自动检查 / 不回落公开静态源；含否定式断言与日志/审计不含票扫描。
 * 全程本地 loopback HTTP fixture + 离线 Ed25519 测试密钥，零外网、零真实票。
 */

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLocalFeedExecutor, type CustomHttpExecutor } from '../electron/main/update/updater-adapter.js';
import { resetAuditThrottle } from '../electron/main/update/audit.js';
import { PLATFORM_UPDATE_AUTH_PREFIX, resolveUpdateSettings } from '../electron/main/update/config.js';
import { initUpdateService, type UpdateDeps } from '../electron/main/update/service.js';
import { signatureInput } from '../electron/main/update/verifier.js';
import type { ChannelJson, ReleaseJson } from '../electron/main/update/types.js';

const KID = 'test-key-1';
const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const KEYS = {
  [KID]: {
    pem: publicKey as string,
    notBefore: '2000-01-01T00:00:00.000Z',
    notAfter: '2099-12-31T23:59:59.000Z',
  },
};

const VERSION = '0.3.0';
const NAME = 'Sparkii-0.3.0-win-x64.exe';
const ARTIFACT = Buffer.concat([Buffer.from('AUTH-'), Buffer.alloc(8192, 0x41), Buffer.from('-END')]);
const SHA512 = createHash('sha512').update(ARTIFACT).digest('base64');
const SECRET = Buffer.alloc(32, 9);
const TICKET_A = 'spk_ticket_A_fixture_123456';
const TICKET_B = 'spk_ticket_B_fixture_654321';

function signEnvelope(bytes: Buffer, kid = KID): string {
  const sig = sign(null, signatureInput(bytes, kid), privateKey).toString('base64');
  return JSON.stringify({ kid, signature: sig });
}

interface World {
  release: ReleaseJson;
  channel: ChannelJson;
  files: Record<string, Buffer>;
}

function buildWorld(): World {
  const now = Date.now();
  const release: ReleaseJson = {
    schemaVersion: 2, product: 'Sparkii', channel: 'stable', platform: 'win-x64',
    sequence: 11, nonce: 'nonce-auth-11',
    publishedAt: new Date(now - 3600_000).toISOString(),
    expiresAt: new Date(now + 72 * 3600_000).toISOString(),
    version: VERSION, minSupportedVersion: '0.1.0',
    rollback: false, allowDowngrade: false, mandatory: false, mandatoryAfter: null,
    rollout: { percentage: 100, salt: 's' },
    releaseNotes: { summary: '鉴权更新源', highlights: ['带票走镜像端点'] },
    artifact: { name: NAME, bytes: ARTIFACT.length, sha512: SHA512, url: `releases/${VERSION}/${NAME}` },
    requires: { minOSBuild: '10.0.0', minFreeDiskBytes: 0 },
  };
  const releaseBytes = Buffer.from(JSON.stringify(release), 'utf8');
  const channel: ChannelJson = {
    schemaVersion: 1, product: 'Sparkii', channel: 'stable', platform: 'win-x64',
    sequence: 11, targetVersion: VERSION,
    manifestPath: `releases/${VERSION}/release.json`,
    manifestSha256: createHash('sha256').update(releaseBytes).digest('hex'),
    signaturePath: `releases/${VERSION}/release.json.sig`,
    publishedAt: release.publishedAt,
  };
  const channelBytes = Buffer.from(JSON.stringify(channel), 'utf8');
  const files: Record<string, Buffer> = {
    '/channel.json': channelBytes,
    '/channel.json.sig': Buffer.from(signEnvelope(channelBytes)),
    [`/releases/${VERSION}/release.json`]: releaseBytes,
    [`/releases/${VERSION}/release.json.sig`]: Buffer.from(signEnvelope(releaseBytes)),
    [`/releases/${VERSION}/${NAME}`]: ARTIFACT,
  };
  return { release, channel, files };
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
}

interface ServerState {
  ticket: string | null;
  requests: RecordedRequest[];
  /** 按相对路径（如 channel.json / exe）覆写响应；返回 null 走默认。 */
  override?: (rel: string, req: http.IncomingMessage, res: http.ServerResponse) => boolean;
  /** 默认 401 是否回合法 channel JSON（验证不会被当成功）。 */
  authErrorBody?: Buffer;
}

interface FixtureServer {
  origin: string;
  legacyBase: string;
  state: ServerState;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

async function startFixtureServer(files: Record<string, Buffer>, opts: {
  ticket?: string | null;
  override?: ServerState['override'];
  authErrorBody?: Buffer;
} = {}): Promise<FixtureServer> {
  const state: ServerState = {
    ticket: opts.ticket === undefined ? TICKET_A : opts.ticket,
    requests: [],
    override: opts.override,
    authErrorBody: opts.authErrorBody,
  };
  const server = http.createServer((req, res) => {
    const recorded: RecordedRequest = {
      url: req.url ?? '',
      method: req.method ?? 'GET',
      headers: req.headers,
    };
    state.requests.push(recorded);
    const pathname = (req.url ?? '').split('?')[0];
    const staticPrefix = '/sparkii-updates/';
    const authPrefix = PLATFORM_UPDATE_AUTH_PREFIX;
    const isAuth = pathname.startsWith(authPrefix);
    let rel: string | null = null;
    if (isAuth) rel = pathname.slice(authPrefix.length);
    else if (pathname.startsWith(staticPrefix)) rel = pathname.slice(staticPrefix.length);
    if (rel == null) { res.writeHead(404); res.end('nf'); return; }

    if (isAuth) {
      if (!state.ticket || req.headers.authorization !== `Bearer ${state.ticket}`) {
        const body = state.authErrorBody ?? Buffer.from(JSON.stringify({ code: 401, message: 'unauthorized' }));
        res.writeHead(401, { 'content-type': 'application/json', 'content-length': String(body.length) });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
    }
    if (state.override?.(rel, req, res)) return;

    const body = files[`/${rel}`];
    if (body == null) { res.writeHead(404); res.end('nf'); return; }
    const headers: Record<string, string> = {
      'content-type': 'application/octet-stream',
      'content-length': String(body.length),
      etag: '"v1-fixture"',
      'cache-control': isAuth ? 'private, no-store' : 'no-store',
      'accept-ranges': 'bytes',
    };
    if (req.method === 'HEAD') { res.writeHead(200, headers); res.end(); return; }
    const range = req.headers.range;
    if (typeof range === 'string' && range.startsWith('bytes=')) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Number(m[2]) : body.length - 1;
      if (!m || start >= body.length || end >= body.length || start > end) {
        res.writeHead(416, { 'content-range': `bytes */${body.length}` });
        res.end();
        return;
      }
      const slice = body.subarray(start, end + 1);
      res.writeHead(206, {
        ...headers,
        'content-length': String(slice.length),
        'content-range': `bytes ${start}-${end}/${body.length}`,
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, headers);
    res.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    legacyBase: `http://127.0.0.1:${port}/sparkii-updates/`,
    state,
    get requests() { return state.requests; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function fakeUpdater(legacyBase: string, cacheRoot: string) {
  const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]): void => {
    for (const cb of listeners.get(event) ?? []) cb(...args);
  };
  const fake = {
    autoDownload: true, autoInstallOnAppQuit: true, disableDifferentialDownload: false,
    httpExecutor: undefined as unknown,
    setFeedURL(_cfg: { provider: string; url: string }) {},
    async checkForUpdates() {
      return {
        updateInfo: {
          version: VERSION, path: NAME, sha512: SHA512, size: ARTIFACT.length,
          files: [{ url: `${legacyBase}releases/${VERSION}/${NAME}`, sha512: SHA512, size: ARTIFACT.length }],
        },
      };
    },
    async downloadUpdate(cancellationToken?: { cancelled?: boolean }): Promise<string[]> {
      const executor = fake.httpExecutor as {
        download(url: URL, destination: string, options: Record<string, unknown>): Promise<string>;
      };
      if (!executor) throw new Error('fake updater: httpExecutor was not injected');
      if (cancellationToken?.cancelled) throw new Error('fake updater: cancelled before start');
      const url = `${legacyBase}releases/${VERSION}/${NAME}`;
      const cacheDir = join(cacheRoot, 'updater-cache', VERSION);
      mkdirSync(cacheDir, { recursive: true });
      const destination = join(cacheDir, NAME);
      await executor.download(new URL(url), destination, {
        sha512: SHA512,
        cancellationToken,
        onProgress: (p: unknown) => emit('download-progress', p),
      });
      return [destination];
    },
    on(event: string, cb: (...a: unknown[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return this;
    },
    removeListener(event: string, cb: (...a: unknown[]) => void) {
      listeners.set(event, (listeners.get(event) ?? []).filter((x) => x !== cb));
      return this;
    },
  };
  return fake;
}

interface Harness {
  dir: string;
  svc: ReturnType<typeof initUpdateService>;
  logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  audit: { append: ReturnType<typeof vi.fn> };
  sendEvent: ReturnType<typeof vi.fn>;
  fetchSpy: ReturnType<typeof vi.fn>;
  settingsRef: { platformBase: string; manualBase?: string; loggedIn: boolean; ticket: string | null; ticketOrigin?: string };
  cleanup(): void;
}

function makeHarness(world: World, opts: {
  platformBase: string;
  manualBase?: string;
  loggedIn?: boolean;
  ticket?: string | null;
  ticketOrigin?: string;
  dir?: string;
  afterFetch?: (url: string, res: Response) => void | Promise<void>;
}): Harness {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'sparkii-update-auth-'));
  resetAuditThrottle();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const audit = { append: vi.fn(async () => ({})) };
  const sendEvent = vi.fn();
  const fetchSpy = vi.fn(async (...args: Parameters<typeof fetch>) => {
    const res = await fetch(...args);
    await opts.afterFetch?.(String(args[0]), res);
    return res;
  });
  const settingsRef = {
    platformBase: opts.platformBase,
    manualBase: opts.manualBase,
    loggedIn: opts.loggedIn ?? true,
    ticket: opts.ticket === undefined ? TICKET_A : opts.ticket,
    ticketOrigin: opts.ticketOrigin,
  };
  const legacyBase = `${opts.platformBase}/sparkii-updates/`;
  const deps: UpdateDeps = {
    dataDir: dir,
    currentVersion: '0.2.4',
    resourcesPath: join(dir, 'resources'),
    logger,
    audit,
    sendEvent,
    loadSettings: async () => ({
      platform: { baseUrl: settingsRef.platformBase },
      ...(settingsRef.manualBase ? { update: { baseUrl: settingsRef.manualBase } } : {}),
    }) as never,
    saveSettings: vi.fn(async () => {}),
    isPlatformLoggedIn: () => settingsRef.loggedIn,
    getPlatformUpdateAuth: () => (
      settingsRef.loggedIn && settingsRef.ticket
        ? { origin: settingsRef.ticketOrigin ?? settingsRef.platformBase, ticket: settingsRef.ticket }
        : null
    ),
    keyringSecret: async () => SECRET,
    now: () => Date.now(),
    keys: KEYS,
    fetchFn: fetchSpy as unknown as typeof fetch,
    updater: fakeUpdater(legacyBase, dir) as never,
    freeDiskBytes: 10 ** 12,
  };
  const svc = initUpdateService(deps);
  return {
    dir,
    svc,
    logger,
    audit,
    sendEvent,
    fetchSpy,
    settingsRef,
    cleanup: () => {
      try { svc.shutdown(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assertNoSecret(h: Harness, secret: string): void {
  const all = JSON.stringify({
    logs: [...h.logger.info.mock.calls, ...h.logger.warn.mock.calls, ...h.logger.error.mock.calls],
    audits: h.audit.append.mock.calls,
    events: h.sendEvent.mock.calls,
  });
  expect(all).not.toContain(secret);
  expect(all).not.toContain('Bearer ');
}

let openServers: FixtureServer[] = [];
let openHarnesses: Harness[] = [];

beforeEach(() => {
  openServers = [];
  openHarnesses = [];
});
afterEach(async () => {
  for (const h of openHarnesses) h.cleanup();
  for (const s of openServers) await s.close();
});

async function fixture(files: Record<string, Buffer>, opts: Parameters<typeof startFixtureServer>[1] = {}): Promise<FixtureServer> {
  const s = await startFixtureServer(files, opts);
  openServers.push(s);
  return s;
}
function harness(world: World, opts: Parameters<typeof makeHarness>[1]): Harness {
  const h = makeHarness(world, opts);
  openHarnesses.push(h);
  return h;
}

describe('R1 登录态：只打鉴权镜像前缀且带 Bearer spk_ 票', () => {
  it('检查更新 + 下载安装包全部走 /api/v1/client-download/update/sparkii-updates/...，不打静态源，验签/校验仍过', async () => {
    const world = buildWorld();
    const server = await fixture(world.files);
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });

    const check = await h.svc.checkForUpdate(true);
    expect(check).toMatchObject({ ok: true });
    expect(check.message).toContain('0.3.0');

    const dl = await h.svc.downloadUpdate({ version: VERSION });
    expect(dl).toMatchObject({ ok: true });
    const state = await h.svc.getState();
    expect(state.phase).toBe('readyToInstall');
    expect(state.authState).toBe('ok');
    expect(state.local?.version).toBe(VERSION);
    expect(readFileSync(join(h.dir, 'updates', 'pending', VERSION, NAME)).equals(ARTIFACT)).toBe(true);

    // 只打鉴权前缀；每个请求都带 Bearer 票；绝不打公开静态路径。
    expect(server.requests.length).toBeGreaterThanOrEqual(9);
    for (const req of server.requests) {
      expect(req.url.startsWith(PLATFORM_UPDATE_AUTH_PREFIX), req.url).toBe(true);
      expect(req.headers.authorization).toBe(`Bearer ${TICKET_A}`);
    }
    expect(server.requests.some((r) => r.url.startsWith('/sparkii-updates/'))).toBe(false);
    const rels = server.requests.map((r) => r.url.slice(PLATFORM_UPDATE_AUTH_PREFIX.length));
    expect(rels).toContain('channel.json');
    expect(rels).toContain('channel.json.sig');
    expect(rels).toContain(`releases/${VERSION}/release.json`);
    expect(rels).toContain(`releases/${VERSION}/release.json.sig`);
    expect(rels).toContain(`releases/${VERSION}/${NAME}`);
    expect(rels.some((r) => r.startsWith('update/') || r === 'update')).toBe(false);

    assertNoSecret(h, TICKET_A);
  });

  it('executor 支持 HEAD（Content-Length/ETag）与 Range 续传，且两者都只把票发到鉴权前缀', async () => {
    const world = buildWorld();
    const server = await fixture(world.files);
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-update-auth-exec-'));
    try {
      const executor: CustomHttpExecutor = createLocalFeedExecutor({
        dataDir: dir,
        baseUrl: server.legacyBase,
        release: world.release,
        source: 'platform',
        getPlatformAuth: () => ({ origin: server.origin, ticket: TICKET_A }),
        requestTimeoutMs: 3000,
      });
      const target = new URL(`releases/${VERSION}/${NAME}`, server.legacyBase);
      const head = await executor.head!(target);
      expect(head.status).toBe(200);
      expect(head.headers['content-length']).toBe(String(ARTIFACT.length));
      expect(head.headers.etag).toBe('"v1-fixture"');
      expect(head.headers['cache-control']).toBe('private, no-store');
      expect(server.requests.at(-1)?.method).toBe('HEAD');
      expect(server.requests.at(-1)?.url).toBe(`${PLATFORM_UPDATE_AUTH_PREFIX}releases/${VERSION}/${NAME}`);
      expect(server.requests.at(-1)?.headers.authorization).toBe(`Bearer ${TICKET_A}`);

      const dest = join(dir, 'resume', NAME);
      mkdirSync(join(dir, 'resume'), { recursive: true });
      writeFileSync(`${dest}.part`, ARTIFACT.subarray(0, 1000));
      await executor.download(target, dest, {
        expectedBytes: ARTIFACT.length,
        expectedSha512: SHA512,
        timeoutMs: 3000,
      });
      expect(readFileSync(dest).equals(ARTIFACT)).toBe(true);
      const rangeReq = server.requests.find((r) => r.headers.range != null);
      expect(rangeReq).toBeDefined();
      expect(rangeReq?.url).toBe(`${PLATFORM_UPDATE_AUTH_PREFIX}releases/${VERSION}/${NAME}`);
      expect(rangeReq?.headers.range).toBe('bytes=1000-');
      expect(rangeReq?.headers.authorization).toBe(`Bearer ${TICKET_A}`);
      expect(server.requests.every((r) => r.headers.authorization === `Bearer ${TICKET_A}`)).toBe(true);
      expect(server.requests.some((r) => r.url.startsWith('/sparkii-updates/'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R1 否定式：票不外泄到静态源 / 非平台 origin / 302 目标', () => {
  it('手填 settings.update.baseUrl 即使已登录也走静态且绝不带 Authorization 票', async () => {
    const world = buildWorld();
    const server = await fixture(world.files);
    const h = harness(world, {
      platformBase: server.origin,
      manualBase: server.legacyBase,
      loggedIn: true,
      ticket: TICKET_A,
    });
    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: true });
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.every((r) => r.url.startsWith('/sparkii-updates/'))).toBe(true);
    expect(server.requests.every((r) => r.headers.authorization == null)).toBe(true);
    expect(server.requests.some((r) => r.url.startsWith(PLATFORM_UPDATE_AUTH_PREFIX))).toBe(false);
    assertNoSecret(h, TICKET_A);
  });

  it('票 origin 与更新源 origin 不一致 ⇒ fail closed，不向任何 origin 发请求', async () => {
    const world = buildWorld();
    const server = await fixture(world.files);
    const other = await fixture(world.files);
    const h = harness(world, {
      platformBase: server.origin,
      ticket: TICKET_A,
      ticketOrigin: other.origin,
    });
    const result = await h.svc.checkForUpdate(true);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('AUTH_SOURCE_MISMATCH');
    expect(server.requests).toEqual([]);
    expect(other.requests).toEqual([]);
    expect(h.fetchSpy).not.toHaveBeenCalled();
  });

  it('鉴权端点 302 到另一端口 ⇒ 不跟随、不带票发第二个请求、检查失败', async () => {
    const world = buildWorld();
    const other = await fixture(world.files);
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (rel === 'channel.json') {
          res.writeHead(302, { location: `${other.origin}/leak` });
          res.end();
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    const result = await h.svc.checkForUpdate(true);
    expect(result.ok).toBe(false);
    expect(server.requests.length).toBe(1);
    expect(server.requests[0]?.url).toBe(`${PLATFORM_UPDATE_AUTH_PREFIX}channel.json`);
    expect(other.requests).toEqual([]);
    expect(h.fetchSpy).toHaveBeenCalledTimes(1);
    assertNoSecret(h, TICKET_A);
  });

  it('安装包下载遇 302 到另一端口 ⇒ 不跟随、不带票发第二个请求、下载失败', async () => {
    const world = buildWorld();
    const other = await fixture(world.files);
    let redirectExe = false;
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (redirectExe && rel === `releases/${VERSION}/${NAME}`) {
          res.writeHead(302, { location: `${other.origin}/leak.exe` });
          res.end();
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    redirectExe = true;
    const dl = await h.svc.downloadUpdate({ version: VERSION });
    expect(dl.ok).toBe(false);
    expect(other.requests).toEqual([]);
    assertNoSecret(h, TICKET_A);
  });
});

describe('R1 错误映射：401/403/404/416/503/500', () => {
  it('401 不重试并进入「需要登录」态；401 body 即使像合法 channel 也不被当成功；换新票后立即用新票', async () => {
    const world = buildWorld();
    const server = await fixture(world.files, { ticket: 'spk_other', authErrorBody: world.files['/channel.json'] });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    const first = await h.svc.checkForUpdate(true);
    expect(first).toMatchObject({ ok: false, reason: 'AUTH_REQUIRED', message: '登录平台后检查更新' });
    let state = await h.svc.getState();
    expect(state.phase).toBe('error');
    expect(state.errorCode).toBe('AUTH_REQUIRED');
    expect(state.authState).toBe('auth_required');
    expect(state.remote).toBeNull();
    expect(server.requests.length).toBe(1);
    expect(server.requests[0]?.url).toBe(`${PLATFORM_UPDATE_AUTH_PREFIX}channel.json`);

    // 自动与手动检查都不再重试风暴（不发新请求）。
    expect(await h.svc.checkForUpdate(false)).toMatchObject({ ok: false, reason: 'AUTH_REQUIRED' });
    expect(await h.svc.checkForUpdate(true)).toMatchObject({ ok: false, reason: 'AUTH_REQUIRED' });
    expect(server.requests.length).toBe(1);

    // 重新登录拿到新票（同 origin）：会话变化后持久化的 401 态失效，下一次立即用新票。
    server.state.ticket = TICKET_B;
    h.settingsRef.ticket = TICKET_B;
    expect(await h.svc.onPlatformSessionChanged()).toBe(true);
    state = await h.svc.getState();
    expect(state.authState).toBe('ok');
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    expect(server.requests.slice(1).every((r) => r.headers.authorization === `Bearer ${TICKET_B}`)).toBe(true);
    assertNoSecret(h, TICKET_A);
    assertNoSecret(h, TICKET_B);
  });

  it('403 提示客户端更新接入已关闭/联系管理员，状态为 access_denied 且不再自动请求', async () => {
    const world = buildWorld();
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (rel === 'channel.json') {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 403 }));
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: false, reason: 'ACCESS_DISABLED' });
    expect(result.message).toContain('客户端更新接入已关闭');
    expect(result.message).toContain('联系管理员');
    const state = await h.svc.getState();
    expect(state.authState).toBe('access_denied');
    expect(state.errorCode).toBe('ACCESS_DISABLED');
    expect(server.requests.length).toBe(1);
    expect(await h.svc.checkForUpdate(false)).toMatchObject({ ok: false, reason: 'ACCESS_DISABLED' });
    expect(server.requests.length).toBe(1);
  });

  it.each([503, 500] as const)('元数据 %s ⇒ 失败并计入退避（NETWORK，下一次自动检查被 BACKOFF 抑制）', async (status) => {
    const world = buildWorld();
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (rel === 'channel.json') {
          res.writeHead(status);
          res.end('err');
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: false, reason: 'NETWORK' });
    expect(server.requests.length).toBe(1);
    const auto = await h.svc.checkForUpdate(false);
    expect(auto).toMatchObject({ ok: false, reason: 'BACKOFF' });
    expect(server.requests.length).toBe(1);
  });

  it('元数据 416 ⇒ 按 NETWORK 失败（不退化成成功）', async () => {
    const world = buildWorld();
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (rel === 'channel.json') {
          res.writeHead(416, { 'content-range': 'bytes */0' });
          res.end();
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    expect(await h.svc.checkForUpdate(true)).toMatchObject({ ok: false, reason: 'NETWORK' });
  });

  it('安装包下载 401 ⇒ 进入需要登录态并停止后续自动请求，不落盘坏包', async () => {
    const world = buildWorld();
    let authExe = false;
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (authExe && rel === `releases/${VERSION}/${NAME}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 401 }));
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    authExe = true;
    const dl = await h.svc.downloadUpdate({ version: VERSION });
    expect(dl).toMatchObject({ ok: false, reason: 'AUTH_REQUIRED', message: '登录平台后检查更新' });
    const state = await h.svc.getState();
    expect(state.authState).toBe('auth_required');
    expect(state.errorCode).toBe('AUTH_REQUIRED');
    expect(existsSync(join(h.dir, 'updates', 'pending', VERSION, NAME))).toBe(false);
    const before = server.requests.length;
    expect(await h.svc.checkForUpdate(false)).toMatchObject({ ok: false, reason: 'AUTH_REQUIRED' });
    expect(server.requests.length).toBe(before);
  });

  it('无 .part 的安装包请求仍 416 ⇒ 下载失败且不成功落盘（不退化成成功）', async () => {
    const world = buildWorld();
    let failExe = false;
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (rel === `releases/${VERSION}/${NAME}` && failExe) {
          res.writeHead(416, { 'content-range': `bytes */${ARTIFACT.length}` });
          res.end();
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    failExe = true;
    const dl = await h.svc.downloadUpdate({ version: VERSION });
    expect(dl.ok).toBe(false);
    expect(existsSync(join(h.dir, 'updates', 'pending', VERSION, NAME))).toBe(false);
  });
});

describe('R1 未登录 / 登出 / 换号', () => {
  it('未登录且无手填源：不发任何更新请求，状态为 logged_out，设置提示登录平台', async () => {
    const world = buildWorld();
    const server = await fixture(world.files);
    const h = harness(world, { platformBase: server.origin, loggedIn: false, ticket: null });
    const s = resolveUpdateSettings(
      { platform: { baseUrl: server.origin } },
      { platformLoggedIn: false },
    );
    expect(s.baseUrl).toBe('');
    expect(s.source).toBe('none');
    expect(s.authRequired).toBe(true);

    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: false, reason: 'LOGIN_REQUIRED', message: '登录平台后检查更新' });
    expect(server.requests).toEqual([]);
    expect(h.fetchSpy).not.toHaveBeenCalled();
    const state = await h.svc.getState();
    expect(state.authState).toBe('logged_out');
    expect(state.baseUrl).toBeNull();
    expect((await h.svc.getSettings()).baseUrl).toBe('');
    expect(await h.svc.downloadUpdate({ version: VERSION })).toMatchObject({ ok: false, reason: 'LOGIN_REQUIRED' });
    expect(server.requests).toEqual([]);
  });

  it('未登录但显式手填 baseUrl（开发/应急）仍走静态手动检查，绝不带票', async () => {
    const world = buildWorld();
    const server = await fixture(world.files);
    const h = harness(world, {
      platformBase: server.origin,
      manualBase: server.legacyBase,
      loggedIn: false,
      ticket: null,
    });
    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: true });
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.every((r) => r.url.startsWith('/sparkii-updates/'))).toBe(true);
    expect(server.requests.every((r) => r.headers.authorization == null)).toBe(true);
    const state = await h.svc.getState();
    expect(state.authState).toBe('ok');
    expect(state.baseUrl).toBe(server.legacyBase);
  });

  it('换号后立即走新 origin + 新票；登出后停止自动更新且不发请求', async () => {
    const world = buildWorld();
    const serverA = await fixture(world.files, { ticket: TICKET_A });
    const serverB = await fixture(world.files, { ticket: TICKET_B });
    const h = harness(world, { platformBase: serverA.origin, ticket: TICKET_A });

    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    expect(serverA.requests.every((r) => r.headers.authorization === `Bearer ${TICKET_A}`)).toBe(true);
    const aCount = serverA.requests.length;

    // 换号：新 origin + 新票
    h.settingsRef.platformBase = serverB.origin;
    h.settingsRef.ticket = TICKET_B;
    expect(await h.svc.onPlatformSessionChanged()).toBe(true);
    expect(await h.svc.onPlatformSessionChanged()).toBe(false);
    expect((await h.svc.getState()).baseUrl).toBe(`${serverB.origin}/sparkii-updates/`);
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    expect(serverA.requests.length).toBe(aCount);
    expect(serverB.requests.length).toBeGreaterThan(0);
    expect(serverB.requests.every((r) => r.url.startsWith(PLATFORM_UPDATE_AUTH_PREFIX))).toBe(true);
    expect(serverB.requests.every((r) => r.headers.authorization === `Bearer ${TICKET_B}`)).toBe(true);

    // 登出：停止自动更新，不发任何请求
    const bCount = serverB.requests.length;
    h.settingsRef.loggedIn = false;
    h.settingsRef.ticket = null;
    expect(await h.svc.onPlatformSessionChanged()).toBe(true);
    const state = await h.svc.getState();
    expect(state.authState).toBe('logged_out');
    expect(state.baseUrl).toBeNull();
    expect(await h.svc.checkForUpdate(false)).toMatchObject({ ok: false, reason: 'LOGIN_REQUIRED' });
    expect(await h.svc.checkForUpdate(true)).toMatchObject({ ok: false, reason: 'LOGIN_REQUIRED' });
    expect(serverA.requests.length).toBe(aCount);
    expect(serverB.requests.length).toBe(bCount);
    assertNoSecret(h, TICKET_A);
    assertNoSecret(h, TICKET_B);
  });
});

describe('R1 状态持久化与调度：区分未登录 vs 已登录 401，401 不进短退避', () => {
  it('update-state 持久化可区分 logged_out 与 auth_required（含会话指纹），成功检查清除', async () => {
    const { UpdateStateStore } = await import('../electron/main/update/state-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-update-auth-state-'));
    try {
      const store = new UpdateStateStore({ dataDir: dir, secret: SECRET, now: () => Date.now() });
      await store.setAuthState('logged_out', null);
      const reopened = new UpdateStateStore({ dataDir: dir, secret: SECRET, now: () => Date.now() });
      expect((await reopened.read()).authState).toBe('logged_out');
      expect((await reopened.read()).authTicketFp).toBeUndefined();

      await reopened.setAuthState('auth_required', 'fp-abc');
      const reopened2 = new UpdateStateStore({ dataDir: dir, secret: SECRET, now: () => Date.now() });
      expect((await reopened2.read()).authState).toBe('auth_required');
      expect((await reopened2.read()).authTicketFp).toBe('fp-abc');

      await reopened2.markSuccess(Date.now());
      const reopened3 = new UpdateStateStore({ dataDir: dir, secret: SECRET, now: () => Date.now() });
      expect((await reopened3.read()).authState).toBeUndefined();
      expect((await reopened3.read()).authTicketFp).toBeUndefined();
      expect(reopened3.isTampered()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('调度层：AUTH_REQUIRED / LOGIN_REQUIRED / ACCESS_DISABLED 不进入 30s 退避风暴（走闸门心跳），NETWORK 走退避', async () => {
    const { startUpdateScheduling } = await import('../electron/main/update-bootstrap.js');
    const run = async (reason: string): Promise<number[]> => {
      const delays: number[] = [];
      const service = { checkForUpdate: vi.fn(async () => ({ ok: false, reason })) };
      const handle = startUpdateScheduling({
        service,
        settings: async () => ({ platform: { baseUrl: 'http://127.0.0.1:9' }, update: {} }) as never,
        isPlatformLoggedIn: () => true,
        now: () => 1_000_000,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        setTimer: (ms: number) => { delays.push(ms); return delays.length; },
        clearTimer: () => {},
      });
      await new Promise((r) => setTimeout(r, 0));
      handle.tickNow();
      await new Promise((r) => setTimeout(r, 0));
      handle.stop();
      return delays;
    };
    const authDelays = await run('AUTH_REQUIRED');
    expect(authDelays).toContain(15 * 60_000);
    expect(authDelays).not.toContain(30_000);
    const deniedDelays = await run('ACCESS_DISABLED');
    expect(deniedDelays).not.toContain(30_000);
    const loginDelays = await run('LOGIN_REQUIRED');
    expect(loginDelays).not.toContain(30_000);
    const networkDelays = await run('NETWORK');
    expect(networkDelays).toContain(30_000);
  });
});

describe('R1 契约 §6：channel.json 404 静默按无更新；其它白名单文件 404 失败退避', () => {
  it('channel.json 404 ⇒ 安静按「已是最新」处理，不写验签失败审计、不进入错误重试风暴', async () => {
    const world = buildWorld();
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (rel === 'channel.json') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 404, message: 'no current release' }));
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: true });
    const state = await h.svc.getState();
    expect(state.phase).toBe('idle');
    expect(state.errorCode).toBeNull();
    expect(state.remote).toBeNull();
    expect(state.authState).toBe('ok');
    expect(server.requests.length).toBe(1);
    expect(server.requests[0]?.url).toBe(`${PLATFORM_UPDATE_AUTH_PREFIX}channel.json`);
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${TICKET_A}`);
    expect(h.logger.warn).not.toHaveBeenCalled();
    const audits = h.audit.append.mock.calls.map((c) => c[0] as { action?: string });
    expect(audits.some((a) => a.action === 'update.verify-failed' || a.action === 'update.check-failed')).toBe(false);

    // 成功时间已推进：下一次自动检查被 TOO_SOON 抑制，不会再发请求。
    expect(await h.svc.checkForUpdate(false)).toMatchObject({ ok: false, reason: 'TOO_SOON' });
    expect(server.requests.length).toBe(1);
  });

  it('release.json 404 ⇒ 算失败并按退避重试（NETWORK + BACKOFF）', async () => {
    const world = buildWorld();
    const server = await fixture(world.files, {
      override: (rel, _req, res) => {
        if (rel === `releases/${VERSION}/release.json`) {
          res.writeHead(404);
          res.end('nf');
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: false, reason: 'NETWORK' });
    const state = await h.svc.getState();
    expect(state.phase).toBe('error');
    expect(state.errorCode).toBe('NETWORK');
    expect(server.requests.length).toBe(3);
    expect(await h.svc.checkForUpdate(false)).toMatchObject({ ok: false, reason: 'BACKOFF' });
    expect(server.requests.length).toBe(3);
  });

  it('桌面不请求 release-manifest.json / .blockmap（可选文件缺失不重试），也不请求 latest.yml', async () => {
    const world = buildWorld();
    const server = await fixture(world.files);
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    expect((await h.svc.downloadUpdate({ version: VERSION })).ok).toBe(true);
    expect(server.requests.some((r) =>
      r.url.includes('release-manifest') || r.url.includes('.blockmap') || r.url.includes('latest.yml'))).toBe(false);
  });
});

describe('PR #252 复审 B1：Range 416 清缓存后无 Range 重拉完整文件', () => {
  it('预置 .part → 首次带 Range 收 416 → 第二次请求无 Range 且最终下载/校验成功', async () => {
    const world = buildWorld();
    const server = await fixture(world.files, {
      override: (rel, req, res) => {
        if (rel === `releases/${VERSION}/${NAME}` && req.headers.range) {
          res.writeHead(416, { 'content-range': `bytes */${ARTIFACT.length}` });
          res.end();
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    // 预置 updater cache 的 .part（size < expectedBytes），模拟历史中断留下的前缀。
    const cacheDir = join(h.dir, 'updater-cache', VERSION);
    mkdirSync(cacheDir, { recursive: true });
    const dest = join(cacheDir, NAME);
    writeFileSync(`${dest}.part`, ARTIFACT.subarray(0, 100));

    const dl = await h.svc.downloadUpdate({ version: VERSION });
    expect(dl).toMatchObject({ ok: true });
    expect(existsSync(`${dest}.part`)).toBe(false);
    expect(readFileSync(join(h.dir, 'updates', 'pending', VERSION, NAME)).equals(ARTIFACT)).toBe(true);

    const exeReqs = server.requests.filter((r) => r.url.endsWith(`/releases/${VERSION}/${NAME}`));
    expect(exeReqs.length).toBe(2);
    expect(exeReqs[0]?.headers.range).toBe('bytes=100-');
    expect(exeReqs[1]?.headers.range).toBeUndefined();
    expect(exeReqs.every((r) => r.headers.authorization === `Bearer ${TICKET_A}`)).toBe(true);
    expect(exeReqs.every((r) => r.url.startsWith(PLATFORM_UPDATE_AUTH_PREFIX))).toBe(true);
  });

  it('重拉后仍 416（无 Range 请求也 416）⇒ 正常失败并写 update.failed（不无限重试）', async () => {
    const world = buildWorld();
    let count = 0;
    const server = await fixture(world.files, {
      override: (rel, req, res) => {
        if (rel === `releases/${VERSION}/${NAME}`) {
          count += 1;
          res.writeHead(416, { 'content-range': `bytes */${ARTIFACT.length}` });
          res.end();
          return true;
        }
        return false;
      },
    });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    const cacheDir = join(h.dir, 'updater-cache', VERSION);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, `${NAME}.part`), ARTIFACT.subarray(0, 100));
    const dl = await h.svc.downloadUpdate({ version: VERSION });
    expect(dl.ok).toBe(false);
    expect(count).toBe(2);
    const actions = h.audit.append.mock.calls.map((c) => (c[0] as { action?: string }).action);
    expect(actions).toContain('update.failed');
    expect(actions).not.toContain('update.verify-failed');
  });
});

describe('PR #252 复审 B2：在途检查遇登出/换号立即作废，旧票不外发、旧结果不覆盖新状态', () => {
  it('channel.json 返回后登出：不再请求后续 metadata、不带旧票；旧检查不覆盖 logged_out 状态', async () => {
    const world = buildWorld();
    const server = await fixture(world.files);
    let hRef: Harness;
    let triggered = false;
    const h = harness(world, {
      platformBase: server.origin,
      ticket: TICKET_A,
      afterFetch: async (url) => {
        if (!triggered && url.endsWith('/channel.json')) {
          triggered = true;
          hRef.settingsRef.loggedIn = false;
          hRef.settingsRef.ticket = null;
          await hRef.svc.onPlatformSessionChanged();
        }
      },
    });
    hRef = h;
    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: false, reason: 'ABORTED' });
    expect(server.requests.length).toBe(1);
    expect(server.requests[0]?.url).toBe(`${PLATFORM_UPDATE_AUTH_PREFIX}channel.json`);
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${TICKET_A}`);
    expect(server.requests.some((r) => r.url.includes('channel.json.sig'))).toBe(false);
    const state = await h.svc.getState();
    expect(state.authState).toBe('logged_out');
    expect(state.baseUrl).toBeNull();
    expect(state.remote).toBeNull();
    expect(state.phase).toBe('idle');
    expect(state.errorCode).toBeNull();
    assertNoSecret(h, TICKET_A);
  });

  it('channel.json 返回后换号：旧检查作废，后续只用新票/新 origin，不覆盖新会话状态', async () => {
    const world = buildWorld();
    const serverA = await fixture(world.files, { ticket: TICKET_A });
    const serverB = await fixture(world.files, { ticket: TICKET_B });
    let hRef: Harness;
    let triggered = false;
    const h = harness(world, {
      platformBase: serverA.origin,
      ticket: TICKET_A,
      afterFetch: async (url) => {
        if (!triggered && url.startsWith(serverA.origin) && url.endsWith('/channel.json')) {
          triggered = true;
          hRef.settingsRef.platformBase = serverB.origin;
          hRef.settingsRef.ticket = TICKET_B;
          await hRef.svc.onPlatformSessionChanged();
        }
      },
    });
    hRef = h;
    const result = await h.svc.checkForUpdate(true);
    expect(result).toMatchObject({ ok: false, reason: 'ABORTED' });
    expect(serverA.requests.length).toBe(1);
    expect(serverB.requests.length).toBe(0);

    const state = await h.svc.getState();
    expect(state.authState).toBe('ok');
    expect(state.baseUrl).toBe(`${serverB.origin}/sparkii-updates/`);
    expect(state.remote).toBeNull();
    expect(state.phase).toBe('idle');
    expect(state.errorCode).toBeNull();

    const next = await h.svc.checkForUpdate(true);
    expect(next).toMatchObject({ ok: true });
    expect(serverA.requests.length).toBe(1);
    expect(serverB.requests.length).toBeGreaterThan(0);
    expect(serverB.requests.every((r) => r.url.startsWith(PLATFORM_UPDATE_AUTH_PREFIX))).toBe(true);
    expect(serverB.requests.every((r) => r.headers.authorization === `Bearer ${TICKET_B}`)).toBe(true);
    assertNoSecret(h, TICKET_A);
    assertNoSecret(h, TICKET_B);
  });

  it('换号/登出清理旧账号 remote/choiceRequired 与 phase，不残留空版本或旧账号版本', async () => {
    const world = buildWorld();
    const serverA = await fixture(world.files, { ticket: TICKET_A });
    const serverB = await fixture(world.files, { ticket: TICKET_B });
    const h = harness(world, { platformBase: serverA.origin, ticket: TICKET_A });
    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    expect((await h.svc.getState()).phase).toBe('available');
    expect((await h.svc.getState()).remote?.version).toBe(VERSION);

    h.settingsRef.platformBase = serverB.origin;
    h.settingsRef.ticket = TICKET_B;
    await h.svc.onPlatformSessionChanged();
    let state = await h.svc.getState();
    expect(state.remote).toBeNull();
    expect(state.choiceRequired).toBe(false);
    expect(state.progress).toBeNull();
    expect(state.phase).toBe('idle');
    expect(state.errorCode).toBeNull();
    expect(state.baseUrl).toBe(`${serverB.origin}/sparkii-updates/`);

    expect((await h.svc.checkForUpdate(true)).ok).toBe(true);
    expect((await h.svc.getState()).phase).toBe('available');
    h.settingsRef.loggedIn = false;
    h.settingsRef.ticket = null;
    await h.svc.onPlatformSessionChanged();
    state = await h.svc.getState();
    expect(state.authState).toBe('logged_out');
    expect(state.remote).toBeNull();
    expect(state.phase).toBe('idle');
    expect(state.baseUrl).toBeNull();
  });
});

describe('PR #252 复审非阻塞 4：调度器级未登录三类自动触发均 0 请求', () => {
  it('定时心跳 / 网络恢复 / 系统恢复在未登录时都不发任何更新请求', async () => {
    const { startUpdateScheduling } = await import('../electron/main/update-bootstrap.js');
    const world = buildWorld();
    const server = await fixture(world.files);
    const h = harness(world, { platformBase: server.origin, loggedIn: false, ticket: null });
    const timers: Array<{ ms: number; fn: () => void; active: boolean }> = [];
    let online = false;
    const net = {
      get online() { return online; },
    };
    const powerHandlers = new Map<string, () => void>();
    const spy = vi.spyOn(h.svc, 'checkForUpdate');
    const handle = startUpdateScheduling({
      service: h.svc,
      settings: async () => ({ platform: { baseUrl: server.origin }, update: {} }) as never,
      isPlatformLoggedIn: () => false,
      now: () => Date.now(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      hasActiveWork: () => false,
      net,
      powerMonitor: {
        on: (name: string, cb: () => void) => { powerHandlers.set(name, cb); },
        removeListener: (name: string) => { powerHandlers.delete(name); },
      },
      setTimer: (ms: number, fn: () => void) => {
        const t = { ms, fn, active: true };
        timers.push(t);
        return t;
      },
      clearTimer: (handle: unknown) => { (handle as { active: boolean }).active = false; },
      jitterSeed: 'sched-unlogged-zero-request',
    });
    await new Promise((r) => setTimeout(r, 0));

    // 系统恢复
    powerHandlers.get('resume')?.();
    await new Promise((r) => setTimeout(r, 25));
    // 网络恢复（offline -> online 边沿轮询）
    online = true;
    const poll = [...timers].reverse().find((t) => t.active && t.ms === 60_000);
    expect(poll).toBeDefined();
    poll?.fn();
    await new Promise((r) => setTimeout(r, 25));
    // 定时心跳
    const heartbeat = [...timers].reverse().find((t) => t.active && t.ms === 15 * 60_000);
    expect(heartbeat).toBeDefined();
    heartbeat?.fn();
    await new Promise((r) => setTimeout(r, 25));

    expect(spy).toHaveBeenCalled();
    for (const r of spy.mock.results) {
      expect(await r.value).toMatchObject({ ok: false, reason: 'LOGIN_REQUIRED' });
    }
    expect(server.requests).toEqual([]);
    expect(h.fetchSpy).not.toHaveBeenCalled();
    handle.stop();
  });
});


describe('PR #252 复审非阻塞 3：鉴权态持久化失败时进程内兜底仍阻止同票重试', () => {
  it('401 后 setAuthState 落盘失败 ⇒ 进程内 lastAuthFailure 仍拦下一次自动检查，零新增请求', async () => {
    const { UpdateStateStore } = await import('../electron/main/update/state-store.js');
    const world = buildWorld();
    const server = await fixture(world.files, { ticket: 'spk_other', authErrorBody: world.files['/channel.json'] });
    const h = harness(world, { platformBase: server.origin, ticket: TICKET_A });
    const spy = vi.spyOn(UpdateStateStore.prototype, 'setAuthState').mockRejectedValue(new Error('disk full'));
    try {
      const first = await h.svc.checkForUpdate(true);
      expect(first).toMatchObject({ ok: false, reason: 'AUTH_REQUIRED' });
      expect(server.requests.length).toBe(1);
      expect((await h.svc.getState()).authState).toBe('auth_required');

      const stillBlocked = await h.svc.checkForUpdate(false);
      expect(stillBlocked).toMatchObject({ ok: false, reason: 'AUTH_REQUIRED' });
      expect(server.requests.length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});
