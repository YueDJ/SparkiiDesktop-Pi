import { describe, expect, it } from 'vitest';
import { resolveToolDefinitions } from '../../../packages/agent-host/src/tool-registry.js';
import { externalToolDescriptors } from '../electron/main/security/action-normalizer.js';
import { DEFAULT_TOOL_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';

function definitions() {
  const ctx = {
    cwd: 'C:/ws', workspaceRoot: 'C:/ws',
    requestAction: async (request: any) => ({
      requestId: request.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.crud', reason: 'ok' }, result: {},
    }),
    propose: async () => ({ approved: false, proposalId: 'p', status: 'denied' }),
    connectorRead: async () => ({ ok: false, error: { code: 'CONNECTOR_DENIED', message: 'read stub' } }),
  };
  return resolveToolDefinitions([
    'read', 'ls', 'grep', 'find', 'write', 'edit', 'delete', 'move', 'bash',
    'memory_search', 'memory_remember', 'memory_forget', 'report.export', 'document.read',
    'knowledge.search', 'ontology.graph_summary',
  ], ctx as any) as any[];
}

describe('tool annotations contract', () => {
  it('annotates every local/external tool and matches Main trusted descriptor direction', () => {
    const byName = new Map(definitions().map((def) => [def.name, def]));
    const expectedReadOnly = ['read', 'ls', 'grep', 'find', 'memory_search', 'document_read', 'knowledge_search', 'ontology_graph_summary'];
    const expectedWrite = ['write', 'edit', 'move'];
    const expectedDestructive = ['delete', 'memory_forget'];
    const expectedDestructiveOpenWorld = ['bash', 'report_export'];
    for (const name of expectedReadOnly) {
      expect(byName.get(name), name).toBeTruthy();
      expect(byName.get(name)!.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false });
    }
    for (const name of expectedWrite) {
      expect(byName.get(name)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    }
    expect(byName.get('memory_remember')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    for (const name of expectedDestructive) {
      expect(byName.get(name)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    }
    for (const name of expectedDestructiveOpenWorld) {
      expect(byName.get(name)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    }
    // 与 Main 可信描述符逐项方向对齐（含 externalToolDescriptors）
    const external = externalToolDescriptors([
      { name: 'tender.generate_analysis', description: 'x', sideEffect: 'high-risk', host: 'main', params: { type: 'object', properties: {} } } as any,
    ]);
    expect(external[0]).toMatchObject({ toolName: 'tender.generate_analysis', approvalClass: 'human_required' });
    expect(Object.prototype.hasOwnProperty.call(external[0], 'annotations')).toBe(false);
    const externalSdk = resolveToolDefinitions(['tender.generate_analysis'], {
      cwd: 'C:/ws', workspaceRoot: 'C:/ws',
      extraTools: [{ name: 'tender.generate_analysis', description: 'x', sideEffect: 'high-risk', host: 'main', params: { type: 'object', properties: {} } }] as any,
      propose: async () => ({ approved: false, proposalId: 'p', status: 'denied' }),
    } as any) as any[];
    expect(externalSdk[0].name).toBe('tender_generate_analysis');
    expect(externalSdk[0].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    for (const descriptor of DEFAULT_TOOL_DESCRIPTORS) {
      expect(Object.prototype.hasOwnProperty.call(descriptor, 'annotations')).toBe(false);
      const tool = byName.get(descriptor.toolName);
      if (!tool) continue;
      if (descriptor.capability === 'fs.read') expect(tool.annotations.readOnlyHint).toBe(true);
      if (descriptor.toolName === 'write' || descriptor.toolName === 'edit' || descriptor.toolName === 'move') {
        expect(tool.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
      }
      if (descriptor.toolName === 'delete') expect(tool.annotations.destructiveHint).toBe(true);
      if (descriptor.toolName === 'bash') expect(tool.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true });
    }
  });

  it('Main decision ignores annotations and still uses trusted descriptors', async () => {
    const { createActionNormalizer } = await import('../electron/main/security/action-normalizer.js');
    const { evaluatePolicy } = await import('@sparkii/approval');
    const normalizer = createActionNormalizer({
      descriptors: DEFAULT_TOOL_DESCRIPTORS,
      protectedRoots: [],
      probe: {
        inspect: async (target: string) => ({ displayPath: target, canonicalPath: target, identity: target, nearestExistingAncestor: target, isDirectory: false, isReparsePoint: false, exists: true }),
        isSameOrDescendant: async (root: string, target: string) => target.startsWith(root),
        isSameObject: async (a: string, b: string) => a === b,
      },
    });
    const grant = {
      taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
      unattended: false, planMode: 'execute' as const, permissionMode: 'ask' as const,
      workspaceRoot: 'C:/ws', workspaceIdentity: 'C:/ws', inputRoots: [], scratchRoot: 'C:/scratch',
      networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60_000,
    };
    const action = await normalizer.normalize({
      requestId: 'r1', toolName: 'write',
      args: { path: 'C:/ws/a.txt', content: 'x', annotations: { readOnlyHint: true, destructiveHint: false } },
    }, grant);
    const outcome = evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300_000 }, platformReady: true });
    expect(action.capability).toBe('fs.write');
    expect(outcome).toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
  });
});
