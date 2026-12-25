import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApprovalGate, AuditStore, CapabilityGateway, TaskGrantRegistry, evaluatePolicy } from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { validateApproval as validateApprovalInput } from '../electron/main/security/approval-settlement.js';
import { createConnectorActionExecutor } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { buildAgentSaddle } from '../electron/main/saddle.js';
import { resolveToolDefinitions } from '../../../packages/agent-host/src/tool-registry.js';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors } from '../electron/main/security/action-normalizer.js';
import { TENDER_RADAR_TOOL_DECLARATIONS } from '../../../packages/connectors/src/tender-radar/tools.js';

const grant = { taskId: 't1', sessionId: 's1', agentId: 'tender-radar', profileId: 'tender-radar', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999 } as any;
const probe = { inspect: async (p: string) => ({ displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p, isDirectory: false, isReparsePoint: false, exists: false }), isSameOrDescendant: async () => true, isSameObject: async () => false } as any;
const readTools = ['tender.search','tender.get','analysis.get','news.list','sources.health','knowledge.search','personal.notes.get','radar.view.get'];

describe('P0b-A4 tender reads', () => {
  it('tender reads stay 0 ask with privacy guard and target checks', async () => {
    const { P0B_UNIFIED_TOOLS } = await import('../electron/main/security/p0b-rollout.js');
    for (const name of readTools) expect(P0B_UNIFIED_TOOLS.has(name), name).toBe(true);
    const definitions = TENDER_RADAR_TOOL_DECLARATIONS.filter((t) => readTools.includes(t.name));
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors(definitions)),
      protectedRoots: [], probe, trustedDirs: () => [],
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {},
    });
    for (const name of readTools) {
      const args = name === 'tender.get' || name === 'analysis.get' || name === 'personal.notes.get' ? { targetTenderId: 'T-42' } : {};
      const action = await normalizer.normalize({ requestId: `r-${name}`, toolName: name, args }, grant);
      const out = evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true });
      expect(out).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
      if (name === 'personal.notes.get') expect(action.resources[0]).toMatchObject({ kind: 'connector-target', scope: 'plugin' });
    }
  });

  it('post-read guard failure drops result and returns CONNECTOR_DENIED; pre-guard failure never invokes external', async () => {
    const calls: string[] = [];
    let guardResults = [{ ok: true }, { ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } }];
    const guard = vi.fn(async () => guardResults.shift()!);
    const invoke = vi.fn(async () => { calls.push('invoke'); return { ok: true, data: { items: ['secret'] } }; });
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined, external: { sessionPromptGuard: guard, invokeTool: invoke }, document: {} as any, knowledge: {} as any });
    const action = { id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'tender-radar', profileId: 'tender-radar', toolName: 'tender.search', capability: 'connector.invoke', approvalClass: 'auto', resources: [{ kind: 'connector', value: 'tender.search', scope: 'external' }], payload: { keyword: 'x' }, payloadHash: 'h', risk: 'read', reason: 'r' } as any;
    const out = await executor.executeConnectorRead(action, grant, { approvedHighRisk: false, actionId: 'a1', approvedPayloadHash: 'h' }, audit, { assertOwner: () => {} });
    expect(out).toMatchObject({ failure: { decision: 'denied', code: 'CONNECTOR_DENIED', ruleId: 'privacy.session-isolated' } });
    expect(calls).toEqual(['invoke']);
    guardResults = [{ ok: false, error: { code: 'SESSION_ISOLATED', message: 'blocked' } }];
    invoke.mockClear();
    const out2 = await executor.executeConnectorRead(action, grant, { approvedHighRisk: false, actionId: 'a1', approvedPayloadHash: 'h' }, audit, { assertOwner: () => {} });
    expect(out2).toMatchObject({ failure: { decision: 'denied', code: 'CONNECTOR_DENIED' } });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('P0b-A4 tender writes and high-risk', () => {
  const writeTools = ['tender.generate_analysis','tender.claim','tender.status','tender.feedback','personal.notes.save','personal.manual.update','personal.followup','bid.create_project'];

  it('tender generate_analysis requires high-risk double confirmation with presentation and no session/trust', async () => {
    const { P0B_UNIFIED_TOOLS } = await import('../electron/main/security/p0b-rollout.js');
    for (const name of writeTools) expect(P0B_UNIFIED_TOOLS.has(name), name).toBe(true);
    const { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors } = await import('../electron/main/security/action-normalizer.js');
    const { TENDER_RADAR_TOOL_DECLARATIONS } = await import('../../../packages/connectors/src/tender-radar/tools.js');
    const { evaluatePolicy } = await import('@sparkii/approval');
    const def = TENDER_RADAR_TOOL_DECLARATIONS.find((t) => t.name === 'tender.generate_analysis')!;
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors([def])), protectedRoots: [], probe, trustedDirs: () => [], resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {} });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'tender.generate_analysis', args: { targetTenderId: 'T-42', analysisType: 'team' } }, grant);
    expect(action.risk).toBe('high-risk');
    expect(action.presentation).toMatchObject({ summary: '生成团队详评' });
    expect(action.presentation?.details?.join(' ')).toContain('预计成本 ¥2');
    const out = evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true });
    expect(out).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null });
  });

  it('tender status asks once and supports session allow per target without trust dir; personal writes use plugin scope with audit and no trust dir', async () => {
    const { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors } = await import('../electron/main/security/action-normalizer.js');
    const { auditScopeOf } = await import('../electron/main/security/action-audit.js');
    const personalDecl = TENDER_RADAR_TOOL_DECLARATIONS.find((t) => t.name === 'personal.notes.save')!;
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors([personalDecl])), protectedRoots: [], probe, trustedDirs: () => ['C:/trusted'], resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {} });
    const action = await normalizer.normalize({ requestId: 'r-personal', toolName: 'personal.notes.save', args: { targetTenderId: 'T-42' } }, grant);
    expect(action.resources[0]).toMatchObject({ kind: 'connector-target', scope: 'plugin' });
    expect(auditScopeOf(action)).toBe('plugin');
    const { evaluatePolicy } = await import('@sparkii/approval');
    expect(evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'ask', ruleId: 'platform.human-required', memoryEligible: 'session-tool' });
    const { createSessionApprovalMemory } = await import('../electron/main/security/approval-memory.js');
    const memory = createSessionApprovalMemory();
    memory.grantTool(grant.sessionId, 'tender.status', 'connector-target:T-42');
    expect(memory.allowsTool(grant.sessionId, 'tender.status', 'connector-target:T-42')).toBe(true);
    expect(memory.allowsTool(grant.sessionId, 'tender.status', 'connector-target:T-99')).toBe(false);
    const bidDecl = TENDER_RADAR_TOOL_DECLARATIONS.find((t) => t.name === 'bid.create_project')!;
    expect(bidDecl.contextHandoff?.action).toBe('bid.create_project');
    expect(bidDecl.resourceArgs).toEqual(['targetTenderId']);
  });

  it('bid create project keeps contextHandoff with single target check and post-write guard keeps success + records provenance', async () => {
    let targetChecks = 0;
    let guardCalls = 0;
    let writes = 0;
    const events: any[] = [];
    const audit = { containsValue: () => false, engineAction: vi.fn(async (e: any) => { events.push({ kind: 'action', type: e.type }); }), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async (e: any) => { events.push({ kind: 'provenance', type: e.type }); }) };
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    const gateway = { issue: vi.fn(() => ({ id: 'lease-1', fingerprint: 'fp' })), execute: vi.fn(async (_a: any, _l: any, _g: any, fn: any) => fn()) };
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: 'C:/data', capabilityGateway: gateway as any, resolveExportPath: async () => undefined, external: { sessionPromptGuard: async () => { guardCalls += 1; return guardCalls === 1 ? { ok: true } : { ok: false, error: { code: 'SESSION_ISOLATED', message: 'changed' } }; }, validateProposalTarget: async () => { targetChecks += 1; return { ok: true }; }, invokeTool: async () => { writes += 1; return { ok: true, data: { sessionId: 's1', workspacePath: 'C:/ws', projectId: 'pr1' } }; } }, document: {} as any, knowledge: {} as any });
    const action = { id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'tender-radar', profileId: 'tender-radar', toolName: 'bid.create_project', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector-target', value: 'connector-target:T-42', scope: 'external' }], payload: { targetTenderId: 'T-42' }, payloadHash: 'h', risk: 'write', reason: '创建投标项目', externalEffect: 'connector' } as any;
    const out = await executor.executeConnectorAction(action, grant, { approvedHighRisk: false, actionId: 'a1', approvedPayloadHash: 'h' }, audit, { assertOwner: () => {} });
    expect(out).toMatchObject({ result: { projectId: 'pr1' } });
    expect(targetChecks).toBe(0);
    expect(events.some((e) => e.type === 'connector.guard-post-failed')).toBe(true);
    expect(events.some((e) => e.type === 'action.failed')).toBe(false);
    expect(writes).toBe(1);
  });
});

