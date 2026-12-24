/**
 * P1-6 §8.4 旧 local 标书项目认领（主进程纯决策层）。
 *
 * 认领资格与原子写入都由这里判定；IPC 只负责把 fenced 读写/账号解析接进来。
 * 不调用 `writeProject`（那会改 `updatedAt` / 重算 `progress`）：解析后 JSON 只改
 * `source.accountId`。
 */
import type { RadarAccountResolution } from './tender-radar-account.js';
import { effectiveAccountId } from '../../shared/bid-project/project-store.js';

export interface ProjectClaimRequestItem {
  sessionId: string;
  projectId?: string;
}

export interface ProjectClaimConflict {
  sessionId: string;
  projectId?: string;
  name?: string;
  targetTenderId: string;
  existingSessionId?: string;
  existingProjectId?: string;
  existingProjectName?: string;
  reason?: 'same-tender';
}

export interface ProjectClaimSucceeded {
  projectId: string;
  name: string;
  sessionId: string;
}

export interface ProjectClaimFailed {
  projectId?: string;
  name?: string;
  sessionId: string;
  code: 'CLAIM_FAILED' | 'CLAIM_CONFLICT';
  message?: string;
}

export interface ProjectClaimBatchResult {
  ok: boolean;
  code?: 'IDENTITY_UNCONFIRMED' | 'CLAIM_FAILED' | 'CLAIM_CONFLICT';
  message?: string;
  retryable?: boolean;
  succeeded: ProjectClaimSucceeded[];
  conflicts: ProjectClaimConflict[];
  failed: ProjectClaimFailed[];
}

export interface ProjectClaimPrecheckResult {
  ok: boolean;
  code?: 'IDENTITY_UNCONFIRMED' | 'CLAIM_FAILED';
  message?: string;
  conflicts: ProjectClaimConflict[];
  failed?: ProjectClaimFailed[];
}

export interface ProjectClaimExisting {
  sessionId: string;
  projectId?: string;
  name?: string;
}

export interface ProjectClaimHost {
  resolveAccount(): RadarAccountResolution;
  sessionProfileId(sessionId: string): Promise<string | undefined>;
  readProject(sessionId: string): Promise<{ ok: true; content: string } | { ok: false; reason?: string }>;
  /** 当前账号已拥有的同 targetTenderId 雷达项目（由主进程走 fenced 扫描/缓存）。 */
  findExisting(accountKey: string, targetTenderIds: string[]): Promise<Map<string, ProjectClaimExisting>>;
  /** 专用 fenced 原子写（Admission + 审计 + temp/fsync/rename）。 */
  atomicWrite(input: {
    sessionId: string;
    content: string;
    projectId: string;
    name: string;
    targetTenderId: string;
  }): Promise<{ ok: true } | { ok: false; code: 'CLAIM_FAILED'; reason?: string }>;
  /** 成功后的主进程收尾：清 chat-session-titles cache 并广播 project-changed。 */
  onClaimed(): Promise<void> | void;
}

export interface ParsedClaimCandidate {
  raw: Record<string, unknown>;
  source: Record<string, unknown>;
  projectId: string;
  name: string;
  targetTenderId: string;
}

export function parseClaimCandidate(content: string): { ok: true; candidate: ParsedClaimCandidate } | { ok: false; code: 'CLAIM_FAILED' | 'CLAIM_CONFLICT'; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, code: 'CLAIM_FAILED', message: 'project.json 解析失败' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'CLAIM_FAILED', message: 'project.json 不是对象' };
  }
  const raw = parsed as Record<string, unknown>;
  const sourceValue = raw.source;
  if (!sourceValue || typeof sourceValue !== 'object' || Array.isArray(sourceValue)) {
    return { ok: false, code: 'CLAIM_FAILED', message: '无来源的手动项目不可认领' };
  }
  const source = sourceValue as Record<string, unknown>;
  if (source.kind !== 'tender-radar') {
    return { ok: false, code: 'CLAIM_FAILED', message: '非招标雷达项目不可认领' };
  }
  const targetTenderId = typeof source.targetTenderId === 'string' ? source.targetTenderId.trim() : '';
  if (!targetTenderId) {
    return { ok: false, code: 'CLAIM_FAILED', message: '缺少来源商机 id' };
  }
  if (Object.prototype.hasOwnProperty.call(source, 'accountId') && source.accountId !== undefined) {
    if (typeof source.accountId !== 'string') {
      return { ok: false, code: 'CLAIM_FAILED', message: 'source.accountId 类型非法' };
    }
    const trimmedAccountId = source.accountId.trim();
    if (trimmedAccountId && (/[\u0000-\u001f\u007f/\\]/.test(trimmedAccountId) || trimmedAccountId === '.' || trimmedAccountId === '..')) {
      return { ok: false, code: 'CLAIM_FAILED', message: 'source.accountId 非法' };
    }
  }
  const owner = effectiveAccountId({ accountId: typeof source.accountId === 'string' ? source.accountId : undefined });
  if (owner !== 'local') {
    return { ok: false, code: 'CLAIM_CONFLICT', message: '项目已归属其他账号或已认领' };
  }
  const projectId = typeof raw.id === 'string' ? raw.id : '';
  const name = typeof raw.name === 'string' ? raw.name : '';
  return {
    ok: true,
    candidate: { raw, source, projectId, name, targetTenderId },
  };
}

