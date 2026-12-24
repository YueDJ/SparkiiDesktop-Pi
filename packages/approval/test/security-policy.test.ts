import { describe, expect, it } from 'vitest';
import {
  evaluatePolicy,
  type PlatformProfilePolicy,
  type PolicyInput,
  type SecurityAction,
  type TaskGrant,
} from '../src/security/index.js';

const now = 1_000;

const grant: TaskGrant = {
  taskId: 't1',
  sessionId: 's1',
  agentId: 'general',
  profileId: 'general',
  actorId: 'u1',
  unattended: false,
  planMode: 'execute',
  permissionMode: 'ask',
  workspaceRoot: 'C:/ws',
  workspaceIdentity: 'dir:1',
  inputRoots: [],
  scratchRoot: 'C:/scratch/t1',
  networkDomains: [],
  externalCapabilities: [],
  createdAt: 1,
  expiresAt: 2_000,
};

const workspaceWrite: SecurityAction = {
  id: 'a1',
  subjectId: 'u1',
  taskId: 't1',
  sessionId: 's1',
  agentId: 'general',
  profileId: 'general',
  toolName: 'write',
  capability: 'fs.write',
  approvalClass: 'auto',
  resources: [
    {
      kind: 'path',
      value: 'C:/ws/a.txt',
      identity: 'file:1',
      scope: 'workspace',
    },
  ],
  payload: { content: 'x' },
  payloadHash: 'h',
  risk: 'write',
  reason: '工作区内文件修改',
};

const shellAction = (patch: Partial<SecurityAction> = {}): SecurityAction => ({
  ...workspaceWrite,
  toolName: 'bash',
  capability: 'process.exec',
  approvalClass: 'shell',
  resources: [{
    kind: 'process',
    value: 'bash',
    identity: 'host',
    scope: 'workspace',
  }],
  ...patch,
});

const profilePolicy: PlatformProfilePolicy = {
  defaultPermissionMode: 'ask',
  allowedPermissionModes: ['ask'],
  requireApproval: [],
  timeoutMs: 300_000,
};

const externalWrite = (patch: Partial<SecurityAction> = {}): SecurityAction => ({
  ...workspaceWrite,
  resources: [{ kind: 'path', value: 'C:/outside/a.txt', identity: 'file:2', scope: 'external' }],
  ...patch,
});
const externalRead: SecurityAction = {
  ...workspaceWrite,
  toolName: 'read',
  capability: 'fs.read',
  risk: 'read',
  resources: [{ kind: 'path', value: 'C:/outside/a.txt', identity: 'file:2', scope: 'external' }],
};
const highRiskWrite: SecurityAction = {
  ...workspaceWrite,
  risk: 'high-risk',
  resources: [{
    kind: 'path',
    value: 'C:/ws/.env',
    identity: 'file:env',
    scope: 'workspace',
    highRiskReason: 'credentials',
  }],
};
const trustedWrite: SecurityAction = {
  ...workspaceWrite,
  resources: [{ kind: 'path', value: 'C:/trusted/a.txt', identity: 'file:t', scope: 'trusted' }],
};

function evaluate(patch: Partial<PolicyInput> = {}) {
  return evaluatePolicy({
    action: workspaceWrite,
    grant,
    profilePolicy,
    platformReady: true,
    now,
    ...patch,
  });
}

