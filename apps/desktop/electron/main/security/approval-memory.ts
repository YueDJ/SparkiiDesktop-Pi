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

function shellKey(sessionId: string): string {
  return `${sessionId}shell`;
}

function toolKey(sessionId: string, toolName: string, resourceKey: string): string {
  return `${sessionId}${toolName}${resourceKey}`;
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
      const prefix = `${sessionId}`;
      for (const key of [...toolGrants]) {
        if (key.startsWith(prefix)) toolGrants.delete(key);
      }
    },
    clear: () => { shellGrants.clear(); toolGrants.clear(); },
  };
}
