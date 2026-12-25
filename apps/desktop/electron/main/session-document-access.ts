/**
 * 进程内“主进程已确认过访问”的合同文档路径表（按 sessionId 隔离）。
 *
 * 用途：drop grant 带 30 分钟 TTL，但同一进程内的长审核/继续审核/历史结果预览
 * 不应因为 TTL 过期就永久 denied。只有曾经成功通过 document fence 的同一 session
 * 路径才会被记住；过期后仅对该 session 记住的路径做 review 级重新授权，
 * 不会放开任意路径。chooser 授权本身不再过期。
 */
import { resolve } from 'node:path';
import { grantDocumentPath, normalizeDocPath } from './document-bytes.js';

function keysOf(path: string): string[] {
  const raw = typeof path === 'string' ? path.trim() : '';
  if (!raw) return [];
  const keys = new Set<string>();
  keys.add(normalizeDocPath(raw));
  try {
    keys.add(normalizeDocPath(resolve(raw)));
  } catch { /* raw key covers malformed paths */ }
  return [...keys];
}

export interface SessionDocumentAccess {
  /** Remember a path only after it successfully passed the document fence for this session. */
  remember(sessionId: string, documentPath: string): void;
  /** True when this session previously had an allowed access to the same path. */
  isTrusted(sessionId: string, documentPath: string): boolean;
  /** Re-grant a remembered path after a drop TTL expiry; never grants arbitrary paths. */
  reauthorize(sessionId: string, documentPath: string): boolean;
  clear(sessionId: string): void;
}

export function createSessionDocumentAccess(): SessionDocumentAccess {
  const trusted = new Map<string, Set<string>>();

  const isTrusted = (sessionId: string, documentPath: string): boolean => {
    if (!sessionId || !documentPath) return false;
    const set = trusted.get(sessionId);
    if (!set || set.size === 0) return false;
    return keysOf(documentPath).some((key) => set.has(key));
  };

  return {
    remember(sessionId: string, documentPath: string): void {
      if (!sessionId || !documentPath) return;
      const keys = keysOf(documentPath);
      if (keys.length === 0) return;
      const set = trusted.get(sessionId) ?? new Set<string>();
      for (const key of keys) set.add(key);
      trusted.set(sessionId, set);
    },
    isTrusted,
    reauthorize(sessionId: string, documentPath: string): boolean {
      if (!isTrusted(sessionId, documentPath)) return false;
      // 主进程已验证过该 session 对该路径的访问；用 review 来源恢复为进程内有效 grant。
      grantDocumentPath(documentPath, 'review');
      return true;
    },
    clear(sessionId: string): void {
      trusted.delete(sessionId);
    },
  };
}