/** 解析后 JSON 仅 `source.accountId` 变化；其他字段原样保留。 */
export function claimedProjectContent(candidate: ParsedClaimCandidate, accountKey: string): string {
  const next = {
    ...candidate.raw,
    source: {
      ...candidate.source,
      accountId: accountKey,
    },
  };
  return JSON.stringify(next, null, 2);
}

function normalizeItems(items: ReadonlyArray<ProjectClaimRequestItem>): ProjectClaimRequestItem[] {
  const out: ProjectClaimRequestItem[] = [];
  const seen = new Set<string>();
  for (const item of items ?? []) {
    const sessionId = typeof item?.sessionId === 'string' ? item.sessionId.trim() : '';
    if (!sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);
    out.push({
      sessionId,
      ...(typeof item.projectId === 'string' && item.projectId.trim() ? { projectId: item.projectId.trim() } : {}),
    });
  }
  return out;
}

export async function precheckProjectClaim(
  host: ProjectClaimHost,
  rawItems: ReadonlyArray<ProjectClaimRequestItem>,
): Promise<ProjectClaimPrecheckResult> {
  const account = host.resolveAccount();
  if (account.state === 'unconfirmed') {
    return {
      ok: false,
      code: 'IDENTITY_UNCONFIRMED',
      message: '当前账号尚未确认，请联网后重试',
      conflicts: [],
    };
  }
  if (account.state !== 'confirmed') {
    return { ok: false, code: 'CLAIM_FAILED', message: '仅登录账号可认领本机项目', conflicts: [] };
  }
  const accountKey = account.accountKey;
  const items = normalizeItems(rawItems);
  if (items.length === 0) return { ok: true, conflicts: [], failed: [] };
  const conflicts: ProjectClaimConflict[] = [];
  const failed: ProjectClaimFailed[] = [];
  const parsed: Array<{ item: ProjectClaimRequestItem; candidate: ParsedClaimCandidate }> = [];
  for (const item of items) {
    if ((await host.sessionProfileId(item.sessionId)) !== 'bid-writing') {
      failed.push({ sessionId: item.sessionId, ...(item.projectId ? { projectId: item.projectId } : {}), code: 'CLAIM_FAILED', message: '目标会话不是标书写作项目' });
      continue;
    }
    const read = await host.readProject(item.sessionId);
    if (!read.ok) {
      failed.push({ sessionId: item.sessionId, ...(item.projectId ? { projectId: item.projectId } : {}), code: 'CLAIM_FAILED', message: read.reason ?? 'project.json 读不出来' });
      continue;
    }
    const result = parseClaimCandidate(read.content);
    if (!result.ok) {
      failed.push({ sessionId: item.sessionId, ...(item.projectId ? { projectId: item.projectId } : {}), code: result.code, message: result.message });
      continue;
    }
    parsed.push({ item, candidate: result.candidate });
  }
  if (parsed.length === 0) return { ok: true, conflicts: [], failed };
  const existing = await host.findExisting(accountKey, parsed.map(({ candidate }) => candidate.targetTenderId));
  for (const { item, candidate } of parsed) {
    const hit = existing.get(candidate.targetTenderId);
    if (!hit) continue;
    conflicts.push({
      sessionId: item.sessionId,
      ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
      ...(candidate.name ? { name: candidate.name } : {}),
      targetTenderId: candidate.targetTenderId,
      existingSessionId: hit.sessionId,
      ...(hit.projectId ? { existingProjectId: hit.projectId } : {}),
      ...(hit.name ? { existingProjectName: hit.name } : {}),
      reason: 'same-tender',
    });
  }
  return { ok: true, conflicts, failed };
}

