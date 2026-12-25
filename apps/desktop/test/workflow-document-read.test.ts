import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../electron/main/workflow.js';

const docRt = {
  profileOf: () => ({ profile: { manifest: { name: 'contract-review', displayName: '合同审核' } } }),
  subject: { userId: 'tester' },
};

describe('workflow document.read', () => {
  it('routes runTool document.read through hooks.routeAction', async () => {
    const routeAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' },
      result: { ok: true, data: { text: 'x', engine: 'native' } },
    }));
    const out = await runTool(
      docRt as any, {} as any, 'document.read', { documents: ['/tmp/a.docx'] }, 's1', 'contract-review',
      undefined, { taskId: 't1' }, { routeAction }, new Set(['document.read']),
    );
    expect(out).toEqual({ ok: true, data: { text: 'x', engine: 'native' } });
    expect(routeAction).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'document.read', args: { documents: ['/tmp/a.docx'] } }),
      { taskId: 't1' }, new Set(['document.read']),
    );
  });

  it('strips images from routeAction result (never enters workflow JSONL/state)', async () => {
    const base64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
    const routeAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' },
      result: {
        ok: true,
        data: { text: '已附上页图', engine: 'vision' },
        images: [{ page: 1, total: 5, mimeType: 'image/jpeg', data: base64 }],
      },
    }));
    const out = await runTool(
      docRt as any, {} as any, 'document.read', { documents: ['/tmp/a.pdf'] }, 's1', 'contract-review',
      undefined, { taskId: 't1' }, { routeAction }, new Set(['document.read']),
    );
    expect(JSON.stringify(out)).not.toContain(base64);
    expect((out as { images?: unknown }).images).toBeUndefined();
    expect(JSON.stringify(out)).toContain('vision');
  });

  it('recursively strips nested images fields from routeAction result', async () => {
    const base64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
    const routeAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' },
      result: {
        ok: true,
        data: { text: 'ok', images: [{ data: base64 }], nested: { images: [{ data: base64 }], keep: 1 } },
        items: [{ images: [{ data: base64 }], id: 'a' }],
      },
    }));
    const out = await runTool(
      docRt as any, {} as any, 'document.read', { documents: ['/tmp/a.pdf'] }, 's1', 'contract-review',
      undefined, { taskId: 't1' }, { routeAction }, new Set(['document.read']),
    );
    expect(JSON.stringify(out)).not.toContain(base64);
    expect(JSON.stringify(out)).not.toContain('images');
    expect(JSON.stringify(out)).toContain('"keep":1');
  });

  it('runTool fails closed without routeAction hook', async () => {
    const out = await runTool(
      docRt as any, {} as any, 'document.read', { documents: ['/tmp/a.pdf'] }, 's1', 'contract-review',
    );
    expect(out).toEqual({
      ok: false,
      error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED', message: 'workflow routeAction hook is required' },
    });
  });
});
