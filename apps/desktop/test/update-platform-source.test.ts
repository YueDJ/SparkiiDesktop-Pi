// 自动更新源跟随平台登录服务器：service 层装配判据（登录态 / 登出回退 / 派生源校验与审计）。

import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetAuditThrottle } from '../electron/main/update/audit.js';
import { PLACEHOLDER_UPDATE_URL, resolveUpdateSettings } from '../electron/main/update/config.js';
import { initUpdateService, type UpdateDeps } from '../electron/main/update/service.js';

let dir: string;
const SECRET = Buffer.alloc(32, 21);

async function startServer(onRequest?: (url: string) => void): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    onRequest?.(req.url ?? '');
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function baseDeps(over: Partial<UpdateDeps> = {}): UpdateDeps {
  return {
    dataDir: dir,
    currentVersion: '0.2.0',
    resourcesPath: join(dir, 'resources'),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    audit: { append: vi.fn(async () => ({})) },
    sendEvent: vi.fn(),
    loadSettings: async () => ({}),
    saveSettings: vi.fn(async () => {}),
    keyringSecret: async () => SECRET,
    now: () => Date.now(),
    freeDiskBytes: 10 ** 12,
    ...over,
  } as UpdateDeps;
}

beforeEach(() => {
  resetAuditThrottle();
  dir = mkdtempSync(join(tmpdir(), 'sparkii-platform-update-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('UpdateService 的更新源跟随平台登录服务器', () => {
  it('登录后 getSettings 返回平台派生源；换登录服务器后跟随变化；登出后不再使用旧派生源', async () => {
    const platform = { baseUrl: 'http://113.46.158.86' };
    let loggedIn = false;
    let settingsStore: Record<string, unknown> = { platform };
    const saved: Array<Record<string, unknown>> = [];
    const svc = initUpdateService(baseDeps({
      loadSettings: async () => ({ ...settingsStore }) as never,
      saveSettings: async (patch) => {
        saved.push(patch as Record<string, unknown>);
        settingsStore = { ...settingsStore, ...(patch as Record<string, unknown>) };
      },
      isPlatformLoggedIn: () => loggedIn,
    }));

    // 未登录：不派生，退回既有逻辑（DEFAULT 为空 ⇒ 关闭）。
    expect((await svc.getSettings()).baseUrl).toBe('');

    loggedIn = true;
    expect((await svc.getSettings()).baseUrl).toBe('http://113.46.158.86/sparkii-updates/');

    platform.baseUrl = 'http://1.94.55.61:8443';
    expect((await svc.getSettings()).baseUrl).toBe('http://1.94.55.61:8443/sparkii-updates/');

    // 退出登录：platform.baseUrl 作为记住地址仍在 settings 里，但会话已无票 ⇒ 回退且不再派生。
    loggedIn = false;
    expect((await svc.getSettings()).baseUrl).toBe('');
    expect((await svc.getState()).baseUrl).toBeNull();

    // 显式自定义更新源仍优先，且走原有 normalizeBaseUrl + saveUpdateSettings 审计。
    loggedIn = true;
    const audit = vi.fn(async () => ({}));
    const svc2 = initUpdateService(baseDeps({
      audit: { append: audit },
      loadSettings: async () => ({ ...settingsStore }) as never,
      saveSettings: async (patch) => {
        saved.push(patch as Record<string, unknown>);
        settingsStore = { ...settingsStore, ...(patch as Record<string, unknown>) };
      },
      isPlatformLoggedIn: () => loggedIn,
    }));
    const result = await svc2.saveSettings({ baseUrl: 'http://10.0.0.5/sparkii-updates' });
    expect(result.ok).toBe(true);
    expect((await svc2.getSettings()).baseUrl).toBe('http://10.0.0.5/sparkii-updates/');
    const rows = audit.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(rows.some((r) => r.action === 'update.settings-changed'
      && String(r.payloadSummary).includes('BASE_URL_CHANGED'))).toBe(true);
    expect(saved.length).toBeGreaterThan(0);

    // 显式覆盖即使登出也仍是既有逻辑里的优先项。
    loggedIn = false;
    expect((await svc2.getSettings()).baseUrl).toBe('http://10.0.0.5/sparkii-updates/');
  });

  it('历史 localhost 占位 update.baseUrl 视为未设置，登录后自动走平台派生', async () => {
    const svc = initUpdateService(baseDeps({
      loadSettings: async () => ({
        platform: { baseUrl: 'http://113.46.158.86' },
        update: { baseUrl: PLACEHOLDER_UPDATE_URL },
      }) as never,
      isPlatformLoggedIn: () => true,
    }));
    expect((await svc.getSettings()).baseUrl).toBe('http://113.46.158.86/sparkii-updates/');
  });

  it('登录后检查更新实际请求鉴权前缀并带 Bearer 票；登出后不再发旧源请求', async () => {
    const seen: string[] = [];
    const server = await startServer((url) => seen.push(url));
    try {
      let loggedIn = true;
      const ticket = 'spk_fixture_ticket';
      const fetchSpy = vi.fn((...args: Parameters<typeof fetch>) => fetch(...args));
      const svc = initUpdateService(baseDeps({
        loadSettings: async () => ({ platform: { baseUrl: server.origin } }) as never,
        isPlatformLoggedIn: () => loggedIn,
        getPlatformUpdateAuth: () => (loggedIn ? { origin: server.origin, ticket } : null),
        fetchFn: fetchSpy as unknown as typeof fetch,
      }));

      await svc.checkForUpdate(true);
      expect(seen).toEqual(['/api/v1/client-download/update/sparkii-updates/channel.json']);
      expect(fetchSpy).toHaveBeenCalled();
      const firstCall = fetchSpy.mock.calls[0]!;
      expect(String(firstCall[0])).toBe(`${server.origin}/api/v1/client-download/update/sparkii-updates/channel.json`);
      expect((firstCall[1] as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${ticket}` });
      expect((firstCall[1] as RequestInit).redirect).toBe('manual');

      // 登出：无显式更新源、DEFAULT 为空 ⇒ 未登录不检查（LOGIN_REQUIRED），不再拿旧派生源去查。
      fetchSpy.mockClear();
      seen.length = 0;
      loggedIn = false;
      const outcome = await svc.checkForUpdate(true);
      expect(outcome).toMatchObject({ ok: false, reason: 'LOGIN_REQUIRED', message: '登录平台后检查更新' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('非法 platform.baseUrl 在服务层 fail closed（不派生、不发起网络）', async () => {
    const fetchSpy = vi.fn((...args: Parameters<typeof fetch>) => fetch(...args));
    const svc = initUpdateService(baseDeps({
      loadSettings: async () => ({ platform: { baseUrl: 'http://user:pass@platform.example/?x=1' } }) as never,
      isPlatformLoggedIn: () => true,
      fetchFn: fetchSpy as unknown as typeof fetch,
    }));
    expect((await svc.getSettings()).baseUrl).toBe('');
    const outcome = await svc.checkForUpdate(true);
    expect(outcome).toMatchObject({ ok: false, reason: 'NO_BASE_URL' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('update-bootstrap 调度使用同一平台登录判据', () => {
  it('resolveUpdateSettings 调度读取与 service 一致：登出后 baseUrl 为空', () => {
    const settings = { platform: { baseUrl: 'http://113.46.158.86' } };
    expect(resolveUpdateSettings(settings, { platformLoggedIn: true }).baseUrl)
      .toBe('http://113.46.158.86/sparkii-updates/');
    expect(resolveUpdateSettings(settings, { platformLoggedIn: false }).baseUrl).toBe('');
  });
});
