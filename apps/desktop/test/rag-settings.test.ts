import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { ragFromSettings, DEFAULT_RAG_BASE_URL, pruneStaleRagBindings } from '../electron/main/rag-settings.js';
import { loadSettings, saveSettings } from '../electron/main/settings.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string { const dir = mkdtempSync(join(tmpdir(), 'sparkii-rag-settings-')); dirs.push(dir); return dir; }

describe('ragFromSettings', () => {
  it('fills defaults when rag is missing', () => {
    expect(ragFromSettings({})).toEqual({
      baseUrl: DEFAULT_RAG_BASE_URL,
      similarityThreshold: 0.2,
      vectorSimilarityWeight: 0.3,
      bindings: [],
    });
  });

  it('does not copy apiKey from the stored rag block', () => {
    const out = ragFromSettings({
      rag: {
        baseUrl: 'http://rag.example',
        similarityThreshold: 0.4,
        vectorSimilarityWeight: 0.5,
        bindings: [{ agentId: 'a', defaultDatasetId: 'ds' }],
        apiKey: 'should-not-leak',
      } as never,
    });
    expect(out).toEqual({
      baseUrl: 'http://rag.example',
      similarityThreshold: 0.4,
      vectorSimilarityWeight: 0.5,
      bindings: [{ agentId: 'a', defaultDatasetId: 'ds' }],
    });
    expect(out).not.toHaveProperty('apiKey');
  });
});

describe('pruneStaleRagBindings', () => {
  it('removes bindings whose dataset is not in the platform list and keeps valid ones', async () => {
    const dir = tempDir();
    await saveSettings(dir, {
      theme: 'dark',
      rag: {
        baseUrl: 'http://rag.example', similarityThreshold: 0.4,
        bindings: [
          { agentId: 'knowledge-qa', defaultDatasetId: 'ds_gone' },
          { agentId: 'bid-writing', defaultDatasetId: 'ds_keep' },
        ],
      },
    });
    await pruneStaleRagBindings(dir, ['ds_keep', 'ds_other']);
    const after = await loadSettings(dir);
    expect(after.rag?.bindings).toEqual([{ agentId: 'bid-writing', defaultDatasetId: 'ds_keep' }]);
    expect(after.rag).toMatchObject({ baseUrl: 'http://rag.example', similarityThreshold: 0.4 });
    expect(after.theme).toBe('dark');
  });

  it('clears all bindings when the platform sends no datasets', async () => {
    const dir = tempDir();
    await saveSettings(dir, { rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'ds_old' }] } });
    await pruneStaleRagBindings(dir, []);
    expect((await loadSettings(dir)).rag?.bindings).toEqual([]);
  });

  it('leaves an empty or missing binding list untouched', async () => {
    const empty = tempDir();
    await saveSettings(empty, { theme: 'light', rag: { bindings: [] } });
    await pruneStaleRagBindings(empty, ['ds_1']);
    expect(await loadSettings(empty)).toEqual({ theme: 'light', rag: { bindings: [] } });

    const missing = tempDir();
    await saveSettings(missing, { theme: 'dark' });
    await pruneStaleRagBindings(missing, ['ds_1']);
    expect(await loadSettings(missing)).toEqual({ theme: 'dark' });
  });
});
