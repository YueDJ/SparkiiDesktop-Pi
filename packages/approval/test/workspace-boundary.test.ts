/**
 * `workspaceBoundary: strict` — the fixed file policy of an agent that works
 * entirely inside its project workspace.
 *
 * Contract under test:
 *   read anywhere            → allow (workspace.read / workspace.read-outside)
 *   structured write inside  → allow (workspace.crud)
 *   structured write outside → deny  (workspace.write-outside, actionable text)
 *   report.export inside     → allow (workspace.crud, same as any other write)
 *   report.export outside    → deny  (workspace.write-outside; no per-tool exception)
 *   hard denies and every Profile that does NOT declare it stay unchanged.
 */
import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_WRITE_OUTSIDE_REASON,
  evaluatePolicy,
  type CapabilityKind,
  type PlatformProfilePolicy,
  type PolicyInput,
  type ResourceRef,
  type SecurityAction,
  type TaskGrant,
} from '../src/security/index.js';

const now = 1_000;

const grant: TaskGrant = {
  taskId: 't1',
  sessionId: 's1',
  agentId: 'bid-writing',
  profileId: 'bid-writing',
  actorId: 'u1',
  unattended: false,
  planMode: 'execute',
  permissionMode: 'ask',
  workspaceRoot: 'C:/ws',
  workspaceIdentity: 'dir:1',
  inputRoots: [{ path: 'C:/inputs', identity: 'dir:inputs' }],
  scratchRoot: 'C:/scratch/t1',
  networkDomains: [],
  externalCapabilities: [],
  createdAt: 1,
  expiresAt: 2_000,
};

const strictPolicy: PlatformProfilePolicy = {
  defaultPermissionMode: 'ask',
  allowedPermissionModes: ['ask', 'auto_review'],
  requireApproval: [],
  autoApprove: [],
  workspaceBoundary: 'strict',
};

/** The same Profile without the declaration: the pre-2026-12-01 behaviour. */
const plainPolicy: PlatformProfilePolicy = {
  defaultPermissionMode: 'ask',
  allowedPermissionModes: ['ask', 'auto_review'],
  requireApproval: [],
  autoApprove: [],
};

function pathResource(value: string, scope: ResourceRef['scope']): ResourceRef {
  return { kind: 'path', value, identity: `object:${value.toLowerCase()}`, scope };
}

function action(
  toolName: string,
  capability: CapabilityKind,
  resources: ResourceRef[],
  patch: Partial<SecurityAction> = {},
): SecurityAction {
  return {
    id: 'a1',
    subjectId: 'u1',
    taskId: 't1',
    sessionId: 's1',
    agentId: 'bid-writing',
    profileId: 'bid-writing',
    toolName,
    capability,
    approvalClass: 'auto',
    resources,
    payload: {},
    payloadHash: 'h',
    risk: capability === 'fs.read' ? 'read' : 'write',
    reason: '测试动作',
    ...patch,
  };
}

function evaluate(
  act: SecurityAction,
  patch: Partial<PolicyInput> = {},
) {
  return evaluatePolicy({
    action: act,
    grant,
    profilePolicy: strictPolicy,
    platformReady: true,
    now,
    ...patch,
  });
}

const inside = pathResource('C:/ws/chapter-1.md', 'workspace');
const outside = pathResource('C:/Users/YDJ/Desktop/notes.md', 'external');

describe('workspaceBoundary: strict — reads', () => {
  it('allows reads inside the workspace, bound inputs and the task scratch', () => {
    expect(evaluate(action('read', 'fs.read', [inside])))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
    expect(evaluate(action('read', 'fs.read', [pathResource('C:/inputs/rfp.pdf', 'input')])))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
    expect(evaluate(action('read', 'fs.read', [pathResource('C:/scratch/t1/x.txt', 'scratch')])))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
  });

  it('allows a read outside the workspace as read-only instead of asking', () => {
    for (const toolName of ['read', 'ls', 'grep', 'find']) {
      expect(evaluate(action(toolName, 'fs.read', [outside])))
        .toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });
    }
    // The agent's own definition files live outside its workspace (agents/<id>/**).
    expect(evaluate(action('read', 'fs.read', [
      pathResource('C:/app/apps/desktop/agents/bid-writing/agent/README.md', 'external'),
    ]))).toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });
  });

  it('never asks for a read, even when the profile lists reads in requireApproval', () => {
    const outcome = evaluate(action('read', 'fs.read', [outside]), {
      profilePolicy: { ...strictPolicy, requireApproval: ['fs.read'] },
    });
    expect(outcome.decision).toBe('allow');
    expect(outcome.ruleId).toBe('workspace.read-outside');
  });
});

