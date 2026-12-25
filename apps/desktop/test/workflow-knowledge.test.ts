import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../electron/main/workflow.js';

const kbRt = {
  profileOf: () => ({ profile: { manifest: { name: 'rag-agent' } } }),
  subject: { userId: 'tester' },
};

describe('workflow knowledge.search routing', () => {
  it('routes runTool knowledge.search through hooks.routeAction', async () => {
    const routeAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' },
      result: { ok: true, data: { chunks: [], documents: [] } },
    }));
    const out = await runTool(
      kbRt as any, {} as any, 'knowledge.search', { query: '高温津贴怎么发' }, 's1', 'rag-agent',
      undefined, { taskId: 't1' }, { routeAction }, new Set(['knowledge.search']),
    );
    expect(out).toEqual({ ok: true, data: { chunks: [], documents: [] } });
    expect(routeAction).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'knowledge.search', args: { query: '高温津贴怎么发' } }),
      { taskId: 't1' }, new Set(['knowledge.search']),
    );
  });

  it('fails closed without routeAction hook', async () => {
    const out = await runTool(kbRt as any, {} as any, 'knowledge.search', { query: 'x' }, 's1', 'rag-agent');
    expect(out).toEqual({
      ok: false,
      error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED', message: 'workflow routeAction hook is required' },
    });
  });
});
