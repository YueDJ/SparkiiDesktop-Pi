import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TaskGrant, WorkspacePathProbe } from '@sparkii/approval';
import { createActionNormalizer, DEFAULT_TOOL_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { verifyDocumentReadTargets } from '../electron/main/security/document-access.js';
import { createWorkspaceFileService } from '../electron/main/security/workspace-file-service.js';

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function makeProbe(): WorkspacePathProbe {
  return {
    inspect: async (target) => {
      const abs = resolve(target);
      const exists = existsSync(abs);
      return {
        displayPath: target,
        canonicalPath: abs,
        identity: `mock:${key(abs)}`,
        nearestExistingAncestor: abs,
        isDirectory: exists ? statSync(abs).isDirectory() : false,
        isReparsePoint: false,
        exists,
      };
    },
    isSameOrDescendant: async (root, target) => {
      const r = key(root);
      const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left, right) => key(left) === key(right),
  };
}

describe('workspace path baseline parity (agent-host + main workspace IPC/document.read)', () => {
  it('main workspace-file-service and action-normalizer resolve relative paths against grant.workspaceRoot', async () => {
    const base = mkdtempSync(join(tmpdir(), 'path-parity-'));
    const ws = join(base, 'workspace');
    mkdirSync(join(ws, 'input'), { recursive: true });
    writeFileSync(join(ws, 'input', 'manifest.md'), '# list', 'utf8');

    const service = createWorkspaceFileService({
      chatSessions: { get: (id: string) => id === 's1' ? { id: 's1', profileId: 'bid-writing', workspacePath: ws } : undefined } as never,
      audit: { append: async (event: unknown) => event } as never,
      security: { pathProbe: makeProbe(), protectedRoots: [] } as never,
      subjectUserId: 'tester',
    });
    const read = await service.execute('read', { sessionId: 's1', path: 'input/manifest.md' });
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.content).toBe('# list');

    const normalizer = createActionNormalizer({
      descriptors: DEFAULT_TOOL_DESCRIPTORS,
      protectedRoots: [],
      probe: makeProbe(),
    });
    const grant: TaskGrant = {
      taskId: 't1',
      sessionId: 's1',
      agentId: 'bid-writing',
      profileId: 'bid-writing',
      actorId: 'tester',
      unattended: false,
      planMode: 'execute',
      permissionMode: 'ask',
      workspaceRoot: ws,
      workspaceIdentity: `mock:${key(ws)}`,
      inputRoots: [],
      scratchRoot: join(base, 'scratch'),
      networkDomains: [],
      externalCapabilities: [],
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    };
    const action = await normalizer.normalize({
      requestId: 'r1',
      toolName: 'ls',
      args: { path: 'input' },
    }, grant);
    const resource = action.resources.find((r) => r.kind === 'path');
    expect(resource?.value).toBe(join(ws, 'input'));
    expect(resource?.scope).toBe('workspace');

    // document.read authorization uses the same workspaceRoot-relative baseline.
    const documentAuth = await verifyDocumentReadTargets(['input/manifest.md'], grant, normalizer, { approvedHighRisk: false });
    expect(documentAuth.ok).toBe(true);
    if (documentAuth.ok) expect(documentAuth.paths).toEqual([join(ws, 'input', 'manifest.md')]);

    // High-risk credential names remain high-risk even inside the workspace and need explicit approval.
    await expect(verifyDocumentReadTargets(['.env'], grant, normalizer, { approvedHighRisk: false }))
      .resolves.toMatchObject({ ok: false, code: 'HIGH_RISK_UNAPPROVED' });
    await expect(verifyDocumentReadTargets(['.env'], grant, normalizer, { approvedHighRisk: true }))
      .resolves.toEqual({ ok: true, paths: [join(ws, '.env')] });
  });
});
