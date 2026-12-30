import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TaskGrantRegistry,
  type PlatformProfilePolicy,
  type PolicyOutcome,
  type SecurityAction,
  type TaskGrant,
  type WorkspacePathProbe,
} from '@sparkii/approval';
import {
  DEFAULT_TOOL_DESCRIPTORS,
  createActionNormalizer,
} from '../electron/main/security/action-normalizer.js';
import {
  bindApprovalMemoryToGrantRevocations,
  createSessionApprovalMemory,
} from '../electron/main/security/approval-memory.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { createHostShellAdapter } from '../electron/main/security/host-shell.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

const probe: WorkspacePathProbe = {
  inspect: async (target) => ({
    displayPath: target,
    canonicalPath: target,
    identity: `object:${key(target)}`,
    nearestExistingAncestor: target,
    isDirectory: true,
    isReparsePoint: false,
    exists: true,
  }),
  isSameOrDescendant: async (root, target) => {
    const r = key(root);
    const t = key(target);
    return t === r || t.startsWith(`${r}/`);
  },
  isSameObject: async (left, right) => key(left) === key(right),
};

function grant(): TaskGrant {
  return {
    taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
    unattended: false, planMode: 'execute', permissionMode: 'ask',
    workspaceRoot: 'C:/ws', workspaceIdentity: 'object:c:/ws',
    inputRoots: [], scratchRoot: 'C:/scratch/t1', networkDomains: [], externalCapabilities: [],
    createdAt: 1, expiresAt: Date.now() + 60_000,
  };
}

describe('dynamic host shell readiness (B6)', () => {
  it('canRun/probe re-evaluate filesystem existence and the same router flips from SHELL_DISABLED to success', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-shell-ready-'));
    dirs.push(root);
    const bashPath = join(root, 'portable-git', 'bin', 'bash.exe');
    const helperPath = join(root, 'windows-sandbox', 'HostShellRunner.exe');
    const adapter = createHostShellAdapter({ bashPath, helperPath, platform: 'win32' });
    expect(adapter.canRun()).toBe(false);
    await expect(adapter.probe()).resolves.toMatchObject({ status: 'unavailable' });

    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const approvalMemory = createSessionApprovalMemory();
    bindApprovalMemoryToGrantRevocations(registry, approvalMemory);
    const baseGrant = grant();
    await lifecycle.start(async () => baseGrant, undefined, undefined, baseGrant.sessionId);
    const auditEvents: Array<Record<string, unknown>> = [];
    const execute = vi.fn(async () => ({ result: { ok: true } }));
    const requestApproval = vi.fn(async (): Promise<{ choice: 'once'; proposalId: string }> => ({ choice: 'once', proposalId: 'p1' }));
    const profilePolicy: PlatformProfilePolicy = { requireApproval: [], timeoutMs: 60_000 };
    const router = createRuntimeActionRouter({
      lifecycle,
      normalizer: createActionNormalizer({
        descriptors: DEFAULT_TOOL_DESCRIPTORS,
        protectedRoots: [],
        probe,
      }),
      profilePolicyOf: () => profilePolicy,
      platformReady: (action) => action.capability === 'process.exec' ? adapter.canRun() : true,
      allowShellExecution: () => adapter.canRun(),
      approvalMemory,
      proposalOfApproval: () => undefined,
      validateApproval: (action: SecurityAction) => action,
      requestApproval: requestApproval as unknown as (a: SecurityAction, g: TaskGrant, o: PolicyOutcome) => Promise<{ choice: 'once'; proposalId: string }>,
      revalidate: async () => true,
      execute: execute as never,
      audit: { append: async (event) => { auditEvents.push(event as Record<string, unknown>); return {}; } },
      actor: () => 'tester',
      platformName: 'win32',
    });
    const request = { requestId: 'r0', toolName: 'bash', args: { command: 'node --version' } };
    const denied = await router.route(request as never, baseGrant.sessionId);
    expect(denied).toMatchObject({ status: 'denied', error: { code: 'SHELL_DISABLED' } });
    expect(execute).not.toHaveBeenCalled();
    expect(auditEvents).toContainEqual(expect.objectContaining({ action: 'action.denied', ruleId: 'platform.shell-disabled' }));

    mkdirSync(join(root, 'portable-git', 'bin'), { recursive: true });
    mkdirSync(join(root, 'windows-sandbox'), { recursive: true });
    writeFileSync(bashPath, 'stub');
    writeFileSync(helperPath, 'stub');
    expect(adapter.canRun()).toBe(true);
    await expect(adapter.probe()).resolves.toMatchObject({ status: 'available' });

    const allowed = await router.route({ ...request, requestId: 'r1' } as never, baseGrant.sessionId);
    expect(allowed).toMatchObject({
      status: 'executed',
      decision: { decision: 'allow', ruleId: 'shell.safe-command' },
      result: { ok: true },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
