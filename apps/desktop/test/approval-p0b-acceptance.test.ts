import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile } from '@sparkii/config';
import {
  AuditStore,
  ApprovalGate,
  CapabilityGateway,
  TaskGrantRegistry,
  createProposal,
  evaluatePolicy,
  hashPayload,
  type Proposal,
  type SecurityAction,
  type TaskGrant,
} from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import {
  createActionNormalizer,
  DEFAULT_TOOL_DESCRIPTORS,
  externalToolDescriptors,
  mergeToolDescriptors,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
} from '../electron/main/security/action-normalizer.js';
import { createExportBindSavePath } from '../electron/main/security/export-bind.js';
import { validateApproval } from '../electron/main/security/approval-settlement.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import {
  buildBusinessAction,
  createConnectorActionExecutor,
  mapConnectorExportOutcome,
  toMainAdmissionToken,
} from '../electron/main/security/connector-action-executor.js';
import { runTool } from '../electron/main/workflow.js';
import { makeP0bHarness } from './helpers/p0b-acceptance-harness.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import { buildOldFileSummaryLines } from '../electron/main/security/approval-preview.js';
import { TENDER_RADAR_TOOL_DECLARATIONS } from '../../../packages/connectors/src/tender-radar/tools.js';

const bidWritingAgentDir = join(__dirname, '..', 'agents', 'bid-writing');
const pathKey = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function makeRealProbe() {
  return {
    inspect: async (target: string) => {
      const exists = existsSync(target);
      let isDirectory = false;
      if (exists) {
        try { isDirectory = statSync(target).isDirectory(); } catch { isDirectory = false; }
      }
      return {
        displayPath: target, canonicalPath: target, identity: `object:${pathKey(target)}`,
        nearestExistingAncestor: target, isDirectory, isReparsePoint: false, exists, linkCount: 1,
      };
    },
    isSameOrDescendant: async (root: string, target: string) => {
      const r = pathKey(root);
      const t = pathKey(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left: string, right: string) => pathKey(left) === pathKey(right),
  };
}

describe('P0b-A1 engine report.export real end-to-end router/gate/audit/export chain', () => {
  async function makeHarness(opts: { timeoutMs?: number; failP2Cas?: boolean; inputRoots?: string[] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-a1-'));
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const profile = await loadProfile(bidWritingAgentDir, { allowUnsigned: true });
    const policy = { ...profile.security.approval, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) };
    const rbac = new Rbac(profile.security.roles);
    const audit = new AuditStore(join(dir, 'audit.db'));
    const gate = new ApprovalGate({ audit, policy, rbac });
    gate.configureProfile('bid-writing', { policy, rbac });
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const grant: TaskGrant = {
      taskId: 't1', sessionId: 's1', agentId: 'bid-writing', profileId: 'bid-writing', actorId: 'u1',
      unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: dir,
      workspaceIdentity: `object:${pathKey(dir)}`,
      inputRoots: (opts.inputRoots ?? []).map((path) => ({ path, identity: `object:${pathKey(path)}` })),
      scratchRoot: join(dir, 'scratch'),
      networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 600_000,
    };
    await lifecycle.start(async () => grant, undefined, undefined, 's1');
    const admission = lifecycle.currentAdmission('s1')!;
    const probe = makeRealProbe() as any;
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe, trustedDirs: () => [],
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line,
      containsValue: () => false, recordPreviewDrop: () => {},
    });
    const exportAudit = createConnectorExportAudit({
      audit, actor: () => 'u1', containsValue: (value) => audit.containsValue(value),
    });
    let dialogPath: string | undefined;
    let dialogCalls = 0;
    const resolvePath = async (): Promise<string | undefined> => {
      dialogCalls += 1;
      return dialogPath;
    };
    let p2Mode: 'approve' | 'deny' | 'expire' = 'approve';
    const p1Proposals: Proposal[] = [];
    const p2Proposals: Proposal[] = [];
    const subject = { userId: 'u1', roles: ['reviewer'] };
    const broker = {
      request: async (submission: any, meta: any, assertBinding?: () => void) => {
        assertBinding?.();
        const p = await gate.submit(submission, { ...meta, actor: 'u1' });
        p2Proposals.push(p);
        if (p2Mode === 'approve') {
          const decided = await gate.decide(p.id, subject, true);
          return { approved: true, status: 'approved', proposalId: decided.id };
        }
        if (p2Mode === 'deny') {
          await gate.decide(p.id, subject, false);
          return { approved: false, status: 'denied', proposalId: p.id, cancelReason: 'user-denied' };
        }
        await new Promise((resolve) => setTimeout(resolve, 35));
        await gate.expire(p.id);
        return { approved: false, status: 'expired', proposalId: p.id, cancelReason: 'timeout' };
      },
    };
    const casFailGate = new Proxy(gate, {
      get(target, prop) {
        if (prop === 'updateApprovedPayload') {
          return (expected: Proposal, payload: unknown) => target.updateApprovedPayload({ ...expected }, payload);
        }
        const value = (target as any)[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const bindSavePath = createExportBindSavePath({
      auditMode: 'engine-action', resolvePath,
      authorizeTarget: (target, activeGrant) => normalizer.authorizeTarget(target, activeGrant),
      pathProbe: probe, buildOldFileSummaryLines,
      broker: broker as any, gate: (opts.failP2Cas ? casFailGate : gate) as any,
      audit: exportAudit, isCurrentAdmission: (sessionId, token) => lifecycle.isCurrentAdmission(sessionId, token as any),
    });
    const capabilityGateway = new CapabilityGateway();
    const executor = createConnectorActionExecutor({
      broker: broker as any, gate, audit: exportAudit,
      isCurrentAdmission: (sessionId, token) => lifecycle.isCurrentAdmission(sessionId, token as any),
      pathProbe: probe, buildOldFileSummaryLines,
      authorizeTarget: (target, activeGrant) => normalizer.authorizeTarget(target, activeGrant),
      dataDir, capabilityGateway, resolveExportPath: resolvePath, external: {},
      document: { executeDocumentRead: vi.fn(), agentDisplayName: () => 'bid' },
      knowledge: { runSearch: vi.fn(), fetchDocument: vi.fn() },
    });
    const requestApproval = vi.fn(async (action: any, activeGrant: TaskGrant, outcome: any) => {
      const p = await gate.submit({
        requestId: action.id, toolName: action.toolName, targetSystem: `platform:${action.capability}`,
        summary: action.presentation?.summary ?? action.reason,
        preview: { kind: 'text', lines: action.presentation?.previewLines ?? action.presentation?.details ?? [] },
        ...(action.presentation ? { presentation: action.presentation } : {}),
        payload: action.payload, risk: outcome.risk ?? action.risk,
        executionMode: 'caller', auditMode: 'engine-action',
        capability: action.capability, resourceKind: action.resources[0]?.kind,
        memoryEligible: outcome.memoryEligible ?? null,
        ...(outcome.risk === 'high-risk' ? { highRiskCategory: action.resources.find((r: any) => r.highRiskReason)?.highRiskReason } : {}),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      } as any, { profileId: action.profileId, sessionId: action.sessionId, actor: activeGrant.actorId, taskId: action.taskId });
      p1Proposals.push(p);
      const decided = await gate.decide(p.id, subject, true);
      return { choice: 'once' as const, proposalId: decided.id };
    });
    const state = {
      assertExecutable: (p: Proposal) => gate.isApprovedExecutable(p),
      completeExecution: (p: Proposal) => gate.completeApprovedExecution(p),
      failExecution: (p: Proposal, reason: string) => gate.failApprovedExecution(p, reason),
    };
    const router = createRuntimeActionRouter({
      lifecycle, normalizer, allowShellExecution: false,
      approvalMemory: createSessionApprovalMemory(),
      declaredToolsOf: () => new Set(profile.agent.tools.map((tool) => tool.toLowerCase())),
      proposalOfApproval: (id) => gate.get(id),
      profilePolicyOf: () => policy,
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
          audit: { containsValue: (value) => audit.containsValue(value) },
        });
        if (!checked.ok) return null;
        return {
          action: {
            ...action, payload: p1.payload, payloadHash: p1.payloadHash, risk: p1.risk,
            subjectId: p1.decisionBy ?? action.subjectId, reason: p1.summary,
            ...(action.presentation ? { presentation: action.presentation } : {}),
          },
          canonicalProposal: p1,
        };
      },
      revalidate: async (action, activeGrant) => {
        for (const resource of action.resources) {
          if (resource.kind !== 'path') continue;
          const current = await normalizer.authorizeTarget(resource.value, activeGrant);
          if (current.value !== resource.value || current.identity !== resource.identity
            || current.parentIdentity !== resource.parentIdentity) return false;
        }
        return true;
      },
      audit: { append: async (event) => { await audit.append(event as never); } },
      actor: () => 'u1',
      async execute(action, activeGrant, auth, context) {
        if (action.toolName !== 'report.export') throw new Error(`unsupported ${action.toolName}`);
        if (!context?.proposal || !context.admission) {
          return { failure: { decision: 'denied', code: 'APPROVAL_INVALIDATED', message: 'missing proposal/admission', ruleId: 'approval.invalidated', audited: false } };
        }
        const result = await executor.executeApprovedExport({
          proposal: context.proposal, action, grant: activeGrant,
          admission: toMainAdmissionToken(context.admission), auditMode: 'engine-action',
          audit: exportAudit, state, assertOwner: context.assertOwner, bindSavePath,
        });
        return mapConnectorExportOutcome(result);
      },
    });
    return {
      dir, audit, gate, router, p1Proposals, p2Proposals,
      setDialogPath: (path: string | undefined) => { dialogPath = path; },
      setP2Mode: (mode: 'approve' | 'deny' | 'expire') => { p2Mode = mode; },
      getDialogCalls: () => dialogCalls,
      route: (args: Record<string, unknown>, requestId = 'r1') =>
        router.route({ requestId, toolName: 'report.export', args }, 's1', admission, () => {}),
    };
  }

  it('strips model path, forces save dialog, asks every time, writes via CAS and records real AuditStore sequence', async () => {
    const h = await makeHarness();
    const out = join(h.dir, 'report.docx');
    h.setDialogPath(out);
    const first = await h.route({ title: 'T', format: 'docx', path: 'C:/evil/ignored.docx' }, 'r1');
    expect(first.status).toBe('executed');
    expect(first.result).toMatchObject({ ok: true, data: { path: out } });
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out).length).toBeGreaterThan(0);
    expect(h.getDialogCalls()).toBe(1);
    expect(h.p1Proposals).toHaveLength(1);
    expect(h.p1Proposals[0].payload).not.toHaveProperty('path');
    expect(h.p1Proposals[0].payload).toMatchObject({ title: 'T', format: 'docx' });
    let rows = await h.audit.query({});
    expect(rows.filter((r) => String(r.action).startsWith('action.')).map((r) => r.action).sort())
      .toEqual(['action.approved', 'action.ask']);
    expect(rows.some((r) => r.action === 'action.allowed')).toBe(false);
    expect(rows.some((r) => r.action === 'gateway.lease-issued')).toBe(true);
    expect(rows.some((r) => r.action === 'connector.export.completed')).toBe(true);
    expect(rows.some((r) => r.action === 'trust-dir.added')).toBe(false);

    const out2 = join(h.dir, 'report2.docx');
    h.setDialogPath(out2);
    const second = await h.route({ title: 'T2', format: 'docx' }, 'r2');
    expect(second.status).toBe('executed');
    expect(h.p1Proposals).toHaveLength(2);
    expect(h.getDialogCalls()).toBe(2);
    expect(h.p2Proposals).toHaveLength(0);
    expect(existsSync(out2)).toBe(true);
    rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'action.allowed')).toEqual([]);
    h.audit.close();
  });

  it('overwrite and high-risk save paths require real P2 approval, inherit parent linkage, backup old bytes and write atomically', async () => {
    const h = await makeHarness();
    const out = join(h.dir, 'existing.docx');
    writeFileSync(out, 'OLD-CONTENT');
    h.setDialogPath(out);
    const overwrite = await h.route({ title: 'Overwrite', format: 'docx' }, 'r-over');
    expect(overwrite.status).toBe('executed');
    expect(h.p1Proposals).toHaveLength(1);
    expect(h.p2Proposals).toHaveLength(1);
    const p1 = h.p1Proposals[0];
    const p2 = h.p2Proposals[0];
    expect(p2.parentProposalId).toBe(p1.id);
    expect(p2.parentActionId).toBe(p1.requestId);
    expect(p2.risk).toBe('write');
    expect(p2.preview?.lines.join('|')).toContain(out);
    expect(p2.preview?.lines.join('|')).toContain('旧');
    expect(readFileSync(out, 'utf8')).not.toBe('OLD-CONTENT');
    const resultData = (overwrite.result as { data?: { path?: string; backupPath?: string } }).data;
    expect(resultData?.backupPath).toBeTruthy();
    expect(readFileSync(resultData!.backupPath!, 'utf8')).toBe('OLD-CONTENT');
    let rows = await h.audit.query({});
    expect(rows.filter((r) => String(r.action).startsWith('action.')).map((r) => r.action).sort())
      .toEqual(['action.approved', 'action.approved', 'action.ask', 'action.ask']);
    expect(rows.some((r) => r.action === 'action.allowed')).toBe(false);
    expect(rows.some((r) => r.action === 'trust-dir.added')).toBe(false);

    const highRiskPath = join(h.dir, '.env');
    h.setDialogPath(highRiskPath);
    const highRisk = await h.route({ title: 'HighRisk', format: 'docx' }, 'r-high');
    expect(highRisk.status).toBe('executed');
    expect(h.p1Proposals).toHaveLength(2);
    expect(h.p2Proposals).toHaveLength(2);
    expect(h.p2Proposals[1].risk).toBe('high-risk');
    expect(h.p2Proposals[1].parentProposalId).toBe(h.p1Proposals[1].id);
    expect(h.p2Proposals[1].parentActionId).toBe(h.p1Proposals[1].requestId);
    expect(h.p2Proposals[1].preview?.lines.join('|')).toContain('高危目标：需二次确认');
    expect(existsSync(highRiskPath)).toBe(true);
    rows = await h.audit.query({});
    const highAsks = rows.filter((r) => r.action === 'action.ask' && r.payloadSummary?.toString().includes('platform.high-risk-confirm'));
    expect(highAsks).toHaveLength(1);
    h.audit.close();
  });

  it('P2 cancel, timeout, and CAS failure leave the file untouched and fail closed with one action.denied', async () => {
    const cancel = await makeHarness();
    const cancelPath = join(cancel.dir, 'cancel.docx');
    writeFileSync(cancelPath, 'OLD-CONTENT');
    cancel.setDialogPath(cancelPath);
    cancel.setP2Mode('deny');
    const cancelOut = await cancel.route({ title: 'Cancel', format: 'docx' }, 'r-cancel');
    expect(cancelOut).toMatchObject({ status: 'denied', error: { code: 'EXPORT_OVERWRITE_CANCELLED' } });
    expect(readFileSync(cancelPath, 'utf8')).toBe('OLD-CONTENT');
    expect(cancel.p1Proposals[0] && cancel.gate.get(cancel.p1Proposals[0].id)?.status).toBe('approved');
    expect(cancel.p2Proposals[0] && cancel.gate.get(cancel.p2Proposals[0].id)?.status).toBe('denied');
    let rows = await cancel.audit.query({});
    expect(rows.filter((r) => r.action === 'action.denied')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'action.failed')).toEqual([]);
    cancel.audit.close();

    const highRiskDeny = await makeHarness();
    const highRiskDenyPath = join(highRiskDeny.dir, '.env');
    writeFileSync(highRiskDenyPath, 'OLD-ENV');
    highRiskDeny.setDialogPath(highRiskDenyPath);
    highRiskDeny.setP2Mode('deny');
    const highRiskDenyOut = await highRiskDeny.route({ title: 'HighRiskDeny', format: 'docx' }, 'r-high-deny');
    expect(highRiskDenyOut).toMatchObject({ status: 'denied', error: { code: 'EXPORT_HIGH_RISK_DENIED' } });
    expect(readFileSync(highRiskDenyPath, 'utf8')).toBe('OLD-ENV');
    expect(highRiskDeny.p2Proposals[0]?.risk).toBe('high-risk');
    expect(highRiskDeny.p2Proposals[0] && highRiskDeny.gate.get(highRiskDeny.p2Proposals[0].id)?.status).toBe('denied');
    highRiskDeny.audit.close();

    const timeout = await makeHarness({ timeoutMs: 20 });
    const timeoutPath = join(timeout.dir, 'timeout.docx');
    writeFileSync(timeoutPath, 'OLD-CONTENT');
    timeout.setDialogPath(timeoutPath);
    timeout.setP2Mode('expire');
    const timeoutOut = await timeout.route({ title: 'Timeout', format: 'docx' }, 'r-timeout');
    expect(timeoutOut).toMatchObject({ status: 'denied', error: { code: 'EXPORT_OVERWRITE_CANCELLED' } });
    expect(readFileSync(timeoutPath, 'utf8')).toBe('OLD-CONTENT');
    expect(timeout.p2Proposals[0] && timeout.gate.get(timeout.p2Proposals[0].id)?.status).toBe('expired');
    expect(timeout.p1Proposals[0] && timeout.gate.get(timeout.p1Proposals[0].id)?.status).toBe('approved');
    timeout.audit.close();

    const cas = await makeHarness({ failP2Cas: true });
    const casPath = join(cas.dir, 'cas.docx');
    writeFileSync(casPath, 'OLD-CONTENT');
    cas.setDialogPath(casPath);
    const casOut = await cas.route({ title: 'CAS', format: 'docx' }, 'r-cas');
    expect(casOut).toMatchObject({ status: 'denied', error: { code: 'APPROVAL_INVALIDATED' } });
    expect(readFileSync(casPath, 'utf8')).toBe('OLD-CONTENT');
    expect(cas.p1Proposals[0] && cas.gate.get(cas.p1Proposals[0].id)?.status).toBe('approved');
    expect(cas.p2Proposals[0] && cas.gate.get(cas.p2Proposals[0].id)?.status).toBe('approved');
    rows = await cas.audit.query({});
    expect(rows.filter((r) => r.action === 'action.denied')).toHaveLength(1);
    cas.audit.close();
  });

  it('save dialog cancel and input-scope target deny write no file and record one action.denied', async () => {
    const inputDir = mkdtempSync(join(tmpdir(), 'p0b-a1-input-'));
    const h = await makeHarness({ inputRoots: [inputDir] });
    h.setDialogPath(undefined);
    const cancelled = await h.route({ title: 'Cancel', format: 'docx' }, 'r-cancel');
    expect(cancelled).toMatchObject({ status: 'denied', error: { code: 'EXPORT_PATH_CANCELED' } });
    expect(h.getDialogCalls()).toBe(1);
    let rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.denied')).toHaveLength(1);
    expect(rows.filter((r) => String(r.action).startsWith('action.')).map((r) => r.action).sort())
      .toEqual(['action.approved', 'action.ask', 'action.denied']);

    const inputFile = join(inputDir, 'existing.docx');
    writeFileSync(inputFile, 'OLD-INPUT');
    h.setDialogPath(inputFile);
    const denied = await h.route({ title: 'Input', format: 'docx' }, 'r-input');
    expect(denied).toMatchObject({ status: 'denied', error: { code: 'TARGET_DENIED' } });
    expect(readFileSync(inputFile, 'utf8')).toBe('OLD-INPUT');
    rows = await h.audit.query({});
    expect(rows.some((r) => r.action === 'action.denied' && r.ruleId === 'workspace.input-readonly')).toBe(true);
    expect(rows.filter((r) => r.action === 'action.denied')).toHaveLength(2);
    h.audit.close();
  });
});


