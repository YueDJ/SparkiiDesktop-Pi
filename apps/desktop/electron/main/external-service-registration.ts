import { randomUUID } from 'node:crypto';
import {
  TENDER_RADAR_SERVICE, TENDER_RADAR_TOOL_DECLARATIONS, createTenderRadarMockTransport,
  containsContactData, type ToolResult,
} from '@sparkii/connectors';
import { ExternalServiceHub, type ExternalServiceDefinition } from './external-service.js';
import { createTenderRadarLocalExecutor } from './tender-radar-local-tools.js';
import { TenderRadarViewSnapshots } from './tender-radar-view-snapshot.js';
import { createTenderRadarLocalActions } from './tender-radar-local-actions.js';
import { handleTenderRadarAnnotationAction } from './tender-radar-annotations.js';
import type { Runtime } from './runtime.js';
import type { ConnectorExecutor } from '@sparkii/approval';
import { sanitizeFileName } from '../../shared/safe-filename.js';

const SAFE_TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const failure = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });
const safeTargetId = (value: unknown): value is string => typeof value === 'string' && SAFE_TARGET_ID.test(value) && !/^[A-Za-z]:/.test(value);

function createTenderRadarSessionIsolation(rt: Runtime): {
  guard: NonNullable<Runtime['sessionPromptGuard']>;
  isolate: NonNullable<Runtime['sessionIsolation']>;
  created: NonNullable<Runtime['sessionCreated']>;
} {
  const isolated = new Set<string>();
  const epochPath = 'privacy/epoch.json';
  const sessionPath = (sessionId: string) => `privacy/sessions/${encodeURIComponent(sessionId)}.json`;
  const denied = (code: string, message: string) => ({ ok: false as const, error: { code, message } });
  const readEpoch = async (principal: NonNullable<ReturnType<NonNullable<Runtime['agentDataSessions']>['principalForSession']>>): Promise<number> => {
    if (!rt.agentData) throw new Error('agent data unavailable');
    const result = await rt.agentData.read(TENDER_RADAR_SERVICE, epochPath, principal);
    if (!result.ok) {
      if (result.error.code === 'NOT_FOUND') return 0;
      throw new Error('privacy epoch unreadable');
    }
    const value = JSON.parse(result.content ?? '') as { epoch?: unknown } | null;
    if (!value || !Number.isSafeInteger(value.epoch) || (value.epoch as number) < 0) throw new Error('privacy epoch invalid');
    return value.epoch as number;
  };
  const readPrivacyRevision = async (principal: NonNullable<ReturnType<NonNullable<Runtime['agentDataSessions']>['principalForSession']>>, allowMissing = false): Promise<{ revision: number; revoking: boolean; missing?: boolean }> => {
    if (!rt.agentData) throw new Error('agent data unavailable');
    const result = await rt.agentData.read(TENDER_RADAR_SERVICE, 'personal/store.json', principal);
    if (!result.ok) {
      if (allowMissing && result.error.code === 'NOT_FOUND') return { revision: 0, revoking: false, missing: true };
      throw new Error('privacy revision unreadable');
    }
    const value = JSON.parse(result.content ?? '') as { privacyRevision?: unknown; privacyState?: unknown } | null;
    const revision = value?.privacyRevision ?? 0;
    if (!value || !Number.isSafeInteger(revision) || (revision as number) < 0
      || value.privacyState !== undefined && value.privacyState !== 'active' && value.privacyState !== 'revoking') throw new Error('privacy revision invalid');
    return { revision: revision as number, revoking: value.privacyState === 'revoking' };
  };
  const guard: NonNullable<Runtime['sessionPromptGuard']> = async (sessionId, profileId) => {
    if (profileId !== TENDER_RADAR_SERVICE) return { ok: true };
    const principal = rt.agentDataSessions?.principalForSession(sessionId);
    if (isolated.has(sessionId)) {
      if (principal) await rt.audit.append({ actor: principal.principalId, action: 'session.prompt_denied', resource: TENDER_RADAR_SERVICE, sessionId, decision: 'denied' }).catch(() => undefined);
      return denied('SESSION_ISOLATED', '会话隐私上下文已隔离，请新建对话');
    }
    if (!rt.agentData || !principal) return denied('SESSION_ISOLATED', '会话隐私上下文已隔离，请新建对话');
    try {
      const [epoch, privacy, result] = await Promise.all([
        readEpoch(principal),
        readPrivacyRevision(principal),
        rt.agentData.read(TENDER_RADAR_SERVICE, sessionPath(sessionId), principal),
      ]);
      if (privacy.revoking) return denied('SESSION_ISOLATED', '隐私撤销尚未完成，请新建对话');
      if (!result.ok) {
        if (result.error.code === 'NOT_FOUND') return denied('SESSION_ISOLATION_UNAVAILABLE', '会话隐私上下文未登记，请新建对话');
        return denied('SESSION_ISOLATION_UNAVAILABLE', '无法验证会话隐私状态，请新建对话');
      }
      const marker = JSON.parse(result.content ?? '') as { isolated?: unknown; epoch?: unknown; privacyRevision?: unknown } | null;
      if (!marker || typeof marker.isolated !== 'boolean' || !Number.isSafeInteger(marker.epoch) || !Number.isSafeInteger(marker.privacyRevision)) {
        return denied('SESSION_ISOLATION_UNAVAILABLE', '会话隐私标记损坏，请新建对话');
      }
      if (marker.isolated || marker.epoch !== epoch || marker.privacyRevision !== privacy.revision) {
        isolated.add(sessionId);
        await rt.audit.append({ actor: principal.principalId, action: 'session.prompt_denied', resource: TENDER_RADAR_SERVICE, sessionId, decision: 'denied' }).catch(() => undefined);
        return denied('SESSION_ISOLATED', '会话隐私上下文已隔离，请新建对话');
      }
      return { ok: true };
    } catch {
      return denied('SESSION_ISOLATION_UNAVAILABLE', '无法验证会话隐私状态，请新建对话');
    }
  };
  const created: NonNullable<Runtime['sessionCreated']> = async (sessionId, profileId) => {
    if (profileId !== TENDER_RADAR_SERVICE) return { ok: true };
    const principal = rt.agentDataSessions?.principalForSession(sessionId);
    if (!rt.agentData || !principal) return denied('SESSION_ISOLATION_UNAVAILABLE', '无法登记会话隐私上下文');
    try {
      const existing = await rt.agentData.read(TENDER_RADAR_SERVICE, sessionPath(sessionId), principal);
      if (existing.ok) {
        await readPrivacyRevision(principal);
        return { ok: true };
      }
      if (existing.error.code !== 'NOT_FOUND') return denied('SESSION_ISOLATION_UNAVAILABLE', '无法登记会话隐私上下文');
      const [epoch, privacy] = await Promise.all([readEpoch(principal), readPrivacyRevision(principal, true)]);
      if (privacy.revoking) return denied('SESSION_ISOLATED', '隐私撤销尚未完成，请新建对话');
      if (privacy.missing) {
        const initialized = await rt.agentData.mutate(TENDER_RADAR_SERVICE, 'personal/store.json', principal, () => JSON.stringify({
          manual: [], shared: [], overlays: {}, isolatedSessions: [],
          privacy: { privateModelAllowed: false, personalContextAllowed: false },
          privacyRevision: 0, privacyState: 'active',
        }));
        if (!initialized.ok) return denied('SESSION_ISOLATION_UNAVAILABLE', '无法登记会话隐私上下文');
      }
      const result = await rt.agentData.write(TENDER_RADAR_SERVICE, sessionPath(sessionId), JSON.stringify({ isolated: false, epoch, privacyRevision: privacy.revision }), principal);
      return result.ok ? { ok: true } : denied('SESSION_ISOLATION_UNAVAILABLE', '无法登记会话隐私上下文');
    } catch {
      return denied('SESSION_ISOLATION_UNAVAILABLE', '无法登记会话隐私上下文');
    }
  };
  const isolate: NonNullable<Runtime['sessionIsolation']> = async (sessionId) => {
    const profileId = rt.chatSessions.get(sessionId)?.profileId;
    if (!profileId) return { ok: false, error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' } };
    if (profileId !== TENDER_RADAR_SERVICE) return { ok: true };
    const principal = rt.agentDataSessions?.principalForSession(sessionId);
    if (!rt.agentData || !principal) return denied('SESSION_ISOLATED', '会话隐私上下文已隔离，请新建对话');
    isolated.add(sessionId);
    try {
      const [epoch, privacy] = await Promise.all([readEpoch(principal), readPrivacyRevision(principal)]);
      const nextEpoch = epoch + 1;
      const advanced = await rt.agentData.write(TENDER_RADAR_SERVICE, epochPath, JSON.stringify({ epoch: nextEpoch }), principal);
      if (!advanced.ok) return denied('SESSION_ISOLATION_UNAVAILABLE', '无法持久化会话隔离状态，请勿继续使用旧对话');
      const marked = await rt.agentData.write(TENDER_RADAR_SERVICE, sessionPath(sessionId), JSON.stringify({ isolated: true, epoch: nextEpoch, privacyRevision: privacy.revision }), principal);
      if (!marked.ok) return denied('SESSION_ISOLATION_UNAVAILABLE', '无法持久化会话隔离状态，请勿继续使用旧对话');
    } catch {
      return denied('SESSION_ISOLATION_UNAVAILABLE', '无法持久化会话隔离状态，请勿继续使用旧对话');
    }
    await rt.audit.append({ actor: principal.principalId, action: 'session.isolated', resource: TENDER_RADAR_SERVICE, sessionId, decision: 'allowed' }).catch(() => undefined);
    return { ok: true };
  };
  return { guard, isolate, created };
}

export function tenderRadarRemoteExecutor(rt: Runtime): NonNullable<ExternalServiceDefinition['remoteExecutor']> {
  const denyAnalysis = (owner: string) => rt.audit.append({
    actor: owner, action: 'connector.analysis.denied', resource: TENDER_RADAR_SERVICE,
    sessionId: owner.startsWith('session:') ? owner.slice('session:'.length) : undefined, decision: 'denied',
  }).catch(() => undefined);
  const privateContextEnabled = async (owner: string): Promise<boolean> => {
    const sessionId = owner.startsWith('session:') ? owner.slice('session:'.length) : '';
    const principal = sessionId ? rt.agentDataSessions?.principalForSession(sessionId) : undefined;
    if (!rt.agentData || !principal) return true;
    const result = await rt.agentData.read(TENDER_RADAR_SERVICE, 'personal/store.json', principal);
    if (!result.ok) return result.error.code !== 'NOT_FOUND';
    try {
      const value = JSON.parse(result.content ?? '') as { privacy?: { privateModelAllowed?: unknown; personalContextAllowed?: unknown } } | null;
      return value?.privacy?.privateModelAllowed === true || value?.privacy?.personalContextAllowed === true;
    } catch { return true; }
  };
  const WRITE_TOOLS = new Set(['tender.generate_analysis', 'tender.status', 'tender.claim', 'tender.feedback']);
  return async ({ toolName, args, owner, targetTenderId, target, request }) => {
    if (WRITE_TOOLS.has(toolName)) {
      const platform = (rt as unknown as { platform?: { resolveAccount?: () => import('./tender-radar-account.js').RadarAccountResolution } }).platform;
      const resolved = platform && typeof platform.resolveAccount === 'function' ? platform.resolveAccount() : undefined;
      if (resolved?.state === 'unconfirmed') {
        return failure('IDENTITY_UNCONFIRMED', '当前账号尚未确认，请联网后重试');
      }
      if (rt.radarCapabilities && resolved?.state === 'confirmed') {
        const snapshot = rt.radarCapabilities.snapshot(resolved.accountKey);
        if (!snapshot.confirmed) return failure('CAPABILITY_UNKNOWN', '正在确认平台能力，请稍后重试');
      }
    }
    if (toolName === 'tender.search') {
      const privateContext = await privateContextEnabled(owner);
      const privateFields = ['q', 'category', 'region', 'cursor'].filter((key) => typeof args[key] === 'string');
      if (privateContext && privateFields.length) {
        await rt.audit.append({ actor: owner, action: 'connector.search.denied', resource: TENDER_RADAR_SERVICE, decision: 'denied' }).catch(() => undefined);
        return failure('PRIVACY_DENIED', '自由文本搜索和游标在私有上下文开启时不可用');
      }
      return request({
      method: 'GET', path: '/v1/tenders',
      query: {
        scope: 'team',
        ...(typeof args.q === 'string' ? { q: args.q } : {}),
        ...(typeof args.category === 'string' ? { category: args.category } : {}),
        ...(typeof args.region === 'string' ? { region: args.region } : {}),
        ...(typeof args.status === 'string' ? { status: args.status } : {}),
        ...(typeof args.minScore === 'number' ? { minScore: args.minScore } : {}),
        ...(typeof args.hasDetail === 'boolean' ? { hasDetail: args.hasDetail } : {}),
        ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      },
    });
    }
    if (toolName === 'news.list') return request({ method: 'GET', path: '/v1/news' });
    if (toolName === 'sources.health') return request({ method: 'GET', path: '/v1/sources/health' });
    if (toolName === 'tender.get') return request({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(targetTenderId!)}` });
    if (toolName === 'tender.generate_analysis') return request({
      method: 'POST', path: `/v1/tenders/${encodeURIComponent(targetTenderId!)}/analyses`,
      json: { type: args.analysisType, ...(args.tenderVersion !== undefined ? { tenderVersion: args.tenderVersion } : {}), ...(args.force !== undefined ? { force: args.force } : {}), ...(args.force === true ? { reason: 'regenerate' } : {}) },
      idempotencyKey: randomUUID(),
    });
    if (toolName === 'tender.status') return request({
      method: 'POST', path: `/v1/tenders/${encodeURIComponent(targetTenderId!)}/status`,
      json: { status: args.status },
      idempotencyKey: randomUUID(),
    });
    if (toolName === 'tender.claim') return request({
      method: 'POST', path: `/v1/tenders/${encodeURIComponent(targetTenderId!)}/claim`, json: {}, idempotencyKey: randomUUID(),
    });
    if (toolName === 'analysis.get' || toolName === 'tender.feedback') {
      if (!target || !targetTenderId) return failure('INVALID_ARGS', `${toolName} requires a team target`);
      const summary = target.analysisSummary;
      const analysisId = summary && typeof summary === 'object' && !Array.isArray(summary)
        ? (summary as Record<string, unknown>).analysisId : undefined;
      if (!safeTargetId(analysisId)) return failure('ANALYSIS_UNAVAILABLE', 'team target has no current shared analysis');
      const current = summary as Record<string, unknown>;
      if (current.type !== 'team') return failure('ANALYSIS_DENIED', 'target analysis is not a shared team analysis');
      const verified = await request({ method: 'GET', path: `/v1/analyses/${encodeURIComponent(analysisId)}` });
      if (!verified.ok) return failure(verified.error?.code ?? 'ANALYSIS_DENIED', verified.error?.message ?? 'analysis verification failed');
      const analysis = verified.data as Record<string, unknown> | null;
      if (!analysis || typeof analysis !== 'object' || analysis.analysisId !== analysisId
        || analysis.tenderId !== targetTenderId || analysis.type !== 'team' || analysis.visibility !== 'team'
        || analysis.version !== current.version) {
        await denyAnalysis(owner);
        return failure('ANALYSIS_DENIED', 'analysis does not match the current shared team target');
      }
      const latest = await request({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(targetTenderId)}` });
      const latestTarget = latest.ok && latest.data && typeof latest.data === 'object' && !Array.isArray(latest.data)
        ? latest.data as Record<string, unknown> : null;
      const latestSummary = latestTarget?.analysisSummary && typeof latestTarget.analysisSummary === 'object' && !Array.isArray(latestTarget.analysisSummary)
        ? latestTarget.analysisSummary as Record<string, unknown> : null;
      if (!latest.ok || !latestTarget || latestTarget.id !== targetTenderId || latestTarget.privacy !== 'team'
        || latestSummary?.analysisId !== analysisId || latestSummary.type !== 'team' || latestSummary.version !== current.version) {
        await denyAnalysis(owner);
        return failure('ANALYSIS_DENIED', 'analysis target changed during verification');
      }
      if (toolName === 'analysis.get') return verified;
      return request({
        method: 'POST', path: `/v1/analyses/${encodeURIComponent(analysisId)}/feedback`,
        json: { verdict: args.verdict, reason: args.verdict === 'worthwhile' ? '值得' : '不值得' }, idempotencyKey: randomUUID(),
      });
    }
    return undefined;
  };
}