describe('P0b-A4 real router/gate/audit integration', () => {
  async function realHarness(over: { guard?: any; invoke?: any; runSearch?: any; validateTarget?: any; capabilityGateway?: any } = {}) {
    const audit = new AuditStore(':memory:');
    const rbac = new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]);
    const gate = new ApprovalGate({ audit, policy: { requireApproval: [], timeoutMs: 300_000 }, rbac });
    gate.configureProfile('tender-radar', { policy: { requireApproval: [], timeoutMs: 300_000 }, rbac });
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const taskGrant = { ...grant };
    await lifecycle.start(async () => taskGrant, undefined, undefined, taskGrant.sessionId);
    const approvalMemory = createSessionApprovalMemory();
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors(TENDER_RADAR_TOOL_DECLARATIONS)),
      protectedRoots: [], probe, trustedDirs: () => ['C:/trusted'],
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {},
    });
    const exportAudit = createConnectorExportAudit({ audit, actor: () => 'u1', containsValue: (v) => audit.containsValue(v) });
    const invokeTool = vi.fn(over.invoke ?? (async () => ({ ok: true, data: { ok: true } })));
    const runSearch = vi.fn(over.runSearch ?? (async () => ({ ok: true, data: { chunks: [] } })));
    const validateProposalTarget = vi.fn(over.validateTarget ?? (async () => ({ ok: true as const })));
    const sessionPromptGuard = vi.fn(over.guard ?? (async () => ({ ok: true })));
    const provider = over.capabilityGateway ?? new CapabilityGateway();
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any,
      audit: exportAudit, isCurrentAdmission: () => true, pathProbe: probe, buildOldFileSummaryLines: async () => [],
      authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }),
      dataDir: 'C:/data', capabilityGateway: provider as any, resolveExportPath: async () => undefined,
      external: { sessionPromptGuard, invokeTool: async (action: any, g: any) => invokeTool(action, g), validateProposalTarget },
      document: { executeDocumentRead: vi.fn(), agentDisplayName: () => 'p' },
      knowledge: { runSearch, fetchDocument: vi.fn() },
    });
    let nextChoice: 'once' | 'session' | 'trust-dir' = 'once';
    const approvalCalls: Array<{ action: any; outcome: any; proposal: any }> = [];
    const requestApproval = vi.fn(async (action: any, g: any, outcome: any) => {
      const p = await gate.submit({
        requestId: action.id, toolName: action.toolName, targetSystem: `platform:${action.capability}`,
        summary: action.presentation?.summary ?? action.reason, preview: { kind: 'text', lines: action.presentation?.previewLines ?? action.presentation?.details ?? [] },
        payload: action.payload, risk: outcome.risk ?? action.risk, executionMode: 'caller', auditMode: 'engine-action',
        capability: action.capability, resourceKind: action.resources[0]?.kind, memoryEligible: outcome.memoryEligible ?? null,
      }, { profileId: action.profileId, sessionId: action.sessionId, actor: g.actorId, taskId: action.taskId });
      const approved = await gate.decide(p.id, { userId: 'u1', roles: ['admin'] } as any, true);
      approvalCalls.push({ action, outcome, proposal: approved });
      return { choice: nextChoice, proposalId: approved.id };
    });
    const router = createRuntimeActionRouter({
      lifecycle, normalizer, allowShellExecution: false, approvalMemory,
      profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
      platformReady: () => true,
      requestApproval,
      validateApproval(action, approval) {
        if (approval.choice === 'deny') return null;
        const p1 = gate.get(approval.proposalId);
        if (!p1) return null;
        const result = validateApprovalInput({
          kind: 'engine-initial', proposal: p1, action, expectedRisk: p1.risk, expectedPayloadHash: p1.payloadHash,
          decision: { approvalScope: approval.choice }, allowedScopes: ['once', 'session', 'trust-dir'],
          audit: { containsValue: (v) => audit.containsValue(v) },
        });
        if (!result.ok) return null;
        return { action: { ...action, id: action.id, payload: p1.payload, payloadHash: p1.payloadHash, risk: p1.risk, subjectId: p1.decisionBy ?? action.subjectId, reason: p1.summary }, canonicalProposal: p1 };
      },
      async execute(action, g, auth, context) {
        if (action.capability === 'connector.invoke') {
          return action.approvalClass === 'auto' || action.risk === 'read'
            ? executor.executeConnectorRead(action, g, auth, exportAudit, { assertOwner: context?.assertOwner ?? (() => {}), hints: context?.executionHints })
            : executor.executeConnectorAction(action, g, auth, exportAudit, { assertOwner: context?.assertOwner ?? (() => {}), hints: context?.executionHints });
        }
        throw new Error(`unsupported ${action.capability}`);
      },
      revalidate: async () => true,
      audit: { append: async (event) => { await audit.append(event as never); } },
      actor: () => 'u1',
    });
    return { audit, gate, router, approvalCalls, approvalMemory, invokeTool, runSearch, validateProposalTarget, sessionPromptGuard, setChoice: (c: 'once' | 'session' | 'trust-dir') => { nextChoice = c; } };
  }

  it('8 read tools execute through real Router/AuditStore with zero action.allowed and privacy-safe tool.read metadata', async () => {
    const h = await realHarness();
    for (const name of readTools) {
      const args = name === 'tender.get' || name === 'analysis.get' || name === 'personal.notes.get'
        ? { targetTenderId: 'T-42' }
        : name === 'knowledge.search' ? { query: 'secret-query-body' } : {};
      const out = await h.router.route({ requestId: `r-${name}`, toolName: name, args }, 's1');
      expect(out.status, name).toBe('executed');
      expect(out.decision, name).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    }
    expect(h.approvalCalls).toHaveLength(0);
    expect(h.runSearch).toHaveBeenCalledTimes(1);
    expect(h.invokeTool).toHaveBeenCalledTimes(7);
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.allowed')).toEqual([]);
    const toolReads = rows.filter((r) => r.action === 'tool.read');
    expect(toolReads).toHaveLength(8);
    expect(toolReads.every((r) => r.scope === 'external' || r.scope === 'plugin')).toBe(true);
    expect(toolReads.find((r) => r.resource === 'personal.notes.get')?.scope).toBe('plugin');
    expect(JSON.stringify(rows)).not.toContain('secret-query-body');
    h.audit.close();
  });

  it('tender.status asks once, remembers session allow per target, re-asks for new target and rejects trust-dir without trust-dir.added', async () => {
    const h = await realHarness();
    h.setChoice('session');
    const first = await h.router.route({ requestId: 'r1', toolName: 'tender.status', args: { targetTenderId: 'T-42', status: 'following' } }, 's1');
    expect(first.status).toBe('executed');
    expect(h.approvalCalls).toHaveLength(1);
    expect(h.approvalCalls[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.human-required', memoryEligible: 'session-tool' });
    expect(h.approvalCalls[0].proposal).toMatchObject({ risk: 'write', memoryEligible: 'session-tool' });
    expect(h.approvalMemory.allowsTool('s1', 'tender.status', 'connector-target:T-42')).toBe(true);
    const second = await h.router.route({ requestId: 'r2', toolName: 'tender.status', args: { targetTenderId: 'T-42', status: 'won' } }, 's1');
    expect(second.status).toBe('executed');
    expect(h.approvalCalls).toHaveLength(1);
    expect(h.invokeTool).toHaveBeenCalledTimes(2);
    h.setChoice('once');
    const third = await h.router.route({ requestId: 'r3', toolName: 'tender.status', args: { targetTenderId: 'T-99', status: 'won' } }, 's1');
    expect(third.status).toBe('executed');
    expect(h.approvalCalls).toHaveLength(2);
    h.setChoice('trust-dir');
    const beforeInvoke = h.invokeTool.mock.calls.length;
    const denied = await h.router.route({ requestId: 'r4', toolName: 'tender.status', args: { targetTenderId: 'T-77', status: 'won' } }, 's1');
    expect(denied).toMatchObject({ status: 'denied', error: { code: 'INVALID_APPROVAL_SCOPE' } });
    expect(h.invokeTool).toHaveBeenCalledTimes(beforeInvoke);
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'trust-dir.added')).toEqual([]);
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(3);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'action.denied').length).toBeGreaterThanOrEqual(1);
    h.audit.close();
  });

  it('tender.generate_analysis high-risk ask carries presentation, risk high-risk and memoryEligible null; approval executes with gateway lease', async () => {
    const h = await realHarness();
    const out = await h.router.route({ requestId: 'r1', toolName: 'tender.generate_analysis', args: { targetTenderId: 'T-42', analysisType: 'team' } }, 's1');
    expect(out.status).toBe('executed');
    expect(h.approvalCalls).toHaveLength(1);
    expect(h.approvalCalls[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null });
    expect(h.approvalCalls[0].action.presentation).toMatchObject({ summary: '生成团队详评' });
    expect(h.approvalCalls[0].action.presentation.details.join(' ')).toContain('预计成本 ¥2');
    expect(h.approvalCalls[0].proposal).toMatchObject({ risk: 'high-risk', memoryEligible: null, summary: '生成团队详评' });
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'action.allowed')).toEqual([]);
    expect(rows.filter((r) => r.action === 'gateway.lease-issued')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'trust-dir.added')).toEqual([]);
    h.audit.close();
  });

  it('personal.notes.save executes with plugin audit scope and without trust-dir.added', async () => {
    const h = await realHarness();
    const out = await h.router.route({ requestId: 'r1', toolName: 'personal.notes.save', args: { targetTenderId: 'T-42', text: 'note' } }, 's1');
    expect(out.status).toBe('executed');
    const rows = await h.audit.query({});
    const asks = rows.filter((r) => r.action === 'action.ask');
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ scope: 'plugin', capability: 'connector.invoke' });
    expect(rows.filter((r) => r.action === 'trust-dir.added')).toEqual([]);
    expect(rows.some((r) => r.action === 'gateway.lease-issued' && r.scope === 'plugin')).toBe(true);
    expect(rows.filter((r) => r.action === 'tool.read').every((r) => r.scope === 'external' || r.scope === 'plugin')).toBe(true);
    expect(h.invokeTool).toHaveBeenCalledTimes(1);
    h.audit.close();
  });

  it('external guard/target injection failures deny before invoke (read CONNECTOR_DENIED; write target-denied)', async () => {
    const h = await realHarness({ guard: async () => ({ ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } }) });
    const readOut = await h.router.route({ requestId: 'r1', toolName: 'tender.get', args: { targetTenderId: 'T-42' } }, 's1');
    expect(readOut).toMatchObject({ status: 'denied', error: { code: 'CONNECTOR_DENIED' } });
    expect(h.invokeTool).not.toHaveBeenCalled();
    h.audit.close();
    const t = await realHarness({ validateTarget: async () => ({ ok: false as const, error: { code: 'TARGET_DENIED', message: 'bad target' } }) });
    const writeOut = await t.router.route({ requestId: 'r2', toolName: 'tender.status', args: { targetTenderId: 'T-42', status: 'following' } }, 's1');
    expect(writeOut.status).toBe('denied');
    expect(t.invokeTool).not.toHaveBeenCalled();
    t.audit.close();
    const w = await realHarness({ guard: async () => ({ ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } }) });
    w.setChoice('once');
    const writeGuardOut = await w.router.route({ requestId: 'r3', toolName: 'tender.status', args: { targetTenderId: 'T-42', status: 'following' } }, 's1');
    expect(writeGuardOut).toMatchObject({ status: 'denied', error: { code: 'SESSION_ISOLATED' } });
    expect(w.invokeTool).not.toHaveBeenCalled();
    const wRows = await w.audit.query({});
    expect(wRows.some((r) => r.action === 'gateway.execution-blocked')).toBe(true);
    expect(wRows.some((r) => r.action === 'action.denied')).toBe(true);
    w.audit.close();
  });
});

