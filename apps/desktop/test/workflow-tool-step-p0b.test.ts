import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditStore, TaskGrantRegistry } from '@sparkii/approval';
import {
  createWorkflowRouteAction,
  runTool,
  workflowRuntimeTools,
} from '../electron/main/workflow.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';

const rt = {
  profileOf: () => ({ profile: { manifest: { displayName: 'p' } } }),
  security: { taskLifecycle: { owner: () => ({ taskId: 't1', admission: { sessionId: 's1', generation: 1 } }) } },
} as any;
const broker = {} as any;
const normalizeEol = (value: string) => value.replace(/\r\n/g, '\n');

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
    const src = normalizeEol(readFileSync(join(__dirname, '..', 'electron', 'main', 'workflow.ts'), 'utf8'));
    expect(src).not.toContain("broker.route({\n    ...connectorWriteProposal");
    expect(src).not.toContain('executeDocumentRead(args as');
  });

  it('workflow routeAction enforces workflow subset, owner/admission replacement and Router ownerAssert with real Router/AuditStore/lifecycle', async () => {
    const ipcSrc = normalizeEol(readFileSync(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8'));
    expect(ipcSrc).toContain('createWorkflowRouteAction({');
    expect(ipcSrc).toContain("getActiveSessionId: () => activeWorkflowSessionId");
    expect(ipcSrc).toContain('      routeAction,\n    }, app.getPath(\'documents\'));');
    const workflowSrc = normalizeEol(readFileSync(join(__dirname, '..', 'electron', 'main', 'workflow.ts'), 'utf8'));
    expect(workflowSrc).toContain('}, hooks, new Set(workflowRuntimeTools(pr.profile.agent.tools, rawDef))),');

    const audit = new AuditStore(':memory:');
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const makeGrant = (taskId: string) => ({
      taskId, sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
      unattended: false, planMode: 'execute', permissionMode: 'ask',
      workspaceRoot: 'C:/ws', workspaceIdentity: 'object:c:/ws', inputRoots: [], scratchRoot: 'C:/scratch',
      networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 600_000,
    }) as any;
    await lifecycle.start(async () => makeGrant('t1'), undefined, undefined, 's1');
    const admission = lifecycle.currentAdmission('s1')!;
    const executed: string[] = [];
    const normalized: string[] = [];
    let assertCalls = 0;
    let throwOnOwnerAssert = false;
    const router = createRuntimeActionRouter({
      lifecycle,
      normalizer: {
        normalize: vi.fn(async (req: any) => {
          normalized.push(req.toolName);
          return {
            id: `action-${req.toolName}`, subjectId: 'u1', taskId: 't1', sessionId: 's1',
            agentId: 'general', profileId: 'general', toolName: req.toolName,
            capability: 'connector.invoke', approvalClass: 'auto',
            resources: [{ kind: 'connector', value: req.toolName, scope: 'external' }],
            payload: req.args, payloadHash: 'h', risk: 'read', reason: 'r',
          };
        }),
        authorizeRead: vi.fn(),
        authorizeTarget: vi.fn(),
      } as any,
      profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60_000 }),
      platformReady: () => true,
      approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any,
      revalidate: async () => true,
      validateApproval: (action) => action,
      audit: { append: async (event) => { await audit.append(event as never); } },
      requestApproval: vi.fn(async () => ({ choice: 'once' as const, proposalId: 'p1' })),
      declaredToolsOf: () => new Set(['read', 'knowledge.search', 'report.export']),
      async execute(action, _grant, _auth, context) {
        executed.push(action.toolName);
        if (throwOnOwnerAssert) context?.assertOwner();
        return { result: { ok: true } };
      },
    });
    const routeAction = createWorkflowRouteAction({
      getActiveSessionId: () => 's1',
      assertTaskOwner: (sid, expected, kind) => {
        assertCalls += 1;
        if (throwOnOwnerAssert && assertCalls >= 2) throw new Error('workflow owner assertion rejected');
        lifecycle.assertOwner(sid, expected as any, kind as any);
      },
      audit,
      actor: () => 'u1',
      actionRouter: router,
    });
    const owner = { taskId: 't1', admission };

    const okOut = await routeAction(
      { requestId: 'r-ok', toolCallId: 'c-ok', toolName: 'read', args: {} },
      owner, new Set(['read']),
    );
    expect(okOut).toMatchObject({ status: 'executed', result: { ok: true } });
    expect(executed).toEqual(['read']);
    expect(normalized).toContain('read');

    const denyOut = await routeAction(
      { requestId: 'r-deny', toolCallId: 'c-deny', toolName: 'report.export', args: {} },
      owner, new Set(['read']),
    );
    expect(denyOut).toMatchObject({ status: 'denied', error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED' } });
    expect(executed).toEqual(['read']);
    expect(normalized).not.toContain('report.export');
    let rows = await audit.query({});
    const deniedRows = rows.filter((row) => row.action === 'action.denied' && row.ruleId === 'workflow.tool-not-allowed');
    expect(deniedRows).toHaveLength(1);
    expect(deniedRows[0]).toMatchObject({ resource: 'report.export', capability: 'unknown', scope: 'system', decision: 'denied' });

    const missingTask = await routeAction(
      { requestId: 'r-missing', toolCallId: 'c-missing', toolName: 'read', args: {} },
      { admission }, new Set(['read']),
    );
    expect(missingTask).toMatchObject({ status: 'denied', error: { code: 'TASK_REVOKED' } });
    expect(executed).toEqual(['read']);

    await lifecycle.start(async () => makeGrant('t2'), undefined, undefined, 's1');
    const replacedTask = await routeAction(
      { requestId: 'r-replaced-task', toolCallId: 'c-replaced-task', toolName: 'read', args: {} },
      owner, new Set(['read']),
    );
    expect(replacedTask).toMatchObject({ status: 'denied', error: { code: 'TASK_REVOKED' } });
    expect(executed).toEqual(['read']);
    const freshAdmission = lifecycle.currentAdmission('s1')!;
    const freshOwner = { taskId: 't2', admission: freshAdmission };
    const lifecycle2 = new TaskLifecycle(new TaskGrantRegistry());
    await lifecycle2.start(async () => makeGrant('t2'), undefined, undefined, 's1');
    const admissionRouteAction = createWorkflowRouteAction({
      getActiveSessionId: () => 's1',
      assertTaskOwner: (sid, expected, kind) => lifecycle2.assertOwner(sid, expected as any, kind as any),
      audit,
      actor: () => 'u1',
      actionRouter: router,
    });
    const replacedAdmission = await admissionRouteAction(
      { requestId: 'r-replaced-adm', toolCallId: 'c-replaced-adm', toolName: 'read', args: {} },
      freshOwner, new Set(['read']),
    );
    expect(replacedAdmission).toMatchObject({ status: 'denied', error: { code: 'TASK_REVOKED' } });
    expect(executed).toEqual(['read']);

    const currentOwner = { taskId: 't2', admission: freshAdmission };
    assertCalls = 0;
    throwOnOwnerAssert = true;
    const ownerAssertOut = await routeAction(
      { requestId: 'r-owner-assert', toolCallId: 'c-owner-assert', toolName: 'read', args: {} },
      currentOwner, new Set(['read']),
    );
    expect(ownerAssertOut).toMatchObject({ status: 'denied', error: { code: 'TASK_REVOKED' } });

    const noRouterAction = createWorkflowRouteAction({
      getActiveSessionId: () => 's1',
      assertTaskOwner: (sid, expected, kind) => lifecycle.assertOwner(sid, expected as any, kind as any),
      audit,
      actor: () => 'u1',
      actionRouter: null,
    });
    const noRouterOut = await noRouterAction(
      { requestId: 'r-norouter', toolCallId: 'c-norouter', toolName: 'read', args: {} },
      { taskId: 't2', admission: lifecycle.currentAdmission('s1')! }, new Set(['read']),
    );
    expect(noRouterOut).toMatchObject({ status: 'denied', error: { code: 'SECURITY_UNAVAILABLE' } });
    rows = await audit.query({});
    expect(rows.some((row) => row.action === 'action.denied' && row.ruleId === 'platform.security-unavailable')).toBe(true);

    const missingSession = await createWorkflowRouteAction({
      getActiveSessionId: () => undefined,
      assertTaskOwner: vi.fn(),
      audit,
      actionRouter: router,
    })({ requestId: 'r-nosession', toolCallId: 'c-nosession', toolName: 'read', args: {} }, currentOwner, new Set(['read']));
    expect(missingSession).toMatchObject({ status: 'denied', error: { code: 'TASK_REVOKED' } });

    const r = workflowRuntimeTools(
      ['read', 'knowledge.search', 'report.export'],
      { steps: [{ type: 'tool', ref: 'knowledge.search' }] } as any,
    );
    expect(r).toEqual(['read', 'knowledge.search']);
    audit.close();
  });
});
