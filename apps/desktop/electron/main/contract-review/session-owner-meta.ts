/**
 * 主进程自有的合同会话归属元数据（与 session-title-meta 同构）。
 *
 * 为什么需要它：Pi SDK 在首条 user/assistant 消息之前不会把会话文件（包括
 * append_workflow_entry 写入的 contract_owner setup 条目）落盘；登录态下新建
 * contract-review 会话后立刻 openChatSession/listChatSessions，仅靠 review meta
 * 或 Pi JSONL 会解析不到 owner 而被 fail-closed 拒绝。
 *
 * 本记录在 createSession 返回前原子写入，只包含稳定 sessionId 与归属键
 * （userKey/scopeKey），不含合同内容或凭据；session-title-meta 仍独立管理标题。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SCHEMA_VERSION = 1 as const;

export interface ContractSessionOwnerRecord {
  schemaVersion: 1;
  sessionId: string;
  userKey: string;
  scopeKey: string;
  createdAt: string;
}

export function isValidContractSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId) && !sessionId.includes('..');
}

function ownersRoot(dataDir: string): string {
  return resolve(dataDir, 'contract-review', 'session-owners');
}

function ownerPath(dataDir: string, sessionId: string): string | null {
  if (!isValidContractSessionId(sessionId)) return null;
  const root = ownersRoot(dataDir);
  const file = resolve(root, `${sessionId}.json`);
  if (!file.startsWith(root + sep)) return null;
  return file;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return trimmed;
}

export async function writeContractSessionOwnerRecord(
  dataDir: string,
  input: {
    sessionId: string;
    userKey: string;
    scopeKey: string;
    createdAt?: string;
  },
): Promise<void> {
  const file = ownerPath(dataDir, input.sessionId);
  if (!file) throw new Error('无效的合同会话标识');
  const userKey = nonEmptyString(input.userKey);
  const scopeKey = nonEmptyString(input.scopeKey);
  if (!userKey || !scopeKey) throw new Error('合同会话归属信息不完整');
  const createdAt = typeof input.createdAt === 'string' && input.createdAt.trim()
    ? input.createdAt.trim()
    : new Date().toISOString();
  const record: ContractSessionOwnerRecord = {
    schemaVersion: SCHEMA_VERSION,
    sessionId: input.sessionId,
    userKey,
    scopeKey,
    createdAt,
  };
  await mkdir(ownersRoot(dataDir), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify(record), 'utf8');
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readContractSessionOwnerRecord(
  dataDir: string,
  sessionId: string,
): Promise<ContractSessionOwnerRecord | null> {
  const file = ownerPath(dataDir, sessionId);
  if (!file) return null;
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Partial<ContractSessionOwnerRecord>;
    if (raw?.schemaVersion !== SCHEMA_VERSION || raw.sessionId !== sessionId) return null;
    const userKey = nonEmptyString(raw.userKey);
    const scopeKey = nonEmptyString(raw.scopeKey);
    const createdAt = typeof raw.createdAt === 'string' && raw.createdAt.trim() ? raw.createdAt.trim() : null;
    if (!userKey || !scopeKey || !createdAt) return null;
    return { schemaVersion: SCHEMA_VERSION, sessionId, userKey, scopeKey, createdAt };
  } catch {
    return null;
  }
}

export async function deleteContractSessionOwnerRecord(dataDir: string, sessionId: string): Promise<void> {
  const file = ownerPath(dataDir, sessionId);
  if (!file) return;
  await rm(file, { force: true }).catch(() => undefined);
}

export const CONTRACT_SESSION_OWNER_SCHEMA_VERSION = SCHEMA_VERSION;
