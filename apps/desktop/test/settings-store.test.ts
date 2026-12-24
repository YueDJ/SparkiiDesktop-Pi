import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadApiKey, loadSettings, saveApiKey, saveSettings, updateSettings } from '../electron/main/settings.js';
import { Keyring } from '../electron/main/keyring.js';

vi.mock('electron', () => ({ safeStorage: {} }));

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`enc:${value}`),
    decryptString: (buffer: Buffer) => buffer.toString().replace(/^enc:/, ''),
  } as any;
}

let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function makeDir() {
  dir = await mkdtemp(join(tmpdir(), 'sparkii-settings-'));
  return dir;
}

describe('settings store', () => {
  it('returns defaults when no settings file exists', async () => {
    const d = await makeDir();
    expect(await loadSettings(d)).toEqual({});
  });

  it('roundtrips saved settings', async () => {
    const d = await makeDir();
    await saveSettings(d, {
      activeProviderId: 'deepseek',
      providers: [
        { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
      ],
      maxAgents: 2,
    });
    const loaded = await loadSettings(d);
    expect(loaded.activeProviderId).toBe('deepseek');
    expect(loaded.providers).toEqual([
      { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
    ]);
    expect(loaded.maxAgents).toBe(2);
  });

  it('persists activeProviderId and providers without writing keys to settings.json', async () => {
    const d = await makeDir();
    await saveSettings(
      d,
      {
        activeProviderId: 'ollama',
        providers: [
          { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
          { id: 'claude-compat', name: 'Claude 兼容', baseUrl: 'https://example.com', api: 'anthropic-messages' },
        ],
      },
    );
    const raw = await readFile(join(d, 'settings.json'), 'utf8');
    expect(raw).toContain('"activeProviderId": "ollama"');
    expect(raw).toContain('"id": "claude-compat"');
    expect(raw).not.toContain('sk-secret');

    const loaded = await loadSettings(d);
    expect(loaded.activeProviderId).toBe('ollama');
    expect(loaded.providers).toEqual([
      { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
      { id: 'claude-compat', name: 'Claude 兼容', baseUrl: 'https://example.com', api: 'anthropic-messages' },
    ]);
  });

  it('loads and saves per-provider keys under apiKey:<providerId>', async () => {
    const d = await makeDir();
    const keyring = new Keyring(join(d, 'keyring'), fakeSafeStorage());
    await saveApiKey(keyring, 'deepseek', 'sk-deepseek');
    expect(await loadApiKey(keyring, 'deepseek')).toBe('sk-deepseek');
    expect(await loadApiKey(keyring, 'ollama')).toBeNull();
  });

  it('roundtrips thinking level defaults', async () => {
    const d = await makeDir();
    await saveSettings(d, {
      defaultThinkingLevel: 'high',
      modelThinkingLevels: { 'deepseek/deepseek-v4-pro': 'max' },
    });
    const loaded = await loadSettings(d);
    expect(loaded.defaultThinkingLevel).toBe('high');
    expect(loaded.modelThinkingLevels).toEqual({ 'deepseek/deepseek-v4-pro': 'max' });
  });

  it('persists approvalTrustedDirs and keeps them across partial updates', async () => {
    const d = await makeDir();
    await saveSettings(d, {
      approvalTrustedDirs: [{ path: 'C:/projects/proj', addedAt: 123, source: 'approval-card' }],
    });
    expect((await loadSettings(d)).approvalTrustedDirs).toEqual([
      { path: 'C:/projects/proj', addedAt: 123, source: 'approval-card' },
    ]);
    await updateSettings(d, (current) => ({ ...current, maxAgents: 3 }));
    expect((await loadSettings(d)).approvalTrustedDirs).toEqual([
      { path: 'C:/projects/proj', addedAt: 123, source: 'approval-card' },
    ]);
  });

  it('drops retired approval settings on load and save', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sparkii-settings-'));
    dir = dataDir;
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      approvalTimeoutMs: 5000,
      permissionModes: { reviewer: { provider: 'x' } },
      approvalTrustedDirs: [{ path: 'C:/projects/a', addedAt: 1, source: 'settings' }],
    }));
    const loaded = await loadSettings(dataDir);
    expect(loaded).not.toHaveProperty('approvalTimeoutMs');
    expect(loaded).not.toHaveProperty('permissionModes');
    expect(loaded.approvalTrustedDirs).toHaveLength(1);
    await updateSettings(dataDir, (current) => current);
    const onDisk = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
    expect(onDisk).not.toHaveProperty('approvalTimeoutMs');
    expect(onDisk).not.toHaveProperty('permissionModes');
    expect(onDisk.approvalTrustedDirs).toHaveLength(1);
  });

  it('normalizes the legacy Kimi Coding base URL on save and load', async () => {
    const d = await makeDir();
    await saveSettings(d, {
      providers: [{
        id: 'kimi-coding',
        name: 'Kimi Coding',
        baseUrl: 'https://api.kimi.com/coding/',
        api: 'openai-completions',
      }],
    });
    expect((await loadSettings(d)).providers?.[0]?.baseUrl)
      .toBe('https://api.kimi.com/coding/v1');
    expect(await readFile(join(d, 'settings.json'), 'utf8'))
      .toContain('https://api.kimi.com/coding/v1');
  });
});

describe('settings write serialization', () => {
  // settings.json 是整文件覆盖：登录、旧连接迁移、默认库绑定会同时写。
  // 没有队列时，两个「读-改-写」交错会让后写的把先写的字段整个抹掉。
  it('keeps both fields when two read-modify-write calls race', async () => {
    const d = await makeDir();
    await saveSettings(d, { maxAgents: 1 });
    await Promise.all([
      updateSettings(d, (current) => ({ ...current, legacy: { supersededAt: '2026-01-01T00:00:00.000Z' } })),
      updateSettings(d, (current) => ({
        ...current,
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'kb-1' }] },
      })),
    ]);
    const loaded = await loadSettings(d);
    expect(loaded.maxAgents).toBe(1);
    expect(loaded.legacy?.supersededAt).toBe('2026-01-01T00:00:00.000Z');
    expect(loaded.rag?.bindings).toEqual([{ agentId: 'knowledge-qa', defaultDatasetId: 'kb-1' }]);
  });

  it('hands the mutator the latest snapshot, not a stale read', async () => {
    const d = await makeDir();
    await saveSettings(d, {});
    const reads: Array<number | undefined> = [];
    await Promise.all([
      updateSettings(d, (current) => { reads.push(current.maxAgents); return { ...current, maxAgents: 2 }; }),
      updateSettings(d, (current) => { reads.push(current.maxAgents); return { ...current, providers: [] }; }),
    ]);
    expect(reads).toContain(2);
    expect((await loadSettings(d)).providers).toEqual([]);
    expect((await loadSettings(d)).maxAgents).toBe(2);
  });

  it('a rejected mutation does not poison the queue', async () => {
    const d = await makeDir();
    await saveSettings(d, { maxAgents: 1 });
    await expect(updateSettings(d, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await updateSettings(d, (current) => ({ ...current, maxAgents: 3 }));
    expect((await loadSettings(d)).maxAgents).toBe(3);
    expect((await loadSettings(d)).legacy).toBeUndefined();
  });
});