describe('P0b total acceptance A2-A13', () => {
  it('P0b-A2 model tools have no propose bypass', () => {
    const pi = readFileSync(join(__dirname, '..', '..', '..', 'packages', 'agent-host', 'src', 'pi-runtime-tools.ts'), 'utf8');
    const registry = readFileSync(join(__dirname, '..', '..', '..', 'packages', 'agent-host', 'src', 'tool-registry.ts'), 'utf8');
    const sdk = readFileSync(join(__dirname, '..', '..', '..', 'packages', 'agent-host', 'src', 'pi-sdk-runtime.ts'), 'utf8');
    expect(pi).not.toContain('opts.propose');
    expect(pi).not.toContain('connectorRead');
    expect(registry).not.toContain('propose:');
    expect(sdk).not.toContain('proposeFromTool');
    expect(sdk).not.toContain('connectorReadFromTool');
  });

  it('P0b-A3 profile requireApproval and approval yaml', async () => {
    const h = await makeP0bHarness({ toolName: 'read', profileId: 'bid-writing' });
    const action = await h.normalizer.normalize({ requestId: 'r-a3', toolName: 'read', args: { path: join(h.dir, 'a.txt') } }, h.grant);
    expect(evaluatePolicy({ action, grant: h.grant, profilePolicy: { requireApproval: ['read'], timeoutMs: 300_000 }, platformReady: true }))
      .toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval', memoryEligible: null });
    const profile = await loadProfile(bidWritingAgentDir, { allowUnsigned: true });
    expect(Array.isArray(profile.security.approval.requireApproval)).toBe(true);
    expect(profile.security.approval.timeoutMs).toBeGreaterThan(0);
    expect(profile.security.roles.find((role) => role.name === 'admin')?.canApprove).toEqual(expect.arrayContaining(['write', 'high-risk']));
    expect(readFileSync(join(bidWritingAgentDir, 'security', 'approval.yaml'), 'utf8')).toContain('requireApproval:');
    h.audit.close();
  });

  it('P0b-A4 tender/document/knowledge policy assertions; P0b-A10 document/knowledge metadata without body', async () => {
    const h = await makeP0bHarness({ toolName: 'knowledge.fetch_document', profileId: 'knowledge-qa' });
    const action = await h.normalizer.normalize({ requestId: 'req-k', toolName: 'knowledge.fetch_document', args: { datasetId: 'ds', documentId: 'd1', fileName: 'a.pdf' } }, h.grant);
    expect(evaluatePolicy({ action, grant: h.grant, profilePolicy: { requireApproval: [], timeoutMs: 300_000 }, platformReady: true }))
      .toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    const knowledgeSearch = await h.normalizer.normalize({ requestId: 'req-ks', toolName: 'knowledge.search', args: { query: 'q' } }, h.grant);
    expect(evaluatePolicy({ action: knowledgeSearch, grant: h.grant, profilePolicy: { requireApproval: [], timeoutMs: 300_000 }, platformReady: true }))
      .toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    const doc = await h.normalizer.normalize({ requestId: 'req-d', toolName: 'document.read', args: { documents: [join(h.dir, 'a.pdf')] } }, h.grant);
    expect(evaluatePolicy({ action: doc, grant: h.grant, profilePolicy: { requireApproval: [], timeoutMs: 300_000 }, platformReady: true }))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
    const tenderNormalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors(TENDER_RADAR_TOOL_DECLARATIONS)),
      protectedRoots: [], probe: h.probe, trustedDirs: () => [],
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line,
      containsValue: () => false, recordPreviewDrop: () => {},
    });
    const tender = await tenderNormalizer.normalize({ requestId: 'req-t', toolName: 'tender.search', args: { keyword: 'x' } }, { ...h.grant, agentId: 'tender-radar', profileId: 'tender-radar' });
    expect(evaluatePolicy({ action: tender, grant: { ...h.grant, agentId: 'tender-radar', profileId: 'tender-radar' }, profilePolicy: { requireApproval: [], timeoutMs: 300_000 }, platformReady: true }))
      .toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    const external = (await import('@sparkii/agent-host')).actionResultToToolResult;
    const stripped = external({ requestId: 'r-tool', status: 'executed', decision: { decision: 'allow', ruleId: 'x', reason: 'ok' }, result: { ok: true, data: { text: 'secret body' }, images: [{ data: 'BASE64' }] } }, { supportsImages: false });
    expect(JSON.stringify(stripped)).not.toContain('BASE64');
    h.audit.close();
  });

  it('P0b-A5 workflow tool steps and broker.route whitelist', async () => {
    const root = join(__dirname, '..', '..', '..');
    const count = (src: string, needle: string) => src.split('\n').filter((l) => l.includes(needle) && !l.trimStart().startsWith('//')).length;
    const ipc = readFileSync(join(root, 'apps/desktop/electron/main/ipc.ts'), 'utf8');
    const workflow = readFileSync(join(root, 'apps/desktop/electron/main/workflow.ts'), 'utf8');
    const proposeContext = readFileSync(join(root, 'apps/desktop/electron/main/contract-review/propose-context.ts'), 'utf8');
    expect(count(ipc, 'broker.route(') + count(workflow, 'broker.route(') + count(proposeContext, 'broker.route(')).toBe(3);
    expect(count(workflow, 'broker.route(')).toBe(1);
    const routeAction = vi.fn(async (req: any) => ({ requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' }, result: { ok: true } }));
    const out = await runTool({} as any, {} as any, 'knowledge.search', { query: 'x' }, 's1', 'general', undefined, { taskId: 't1' }, { routeAction }, new Set(['knowledge.search']));
    expect(out).toMatchObject({ ok: true });
    expect(routeAction).toHaveBeenCalledTimes(1);
    const missingHook = await runTool({} as any, {} as any, 'knowledge.search', { query: 'x' }, 's1', 'general', undefined, { taskId: 't1' }, undefined, new Set(['knowledge.search']));
    expect(missingHook).toMatchObject({ ok: false, error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED' } });
    expect(routeAction).toHaveBeenCalledTimes(1);
  });

  it('P0b-A6 decideApproval never issues lease or executes', () => {
    const ipcSrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    const start = ipcSrc.indexOf("ipcMain.handle('sparkii:decideApproval'");
    const end = ipcSrc.indexOf('// 审计查询', start);
    const handler = ipcSrc.slice(start, end);
    expect(handler).not.toContain('showSaveDialog');
    expect(handler).not.toContain('updateApprovedPayload');
    expect(handler).not.toContain('capabilityGateway.issue');
    expect(handler).not.toContain('capabilityGateway.execute');
    expect(handler).not.toContain('rt.executor.execute');
    expect(handler).not.toContain('verifyContractExportWorkspaceTarget');
    expect(handler).toContain('rt.gate.decide');
    expect(handler).toContain('broker.decide');
  });

  it('P0b-A7 business requestExportReport full executor; P0b-A8 business-proposal audit matrix zero action.*', async () => {
    const h = await makeP0bHarness({ toolName: 'report.export', args: { title: '合同', format: 'docx' } });
    const out = join(h.dir, 'contract.docx');
    const actionPayload = { title: '合同', format: 'docx' };
    const action = await h.normalizer.normalize({ requestId: 'req-biz', toolName: 'report.export', args: actionPayload }, h.grant);
    const p1raw = createProposal({ requestId: 'random-uuid', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《合同》', payload: actionPayload, risk: 'write' as any, executionMode: 'proposal', auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null, presentation: { summary: '导出《合同》', details: ['章节'] } } as any, { profileId: h.profileId, sessionId: 's1', taskId: 't1' });
    const submitted = await h.gate.submit({ requestId: p1raw.requestId, toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《合同》', payload: actionPayload, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null, presentation: { summary: '导出《合同》', details: ['章节'] } } as any, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' });
    const approved = await h.gate.decide(submitted.id, { userId: 'u1', roles: ['admin'] } as any, true);
    const businessAction = buildBusinessAction(approved, h.grant);
    const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
    const state = { assertExecutable: (p: Proposal) => h.gate.isApprovedExecutable(p), completeExecution: (p: Proposal) => h.gate.completeApprovedExecution(p), failExecution: (p: Proposal, r: string) => h.gate.failApprovedExecution(p, r) };
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true, pathProbe: h.probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: h.dir, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {} as any, document: {} as any, knowledge: {} as any } as any);
    const bind = createExportBindSavePath({ auditMode: 'business-proposal', resolvePath: async () => out, authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace' }), pathProbe: h.probe, buildOldFileSummaryLines: async () => [], broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true });
    const result = await executor.executeApprovedExport({ proposal: approved, action: businessAction, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'business-proposal', audit, state, assertOwner: () => {}, bindSavePath: bind });
    expect(result.ok).toBe(true);
    expect(existsSync(out)).toBe(true);
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.some((r) => r.action === 'proposal.executed')).toBe(true);
    h.audit.close();
  });

  it('P0b-A9 undeclared tools are denied before normalization and execution', async () => {
    const audits: any[] = [];
    const normalize = vi.fn();
    const h = await makeP0bHarness({ toolName: 'tender.status', args: {} });
    const router = createRuntimeActionRouter({
      lifecycle: { assertActive: () => h.grant, assertCurrentAdmission: () => {} } as any,
      normalizer: { normalize, authorizeRead: normalize, authorizeTarget: normalize } as any,
      profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60000 }), platformReady: () => true,
      approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any, revalidate: async () => true,
      validateApproval: (a: any) => a, audit: { append: async (e: any) => { audits.push(e); } } as any,
      requestApproval: async () => ({ choice: 'once', proposalId: 'p1' }), execute: async () => ({ result: {} }),
      declaredToolsOf: () => new Set(['read', 'document.read', 'knowledge.search', 'report.export']),
    } as any);
    const res = await router.route({ requestId: 'r1', toolName: 'tender.status', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'denied', error: { code: 'TOOL_NOT_DECLARED' } });
    expect(normalize).not.toHaveBeenCalled();
    expect(audits).toHaveLength(1);
    h.audit.close();
  });

  it('P0b-A11 memory unified both platforms; P0b-A12 authorization/CAS/target/owner fail closed', async () => {
    const h = await makeP0bHarness({ toolName: 'memory_search', profileId: 'knowledge-qa', args: { query: 'q' } });
    const memAction = await h.normalizer.normalize({ requestId: 'req-mem', toolName: 'memory_search', args: { query: 'q' } }, h.grant);
    expect(evaluatePolicy({ action: memAction, grant: h.grant, profilePolicy: { requireApproval: [], timeoutMs: 300_000 }, platformReady: true }))
      .toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
    const gatewaySrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'security', 'memory-action-gateway.ts'), 'utf8');
    expect(gatewaySrc).not.toMatch(/\brt\./);
    const dir = mkdtempSync(join(tmpdir(), 'p0b-a12-e2e-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'ORIGINAL');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: { inspect: async () => ({ canonicalPath: out, isReparsePoint: false, linkCount: 1 }) } as any, authorizeTarget: async (t: string) => ({ kind: 'path', value: `${t}.changed`, scope: 'workspace' }), buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {} as any, document: {} as any, knowledge: {} as any } as any);
    const res = await executor.executeApprovedExport({ proposal: P1, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: true, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash } }) });
    expect(res).toMatchObject({ ok: false, error: { code: 'TARGET_CHANGED' } });
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
    h.audit.close();
  });

  it('P0b-A12 rejects mismatched authorization and owner revocation on real disk without writing', async () => {
    const h = await makeP0bHarness({ toolName: 'report.export', args: { title: 'T', format: 'docx' } });
    const out = join(h.dir, 'auth-out.docx');
    writeFileSync(out, 'ORIGINAL');
    const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: h.probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: h.dir, capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {} as any, document: {} as any, knowledge: {} as any } as any);
    const baseState = { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 };
    const bound = (authorization: any) => ({ ok: true as const, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization });
    const badAuth = await executor.executeApprovedExport({ proposal: P1, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'engine-action', audit, state: baseState as any, assertOwner: () => {}, bindSavePath: async () => bound({ approvedHighRisk: false, actionId: action.id, approvedPayloadHash: 'tampered' }) });
    expect(badAuth).toMatchObject({ ok: false, error: { code: 'AUTHORIZATION_INVALID' } });
    const revoked = await executor.executeApprovedExport({ proposal: P1, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'engine-action', audit, state: baseState as any, assertOwner: () => { throw new Error('runtime origin owner inactive'); }, bindSavePath: async () => bound({ approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash }) });
    expect(revoked).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked' });
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
    h.audit.close();
  });

  it('P0b-A13 legacy propose and connectorRead tool routing are removed', () => {
    const root = join(__dirname, '..', '..', '..');
    const files = [
      'packages/agent-host/src/pi-runtime-tools.ts',
      'packages/agent-host/src/pi-sdk-runtime.ts',
      'packages/agent-host/src/tool-registry.ts',
      'apps/desktop/electron/main/ipc.ts',
      'apps/desktop/electron/main/workflow.ts',
    ];
    for (const f of files) {
      const src = readFileSync(join(root, f), 'utf8');
      expect(src, f).not.toContain('opts.propose');
      expect(src, f).not.toContain('connectorReadFromTool');
    }
    const ipc = readFileSync(join(root, 'apps/desktop/electron/main/ipc.ts'), 'utf8');
    expect(ipc).not.toContain('bindProposalRequests');
    expect(ipc).not.toContain('P0B_UNIFIED_TOOLS');
    const workflow = readFileSync(join(root, 'apps/desktop/electron/main/workflow.ts'), 'utf8');
    expect(workflow).not.toMatch(/\bonProposal\(/);
    expect(existsSync(join(root, 'apps/desktop/electron/main/security/p0b-rollout.ts'))).toBe(false);
  });
});
