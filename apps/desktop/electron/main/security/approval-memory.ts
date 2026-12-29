import type { TaskGrantRegistry } from '@sparkii/approval';

export interface SessionApprovalGrant {
  sessionId: string;
  kind: 'shell' | 'tool';
  toolName?: string;
  resourceKey?: string;
}

/**
 * Per-session approval memory. It lives only in Main memory: never written to
 * JSONL or settings and lost on app exit / session close. High-risk and
 * requireApproval asks are never eligible and never consult this store.
 */
export interface SessionApprovalMemory {
  allowsShell(sessionId: string): boolean;
  grantShell(sessionId: string): void;
  allowsTool(sessionId: string, toolName: string, resourceKey: string): boolean;
  grantTool(sessionId: string, toolName: string, resourceKey: string): void;
  clearSession(sessionId: string): void;
  clear(): void;
  list(): SessionApprovalGrant[];
  revokeShell(sessionId: string): boolean;
  revokeTool(sessionId: string, toolName: string, resourceKey: string): boolean;
  revoke(grant: SessionApprovalGrant): boolean;
}

const KEY_SEPARATOR = '\u0000';
const SHELL_SCOPE = 'shell';

function shellKey(sessionId: string): string {
  return `${sessionId}${KEY_SEPARATOR}${SHELL_SCOPE}`;
}

function toolKey(sessionId: string, toolName: string, resourceKey: string): string {
  return `${sessionId}${KEY_SEPARATOR}tool${KEY_SEPARATOR}${toolName}${KEY_SEPARATOR}${resourceKey}`;
}

function sessionPrefix(sessionId: string): string {
  return `${sessionId}${KEY_SEPARATOR}`;
}

function parseGrant(key: string): SessionApprovalGrant | null {
  const parts = key.split(KEY_SEPARATOR);
  if (parts.length < 2) return null;
  const sessionId = parts[0] ?? '';
  if (parts[1] === SHELL_SCOPE) return { sessionId, kind: 'shell' };
  if (parts[1] === 'tool' && parts.length >= 4) {
    return {
      sessionId,
      kind: 'tool',
      toolName: parts[2] ?? '',
      resourceKey: parts.slice(3).join(KEY_SEPARATOR),
    };
  }
  return null;
}

export function createSessionApprovalMemory(): SessionApprovalMemory {
  const shellKeys = new Set<string>();
  const toolGrants = new Set<string>();
  return {
    allowsShell: (sessionId) => shellKeys.has(shellKey(sessionId)),
    grantShell: (sessionId) => { shellKeys.add(shellKey(sessionId)); },
    allowsTool: (sessionId, toolName, resourceKey) =>
      toolGrants.has(toolKey(sessionId, toolName, resourceKey)),
    grantTool: (sessionId, toolName, resourceKey) => {
      toolGrants.add(toolKey(sessionId, toolName, resourceKey));
    },
    clearSession: (sessionId) => {
      shellKeys.delete(shellKey(sessionId));
      const prefix = sessionPrefix(sessionId);
      for (const key of [...toolGrants]) {
        if (key.startsWith(prefix)) toolGrants.delete(key);
      }
    },
    clear: () => { shellKeys.clear(); toolGrants.clear(); },
    list: () => {
      const grants: SessionApprovalGrant[] = [];
      for (const key of shellKeys) {
        const parsed = parseGrant(key);
        if (parsed) grants.push(parsed);
      }
      for (const key of toolGrants) {
        const parsed = parseGrant(key);
        if (parsed) grants.push(parsed);
      }
      return grants.sort((a, b) => a.sessionId.localeCompare(b.sessionId)
        || a.kind.localeCompare(b.kind)
        || (a.toolName ?? '').localeCompare(b.toolName ?? '')
        || (a.resourceKey ?? '').localeCompare(b.resourceKey ?? ''));
    },
    revokeShell: (sessionId) => shellKeys.delete(shellKey(sessionId)),
    revokeTool: (sessionId, toolName, resourceKey) => toolGrants.delete(toolKey(sessionId, toolName, resourceKey)),
    revoke: (grant) => grant.kind === 'shell'
      ? shellKeys.delete(shellKey(grant.sessionId))
      : toolGrants.delete(toolKey(grant.sessionId, grant.toolName ?? '', grant.resourceKey ?? '')),
  };
}

/**
 * Production lifecycle binding.
 *
 * Session approval memory is scoped to the chat session, NOT to a single prompt/turn task grant:
 * per-turn `session-ended` / `runtime-released` / `replaced` / `workspace-changed` / user abort /
 * grant expiry must preserve it so “本会话允许普通 Shell/此工具” actually holds across turns in the
 * same session. It is cleared only by explicit session lifecycle deletion / all-grant revocation
 * IPC (`clearSession`) or by process restart (memory is process-local, never persisted).
 */
export function bindApprovalMemoryToGrantRevocations(
  registry: TaskGrantRegistry,
  memory: SessionApprovalMemory,
): () => void {
  // Current TaskGrantRegistry only emits per-turn task revoke reasons. Keep the binding for
  // explicit future session-close reasons; never clear on task/turn lifecycle events.
  return registry.onRevokeWithSession((_taskId, reason, sessionId) => {
    if (sessionId && (reason === 'session-closed' || reason === 'session-deleted')) {
      memory.clearSession(sessionId);
    }
  });
}