describe('evaluatePolicy', () => {
  it('allows workspace CRUD in both modes before requireApproval', () => {
    expect(evaluate()).toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
    expect(evaluate({
      grant: { ...grant, permissionMode: 'auto_review' },
    })).toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
  });

  it('allows scratch CRUD and bound input reads', () => {
    expect(evaluate({
      action: {
        ...workspaceWrite,
        resources: [{
          kind: 'path',
          value: 'C:/scratch/t1/tmp.txt',
          identity: 'file:tmp',
          scope: 'scratch',
        }],
      },
    })).toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
    expect(evaluate({
      action: {
        ...workspaceWrite,
        capability: 'fs.read',
        risk: 'read',
        resources: [{
          kind: 'path',
          value: 'C:/input/a.pdf',
          identity: 'file:input',
          scope: 'input',
        }],
      },
    })).toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
  });

  it('allows external reads with no ask, asks once for external writes and never denies them', () => {
    expect(evaluate({ action: externalRead }))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });
    expect(evaluate({ action: externalWrite() })).toMatchObject({
      decision: 'ask',
      ruleId: 'platform.external-write',
      memoryEligible: null,
    });
  });

  it('asks high-risk confirm for credential/config targets inside workspace and skips every memory exemption', () => {
    expect(evaluate({ action: highRiskWrite })).toMatchObject({
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      risk: 'high-risk',
      memoryEligible: null,
    });
    expect(evaluate({
      action: {
        ...highRiskWrite,
        resources: [{ ...highRiskWrite.resources[0], scope: 'trusted' }],
      },
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
  });

  it('allows trusted dir CRUD and keeps plan mode read-only before allow', () => {
    expect(evaluate({ action: trustedWrite }))
      .toMatchObject({ decision: 'allow', ruleId: 'trusted.crud' });
    expect(evaluate({ action: trustedWrite, grant: { ...grant, planMode: 'plan' } }))
      .toMatchObject({ decision: 'deny', ruleId: 'plan-mode.read-only' });
    expect(evaluate({ action: externalWrite(), grant: { ...grant, planMode: 'plan' } }))
      .toMatchObject({ decision: 'deny', ruleId: 'plan-mode.read-only' });
  });

  it('allows safe shell, asks ordinary shell with session-shell memory and asks high-risk shell strongly', () => {
    expect(evaluate({
      action: shellAction({ shellSafety: { tier: 'allow', reason: 'safe', sessionEligible: false } }),
    })).toMatchObject({ decision: 'allow', ruleId: 'shell.safe-command' });
    expect(evaluate({
      action: shellAction({ shellSafety: { tier: 'ask', reason: 'normal', sessionEligible: true } }),
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.base-ask', memoryEligible: 'session-shell' });
    expect(evaluate({
      action: shellAction({
        risk: 'high-risk',
        shellSafety: { tier: 'high-risk', reason: 'git', sessionEligible: false },
      }),
    })).toMatchObject({
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      risk: 'high-risk',
      memoryEligible: null,
    });
    expect(evaluate({
      action: shellAction({
        shellSafety: { tier: 'ask', reason: 'git', sessionEligible: false },
      }),
    })).toMatchObject({ decision: 'ask', memoryEligible: null });
  });

  it('hard-denies alias trust anchors and critical targets even in trusted scopes', () => {
    expect(evaluate({
      action: {
        ...workspaceWrite,
        resources: [{
          ...workspaceWrite.resources[0],
          scope: 'critical',
          hardDenyReason: 'alias',
          trustAnchor: true,
        }],
      },
    })).toMatchObject({ decision: 'deny', ruleId: 'platform.trust-anchor' });
    expect(evaluate({
      action: {
        ...workspaceWrite,
        resources: [{
          ...workspaceWrite.resources[0],
          scope: 'critical',
          hardDenyReason: 'reserved',
        }],
      },
    })).toMatchObject({ decision: 'deny', ruleId: 'platform.critical-target' });
  });

  it('keeps shell as base ask and never uses autoApprove as allow', () => {
    expect(evaluate({
      action: shellAction(),
      grant: { ...grant, permissionMode: 'auto_review' },
      profilePolicy: { ...profilePolicy, autoApprove: ['process.exec'] },
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.base-ask' });
    expect(evaluate({
      action: shellAction(),
      profilePolicy: { ...profilePolicy, autoApprove: ['process.exec'] },
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.base-ask' });
  });

  it('keeps external writes on the human approval path in both modes', () => {
    const exportAction: SecurityAction = {
      ...workspaceWrite,
      toolName: 'report.export',
      approvalClass: 'human_required',
      resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
      externalEffect: 'connector',
    };
    expect(evaluate({
      action: exportAction,
      grant: { ...grant, permissionMode: 'auto_review' },
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.human-required' });
  });

  it('hard-denies critical targets and derived hard deny rules', () => {
    expect(evaluate({
      action: {
        ...workspaceWrite,
        resources: [{ kind: 'path', value: 'C:/', identity: 'dir:root', scope: 'critical' }],
      },
    })).toMatchObject({ decision: 'deny', ruleId: 'platform.critical-target' });
    expect(evaluate({
      action: shellAction({ hardDenyRule: 'platform.catastrophic-target' }),
      grant: { ...grant, permissionMode: 'auto_review' },
    })).toMatchObject({
      decision: 'deny',
      ruleId: 'platform.catastrophic-target',
    });
  });

  it('applies requireApproval only on top of a base allow and never on already-ask/high-risk', () => {
    expect(evaluate({
      action: workspaceWrite,
      profilePolicy: { ...profilePolicy, requireApproval: ['fs.write'] },
    })).toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval', memoryEligible: null });
    expect(evaluate({
      action: externalWrite(),
      profilePolicy: { ...profilePolicy, requireApproval: ['fs.write'] },
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
    expect(evaluate({
      action: highRiskWrite,
      profilePolicy: { ...profilePolicy, requireApproval: ['fs.write'] },
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
  });

  it('denies input writes and unbound capabilities', () => {
    expect(evaluate({
      action: {
        ...workspaceWrite,
        resources: [{ ...workspaceWrite.resources[0], scope: 'input' }],
      },
    })).toMatchObject({ decision: 'deny', ruleId: 'workspace.input-readonly' });
    expect(evaluate({
      action: {
        ...workspaceWrite,
        capability: 'connector.invoke',
        approvalClass: 'auto',
        resources: [],
      },
    })).toMatchObject({ decision: 'deny', ruleId: 'platform.capability-not-granted' });
  });

  it('evaluates mixed-scope move resources per resource (workspace→external, workspace→trusted, trusted→external)', () => {
    const ws = {
      kind: 'path' as const,
      value: 'C:/ws/a.txt',
      identity: 'f:ws',
      scope: 'workspace' as const,
    };
    const trusted = {
      kind: 'path' as const,
      value: 'C:/trusted/a.txt',
      identity: 'f:t',
      scope: 'trusted' as const,
    };
    const external = {
      kind: 'path' as const,
      value: 'C:/outside/a.txt',
      identity: 'f:o',
      scope: 'external' as const,
    };
    const move = (resources: typeof ws[]) => evaluate({
      action: { ...workspaceWrite, toolName: 'move', resources },
    });
    expect(move([ws, external]))
      .toMatchObject({ decision: 'ask', ruleId: 'platform.external-write', memoryEligible: null });
    expect(move([trusted, external]))
      .toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
    expect(move([ws, trusted]))
      .toMatchObject({ decision: 'allow', ruleId: 'trusted.crud' });
    expect(move([ws, { ...ws, scope: 'input' }]))
      .toMatchObject({ decision: 'deny', ruleId: 'workspace.input-readonly' });
  });

  it('allows mixed-scope path reads as long as no write/input/high-risk rule blocks them', () => {
    const readMove = evaluate({
      action: {
        ...workspaceWrite,
        toolName: 'read',
        capability: 'fs.read',
        risk: 'read',
        resources: [
          { kind: 'path', value: 'C:/ws/a.txt', identity: 'f:ws', scope: 'workspace' },
          { kind: 'path', value: 'C:/outside/b.txt', identity: 'f:out', scope: 'external' },
        ],
      },
    });
    expect(readMove).toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });
  });

  it('asks high-risk confirm for a high-risk shell tier even when action risk is write', () => {
    expect(evaluate({
      action: shellAction({
        risk: 'write',
        shellSafety: { tier: 'high-risk', reason: 'rm -r -f src', sessionEligible: false },
      }),
    })).toMatchObject({
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      risk: 'high-risk',
      memoryEligible: null,
    });
  });

  it('denies a shellSafety deny tier even without a hardDenyRule', () => {
    expect(evaluate({
      action: shellAction({
        shellSafety: { tier: 'deny', reason: '灾难命令', sessionEligible: false },
      }),
    })).toMatchObject({ decision: 'deny', ruleId: 'platform.catastrophic-target' });
  });

  it('asks high-risk confirm for high-risk path reads', () => {
    expect(evaluate({
      action: {
        ...externalRead,
        resources: [{
          kind: 'path',
          value: 'C:/ws/.env',
          identity: 'file:env',
          scope: 'workspace',
          highRiskReason: 'credentials',
        }],
      },
    })).toMatchObject({
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      risk: 'high-risk',
      memoryEligible: null,
    });
  });

  it('allows external reads in plan mode and keeps Phase A report.export fs.write path behavior explicit', () => {
    expect(evaluate({ action: externalRead, grant: { ...grant, planMode: 'plan' } }))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });
    const exportPath: SecurityAction = {
      ...workspaceWrite,
      toolName: 'report.export',
      approvalClass: 'human_required',
    };
    expect(evaluate({ action: exportPath }))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
    expect(evaluate({
      action: {
        ...exportPath,
        resources: [{
          ...workspaceWrite.resources[0],
          value: 'C:/outside/report.docx',
          scope: 'external',
        }],
      },
    })).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
  });

  it('reports the shell reason and risk for high-risk shell commands even with legacy highRiskDoubleConfirm:false', () => {
    const out = evaluate({
      action: shellAction({
        risk: 'high-risk',
        shellSafety: { tier: 'high-risk', reason: 'Git 远端写操作需要高危确认', sessionEligible: false },
      }),
      profilePolicy: {
        ...profilePolicy,
        requireApproval: [],
        timeoutMs: 300_000,
        highRiskDoubleConfirm: false,
      },
    });
    expect(out).toMatchObject({
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      risk: 'high-risk',
      memoryEligible: null,
    });
    expect(out.reason).toBe('Git 远端写操作需要高危确认');
  });

  it('denies an action that does not belong to the granted principal or task', () => {
    expect(evaluate({ action: { ...workspaceWrite, taskId: 'other' } }))
      .toMatchObject({ decision: 'deny', ruleId: 'task-grant.identity' });
    expect(evaluate({ action: { ...workspaceWrite, agentId: 'other' } }))
      .toMatchObject({ decision: 'deny', ruleId: 'task-grant.identity' });
    expect(evaluate({ action: { ...workspaceWrite, subjectId: 'attacker' } }))
      .toMatchObject({ decision: 'deny', ruleId: 'task-grant.identity' });
  });

  it('denies expired grants and an unavailable platform', () => {
    expect(evaluate({ now: 2_001 })).toMatchObject({
      decision: 'deny',
      ruleId: 'task-grant.expired',
    });
    expect(evaluate({ platformReady: false })).toMatchObject({
      decision: 'deny',
      ruleId: 'platform.not-ready',
    });
  });

  it('restricts plan mode to reads without touching permission mode', () => {
    expect(evaluate({
      grant: { ...grant, planMode: 'plan', permissionMode: 'auto_review' },
    })).toMatchObject({ decision: 'deny', ruleId: 'plan-mode.read-only' });
    expect(evaluate({
      action: {
        ...workspaceWrite,
        capability: 'fs.read',
        approvalClass: 'auto',
        risk: 'read',
      },
      grant: { ...grant, planMode: 'plan' },
    }).decision).toBe('allow');
  });

  it('asks for profile-required capabilities on top of allow', () => {
    expect(evaluate({
      action: {
        ...workspaceWrite,
        capability: 'fs.read',
        approvalClass: 'auto',
        risk: 'read',
        resources: [{ kind: 'path', value: 'C:/outside/x.txt', identity: 'f', scope: 'external' }],
      },
      profilePolicy: { ...profilePolicy, requireApproval: ['fs.read'] },
    })).toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval' });
  });

  // N6 compatibility lock: an explicit task-grant connector capability still reports task-grant;
  // production createTaskGrant keeps externalCapabilities empty so normal reads use platform.connector-read.
  it('allows a connector call that the task grant already binds', () => {
    expect(evaluate({
      action: {
        ...workspaceWrite,
        capability: 'connector.invoke',
        approvalClass: 'auto',
        resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
        externalEffect: 'connector',
      },
      grant: { ...grant, externalCapabilities: ['report.export'] },
      profilePolicy: { ...profilePolicy, requireApproval: [] },
    })).toMatchObject({ decision: 'allow', ruleId: 'task-grant' });
  });
});

describe('P0b policy rules', () => {
  const p0bGrant: TaskGrant = { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999 };
  const baseAction = (over: Partial<SecurityAction>): SecurityAction => ({ id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'x', capability: 'connector.invoke', approvalClass: 'auto', resources: [], payload: {}, payloadHash: 'h', risk: 'read', reason: 'r', ...over });
  const evalPolicy = (action: SecurityAction, over: Partial<PolicyInput> = {}) => evaluatePolicy({ action, grant: p0bGrant, profilePolicy: {}, platformReady: true, ...over });

  it('allows connector reads and denies empty resources; human_required asks with session-tool except sessionMemoryExcluded', () => {
    const read = baseAction({ resources: [{ kind: 'connector', value: 'knowledge.search', scope: 'external' }] });
    expect(evalPolicy(read)).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    expect(evalPolicy(baseAction({ resources: [] }))).toMatchObject({ decision: 'deny', ruleId: 'platform.capability-not-granted' });
    const write = baseAction({ toolName: 'tender.status', approvalClass: 'human_required', risk: 'write', resources: [{ kind: 'connector-target', value: 'connector-target:T-1', scope: 'plugin' }] });
    expect(evalPolicy(write)).toMatchObject({ decision: 'ask', ruleId: 'platform.human-required', memoryEligible: 'session-tool' });
    const exportAction = baseAction({ toolName: 'report.export', approvalClass: 'human_required', risk: 'write', sessionMemoryExcluded: true, resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }] });
    expect(evalPolicy(exportAction)).toMatchObject({ decision: 'ask', ruleId: 'platform.human-required', memoryEligible: null });
  });

  it('allows trusted memory only with non-empty memory resources and high-risk asks without memory', () => {
    const resource = [{ kind: 'memory' as const, value: 'memory', scope: 'external' as const }];
    expect(evalPolicy(baseAction({ capability: 'memory.read', risk: 'read', resources: resource }))).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
    expect(evalPolicy(baseAction({ capability: 'memory.write', risk: 'write', resources: resource }))).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
    expect(evalPolicy(baseAction({ capability: 'memory.read', risk: 'read', resources: [] }))).toMatchObject({ decision: 'deny', ruleId: 'platform.capability-not-granted' });
    expect(evalPolicy(baseAction({ capability: 'memory.write', toolName: 'memory_forget', approvalClass: 'human_required', risk: 'high-risk', resources: resource }))).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null });
  });

  it('requireApproval tightens only allow rules and skips noopReason', () => {
    const read = baseAction({ capability: 'fs.read', approvalClass: 'auto', risk: 'read', toolName: 'read', resources: [{ kind: 'path', value: 'C:/ws/a.txt', scope: 'workspace' }] });
    expect(evalPolicy(read, { profilePolicy: { requireApproval: ['read'] } })).toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval', memoryEligible: null });
    expect(evalPolicy(read)).toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
    const noop = baseAction({ capability: 'memory.write', toolName: 'memory_forget', approvalClass: 'auto', risk: 'read', noopReason: 'memory-forget-empty', resources: [{ kind: 'memory', value: 'memory', scope: 'external' }] });
    expect(evalPolicy(noop, { profilePolicy: { requireApproval: ['memory.write', 'memory_forget'] } })).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
    const memoryWrite = baseAction({ capability: 'memory.write', approvalClass: 'auto', risk: 'write', resources: [{ kind: 'memory', value: 'memory', scope: 'external' }] });
    expect(evalPolicy(memoryWrite, { profilePolicy: { requireApproval: ['memory.write'] } })).toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval', memoryEligible: null });
  });
});
