import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';

const grant = { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'contract-review', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60000 } as any;
function mk(declaredToolsOf?: (id: string) => ReadonlySet<string>) {
  const audits: any[] = [];
  const normalize = vi.fn(async () => { throw new Error('should not normalize'); });
  const r = createRuntimeActionRouter({
    lifecycle: { assertActive: () => grant, assertCurrentAdmission: () => {} } as any,
    normalizer: { normalize, authorizeRead: normalize, authorizeTarget: normalize } as any,
    profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60000 }) as any, platformReady: () => true,
    approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any,
    revalidate: async () => true, validateApproval: (a: any) => a,
    audit: { append: async (e: any) => { audits.push(e); } } as any,
    requestApproval: async () => ({ choice: 'once', proposalId: 'p1' }),
    execute: async () => ({ result: {} }), ...(declaredToolsOf ? { declaredToolsOf } : {}),
  });
  return { r, audits, normalize };
}

describe('P0b-A9 declared tools', () => {
  it('undeclared tools are denied before normalization and execution', async () => {
    const { r, audits, normalize } = mk(() => new Set(['read', 'document.read', 'knowledge.search', 'report.export']));
    const res = await r.route({ requestId: 'r1', toolName: 'write', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'denied', error: { code: 'TOOL_NOT_DECLARED' } });
    expect(res.decision.ruleId).toBe('profile.tool-not-declared');
    expect(normalize).not.toHaveBeenCalled();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'action.denied', resource: 'write', ruleId: 'profile.tool-not-declared', capability: 'unknown', scope: 'system' });
  });

  it('declaredToolsOf omitted keeps legacy compat and empty set fails closed', async () => {
    const { r: compat } = mk();
    await expect(compat.route({ requestId: 'r1', toolName: 'x', args: {} }, 's1')).resolves.toMatchObject({ status: 'denied', error: { code: 'ACTION_NORMALIZATION_FAILED' } });
    const { r: empty } = mk(() => new Set());
    await expect(empty.route({ requestId: 'r2', toolName: 'read', args: {} }, 's1')).resolves.toMatchObject({ status: 'denied', error: { code: 'TOOL_NOT_DECLARED' } });
  });

  it('production router passes declaredToolsOf including memory only when enabled', () => {
    const src = readFileSync(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    expect(src).toContain('declaredToolsOf:');
    expect(src).toMatch(/memory_remember['"],\s*['"]memory_search['"],\s*['"]memory_forget/);
    expect(src).toMatch(/declaredToolsOf:|declaredToolsOf\(/);
    expect(src).toContain('errorStore: { append:');
    expect(src).toContain('errorStore: { append: (event) => rt.errors.append');
  });
});
