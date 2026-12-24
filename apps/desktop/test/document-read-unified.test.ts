import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile } from '@sparkii/config';
import { ApprovalGate, AuditStore, TaskGrantRegistry } from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import {
  createActionNormalizer,
  mergeToolDescriptors,
  DEFAULT_TOOL_DESCRIPTORS,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
} from '../electron/main/security/action-normalizer.js';
import { createConnectorActionExecutor } from '../electron/main/security/connector-action-executor.js';
import { executeDocumentRead } from '../electron/main/document-read.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import { validateApproval } from '../electron/main/security/approval-settlement.js';
import { buildOldFileSummaryLines } from '../electron/main/security/approval-preview.js';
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
        runSearch: vi.fn(async () => ({ ok: true, data: { chunks: [{ content: 'secret chunk body' }] } })),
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

describe('P0b-A10 document.read real router/gate/audit/disk chain', () => {
  async function makeDocumentHarness() {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-doc-real-'));
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(dir, '.ssh'), { recursive: true });
    const ordinaryFile = join(dir, 'a.txt');
    const highRiskFile = join(dir, '.ssh', 'notes.txt');
    writeFileSync(ordinaryFile, 'HELLO-DOC-BODY');
    writeFileSync(highRiskFile, 'SECRET-HIGH-RISK');
    const profile = await loadProfile(join(__dirname, '..', 'agents', 'bid-writing'), { allowUnsigned: true });
    const rbac = new Rbac(profile.security.roles);
    const audit = new AuditStore(join(dir, 'audit.db'));
    const gate = new ApprovalGate({ audit, policy: profile.security.approval, rbac });
    gate.configureProfile('bid-writing', { policy: profile.security.approval, rbac });
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const probe = {
      inspect: async (target: string) => {
        const exists = existsSync(target);
        let isDirectory = false;
        if (exists) { try { isDirectory = statSync(target).isDirectory(); } catch { isDirectory = false; } }
        return {
          displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
          nearestExistingAncestor: target, isDirectory, isReparsePoint: false, exists, linkCount: 1,
        };
      },
      isSameOrDescendant: async (root: string, target: string) => {
        const r = key(root); const t = key(target);
        return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    } as any;
    const activeGrant: TaskGrant = {
      taskId: 't1', sessionId: 's1', agentId: 'bid-writing', profileId: 'bid-writing', actorId: 'u1',
      unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: dir,
      workspaceIdentity: `object:${key(dir)}`, inputRoots: [], scratchRoot: join(dir, 'scratch'),
      networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 600_000,
    };
    await lifecycle.start(async () => activeGrant, undefined, undefined, 's1');
    const admission = lifecycle.currentAdmission('s1')!;
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks,
    });
    const exportAudit = createConnectorExportAudit({ audit, actor: () => 'u1', containsValue: (v) => audit.containsValue(v) });
    const docSpy = vi.fn(async (args: any, ctx: any) => executeDocumentRead(args, ctx));
    const executor = createConnectorActionExecutor({
      broker: {} as any, gate, audit: exportAudit,
      isCurrentAdmission: (sessionId, token) => lifecycle.isCurrentAdmission(sessionId, token as any),
      pathProbe: probe, buildOldFileSummaryLines,
      authorizeTarget: (target, g) => normalizer.authorizeTarget(target, g),
      dataDir, capabilityGateway: new CapabilityGatewayStub(), resolveExportPath: async () => undefined,
      external: { sessionPromptGuard: vi.fn(async () => ({ ok: true })) },
      document: { executeDocumentRead: (args, ctx) => docSpy(args, ctx), agentDisplayName: () => 'bid' },
      knowledge: { runSearch: vi.fn(), fetchDocument: vi.fn() },
    });
    let approvalMode: 'approve' | 'deny' = 'approve';
    const approvalActions: any[] = [];
    const executions: Array<{ action: any; auth: any }> = [];
    const requestApproval = vi.fn(async (action: any, g: TaskGrant, outcome: any) => {
      approvalActions.push({ action, outcome });
      const p = await gate.submit({
        requestId: action.id, toolName: action.toolName, targetSystem: `platform:${action.capability}`,
        summary: action.reason, preview: { kind: 'text', lines: [] }, payload: action.payload,
        risk: outcome.risk ?? action.risk, executionMode: 'caller', auditMode: 'engine-action',
        capability: action.capability, resourceKind: action.resources[0]?.kind,
        memoryEligible: outcome.memoryEligible ?? null,
        ...(outcome.risk === 'high-risk' ? { highRiskCategory: action.resources.find((r: any) => r.highRiskReason)?.highRiskReason } : {}),
      } as any, { profileId: action.profileId, sessionId: action.sessionId, actor: g.actorId, taskId: action.taskId });
      if (approvalMode === 'deny') {
        await gate.decide(p.id, { userId: 'u1', roles: ['reviewer'] }, false);
        return { choice: 'deny' as const, proposalId: p.id, reason: 'denied by user' };
      }
      const decided = await gate.decide(p.id, { userId: 'u1', roles: ['reviewer'] }, true);
      return { choice: 'once' as const, proposalId: decided.id };
    });
    const router = createRuntimeActionRouter({
      lifecycle, normalizer, allowShellExecution: false,
      approvalMemory: createSessionApprovalMemory(),
      declaredToolsOf: () => new Set(profile.agent.tools.map((tool) => tool.toLowerCase())),
      proposalOfApproval: (id) => gate.get(id),
      profilePolicyOf: () => profile.security.approval,
      platformReady: () => true,
      requestApproval,
      validateApproval(action, approval) {
        if (approval.choice === 'deny') return null;
        const p1 = gate.get(approval.proposalId);
        if (!p1) return null;
        const checked = validateApproval({
          kind: 'engine-initial', proposal: p1, action,
          expectedRisk: p1.risk, expectedPayloadHash: p1.payloadHash,
          decision: { approvalScope: approval.choice },
          allowedScopes: ['once', 'session', 'trust-dir'],
          audit: { containsValue: (v) => audit.containsValue(v) },
        });
        if (!checked.ok) return null;
        return {
          action: {
            ...action, payload: p1.payload, payloadHash: p1.payloadHash, risk: p1.risk,
            subjectId: p1.decisionBy ?? action.subjectId, reason: p1.summary,
          },
          canonicalProposal: p1,
        };
      },
      revalidate: async (action, g) => {
        for (const resource of action.resources) {
          if (resource.kind !== 'path') continue;
          const current = await normalizer.authorizeTarget(resource.value, g);
          if (current.value !== resource.value || current.identity !== resource.identity
            || current.parentIdentity !== resource.parentIdentity) return false;
        }
        return true;
      },
      audit: { append: async (event) => { await audit.append(event as never); } },
      actor: () => 'u1',
      async execute(action, g, auth, context) {
        executions.push({ action, auth });
        if (action.toolName !== 'document.read') throw new Error(`unsupported ${action.toolName}`);
        return executor.executeConnectorRead(action, g, auth, exportAudit, {
          assertOwner: context!.assertOwner, hints: context!.executionHints,
        });
      },
    });
    return {
      dir, audit, gate, router, docSpy, approvalActions, executions,
      ordinaryFile, highRiskFile,
      setApprovalMode: (mode: 'approve' | 'deny') => { approvalMode = mode; },
      route: (args: Record<string, unknown>, requestId = 'r1', executionHints?: any) =>
        router.route({
          requestId, toolName: 'document.read', args,
          ...(executionHints ? { executionHints } : {}),
        }, 's1', admission, () => {}),
    };
  }

  it('ordinary workspace document reads through real Router/Gate/AuditStore/executeDocumentRead with sanitized hints and private metadata', async () => {
    const h = await makeDocumentHarness();
    const out = await h.route({
      documents: [h.ordinaryFile],
    }, 'doc-ordinary', { supportsImages: true, imageLimits: { maxWidth: 99999, maxHeight: 800, maxBytes: 999999999, jpegQuality: 70 } });
    expect(out.status).toBe('executed');
    expect(out.result).toMatchObject({ ok: true, data: { text: 'HELLO-DOC-BODY' } });
    expect(h.docSpy).toHaveBeenCalledTimes(1);
    const [args, ctx] = h.docSpy.mock.calls[0] as any[];
    expect(args.documents).toEqual([h.ordinaryFile]);
    expect(ctx.supportsVision).toBe(true);
    expect(ctx.imageLimits).toEqual({ maxHeight: 800, jpegQuality: 70 });
    expect(h.approvalActions).toHaveLength(0);
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    const reads = rows.filter((r) => r.action === 'tool.read');
    expect(reads).toHaveLength(1);
    const summary = String(reads[0].payloadSummary);
    expect(summary).not.toContain('HELLO-DOC-BODY');
    expect(summary).not.toContain('a.txt');
    h.audit.close();
  });

  it('high-risk document.read asks via Gate, denies without reading, then approves with approvedHighRisk authorization and reads real disk file', async () => {
    const h = await makeDocumentHarness();
    h.setApprovalMode('deny');
    const denied = await h.route({ documents: [h.highRiskFile] }, 'doc-deny');
    expect(denied.status).toBe('denied');
    expect(h.docSpy).not.toHaveBeenCalled();
    expect(h.approvalActions).toHaveLength(1);
    expect(h.approvalActions[0].outcome).toMatchObject({
      decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null,
    });
    expect(h.approvalActions[0].action.resources.some((r: any) => r.highRiskReason === 'credentials')).toBe(true);

    h.setApprovalMode('approve');
    const approved = await h.route({ documents: [h.highRiskFile] }, 'doc-approve');
    expect(approved.status).toBe('executed');
    expect(approved.result).toMatchObject({ ok: true, data: { text: 'SECRET-HIGH-RISK' } });
    expect(h.docSpy).toHaveBeenCalledTimes(1);
    expect(h.executions.at(-1)?.auth).toMatchObject({ approvedHighRisk: true });
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'action.denied')).toHaveLength(1);
    expect(rows.some((r) => r.action === 'action.allowed')).toBe(false);
    const metadata = rows.filter((r) => r.action === 'tool.read').map((r) => String(r.payloadSummary)).join('|');
    expect(metadata).not.toContain('SECRET-HIGH-RISK');
    expect(metadata).not.toContain('notes.txt');
    h.audit.close();
  });

  it('rejects multi-document and hard-denied targets before executeDocumentRead', async () => {
    const h = await makeDocumentHarness();
    const multi = await h.route({ documents: [h.ordinaryFile, h.highRiskFile] }, 'doc-multi');
    expect(multi.status).toBe('denied');
    expect(multi.error?.code).toBe('ACTION_NORMALIZATION_FAILED');
    expect(h.docSpy).not.toHaveBeenCalled();

    const reserved = join(h.dir, '.sparkii', 'x.txt');
    const hard = await h.route({ documents: [reserved] }, 'doc-hard');
    expect(hard.status).toBe('denied');
    expect(h.docSpy).not.toHaveBeenCalled();
    const rows = await h.audit.query({});
    expect(rows.some((r) => r.action === 'action.denied')).toBe(true);
    h.audit.close();
  });
});

class CapabilityGatewayStub {
  issue() { return { id: 'lease-1' }; }
  async execute(_action: unknown, _lease: string, _grant: unknown, run: () => Promise<unknown>) { return run(); }
  revokeTask() { return 1; }
}
