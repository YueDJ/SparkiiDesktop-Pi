import type { ActionExecutionResult, ProposalDecision, RuntimeActionRequest } from '@sparkii/agent-host';
import {
  evaluatePolicy,
  type AuditStore,
  type PlatformProfilePolicy,
  type Proposal,
  type ProposalSubmission,
  type SecurityAction,
  type TaskGrant,
} from '@sparkii/approval';
import type { BrokerMeta } from '../workflow.js';
import {
  createActionNormalizer,
  mergeToolDescriptors,
  DEFAULT_TOOL_DESCRIPTORS,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
  type ActionNormalizer,
} from './action-normalizer.js';
import { auditActionDecision } from './action-audit.js';
import { validateApproval } from './approval-settlement.js';
import { executeMemoryToolAction } from '../memory/tools.js';
import type { MemoryService } from '../memory/service.js';

export interface MemoryActionGatewayDeps {
  memoryEnabledFor(profileId: string): boolean;
  profilePolicyOf(profileId: string): PlatformProfilePolicy | undefined;
  profileOf(profileId: string): { tools: string[] };
  memory: MemoryService;
  audit: Pick<AuditStore, 'containsValue' | 'redactText' | 'append'>;
  broker: { request(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
  subject: { userId: string };
  resolveMemoryForgetTargets(query: string): Array<{ id: string; text: string }>;
  redactMemoryPreview(text: string): string;
  containsValue(value: unknown): boolean;
  recordPreviewDrop(info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }): void;
  ownerAssert(): void;
  getProposal(id: string): Proposal | undefined;
  now?: () => number;
}

export function createMemoryActionGateway(deps: MemoryActionGatewayDeps) {
  if (!deps || !deps.audit || !deps.memory || !deps.broker || !deps.profilePolicyOf || !deps.profileOf
    || !deps.resolveMemoryForgetTargets || !deps.redactMemoryPreview || typeof deps.containsValue !== 'function'
    || typeof deps.recordPreviewDrop !== 'function' || typeof deps.ownerAssert !== 'function' || !deps.getProposal) {
    throw new Error('memory action gateway requires all injected dependencies');
  }
  const now = deps.now ?? Date.now;
  const normalizer: ActionNormalizer = createActionNormalizer({
    descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
    protectedRoots: [],
    probe: {
      inspect: async (target: string) => ({
        displayPath: target, canonicalPath: target, identity: `memory:${target}`,
        nearestExistingAncestor: target, isDirectory: false, isReparsePoint: false, exists: false,
      }),
      isSameOrDescendant: async () => false,
      isSameObject: async () => false,
    },
    resolveMemoryForgetTargets: deps.resolveMemoryForgetTargets,
    redactMemoryPreview: deps.redactMemoryPreview,
    containsValue: deps.containsValue,
    recordPreviewDrop: deps.recordPreviewDrop,
  });
  const deniedResult = (requestId: string, outcome: any, code: string, ruleId: string, reason: string): ActionExecutionResult => ({
    requestId,
    status: 'denied',
    decision: { ...outcome, decision: 'deny', ruleId, reason },
    error: { code, message: reason },
  });
  const auditDenied = async (action: SecurityAction, ruleId: string, detail: string): Promise<boolean> => {
    try {
      await auditActionDecision(deps.audit as any, {
        action, type: 'action.denied', ruleId, detail, actor: deps.subject.userId, decision: 'denied',
      });
      return true;
    } catch { return false; }
  };
  const auditFailedResult = (requestId: string, outcome: any): ActionExecutionResult => ({
    requestId, status: 'failed', decision: outcome, error: { code: 'AUDIT_FAILED', message: 'audit failed' },
  });

  return {
    async route(
      request: RuntimeActionRequest,
      ctx: {
        sessionId: string; profileId: string; ownerAssert: () => void;
        workspacePath?: string; workspaceKind?: 'auto' | 'user';
      },
    ): Promise<ActionExecutionResult> {
      const profilePolicy = deps.profilePolicyOf(ctx.profileId);
      const memoryEnabled = deps.memoryEnabledFor(ctx.profileId) && deps.memory.getSettings().enabled === true;
      const platformReady = deps.memoryEnabledFor(ctx.profileId) && deps.memory.getSettings().enabled === true
        && profilePolicy !== undefined && Number.isFinite(profilePolicy.timeoutMs) && (profilePolicy.timeoutMs ?? 0) > 0;
      const ownerAssert = ctx.ownerAssert ?? deps.ownerAssert;
      const baseDeclared = new Set(deps.profileOf(ctx.profileId).tools.map((tool) => tool.toLowerCase()));
      const declared = new Set([
        ...baseDeclared,
        ...(memoryEnabled ? ['memory_remember', 'memory_search', 'memory_forget'] : []),
      ]);
      const requestedTool = request.toolName.toLowerCase();
      const auditEarlyDenied = async (
        outcome: any, code: string, ruleId: string, reason: string,
      ): Promise<ActionExecutionResult> => {
        try {
          await (deps.audit as any).append({
            actor: deps.subject.userId, action: 'action.denied', resource: request.toolName,
            sessionId: ctx.sessionId, ruleId, capability: 'unknown', scope: 'system',
            decision: 'denied', payloadSummary: `${ruleId}: ${reason}`,
          });
        } catch {
          return auditFailedResult(request.requestId, outcome);
        }
        return deniedResult(request.requestId, outcome, code, ruleId, reason);
      };
      if (requestedTool.startsWith('memory_') && baseDeclared.has(requestedTool) && !memoryEnabled) {
        const outcome = { decision: 'deny' as const, ruleId: 'memory.disabled', reason: '记忆功能已关闭' };
        return auditEarlyDenied(outcome, 'MEMORY_DISABLED', outcome.ruleId, outcome.reason);
      }
      if (!declared.has(requestedTool)) {
        const outcome = { decision: 'deny' as const, ruleId: 'profile.tool-not-declared', reason: '工具未在当前 Profile 的 tools 中声明' };
        return auditEarlyDenied(outcome, 'TOOL_NOT_DECLARED', outcome.ruleId, outcome.reason);
      }
      if (!platformReady) {
        const outcome = { decision: 'deny' as const, ruleId: 'platform.not-ready', reason: '平台无法证明所需的执行边界' };
        return auditEarlyDenied(outcome, 'POLICY_DENIED', outcome.ruleId, outcome.reason);
      }
      const t = now();
      const grant: TaskGrant = {
        taskId: `memory:${ctx.sessionId}`, sessionId: ctx.sessionId, agentId: ctx.profileId, profileId: ctx.profileId,
        actorId: deps.subject.userId, unattended: false, planMode: 'execute', permissionMode: 'ask',
        workspaceRoot: '', workspaceIdentity: 'memory', inputRoots: [], scratchRoot: '',
        networkDomains: [], externalCapabilities: [], createdAt: t, expiresAt: t + profilePolicy!.timeoutMs! + 60_000,
      };
      let action: SecurityAction;
      try { action = await normalizer.normalize(request, grant); }
      catch (error: any) {
        if (error?.code === 'PRIVACY_REDACTED') {
          return deniedResult(
            request.requestId,
            { decision: 'deny', ruleId: 'privacy.redacted', reason: 'memory preview all redacted' },
            'PRIVACY_REDACTED', 'privacy.redacted', 'memory preview all redacted',
          );
        }
        return deniedResult(
          request.requestId,
          { decision: 'deny', ruleId: 'platform.action-invalid', reason: String(error?.message ?? error) },
          'ACTION_NORMALIZATION_FAILED', 'platform.action-invalid', String(error?.message ?? error),
        );
      }
      const outcome = evaluatePolicy({ action, grant, profilePolicy: profilePolicy!, platformReady: true, now: t });
      if (outcome.decision === 'deny') {
        if (!(await auditDenied(action, outcome.ruleId, outcome.reason))) return auditFailedResult(request.requestId, outcome);
        return deniedResult(request.requestId, outcome, 'POLICY_DENIED', outcome.ruleId, outcome.reason);
      }
      let canonical: Proposal | undefined;
      if (outcome.decision === 'ask') {
        const highRiskResource = action.resources.find((resource) => resource.highRiskReason);
        const submission: ProposalSubmission = {
          requestId: action.id,
          toolName: action.toolName,
          targetSystem: `platform:${action.capability}`,
          summary: action.presentation?.summary ?? action.reason,
          preview: {
            kind: 'text',
            lines: [...(action.presentation?.previewLines ?? []), ...(action.presentation?.details ?? [])].slice(0, 100),
          },
          ...(action.presentation ? { presentation: action.presentation } : {}),
          payload: action.payload,
          risk: outcome.risk ?? action.risk,
          executionMode: 'caller',
          auditMode: 'engine-action',
          capability: action.capability,
          resourceKind: action.resources[0]?.kind,
          memoryEligible: outcome.memoryEligible ?? null,
          ...(highRiskResource?.highRiskReason ? { highRiskCategory: highRiskResource.highRiskReason } : {}),
          timeoutMs: profilePolicy!.timeoutMs,
        };
        try {
          await auditActionDecision(deps.audit as any, {
            action, type: 'action.ask', ruleId: outcome.ruleId, detail: outcome.reason,
            actor: deps.subject.userId, risk: outcome.risk,
          });
        } catch {
          return { requestId: request.requestId, status: 'denied', decision: outcome, error: { code: 'AUDIT_FAILED', message: 'ask audit failed' } };
        }
        const decision = await deps.broker.request(
          submission,
          { sessionId: ctx.sessionId, profileId: ctx.profileId, proposalTaskId: grant.taskId },
          ownerAssert,
        );
        if (decision.code === 'PRIVACY_REDACTED') {
          if (!(await auditDenied(action, 'privacy.redacted', 'privacy redacted'))) return auditFailedResult(request.requestId, outcome);
          return { requestId: request.requestId, status: 'denied', decision: outcome, error: { code: 'PRIVACY_REDACTED', message: 'privacy redacted' } };
        }
        if (decision.approved !== true) {
          const revoked = decision.code === 'TASK_REVOKED' || decision.cancelReason === 'task-revoked' || decision.cancelReason === 'owner-inactive';
          const code = revoked ? 'TASK_REVOKED' : decision.status === 'expired' ? 'EXPIRED' : decision.status === 'denied' ? 'USER_DENIED' : 'APPROVAL_INVALIDATED';
          const ruleId = revoked ? 'task-grant.revoked' : code === 'APPROVAL_INVALIDATED' ? 'approval.invalidated' : code === 'USER_DENIED' ? 'user.denied' : 'approval.expired';
          if (!(await auditDenied(action, ruleId, code))) return auditFailedResult(request.requestId, outcome);
          return deniedResult(request.requestId, outcome, code, ruleId, decision.reason ?? code);
        }
        const pid = decision.proposalId;
        if (typeof pid !== 'string' || pid.length === 0) {
          if (!(await auditDenied(action, 'approval.invalidated', 'missing proposalId'))) return auditFailedResult(request.requestId, outcome);
          return deniedResult(request.requestId, outcome, 'APPROVAL_INVALIDATED', 'approval.invalidated', 'approval proposal id missing');
        }
        canonical = deps.getProposal(pid);
        if (!canonical) {
          if (!(await auditDenied(action, 'approval.invalidated', 'proposal missing'))) return auditFailedResult(request.requestId, outcome);
          return deniedResult(request.requestId, outcome, 'APPROVAL_INVALIDATED', 'approval.invalidated', 'approval proposal missing');
        }
        const checked = validateApproval({
          kind: 'engine-initial', proposal: canonical, action,
          expectedRisk: outcome.risk ?? action.risk, expectedPayloadHash: action.payloadHash,
          decision, allowedScopes: ['once'],
          audit: { containsValue: (value) => deps.audit.containsValue(value) },
        });
        if (!checked.ok) {
          if (!(await auditDenied(action, checked.ruleId, checked.code))) return auditFailedResult(request.requestId, outcome);
          return deniedResult(request.requestId, outcome, checked.code, checked.ruleId, checked.message);
        }
        try {
          await auditActionDecision(deps.audit as any, {
            action, type: 'action.approved', ruleId: outcome.ruleId, detail: 'approved', decision: 'approved',
          });
        } catch {
          await auditActionDecision(deps.audit as any, {
            action, type: 'action.denied', ruleId: 'audit.failed', detail: 'approved audit failed', decision: 'denied',
          }).catch(() => {});
          return deniedResult(request.requestId, outcome, 'AUDIT_FAILED', 'audit.failed', 'approved audit failed');
        }
      }
      const execAction = canonical
        ? { ...action, payload: canonical.payload, payloadHash: canonical.payloadHash }
        : action;
      const result = await executeMemoryToolAction(execAction, {
        service: deps.memory, audit: deps.audit as any, actor: deps.subject.userId,
        sessionId: ctx.sessionId, profileId: ctx.profileId,
        ...(ctx.workspacePath !== undefined ? { workspacePath: ctx.workspacePath } : {}),
        ...(ctx.workspaceKind !== undefined ? { workspaceKind: ctx.workspaceKind } : {}),
        assertOwner: ownerAssert,
      });
      if ('failure' in result) {
        const f = result.failure;
        try {
          await auditActionDecision(deps.audit as any, {
            action: execAction, type: f.decision === 'denied' ? 'action.denied' : 'action.failed',
            ruleId: f.ruleId, detail: f.code, decision: f.decision,
          });
        } catch { return auditFailedResult(request.requestId, outcome); }
        return {
          requestId: request.requestId,
          status: f.decision === 'denied' ? 'denied' : 'failed',
          decision: outcome,
          error: { code: f.code, message: f.message },
        };
      }
      return { requestId: request.requestId, status: 'executed', decision: outcome, result: result.result };
    },
  };
}
