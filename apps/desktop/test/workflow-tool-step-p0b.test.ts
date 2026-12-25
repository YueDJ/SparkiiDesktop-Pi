import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTool, workflowRuntimeTools } from '../electron/main/workflow.js';

const rt = {
  profileOf: () => ({ profile: { manifest: { displayName: 'p' } } }),
  security: { taskLifecycle: { owner: () => ({ taskId: 't1', admission: { sessionId: 's1', generation: 1 } }) } },
} as any;
const broker = {} as any;

describe('P0b-A5 workflow tool steps', () => {
  it('workflow tool steps route through unified action router for read and write', async () => {
    const seen: any[] = [];
    const routeAction = vi.fn(async (request: any, owner: any, allowed: any) => {
      seen.push({ request, owner, allowed: [...allowed] });
      return {
        requestId: request.requestId, status: 'executed',
        decision: { decision: 'allow', ruleId: 'platform.connector-read', reason: 'ok' },
        result: { ok: true, data: { ok: true } },
      };
    });
    const outRead = await runTool(
      rt, broker, 'knowledge.search', { query: 'x' }, 's1', 'general', () => {},
      { taskId: 't1', admission: { sessionId: 's1', generation: 1 } },
      { routeAction }, new Set(['knowledge.search', 'read']),
    );
    const outWrite = await runTool(
      rt, broker, 'report.export', { title: 'T' }, 's1', 'general', () => {},
      { taskId: 't1', admission: { sessionId: 's1', generation: 1 } },
      { routeAction }, new Set(['report.export', 'read']),
    );
    expect(outRead).toEqual({ ok: true, data: { ok: true } });
    expect(outWrite).toEqual({ ok: true, data: { ok: true } });
    expect(routeAction).toHaveBeenCalledTimes(2);
    expect(seen[0].request).toMatchObject({ toolName: 'knowledge.search', args: { query: 'x' } });
    expect(seen[1].request).toMatchObject({ toolName: 'report.export' });
    const src = readFileSync(join(__dirname, '..', 'electron', 'main', 'workflow.ts'), 'utf8');
    expect(src).not.toContain("broker.route({\n    ...connectorWriteProposal");
    expect(src).not.toContain('executeDocumentRead(args as');
  });

  it('workflow task replacement and unlisted step tools are denied; ownerAssert passed', async () => {
    const ipcSrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    expect(ipcSrc).toContain('workflowOwnerAssert');
    expect(ipcSrc).toContain('WORKFLOW_TOOL_NOT_ALLOWED');
    expect(ipcSrc).toContain('const result = await actionRouter.route(request, sid, owner.admission, workflowOwnerAssert);');
    expect(ipcSrc).toContain("      routeAction,\n    }, app.getPath('documents'));");
    const src = readFileSync(join(__dirname, '..', 'electron', 'main', 'workflow.ts'), 'utf8');
    expect(src).toContain('}, hooks, new Set(workflowRuntimeTools(pr.profile.agent.tools, rawDef))),');
    const r = workflowRuntimeTools(
      ['read', 'knowledge.search', 'report.export'],
      { steps: [{ type: 'tool', ref: 'knowledge.search' }] } as any,
    );
    expect(r).toEqual(['read', 'knowledge.search']);
  });
});
