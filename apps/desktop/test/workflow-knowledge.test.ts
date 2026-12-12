import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool } from '../electron/main/workflow.js';

let dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

describe('workflow knowledge.search routing', () => {
  it('runs a SparkiiRAG workflow search and writes the domain into rag bindings', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'wf-rag-'));
    dirs.push(dataDir);
    await mkdir(join(dataDir, 'pi-agent'), { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://rag.example:9380' },
    }), 'utf8');
    const paths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === '/api/v1/datasets') {
        return new Response('{"code":0,"data":[{"id":"law","name":"法规"}]}', {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (path === '/api/v1/retrieval') {
        return new Response('{"code":0,"data":{"chunks":[],"doc_aggs":[]}}', {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected request ${url}`);
    }));
    const rt = {
      dataDir,
      subject: { userId: 'tester' },
      profileOf: () => ({
        dir: join(dataDir, 'profiles', 'rag-agent'),
        profile: {
          manifest: { name: 'rag-agent', knowledge: { enabled: true, picker: 'hidden', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
      }),
      knowledgeToken: async (backend: string) => (backend === 'sparkiirag' ? 'rag-key' : null),
      platform: { managedByPlatform: () => false, knowledgeConnection: () => null },
    };
    const out = await runTool(
      rt as never,
      {} as never,
      'knowledge.search',
      { query: '高温津贴怎么发' },
      's1',
      'rag-agent',
    );
    expect(out.ok).toBe(true);
    expect(paths).toContain('/api/v1/retrieval');
    const settings = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')) as {
      rag?: { bindings?: unknown };
      sparkiionto?: { bindings?: unknown };
    };
    expect(settings.rag?.bindings).toEqual([{ agentId: 'rag-agent', defaultDatasetId: 'law' }]);
    expect(settings.sparkiionto).toBeUndefined();
  });

  it('uses the platform origin and ticket for a workflow search, never the local key', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'wf-platform-'));
    dirs.push(dataDir);
    await mkdir(join(dataDir, 'pi-agent'), { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://127.0.0.1:9380' },
    }), 'utf8');
    const seen: Array<{ origin: string; auth: string | null }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ origin: new URL(String(url)).origin, auth: new Headers(init?.headers).get('authorization') });
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/datasets') {
        return new Response('{"code":0,"data":[{"id":"kb-1","name":"Test"}]}', {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{"code":0,"data":{"chunks":[],"doc_aggs":[]}}', {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }));
    const rt = {
      dataDir,
      subject: { userId: 'tester' },
      profileOf: () => ({
        dir: join(dataDir, 'profiles', 'rag-agent'),
        profile: {
          manifest: { name: 'rag-agent', knowledge: { enabled: true, picker: 'hidden', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
      }),
      // 旧 Key 在托管态取不出来（来源闸门），平台会话才是唯一凭据。
      knowledgeToken: async () => null,
      platform: {
        managedByPlatform: () => true,
        knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_platform' }),
      },
    };
    const out = await runTool(
      rt as never,
      {} as never,
      'knowledge.search',
      { query: '高温津贴怎么发' },
      's1',
      'rag-agent',
    );
    expect(out.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((row) => row.origin))).toEqual(new Set(['https://platform.example']));
    expect(seen.every((row) => row.auth === 'Bearer spk_platform')).toBe(true);
  });
});
