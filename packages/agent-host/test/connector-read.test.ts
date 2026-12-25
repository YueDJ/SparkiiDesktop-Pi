import { describe, expect, it, vi } from 'vitest';
import { documentConnector, knowledgeConnector } from '@sparkii/connectors';
import { buildPiRuntimeTools } from '../src/pi-runtime-tools.js';

describe('main-hosted connector reads', () => {
  it('routes document.read and knowledge.search through requestAction and never calls local handler', async () => {
    const requestAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' },
      result: { ok: true, data: { path: '/tmp/a.pdf', chunks: [] } },
    }));
    const search = knowledgeConnector.tools.find((t) => t.name === 'knowledge.search')!;
    const read = documentConnector.tools.find((t) => t.name === 'document.read')!;
    const searchSpy = vi.spyOn(search, 'handler');
    const readSpy = vi.spyOn(read, 'handler');
    const defs = buildPiRuntimeTools({ tools: [read, search], requestAction });
    for (const def of defs) await def.execute('c1', { query: '高温' }, undefined, undefined, { model: { input: ['text'] } });
    expect(requestAction).toHaveBeenCalledTimes(2);
    expect(requestAction.mock.calls[0]![0]).toMatchObject({ toolName: 'document.read', executionHints: { supportsImages: false } });
    expect(searchSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('denies main-hosted tools when requestAction denies', async () => {
    const requestAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'denied' as const,
      decision: { decision: 'deny' as const, ruleId: 'profile.tool-not-declared', reason: 'not declared' },
      error: { code: 'TOOL_NOT_DECLARED', message: 'not declared' },
    }));
    const search = knowledgeConnector.tools.find((t) => t.name === 'knowledge.search')!;
    const spy = vi.spyOn(search, 'handler');
    const [tool] = buildPiRuntimeTools({ tools: [search], requestAction });
    const out = await tool.execute('c1', { query: '高温' });
    expect(spy).not.toHaveBeenCalled();
    expect(out.isError).toBe(true);
  });
});
