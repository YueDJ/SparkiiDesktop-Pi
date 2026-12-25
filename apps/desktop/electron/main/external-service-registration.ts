import { randomUUID } from 'node:crypto';
import {
  TENDER_RADAR_SERVICE, TENDER_RADAR_TOOL_DECLARATIONS, createTenderRadarMockTransport,
  containsContactData, formatIfMatch, normalizeConflictCurrent, type TenderConflictCurrent, type ToolResult,
} from '@sparkii/connectors';
import { ExternalServiceHub, type ExternalServiceDefinition } from './external-service.js';
import { createTenderRadarLocalExecutor } from './tender-radar-local-tools.js';
import { TenderRadarViewSnapshots } from './tender-radar-view-snapshot.js';
import { createTenderRadarLocalActions } from './tender-radar-local-actions.js';
import { P2_WRITE_ACTIONS, finalizeOpportunityWrite } from './radar-opportunity-write.js';
import { handleTenderRadarAnnotationAction } from './tender-radar-annotations.js';
import type { Runtime } from './runtime.js';
import type { ConnectorExecutor } from '@sparkii/approval';
import { sanitizeFileName } from '../../shared/safe-filename.js';

const SAFE_TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const failure = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });
const failureWith = (error: { code: string; message: string; status?: number; requestId?: string; current?: unknown }): ToolResult => ({
  ok: false, error,
});
const safeTargetId = (value: unknown): value is string => typeof value === 'string' && SAFE_TARGET_ID.test(value) && !/^[A-Za-z]:/.test(value);

type RadarAccountInfo = { confirmed: boolean; accountKey?: string };
function radarAccountOf(rt: Runtime): RadarAccountInfo {
  const platform = (rt as unknown as { platform?: { resolveAccount?: () => import('./tender-radar-account.js').RadarAccountResolution } }).platform;
  const resolved = platform && typeof platform.resolveAccount === 'function' ? platform.resolveAccount() : undefined;
  if (resolved?.state === 'confirmed') return { confirmed: true, accountKey: resolved.accountKey };
  if (resolved?.state === 'local') return { confirmed: false, accountKey: 'local' };
  return { confirmed: false };
}

function headerOf(headers: Record<string, string> | undefined, name: string): { key: string; value: string } | undefined {
  if (!headers) return undefined;
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return found ? { key: found[0], value: found[1] } : undefined;
}

function radarConflictCurrentOf(value: unknown): TenderConflictCurrent | undefined {
  return normalizeConflictCurrent(value);
}

const CONFLICT_REFRESH_CODES = new Set(['REVISION_CONFLICT', 'TENDER_ARCHIVED', 'PRECONDITION_REQUIRED']);
const CONFLICT_CODES = new Set(['REVISION_CONFLICT', 'TENDER_ARCHIVED', 'TENDER_DELETED', 'PRECONDITION_REQUIRED', 'IDEMPOTENCY_CONFLICT', 'NOT_FOUND']);

/**
 * Shared main-process 409/428 handling (desktop design §5.3/§5.7):
 * merge error.current into cache (clears detail_revision), then at most ONE detail
 * refresh without If-None-Match; never replays the write request.
 */
const TENDER_LEVEL_WRITE_ACTIONS = new Set(['tender.claim', 'tender.release', 'tender.status', 'analysis.create']);

