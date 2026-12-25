import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { Keyring } from '../electron/main/keyring.js';
import { UPDATE_HMAC_KEY_NAME, resolveUpdateHmacKey } from '../electron/main/update-bootstrap.js';

vi.mock('electron', () => ({ safeStorage: {} }));

describe('Keyring', () => {
  it('roundtrips encrypted secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-'));
    const fakeSafeStorage = { encryptString: (s: string) => Buffer.from(s).toString('base64'), decryptString: (b: Buffer) => b.toString('utf8') };
    const k = new Keyring(dir, fakeSafeStorage as any);
    await k.set('api', 'secret123');
    expect(await k.get('api')).toBe('secret123');
  });

  it('creates the storage directory when it does not exist', async () => {
    const base = mkdtempSync(join(tmpdir(), 'key-dir-'));
    const dir = join(base, 'nested', 'keyring');
    const fakeSafeStorage = { encryptString: (s: string) => Buffer.from(s).toString('base64'), decryptString: (b: Buffer) => b.toString('utf8') };
    const k = new Keyring(dir, fakeSafeStorage as any);
    await k.set('api', 'secret456');
    expect(await k.get('api')).toBe('secret456');
  });

  it('deletes an entry and reports whether it existed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-del-'));
    const fakeSafeStorage = { encryptString: (s: string) => Buffer.from(s).toString('base64'), decryptString: (b: Buffer) => b.toString('utf8') };
    const k = new Keyring(dir, fakeSafeStorage as any);
    await k.set('platform-session', 'spk_abc');
    expect(await k.has('platform-session')).toBe(true);
    expect(await k.delete('platform-session')).toBe(true);
    expect(await k.get('platform-session')).toBeNull();
    expect(await k.has('platform-session')).toBe(false);
    expect(await k.delete('platform-session')).toBe(false);
  });

  it('rejects a name with a colon (Windows ADS) on every write and read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-name-'));
    const fakeSafeStorage = { encryptString: (s: string) => Buffer.from(s).toString('base64'), decryptString: (b: Buffer) => b.toString('utf8') };
    const k = new Keyring(dir, fakeSafeStorage as any);
    await expect(k.set('apiKey:deepseek', 'v')).rejects.toThrow(/no colon/);
    await expect(k.get('apiKey:deepseek')).rejects.toThrow(/no colon/);
    await expect(k.delete('apiKey:deepseek')).rejects.toThrow(/no colon/);
    await expect(k.set('../escape', 'v')).rejects.toThrow(/no colon/);
  });

  it('refuses to persist when DPAPI is unavailable instead of writing plaintext', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-dpapi-'));
    const ss = {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString('utf8'),
    };
    const k = new Keyring(dir, ss as any);
    await expect(k.set('platform-session', 'spk_abc')).rejects.toThrow(/DPAPI unavailable/);
    expect(await k.get('platform-session')).toBeNull();
  });

  it('item332: existing-but-undecryptable entry throws instead of looking absent (no silent key rotation)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-corrupt-'));
    const good = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(`enc:${s}`),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
    };
    const first = new Keyring(dir, good as any);
    const secret = await resolveUpdateHmacKey(first);
    expect(secret.length).toBe(32);
    const keyFile = join(dir, `${UPDATE_HMAC_KEY_NAME}.enc`);
    const before = readFileSync(keyFile, 'utf8');

    const broken = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(`enc:${s}`),
      decryptString: () => { throw new Error('DPAPI decrypt failed (different machine)'); },
    };
    const second = new Keyring(dir, broken as any);
    const setSpy = vi.spyOn(second, 'set');
    await expect(second.get(UPDATE_HMAC_KEY_NAME)).rejects.toThrow(/decrypt failed/);
    await expect(resolveUpdateHmacKey(second)).rejects.toThrow(/decrypt failed/);
    expect(setSpy, 'key 存在但解不开时不得写入新 key').not.toHaveBeenCalled();
    expect(readFileSync(keyFile, 'utf8')).toBe(before);
  });

  it('item332: existing entry with DPAPI unavailable also throws rather than reporting absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-dpapi-corrupt-'));
    const good = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(`enc:${s}`),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
    };
    const k = new Keyring(dir, good as any);
    await k.set('api', 'secret');
    const unavailable = new Keyring(dir, {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString('utf8'),
    } as any);
    await expect(unavailable.get('api')).rejects.toThrow(/DPAPI unavailable/);
  });

  it('lists only .enc entries so a cleanup can enumerate secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-list-'));
    const fakeSafeStorage = { encryptString: (s: string) => Buffer.from(s).toString('base64'), decryptString: (b: Buffer) => b.toString('utf8') };
    const k = new Keyring(dir, fakeSafeStorage as any);
    await k.set('platform-session', 'a');
    await k.set('device-id', 'b');
    expect((await k.names()).sort()).toEqual(['device-id', 'platform-session']);
  });
});
