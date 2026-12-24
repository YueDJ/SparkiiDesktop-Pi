import { describe, expect, it, vi } from 'vitest';
import {
  createActionNormalizer,
  mergeToolDescriptors,
  DEFAULT_TOOL_DESCRIPTORS,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
} from '../electron/main/security/action-normalizer.js';
import { createConnectorActionExecutor } from '../electron/main/security/connector-action-executor.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { verifyDocumentReadTargets } from '../electron/main/security/document-access.js';
import { evaluatePolicy, type TaskGrant } from '@sparkii/approval';
import { P0B_UNIFIED_TOOLS } from '../electron/main/security/p0b-rollout.js';

const grant: TaskGrant = {
  taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', actorId: 'u1',
  unattended: false, planMode: 'execute', permissionMode: 'ask',
  workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch',
  networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999,
};
const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const probe = {
  inspect: async (p: string) => ({
    displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p,
    isDirectory: false, isReparsePoint: false, exists: false, linkCount: 1,
  }),
  isSameOrDescendant: async (root: string, target: string) => {
    const r = key(root);
    const t = key(target);
    return t === r || t.startsWith(`${r}/`);
  },
  isSameObject: async (left: string, right: string) => key(left) === key(right),
} as any;
const memoryCallbacks = {
  resolveMemoryForgetTargets: () => [],
  redactMemoryPreview: (line: string) => line,
  containsValue: () => false,
  recordPreviewDrop: () => {},
};