async function applyRadarWriteConflict(
  rt: Runtime,
  accountKey: string | undefined,
  tenderId: string | undefined,
  code: string,
  rawCurrent: unknown,
  refreshDetail: (tenderId: string) => Promise<{ ok: boolean; status?: number; data?: unknown; error?: { code?: string; message?: string } }>,
  action?: string,
): Promise<void> {
  const lifecycle = rt.radarLifecycle;
  if (!lifecycle || !accountKey || !tenderId) return;
  // R3: only tender-level writes treat 404 NOT_FOUND as proof the tender vanished.
  // Analysis child resources (cancel/feedback/export 404) are action-level errors: no tender deletion.
  const tenderLevelAction = action !== undefined && TENDER_LEVEL_WRITE_ACTIONS.has(action);
  if (code === 'NOT_FOUND' && !tenderLevelAction) return;
  const current = radarConflictCurrentOf(rawCurrent);
  const currentDeleted = Boolean(current && current.deletedAt !== null && current.deletedAt !== undefined && String(current.deletedAt).trim());
  const forceDelete = code === 'TENDER_DELETED' || (code === 'NOT_FOUND' && tenderLevelAction) || currentDeleted;
  let deleted = false;
  if (forceDelete) {
    // Even when error.current is present but deletedAt is empty, a TENDER_DELETED/404 write
    // must tombstone the local row and clear attachment index/bytes (B2/B3).
    await lifecycle.markTenderDeleted(accountKey, tenderId, 'deleted', current?.revision, code, current);
    deleted = true;
  } else if (current) {
    const merged = await lifecycle.applyConflictCurrent(accountKey, current, code);
    deleted = merged?.deleted === true;
  }
  if (deleted || !CONFLICT_REFRESH_CODES.has(code)) return;
  // At most one auto detail refresh; explicitly without If-None-Match so a 304 cannot swallow it.
  const refreshed = await refreshDetail(tenderId);
  if (refreshed.ok && refreshed.status !== undefined && refreshed.status >= 200 && refreshed.status < 300) {
    if (refreshed.data !== undefined) lifecycle.upsertTenderFromDetail(accountKey, refreshed.data);
  } else if (refreshed.status === 404) {
    await lifecycle.markTenderDeleted(accountKey, tenderId);
  }
}

