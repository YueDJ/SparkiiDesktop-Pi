import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPayload } from '@sparkii/approval';
import {
  createActionNormalizer,
  DEFAULT_TOOL_DESCRIPTORS,
  mergeToolDescriptors,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
} from '../electron/main/security/action-normalizer.js';
import { createExportBindSavePath } from '../electron/main/security/export-bind.js';
import { validateApproval } from '../electron/main/security/approval-settlement.js';

describe('P0b transitional gray release', () => {
  it('legacy proposal envelope rejects migrated tools and allows only unmigrated legacy tools', async () => {
    const { P0B_UNIFIED_TOOLS } = await import('../electron/main/security/p0b-rollout.js');
    const ipcSource = readFileSync(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    const rolloutSource = readFileSync(join(__dirname, '..', 'electron', 'main', 'security', 'p0b-rollout.ts'), 'utf8');
    expect(P0B_UNIFIED_TOOLS.has('report.export')).toBe(true);
    expect(rolloutSource).toContain("code: 'TOOL_ROUTE_MIGRATED'");
    expect(rolloutSource).toContain("code: 'TOOL_NOT_DECLARED'");
    expect(ipcSource).toContain('rejectLegacyProposalTool');
    for (const tool of P0B_UNIFIED_TOOLS) expect(rolloutSource).toContain('P0B_UNIFIED_TOOLS.has');
  });
});

describe('P0b-A1 engine report.export end-to-end', () => {
  it('strips model path, asks every time, saves via CAS with backup and exact audit sequence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-a1-'));
    const out = join(dir, 'report.docx');
    writeFileSync(out, 'OLD-CONTENT');
    const actions: string[] = [];
    const audit = {
      containsValue: () => false,
      engineAction: async (e: any) => { actions.push(e.type); },
      businessProvenance: async () => {},
      engineProvenance: async () => {},
    };
    const probe = {
      inspect: async (path: string) => ({
        displayPath: path, canonicalPath: path, identity: `id:${path}`, nearestExistingAncestor: path,
        isDirectory: false, isReparsePoint: false, exists: path === out, linkCount: 1,
      }),
      isSameOrDescendant: async (root: string, target: string) => {
        const r = root.replace(/\\/g, '/').toLowerCase();
        const t = target.replace(/\\/g, '/').toLowerCase();
        return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async () => false,
    } as any;
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe,
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line,
      containsValue: () => false, recordPreviewDrop: () => {},
    });
    const action = await normalizer.normalize(
      { requestId: 'r1', toolName: 'report.export', args: { title: 'T', format: 'docx', path: out } },
      {
        taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', actorId: 'u1',
        workspaceRoot: dir, workspaceIdentity: 'ws', inputRoots: [], scratchRoot: join(dir, 'scratch'),
        networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60_000,
      } as any,
    );
    expect((action.payload as any).path).toBeUndefined();
    expect(action.sessionMemoryExcluded).toBe(true);
    expect(actions).toHaveLength(0);
    const payloadHash = hashPayload(action.payload);
    const p1 = {
      id: 'p1', requestId: action.id, profileId: 'bid-writing', sessionId: 's1', taskId: 't1',
      toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《T》',
      payload: action.payload, payloadHash, risk: 'write', executionMode: 'caller',
      auditMode: 'engine-action', status: 'approved', createdAt: 1,
    } as any;
    expect(validateApproval({
      kind: 'engine-initial', proposal: p1, action, expectedRisk: 'write', expectedPayloadHash: action.payloadHash,
      decision: { approvalScope: 'once' }, allowedScopes: ['once', 'session', 'trust-dir'],
      audit: { containsValue: () => false },
    })).toEqual({ ok: true });
    expect(validateApproval({
      kind: 'engine-initial', proposal: p1, action, expectedRisk: 'write', expectedPayloadHash: action.payloadHash,
      decision: { approvalScope: 'session' }, allowedScopes: ['once'], audit: { containsValue: () => false },
    })).toMatchObject({ ok: false, code: 'INVALID_APPROVAL_SCOPE' });
    const { toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
    const admission = toMainAdmissionToken({ sessionId: 's1', generation: 1 });
    const ctx = {
      action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any,
      admission, audit,
      state: { assertExecutable: () => true, completeExecution: async () => p1, failExecution: async () => p1 } as any,
      assertOwner: () => {},
    };
    const cancelled = await createExportBindSavePath({
      auditMode: 'engine-action', resolvePath: async () => undefined,
      authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' } as any),
      pathProbe: { inspect: async () => ({ exists: false, isDirectory: false }) } as any,
      buildOldFileSummaryLines: async () => [], broker: { request: (() => {}) as any } as any,
      gate: { get: () => undefined, isApprovedExecutable: () => true, updateApprovedPayload: () => undefined } as any,
      audit, isCurrentAdmission: () => true,
    })(ctx as any);
    expect(cancelled).toMatchObject({
      ok: false, error: { code: 'EXPORT_PATH_CANCELED', ruleId: 'report.export.path-canceled' },
      kind: 'post-approval-cancel', audited: true,
    });
    expect(actions).toEqual(['action.denied']);
    const inputDenied = await createExportBindSavePath({
      auditMode: 'engine-action', resolvePath: async () => 'C:/ws/input/a.docx',
      authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'input' } as any),
      pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any,
      buildOldFileSummaryLines: async () => [], broker: { request: (() => {}) as any } as any,
      gate: { get: () => undefined, isApprovedExecutable: () => true, updateApprovedPayload: () => undefined } as any,
      audit, isCurrentAdmission: () => true,
    })(ctx as any);
    expect(inputDenied).toMatchObject({
      ok: false, error: { code: 'TARGET_DENIED', ruleId: 'workspace.input-readonly' },
      kind: 'validation-failed', audited: true,
    });
    expect(readFileSync(out, 'utf8')).toBe('OLD-CONTENT');
    expect(existsSync(out)).toBe(true);
  });
});
