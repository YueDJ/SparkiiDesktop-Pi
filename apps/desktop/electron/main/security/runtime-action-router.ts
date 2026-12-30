import {
  evaluatePolicy,
  type ExecutionAuthorization,
  type PlatformProfilePolicy,
  type PolicyOutcome,
  type Proposal,
  type SecurityAction,
  type TaskGrant,
} from '@sparkii/approval';
import type {
  ActionExecutionResult,
  RuntimeActionHints,
  RuntimeActionRequest,
} from '@sparkii/agent-host';
import type { SessionApprovalMemory } from './approval-memory.js';
import { ActionNormalizationError, type ActionNormalizer } from './action-normalizer.js';
import { auditActionDecision, auditScopeOf, ZERO_AUDIT_ALLOW_RULES } from './action-audit.js';
import type { TaskLifecycle, TaskAdmissionToken } from './task-lifecycle.js';

interface AuditSink {
  append(event: {
    actor: string;
    action: string;
    resource?: string;
    payloadSummary?: string;
    sessionId?: string;
    taskId?: string;
    actionId?: string;
    ruleId?: string;
    capability?: string;
    payloadHash?: string;
    risk?: string;
    scope?: string;
    platform?: string;
    sandboxVersion?: string;
    decision?: string;
  }): Promise<unknown>;
}

export type ApprovalResolution =
  | { choice: 'deny'; code?: string; ruleId?: string; reason?: string }
  | { choice: 'once' | 'session' | 'trust-dir'; proposalId: string };

export interface RuntimeActionExecuteContext {
  proposal?: Proposal;
  canonicalProposal?: Proposal;
  executionHints?: RuntimeActionHints;
  assertOwner: () => void;
  assertTask: () => void;
  admission?: TaskAdmissionToken;
}

export interface RuntimeActionRouterOptions {
  lifecycle: TaskLifecycle;
  normalizer: ActionNormalizer;
  profilePolicyOf(profileId: string): PlatformProfilePolicy;
  platformReady(action: SecurityAction): boolean;
  execute(
    action: SecurityAction,
    grant: TaskGrant,
    auth: ExecutionAuthorization,
    context?: RuntimeActionExecuteContext,
  ): Promise<{ result?: unknown } | { failure: { decision: 'denied' | 'failed'; code: string; message: string; ruleId: string; audited: boolean } }>;
  requestApproval(
    action: SecurityAction,
    grant: TaskGrant,
    outcome: PolicyOutcome,
  ): Promise<ApprovalResolution>;
  approvalMemory: SessionApprovalMemory;
  trustDirectory?(
    action: SecurityAction,
    grant: TaskGrant,
  ): Promise<
    | { ok: true; rollback?: () => Promise<void> }
    | { ok: false; code: string; message: string }
  >;
  revalidate(
    action: SecurityAction,
    grant: TaskGrant,
  ): Promise<boolean>;
  /** Synchronously re-fetch and bind the approved canonical action. */
  validateApproval(
    action: SecurityAction,
    approval: ApprovalResolution,
  ): SecurityAction | { action: SecurityAction; canonicalProposal?: Proposal } | null;
  audit: AuditSink;
  actor?: () => string;
  now?: () => number;
  platformName?: string;
  sandboxVersion?: string;
  hardDenyPolicyVersion?: string;
  allowShellExecution?: boolean | (() => boolean);
  declaredToolsOf?(profileId: string): ReadonlySet<string>;
  proposalOfApproval?(proposalId: string): Proposal | undefined;
}

type ApprovalSettlement = {
  deniedResult?: ActionExecutionResult;
  outcome?: PolicyOutcome;
  approval?: ApprovalResolution;
};
type AssertTask = () => void;

function denied(
  requestId: string,
  decision: ActionExecutionResult['decision'],
  code: string,
  message: string,
): ActionExecutionResult {
  return {
    requestId,
    status: 'denied',
    decision,
    error: { code, message },
  };
}