/** Write success backfill into main cache (6 lifecycle fields; detail_revision=NULL). */
function applyRadarWriteBackfill(rt: Runtime, accountKey: string | undefined, tenderId: string | undefined, action: string, data: unknown): void {
  if (!rt.radarLifecycle || !accountKey || !tenderId) return;
  rt.radarLifecycle.applyWriteResponse(accountKey, tenderId, data, action);
}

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
  const ACTION_OF_TOOL: Record<string, string> = {
    'tender.generate_analysis': 'analysis.create',
    'tender.status': 'tender.status',
    'tender.claim': 'tender.claim',
    'tender.feedback': 'analysis.feedback',
  };
  return async ({ toolName, args, owner, targetTenderId, target, request }) => {
    const account = radarAccountOf(rt);
    if (WRITE_TOOLS.has(toolName)) {
      if (radarAccountOf(rt).confirmed === false && (rt as unknown as { platform?: { resolveAccount?: () => { state: string } } }).platform?.resolveAccount?.().state === 'unconfirmed') {
        return failure('IDENTITY_UNCONFIRMED', '当前账号尚未确认，请联网后重试');
      }
      if (account.confirmed) {
        // Missing probe is unknown, never a silent legacy downgrade (production always injects the probe).
        if (!rt.radarCapabilities) return failure('CAPABILITY_UNKNOWN', '正在确认平台能力，请稍后重试');
        const snapshot = rt.radarCapabilities.snapshot(account.accountKey);
        if (!snapshot.confirmed) return failure('CAPABILITY_UNKNOWN', '正在确认平台能力，请稍后重试');
      }
    }
    /** Tool writes: inject If-Match from main cache (or detail read first) + one Idempotency-Key per attempt. */
    const performToolWrite = async (action: string, writeRequest: {
      method: 'POST' | 'PUT' | 'DELETE'; path: string; json?: unknown;
    }) => {
      const snapshot = rt.radarCapabilities && account.confirmed ? rt.radarCapabilities.snapshot(account.accountKey) : undefined;
      const lifecycleRequired = snapshot?.confirmed === true && snapshot.state === 'ready' && snapshot.enabled.lifecycle === true;
      const idempotencyKey = randomUUID();
      let ifMatch: string | undefined;
      if (lifecycleRequired && targetTenderId && rt.radarLifecycle && account.accountKey) {
        const cached = rt.radarLifecycle.getTender(account.accountKey, targetTenderId);
        let revision = typeof cached?.revision === 'number' && cached.revision > 0 ? cached.revision : undefined;
        if (revision === undefined) {
          // lifecycle=true and no usable cached row/revision: read detail first (never skip If-Match).
          const detail = await request({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(targetTenderId)}` });
          if (!detail.ok) return failureWith(detail.error ?? { code: 'TARGET_UNKNOWN', message: 'detail read failed' });
          const data = detail.data && typeof detail.data === 'object' && !Array.isArray(detail.data)
            ? detail.data as Record<string, unknown> : null;
          const rawRevision = data?.revision;
          if (typeof rawRevision === 'number' && Number.isSafeInteger(rawRevision) && rawRevision > 0) {
            revision = rawRevision;
            rt.radarLifecycle.upsertTenderFromDetail(account.accountKey, data);
          }
          if (revision === undefined) return failure('TARGET_UNKNOWN', '商机版本不可用，请刷新后重试');
        }
        ifMatch = formatIfMatch(revision);
      }
      const writeResult = await request({
        method: writeRequest.method,
        path: writeRequest.path,
        ...(writeRequest.json !== undefined ? { json: writeRequest.json } : {}),
        idempotencyKey,
        ...(ifMatch ? { headers: { 'If-Match': ifMatch } } : {}),
      });
      if (writeResult.ok) {
        applyRadarWriteBackfill(rt, account.accountKey, targetTenderId, action, writeResult.data);
        return writeResult;
      }
      const error = writeResult.error ?? { code: 'INTERNAL_ERROR', message: 'write failed' };
      if (CONFLICT_CODES.has(error.code)) {
        await applyRadarWriteConflict(
          rt, account.accountKey, targetTenderId, error.code, error.current,
          async (tenderId) => {
            const refreshed = await request({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(tenderId)}` });
            return refreshed.ok
              ? { ok: true, status: 200, data: refreshed.data }
              : { ok: false, status: refreshed.error?.status, error: refreshed.error };
          },
          action,
        );
      }
      const normalizedCurrent = normalizeConflictCurrent(error.current);
      return failureWith({
        ...error,
        ...(normalizedCurrent ? { current: normalizedCurrent } : {}),
      });
    };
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
    if (toolName === 'tender.generate_analysis') {
      return performToolWrite(ACTION_OF_TOOL[toolName]!, {
        method: 'POST', path: `/v1/tenders/${encodeURIComponent(targetTenderId!)}/analyses`,
        json: { type: args.analysisType, ...(args.tenderVersion !== undefined ? { tenderVersion: args.tenderVersion } : {}), ...(args.force !== undefined ? { force: args.force } : {}), ...(args.force === true ? { reason: 'regenerate' } : {}) },
      });
    }
    if (toolName === 'tender.status') {
      return performToolWrite(ACTION_OF_TOOL[toolName]!, {
        method: 'POST', path: `/v1/tenders/${encodeURIComponent(targetTenderId!)}/status`,
        json: { status: args.status },
      });
    }
    if (toolName === 'tender.claim') {
      return performToolWrite(ACTION_OF_TOOL[toolName]!, {
        method: 'POST', path: `/v1/tenders/${encodeURIComponent(targetTenderId!)}/claim`, json: {},
      });
    }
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
      return performToolWrite(ACTION_OF_TOOL[toolName]!, {
        method: 'POST', path: `/v1/analyses/${encodeURIComponent(analysisId)}/feedback`,
        json: { verdict: args.verdict, reason: args.verdict === 'worthwhile' ? '值得' : '不值得' },
      });
    }
    return undefined;
  };
}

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
  'opportunity.stage': '更新机会阶段',
  'opportunity.archive': '放弃并归档',
  'account.contact.create': '添加联系人',
  'contact.update': '编辑联系人',
  'tenant.update': '更新租户配置',
};