export async function claimProjects(
  host: ProjectClaimHost,
  rawItems: ReadonlyArray<ProjectClaimRequestItem>,
): Promise<ProjectClaimBatchResult> {
  const account = host.resolveAccount();
  if (account.state === 'unconfirmed') {
    return {
      ok: false,
      code: 'IDENTITY_UNCONFIRMED',
      message: '当前账号尚未确认，请联网后重试',
      retryable: true,
      succeeded: [],
      conflicts: [],
      failed: [],
    };
  }
  if (account.state !== 'confirmed') {
    return {
      ok: false,
      code: 'CLAIM_FAILED',
      message: '仅登录账号可认领本机项目',
      succeeded: [],
      conflicts: [],
      failed: [],
    };
  }
  const accountKey = account.accountKey;
  const items = normalizeItems(rawItems);
  const succeeded: ProjectClaimSucceeded[] = [];
  const conflicts: ProjectClaimConflict[] = [];
  const failed: ProjectClaimFailed[] = [];
  if (items.length === 0) return { ok: true, succeeded, conflicts, failed };

  const candidates: Array<{ item: ProjectClaimRequestItem; candidate: ParsedClaimCandidate }> = [];
  for (const item of items) {
    if ((await host.sessionProfileId(item.sessionId)) !== 'bid-writing') {
      failed.push({ sessionId: item.sessionId, ...(item.projectId ? { projectId: item.projectId } : {}), code: 'CLAIM_FAILED', message: '目标会话不是标书写作项目' });
      continue;
    }
    const read = await host.readProject(item.sessionId);
    if (!read.ok) {
      failed.push({ sessionId: item.sessionId, ...(item.projectId ? { projectId: item.projectId } : {}), code: 'CLAIM_FAILED', message: 'project.json 读不出来' });
      continue;
    }
    const parsed = parseClaimCandidate(read.content);
    if (!parsed.ok) {
      failed.push({
        sessionId: item.sessionId,
        ...(item.projectId ? { projectId: item.projectId } : {}),
        code: parsed.code,
        message: parsed.message,
      });
      continue;
    }
    candidates.push({ item, candidate: parsed.candidate });
  }
  if (candidates.length === 0) {
    const conflictOnly = failed.length > 0 && failed.every((entry) => entry.code === 'CLAIM_CONFLICT');
    return conflictOnly
      ? { ok: false, code: 'CLAIM_CONFLICT', message: failed[0].message, succeeded, conflicts, failed }
      : { ok: false, code: 'CLAIM_FAILED', message: failed[0]?.message ?? '认领失败', succeeded, conflicts, failed };
  }

  const existing = await host.findExisting(accountKey, candidates.map(({ candidate }) => candidate.targetTenderId));
  let wroteAny = false;
  for (const { item, candidate } of candidates) {
    const hit = existing.get(candidate.targetTenderId);
    if (hit) {
      conflicts.push({
        sessionId: item.sessionId,
        ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
        ...(candidate.name ? { name: candidate.name } : {}),
        targetTenderId: candidate.targetTenderId,
        existingSessionId: hit.sessionId,
        ...(hit.projectId ? { existingProjectId: hit.projectId } : {}),
        ...(hit.name ? { existingProjectName: hit.name } : {}),
        reason: 'same-tender',
      });
      continue;
    }
    const write = await host.atomicWrite({
      sessionId: item.sessionId,
      content: claimedProjectContent(candidate, accountKey),
      projectId: candidate.projectId,
      name: candidate.name,
      targetTenderId: candidate.targetTenderId,
    });
    if (!write.ok) {
      failed.push({
        sessionId: item.sessionId,
        ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
        ...(candidate.name ? { name: candidate.name } : {}),
        code: 'CLAIM_FAILED',
        ...(write.reason ? { message: write.reason } : {}),
      });
      continue;
    }
    wroteAny = true;
    succeeded.push({ projectId: candidate.projectId, name: candidate.name, sessionId: item.sessionId });
    existing.set(candidate.targetTenderId, {
      sessionId: item.sessionId,
      ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
      ...(candidate.name ? { name: candidate.name } : {}),
    });
  }
  if (wroteAny) await host.onClaimed();

  if (succeeded.length > 0) {
    return { ok: true, succeeded, conflicts, failed };
  }
  if (conflicts.length > 0 && failed.length === 0) {
    return {
      ok: false,
      code: 'CLAIM_CONFLICT',
      message: '当前账号已有同一条商机的项目',
      succeeded,
      conflicts,
      failed,
    };
  }
  return {
    ok: false,
    code: 'CLAIM_FAILED',
    message: failed[0]?.message ?? '认领失败',
    succeeded,
    conflicts,
    failed,
  };
}
