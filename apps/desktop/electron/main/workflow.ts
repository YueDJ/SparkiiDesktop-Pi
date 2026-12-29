import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  LinearRunner, type ActionExecutionResult, type ProposalDecision, type RunContext,
  type RuntimeActionRequest, type WorkflowDef,
} from '@sparkii/agent-host';
import type { Proposal, ProposalSubmission } from '@sparkii/approval';
import type { ModelTask } from '@sparkii/model-router';
import type { Runtime } from './runtime.js';
import type { Logger } from './logger.js';
import type { TaskAdmissionToken } from './security/task-lifecycle.js';
import { buildAgentSaddle } from './saddle.js';
import { allocateAutoWorkspace } from './workspace.js';
import { loadSettings, type AppSettings } from './settings.js';
import { profilePoolMeta } from './pool-meta.js';
import { LOCAL_FALLBACK_DISABLED_MESSAGE, PLATFORM_CONFIG_UNAVAILABLE_MESSAGE, PLATFORM_PROVIDER_ID } from './platform-llm.js';
import { stripDoneSentinelsForProvider } from '@sparkii/ui/trailing-sentinel';
import { recordErrorSafe } from './error-store.js';

export interface BrokerMeta {
  sessionId: string;
  profileId: string;
  taskId?: string;
  proposalTaskId?: string;
  admission?: TaskAdmissionToken;
}

