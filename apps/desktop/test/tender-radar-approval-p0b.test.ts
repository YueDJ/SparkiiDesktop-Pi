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
