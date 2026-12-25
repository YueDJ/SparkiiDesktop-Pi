import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluatePolicy, hashPayload } from '@sparkii/approval';
import {
  createActionNormalizer,
  mergeToolDescriptors,
  DEFAULT_TOOL_DESCRIPTORS,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
} from '../electron/main/security/action-normalizer.js';
import { executeMemoryToolAction } from '../electron/main/memory/tools.js';
import { createMemoryActionGateway } from '../electron/main/security/memory-action-gateway.js';

const grant = {
  taskId: 't1', sessionId: 's1', agentId: 'knowledge-qa', profileId: 'knowledge-qa', actorId: 'u1',
  unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws',
  inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [],
  createdAt: 1, expiresAt: 9_999_999_999_999,
} as any;
const probe = {
  inspect: async (p: string) => ({
    displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p,
    isDirectory: false, isReparsePoint: false, exists: false,
  }),
  isSameOrDescendant: async () => true, isSameObject: async () => false,
} as any;

function memService(rows: Array<{ id: string; kind: string; text: string }>) {
  return {
    getSettings: () => ({ enabled: true }),
    store: {
      search: vi.fn(() => rows),
      rowFor: (id: string) => rows.find((r) => r.id === id),
    },
    searchMemory: vi.fn(() => []),
    addMemory: vi.fn((x: any) => ({ id: 'm1', ...x })),
    deleteMemory: vi.fn((id: string) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    }),
  } as any;
}

function normalizerWith(over: Partial<Parameters<typeof createActionNormalizer>[0]> = {}) {
  return createActionNormalizer({
    descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
    protectedRoots: [], probe, trustedDirs: () => [],
    resolveMemoryForgetTargets: () => [{ id: 'm1', text: 'hello' }],
    redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {},
    ...over,
  });
}

function digestFor(rows: Array<{ id: string; text: string }>) {
  return hashPayload([...rows].sort((a, b) => a.id.localeCompare(b.id)).map((hit) => ({ id: hit.id, textSha256: hashPayload(hit.text) })));
}