function sanitizeFailureReason(message: string): string {
  return message.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

function sanitizeExecutionHints(raw: RuntimeActionHints | undefined): RuntimeActionHints | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: RuntimeActionHints = {};
  if (typeof raw.supportsImages === 'boolean') out.supportsImages = raw.supportsImages;
  const limits = raw.imageLimits;
  if (limits && typeof limits === 'object') {
    const clean: NonNullable<RuntimeActionHints['imageLimits']> = {};
    const bounded = (v: unknown, max: number, min: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
    if (bounded(limits.maxWidth, 4096, 1)) clean.maxWidth = Math.floor(limits.maxWidth!);
    if (bounded(limits.maxHeight, 4096, 1)) clean.maxHeight = Math.floor(limits.maxHeight!);
    if (bounded(limits.maxBytes, 16 * 1024 * 1024, 1)) clean.maxBytes = Math.floor(limits.maxBytes!);
    if (bounded(limits.jpegQuality, 100, 1)) clean.jpegQuality = Math.floor(limits.jpegQuality!);
    if (Object.keys(clean).length > 0) out.imageLimits = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createRuntimeActionRouter(options: RuntimeActionRouterOptions) {
  const actor = options.actor ?? (() => 'agent');

  const auditDecision = async (
    action: SecurityAction,
    event: string,
    detail: string,
    ruleId: string,
    decision?: string,
    outcomeRisk?: PolicyOutcome['risk'],
  ): Promise<void> => {
    const summaryDetail = action.shellMeta
      ? JSON.stringify({ ruleId, reason: detail, ...action.shellMeta })
      : detail;
    if (event.startsWith('action.')) {
      await auditActionDecision(options.audit, {
        action,
        type: event as 'action.ask' | 'action.approved' | 'action.denied' | 'action.allowed' | 'action.failed',
        ruleId,
        detail: summaryDetail,
        actor: actor(),
        decision: decision as 'approved' | 'denied' | 'failed' | undefined,
        outcomeRisk,
        platformName: options.platformName,
        sandboxVersion: options.sandboxVersion,
      });
    } else {
      await options.audit.append({
        actor: actor(),
        action: event,
        resource: action.toolName,
        payloadSummary: action.shellMeta ? summaryDetail : `${ruleId}: ${detail}`,
        sessionId: action.sessionId,
        taskId: action.taskId,
        actionId: action.id,
        ruleId,
        capability: action.capability,
        payloadHash: action.payloadHash,
        platform: options.platformName,
        sandboxVersion: options.sandboxVersion,
        risk: outcomeRisk ?? action.risk,
        scope: auditScopeOf(action),
        ...(decision ? { decision } : {}),
      });
    }
  };

  // 拒绝类审计写入失败不能把整次派发变成异常：决策本身已经是 denied，调用方仍要拿到结构化拒绝。
  // 只有放行路径的审计失败才必须转成 AUDIT_FAILED（见下方 action.allowed 分支）。
  const auditDenial = async (
    action: SecurityAction,
    event: string,
    detail: string,
    ruleId: string,
    decision = 'denied',
  ): Promise<void> => {
    try {
      await auditDecision(action, event, detail, ruleId, decision);
    } catch {
      /* 拒绝已经返回，审计写入失败不改变“不执行”的决定 */
    }
  };

  const settleApproval = async (
    requestId: string,
    action: SecurityAction,
    grant: TaskGrant,
    approval: ApprovalResolution,
    outcome: PolicyOutcome,
    assertTask: AssertTask,
  ): Promise<{ deniedResult: ActionExecutionResult } | { outcome: PolicyOutcome; approval: ApprovalResolution }> => {
    try {
      assertTask();
    } catch {
      await auditDenial(action, 'action.denied', 'task grant revoked before approval settlement', 'task-grant.revoked', 'denied');
      return { deniedResult: denied(requestId, outcome, 'TASK_REVOKED', 'Task grant is no longer active') };
    }
    if (approval.choice === 'deny') {
      const code = approval.code ?? 'USER_DENIED';
      const ruleId = approval.ruleId ?? 'user.denied';
      const reason = approval.reason ?? 'Capability request was denied';
      if (code === 'AUDIT_FAILED') {
        return { deniedResult: denied(requestId, outcome, 'AUDIT_FAILED', reason) };
      }
      await auditDenial(action, 'action.denied', `${ruleId}: ${reason}`, ruleId, 'denied');
      return { deniedResult: denied(requestId, outcome, code, reason) };
    }
    const highRisk = outcome.risk === 'high-risk';
    if (approval.choice === 'session') {
      const eligible = !highRisk
        && (outcome.memoryEligible === 'session-shell' || outcome.memoryEligible === 'session-tool');
      if (!eligible) {
        await auditDenial(action, 'action.denied', 'session scope is not valid for this action', 'approval.invalid-scope', 'denied');
        return {
          deniedResult: denied(requestId, outcome, 'INVALID_APPROVAL_SCOPE', 'Session scope is not valid for this action'),
        };
      }
    }
    let rollbackTrustDir: (() => Promise<void>) | undefined;
    if (approval.choice === 'trust-dir') {
      if (highRisk || outcome.ruleId !== 'platform.external-write' || !options.trustDirectory) {
        await auditDenial(action, 'action.denied', 'trust-dir scope is not valid for this action', 'approval.invalid-scope', 'denied');
        return {
          deniedResult: denied(requestId, outcome, 'INVALID_APPROVAL_SCOPE', 'Trust directory scope is not valid for this action'),
        };
      }
      const trusted = await options.trustDirectory(action, grant);
      if (!trusted.ok) {
        await auditDenial(action, 'action.denied', trusted.message, trusted.code, 'denied');
        return {
          deniedResult: denied(requestId, outcome, 'TRUST_DIR_REJECTED', trusted.message),
        };
      }
      rollbackTrustDir = trusted.rollback;
    }
    // 只有 scope 校验与信任目录变更全部成功后才写 action.approved；
    // 审计失败 fail closed（不执行）并回滚本次新加的信任目录；会话记忆在两项审计都成功后才授予（不 clearSession 误伤旧记忆）。
    try {
      await auditDecision(action, 'action.approved', `${outcome.ruleId}: approved`, outcome.ruleId, 'approved', outcome.risk);
      if (approval.choice === 'session') {
        await auditDecision(action, 'approval.session-granted', `${outcome.ruleId}: session grant`, 'approval.session-granted', 'approved');
      }
    } catch (error) {
      await rollbackTrustDir?.().catch(() => undefined);
      await auditDenial(
        action,
        'action.denied',
        `approval audit failed: ${error instanceof Error ? error.message : String(error)}`,
        'approval.audit-failed',
        'denied',
      );
      return {
        deniedResult: denied(requestId, outcome, 'AUDIT_FAILED', 'Approval decision could not be audited'),
      };
    }
    if (approval.choice === 'session') {
      if (outcome.memoryEligible === 'session-shell') {
        options.approvalMemory.grantShell(action.sessionId);
      } else {
        const resourceKey = action.resources[0]?.value ?? '';
        options.approvalMemory.grantTool(action.sessionId, action.toolName, resourceKey);
      }
    }
    return {
      outcome: {
        decision: 'allow',
        ruleId: 'user.approved',
        reason: '用户已批准',
        ...(outcome.risk ? { risk: outcome.risk } : {}),
        memoryEligible: null,
      },
      approval,
    };
  };

  const askUser = async (
    requestId: string,
    action: SecurityAction,
    grant: TaskGrant,
    outcome: PolicyOutcome,
    assertTask: AssertTask,
  ): Promise<ApprovalSettlement> => {
    try {
      assertTask();
    } catch {
      await auditDenial(action, 'action.denied', 'task grant revoked before human approval', 'task-grant.revoked', 'denied');
      return {
        deniedResult: denied(requestId, outcome, 'TASK_REVOKED', 'Task grant is no longer active'),
      };
    }
    if (grant.unattended) {
      await auditDenial(action, 'action.denied', 'human approval is unavailable for an unattended task', 'human-approval.unavailable', 'denied');
      return {
        deniedResult: denied(requestId, outcome, 'HUMAN_APPROVAL_UNAVAILABLE', 'Human approval is unavailable for an unattended task'),
      };
    }
    let approval: ApprovalResolution;
    try {
      approval = await options.requestApproval(action, grant, outcome);
    } catch (error) {
      await auditDenial(
        action,
        'action.denied',
        `approval request failed: ${error instanceof Error ? error.message : String(error)}`,
        'approval.failed',
        'denied',
      );
      return {
        deniedResult: denied(requestId, outcome, 'APPROVAL_FAILED', error instanceof Error ? error.message : String(error)),
      };
    }
    return settleApproval(requestId, action, grant, approval, outcome, assertTask);
  };

  return {
    async route(
      request: RuntimeActionRequest,
      sessionId: string,
      admission?: TaskAdmissionToken,
      ownerAssert?: () => void,
    ): Promise<ActionExecutionResult> {
      let grant: TaskGrant;
      try {
        grant = options.lifecycle.assertActive(sessionId);
      } catch {
        return denied(request.requestId, {
          decision: 'deny',
          ruleId: 'task-grant.revoked',
          reason: 'Task 已被撤销或过期',
        }, 'TASK_REVOKED', 'Task grant is no longer active');
      }

      const assertTask = (): void => {
        options.lifecycle.assertActive(sessionId, grant.taskId);
        if (admission) options.lifecycle.assertCurrentAdmission(sessionId, admission);
      };
      const taskRevoked = (fallback: PolicyOutcome): ActionExecutionResult => denied(
        request.requestId,
        fallback,
        'TASK_REVOKED',
        'Task grant is no longer active',
      );
      const hints = sanitizeExecutionHints(request.executionHints);
      const declared = options.declaredToolsOf?.(grant.profileId);
      if (declared && !declared.has(request.toolName.toLowerCase())) {
        const outcome: PolicyOutcome = { decision: 'deny', ruleId: 'profile.tool-not-declared', reason: '工具未在当前 Profile 的 tools 中声明' };
        await options.audit.append({
          actor: actor(), action: 'action.denied', resource: request.toolName, sessionId, taskId: grant.taskId,
          ruleId: outcome.ruleId, capability: 'unknown', scope: 'system', decision: 'denied',
          payloadSummary: `${outcome.ruleId}: ${outcome.reason}`,
        }).catch(() => {});
        return denied(request.requestId, outcome, 'TOOL_NOT_DECLARED', outcome.reason);
      }

      let action: SecurityAction;
      try {
        action = await options.normalizer.normalize(request, grant);
      } catch (error) {
        if (error instanceof ActionNormalizationError && error.code === 'PRIVACY_REDACTED') {
          return denied(request.requestId, { decision: 'deny', ruleId: error.ruleId ?? 'privacy.redacted', reason: 'memory preview all redacted' }, 'PRIVACY_REDACTED', error.message);
        }
        return denied(request.requestId, {
          decision: 'deny',
          ruleId: 'platform.action-invalid',
          reason: error instanceof Error ? error.message : String(error),
        }, 'ACTION_NORMALIZATION_FAILED',
        error instanceof Error ? error.message : String(error));
      }

      try { assertTask(); } catch {
        return taskRevoked({ decision: 'deny', ruleId: 'task-grant.revoked', reason: 'Task grant is no longer active' });
      }

      const shellAllowed = typeof options.allowShellExecution === 'function'
        ? options.allowShellExecution() === true
        : options.allowShellExecution === true;
      if (action.capability === 'process.exec' && !shellAllowed) {
        const outcome: PolicyOutcome = {
          decision: 'deny',
          ruleId: 'platform.shell-disabled',
          reason: '宿主 Shell 执行未开放',
        };
        await auditDenial(action, 'action.denied',
          `${outcome.ruleId}: ${outcome.reason}`, outcome.ruleId, 'denied');
        return denied(request.requestId, outcome, 'SHELL_DISABLED', outcome.reason);
      }

      let outcome = evaluatePolicy({
        action,
        grant,
        profilePolicy: options.profilePolicyOf(grant.profileId),
        platformReady: options.platformReady(action),
        now: options.now?.() ?? Date.now(),
      });

      if (outcome.decision === 'deny') {
        await auditDenial(action, 'action.denied',
          `${outcome.ruleId}: ${outcome.reason}`, outcome.ruleId);
        return denied(request.requestId, outcome, 'POLICY_DENIED', outcome.reason);
      }

      let approval: ApprovalResolution | undefined;
      if (outcome.decision === 'ask') {
        // 9. 审批记忆：仅非高危、非 requireApproval 的 ask 按会话记忆 allow
        const memoryEligible = outcome.memoryEligible;
        if (
          outcome.risk !== 'high-risk'
          && memoryEligible !== null
          && memoryEligible !== undefined
          && (memoryEligible === 'session-shell'
            ? options.approvalMemory.allowsShell(action.sessionId)
            : options.approvalMemory.allowsTool(action.sessionId, action.toolName, action.resources[0]?.value ?? ''))
        ) {
          outcome = {
            decision: 'allow',
            ruleId: memoryEligible === 'session-shell' ? 'session-memory.shell' : 'session-memory.tool',
            reason: '本会话已允许此类操作',
          };
        } else {
          try {
            await auditDecision(action, 'action.ask', `${outcome.ruleId}: ${outcome.reason}`, outcome.ruleId);
          } catch (error) {
            await auditDenial(
              action,
              'action.denied',
              `ask audit failed: ${error instanceof Error ? error.message : String(error)}`,
              'approval.audit-failed',
              'denied',
            );
            return denied(request.requestId, outcome, 'AUDIT_FAILED', 'Approval request could not be audited');
          }
          const settled = await askUser(request.requestId, action, grant, outcome, assertTask);
          if (settled.deniedResult) return settled.deniedResult;
          outcome = settled.outcome!;
          approval = settled.approval;
        }
      }

      try {
        assertTask();
      } catch {
        await auditDenial(action, 'action.denied',
          'task grant revoked before execution', 'task-grant.revoked', 'denied');
        return denied(request.requestId, outcome, 'TASK_REVOKED',
          'Task grant was revoked before execution');
      }
      let targetUnchanged = false;
      try {
        targetUnchanged = await options.revalidate(action, grant);
      } catch (error) {
        try { assertTask(); } catch { return taskRevoked(outcome); }
        await auditDenial(action, 'action.denied',
          `target revalidation failed: ${error instanceof Error ? error.message : String(error)}`,
          'target.revalidation-failed', 'denied');
        return denied(request.requestId, outcome, 'TARGET_REVALIDATION_FAILED',
          'Target identity could not be revalidated');
      }
      if (!targetUnchanged) {
        await auditDenial(action, 'action.denied',
          'target identity or parent chain changed after normalization',
          'target.changed', 'denied');
        return denied(request.requestId, outcome, 'TARGET_CHANGED',
          'Target identity or parent chain changed after normalization');
      }
      try { assertTask(); } catch { return taskRevoked(outcome); }

      const shouldRecordAllowed = approval === undefined && !ZERO_AUDIT_ALLOW_RULES.has(outcome.ruleId);
      if (shouldRecordAllowed) {
        try {
          await auditDecision(action, 'action.allowed',
            `${outcome.ruleId}: ${outcome.reason}`, outcome.ruleId, undefined, outcome.risk);
        } catch (error) {
          try { assertTask(); } catch { return taskRevoked(outcome); }
          await auditDenial(action, 'action.denied',
            `allow audit failed: ${error instanceof Error ? error.message : String(error)}`,
            'audit.failed', 'denied');
          return denied(request.requestId, outcome, 'AUDIT_FAILED',
            'Allow decision could not be audited');
        }
      }
      try { assertTask(); } catch { return taskRevoked(outcome); }
      let executionAction = action;
      let validated: SecurityAction | { action: SecurityAction; canonicalProposal?: Proposal } | null = null;
      let canonicalProposal: Proposal | undefined;
      if (approval) {
        try {
          validated = options.validateApproval(action, approval);
        } catch {
          // Missing or failing canonical accessors fail closed.
        }
        if (!validated) {
          await auditDenial(action, 'action.denied',
            'approval was invalidated before execution', 'approval.invalidated', 'denied');
          return denied(request.requestId, outcome, 'APPROVAL_INVALIDATED',
            'Approval was invalidated before execution');
        }
        if ('action' in validated) {
          executionAction = validated.action;
          canonicalProposal = validated.canonicalProposal;
        } else {
          executionAction = validated;
        }
      }
      const context: RuntimeActionExecuteContext = {
        proposal: canonicalProposal ?? (approval && approval.choice !== 'deny' ? options.proposalOfApproval?.(approval.proposalId) : undefined),
        canonicalProposal,
        executionHints: hints,
        assertTask,
        assertOwner: () => { ownerAssert?.(); assertTask(); },
        admission,
      };
      const requiresHighRiskAuth = executionAction.resources.some(
        (resource) => resource.highRiskReason !== undefined || resource.scope === 'high-risk',
      ) || executionAction.risk === 'high-risk';
      const authorization: ExecutionAuthorization = {
        approvedHighRisk: requiresHighRiskAuth && approval !== undefined && approval.choice !== 'deny',
        actionId: executionAction.id,
        approvedPayloadHash: executionAction.payloadHash,
      };
      let execution: Awaited<ReturnType<RuntimeActionRouterOptions['execute']>>;
      try {
        execution = await options.execute(executionAction, grant, authorization, context);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          await auditActionDecision(options.audit, {
            action: executionAction,
            type: 'action.failed',
            ruleId: 'action.execution-failed',
            detail: sanitizeFailureReason(message),
            actor: actor(),
            decision: 'failed',
            outcomeRisk: outcome.risk,
            platformName: options.platformName,
            sandboxVersion: options.sandboxVersion,
          });
        } catch {
          // 失败路径审计 best effort：不改变已返回的 failed 结果。
        }
        return {
          requestId: request.requestId,
          status: 'failed',
          decision: outcome,
          error: { code: 'ACTION_EXECUTION_FAILED', message },
        };
      }
      if ('failure' in execution) {
        const f = execution.failure;
        if (!f.audited && f.code !== 'AUDIT_FAILED') {
          await auditActionDecision(options.audit, {
            action: executionAction,
            type: f.decision === 'denied' ? 'action.denied' : 'action.failed',
            ruleId: f.ruleId,
            detail: f.code,
            actor: actor(),
            decision: f.decision,
            outcomeRisk: outcome.risk,
            platformName: options.platformName,
            sandboxVersion: options.sandboxVersion,
          }).catch(() => {});
        }
        return {
          requestId: request.requestId,
          status: f.decision === 'denied' ? 'denied' : 'failed',
          decision: outcome,
          error: { code: f.code, message: f.message },
        };
      }
      return {
        requestId: request.requestId,
        status: 'executed',
        decision: outcome,
        result: execution.result,
      };
    },
  };
}
