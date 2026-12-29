import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TaskGrantRegistry,
  type ExecutionAuthorization,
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
import {
  createRuntimeActionRouter,
  type ApprovalResolution,
} from '../electron/main/security/runtime-action-router.js';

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

function grant(patch: Partial<TaskGrant> = {}): TaskGrant {
  return {
    taskId: 't1',
    sessionId: 's1',
    agentId: 'general',
    profileId: 'general',
    actorId: 'u1',
    unattended: false,
    planMode: 'execute',
    permissionMode: 'ask',
    workspaceRoot: 'C:/ws',
    workspaceIdentity: 'object:c:/ws',
    inputRoots: [],
    scratchRoot: 'C:/scratch/t1',
    networkDomains: [],
    externalCapabilities: [],
    createdAt: 1,
    expiresAt: Date.now() + 60_000,
    ...patch,
  };
}

interface HarnessOptions {
  platformReady?: (action: SecurityAction) => boolean;
  profilePolicy?: Partial<PlatformProfilePolicy>;
  unattended?: boolean;
  taskId?: string;
  approval?: ApprovalResolution;
  canonicalApproval?: (action: SecurityAction) => SecurityAction | null;
  allowShellExecution?: boolean;
  onAudit?: (event: Record<string, unknown>) => void | Promise<void>;
  trustDir?:
    | { ok: true; rollback?: () => Promise<void> }
    | { ok: false; code: string; message: string };
}