describe('P0b-A10 document.read unified', () => {
  it('document read allows trusted/external and requires high-risk confirm for protected targets', async () => {
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => ['C:/trusted'], ...memoryCallbacks,
    });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'document.read', args: { documents: ['C:/trusted/a.pdf'] } }, grant);
    expect(evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true }))
      .toMatchObject({ decision: 'allow', ruleId: 'trusted.read' });
    expect(P0B_UNIFIED_TOOLS.has('document.read')).toBe(true);
  });

  it('document.read rejects multi-document and passes canonical documents; writes tool.read metadata without body or path', async () => {
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks,
    });
    await expect(normalizer.normalize(
      { requestId: 'r1', toolName: 'document.read', args: { documents: ['a.pdf', 'b.pdf'] } },
      grant,
    )).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    const action = await normalizer.normalize(
      { requestId: 'r2', toolName: 'document.read', args: { documents: ['C:/ws/a.pdf'] } },
      grant,
    );
    const seen: any[] = [];
    const audit = {
      containsValue: () => false,
      engineAction: vi.fn(async () => {}),
      businessProvenance: vi.fn(async () => {}),
      engineProvenance: vi.fn(async (event: any) => { seen.push(event); }),
    };
    const executeDocumentRead = vi.fn(async (args: any, ctx: any) => {
      expect(args.documents).toEqual(['C:/ws/a.pdf']);
      expect(ctx.supportsVision).toBe(true);
      expect(ctx.imageLimits?.maxWidth).toBe(1200);
      return { ok: true, data: { text: 'HIDDEN_DOCUMENT_BODY' } };
    });
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe,
      buildOldFileSummaryLines: async () => [], dataDir: 'C:/data', capabilityGateway: {} as any,
      resolveExportPath: async () => undefined,
      authorizeTarget: async (target: string) => ({ ...action.resources[0], value: target }),
      external: {},
      document: { executeDocumentRead, agentDisplayName: () => 'bid' },
      knowledge: {} as any,
    });
    const out = await executor.executeConnectorRead(
      action, grant, { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: action.payloadHash },
      audit,
      { assertOwner: () => {}, hints: { supportsImages: true, imageLimits: { maxWidth: 1200 } } },
    );
    expect(out).toMatchObject({ result: { ok: true } });
    const readEvents = seen.filter((event) => event.type === 'tool.read');
    expect(readEvents).toHaveLength(1);
    expect(String(readEvents[0].payloadSummary)).not.toContain('HIDDEN_DOCUMENT_BODY');
    expect(String(readEvents[0].payloadSummary)).not.toContain('C:/ws/a.pdf');
    expect(JSON.stringify(seen)).not.toContain('HIDDEN_DOCUMENT_BODY');
  });

  it('document.read high-risk requires approval and revalidates identity and parent', async () => {
    const expected = {
      kind: 'path' as const, value: 'C:/protected/a.pdf', identity: 'id:protected',
      parentIdentity: 'id:protected-parent', scope: 'high-risk' as const, highRiskReason: 'credentials' as const,
    };
    expect(await verifyDocumentReadTargets(
      ['C:/protected/a.pdf'], grant, { authorizeTarget: async () => ({ ...expected }) },
      { approvedHighRisk: false, expectedResources: [expected] },
    )).toMatchObject({ ok: false, code: 'HIGH_RISK_UNAPPROVED' });
    expect(await verifyDocumentReadTargets(
      ['C:/protected/a.pdf'], grant, { authorizeTarget: async () => ({ ...expected }) },
      { approvedHighRisk: true, expectedResources: [expected] },
    )).toEqual({ ok: true, paths: ['C:/protected/a.pdf'] });
    expect(await verifyDocumentReadTargets(
      ['C:/protected/a.pdf'], grant, { authorizeTarget: async () => ({ ...expected, identity: 'id:replaced' }) },
      { approvedHighRisk: true, expectedResources: [expected] },
    )).toMatchObject({ ok: false, code: 'TARGET_CHANGED' });
    expect(await verifyDocumentReadTargets(
      ['C:/protected/a.pdf'], grant, { authorizeTarget: async () => ({ ...expected, parentIdentity: 'id:other-parent' }) },
      { approvedHighRisk: true, expectedResources: [expected] },
    )).toMatchObject({ ok: false, code: 'TARGET_CHANGED' });
  });

  it('document.read hard denies aliases and .sparkii; executionHints default to no vision', async () => {
    const grantHardDeny = { ...grant, workspaceRoot: 'C:/ws' };
    expect(await verifyDocumentReadTargets(
      ['C:/ws/.sparkii/x.pdf'], grantHardDeny,
      { authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/.sparkii/x.pdf', scope: 'critical' }) },
      { approvedHighRisk: true },
    )).toMatchObject({ ok: false, code: 'TRUST_ANCHOR' });
    expect(await verifyDocumentReadTargets(
      ['C:/ws/link.pdf'], grantHardDeny,
      { authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/link.pdf', scope: 'workspace', trustAnchor: true }) },
      { approvedHighRisk: true },
    )).toMatchObject({ ok: false, code: 'TRUST_ANCHOR' });
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks,
    });
    const action = await normalizer.normalize(
      { requestId: 'r1', toolName: 'document.read', args: { documents: ['C:/ws/a.pdf'] } },
      grantHardDeny,
    );
    const seenCtx: any[] = [];
    const audit = {
      containsValue: () => false, engineAction: vi.fn(async () => {}),
      businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}),
    };
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe,
      buildOldFileSummaryLines: async () => [], dataDir: 'C:/data', capabilityGateway: {} as any,
      resolveExportPath: async () => undefined,
      authorizeTarget: async (target: string) => ({ ...action.resources[0], value: target }),
      external: {},
      document: {
        executeDocumentRead: vi.fn(async (_args: any, ctx: any) => { seenCtx.push(ctx); return { ok: true, data: {} }; }),
        agentDisplayName: () => 'bid',
      },
      knowledge: {} as any,
    });
    await executor.executeConnectorRead(
      action, grantHardDeny, { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: action.payloadHash },
      audit, { assertOwner: () => {} },
    );
    expect(seenCtx[0].supportsVision).toBe(false);
    expect(seenCtx[0].imageLimits).toBeUndefined();
  });

  it('document.read receives sanitized executionHints through the router and passes them to vision/document execution', async () => {
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks,
    });
    const action = await normalizer.normalize(
      { requestId: 'r-hints', toolName: 'document.read', args: { documents: ['C:/ws/a.pdf'] } },
      grant,
    );
    const seenCtx: any[] = [];
    const audit = {
      containsValue: () => false, engineAction: vi.fn(async () => {}),
      businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}),
    };
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe,
      buildOldFileSummaryLines: async () => [], dataDir: 'C:/data', capabilityGateway: {} as any,
      resolveExportPath: async () => undefined,
      authorizeTarget: async (target: string) => ({ ...action.resources[0], value: target }),
      external: {},
      document: {
        executeDocumentRead: vi.fn(async (_args: any, ctx: any) => { seenCtx.push(ctx); return { ok: true, data: {} }; }),
        agentDisplayName: () => 'bid',
      },
      knowledge: {} as any,
    });
    const router = createRuntimeActionRouter({
      lifecycle: { assertActive: () => grant, assertCurrentAdmission: () => {} } as any,
      normalizer,
      declaredToolsOf: () => new Set(['document.read']),
      profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60_000 }),
      platformReady: () => true,
      approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any,
      revalidate: async () => true,
      validateApproval: (candidate) => candidate,
      execute: async (act, activeGrant, auth, context) => executor.executeConnectorRead(
        act, activeGrant, auth, audit,
        { assertOwner: context!.assertOwner, hints: context!.executionHints },
      ),
      audit: {
        append: vi.fn(async () => {}),
      } as any,
      requestApproval: vi.fn(async () => ({ choice: 'once', proposalId: 'p1' })),
    });
    const out = await router.route({
      requestId: 'r-hints-route', toolName: 'document.read', args: { documents: ['C:/ws/a.pdf'] },
      executionHints: { supportsImages: true, imageLimits: { maxWidth: 99999, maxHeight: 800, maxBytes: 999999999, jpegQuality: 70 } },
    }, 's1', { sessionId: 's1', generation: 1 } as any, () => {});
    expect(out.status).toBe('executed');
    expect(seenCtx[0].supportsVision).toBe(true);
    expect(seenCtx[0].imageLimits).toEqual({ maxHeight: 800, jpegQuality: 70 });
  });

  it('document.read and knowledge.search tool.read metadata omit query and document body', async () => {
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks,
    });
    const seen: any[] = [];
    const audit = {
      containsValue: () => false, engineAction: vi.fn(async () => {}),
      businessProvenance: vi.fn(async () => {}),
      engineProvenance: vi.fn(async (event: any) => { seen.push(event); }),
    };
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe,
      buildOldFileSummaryLines: async () => [], dataDir: 'C:/data', capabilityGateway: {} as any,
      resolveExportPath: async () => undefined,
      authorizeTarget: async (target: string) => ({ ...docAction.resources[0], value: target }),
      external: {},
      document: {
        executeDocumentRead: vi.fn(async () => ({ ok: true, data: { text: 'secret document body' } })),
        agentDisplayName: () => 'bid',
      },
      knowledge: {
        runSearch: vi.fn(async () => ({ ok: true, chunks: [{ content: 'secret chunk body' }] })),
        fetchDocument: vi.fn(),
      },
    });
    const docAction = await normalizer.normalize(
      { requestId: 'r-doc', toolName: 'document.read', args: { documents: ['C:/ws/private.pdf'] } },
      grant,
    );
    await executor.executeConnectorRead(
      docAction, grant, { approvedHighRisk: false, actionId: docAction.id, approvedPayloadHash: docAction.payloadHash },
      audit, { assertOwner: () => {} },
    );
    const searchAction = await normalizer.normalize(
      { requestId: 'r-search', toolName: 'knowledge.search', args: { query: 'secret-query-body' } },
      grant,
    );
    const out = await executor.executeConnectorRead(
      searchAction, grant, { approvedHighRisk: false, actionId: searchAction.id, approvedPayloadHash: searchAction.payloadHash },
      audit, { assertOwner: () => {} },
    );
    expect(out).toMatchObject({ result: { ok: true } });
    expect(seen.filter((event) => event.type === 'tool.read')).toHaveLength(2);
    const summaries = JSON.stringify(seen.filter((event) => event.type === 'tool.read').map((event) => event.payloadSummary));
    expect(summaries).not.toContain('secret document body');
    expect(summaries).not.toContain('secret chunk body');
    expect(summaries).not.toContain('secret-query-body');
    expect(summaries).not.toContain('private.pdf');
  });
});
