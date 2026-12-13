/**
 * 会话租约（设计 §3.3 / §4.2 / 附录 G1）。
 *
 * 租约只用来解析 `workspaceRoot` 与审计归属，不给任何写权限上的特权：
 *  - 同一 workspace 有多个会话时取 `updated_at` 最大（`chat_sessions.updated_at`），
 *    并写进状态快照的 `lease` 字段；
 *  - 没有任何会话 ⇒ 返回 `null`：管线用 **workspace 级内部身份**继续对账与编译
 *    （审计 `sessionId:null`），**不许因为"没会话"永久停摆**；
 *  - 打开项目（`artifactsResolveWorkspace`）时重选租约。
 */
import { normalize as normalizePath } from 'node:path';

export interface LeaseSessionRecord {
  id: string;
  workspacePath?: string;
  updatedAt?: number;
}

export interface LeaseResolverDeps {
  chatSessions: { list(profileId?: string): LeaseSessionRecord[] };
}

export interface LeaseResolver {
  /** 该工作区当前最活跃的会话（没有 = null，调用方用 workspace 级身份）。 */
  resolve(workspaceRoot: string): string | null;
}

function canonicalKey(value: string): string {
  const slashed = String(value ?? '').trim().replace(/\\/g, '/');
  if (!slashed) return '';
  return normalizePath(slashed).replace(/\/+$/, '').toLowerCase();
}

export function createLeaseResolver(deps: LeaseResolverDeps): LeaseResolver {
  return {
    resolve(workspaceRoot) {
      const wanted = canonicalKey(workspaceRoot);
      if (!wanted) return null;
      let best: LeaseSessionRecord | null = null;
      let sessions: LeaseSessionRecord[] = [];
      try {
        sessions = deps.chatSessions.list();
      } catch {
        return null;
      }
      for (const session of sessions) {
        if (canonicalKey(String(session.workspacePath ?? '')) !== wanted) continue;
        // 已归档会话不再当租约（工作区还在，只是没人开着它）。
        if ((session as { archived?: boolean }).archived) continue;
        if (!best || (session.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = session;
      }
      return best?.id ?? null;
    },
  };
}