/**
 * 写操作的人类可读名字。确认文案已经搬到渲染层（APP 内模态），这里只留给日志/审计人读；
 * 审计的机器键仍然是原始 action id。
 */
export const WRITE_ACTION_LABELS: Record<string, string> = {
  'annotation.create': '发布团队批注',
  'annotation.update': '编辑团队批注',
  'annotation.delete': '删除团队批注',
  'annotation.import': '导入本机批注到团队',
  'analysis.create': '生成团队详评',
  'analysis.cancel': '取消团队详评',
  'analysis.export': '导出团队简报',
  'analysis.feedback': '提交详评反馈',
  'tender.claim': '认领商机',
  'tender.release': '取消认领',
  'tender.status': '更新商机跟进状态',
  'attachment.upload': '上传附件到团队',
  'opportunity.share': '共享商机给团队',
  'tenant.update': '更新租户配置',
};

export function tenderRadarRendererAction(rt?: Runtime): NonNullable<ExternalServiceDefinition['rendererAction']> {
  const denied = (code: string, message: string) => ({ ok: false as const, error: { code, message } });
  const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const exactKeys = (value: Record<string, unknown>, allowed: string[]): boolean => Object.keys(value).every((key) => allowed.includes(key));
  return async ({ action, request, transport, validateTarget }) => {
    const fail = (code: string, message: string) => denied(code, message);
    if (action.startsWith('annotation.')) {
      const annotationResult = await handleTenderRadarAnnotationAction({ rt, action, request, transport });
      if (annotationResult) return annotationResult;
    }
    const verifyAnalysis = async (analysisId: string, cancelling = false): Promise<{ ok: true; targetTenderId: string } | { ok: false; result: ReturnType<typeof fail> }> => {
      const verified = await transport({ method: 'GET', path: `/v1/analyses/${encodeURIComponent(analysisId)}` });
      if (!verified.ok) return { ok: false, result: fail(verified.error.code, 'analysis verification failed') };
      const analysis = object(verified.data);
      if (!analysis || analysis.analysisId !== analysisId || analysis.type !== 'team' || analysis.visibility !== 'team' || !safeTargetId(analysis.tenderId)
        || !['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(String(analysis.status))) {
        return { ok: false, result: fail('ANALYSIS_DENIED', 'analysis is not a shared team analysis') };
      }
      const targetTenderId = analysis.tenderId;
      const [targetResult, meResult] = await Promise.all([
        transport({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(targetTenderId)}` }),
        transport({ method: 'GET', path: '/v1/me' }),
      ]);
      const target = targetResult.ok ? object(targetResult.data) : null;
      const me = meResult.ok ? object(meResult.data) : null;
      const summary = target?.analysisSummary && typeof target.analysisSummary === 'object' && !Array.isArray(target.analysisSummary)
        ? target.analysisSummary as Record<string, unknown> : null;
      const tenantId = me?.tenantId;
      if (!meResult.ok || typeof tenantId !== 'string' || !tenantId
        || analysis.tenantId !== undefined && analysis.tenantId !== tenantId
        || target?.tenantId !== undefined && target.tenantId !== tenantId
        || !targetResult.ok || !target || target.id !== targetTenderId || target.privacy !== 'team'
        || !cancelling && (summary?.analysisId !== analysisId || summary.version !== analysis.version)) {
        return { ok: false, result: fail('ANALYSIS_DENIED', 'analysis does not match the current team target') };
      }
      return { ok: true, targetTenderId };
    };
    const targetMatch = request.path.match(/^\/v1\/tenders\/([^/]+)\/(claim|status|analyses)$/);
    const analysisMatch = request.path.match(/^\/v1\/analyses\/([^/]+)\/(cancel|feedback|export)$/);
    let targetTenderId: string | undefined;
    if (targetMatch) {
      try { targetTenderId = decodeURIComponent(targetMatch[1]); } catch { return fail('INVALID_ARGS', 'invalid target id'); }
      if (!safeTargetId(targetTenderId)) return fail('INVALID_ARGS', 'invalid target id');
    }
    if (analysisMatch) {
      let analysisId: string;
      try { analysisId = decodeURIComponent(analysisMatch[1]); } catch { return fail('INVALID_ARGS', 'invalid analysis id'); }
      if (!safeTargetId(analysisId)) return fail('INVALID_ARGS', 'invalid analysis id');
      const verified = await verifyAnalysis(analysisId, action === 'analysis.cancel');
      if (!verified.ok) return verified.result;
      targetTenderId = verified.targetTenderId;
    }
    if (targetTenderId) {
      const checked = await validateTarget(targetTenderId, `renderer:${action}`);
      if (!checked.ok) return fail(checked.error.code, checked.error.message);
    }
    // C7（计划 v8 §2.2/§6）：客户端**不做角色授权**。原先这里用 /v1/me 的 roles
    // 预判 sales/admin，与契约 §4 冲突；授权以服务端为准：
    //   · 无雷达读资格 → /v1/* 一律 403 FORBIDDEN（客户端统一渲染「无权限」）；
    //   · 有 radar_member 的销售 → upload/share 200，config/tenant 403（handler 判 CanConfigure）。
    // 两个 403 在雷达信封里是同一个枚举位，客户端无法区分原因，所以不写角色名。
    let json = object(request.json);
    if (action === 'analysis.create') {
      if (request.method !== 'POST' || targetMatch?.[2] !== 'analyses' || !json || !exactKeys(json, ['type', 'tenderVersion', 'force', 'reason']) || json.type !== 'team') return fail('INVALID_ARGS', 'invalid analysis request');
      if (json.force !== undefined && typeof json.force !== 'boolean') return fail('INVALID_ARGS', 'invalid force flag');
      if (json.tenderVersion !== undefined && !Number.isSafeInteger(json.tenderVersion)) return fail('INVALID_ARGS', 'invalid tender version');
      if (json.force === true) json = { ...json, reason: 'regenerate' };
      else if (json.reason !== undefined) return fail('INVALID_ARGS', 'invalid analysis reason');
    } else if (action === 'tender.status') {
      if (request.method !== 'POST' || targetMatch?.[2] !== 'status' || !json || !exactKeys(json, ['status', 'note']) || !['new', 'following', 'won', 'lost', 'paused'].includes(String(json.status))) return fail('INVALID_ARGS', 'invalid status request');
      if (json.note !== undefined && (typeof json.note !== 'string' || [...json.note].length > 4000)) return fail('INVALID_ARGS', 'invalid status note');
    } else if (action === 'analysis.feedback') {
      if (request.method !== 'POST' || analysisMatch?.[2] !== 'feedback' || !json || !exactKeys(json, ['verdict', 'reason']) || !['worthwhile', 'not_worthwhile'].includes(String(json.verdict))) return fail('INVALID_ARGS', 'invalid feedback request');
      json = { verdict: json.verdict, reason: json.verdict === 'worthwhile' ? '值得' : '不值得' };
    } else if (action === 'tender.claim' || action === 'tender.release' || action === 'analysis.cancel' || action === 'analysis.export') {
      const method = action === 'tender.release' ? 'DELETE' : 'POST';
      const route = action === 'tender.claim' || action === 'tender.release' ? targetMatch?.[2] === 'claim' : analysisMatch?.[2] === action.slice('analysis.'.length);
      if (!route || request.method !== method || request.json !== undefined && (!json || Object.keys(json).length)) return fail('INVALID_ARGS', 'invalid action body');
      json = {};
    } else if (action === 'attachment.upload') {
      if (request.method !== 'POST' || request.path !== '/v1/uploads' || !(request.bytes instanceof Uint8Array) || request.bytes.length > 6 * 1024 * 1024 || request.json !== undefined) return fail('INVALID_ARGS', 'invalid attachment upload');
      const contentType = request.headers?.['Content-Type'] ?? request.headers?.['content-type'];
      if (!contentType || !/^[\w.+-]+\/[\w.+-]+$/.test(contentType)) return fail('INVALID_ARGS', 'invalid attachment headers');
      const ifMatch = Object.entries(request.headers ?? {}).find(([key]) => key.toLowerCase() === 'if-match');
      request = {
        ...request,
        headers: { ...(ifMatch ? { [ifMatch[0]]: ifMatch[1] } : {}), 'Content-Type': contentType },
        multipart: { field: 'file', filename: `${randomUUID()}.bin`, contentType },
      };
    } else if (action === 'opportunity.share') {
      if (request.method !== 'POST' || request.path !== '/v1/opportunities' || !json || !exactKeys(json, ['title', 'buyer', 'region', 'category', 'budget', 'deadline', 'description', 'sourceUrl', 'uploadIds'])) return fail('INVALID_ARGS', 'invalid shared opportunity');
      if (typeof json.title !== 'string' || !json.title.trim() || json.title.length > 300 || containsContactData(JSON.stringify(json))) return fail('PRIVACY_DENIED', 'shared opportunity contains private contact data');
      if (json.uploadIds !== undefined && (!Array.isArray(json.uploadIds) || json.uploadIds.some((id) => !safeTargetId(id)))) return fail('INVALID_ARGS', 'invalid upload ids');
    } else if (action === 'tenant.update') {
      if (request.method !== 'PUT' || request.path !== '/v1/config/tenant' || !json || !exactKeys(json, ['tenantId', 'knowledgeDatasetIds', 'budget', 'automaticAnalysis', 'features'])) return fail('INVALID_ARGS', 'invalid tenant config');
      if (typeof json.tenantId !== 'string' || !Array.isArray(json.knowledgeDatasetIds) || !object(json.automaticAnalysis) || !object(json.features)) return fail('INVALID_ARGS', 'invalid tenant config');
    } else return fail('ACTION_DENIED', 'unknown renderer action');
    /*
     * 用户同意在**渲染层**完成（APP 内模态，见 tender-radar 宿主的 `pendingWrite`）：
     * 以前这里是主进程的 `dialog.showMessageBox` —— 真机上像系统错误框，而且弹在点按钮的那一刻。
     * 现在主进程不弹任何东西：它只负责校验（动作/路由/参数/目标二次复核）与审计。
     * 弹框挪走的代价是“渲染层先问再发请求”，所以确认前一个 IPC 都不会发生；
     * 这条顺序由 `tender-radar-detail-fixes.test.tsx` 的请求计数钉住。
     */
    if (targetTenderId) {
      const rechecked = await validateTarget(targetTenderId, `renderer-execute:${action}`);
      if (!rechecked.ok) return fail(rechecked.error.code, rechecked.error.message);
    }
    if (analysisMatch) {
      let analysisId: string;
      try { analysisId = decodeURIComponent(analysisMatch[1]); } catch { return fail('INVALID_ARGS', 'invalid analysis id'); }
      if (!safeTargetId(analysisId)) return fail('INVALID_ARGS', 'invalid analysis id');
      const verified = await verifyAnalysis(analysisId, action === 'analysis.cancel');
      if (!verified.ok) return verified.result;
      if (verified.targetTenderId !== targetTenderId) return fail('ANALYSIS_DENIED', 'analysis target changed after confirmation');
    }
    const result = await transport({ ...request, ...(request.json !== undefined ? { json } : {}), action: undefined });
    if (action === 'analysis.cancel' && !result.ok && result.error.status === 409) {
      const analysisId = decodeURIComponent(analysisMatch![1]);
      const status = await transport({ method: 'GET', path: `/v1/analyses/${encodeURIComponent(analysisId)}/status` });
      if (!status.ok) return status;
      const progress = object(status.data);
      if (progress?.analysisId === analysisId && progress.tenderId === targetTenderId
        && ['succeeded', 'failed', 'cancelled'].includes(String(progress.status))) return status;
    }
    return result;
  };
}

/** Business-service adapter; transport, authorization and audit remain in the generic hub. */
export function tenderRadarContextFiles(): NonNullable<ExternalServiceDefinition['contextFiles']> {
  return async ({ targetTenderId, target, request, log }) => {
    const header = (headers: Record<string, string>, name: string): string | undefined =>
      Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
    const diagnose = (reason: string, ctx: Record<string, unknown> = {}): void => {
      // Non-sensitive only: ids, status, content-type, byte counts, reason. Never key/ticket/body.
      log?.('warn', 'context_attachment_failed', { reason, ...ctx });
    };
    const raw = target.attachments;
    if (raw !== undefined && !Array.isArray(raw)) {
      diagnose('attachment_metadata_invalid', { field: 'attachments' });
      return { ok: false, error: { code: 'ATTACHMENT_METADATA_INVALID', message: 'team attachments are invalid' } };
    }
    const attachments = raw ?? [];
    if (attachments.length > 12) {
      diagnose('attachment_metadata_invalid', { count: attachments.length, field: 'too_many' });
      return { ok: false, error: { code: 'ATTACHMENT_METADATA_INVALID', message: 'too many team attachments' } };
    }
    const files = [];
    let total = 0;
    for (const entry of attachments) {
      const file = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : null;
      if (!file || !safeTargetId(file.id) || typeof file.name !== 'string' || typeof file.contentType !== 'string') {
        diagnose('attachment_metadata_invalid', {
          ...(typeof file?.id === 'string' ? { attachmentId: file.id } : {}), field: 'entry',
        });
        return { ok: false, error: { code: 'ATTACHMENT_METADATA_INVALID', message: 'team attachment metadata is invalid' } };
      }
      const attachmentId = file.id;
      const name = sanitizeFileName(file.name, { maxLength: 180 });
      if (!name) {
        diagnose('attachment_metadata_invalid', { attachmentId, field: 'name' });
        return { ok: false, error: { code: 'ATTACHMENT_METADATA_INVALID', message: 'team attachment name is invalid' } };
      }
      const downloaded = await request({
        method: 'GET',
        path: `/v1/tenders/${encodeURIComponent(targetTenderId)}/attachments/${encodeURIComponent(attachmentId)}`,
        // Attachments are always raw bytes, even when the server labels them application/json or text/*.
        responseType: 'bytes',
      });
      if (!downloaded.ok) {
        diagnose('attachment_download_failed', {
          attachmentId, status: downloaded.error.status, errorCode: downloaded.error.code,
          ...(downloaded.error.requestId ? { requestId: downloaded.error.requestId } : {}),
        });
        return {
          ok: false,
          error: {
            code: 'ATTACHMENT_DOWNLOAD_FAILED',
            message: 'team attachment download failed',
            ...(downloaded.error.requestId ? { requestId: downloaded.error.requestId } : {}),
          },
        };
      }
      const contentType = header(downloaded.headers, 'content-type');
      if (!(downloaded.data instanceof Uint8Array)) {
        const byteLength = downloaded.data instanceof ArrayBuffer ? downloaded.data.byteLength : undefined;
        diagnose('attachment_unreadable', {
          attachmentId, status: downloaded.status, contentType,
          ...(byteLength !== undefined ? { byteLength, bytes: byteLength } : {}),
          requestId: downloaded.requestId,
        });
        return {
          ok: false,
          error: {
            code: 'ATTACHMENT_UNREADABLE',
            message: 'team attachment response could not be read',
            requestId: downloaded.requestId,
          },
        };
      }
      total += downloaded.data.byteLength;
      if (total > 16 * 1024 * 1024) {
        diagnose('attachments_too_large', {
          attachmentId, status: downloaded.status, contentType,
          byteLength: downloaded.data.byteLength, bytes: downloaded.data.byteLength,
          totalBytes: total, requestId: downloaded.requestId,
        });
        return {
          ok: false,
          error: {
            code: 'ATTACHMENT_TOO_LARGE',
            message: 'team attachments are too large',
            requestId: downloaded.requestId,
          },
        };
      }
      files.push({ name, contentType: file.contentType, bytes: downloaded.data });
    }
    return { ok: true, files };
  };
}

/**
 * Team targets are authorized only by the server: role check, `GET /v1/tenders/:id`
 * echoing the same id with `privacy === 'team'`, and `verifyAnalysis` for analysis actions.
 * There is no local shared-catalogue pre-filter, so reads never touch `personal/store.json`.
 */
export function registerTenderRadarExternalService(hub: ExternalServiceHub, rt: Runtime): void {
  const isolation = createTenderRadarSessionIsolation(rt);
  rt.sessionPromptGuard = isolation.guard;
  rt.sessionIsolation = isolation.isolate;
  rt.sessionCreated = isolation.created;
  rt.approvalSubject = async (profileId, sessionId, toolName) => {
    if (profileId !== TENDER_RADAR_SERVICE) return undefined;
    const tool = hub.definitions().find((candidate) => candidate.name === toolName);
    if (!tool || tool.local) return undefined;
    try {
      const identity = await hub.identity(`session:${sessionId}`, TENDER_RADAR_SERVICE);
      return { userId: identity.userId, roles: identity.roles };
    } catch {
      await rt.audit.append({
        actor: rt.subject.userId, action: 'connector.approval_denied', resource: toolName,
        sessionId, decision: 'denied',
      }).catch(() => undefined);
      return { userId: rt.subject.userId, roles: [] };
    }
  };
  const snapshots = rt.radarSnapshots ?? (rt.radarSnapshots = new TenderRadarViewSnapshots());
  const resolveAccount = () => {
    const platform = (rt as unknown as { platform?: { resolveAccount?: () => import('./tender-radar-account.js').RadarAccountResolution } }).platform;
    return platform && typeof platform.resolveAccount === 'function'
      ? platform.resolveAccount()
      : { state: 'local' as const, accountKey: 'local' as const };
  };
  const localExecutor = rt.agentData && rt.agentDataSessions
    ? createTenderRadarLocalExecutor(rt.agentData, rt.agentDataSessions, snapshots, { resolveAccount })
    : undefined;
  const mock = createTenderRadarMockTransport();
  hub.register({
    id: TENDER_RADAR_SERVICE,
    defaultMode: 'live',
    credentialRequired: true,
    tools: [...TENDER_RADAR_TOOL_DECLARATIONS],
    ...(localExecutor ? { localExecutor } : {}),
    ...(rt.agentData && rt.agentDataSessions ? { localAction: createTenderRadarLocalActions(rt, snapshots), quietLocalActions: ['view.snapshot', 'view.clear', 'attachment.sync'] } : {}),
    remoteExecutor: tenderRadarRemoteExecutor(rt),
    rendererAction: tenderRadarRendererAction(rt),
    configRole: 'admin',
    targetArgument: 'targetTenderId',
    contextFiles: tenderRadarContextFiles(),
    mockTransport: (request) => {
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
        return Promise.resolve({ status: 405, headers: {}, data: { code: 'VALIDATION_ERROR', message: 'unsupported method' } });
      }
      return mock.request({ ...request, method: request.method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' });
    },
    mockSubscribe: (request) => mock.subscribe({ method: 'GET', ...request }),
    subscriptionComplete: (_request, event) => {
      const record = event && typeof event === 'object' ? event as Record<string, unknown> : null;
      const data = record?.data && typeof record.data === 'object' ? record.data as Record<string, unknown> : null;
      return ['succeeded', 'failed', 'cancelled'].includes(String(data?.status));
    },
  });
  for (const tool of hub.executableTools(TENDER_RADAR_SERVICE)) {
    (rt.executor as ConnectorExecutor).register(tool.name, tool.handler);
  }
}