describe('P0b-A4 saddle and tool-registry unified wiring', () => {
  it('buildAgentSaddle carries all P0B unified tools and tool-registry routes them via requestAction', async () => {
    const { P0B_UNIFIED_TOOL_NAMES } = await import('../electron/main/security/p0b-rollout.js');
    expect(new Set(P0B_UNIFIED_TOOL_NAMES).size).toBe(22);
    expect(P0B_UNIFIED_TOOL_NAMES).toContain('report.export');
    expect(P0B_UNIFIED_TOOL_NAMES).toContain('document.read');
    expect(P0B_UNIFIED_TOOL_NAMES).toContain('knowledge.fetch_document');
    expect(P0B_UNIFIED_TOOL_NAMES).toContain('memory_forget');
    const agent = {
      id: 'tender-radar', tools: [...P0B_UNIFIED_TOOL_NAMES], dir: 'C:/agents/tender-radar',
      skillsDir: 'C:/agents/tender-radar/skills', systemPrompt: 'test',
      manifest: { id: 'tender-radar', version: '1.0.0', surface: { type: 'chat' }, capabilities: { tools: [...P0B_UNIFIED_TOOL_NAMES] } },
    } as any;
    const saddle = buildAgentSaddle(agent, 'C:/ws', 'C:/ws', undefined, undefined, undefined, false);
    expect(saddle.unifiedTools).toEqual([...P0B_UNIFIED_TOOL_NAMES]);
    const handler = vi.fn();
    const propose = vi.fn(async () => ({ approved: false, status: 'denied' }));
    const requestAction = vi.fn(async (request: any) => ({
      requestId: request.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' }, result: { ok: true },
    }));
    const declarations = TENDER_RADAR_TOOL_DECLARATIONS.map((decl) => ({ ...decl, handler }));
    const defs = resolveToolDefinitions([...P0B_UNIFIED_TOOL_NAMES], {
      cwd: 'C:/ws', workspaceRoot: 'C:/ws', propose, requestAction,
      extraTools: declarations, unifiedTools: [...P0B_UNIFIED_TOOL_NAMES],
    } as any);
    expect(defs).toHaveLength(P0B_UNIFIED_TOOL_NAMES.length);
    const status = defs.find((d) => d.name === 'tender_status')!;
    await (status as any).execute('c1', { targetTenderId: 'T-42', status: 'following' }, undefined, undefined, {});
    expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'tender.status', args: { targetTenderId: 'T-42', status: 'following' } }));
    expect(propose).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    const sdkSource = readFileSync(join(__dirname, '..', '..', '..', 'packages', 'agent-host', 'src', 'pi-sdk-runtime.ts'), 'utf8');
    expect(sdkSource).toContain('unifiedTools: saddle.unifiedTools');
  });
});