describe('workspaceBoundary: strict — structured writes', () => {
  it('allows write/edit/delete/move inside the workspace', () => {
    expect(evaluate(action('write', 'fs.write', [inside])))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
    expect(evaluate(action('edit', 'fs.write', [inside])))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
    expect(evaluate(action('delete', 'fs.write', [inside])))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
    expect(evaluate(action('move', 'fs.write', [
      pathResource('C:/ws/a.md', 'workspace'),
      pathResource('C:/ws/b.md', 'workspace'),
    ]))).toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
  });

  it('denies every write tool outside the workspace with an actionable message', () => {
    for (const toolName of ['write', 'edit', 'delete']) {
      const outcome = evaluate(action(toolName, 'fs.write', [outside]));
      expect(outcome).toMatchObject({
        decision: 'deny',
        ruleId: 'workspace.write-outside',
        reason: WORKSPACE_WRITE_OUTSIDE_REASON,
      });
    }
    // A move that lands outside is denied on the resource pair, not on the tool name.
    expect(evaluate(action('move', 'fs.write', [
      pathResource('C:/ws/a.md', 'workspace'),
      outside,
    ]))).toMatchObject({ decision: 'deny', ruleId: 'workspace.write-outside' });
    expect(WORKSPACE_WRITE_OUTSIDE_REASON).toBe(
      '本会话只能修改工作区内的文件：把要改的文件导入项目资料区后再修改。',
    );
  });

  it('denies writes outside even when the profile lists the tool in requireApproval', () => {
    expect(evaluate(action('write', 'fs.write', [outside]), {
      profilePolicy: { ...strictPolicy, requireApproval: ['write'] },
    })).toMatchObject({ decision: 'deny', ruleId: 'workspace.write-outside' });
  });

  it('gives report.export no exception: inside is CRUD, outside is a denial', () => {
    expect(evaluate(action('report.export', 'fs.write', [inside], {
      approvalClass: 'human_required',
    }))).toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
    expect(evaluate(action('report.export', 'fs.write', [outside], {
      approvalClass: 'human_required',
    }))).toMatchObject({
      decision: 'deny',
      ruleId: 'workspace.write-outside',
      reason: WORKSPACE_WRITE_OUTSIDE_REASON,
    });
  });

  it('keeps plan mode read-only', () => {
    expect(evaluate(action('write', 'fs.write', [inside]), {
      grant: { ...grant, planMode: 'plan' },
    })).toMatchObject({ decision: 'deny', ruleId: 'plan-mode.read-only' });
    expect(evaluate(action('read', 'fs.read', [outside]), {
      grant: { ...grant, planMode: 'plan' },
    })).toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });
  });
});

describe('workspaceBoundary: strict — hard denies keep their power', () => {
  it('hard-denies critical roots, trust anchors and crash targets', () => {
    expect(evaluate(action('read', 'fs.read', [pathResource('C:/', 'critical')])))
      .toMatchObject({ decision: 'deny', ruleId: 'platform.critical-target' });
    expect(evaluate(action('read', 'fs.read', [
      { ...outside, trustAnchor: true },
    ]))).toMatchObject({ decision: 'deny', ruleId: 'platform.trust-anchor' });
    expect(evaluate(action('write', 'fs.write', [inside], {
      hardDenyRule: 'platform.catastrophic-target',
    }))).toMatchObject({ decision: 'deny', ruleId: 'platform.catastrophic-target' });
    expect(evaluate(action('read', 'fs.read', [outside]), { platformReady: false }))
      .toMatchObject({ decision: 'deny', ruleId: 'platform.not-ready' });
  });

  it('leaves Shell and connector capabilities on the legacy path', () => {
    const shell = action('bash', 'process.exec', [
      { kind: 'process', value: 'bash', identity: 'host', scope: 'workspace' },
    ], { approvalClass: 'shell' });
    expect(evaluate(shell)).toMatchObject({ decision: 'ask', ruleId: 'platform.base-ask' });
    expect(evaluate(action('tender.claim', 'connector.invoke', [
      { kind: 'connector', value: 'tender.claim', scope: 'external' },
    ], { approvalClass: 'human_required' })))
      .toMatchObject({ decision: 'ask', ruleId: 'platform.human-required' });
  });

  it('decides identically in ask and auto_review: permission_mode no longer matters', () => {
    for (const act of [
      action('read', 'fs.read', [outside]),
      action('write', 'fs.write', [inside]),
      action('write', 'fs.write', [outside]),
      action('report.export', 'fs.write', [outside], { approvalClass: 'human_required' }),
    ]) {
      expect(evaluate(act, { grant: { ...grant, permissionMode: 'auto_review' } }))
        .toEqual(evaluate(act, { grant: { ...grant, permissionMode: 'ask' } }));
    }
  });
});

describe('workspaceBoundary absent — behaviour is unchanged', () => {
  it('keeps asking for out-of-workspace reads and exports', () => {
    expect(evaluate(action('read', 'fs.read', [outside]), { profilePolicy: plainPolicy }))
      .toMatchObject({ decision: 'ask', ruleId: 'platform.capability-expansion' });
    expect(evaluate(action('read', 'fs.read', [outside]), {
      profilePolicy: { ...plainPolicy, requireApproval: ['fs.read'] },
    })).toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval' });
    expect(evaluate(action('report.export', 'fs.write', [outside], {
      approvalClass: 'human_required',
    }), { profilePolicy: plainPolicy }))
      .toMatchObject({ decision: 'ask', ruleId: 'platform.human-required' });
  });

  it('keeps the legacy outside-write denial text and workspace CRUD', () => {
    expect(evaluate(action('write', 'fs.write', [inside]), { profilePolicy: plainPolicy }))
      .toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
    expect(evaluate(action('write', 'fs.write', [outside]), { profilePolicy: plainPolicy }))
      .toMatchObject({
        decision: 'deny',
        ruleId: 'workspace.write-outside',
        reason: '结构化写工具不能扩大 Workspace 边界',
      });
  });

  it('keeps reads of agent resources outside the workspace on the ask path', () => {
    expect(evaluate(action('read', 'fs.read', [
      pathResource('C:/app/apps/desktop/agents/bid-writing/agent/README.md', 'external'),
    ]), { profilePolicy: plainPolicy }))
      .toMatchObject({ decision: 'ask', ruleId: 'platform.capability-expansion' });
  });
});
