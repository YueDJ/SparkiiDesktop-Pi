import type {
  PolicyInput,
  PolicyOutcome,
  SecurityAction,
  TaskGrant,
} from './types.js';

function matchesPolicyEntry(
  entries: string[] | undefined,
  action: SecurityAction,
): boolean {
  return entries?.some((entry) =>
    entry === action.capability || entry === action.toolName,
  ) ?? false;
}

export const WORKSPACE_WRITE_OUTSIDE_REASON =
  '本会话只能修改工作区内的文件：把要改的文件导入项目资料区后再修改。';

function boundNonPathGrant(
  grant: TaskGrant,
  action: SecurityAction,
): PolicyOutcome | null {
  if (action.resources.length === 0) return null;
  const bound = action.resources.every((resource) => {
    if (action.capability === 'net.connect') {
      return resource.kind === 'domain'
        && resource.scope === 'external'
        && grant.networkDomains.includes(resource.value);
    }
    if (action.capability === 'connector.invoke') {
      return resource.kind === 'connector'
        && resource.scope === 'external'
        && grant.externalCapabilities.includes(resource.value);
    }
    if (action.capability === 'task.delegate') {
      return resource.kind === 'task'
        && resource.value === grant.taskId
        && resource.scope === 'workspace';
    }
    return false;
  });
  if (!bound) return null;
  return {
    decision: 'allow',
    ruleId: 'task-grant',
    reason: '目标属于当前任务的既有能力授权',
  };
}

function evaluateBase(action: SecurityAction, grant: TaskGrant): PolicyOutcome {
  const pathResources = action.resources.filter((resource) => resource.kind === 'path');
  const allPaths = action.resources.length > 0 && pathResources.length === action.resources.length;

  if (action.capability === 'fs.read' && allPaths
    && pathResources.every((r) => ['workspace', 'input', 'scratch'].includes(r.scope))) {
    return { decision: 'allow', ruleId: 'workspace.read', reason: '目标属于当前任务的只读范围' };
  }
  if (action.capability === 'fs.read' && allPaths
    && pathResources.every((r) => r.scope === 'trusted')) {
    return { decision: 'allow', ruleId: 'trusted.read', reason: '信任目录内读取无需审批' };
  }
  if (action.capability === 'fs.read' && allPaths
    && pathResources.some((r) => r.scope === 'external')
    && pathResources.every((r) => ['workspace', 'input', 'scratch', 'trusted', 'external'].includes(r.scope))) {
    return { decision: 'allow', ruleId: 'workspace.read-outside', reason: '工作区外只读：读取不修改文件，记录审计后放行' };
  }

  if (action.capability === 'fs.write' && allPaths) {
    if (pathResources.some((r) => r.scope === 'input')) {
      return { decision: 'deny', ruleId: 'workspace.input-readonly', reason: 'input/ 是只读输入资源' };
    }
    if (pathResources.some((r) => r.scope === 'external')) {
      return {
        decision: 'ask',
        ruleId: 'platform.external-write',
        reason: '写入未授权外部目录需要确认：拒绝、仅本次或信任此目录',
        risk: 'write',
        memoryEligible: null,
      };
    }
    if (pathResources.every((r) => ['workspace', 'scratch', 'trusted'].includes(r.scope))) {
      const hasTrusted = pathResources.some((r) => r.scope === 'trusted');
      return hasTrusted
        ? { decision: 'allow', ruleId: 'trusted.crud', reason: '信任目录内文件操作无需审批' }
        : { decision: 'allow', ruleId: 'workspace.crud', reason: 'Workspace 内普通文件操作无需审批' };
    }
  }
  if (action.capability === 'process.exec') {
    const tier = action.shellSafety?.tier ?? 'ask';
    if (tier === 'deny') {
      return { decision: 'deny', ruleId: 'platform.catastrophic-target', reason: action.shellSafety?.reason ?? '灾难命令' };
    }
    if (tier === 'allow') {
      return { decision: 'allow', ruleId: 'shell.safe-command', reason: action.shellSafety?.reason ?? '安全只读命令' };
    }
    return {
      decision: 'ask',
      ruleId: 'platform.base-ask',
      reason: action.shellSafety?.reason ?? 'Shell 需要审批',
      memoryEligible: action.shellSafety?.sessionEligible === false ? null : 'session-shell',
    };
  }
  if (action.capability === 'connector.invoke' && action.approvalClass === 'auto'
    && action.resources.length > 0
    && action.resources.every((r) => (r.kind === 'connector' || r.kind === 'connector-target') && (r.scope === 'external' || r.scope === 'plugin'))) {
    // 兼容既有任务能力绑定：explicit externalCapabilities 绑定仍返回 task-grant；
    // 生产 createTaskGrant 固定 externalCapabilities: []，普通外部读走 platform.connector-read。
    // N5 兼容边界：两者决策均为 allow 且均在 ZERO_AUDIT_ALLOW_RULES；Task11/16 的 ruleId 断言需允许该分支。
    const bound = boundNonPathGrant(grant, action);
    if (bound) return bound;
    return { decision: 'allow', ruleId: 'platform.connector-read', reason: '连接器/外部工具只读无需审批' };
  }
  if ((action.capability === 'memory.read' || action.capability === 'memory.write') && action.approvalClass === 'auto'
    && action.resources.length > 0
    && action.resources.every((r) => r.kind === 'memory' && r.scope === 'external')) {
    return { decision: 'allow', ruleId: 'platform.trusted-memory', reason: '平台可信记忆读写无需审批' };
  }
  if (action.approvalClass === 'human_required') {
    const nonPath = action.resources.every((resource) => resource.kind !== 'path');
    return {
      decision: 'ask',
      ruleId: 'platform.human-required',
      reason: '该动作只能人工审批',
      memoryEligible: nonPath && action.sessionMemoryExcluded !== true ? 'session-tool' : null,
    };
  }
  const bound = boundNonPathGrant(grant, action);
  if (bound) return bound;
  return {
    decision: 'deny',
    ruleId: 'platform.capability-not-granted',
    reason: '动作不属于当前任务授权范围',
  };
}

