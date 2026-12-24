import type { TaskGrantRegistry } from '@sparkii/approval';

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

export function createSessionApprovalMemory(): SessionApprovalMemory {
  const shellGrants = new Set<string>();
  const toolGrants = new Set<string>();
  return {
    allowsShell: (sessionId) => shellGrants.has(shellKey(sessionId)),
    grantShell: (sessionId) => { shellGrants.add(shellKey(sessionId)); },
    allowsTool: (sessionId, toolName, resourceKey) =>
      toolGrants.has(toolKey(sessionId, toolName, resourceKey)),
    grantTool: (sessionId, toolName, resourceKey) => {
      toolGrants.add(toolKey(sessionId, toolName, resourceKey));
    },
    clearSession: (sessionId) => {
      shellGrants.delete(shellKey(sessionId));
      const prefix = sessionPrefix(sessionId);
      for (const key of [...toolGrants]) {
        if (key.startsWith(prefix)) toolGrants.delete(key);
      }
    },
    clear: () => { shellGrants.clear(); toolGrants.clear(); },
  };
}

/**
 * Production lifecycle binding: grant revocations invalidate session approval
 * memory, except `replaced` (a new prompt for the same session keeps the
 * session-scoped approval across turns). Session deletion also calls
 * clearSession explicitly for sessions without an active grant.
 */
export function bindApprovalMemoryToGrantRevocations(
  registry: TaskGrantRegistry,
  memory: SessionApprovalMemory,
): () => void {
  return registry.onRevokeWithSession((_taskId, reason, sessionId) => {
    if (sessionId && reason !== 'replaced') memory.clearSession(sessionId);
  });
}
