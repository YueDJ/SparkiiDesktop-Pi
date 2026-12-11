import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEVICE_ID_KEY, PlatformSession } from '../electron/main/platform-session.js';
import { saveSettings } from '../electron/main/settings.js';

/**
 * 设备是同一条稳定 UUID：首启生成、登录上报、换号只清票、换机/拷贝数据目录（DPAPI 解不开）
 * 时生成新 ID 而不是冒充原设备（设计 v1.2 D6 / §3.1）。
 */
class Secrets {
  readonly data = new Map<string, string>();
  /** 模拟「把 dataDir 拷到另一台机器」：文件在，但 DPAPI 解不开。 */
  unreadable = new Set<string>();
  available = true;
  isEncryptionAvailable(): boolean { return this.available; }
  async get(name: string): Promise<string | null> {
    if (this.unreadable.has(name)) return null;
    return this.data.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    if (!this.available) throw new Error('DPAPI unavailable');
    this.data.set(name, value);
  }
  async delete(name: string): Promise<boolean> { return this.data.delete(name); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

function make(secrets: Secrets) {
  return new PlatformSession({
    dataDir: dir,
    secrets,
    clientVersion: '3.1.8',
    fetchImpl: (async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) as typeof fetch,
    deviceName: 'DESKTOP / tester',
    probeTimeoutMs: 50,
    requestTimeoutMs: 50,
  });
}

describe('device id', () => {
  it('is generated on first start and reused on the next start', async () => {
    dir = await mkdtemp(join(tmpdir(), 'device-id-'));
    const secrets = new Secrets();
    await make(secrets).init();
    const first = secrets.data.get(DEVICE_ID_KEY);
    expect(first).toMatch(UUID);
    await make(secrets).init();
    expect(secrets.data.get(DEVICE_ID_KEY)).toBe(first);
  });

  it('is kept when the account changes; only the ticket is cleared', async () => {
    dir = await mkdtemp(join(tmpdir(), 'device-id-switch-'));
    const secrets = new Secrets();
    await saveSettings(dir, { platform: { baseUrl: 'https://rag.corp.com', email: 'a@b.c' } });
    await secrets.set('platform-session', JSON.stringify({
      version: 1, token: 'spk_old', sessionId: 's-1', baseUrl: 'https://rag.corp.com',
    }));
    const session = make(secrets);
    await session.init();
    const id = secrets.data.get(DEVICE_ID_KEY);
    expect(id).toMatch(UUID);
    await session.logout();
    expect(secrets.data.has('platform-session')).toBe(false);
    expect(secrets.data.get(DEVICE_ID_KEY)).toBe(id);
  });

  it('is regenerated when the copied keyring cannot be decrypted on another machine', async () => {
    dir = await mkdtemp(join(tmpdir(), 'device-id-copy-'));
    const source = new Secrets();
    await make(source).init();
    const original = source.data.get(DEVICE_ID_KEY);
    expect(original).toMatch(UUID);

    const copied = new Secrets();
    for (const [key, value] of source.data) copied.data.set(key, value);
    // 新机器：DPAPI 解不开旧值（Keyring.get 返回 null）。
    copied.unreadable.add(DEVICE_ID_KEY);
    await make(copied).init();
    expect(copied.data.get(DEVICE_ID_KEY)).toMatch(UUID);
    expect(copied.data.get(DEVICE_ID_KEY)).not.toBe(original);
  });

  it('never writes when DPAPI is unavailable, but keeps a per-process id', async () => {
    dir = await mkdtemp(join(tmpdir(), 'device-id-dpapi-'));
    const secrets = new Secrets();
    secrets.available = false;
    const session = make(secrets);
    await session.init();
    expect(secrets.data.has(DEVICE_ID_KEY)).toBe(false);
    expect(session.status().remembered).toBe(false);
  });
});