export function createBroker(rt: Runtime, getWindow: () => BrowserWindow | null) {
  const resolvers = new Map<string, {
    resolve: (d: ProposalDecision) => void;
    timer: ReturnType<typeof setTimeout>;
    meta: BrokerMeta;
    assertBinding?: () => void;
  }>();
  const settle = (id: string, decision: Omit<ProposalDecision, 'proposalId'>) => {
    const entry = resolvers.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    if (!ownerActive(entry.meta, entry.assertBinding)) {
      const base = decision.code ? decision : { ...decision, cancelReason: 'owner-inactive' as const, code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' };
      entry.resolve({ ...base, approved: false, status: 'denied', proposalId: id });
      resolvers.delete(id);
      return;
    }
    entry.resolve({ ...decision, proposalId: id });
    resolvers.delete(id);
  };
  const bindingActive = (assertBinding?: () => void): boolean => {
    if (!assertBinding) return true;
    try { assertBinding(); return true; } catch { return false; }
  };
  const ownerActive = (meta: BrokerMeta, assertBinding?: () => void): boolean => {
    if (!bindingActive(assertBinding)) return false;
    const lifecycle = rt.security?.taskLifecycle;
    if (lifecycle && typeof lifecycle.owner === 'function') {
      const owner = lifecycle.owner(meta.sessionId);
      if (!owner) return false;
      if (meta.taskId && owner.taskId !== meta.taskId) return false;
      if (meta.admission && owner.admission !== meta.admission) return false;
      return true;
    }
    if (meta.taskId && rt.security?.taskLifecycle.active(meta.sessionId)?.taskId !== meta.taskId) return false;
    if (meta.admission && rt.security?.taskLifecycle.currentAdmission?.(meta.sessionId) !== meta.admission) return false;
    return true;
  };
  if (typeof rt.gate.onProposalInvalidated === 'function') {
    rt.gate.onProposalInvalidated((proposal) => {
      settle(proposal.id, { approved: false, status: 'denied' });
    });
  }
  return {
    async request(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> {
      try { assertBinding?.(); }
      catch { return { approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' }; }
      let admissionActive = true;
      if (meta.admission) {
        const owner = rt.security?.taskLifecycle.owner(meta.sessionId);
        admissionActive = false;
        if (owner && owner.admission === meta.admission && (!meta.taskId || owner.taskId === meta.taskId)) {
          try {
            rt.security!.taskLifecycle.assertCurrentAdmission(meta.sessionId, meta.admission);
            admissionActive = true;
          } catch { admissionActive = false; }
        }
      }
      if (!admissionActive) {
        return { approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' };
      }
      let p: Proposal;
      try {
        p = await rt.gate.submit(req, { profileId: meta.profileId, sessionId: meta.sessionId, actor: rt.subject?.userId ?? 'agent', taskId: meta.proposalTaskId ?? meta.taskId });
      } catch (error) {
        const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
        if (code === 'AUDIT_FAILED') {
          return { approved: false, status: 'denied', cancelReason: 'privacy-redacted', code: 'AUDIT_FAILED', ruleId: 'audit.failed', reason: error instanceof Error ? error.message : 'audit failed' };
        }
        throw error;
      }
      const auditCheck = typeof rt.audit?.containsValue === 'function' ? rt.audit.containsValue(p) : false;
      if (p.privacyRedacted || auditCheck) {
        return { approved: false, proposalId: p.id, status: 'denied', code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted', cancelReason: 'privacy-redacted' };
      }
      if (!ownerActive(meta, assertBinding)) {
        try { if (typeof rt.gate.cancelPending === 'function') await rt.gate.cancelPending(p.id, 'owner-inactive'); } catch { /* broker resolves denied without throwing */ }
        return { approved: false, proposalId: p.id, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' };
      }
      getWindow()?.webContents.send('sparkii:event:approval', p);
      return new Promise<ProposalDecision>((resolve) => {
        const timeoutMs = p.timeoutMs ?? rt.profileOf(meta.profileId).profile.security.approval.timeoutMs;
        const deadline = (p.createdAt ?? Date.now()) + timeoutMs;
        const entry = {
          resolve,
          timer: undefined as unknown as ReturnType<typeof setTimeout>,
          meta,
          assertBinding,
        };
        const scheduleExpiry = (delayMs: number): void => {
          entry.timer = setTimeout(() => {
            void rt.gate.expire(p.id).then((expired) => {
              if (expired?.status === 'pending') {
                // setTimeout 按单调时钟计时，可能比 Date.now 算出的 deadline 早 1ms 触发，
                // 此时 gate.expire 依契约原样返回 pending。必须按剩余时间重排，
                // 否则 resolver 丢失、等待审批的调用方会永久挂起。
                if (resolvers.get(p.id) === entry) scheduleExpiry(Math.max(1, deadline - Date.now()));
                return;
              }
              if (expired?.status === 'expired' && ownerActive(meta, assertBinding)) {
                getWindow()?.webContents.send('sparkii:event:approval', expired);
              }
              if (!expired || expired.status === 'expired') {
                settle(p.id, { approved: false, status: 'expired', cancelReason: 'timeout' });
              }
            }).catch(() => {
              // 审计或过期失败也必须结算等待中的请求（fail-closed），不能让它永久 pending。
              settle(p.id, { approved: false, status: 'expired', cancelReason: 'timeout' });
            });
          }, Math.max(0, delayMs));
        };
        resolvers.set(p.id, entry);
        scheduleExpiry(deadline - Date.now());
      });
    },
    async route(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> {
      try { assertBinding?.(); }
      catch { return { approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' }; }
      if (['bash', 'edit', 'write', 'delete', 'move'].includes(req.toolName)) {
        void rt.audit?.append({
          actor: rt.subject?.userId ?? 'agent', action: 'execution.blocked', resource: req.toolName,
          payloadSummary: 'runtime action protocol required', sessionId: meta.sessionId,
        });
        return { approved: false, proposalId: req.requestId, status: 'denied', cancelReason: 'user-denied', code: 'USER_DENIED', ruleId: 'runtime.action-protocol-required', reason: 'runtime action protocol required' };
      }
      return this.request(req, meta, assertBinding);
    },
    ownerTaskId(id: string): string | undefined {
      return resolvers.get(id)?.meta.taskId ?? rt.gate.get?.(id)?.taskId;
    },
    assertOwner(id: string): void {
      const entry = resolvers.get(id);
      if (entry) {
        if (ownerActive(entry.meta, entry.assertBinding)) return;
      } else {
        const proposal = rt.gate.get?.(id);
        const taskId = proposal?.taskId;
        const lifecycle = rt.security?.taskLifecycle;
        if (proposal && taskId) {
          if (lifecycle && typeof lifecycle.owner === 'function') {
            if (lifecycle.owner(proposal.sessionId)?.taskId === taskId) return;
          } else if (lifecycle?.active(proposal.sessionId)?.taskId === taskId) return;
        }
      }
      throw new Error(`approval ${id} owner is no longer active`);
    },
    decide(id: string, decision: Omit<ProposalDecision, 'proposalId'>) {
      if (decision.approved && typeof rt.gate.get === 'function') {
        const proposal = rt.gate.get(id);
        if (!proposal || proposal.privacyRedacted || (proposal.status !== 'approved' && proposal.status !== 'executed')) {
          settle(id, { approved: false, status: 'denied' });
          return;
        }
      }
      settle(id, decision);
    },
    async cancelSession(sessionId: string, reason: string): Promise<void> {
      const cancelled = typeof rt.gate.cancelSession === 'function' ? await rt.gate.cancelSession(sessionId, reason) : [];
      for (const proposal of cancelled) getWindow()?.webContents.send('sparkii:event:approval', proposal);
      for (const [id, entry] of [...resolvers.entries()]) {
        if (entry.meta.sessionId !== sessionId) continue;
        clearTimeout(entry.timer);
        entry.resolve({ approved: false, proposalId: id, status: 'denied', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' });
        resolvers.delete(id);
      }
    },
    async cancelTask(taskId: string, reason: string): Promise<void> {
      const cancelled = typeof rt.gate.cancelTask === 'function' ? await rt.gate.cancelTask(taskId, reason) : [];
      for (const proposal of cancelled) getWindow()?.webContents.send('sparkii:event:approval', proposal);
      for (const [id, entry] of [...resolvers.entries()]) {
        if (entry.meta.taskId !== taskId) continue;
        clearTimeout(entry.timer);
        entry.resolve({ approved: false, proposalId: id, status: 'denied', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' });
        resolvers.delete(id);
      }
    },
  };
}

function localFallbackBlockMessage(platformLlm?: Runtime['platformLlm']): string {
  if (platformLlm?.view?.()?.state === 'unavailable' && platformLlm.localFallback?.() === 'on') {
    return PLATFORM_CONFIG_UNAVAILABLE_MESSAGE;
  }
  return LOCAL_FALLBACK_DISABLED_MESSAGE;
}

function localProviderOf(settings: AppSettings): string {
  const configured = settings.activeProviderId ?? 'deepseek';
  return configured === PLATFORM_PROVIDER_ID ? 'deepseek' : configured;
}

export function resolveModelTarget(
  settings: AppSettings,
  task: ModelTask,
  platformTarget?: { provider: string; modelId: string } | null,
  platformBlocksLocal?: boolean,
): { provider: string; modelId: string } | null {
  if (platformTarget) return platformTarget;
  if (platformBlocksLocal) return null;
  const provider = localProviderOf(settings);
  const routes = settings.routes ?? {};
  const modelId = routes[task] || routes.default || settings.defaultModel || '';
  if (!modelId) return null;
  return { provider, modelId };
}

export function resolveSessionModel(
  settings: AppSettings,
  rec: { model: string | null } | null | undefined,
  platformTarget?: { provider: string; modelId: string } | null,
  platformBlocksLocal?: boolean,
): { provider: string; modelId: string } | null {
  if (platformTarget) return platformTarget;
  if (platformBlocksLocal) return null;
  const provider = localProviderOf(settings);
  if (rec?.model) {
    const slash = rec.model.indexOf('/');
    const recProvider = slash >= 0 ? rec.model.slice(0, slash) : provider;
    const modelId = slash >= 0 ? rec.model.slice(slash + 1) : rec.model;
    // A-state 会话落盘的 sparkii-gateway/<id> 在离开 A 态后不再可用：视为未指定，回退本地默认。
    if (recProvider === PLATFORM_PROVIDER_ID) return resolveModelTarget(settings, 'chat');
    return { provider: recProvider, modelId };
  }
  return resolveModelTarget(settings, 'chat');
}

export function modelTargetKey(target: { provider: string; modelId: string }): string {
  return `${target.provider}/${target.modelId}`;
}

export function resolveThinkingLevel(
  settings: AppSettings,
  rec: { thinkingLevel: string | null } | null | undefined,
  target: { provider: string; modelId: string } | null,
): string | null {
  if (rec?.thinkingLevel) return rec.thinkingLevel;
  if (target) {
    const remembered = settings.modelThinkingLevels?.[`${target.provider}/${target.modelId}`];
    if (remembered) return remembered;
  }
  return settings.defaultThinkingLevel ?? null;
}

export async function applyThinkingLevel(
  client: { send: (command: any) => Promise<{ success: boolean; error?: string }> },
  level: string | null,
  assertBinding?: () => void,
): Promise<void> {
  if (!level) return;
  assertBinding?.();
  const resp = await client.send({ type: 'set_thinking_level', level });
  assertBinding?.();
  if (!resp.success) throw new Error(`cannot set thinking level ${level}: ${resp.error ?? 'unknown'}`);
}

export async function selectModel(
  rt: Runtime,
  task: ModelTask,
  sessionId: string,
  override?: string | null,
  assertBinding?: () => void,
): Promise<{ provider: string; modelId: string } | null> {
  assertBinding?.();
  const client = rt.pool.get(sessionId);
  if (!client) throw new Error(`unknown session ${sessionId}`);
  const settings = await loadSettings(rt.dataDir);
  assertBinding?.();
  const platformTarget = rt.platformLlm?.activeModelTarget?.() ?? null;
  if (!platformTarget && rt.platformLlm?.blocksLocalFallback?.()) {
    throw new Error(localFallbackBlockMessage(rt.platformLlm));
  }
  const chosen = override ?? rt.chatSessions?.get?.(sessionId)?.model ?? null;
  let provider: string;
  let modelId: string;
  if (platformTarget) {
    provider = platformTarget.provider;
    modelId = platformTarget.modelId;
  } else if (chosen) {
    const slash = chosen.indexOf('/');
    if (slash >= 0) {
      provider = chosen.slice(0, slash);
      modelId = chosen.slice(slash + 1);
    } else {
      provider = localProviderOf(settings);
      modelId = chosen;
    }
    if (provider === PLATFORM_PROVIDER_ID) {
      const fallback = resolveModelTarget(settings, task, null, false);
      if (!fallback) return null;
      provider = fallback.provider;
      modelId = fallback.modelId;
    }
  } else {
    const target = resolveModelTarget(settings, task, null, rt.platformLlm?.blocksLocalFallback?.() ?? false);
    if (!target) return null;
    provider = target.provider;
    modelId = target.modelId;
  }
  if (provider === PLATFORM_PROVIDER_ID) {
    await rt.syncPiModelConfig?.();
    assertBinding?.();
  }
  const apiKey = await rt.keyFor(provider);
  assertBinding?.();
  if (apiKey) {
    assertBinding?.();
    const keyResp = await client.send({ type: 'set_api_key', provider, apiKey });
    assertBinding?.();
    if (!keyResp.success) throw new Error(`cannot set api key for ${provider}: ${keyResp.error ?? 'unknown'}`);
  }
  assertBinding?.();
  const resp = await client.send({ type: 'set_model', provider, modelId });
  assertBinding?.();
  if (!resp.success) throw new Error(`cannot select model ${provider}/${modelId}: ${resp.error ?? 'unknown'}`);
  return { provider, modelId };
}

function assistantTextFromMessage(message: unknown, fallbackProvider?: string): string {
  const rec = message && typeof message === 'object' ? message as Record<string, unknown> : {};
  const content = rec.content;
  const provider = typeof rec.provider === 'string' ? rec.provider : fallbackProvider;
  if (typeof content === 'string') return stripDoneSentinelsForProvider(content, provider);
  if (Array.isArray(content)) {
    const text = content
      .map((block) => {
        const b = block && typeof block === 'object' ? block as Record<string, unknown> : {};
        return b.type === 'text' ? String(b.text ?? '') : '';
      })
      .join('');
    return stripDoneSentinelsForProvider(text, provider);
  }
  return typeof rec.text === 'string' ? stripDoneSentinelsForProvider(rec.text, provider) : '';
}

export async function sendPromptForSession(
  rt: Runtime,
  text: string,
  task: ModelTask,
  sessionId: string,
  assertOriginalBinding?: () => void,
  onPromptSend?: () => void,
  expectedAdmission?: TaskAdmissionToken,
): Promise<string> {
  assertOriginalBinding?.();
  const binding = rt.pool.getBinding(sessionId);
  if (!binding) throw new Error(`unknown session ${sessionId}`);
  const client = binding.client;
  const lease = binding.lease;
  const assertBinding = (): void => {
    assertOriginalBinding?.();
    const current = rt.pool.getBinding(sessionId);
    if (rt.pool.get(sessionId) !== client || current?.client !== client || current.lease !== lease) {
      throw new Error(`session ${sessionId} is no longer bound`);
    }
  };
  const rec = rt.chatSessions?.get?.(sessionId);
  const target = await selectModel(rt, task, sessionId, rec?.model, assertBinding);
  assertBinding();
  if (target) {
    const settings = await loadSettings(rt.dataDir);
    assertBinding();
    await applyThinkingLevel(client, resolveThinkingLevel(settings, rec, target), assertBinding);
  }
  assertBinding();

  let acc = '';
  let off = () => {};
  let settled = false;
  let terminalError: Error | undefined;
  let finish!: (err?: Error) => void;
  let timer!: ReturnType<typeof setTimeout>;
  const done = new Promise<void>((resolve) => {
    finish = (err) => {
      if (err) terminalError ??= err;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      off();
      resolve();
    };
    timer = setTimeout(() => finish(new Error('prompt timeout')), 300_000);
  });
  assertBinding();
  let promptId: string | undefined;
  let pendingErrorPromptId: string | undefined;
  let pendingError: Error | undefined;
  const applyPendingError = (): void => {
    if (promptId && pendingErrorPromptId === promptId && pendingError) finish(pendingError);
  };
  off = client.onEvent((e) => {
    try {
      assertBinding();
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if ((e.type === 'message_update' || e.type === 'message_end') && e.message) {
      acc = assistantTextFromMessage(e.message, target?.provider);
    }
    // Pi 在有界重试前也会派发 agent_end（带 willRetry:true），只有非重试的 agent_end 才是本轮终态。
    if (e.type === 'agent_settled' || (e.type === 'agent_end' && e.willRetry !== true)) finish();
    if (e.type === 'prompt_error') {
      const error = new Error(String(e.error ?? 'prompt failed'));
      if (!promptId) {
        pendingErrorPromptId = typeof e.promptId === 'string' ? e.promptId : undefined;
        pendingError = error;
      } else if (e.promptId === promptId) {
        finish(error);
      }
    }
  });

  try {
    assertBinding();
    if (!rt.promptTurn) throw new Error('Main prompt-turn lane is unavailable');
    const turnResult = await rt.promptTurn({
      sessionId,
      text,
      expectedAdmission,
      retainTask: true,
      onPromptSend,
      onPromptId: (id: string) => {
        promptId = id;
        applyPendingError();
      },
      waitForSettled: true,
    }) as { promptId?: string } | undefined;
    if (!promptId) promptId = turnResult?.promptId;
    applyPendingError();
    assertBinding();
    finish();
  } catch (error) {
    finish(error instanceof Error ? error : new Error(String(error)));
  }

  await done;
  // An event can settle before send() completes. Keep a later binding failure
  // fatal instead of letting the already-resolved done promise hide it.
  if (terminalError) throw terminalError;
  assertBinding();
  return acc;
}

export async function runTool(
  rt: Runtime,
  broker: ReturnType<typeof createBroker>,
  toolName: string,
  args: unknown,
  sessionId: string,
  profileId: string,
  assertBinding?: () => void,
  owner?: { taskId?: string; admission?: TaskAdmissionToken },
  hooks?: WorkflowRunHooks,
  allowedTools: ReadonlySet<string> = new Set([toolName]),
): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }> {
  assertBinding?.();
  if (!hooks?.routeAction) {
    return { ok: false, error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED', message: 'workflow routeAction hook is required' } };
  }
  const request: RuntimeActionRequest = {
    requestId: randomUUID(), toolCallId: randomUUID(), toolName, args: (args ?? {}) as Record<string, unknown>,
  };
  const result = await hooks.routeAction(request, owner ?? {}, allowedTools);
  assertBinding?.();
  if (result.status === 'executed') {
    const stripImagesDeep = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(stripImagesDeep);
      if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
          if (key === 'images') continue;
          out[key] = stripImagesDeep(item);
        }
        return out;
      }
      return value;
    };
    const payload = stripImagesDeep(result.result) as { ok?: unknown; data?: unknown } | undefined;
    if (payload && typeof payload === 'object' && payload.ok === true && 'data' in payload) {
      return payload as { ok: boolean; data?: unknown };
    }
    return { ok: true, data: payload };
  }
  return {
    ok: false,
    error: result.error ?? {
      code: result.status === 'denied' ? 'ACTION_DENIED' : 'ACTION_FAILED',
      message: result.decision.reason,
    },
  };
}

/** Workflow saddle only exposes tool-step refs plus read. Other agent tools stay on the executor. */
/** B7：contract-review engine 不向模型暴露工具；无 steps 的 v2 def 不崩。 */
export function workflowRuntimeTools(agentTools: string[], def: WorkflowDef): string[] {
  if (def.engine === 'contract-review') return [];
  const steps = def.steps ?? [];
  const stepTools = new Set(steps.filter((s) => s.type === 'tool').map((s) => s.ref));
  return agentTools.filter((t) => stepTools.has(t) || t === 'read');
}

export function resolveWorkflowTemplates(def: WorkflowDef): WorkflowDef {
  const steps = def.steps ?? [];
  if (steps.length === 0) return { ...def, steps: [] };
  return {
    ...def,
    steps: steps.map((step) => {
      if (step.type === 'skill' && step.ref) {
        return { ...step, template: `/skill:${step.ref}` };
      }
      if (step.type === 'llm' && step.template) {
        return { ...step, template: `/skill:${step.template}` };
      }
      return step;
    }),
  };
}

export interface WorkflowRunHooks {
  onReady?: (
    sessionId: string,
    slot: Awaited<ReturnType<Runtime['pool']['acquire']>>,
    bindingLease: number,
  ) => TaskAdmissionToken | undefined | void | Promise<TaskAdmissionToken | undefined | void>;
  beforeRelease?: (
    sessionId: string,
    bindingLease: number,
    admission?: TaskAdmissionToken,
  ) => boolean | void | Promise<boolean | void>;
  logger?: Pick<Logger, 'log'>;
  routeAction?: (request: RuntimeActionRequest, owner: { taskId?: string; admission?: TaskAdmissionToken }, allowedTools: ReadonlySet<string>) => Promise<ActionExecutionResult>;
}

export function createWorkflowRouteAction(deps: {
  getActiveSessionId(): string | undefined;
  assertTaskOwner(sessionId: string, expected: { taskId: string; admission?: TaskAdmissionToken }, kind: 'action'): void;
  audit: { append(event: Record<string, unknown>): Promise<unknown> };
  actor?: () => string;
  actionRouter?: { route(request: RuntimeActionRequest, sessionId: string, admission?: TaskAdmissionToken, ownerAssert?: () => void): Promise<ActionExecutionResult> } | null;
}): NonNullable<WorkflowRunHooks['routeAction']> {
  return async (request, owner, allowedTools) => {
    const sid = deps.getActiveSessionId();
    const denied = (code: string, ruleId: string, reason: string, message = reason): ActionExecutionResult => ({
      requestId: request.requestId,
      status: 'denied',
      decision: { decision: 'deny', ruleId, reason },
      error: { code, message },
    });
    if (!sid) return denied('TASK_REVOKED', 'task-grant.revoked', 'workflow session missing');
    if (!owner.taskId) return denied('TASK_REVOKED', 'task-grant.revoked', 'workflow task missing');
    const expectedOwner = { taskId: owner.taskId, admission: owner.admission };
    const taskRevoked = (error: unknown) => denied(
      'TASK_REVOKED', 'task-grant.revoked',
      error instanceof Error ? error.message : 'workflow task owner is no longer active',
    );
    try { deps.assertTaskOwner(sid, expectedOwner, 'action'); }
    catch (error) { return taskRevoked(error); }
    const auditDenied = async (ruleId: string, detail: string): Promise<void> => {
      try {
        await deps.audit.append({
          actor: deps.actor?.() ?? 'agent', action: 'action.denied', resource: request.toolName,
          sessionId: sid, ruleId, capability: 'unknown', scope: 'system',
          decision: 'denied', payloadSummary: `${ruleId}: ${detail}`,
        });
      } catch { /* best effort for deny audit */ }
    };
    if (!allowedTools.has(request.toolName)) {
      await auditDenied('workflow.tool-not-allowed', 'step tool outside workflow subset');
      return denied('WORKFLOW_TOOL_NOT_ALLOWED', 'workflow.tool-not-allowed', '工具不在 workflow 允许子集中', 'workflow tool not allowed');
    }
    const workflowOwnerAssert = (): void => {
      deps.assertTaskOwner(sid, expectedOwner, 'action');
    };
    if (!deps.actionRouter) {
      await auditDenied('platform.security-unavailable', 'security unavailable');
      return denied('SECURITY_UNAVAILABLE', 'platform.security-unavailable', 'Main security layer is unavailable', 'security unavailable');
    }
    let result: ActionExecutionResult;
    try {
      result = await deps.actionRouter.route(request, sid, owner.admission, workflowOwnerAssert);
    } catch (error) {
      try { deps.assertTaskOwner(sid, expectedOwner, 'action'); }
      catch (ownerError) { return taskRevoked(ownerError); }
      throw error;
    }
    try { deps.assertTaskOwner(sid, expectedOwner, 'action'); }
    catch (error) { return taskRevoked(error); }
    return result;
  };
}

export async function runWorkflow(
  rt: Runtime,
  getWindow: () => BrowserWindow | null,
  input: Record<string, unknown>,
  broker: ReturnType<typeof createBroker>,
  profileId: string,
  opts: WorkflowRunHooks | undefined,
  documentsDir: string,
): Promise<string> {
  const pr = rt.profileOf(profileId);
  const agent = rt.agentOf(profileId);
  const rawDef = pr.profile.agent.workflow as unknown as WorkflowDef;
  const runtimeAgent = { ...agent, tools: workflowRuntimeTools(agent.tools, rawDef) };
  const requested = typeof input.workspacePath === 'string' && input.workspacePath.trim()
    ? input.workspacePath
    : undefined;
  const workspacePath = requested ?? allocateAutoWorkspace(documentsDir, profileId).workspacePath;
  const sessionModel = typeof input.model === 'string' && input.model.trim() ? input.model : null;
  const sessionThinking = typeof input.thinkingLevel === 'string' && input.thinkingLevel.trim()
    ? input.thinkingLevel
    : null;
  const settings = await loadSettings(rt.dataDir);
  const platformTarget = rt.platformLlm?.activeModelTarget?.() ?? null;
  const target = resolveSessionModel(settings, sessionModel ? { model: sessionModel } : null, platformTarget, rt.platformLlm?.blocksLocalFallback?.() ?? false);
  if (!target && rt.platformLlm?.blocksLocalFallback?.()) throw new Error(localFallbackBlockMessage(rt.platformLlm));
  if (target?.provider === PLATFORM_PROVIDER_ID) await rt.syncPiModelConfig?.();
  const thinkingLevel = sessionThinking ?? resolveThinkingLevel(settings, { thinkingLevel: sessionThinking }, target);
  const tempKey = `new:${randomUUID()}`;
  const slot = await rt.pool.acquire(tempKey, {
    saddle: buildAgentSaddle(
      runtimeAgent,
      join(rt.dataDir, 'sessions', tempKey),
      workspacePath,
      target ?? undefined,
      thinkingLevel,
      undefined,
      false,
      rt.externalServices?.definitions(),
    ),
    meta: profilePoolMeta(rt, profileId),
  });

  const binding = rt.pool.getBinding(tempKey);
  if (!binding) {
    await rt.pool.release(tempKey);
    throw new Error(`unknown session ${tempKey}`);
  }
  const bindingLease = binding.lease;
  const ownsBinding = (sessionId: string): boolean => {
    const current = rt.pool.getBinding(sessionId);
    return rt.pool.get(sessionId) === slot.client
      && current?.lease === bindingLease;
  };
  const assertBinding = (sessionId: string): void => {
    if (!ownsBinding(sessionId)) throw new Error(`session ${sessionId} is no longer bound`);
  };
  const workflowOwnsAdmission = (): boolean => {
    if (!sessionId || !ownsBinding(sessionId)) return false;
    const current = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
    return workflowAdmission ? current === workflowAdmission : current === undefined;
  };
  const admissionSafeAfterCleanup = (): boolean => {
    if (!sessionId || !ownsBinding(sessionId)) return false;
    const current = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
    return workflowAdmission
      ? current === workflowAdmission || current === undefined
      : current === undefined;
  };
  let sessionId: string | undefined;
  let sessionFile: string | undefined;
  let workflowAdmission: TaskAdmissionToken | undefined;
  try {
    assertBinding(tempKey);
    const freshResp = await slot.client.send({ type: 'new_session' });
    assertBinding(tempKey);
    if (!freshResp.success) throw new Error(freshResp.error ?? 'new_session failed');
    const stateResp = await slot.client.send({ type: 'get_state' });
    assertBinding(tempKey);
    if (!stateResp.success) throw new Error(stateResp.error ?? 'get_state failed');
    sessionId = (stateResp.data as { sessionId?: string } | undefined)?.sessionId;
    sessionFile = (stateResp.data as { sessionFile?: string } | undefined)?.sessionFile;
    if (!sessionId) throw new Error('runtime did not provide a session id');
    rt.pool.renameSession(tempKey, sessionId);
    assertBinding(sessionId);

    const inputFiles = Array.isArray(input?.documents) ? JSON.stringify(input.documents) : null;
    rt.chatSessions?.create?.({
      id: sessionId,
      profileId,
      kind: 'workflow',
      currentStep: null,
      workspaceKind: input.workspaceKind === 'user' ? 'user' : 'auto',
      workspacePath,
      model: sessionModel ?? (target ? modelTargetKey(target) : null),
      thinkingLevel: sessionThinking ?? thinkingLevel,
      inputs: inputFiles,
      piSessionFile: sessionFile ?? null,
    });
    workflowAdmission = (await opts?.onReady?.(sessionId, slot, bindingLease)) ?? undefined;
    assertBinding(sessionId);
    if (workflowAdmission) rt.security?.taskLifecycle.assertCurrentAdmission?.(sessionId, workflowAdmission);
  } catch (err) {
    let mayRelease = sessionId ? workflowOwnsAdmission() : ownsBinding(tempKey);
    if (sessionId && mayRelease) {
      const released = await opts?.beforeRelease?.(sessionId, bindingLease, workflowAdmission);
      mayRelease = released !== false && admissionSafeAfterCleanup();
    }
    if (!mayRelease) throw err;
    await rt.pool.release(sessionId ?? tempKey, bindingLease);
    throw err;
  }

  const readySessionId = sessionId;
  const workflowTaskId = rt.security?.taskLifecycle.active(readySessionId)?.taskId;
  assertBinding(readySessionId);
  void runWorkflowLoop(rt, getWindow, slot, broker, pr, readySessionId, profileId, input, opts, bindingLease, workflowAdmission, workflowTaskId).catch((error) => {
    if (!ownsBinding(readySessionId)) return;
    void opts?.logger?.log({
      level: 'error',
      msg: 'workflow loop crashed',
      ctx: { sessionId: readySessionId, error: error instanceof Error ? error.message : String(error) },
    });
  });
  return readySessionId;
}

function profileDisplayName(pr: ReturnType<Runtime['profileOf']>): string {
  const manifest = pr.profile.manifest as { displayName?: string; name?: string };
  return manifest.displayName ?? manifest.name ?? '';
}

function outputByteLength(output: unknown): number {
  if (output === undefined) return 0;
  try {
    return Buffer.byteLength(typeof output === 'string' ? output : JSON.stringify(output) ?? '', 'utf8');
  } catch {
    return -1;
  }
}

/**
 * 步骤行写入器。成功记 debug；失败必须暴露：
 * Logger.error（只记 output 字节数，不写整份 output）+ 错误中心恰好一行（主进程唯一写入者，
 * 同一 `errorId` 经现有 chat-event 通知窗口）+ 尽量补一条很小的 failed end，然后停循环。
 */
function createStepJournal(
  rt: Runtime,
  getWindow: () => BrowserWindow | null,
  slot: Awaited<ReturnType<Runtime['pool']['acquire']>>,
  pr: ReturnType<Runtime['profileOf']>,
  sessionId: string,
  bindingLease: number,
  logger?: Pick<Logger, 'log'>,
  admission?: TaskAdmissionToken,
) {
  const ownsBinding = (): boolean => {
    const current = rt.pool.getBinding(sessionId);
    return rt.pool.get(sessionId) === slot.client
      && current?.lease === bindingLease
      && (!admission || rt.security?.taskLifecycle.currentAdmission?.(sessionId) === admission);
  };
  const append = async (customType: string, data: Record<string, unknown>): Promise<void> => {
    if (!ownsBinding()) throw new Error(`session ${sessionId} is no longer bound`);
    const resp = await slot.client?.send?.({ type: 'append_workflow_entry', customType, data });
    if (!ownsBinding()) throw new Error(`session ${sessionId} is no longer bound`);
    if (!resp?.success) throw new Error(resp?.error ?? 'append_workflow_entry failed');
    void logger?.log({
      level: 'debug',
      msg: 'workflow entry appended',
      ctx: { sessionId, stepId: String(data.stepId ?? ''), customType },
    });
  };

  const report = (customType: string, data: Record<string, unknown>, error: unknown): void => {
    if (!ownsBinding()) return;
    const message = error instanceof Error ? error.message : String(error);
    void logger?.log({
      level: 'error',
      msg: 'workflow entry append failed',
      ctx: {
        sessionId,
        stepId: String(data.stepId ?? ''),
        customType,
        error: message,
        outputBytes: outputByteLength(data.output),
      },
    });
    const source = profileDisplayName(pr);
    const text = `步骤记录写入失败（${String(data.stepId ?? '')}）：${message}`;
    let errorId: string = randomUUID();
    let problemCode: string | undefined;
    let traceId: string | undefined;
    let fingerprint: string | undefined;
    let errorRecord: unknown;
    if (rt.errors) {
      const rec = recordErrorSafe(rt.errors, { id: errorId, message: text, source, component: 'workflow', errorCode: 'WORKFLOW_ENTRY_APPEND_FAILED', sessionId });
      errorId = rec.errorId;
      problemCode = rec.problemCode;
      traceId = rec.traceId;
      fingerprint = rec.fingerprint;
      errorRecord = rec.record;
    }
    getWindow()?.webContents.send('sparkii:event:chat-event', {
      type: 'runtime_error',
      sessionId,
      message: text,
      errorId,
      ...(problemCode ? { problemCode } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      ...(traceId ? { traceId } : {}),
      ...(errorRecord ? { error: errorRecord } : {}),
      source,
    });
  };

  return {
    /** 返回 false = 这一步没记下，调用方必须停循环。 */
    async record(customType: string, data: Record<string, unknown>): Promise<boolean> {
      try {
        await append(customType, data);
        return true;
      } catch (error) {
        report(customType, data, error);
        if (customType === 'workflow_step_end') {
          try {
            await append('workflow_step_end', {
              stepId: data.stepId,
              status: 'failed',
              error: {
                code: 'WORKFLOW_ENTRY_APPEND_FAILED',
                message: error instanceof Error ? error.message : String(error),
              },
              finishedAt: new Date().toISOString(),
            });
          } catch {
            if (ownsBinding()) {
              void logger?.log({
                level: 'error',
                msg: 'workflow failed-end append also failed',
                ctx: { sessionId, stepId: String(data.stepId ?? '') },
              });
            }
          }
        }
        return false;
      }
    },
  };
}

async function runWorkflowLoop(
  rt: Runtime,
  getWindow: () => BrowserWindow | null,
  slot: Awaited<ReturnType<Runtime['pool']['acquire']>>,
  broker: ReturnType<typeof createBroker>,
  pr: ReturnType<Runtime['profileOf']>,
  sessionId: string,
  profileId: string,
  input: Record<string, unknown>,
  hooks: WorkflowRunHooks | undefined,
  bindingLease: number,
  workflowAdmission?: TaskAdmissionToken,
  workflowTaskId?: string,
): Promise<void> {
  const ownsBinding = (): boolean => {
    const current = rt.pool.getBinding(sessionId);
    return rt.pool.get(sessionId) === slot.client
      && current?.lease === bindingLease;
  };
  const assertBinding = (): void => {
    if (!ownsBinding()) throw new Error(`session ${sessionId} is no longer bound`);
    if (workflowAdmission) rt.security?.taskLifecycle.assertCurrentAdmission?.(sessionId, workflowAdmission);
  };
  const ownsWorkflow = (): boolean => ownsBinding()
    && (!workflowAdmission || rt.security?.taskLifecycle.currentAdmission?.(sessionId) === workflowAdmission);
  const journal = createStepJournal(rt, getWindow, slot, pr, sessionId, bindingLease, hooks?.logger, workflowAdmission);
  let promptSent = false;
  try {
    const rawDef = pr.profile.agent.workflow as unknown as WorkflowDef;
    const def = resolveWorkflowTemplates(rawDef);
    const ctx: RunContext = {
      profileId: pr.profile.manifest.name, sessionId, actor: rt.subject?.userId ?? 'agent', input,
      sendPrompt: (text, task) => sendPromptForSession(
        rt, text, (task as ModelTask) ?? 'default', sessionId, assertBinding,
        () => { promptSent = true; },
        workflowAdmission,
      ),
      runTool: (name, args) => runTool(rt, broker, name, args, sessionId, profileId, assertBinding, {
        taskId: workflowTaskId,
        admission: workflowAdmission,
      }, hooks, new Set(workflowRuntimeTools(pr.profile.agent.tools, rawDef))),
      requestApproval: async (req) => {
        assertBinding();
        const requestId = randomUUID();
        const d = await broker.route({ ...req, requestId, auditMode: 'business-proposal' }, {
          sessionId,
          profileId,
          taskId: workflowTaskId,
          admission: workflowAdmission,
        }, assertBinding);
        assertBinding();
        const proposalId = typeof d.proposalId === 'string' && d.proposalId.length > 0
          ? d.proposalId
          : requestId;
        return { id: proposalId, status: d.approved ? 'approved' : 'denied' } as any;
      },
    };
    if (def.engine === 'contract-review') {
      // B7/B1：旧 runWorkflow 不执行合同审核，也不信任 renderer 传入的任何
      // reviewId/userKey/snapshot/documentPath/input（这些字段可伪造并绕过合同 IPC 的
      // 会话/owner/reviewId/文档授权校验）。合同审核唯一入口是 contractStartReview（含 resume）。
      // 这里始终只记一条兼容 skip 并返回。
      if (ownsWorkflow()) {
        await journal.record('workflow_step_end', {
          stepId: 'contract-review',
          status: 'completed',
          finishedAt: new Date().toISOString(),
          output: { skipped: true, reason: 'legacy-run-workflow-entry; use contractStartReview' },
        });
      }
      return;
    }
    for await (const e of new LinearRunner().run(def, ctx)) {
      if (!ownsWorkflow()) break;
      if (e.type === 'step_started') {
        if (!ownsWorkflow()) break;
        rt.chatSessions?.update?.(sessionId, { currentStep: e.stepId });
        const recorded = await journal.record('workflow_step_start', {
          stepId: e.stepId,
          startedAt: new Date().toISOString(),
        });
        if (!recorded) break;
      }
      if (e.type === 'step_completed') {
        const recorded = await journal.record('workflow_step_end', {
          stepId: e.stepId,
          status: 'completed',
          finishedAt: new Date().toISOString(),
          output: e.output,
        });
        if (!recorded) break;
      }
      if (e.type === 'workflow_failed') {
        const recorded = await journal.record('workflow_step_end', {
          stepId: e.stepId,
          status: 'failed',
          error: e.error,
          finishedAt: new Date().toISOString(),
        });
        if (!recorded) break;
      }
    }
  } finally {
    const currentAdmission = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
    const ownsAdmission = workflowAdmission
      ? currentAdmission === workflowAdmission
      : currentAdmission === undefined;
    if (!ownsAdmission) return;
    if (!ownsBinding()) {
      if (promptSent) await rt.pool.release(sessionId, bindingLease);
      return;
    }
    const released = await hooks?.beforeRelease?.(sessionId, bindingLease, workflowAdmission);
    const afterAdmission = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
    if (released === false || !ownsBinding()) return;
    if (workflowAdmission
      ? afterAdmission !== workflowAdmission && afterAdmission !== undefined
      : afterAdmission !== undefined) return;
    await rt.pool.release(sessionId, bindingLease);
  }
}