/**
 * Deterministic policy evaluation. This function is platform-neutral and only
 * consumes Main-normalized actions; it does not inspect Runtime metadata and it
 * never delegates a decision to a model.
 */
export function evaluatePolicy(input: PolicyInput): PolicyOutcome {
  const { action, grant, profilePolicy, platformReady } = input;
  const now = input.now ?? Date.now();

  if (
    action.subjectId !== grant.actorId
    || action.taskId !== grant.taskId
    || action.sessionId !== grant.sessionId
    || action.agentId !== grant.agentId
    || action.profileId !== grant.profileId
  ) {
    return { decision: 'deny', ruleId: 'task-grant.identity', reason: '动作与当前任务授权身份不匹配' };
  }
  if (grant.expiresAt <= now) {
    return { decision: 'deny', ruleId: 'task-grant.expired', reason: '任务授权已过期' };
  }

  const critical = action.resources.find(
    (resource) => resource.scope === 'critical' || resource.hardDenyReason !== undefined || resource.trustAnchor === true,
  );
  if (critical) {
    const alias = critical.trustAnchor === true || critical.hardDenyReason === 'alias';
    return {
      decision: 'deny',
      ruleId: alias ? 'platform.trust-anchor' : 'platform.critical-target',
      reason: alias ? '目标属于不可由普通任务修改的硬链接别名' : '目标属于不可覆盖的灾难或保留范围',
    };
  }
  if (action.hardDenyRule) {
    return { decision: 'deny', ruleId: action.hardDenyRule, reason: '命中确定性硬拒绝规则' };
  }
  if (grant.planMode === 'plan' && action.capability !== 'fs.read') {
    return { decision: 'deny', ruleId: 'plan-mode.read-only', reason: '计划模式只允许读取' };
  }
  if (!platformReady) {
    return { decision: 'deny', ruleId: 'platform.not-ready', reason: '平台无法证明所需的执行边界' };
  }
  if (action.noopReason === 'memory-forget-empty') {
    return { decision: 'allow', ruleId: 'platform.trusted-memory', reason: '未命中记忆，无需删除' };
  }

  const highRiskResource = action.resources.find(
    (resource) => resource.highRiskReason !== undefined || resource.scope === 'high-risk',
  );
  const nonPathHighRisk = action.capability !== 'fs.read'
    && action.capability !== 'fs.write'
    && action.capability !== 'process.exec'
    && action.risk === 'high-risk';
  if (highRiskResource || nonPathHighRisk) {
    return {
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      reason: highRiskResource?.highRiskReason
        ? `高风险目标（${highRiskResource.highRiskReason}）每次都会再次询问`
        : '高风险操作，每次都会再次询问',
      risk: 'high-risk',
      memoryEligible: null,
      individualOnly: true,
    };
  }
  if (action.capability === 'process.exec'
    && (action.risk === 'high-risk' || action.shellSafety?.tier === 'high-risk')) {
    return {
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      reason: action.shellSafety?.reason ?? '高危 shell 命令每次都会再次询问',
      risk: 'high-risk',
      memoryEligible: null,
      individualOnly: true,
    };
  }

  let outcome = evaluateBase(action, grant);
  if (
    outcome.decision === 'allow'
    && action.noopReason === undefined
    && matchesPolicyEntry(profilePolicy.requireApproval, action)
  ) {
    outcome = {
      decision: 'ask',
      ruleId: 'profile.require-approval',
      reason: '当前 Profile 要求人工确认此能力',
      memoryEligible: null,
      individualOnly: true,
    };
  }
  return outcome;
}
