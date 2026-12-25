/**
 * 轻量合同会话标题兜底元数据：解决 Pi 会话在首条消息落盘前（仅 preflight、无 jsonl）
 * 重启后丢失标题的问题。只存 sessionId + 已发布的标题，不含合同内容。
 * Pi jsonl 的 session_info 仍是标题真相源；这里仅在 Pi 无 name 时作为列表兜底。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function titlesRoot(dataDir: string): string {
  return resolve(dataDir, 'contract-review', 'session-titles');
}

function titlePath(dataDir: string, sessionId: string): string | null {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) return null;
  const root = titlesRoot(dataDir);
  const file = resolve(root, `${sessionId}.json`);
  if (!file.startsWith(root + sep)) return null;
  return file;
}

export async function writeSessionTitleFallback(dataDir: string, sessionId: string, title: string): Promise<void> {
  const file = titlePath(dataDir, sessionId);
  const trimmed = String(title ?? '').trim().slice(0, 200);
  if (!file || !trimmed) return;
  await mkdir(titlesRoot(dataDir), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify({ schemaVersion: 1, sessionId, title: trimmed, updatedAt: new Date().toISOString() }), 'utf8');
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readSessionTitleFallback(dataDir: string, sessionId: string): Promise<string | null> {
  const file = titlePath(dataDir, sessionId);
  if (!file) return null;
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as { sessionId?: unknown; title?: unknown };
    if (raw?.sessionId !== sessionId) return null;
    return typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : null;
  } catch {
    return null;
  }
}

export async function deleteSessionTitleFallback(dataDir: string, sessionId: string): Promise<void> {
  const file = titlePath(dataDir, sessionId);
  if (!file) return;
  await rm(file, { force: true }).catch(() => undefined);
}
