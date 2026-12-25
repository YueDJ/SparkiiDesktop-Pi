/**
 * 合同会话归属解析（主进程唯一入口）。
 *
 * 查找顺序：review meta（已开始审核）→ 主进程自有的原子 owner 记录（createSession 即写）
 * → Pi 会话 JSONL 里的 contract_owner 自定义条目（历史/兼容兜底）。
 *
 * Pi 在首条 user/assistant 消息前不落盘（append_workflow_entry 只在内存），且空文件被
 * switch_session resume 时 header.id 会变、文件名后缀仍是 chat_sessions 主键。因此这里
 * 允许用 Pi 文件名后缀 / Pi 条目里的 sessionId 作为稳定 sessionId 的别名来命中同一份 owner
 * 记录，但返回的归属键仍来自可信存储；没有 owner 时由调用方按 scope 决定 fail-closed。
 */
import { basename } from 'node:path';
import { readContractSessionOwnerRecord, isValidContractSessionId } from './session-owner-meta.js';
import { scanReviewOwners, type ReviewOwnerRecord } from './review-store.js';

export interface ContractSessionOwner {
  userKey: string;
  scopeKey: string;
  reviewId?: string;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return trimmed;
}

export function normalizeContractOwnerPayload(raw: unknown): ContractSessionOwner | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const scopeKey = nonEmptyString(data.scopeKey)
    ?? nonEmptyString(data.userKey);
  const userKey = nonEmptyString(data.userKey) ?? scopeKey;
  const reviewId = nonEmptyString(data.reviewId) ?? undefined;
  return scopeKey && userKey ? { scopeKey, userKey, ...(reviewId ? { reviewId } : {}) } : null;
}

export function contractOwnerPayloadSessionId(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = nonEmptyString((raw as Record<string, unknown>).sessionId);
  return id && isValidContractSessionId(id) ? id : null;
}

/** 从 Pi 会话文件名（`<timestamp>_<sessionId>.jsonl` 或 `<sessionId>.jsonl`）提取稳定 id。 */
export function sessionIdCandidatesFromPiFile(piFile: string | null | undefined): string[] {
  if (typeof piFile !== 'string' || !piFile.trim()) return [];
  const base = basename(piFile.trim());
  if (!base.endsWith('.jsonl')) return [];
  const stem = base.slice(0, -'.jsonl'.length);
  const underscore = stem.lastIndexOf('_');
  const candidate = underscore >= 0 ? stem.slice(underscore + 1) : stem;
  return candidate && isValidContractSessionId(candidate) ? [candidate] : [];
}

export interface ResolveContractSessionOwnerParams {
  dataDir: string;
  sessionId: string;
  piFile?: string | null;
  /** listChatSessions 可一次性预扫描 review meta，避免逐行重扫。 */
  ownerMap?: Map<string, ReviewOwnerRecord>;
  /** 读取 Pi contract_owner 原始条目（没有文件/没有条目时返回 null）。 */
  readPiOwner?: () => unknown | Promise<unknown>;
  extraSessionIds?: readonly string[];
}

export async function resolveContractSessionOwnerFromStores(
  params: ResolveContractSessionOwnerParams,
): Promise<ContractSessionOwner | null> {
  const aliases: string[] = [];
  const addAlias = (id: string | null | undefined): void => {
    if (!id || !isValidContractSessionId(id) || aliases.includes(id)) return;
    aliases.push(id);
  };
  addAlias(params.sessionId);
  for (const id of params.extraSessionIds ?? []) addAlias(id);
  for (const id of sessionIdCandidatesFromPiFile(params.piFile)) addAlias(id);

  const owners = params.ownerMap ?? await scanReviewOwners(params.dataDir).catch(() => new Map());
  for (const alias of aliases) {
    const fromMeta = owners.get(alias);
    if (fromMeta) return { scopeKey: fromMeta.scopeKey, userKey: fromMeta.userKey, reviewId: fromMeta.reviewId };
  }
  for (const alias of aliases) {
    const record = await readContractSessionOwnerRecord(params.dataDir, alias).catch(() => null);
    if (record) return { scopeKey: record.scopeKey, userKey: record.userKey };
  }

  if (!params.readPiOwner) return null;
  let payload: unknown = null;
  try {
    payload = await params.readPiOwner();
  } catch {
    payload = null;
  }
  const payloadSessionId = contractOwnerPayloadSessionId(payload);
  if (payloadSessionId && !aliases.includes(payloadSessionId)) {
    const fromMeta = owners.get(payloadSessionId);
    if (fromMeta) return { scopeKey: fromMeta.scopeKey, userKey: fromMeta.userKey, reviewId: fromMeta.reviewId };
    const record = await readContractSessionOwnerRecord(params.dataDir, payloadSessionId).catch(() => null);
    if (record) return { scopeKey: record.scopeKey, userKey: record.userKey };
  }
  return normalizeContractOwnerPayload(payload);
}
