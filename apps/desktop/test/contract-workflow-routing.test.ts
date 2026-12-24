import { describe, expect, it } from 'vitest';
import { LinearRunner, type RunContext, type WorkflowDef } from '@sparkii/agent-host';
import { resolveWorkflowTemplates, workflowRuntimeTools } from '../electron/main/workflow.js';

describe('B7 contract-review v2 workflow routing (no steps def never crashes)', () => {
  const v2Def: WorkflowDef = {
    version: 2,
    engine: 'contract-review',
    phases: ['prepare', 'parse', 'deterministic', 'retrieve', 'review', 'verify', 'finalize'],
  };

  it('workflowRuntimeTools returns [] for contract-review engine and handles missing steps for linear', () => {
    expect(workflowRuntimeTools(['document.read', 'knowledge.search', 'report.export', 'read'], v2Def)).toEqual([]);
    // 其它 engine 用 steps ?? [] 防御：保留既有 read 特殊项，不因缺 steps 崩溃。
    expect(workflowRuntimeTools(['document.read', 'read'], { version: 2, engine: 'linear' } as WorkflowDef)).toEqual(['read']);
    expect(workflowRuntimeTools(['document.read', 'knowledge.search', 'report.export', 'read'], {
      version: 1,
      engine: 'linear',
      steps: [{ id: 'load', type: 'tool', ref: 'document.read' }, { id: 'review', type: 'skill', ref: 'contract_risk_review' }],
    })).toEqual(['document.read', 'read']);
  });

  it('resolveWorkflowTemplates tolerates missing steps and leaves legacy linear behavior intact', () => {
    const resolved = resolveWorkflowTemplates(v2Def);
    expect(resolved.steps).toEqual([]);
    expect(resolved.engine).toBe('contract-review');
    expect(resolved.phases).toEqual(v2Def.phases);
    const linear = resolveWorkflowTemplates({
      version: 1, engine: 'linear', steps: [{ id: 'extract', type: 'skill', ref: 'clause_extract' }],
    });
    expect(linear.steps?.[0]?.template).toBe('/skill:clause_extract');
  });

  it('LinearRunner on def without steps completes cleanly (does not throw)', async () => {
    const events: unknown[] = [];
    const ctx = {
      profileId: 'contract-review',
      sessionId: 's1',
      actor: 'u',
      input: {},
      runTool: async () => ({ ok: true, data: {} }),
      sendPrompt: async () => '{}',
      requestApproval: async (req: any) => ({ id: 'p1', ...req, status: 'pending' }) as any,
    } as RunContext;
    for await (const event of new LinearRunner().run({ version: 2, engine: 'linear', steps: [] }, ctx)) {
      events.push(event);
    }
    expect(events.map((event: any) => event.type)).toEqual(['workflow_completed']);
    for await (const event of new LinearRunner().run(v2Def, ctx)) {
      events.push(event);
    }
    expect((events.at(-1) as any).type).toBe('workflow_completed');
  });
});