describe('P0b-A11 memory unified approval', () => {
  it('memory tools route through engine and keep provenance redaction; forget high-risk ask only deletes after approval', async () => {
    const normalizer = normalizerWith();
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'hello' } }, grant);
    expect(evaluatePolicy({
      action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true,
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null });
    expect((action.payload as any)).toMatchObject({ query: 'hello', hitIds: ['m1'], hitDigest: digestFor([{ id: 'm1', text: 'hello' }]) });
    const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
    const audit = { append: vi.fn(async () => {}) };
    const out = await executeMemoryToolAction(action, {
      service: memService(rows), audit, actor: 'u1', sessionId: 's1', profileId: 'knowledge-qa', assertOwner: vi.fn(),
    });
    expect(out).toMatchObject({ result: { ok: true, removed: 1 } });
    expect(rows).toHaveLength(0);
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ action: 'memory.forget', decision: 'allowed' }));
  });

  it('memory_forget binds hit ids and rejects changed target set with zero deletion; empty hits skip requireApproval', async () => {
    const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
    const audit = { append: vi.fn(async () => {}) };
    const deps = { service: memService(rows), audit, actor: 'u1', sessionId: 's1', profileId: 'knowledge-qa', assertOwner: vi.fn() };
    const action = {
      id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'knowledge-qa', profileId: 'knowledge-qa',
      toolName: 'memory_forget', capability: 'memory.write', approvalClass: 'human_required',
      resources: [{ kind: 'memory', value: 'memory', scope: 'external' }],
      payload: { query: 'hello', hitIds: ['m1'], hitDigest: 'old-digest' },
      payloadHash: 'h', risk: 'high-risk', reason: 'r',
    } as any;
    const out = await executeMemoryToolAction(action, deps);
    expect(out).toMatchObject({
      failure: { decision: 'failed', code: 'MEMORY_TARGETS_CHANGED', ruleId: 'memory.targets-changed', audited: false },
    });
    expect(rows).toHaveLength(1);
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ action: 'memory.forget', decision: 'failed' }));
    const emptyNormalizer = normalizerWith({ resolveMemoryForgetTargets: () => [] });
    const empty = await emptyNormalizer.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'none' } }, grant);
    expect(evaluatePolicy({
      action: empty, grant, profilePolicy: { requireApproval: ['memory.write', 'memory_forget'], timeoutMs: 300000 }, platformReady: true,
    })).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
    const emptyOut = await executeMemoryToolAction(empty, {
      ...deps,
      service: memService([{ id: 'm9', kind: 'memory', text: 'other' }]),
      audit: { append: vi.fn(async () => {}) },
    });
    expect(emptyOut).toMatchObject({ result: { ok: false, reason: '未找到匹配的记忆' } });
  });

  it('memory preview filters dropped lines and fails closed when all dropped; gateway has no rt references and enforces construction callbacks', async () => {
    const gatewaySrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'security', 'memory-action-gateway.ts'), 'utf8');
    expect(gatewaySrc).not.toMatch(/\brt\./);
    expect(() => createMemoryActionGateway({} as any)).toThrow();
    const allDropped = normalizerWith({
      resolveMemoryForgetTargets: () => [{ id: 'm1', text: 'secret' }],
      containsValue: () => true,
    });
    await expect(allDropped.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' } }, grant))
      .rejects.toMatchObject({ code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted' });
    const rows = [{ id: 'm1', kind: 'memory', text: 'secret' }];
    const auditEvents: any[] = [];
    const brokerRequest = vi.fn(async () => ({ approved: true, status: 'approved', proposalId: 'p1' }));
    const gateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }),
      profileOf: () => ({ tools: ['memory_search', 'memory_forget'] }),
      memory: memService(rows),
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { auditEvents.push(e); }) } as any,
      broker: { request: brokerRequest }, subject: { userId: 'u1' },
      resolveMemoryForgetTargets: () => rows, redactMemoryPreview: (s) => s,
      containsValue: () => false, recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal: () => undefined,
    });
    const allowResult = await gateway.route(
      { requestId: 'allow1', toolName: 'memory_search', args: { query: 'q' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(allowResult).toMatchObject({ status: 'executed' });
    expect(brokerRequest).not.toHaveBeenCalled();
    expect(auditEvents.some((e) => e.action === 'action.allowed')).toBe(false);
  });

  it('memory gateway submits full proposal fields with ask audit before broker, resolves canonical proposal and enforces once scope', async () => {
    const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
    const auditEvents: any[] = [];
    let captured: any;
    const proposalRef: { current?: any } = {};
    const broker = {
      request: vi.fn(async (req: any, meta: any) => {
        captured = { req, meta };
        const proposal = {
          id: 'p1', requestId: req.requestId, profileId: meta.profileId, sessionId: meta.sessionId,
          taskId: meta.proposalTaskId, toolName: req.toolName, targetSystem: req.targetSystem,
          summary: req.summary, preview: req.preview, presentation: req.presentation,
          payload: req.payload, payloadHash: hashPayload(req.payload), risk: req.risk,
          executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: Date.now(),
        };
        proposalRef.current = proposal;
        return { approved: true, status: 'approved', proposalId: 'p1' };
      }),
    };
    const gateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }),
      profileOf: () => ({ tools: [] }), memory: memService(rows),
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { auditEvents.push(e); }) } as any,
      broker, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => rows,
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: (id) => id === 'p1' ? proposalRef.current : undefined,
    });
    const res = await gateway.route(
      { requestId: 'req1', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(res).toMatchObject({ status: 'executed', result: { ok: true, removed: 1 } });
    expect(broker.request).toHaveBeenCalledTimes(1);
    expect(captured.meta).toEqual({ sessionId: 's1', profileId: 'knowledge-qa', proposalTaskId: 'memory:s1' });
    expect(captured.meta.taskId).toBeUndefined();
    expect(captured.meta.admission).toBeUndefined();
    expect(captured.req.executionMode).toBe('caller');
    expect(captured.req.auditMode).toBe('engine-action');
    expect(captured.req.memoryEligible).toBeNull();
    expect(captured.req.timeoutMs).toBe(300000);
    expect(auditEvents.map((e) => e.action).slice(0, 2)).toEqual(['action.ask', 'action.approved']);
    expect(rows).toHaveLength(0);

    const scopedRows = [{ id: 'm2', kind: 'memory', text: 'hello' }];
    const scopedProposalRef: { current?: any } = {};
    const scoped = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }),
      profileOf: () => ({ tools: [] }), memory: memService(scopedRows),
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async () => {}) } as any,
      broker: {
        request: vi.fn(async (req: any, meta: any) => {
          scopedProposalRef.current = {
            id: 'p2', requestId: req.requestId, profileId: meta.profileId, sessionId: meta.sessionId,
            taskId: meta.proposalTaskId, toolName: req.toolName, targetSystem: req.targetSystem,
            summary: req.summary, preview: req.preview, payload: req.payload,
            payloadHash: hashPayload(req.payload), risk: req.risk, executionMode: 'caller',
            auditMode: 'engine-action', status: 'approved', createdAt: Date.now(),
          };
          return { approved: true, status: 'approved', proposalId: 'p2', approvalScope: 'session' };
        }),
      },
      subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => scopedRows,
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: () => scopedProposalRef.current,
    });
    const scopedRes = await scoped.route(
      { requestId: 'req-scope', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(scopedRes).toMatchObject({ status: 'denied', error: { code: 'INVALID_APPROVAL_SCOPE' } });
    expect(scopedRows).toHaveLength(1);
  });

  it('memory tools route through action router on win32 main path; empty hits skip requireApproval with zero action.allowed', async () => {
    const ipcSrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    expect(ipcSrc).toContain("action.capability === 'memory.read' || action.capability === 'memory.write'");
    expect(ipcSrc).toContain('executeMemoryToolAction(action');
    expect(ipcSrc).not.toContain('handleMemoryToolAction');
    const normalizer = normalizerWith({ resolveMemoryForgetTargets: () => [] });
    const { createRuntimeActionRouter } = await import('../electron/main/security/runtime-action-router.js');
    const audits: any[] = [];
    const audit = { append: vi.fn(async (e: any) => { audits.push(e); }) };
    const router = createRuntimeActionRouter({
      lifecycle: { assertActive: () => grant, assertCurrentAdmission: () => {} } as any,
      normalizer, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }), platformReady: () => true,
      approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any, revalidate: async () => true,
      validateApproval: (a: any) => a, audit,
      requestApproval: async () => ({ choice: 'once', proposalId: 'p1' }),
      declaredToolsOf: () => new Set(['memory_search', 'memory_remember', 'memory_forget']),
      execute: async (action, _grant, _auth, context) => executeMemoryToolAction(action, {
        service: memService([]), audit, actor: 'u1', sessionId: 's1', profileId: 'knowledge-qa',
        assertOwner: context!.assertOwner,
      }),
    });
    const remember = await router.route({ requestId: 'r-remember', toolName: 'memory_remember', args: { text: 'hello' } }, 's1');
    expect(remember.status).toBe('executed');
    const noop = await router.route({ requestId: 'r-empty', toolName: 'memory_forget', args: { query: 'nope' } }, 's1');
    expect(noop).toMatchObject({ status: 'executed', result: { ok: false, reason: '未找到匹配的记忆' } });
    expect(audits.filter((e) => e.action === 'action.allowed')).toHaveLength(0);
  });

  it('memory gateway handles deny expiry owner-cancel privacy without validateApproval or deletion; disabled memory returns MEMORY_DISABLED', async () => {
    for (const decision of [
      { approved: false, status: 'denied', proposalId: 'p1', cancelReason: 'user-denied' },
      { approved: false, status: 'expired', proposalId: 'p1', cancelReason: 'timeout' },
      { approved: false, status: 'denied', proposalId: 'p1', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' },
      { approved: false, status: 'denied', proposalId: 'p1', cancelReason: 'privacy-redacted', code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted' },
    ] as any[]) {
      const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
      const auditEvents: any[] = [];
      const getProposal = vi.fn();
      const gateway = createMemoryActionGateway({
        memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }),
        profileOf: () => ({ tools: [] }), memory: memService(rows),
        audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { auditEvents.push(e); }) } as any,
        broker: { request: vi.fn(async () => decision) }, subject: { userId: 'u1' },
        resolveMemoryForgetTargets: () => rows, redactMemoryPreview: (s) => s,
        containsValue: () => false, recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal,
      });
      const res = await gateway.route(
        { requestId: 'req1', toolName: 'memory_forget', args: { query: 'hello' } },
        { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
      );
      expect(res.status).toBe('denied');
      expect(getProposal).not.toHaveBeenCalled();
      expect(rows).toHaveLength(1);
      expect(auditEvents.filter((e) => e.action === 'action.denied')).toHaveLength(1);
    }
    const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
    const disabledMemory = { ...memService(rows), getSettings: () => ({ enabled: false }) } as any;
    const disabled = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }),
      profileOf: () => ({ tools: ['memory_forget'] }), memory: disabledMemory,
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async () => {}) } as any,
      broker: { request: vi.fn() }, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => rows,
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: vi.fn(),
    });
    const disabledRes = await disabled.route(
      { requestId: 'req-disabled', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(disabledRes).toMatchObject({ status: 'denied', error: { code: 'MEMORY_DISABLED' } });
    const gatewaySrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'security', 'memory-action-gateway.ts'), 'utf8');
    expect(gatewaySrc).toContain('expiresAt: t + profilePolicy!.timeoutMs! + 60_000');
  });

  it('memory gateway completes high-risk forget through real ApprovalGate submit+decide and writes no action.allowed', async () => {
    const { makeP0bHarness } = await import('./helpers/p0b-acceptance-harness.js');
    const h = await makeP0bHarness({
      toolName: 'memory_forget', profileId: 'knowledge-qa', args: { query: 'hello' },
      memoryHits: [{ id: 'm1', text: 'hello' }],
    });
    const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
    const broker = {
      request: vi.fn(async (req: any, meta: any) => {
        const submitted = await h.gate.submit(req as any, {
          profileId: meta.profileId, sessionId: meta.sessionId, actor: 'u1', taskId: meta.proposalTaskId,
        });
        const decided = await h.gate.decide(submitted.id, { userId: 'u1', roles: ['admin'] } as any, true);
        return { approved: true, status: 'approved', proposalId: decided.id };
      }),
    };
    const gateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: ['memory_forget'] }), memory: memService(rows), audit: h.audit,
      broker, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => rows,
      redactMemoryPreview: (s) => s, containsValue: (v) => h.audit.containsValue(v),
      recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal: (id) => h.gate.get(id),
    });
    const res = await gateway.route(
      { requestId: 'req-real-gate', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(res).toMatchObject({ status: 'executed', result: { ok: true, removed: 1 } });
    expect(rows).toHaveLength(0);
    expect(broker.request).toHaveBeenCalledTimes(1);
    const auditRows = await h.audit.query({});
    expect(auditRows.some((r: any) => r.action === 'action.allowed')).toBe(false);
    expect(auditRows.some((r: any) => r.action === 'action.ask')).toBe(true);
    expect(auditRows.some((r: any) => r.action === 'action.approved')).toBe(true);
    const deniedRows = [{ id: 'm2', kind: 'memory', text: 'hello' }];
    const deniedGateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: ['memory_forget'] }), memory: memService(deniedRows), audit: h.audit,
      broker: { request: vi.fn(async () => ({ approved: false, status: 'expired', proposalId: 'p-exp', cancelReason: 'timeout' })) },
      subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => deniedRows,
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: (id) => h.gate.get(id),
    });
    const expired = await deniedGateway.route(
      { requestId: 'req-exp', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(expired.status).toBe('denied');
    expect(deniedRows).toHaveLength(1);
    const successActions = auditRows.filter((r: any) => r.action === 'action.ask' || r.action === 'action.approved');
    expect(successActions.every((r: any) => r.scope === 'plugin' && r.capability === 'memory.write')).toBe(true);
    const forgetRows = auditRows.filter((r: any) => r.action === 'memory.forget');
    expect(forgetRows).toHaveLength(1);
    expect(forgetRows[0]).toMatchObject({ scope: 'plugin', capability: 'memory.write', decision: 'allowed' });
    h.audit.close();
  });

  it('memory gateway early rejects audit action.denied metadata and construction requires every callback', async () => {
    const events: any[] = [];
    const audit = { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { events.push(e); }) };
    const disabledMemory = { ...memService([]), getSettings: () => ({ enabled: false }) } as any;
    const broker = vi.fn();
    const disabledGateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: ['memory_forget'] }), memory: disabledMemory, audit,
      broker: { request: broker }, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => [],
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: vi.fn(),
    });
    const disabled = await disabledGateway.route(
      { requestId: 'early-1', toolName: 'memory_forget', args: { query: 'secret-query' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(disabled).toMatchObject({ status: 'denied', error: { code: 'MEMORY_DISABLED' } });
    expect(events.filter((e) => e.action === 'action.denied')).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'action.denied', resource: 'memory_forget', ruleId: 'memory.disabled',
      capability: 'unknown', scope: 'system', decision: 'denied',
    });
    expect(JSON.stringify(events[0])).not.toContain('secret-query');

    events.length = 0;
    const undeclaredGateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: [] }), memory: disabledMemory, audit,
      broker: { request: broker }, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => [],
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: vi.fn(),
    });
    const undeclared = await undeclaredGateway.route(
      { requestId: 'early-2', toolName: 'memory_forget', args: { query: 'q' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(undeclared).toMatchObject({ status: 'denied', error: { code: 'TOOL_NOT_DECLARED' } });
    expect(events.filter((e) => e.action === 'action.denied')).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'action.denied', resource: 'memory_forget', ruleId: 'profile.tool-not-declared' });

    events.length = 0;
    const notReadyGateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => undefined,
      profileOf: () => ({ tools: [] }), memory: memService([]), audit,
      broker: { request: broker }, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => [],
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: vi.fn(),
    });
    const notReady = await notReadyGateway.route(
      { requestId: 'early-3', toolName: 'memory_search', args: { query: 'q' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(notReady).toMatchObject({ status: 'denied', error: { code: 'POLICY_DENIED' } });
    expect(events.filter((e) => e.action === 'action.denied')).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'action.denied', resource: 'memory_search', ruleId: 'platform.not-ready' });
    expect(broker).not.toHaveBeenCalled();

    const valid = {
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: [] }), memory: memService([]),
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async () => {}) } as any,
      broker: { request: vi.fn() }, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => [],
      redactMemoryPreview: (s: string) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: vi.fn(),
    } as any;
    for (const key of ['resolveMemoryForgetTargets', 'redactMemoryPreview', 'containsValue', 'recordPreviewDrop', 'ownerAssert', 'getProposal', 'profilePolicyOf', 'profileOf', 'memory', 'broker', 'audit']) {
      expect(() => createMemoryActionGateway({ ...valid, [key]: undefined }), key).toThrow();
    }
  });

  it('memory gateway failed execution maps action.failed/action.denied and handles missing proposalId/audit failures without deleting', async () => {
    const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
    const events: any[] = [];
    const broker = {
      request: vi.fn(async (req: any, meta: any) => {
        rows.splice(0, rows.length, { id: 'm2', kind: 'memory', text: 'hello changed' });
        return {
          approved: true, status: 'approved' as const, proposalId: 'p1',
        };
      }),
    };
    const proposalFor = (req: any, meta: any) => ({
      id: 'p1', requestId: req.requestId, profileId: meta.profileId, sessionId: meta.sessionId,
      taskId: meta.proposalTaskId, toolName: req.toolName, targetSystem: req.targetSystem,
      summary: req.summary, preview: req.preview, payload: req.payload,
      payloadHash: hashPayload(req.payload), risk: req.risk, executionMode: 'caller',
      auditMode: 'engine-action', status: 'approved', createdAt: Date.now(),
    });
    let capturedReq: any;
    let capturedMeta: any;
    const gateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: [] }), memory: memService(rows),
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { events.push(e); }) } as any,
      broker: {
        request: vi.fn(async (req: any, meta: any) => {
          capturedReq = req;
          capturedMeta = meta;
          return broker.request(req, meta);
        }),
      },
      subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => rows,
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: () => proposalFor(capturedReq, capturedMeta),
    });
    const toctou = await gateway.route(
      { requestId: 'toctou', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(toctou).toMatchObject({ status: 'failed', error: { code: 'MEMORY_TARGETS_CHANGED' } });
    expect(rows).toHaveLength(1);
    const failedAudit = events.filter((e) => e.action === 'action.failed');
    expect(failedAudit).toHaveLength(1);
    expect(failedAudit[0]).toMatchObject({
      action: 'action.failed', ruleId: 'memory.targets-changed', capability: 'memory.write', scope: 'plugin',
    });
    expect(events.some((e) => e.action === 'action.allowed')).toBe(false);
    expect(events.some((e) => e.action === 'memory.forget' && e.decision === 'failed')).toBe(true);

    const ownerEvents: any[] = [];
    const ownerRows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
    let ownerLost = false;
    let ownerReq: any;
    let ownerMeta: any;
    const ownerGateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: [] }), memory: memService(ownerRows),
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { ownerEvents.push(e); }) } as any,
      broker: {
        request: vi.fn(async (req: any, meta: any) => {
          ownerReq = req;
          ownerMeta = meta;
          ownerLost = true;
          return { approved: true, status: 'approved', proposalId: 'p-owner' };
        }),
      },
      subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => ownerRows,
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => { if (ownerLost) throw new Error('owner inactive'); },
      getProposal: () => ({
        ...proposalFor(ownerReq, ownerMeta), id: 'p-owner',
      }),
    });
    const ownerOut = await ownerGateway.route(
      { requestId: 'owner-loss', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => { if (ownerLost) throw new Error('owner inactive'); } },
    );
    expect(ownerOut).toMatchObject({ status: 'denied', error: { code: 'TASK_REVOKED' } });
    expect(ownerRows).toHaveLength(1);
    const ownerDenied = ownerEvents.filter((e) => e.action === 'action.denied');
    expect(ownerDenied).toHaveLength(1);
    expect(ownerDenied[0]).toMatchObject({ ruleId: 'task-grant.revoked', scope: 'plugin', capability: 'memory.write' });

    const missingPidEvents: any[] = [];
    const getProposalMissing = vi.fn();
    const missingGateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: [] }), memory: memService([{ id: 'm1', kind: 'memory', text: 'hello' }]),
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { missingPidEvents.push(e); }) } as any,
      broker: { request: vi.fn(async () => ({ approved: true, status: 'approved' })) },
      subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => [{ id: 'm1', kind: 'memory', text: 'hello' }],
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: getProposalMissing,
    });
    const missingPid = await missingGateway.route(
      { requestId: 'missing-pid', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(missingPid).toMatchObject({ status: 'denied', error: { code: 'APPROVAL_INVALIDATED' } });
    expect(getProposalMissing).not.toHaveBeenCalled();
    expect(missingPidEvents.filter((e) => e.action === 'action.denied')).toHaveLength(1);

    const auditFailEvents: any[] = [];
    const auditFailRows = [{ id: 'm-audit', kind: 'memory', text: 'hello' }];
    const auditFailBroker = vi.fn();
    const auditFailGateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: ['memory_forget'] }), memory: memService(auditFailRows),
      audit: {
        containsValue: () => false, redactText: (s: string) => s,
        append: vi.fn(async (e: any) => { auditFailEvents.push(e); if (e.action === 'action.ask') throw new Error('audit down'); }),
      } as any,
      broker: { request: auditFailBroker }, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => auditFailRows,
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: vi.fn(),
    });
    const askAuditFail = await auditFailGateway.route(
      { requestId: 'ask-audit-fail', toolName: 'memory_forget', args: { query: 'hello' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} },
    );
    expect(askAuditFail).toMatchObject({ status: 'denied', error: { code: 'AUDIT_FAILED' } });
    expect(auditFailBroker).not.toHaveBeenCalled();
    expect(auditFailEvents).toHaveLength(1);
    expect(auditFailEvents[0]).toMatchObject({ action: 'action.ask' });
    expect(auditFailRows).toHaveLength(1);

    const projectAdd = vi.fn((x: any) => ({ id: 'mem-proj', text: x.text }));
    const projectGateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      profileOf: () => ({ tools: [] }), memory: { ...memService([]), addMemory: projectAdd } as any,
      audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async () => {}) } as any,
      broker: { request: vi.fn() }, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => [],
      redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
      ownerAssert: () => {}, getProposal: vi.fn(),
    });
    const projectOut = await projectGateway.route(
      { requestId: 'proj', toolName: 'memory_remember', args: { scope: 'project', text: 'project fact' } },
      { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {}, workspacePath: 'C:/ws', workspaceKind: 'user' },
    );
    expect(projectOut).toMatchObject({ status: 'executed', result: { ok: true, id: 'mem-proj' } });
    expect(projectAdd).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'project', workspacePath: 'C:/ws', workspaceKind: 'user', text: 'project fact',
    }));
  });
});