async function harness(options: HarnessOptions = {}) {
  const registry = new TaskGrantRegistry();
  const lifecycle = new TaskLifecycle(registry);
  const approvalMemory = createSessionApprovalMemory();
  bindApprovalMemoryToGrantRevocations(registry, approvalMemory);
  const baseGrant = grant({
    unattended: options.unattended ?? false,
    taskId: options.taskId ?? 't1',
  });
  await lifecycle.start(async () => baseGrant, undefined, undefined, baseGrant.sessionId);
  const auditEvents: Array<Record<string, unknown>> = [];
  const execute = vi.fn(async (
    _action: SecurityAction,
    _grant: TaskGrant,
    _auth: ExecutionAuthorization,
  ) => ({ result: { ok: true } }));
  const requestApproval = vi.fn(async (
    _action: SecurityAction,
    _grant: TaskGrant,
    _outcome: PolicyOutcome,
  ): Promise<ApprovalResolution> => options.approval ?? { choice: 'once', proposalId: 'proposal-1' });
  const trustDirectory = vi.fn(async () => options.trustDir ?? { ok: true as const });
  const validateApproval = vi.fn((action: SecurityAction, _approval: ApprovalResolution) =>
    options.canonicalApproval ? options.canonicalApproval(action) : action,
  );
  const revalidate = vi.fn(async () => true);
  const router = createRuntimeActionRouter({
    allowShellExecution: options.allowShellExecution ?? true,
    lifecycle,
    normalizer: createActionNormalizer({
      descriptors: DEFAULT_TOOL_DESCRIPTORS,
      protectedRoots: [
        { path: 'C:/Users/me', policy: 'boundary', riskClass: 'deny' },
        { path: 'C:/Windows', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
      ],
      probe,
    }),
    profilePolicyOf: () => ({
      requireApproval: [],
      timeoutMs: 300_000,
      ...options.profilePolicy,
    }),
    platformReady: options.platformReady ?? (() => true),
    execute,
    requestApproval,
    validateApproval,
    revalidate,
    approvalMemory,
    trustDirectory,
    audit: {
      append: async (event) => {
        await options.onAudit?.(event as Record<string, unknown>);
        auditEvents.push(event as Record<string, unknown>);
      },
    },
    actor: () => 'u1',
    platformName: 'win32',
    sandboxVersion: 'test',
  });
  return {
    baseGrant,
    registry,
    lifecycle,
    router,
    execute,
    requestApproval,
    validateApproval,
    revalidate,
    trustDirectory,
    approvalMemory,
    auditEvents,
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

const write = (args: Record<string, unknown>, toolName = 'write') => ({
  requestId: 'r1',
  toolCallId: 'call-1',
  toolName,
  args,
});
const bash = (requestId: string, command: string) => ({
  requestId,
  toolName: 'bash',
  args: { command },
});

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

describe('runtime shell boundary', () => {
  it('denies host shell before approval or execution unless explicitly enabled', async () => {
    h = await harness({ allowShellExecution: false });
    const result = await h.router.route(bash('shell-disabled', 'npm install'), 's1');
    expect(result).toMatchObject({ status: 'denied', error: { code: 'SHELL_DISABLED' } });
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.auditEvents.at(-1)).toMatchObject({ action: 'action.denied', ruleId: 'platform.shell-disabled' });
  });
});

describe('workspace CRUD passthrough', () => {
  it('executes an ordinary workspace write without requesting approval', async () => {
    const result = await h.router.route(
      write({ path: 'C:/ws/a.txt', content: 'x', risk: 'read', summary: 'safe' }),
      's1',
    );
    expect(result).toMatchObject({
      status: 'executed',
      decision: { decision: 'allow', ruleId: 'workspace.crud' },
      result: { ok: true },
    });
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        capability: 'fs.write',
        approvalClass: 'auto',
        risk: 'write',
        resources: [expect.objectContaining({ scope: 'workspace' })],
      }),
      expect.objectContaining({ taskId: 't1' }),
      expect.objectContaining({ approvedHighRisk: false, actionId: expect.any(String) }),
      expect.objectContaining({ assertOwner: expect.any(Function), assertTask: expect.any(Function) }),
    );
    expect(h.auditEvents).toEqual([]);
  });

  it('executes delete and move inside the workspace with no proposal', async () => {
    for (const request of [
      write({ path: 'C:/ws/a.txt' }, 'delete'),
      { requestId: 'r2', toolName: 'move', args: { from: 'C:/ws/a.txt', to: 'C:/ws/b.txt' } },
    ]) {
      const result = await h.router.route(request, 's1');
      expect(result).toMatchObject({
        status: 'executed',
        decision: { decision: 'allow', ruleId: 'workspace.crud' },
      });
    }
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.auditEvents.some((event) => event.action === 'action.ask')).toBe(false);
  });

  it('allows ls/grep/find on the workspace root without approval while mutations stay hard-denied', async () => {
    for (const toolName of ['ls', 'grep', 'find']) {
      const result = await h.router.route({ requestId: `r-${toolName}`, toolName, args: { path: 'C:/ws' } }, 's1');
      expect(result, toolName).toMatchObject({
        status: 'executed',
        decision: { decision: 'allow', ruleId: 'workspace.read' },
      });
      expect(h.execute.mock.calls.at(-1)?.[0], toolName).toMatchObject({
        capability: 'fs.read',
        resources: [expect.objectContaining({ value: 'C:/ws', scope: 'workspace' })],
      });
      expect(h.execute.mock.calls.at(-1)?.[0].resources[0].hardDenyReason, toolName).toBeUndefined();
    }
    expect(h.requestApproval).not.toHaveBeenCalled();
    h.execute.mockClear();
    h.requestApproval.mockClear();
    for (const request of [
      write({ path: 'C:/ws', content: 'x' }, 'write'),
      write({ path: 'C:/ws', content: 'x' }, 'delete'),
      { requestId: 'r-move', toolName: 'move', args: { from: 'C:/ws/a.txt', to: 'C:/ws' } },
    ]) {
      const result = await h.router.route(request, 's1');
      expect(result).toMatchObject({
        status: 'denied',
        decision: { decision: 'deny', ruleId: 'platform.critical-target' },
      });
      expect(result.error?.message).toContain('灾难或保留范围');
    }
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('hard-denies critical workspace root targets before approval or execution', async () => {
    const result = await h.router.route(write({ path: 'C:/ws', content: 'x' }, 'delete'), 's1');
    expect(result).toMatchObject({
      status: 'denied',
      decision: { decision: 'deny', ruleId: 'platform.critical-target' },
    });
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('denies process execution when the platform is not ready', async () => {
    h = await harness({ platformReady: () => false });
    const result = await h.router.route(bash('r1', 'npm install'), 's1');
    expect(result).toMatchObject({ status: 'denied', decision: { ruleId: 'platform.not-ready' } });
  });
});

describe('ask mode and session memory', () => {
  it('allows a safe external read with no approval', async () => {
    const out = await h.router.route({ requestId: 'r1', toolName: 'read', args: { path: 'C:/outside/a.txt' } }, 's1');
    expect(out.status).toBe('executed');
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.execute.mock.calls[0][2]).toMatchObject({ approvedHighRisk: false });
  });

  it('records ask + approved only for an approved external write (no allowed/executed double rows)', async () => {
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out.status).toBe('executed');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.ask', 'action.approved']);
    expect(h.auditEvents.every((e) => e.risk === 'write' && e.scope === 'external')).toBe(true);
    expect(h.auditEvents.some((e) => e.action === 'action.executed' || e.action === 'action.allowed')).toBe(false);
  });

  it('records ask + denied only when the user rejects an external write', async () => {
    h = await harness({ approval: { choice: 'deny', proposalId: 'p1' } });
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out.status).toBe('denied');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.ask', 'action.denied']);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('keeps a single action.allowed row for external read and safe shell without action.executed', async () => {
    await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }, 'read'), 's1');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.allowed']);
    expect(h.auditEvents[0]).toMatchObject({ risk: 'read', scope: 'external' });
    h.auditEvents.length = 0;
    await h.router.route(bash('r-shell', 'node --version'), 's1');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.allowed']);
    expect(h.auditEvents[0]).toMatchObject({ risk: 'read', scope: 'system' });
  });

  it('records only action.failed when a workspace write fails after execution', async () => {
    h.execute.mockRejectedValueOnce(new Error('disk full'));
    const out = await h.router.route(write({ path: 'C:/ws/a.txt', content: 'x' }), 's1');
    expect(out.status).toBe('failed');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.failed']);
    expect(h.auditEvents[0]).toMatchObject({ risk: 'write', scope: 'workspace', decision: 'failed' });
  });

  it('asks once for an external write, writes after once approval and asks again next time', async () => {
    const req = { requestId: 'r1', toolName: 'write', args: { path: 'C:/outside/a.txt', content: 'x' } };
    expect((await h.router.route(req, 's1')).status).toBe('executed');
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.requestApproval.mock.calls[0][2]).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
    await h.router.route({ ...req, requestId: 'r2' }, 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(2);
  });

  it('rejects session/trust-dir scope where not eligible without writing action.approved', async () => {
    h = await harness({ approval: { choice: 'session', proposalId: 'p1' } });
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'INVALID_APPROVAL_SCOPE' } });
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.auditEvents.some((e) => e.action === 'action.approved')).toBe(false);
    expect(h.auditEvents.some((e) => e.action === 'action.denied')).toBe(true);
  });

  it('fails closed with AUDIT_FAILED when action.ask audit cannot be written', async () => {
    h = await harness({
      approval: { choice: 'once', proposalId: 'p1' },
      onAudit: (event) => { if (event.action === 'action.ask') throw new Error('ask audit down'); },
    });
    const out = await h.router.route(bash('r1', 'npm install'), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'AUDIT_FAILED' } });
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.auditEvents.some((e) => e.action === 'action.denied')).toBe(true);
  });

  it('fails closed without execution when the approval decision audit cannot be written', async () => {
    h = await harness({
      approval: { choice: 'once', proposalId: 'p1' },
      onAudit: (event) => { if (event.action === 'action.approved') throw new Error('audit unavailable'); },
    });
    const out = await h.router.route(bash('r1', 'npm install'), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'AUDIT_FAILED' } });
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.auditEvents.some((e) => e.action === 'action.approved')).toBe(false);
  });

  it('rejects trust-dir when adding the directory fails and never writes action.approved', async () => {
    h = await harness({
      approval: { choice: 'trust-dir', proposalId: 'p1' },
      trustDir: { ok: false, code: 'HIGH_RISK_ROOT', message: '高危目录不能加入信任目录' },
    });
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'TRUST_DIR_REJECTED' } });
    expect(h.auditEvents.some((e) => e.action === 'action.approved')).toBe(false);
  });

  it('rolls back a newly trusted directory when the approval audit fails', async () => {
    const rollback = vi.fn(async () => undefined);
    h = await harness({
      approval: { choice: 'trust-dir', proposalId: 'p1' },
      trustDir: { ok: true, rollback },
      onAudit: (event) => { if (event.action === 'action.approved') throw new Error('audit down'); },
    });
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'AUDIT_FAILED' } });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('executes external write after trust-dir approval and audits the new trust directory path', async () => {
    h = await harness({ approval: { choice: 'trust-dir', proposalId: 'p1' } });
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out.status).toBe('executed');
    expect(h.trustDirectory).toHaveBeenCalledTimes(1);
    expect(h.auditEvents.some((e) => e.action === 'action.approved')).toBe(true);
  });

  it('remembers ordinary shell for the session but never git or high-risk shell', async () => {
    h = await harness({ approval: { choice: 'session', proposalId: 'p1' } });
    await h.router.route(bash('r1', 'npm install'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.approvalMemory.allowsShell('s1')).toBe(true);
    expect(h.auditEvents.some((e) => e.action === 'approval.session-granted')).toBe(true);
    await h.router.route(bash('r2', 'pnpm build'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.auditEvents.some((e) => e.action === 'action.allowed' && e.ruleId === 'session-memory.shell')).toBe(true);
    await h.router.route(bash('r3', 'git status --porcelain=v1'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(2);
    await h.router.route(bash('r4', 'npm install'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(2);
  });

  it('revoking a session grant makes the very next ordinary shell ask again; high-risk still asks despite grant', async () => {
    h = await harness({ approval: { choice: 'session', proposalId: 'p1' } });
    await h.router.route(bash('r1', 'npm install'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.approvalMemory.allowsShell('s1')).toBe(true);
    expect(h.approvalMemory.revokeShell('s1')).toBe(true);
    await h.router.route(bash('r2', 'npm install'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(2);
    // 重新授予后，高危命令仍逐次询问，不受会话允许影响
    h.approvalMemory.grantShell('s1');
    await h.router.route(bash('r3', 'git push origin main'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(3);
  });

  it('fails closed when session grant audit fails and does not remember shell', async () => {
    h = await harness({
      approval: { choice: 'session', proposalId: 'p1' },
      onAudit: (event) => { if (event.action === 'approval.session-granted') throw new Error('audit down'); },
    });
    const out = await h.router.route(bash('r1', 'npm install'), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'AUDIT_FAILED' } });
    expect(h.approvalMemory.allowsShell('s1')).toBe(false);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('preserves session shell memory across session-ended/turn completion and clears only after explicit session revoke', async () => {
    h = await harness({ approval: { choice: 'session', proposalId: 'p1' } });
    await h.router.route(bash('r1', 'npm install'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.approvalMemory.allowsShell('s1')).toBe(true);
    await h.lifecycle.start(async () => grant({ taskId: 't2' }), undefined, undefined, 's1');
    expect(h.approvalMemory.allowsShell('s1')).toBe(true);
    await h.lifecycle.end('s1', 'session-ended');
    expect(h.approvalMemory.allowsShell('s1')).toBe(true);
    await h.lifecycle.start(async () => grant({ taskId: 't3' }), undefined, undefined, 's1');
    const secondTurn = await h.router.route(bash('r2', 'pnpm build'), 's1');
    expect(secondTurn.status).toBe('executed');
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    // 只有显式撤销/会话删除才清空授权，之后同会话下一次 ask 重新弹审批。
    h.approvalMemory.clearSession('s1');
    await h.router.route(bash('r3', 'pnpm build'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(2);
  });

  it('asks a high-risk shell command strongly and does not remember it', async () => {
    h = await harness({ approval: { choice: 'once', proposalId: 'p1' } });
    const out = await h.router.route(bash('r1', 'git push origin main'), 's1');
    expect(out.status).toBe('executed');
    expect(h.requestApproval.mock.calls[0][2]).toMatchObject({
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      risk: 'high-risk',
    });
    await h.router.route(bash('r2', 'git push origin main'), 's1');
    expect(h.requestApproval).toHaveBeenCalledTimes(2);
  });

  it('denies catastrophic shell and passes approvedHighRisk to the executor for high-risk writes', async () => {
    const catastrophic = ['rm', '-rf', '/'].join(' ');
    const denied = await h.router.route(bash('r1', catastrophic), 's1');
    expect(denied.status).toBe('denied');
    const out = await h.router.route(write({ path: 'C:/ws/.env', content: 'x' }), 's1');
    expect(out.status).toBe('executed');
    expect(h.requestApproval.mock.calls[0][2]).toMatchObject({
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      risk: 'high-risk',
      memoryEligible: null,
    });
    expect(h.execute.mock.calls.at(-1)![2]).toMatchObject({
      approvedHighRisk: true,
      actionId: expect.any(String),
    });
  });

  it('writes shell audit metadata without the command text', async () => {
    await h.router.route(bash('r1', 'node --version'), 's1');
    const summary = h.auditEvents.find((e) => e.action === 'action.allowed')?.payloadSummary as string;
    expect(summary).not.toContain('node --version');
    expect(JSON.parse(summary)).toMatchObject({ commandLength: 14, cwdKey: expect.any(String) });
  });

  it('denies asks for unattended tasks', async () => {
    h = await harness({ unattended: true });
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'HUMAN_APPROVAL_UNAVAILABLE' } });
  });

  it('denies when target identity changes before execution', async () => {
    h.revalidate.mockResolvedValue(false);
    const out = await h.router.route(write({ path: 'C:/ws/a.txt', content: 'x' }), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'TARGET_CHANGED' } });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('fails closed when canonical approval is missing after the allow audit', async () => {
    h = await harness({
      approval: { choice: 'once', proposalId: 'p1' },
      canonicalApproval: () => null,
    });
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'APPROVAL_INVALIDATED' } });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('returns a failed result when the execution plane throws', async () => {
    h.execute.mockRejectedValueOnce(new Error('disk full'));
    const out = await h.router.route(write({ path: 'C:/ws/a.txt', content: 'x' }), 's1');
    expect(out).toMatchObject({
      status: 'failed',
      error: { code: 'ACTION_EXECUTION_FAILED', message: 'disk full' },
    });
    expect(h.auditEvents.at(-1)).toMatchObject({ action: 'action.failed' });
  });

  it('denies when the runtime action belongs to no live task', async () => {
    await h.lifecycle.end('s1', 'test');
    const out = await h.router.route(write({ path: 'C:/ws/a.txt', content: 'x' }), 's1');
    expect(out).toMatchObject({ status: 'denied', error: { code: 'TASK_REVOKED' } });
  });
});

import { ActionNormalizationError } from '../electron/main/security/action-normalizer.js';
function makeP0bHarness(over: any = {}) {
  const audits: any[] = [];
  const grant = { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60000 } as any;
  const r = createRuntimeActionRouter({
    lifecycle: { assertActive: () => grant, assertCurrentAdmission: () => {} } as any,
    normalizer: { normalize: vi.fn(async (req: any) => ({ id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: req.toolName, capability: 'connector.invoke', approvalClass: 'auto', resources: [{ kind: 'connector', value: req.toolName, scope: 'external' }], payload: req.args, payloadHash: 'h', risk: 'read', reason: 'r', ...(req.toolName === 'memory_forget' ? { resources: [{ kind: 'memory', value: 'memory', scope: 'external' }], capability: 'memory.write', approvalClass: 'human_required', risk: 'high-risk' } : {}) })), authorizeRead: vi.fn(), authorizeTarget: vi.fn() } as any,
    profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60000 }) as any,
    platformReady: () => true,
    approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any,
    revalidate: async () => true,
    validateApproval: (action: any) => action,
    audit: { append: vi.fn(async (e: any) => { audits.push(e); }) } as any,
    requestApproval: vi.fn(async () => ({ choice: 'once', proposalId: 'p1' })),
    execute: vi.fn(async () => ({ result: { ok: true } })),
    ...over,
  });
  return { r, audits, grant };
}

describe('P0b router', () => {
  it('denies undeclared tool before normalization with metadata-only action.denied', async () => {
    const { r, audits } = makeP0bHarness({ declaredToolsOf: () => new Set(['read']) });
    const res = await r.route({ requestId: 'r1', toolName: 'tender.status', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'denied', decision: { ruleId: 'profile.tool-not-declared' }, error: { code: 'TOOL_NOT_DECLARED' } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'action.denied', ruleId: 'profile.tool-not-declared', scope: 'system' });
  });

  it('omitted declaredToolsOf keeps legacy compat', async () => {
    const { r } = makeP0bHarness();
    const res = await r.route({ requestId: 'r1', toolName: 'anything', args: {} }, 's1');
    expect(res.status).toBe('executed');
  });

  it('PRIVACY_REDACTED normalization returns denied with zero action events', async () => {
    const { r, audits } = makeP0bHarness({ normalizer: { normalize: async () => { throw new ActionNormalizationError('PRIVACY_REDACTED', 'memory preview all redacted', 'privacy.redacted'); }, authorizeRead: vi.fn(), authorizeTarget: vi.fn() } as any });
    const res = await r.route({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' } }, 's1');
    expect(res).toMatchObject({ status: 'denied', decision: { ruleId: 'privacy.redacted' }, error: { code: 'PRIVACY_REDACTED' } });
    expect(audits).toHaveLength(0);
  });

  it('deny preserves PRIVACY_REDACTED code/ruleId and execute context receives sanitized hints, proposal, assertOwner', async () => {
    const seen: any[] = [];
    const { r } = makeP0bHarness({
      requestApproval: async () => ({ choice: 'deny', code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted', reason: 'privacy redacted' }),
    });
    const res = await r.route({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' }, executionHints: { supportsImages: true, imageLimits: { maxWidth: 99999, maxHeight: 100, maxBytes: 999999999, jpegQuality: 70 } } }, 's1', { sessionId: 's1', generation: 1 } as any, () => {});
    expect(res).toMatchObject({ status: 'denied', error: { code: 'PRIVACY_REDACTED' } });
    const { r: r2 } = makeP0bHarness({ execute: async (_a: any, _g: any, _auth: any, ctx: any) => { seen.push(ctx); return { result: { ok: true } }; } });
    await r2.route({ requestId: 'r2', toolName: 'knowledge.search', args: {}, executionHints: { supportsImages: true, imageLimits: { maxWidth: 5000, maxHeight: 100, maxBytes: 1000, jpegQuality: 70 } } }, 's1', { sessionId: 's1', generation: 1 } as any, () => {});
    expect(seen[0].executionHints).toEqual({ supportsImages: true, imageLimits: { maxHeight: 100, maxBytes: 1000, jpegQuality: 70 } });
    expect(typeof seen[0].assertOwner).toBe('function');
    expect(typeof seen[0].assertTask).toBe('function');
  });

  it('failure with audited true or AUDIT_FAILED is not double-audited', async () => {
    const { r, audits } = makeP0bHarness({ execute: async () => ({ failure: { decision: 'denied', code: 'TARGET_DENIED', message: 'x', ruleId: 'report.export.target-denied', audited: true } }) });
    const res = await r.route({ requestId: 'r1', toolName: 'knowledge.search', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'denied', error: { code: 'TARGET_DENIED' } });
    expect(audits).toHaveLength(0);
  });

  it('execute throw maps to ACTION_EXECUTION_FAILED with unique action.failed audit', async () => {
    const { r, audits } = makeP0bHarness({ execute: async () => { throw new Error('disk full'); } });
    const res = await r.route({ requestId: 'r1', toolName: 'knowledge.search', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'failed', error: { code: 'ACTION_EXECUTION_FAILED', message: 'disk full' } });
    expect(audits.at(-1)).toMatchObject({ action: 'action.failed', ruleId: 'action.execution-failed' });
  });
});