const CONTACT_FIELD_LIMITS: Record<string, number> = { title: 128, phone: 64, email: 256, wechat: 128, note: 1024 };
const CONTACT_KEYS = ['name', 'title', 'phone', 'email', 'wechat', 'isPrimary', 'note'];

function codePointLength(value: string): number {
  return [...value].length;
}

function validContactFields(json: Record<string, unknown>, creating: boolean): boolean {
  if (creating) {
    if (typeof json.name !== 'string') return false;
    const name = json.name.trim();
    if (!name || codePointLength(name) > 128) return false;
    for (const [key, limit] of Object.entries(CONTACT_FIELD_LIMITS)) {
      if (json[key] === undefined) continue;
      if (typeof json[key] !== 'string' || codePointLength(json[key] as string) > limit) return false;
    }
    if (json.isPrimary !== undefined && typeof json.isPrimary !== 'boolean') return false;
    return true;
  }
  if (!Object.keys(json).length) return false;
  if (json.name !== undefined) {
    if (typeof json.name !== 'string') return false;
    const name = json.name.trim();
    if (!name || codePointLength(name) > 128) return false;
  }
  for (const [key, limit] of Object.entries(CONTACT_FIELD_LIMITS)) {
    if (json[key] === undefined) continue;
    if (json[key] !== null && (typeof json[key] !== 'string' || codePointLength(json[key] as string) > limit)) return false;
  }
  if (json.isPrimary !== undefined && typeof json.isPrimary !== 'boolean') return false;
  return true;
}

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
    const account = rt ? radarAccountOf(rt) : undefined;
    const lifecycle = rt?.radarLifecycle;
    const capSnapshot = rt?.radarCapabilities && account?.confirmed ? rt.radarCapabilities.snapshot(account.accountKey) : undefined;
    const capabilityKnown = capSnapshot?.confirmed === true;
    const lifecycleEnabled = capabilityKnown && capSnapshot!.state === 'ready' && capSnapshot!.enabled.lifecycle === true;
    // Legacy / lifecycle=false: old servers must not receive If-Match from this client.
    // B7: P2 write actions are never stripped by the legacy lifecycle gate (capabilities are independent).
    const isP2Write = P2_WRITE_ACTIONS.has(action);
    const stripIfMatch = !isP2Write && capabilityKnown && (capSnapshot!.state === 'legacy' || capSnapshot!.enabled.lifecycle !== true);
    let headers: Record<string, string> = { ...(request.headers ?? {}) };
    const originalIfMatch = headerOf(headers, 'if-match');
    if (stripIfMatch && originalIfMatch) delete headers[originalIfMatch.key];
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
    const idempotencyKeyValue = request.idempotencyKey ?? headerOf(headers, 'idempotency-key')?.value;
    const hasValidIdempotency = typeof idempotencyKeyValue === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKeyValue);
    const opportunityStageMatch = /^\/v1\/opportunities\/([^/]+)\/stage$/.exec(request.path);
    const opportunityArchiveMatch = /^\/v1\/opportunities\/([^/]+)\/archive$/.exec(request.path);
    const accountContactCreateMatch = /^\/v1\/accounts\/([^/]+)\/contacts$/.exec(request.path);
    const contactUpdateMatch = /^\/v1\/contacts\/([^/]+)$/.exec(request.path);
    let opportunityId: string | undefined;
    if (opportunityStageMatch || opportunityArchiveMatch) {
      try { opportunityId = decodeURIComponent((opportunityStageMatch ?? opportunityArchiveMatch)![1]!); } catch { return fail('INVALID_ARGS', 'invalid opportunity id'); }
      if (!safeTargetId(opportunityId)) return fail('INVALID_ARGS', 'invalid opportunity id');
    }
    if (accountContactCreateMatch) {
      let accountId: string;
      try { accountId = decodeURIComponent(accountContactCreateMatch[1]!); } catch { return fail('INVALID_ARGS', 'invalid account id'); }
      if (!safeTargetId(accountId)) return fail('INVALID_ARGS', 'invalid account id');
    }
    if (contactUpdateMatch) {
      let contactId: string;
      try { contactId = decodeURIComponent(contactUpdateMatch[1]!); } catch { return fail('INVALID_ARGS', 'invalid contact id'); }
      if (!safeTargetId(contactId)) return fail('INVALID_ARGS', 'invalid contact id');
    }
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
    const isWrite = request.method !== 'GET' && request.method !== undefined;
    // Button writes with lifecycle=true: use the captured expectedRevision header verbatim; only when
    // absent fall back to main cache revision, and with no cache read detail once (never replace it).
    if (rt && lifecycle && account?.accountKey && isWrite && lifecycleEnabled && targetTenderId && !headerOf(headers, 'if-match')) {
      const cached = lifecycle.getTender(account.accountKey, targetTenderId);
      let revision = typeof cached?.revision === 'number' && cached.revision > 0 ? cached.revision : undefined;
      if (revision === undefined) {
        const detail = await transport({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(targetTenderId)}` });
        if (!detail.ok) return detail;
        const detailData = object(detail.data);
        if (detailData && typeof detailData.revision === 'number' && Number.isSafeInteger(detailData.revision) && detailData.revision > 0) {
          revision = detailData.revision;
          lifecycle.upsertTenderFromDetail(account.accountKey, detailData);
        }
      }
      if (revision !== undefined) headers['If-Match'] = formatIfMatch(revision);
    }
    // BLOCK 8: for writes carrying If-Match (or new interfaces), a pre-check 404/TARGET_UNKNOWN must not
    // block the server-ordered 428/409 TENDER_DELETED/REVISION_CONFLICT/404 semantics.
    const hasIfMatch = Boolean(headerOf(headers, 'if-match'));
    const tolerantPrecheck = hasIfMatch;
    const precheckTolerable = new Set(['NOT_FOUND', 'TARGET_UNKNOWN', 'TARGET_CATALOG_UNAVAILABLE']);
    if (targetTenderId) {
      const checked = await validateTarget(targetTenderId, `renderer:${action}`);
      if (!checked.ok) {
        if (tolerantPrecheck && precheckTolerable.has(checked.error.code)) {
          // BLOCK 8: with If-Match let the server decide 428/409/404; no cleanup here.
        } else {
          if (rt && account?.accountKey && checked.error.code === 'NOT_FOUND') {
            await applyRadarWriteConflict(rt, account.accountKey, targetTenderId, 'NOT_FOUND', undefined, async () => ({ ok: false, status: 404 }), action);
          }
          return fail(checked.error.code, checked.error.message);
        }
      }
    }
    // C7（计划 v8 §2.2/§6）：客户端**不做角色授权**。授权以服务端为准。
    let json = object(request.json);
    if (action === 'analysis.create') {
      if (request.method !== 'POST' || targetMatch?.[2] !== 'analyses' || !json || !exactKeys(json, ['type', 'tenderVersion', 'force', 'reason']) || json.type !== 'team') return fail('INVALID_ARGS', 'invalid analysis request');
      if (json.force !== undefined && typeof json.force !== 'boolean') return fail('INVALID_ARGS', 'invalid force flag');
      if (json.tenderVersion !== undefined && !Number.isSafeInteger(json.tenderVersion)) return fail('INVALID_ARGS', 'invalid tender version');
      if (json.force === true) json = { ...json, reason: 'regenerate' };
      else if (json.reason !== undefined) return fail('INVALID_ARGS', 'invalid analysis reason');
    } else if (action === 'tender.status') {
      if (request.method !== 'POST' || targetMatch?.[2] !== 'status' || !json || !exactKeys(json, ['status', 'note']) || !['new', 'following', 'won', 'lost', 'paused'].includes(String(json.status))) return fail('INVALID_ARGS', 'invalid status request');
      if (json.note !== undefined && (typeof json.note !== 'string' || [...json.note].length > 4000 || [...json.note.trim()].length > 4000)) return fail('INVALID_ARGS', 'invalid status note');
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
      const ifMatch = headerOf(headers, 'if-match');
      const uploadedHeaders: Record<string, string> = { ...(ifMatch ? { 'If-Match': ifMatch.value } : {}), 'Content-Type': contentType };
      headers = uploadedHeaders;
      request = {
        ...request,
        headers: uploadedHeaders,
        multipart: { field: 'file', filename: `${randomUUID()}.bin`, contentType },
      };
    } else if (action === 'opportunity.share') {
      if (request.method !== 'POST' || request.path !== '/v1/opportunities' || !json || !exactKeys(json, ['title', 'buyer', 'region', 'category', 'budget', 'deadline', 'description', 'sourceUrl', 'uploadIds'])) return fail('INVALID_ARGS', 'invalid shared opportunity');
      if (typeof json.title !== 'string' || !json.title.trim() || json.title.length > 300 || containsContactData(JSON.stringify(json))) return fail('PRIVACY_DENIED', 'shared opportunity contains private contact data');
      if (json.uploadIds !== undefined && (!Array.isArray(json.uploadIds) || json.uploadIds.some((id) => !safeTargetId(id)))) return fail('INVALID_ARGS', 'invalid upload ids');
    } else if (action === 'opportunity.stage') {
      if (request.method !== 'PUT' || !opportunityStageMatch || !json || !exactKeys(json, ['stage', 'paused', 'note'])) return fail('INVALID_ARGS', 'invalid stage request');
      if (!['lead', 'following', 'bidding', 'submitted', 'won', 'lost'].includes(String(json.stage))) return fail('INVALID_ARGS', 'invalid stage');
      if (json.paused !== undefined && typeof json.paused !== 'boolean') return fail('INVALID_ARGS', 'invalid paused flag');
      if (json.note !== undefined && (typeof json.note !== 'string' || codePointLength(json.note.trim()) > 4000)) return fail('INVALID_ARGS', 'invalid status note');
      if (!headerOf(headers, 'if-match')) return fail('INVALID_ARGS', 'If-Match required');
      if (!hasValidIdempotency) return fail('INVALID_ARGS', 'Idempotency-Key required');
    } else if (action === 'opportunity.archive') {
      if (request.method !== 'POST' || !opportunityArchiveMatch) return fail('INVALID_ARGS', 'invalid archive request');
      const body = request.json === undefined ? {} : json;
      if (!body || !exactKeys(body, ['reason'])) return fail('INVALID_ARGS', 'invalid archive request');
      if (body.reason !== undefined && body.reason !== 'manual_abandoned') return fail('INVALID_ARGS', 'invalid archive reason');
      json = body;
      request = { ...request, json: body };
      if (!headerOf(headers, 'if-match')) return fail('INVALID_ARGS', 'If-Match required');
      if (!hasValidIdempotency) return fail('INVALID_ARGS', 'Idempotency-Key required');
    } else if (action === 'account.contact.create') {
      if (request.method !== 'POST' || !accountContactCreateMatch || !json || !exactKeys(json, CONTACT_KEYS) || !validContactFields(json, true)) return fail('INVALID_ARGS', 'invalid contact request');
      if (!headerOf(headers, 'if-match')) return fail('INVALID_ARGS', 'If-Match required');
      if (!hasValidIdempotency) return fail('INVALID_ARGS', 'Idempotency-Key required');
    } else if (action === 'contact.update') {
      if (request.method !== 'PATCH' || !contactUpdateMatch || !json || !exactKeys(json, CONTACT_KEYS) || !validContactFields(json, false)) return fail('INVALID_ARGS', 'invalid contact request');
      if (!headerOf(headers, 'if-match')) return fail('INVALID_ARGS', 'If-Match required');
      if (!hasValidIdempotency) return fail('INVALID_ARGS', 'Idempotency-Key required');
    } else if (action === 'tenant.update') {
      if (request.method !== 'PUT' || request.path !== '/v1/config/tenant' || !json || !exactKeys(json, ['tenantId', 'knowledgeDatasetIds', 'budget', 'automaticAnalysis', 'features'])) return fail('INVALID_ARGS', 'invalid tenant config');
      if (typeof json.tenantId !== 'string' || !Array.isArray(json.knowledgeDatasetIds) || !object(json.automaticAnalysis) || !object(json.features)) return fail('INVALID_ARGS', 'invalid tenant config');
    } else return fail('ACTION_DENIED', 'unknown renderer action');
    /*
     * 用户同意在**渲染层**完成（APP 内模态，见 tender-radar 宿主的 `pendingWrite`）：
     * 主进程不弹任何原生弹框：它只负责校验（动作/路由/参数/目标二次复核）与审计。
     */
    if (targetTenderId) {
      const rechecked = await validateTarget(targetTenderId, `renderer-execute:${action}`);
      if (!rechecked.ok) {
        if (hasIfMatch && precheckTolerable.has(rechecked.error.code)) {
          // BLOCK 8: pass through to server-ordered semantic error.
        } else {
          if (rt && account?.accountKey && rechecked.error.code === 'NOT_FOUND') {
            await applyRadarWriteConflict(rt, account.accountKey, targetTenderId, 'NOT_FOUND', undefined, async () => ({ ok: false, status: 404 }), action);
          }
          return fail(rechecked.error.code, rechecked.error.message);
        }
      }
    }
    if (analysisMatch) {
      let analysisId: string;
      try { analysisId = decodeURIComponent(analysisMatch[1]); } catch { return fail('INVALID_ARGS', 'invalid analysis id'); }
      if (!safeTargetId(analysisId)) return fail('INVALID_ARGS', 'invalid analysis id');
      const verified = await verifyAnalysis(analysisId, action === 'analysis.cancel');
      if (!verified.ok) return verified.result;
      if (verified.targetTenderId !== targetTenderId) return fail('ANALYSIS_DENIED', 'analysis target changed after confirmation');
    }
    const forwardedHeaders = Object.keys(headers).length ? headers : undefined;
    const { headers: _originalHeaders, ...requestWithoutHeaders } = request;
    const result = await transport({
      ...requestWithoutHeaders, ...(request.json !== undefined ? { json } : {}),
      ...(forwardedHeaders ? { headers: forwardedHeaders } : {}),
      action: undefined,
    });
    if (result.ok && rt && account?.accountKey && targetTenderId) {
      applyRadarWriteBackfill(rt, account.accountKey, targetTenderId, action, result.data);
    }
    if (!result.ok && rt && targetTenderId && CONFLICT_CODES.has(result.error.code)) {
      await applyRadarWriteConflict(
        rt, account?.accountKey, targetTenderId, result.error.code, (result.error as { current?: unknown }).current,
        async (tenderId) => {
          const refreshed = await transport({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(tenderId)}` });
          return refreshed.ok
            ? { ok: true, status: refreshed.status, data: refreshed.data }
            : { ok: false, status: refreshed.error.status, error: refreshed.error };
        },
        action,
      );
    }
    if (action === 'analysis.cancel' && !result.ok && result.error.status === 409) {
      const analysisId = decodeURIComponent(analysisMatch![1]);
      const status = await transport({ method: 'GET', path: `/v1/analyses/${encodeURIComponent(analysisId)}/status` });
      if (!status.ok) return status;
      const progress = object(status.data);
      if (progress?.analysisId === analysisId && progress.tenderId === targetTenderId
        && ['succeeded', 'failed', 'cancelled'].includes(String(progress.status))) return status;
    }
    if (opportunityId && P2_WRITE_ACTIONS.has(action)) {
      await finalizeOpportunityWrite(rt, account?.accountKey, opportunityId, action, result, async (tenderId) => {
        const refreshed = await transport({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(tenderId)}` });
        return refreshed.ok
          ? { ok: true, status: refreshed.status, data: refreshed.data }
          : { ok: false, status: refreshed.error.status };
      });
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
