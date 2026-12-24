import { describe, expect, it, vi } from 'vitest';
import { evaluatePolicy } from '@sparkii/approval';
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
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'tender.generate_analysis', args: { targetTenderId: 'T-42' } }, grant);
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
