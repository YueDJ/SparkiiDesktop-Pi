import { createHash } from 'node:crypto';
import { hashPayload, type SecurityAction } from '@sparkii/approval';
import type { ConnectorExecutionOutcome } from '../security/connector-action-executor.js';
import type { MemoryService } from './service.js';

export interface MemoryExecutionDeps {
  service: MemoryService;
  audit: {
    append(event: {
      actor: string; action: string; resource: string; decision: string; ruleId: string;
      payloadSummary: string; sessionId: string; capability?: string; scope?: string;
    }): Promise<unknown>;
  };
  actor: string;
  sessionId: string;
  profileId: string;
  workspacePath?: string;
  workspaceKind?: 'auto' | 'user';
  assertOwner(): void;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const querySummary = (query: string) => JSON.stringify({ length: query.length, sha256: sha(query) });
const fail = (decision: 'denied' | 'failed', code: string, ruleId: string): ConnectorExecutionOutcome => ({
  failure: { decision, code, ruleId, message: code, audited: false },
});

export async function executeMemoryToolAction(action: SecurityAction, deps: MemoryExecutionDeps): Promise<ConnectorExecutionOutcome> {
  const args = (action.payload ?? {}) as Record<string, unknown>;
  const record = async (act: string, decision: string, summary: string) => {
    await deps.audit.append({
      actor: deps.actor,
      action: act,
      resource: 'memory',
      decision,
      ruleId: 'memory.trusted-branch',
      payloadSummary: summary.slice(0, 512),
      sessionId: deps.sessionId,
      capability: action.capability,
      scope: 'plugin',
    }).catch(() => {});
  };
  try { deps.assertOwner(); }
  catch { return fail('denied', 'TASK_REVOKED', 'task-grant.revoked'); }
  try {
    if (!deps.service.getSettings().enabled) return fail('denied', 'MEMORY_DISABLED', 'memory.disabled');
    if (action.toolName === 'memory_remember') {
      const text = String(args.text ?? '').trim();
      if (!text) return fail('failed', 'MEMORY_TOOL_FAILED', 'memory.execution-failed');
      const scope = String(args.scope ?? 'user');
      const entry = deps.service.addMemory({
        scope: scope === 'agent' ? `agent:${deps.profileId}` : scope,
        agentId: deps.profileId,
        text,
        pinned: args.pinned === true,
        sessionId: deps.sessionId,
        excerpt: text,
        workspacePath: deps.workspacePath,
        workspaceKind: deps.workspaceKind,
      });
      deps.assertOwner();
      await record('memory.remember', 'allowed', `${scope}:${entry.id}`);
      return { result: { ok: true, id: entry.id, text: entry.text } };
    }
    if (action.toolName === 'memory_search') {
      const query = String(args.query ?? '');
      const hits = deps.service.searchMemory(query, {
        limit: Math.min(20, Math.max(1, Number(args.limit ?? 10))),
        includeHistory: args.includeHistory === true,
      });
      deps.assertOwner();
      await record('memory.search', 'allowed', querySummary(query));
      return { result: { ok: true, hits } };
    }
    if (action.toolName === 'memory_forget') {
      const query = String(args.query ?? args.text ?? '').trim();
      const boundIds = Array.isArray(args.hitIds) ? args.hitIds.map(String) : [];
      const boundDigest = typeof args.hitDigest === 'string' ? args.hitDigest : '';
      if (action.noopReason === 'memory-forget-empty' || boundIds.length === 0) {
        await record('memory.forget', 'allowed', JSON.stringify({
          removed: 0, empty: true, query: { length: query.length, sha256: sha(query) },
        }));
        return { result: { ok: false, reason: '未找到匹配的记忆' } };
      }
      const current = deps.service.store.search(query, { limit: 5, includeHistory: true })
        .filter((hit) => hit.kind === 'memory')
        .sort((a, b) => a.id.localeCompare(b.id));
      const currentIds = current.map((hit) => hit.id);
      const currentDigest = hashPayload(current.map((hit) => ({ id: hit.id, textSha256: hashPayload(hit.text) })));
      if (currentIds.length !== boundIds.length
        || currentIds.some((id, index) => id !== boundIds[index])
        || currentDigest !== boundDigest) {
        await record('memory.forget', 'failed', JSON.stringify({
          changed: true, query: { length: query.length, sha256: sha(query) }, currentDigest,
        }));
        return fail('failed', 'MEMORY_TARGETS_CHANGED', 'memory.targets-changed');
      }
      let removed = 0;
      let ownerLost = false;
      for (const hit of current) {
        try { deps.assertOwner(); } catch { ownerLost = true; break; }
        if (!deps.service.store.rowFor(hit.id)) continue;
        deps.service.deleteMemory(hit.id, { mode: 'normal' });
        removed += 1;
      }
      try { deps.assertOwner(); } catch { ownerLost = true; }
      await record('memory.forget', ownerLost ? 'denied' : 'allowed', JSON.stringify({
        removed, ...(ownerLost ? { ownerLost: true } : {}),
      }));
      if (ownerLost) return fail('denied', 'TASK_REVOKED', 'task-grant.revoked');
      return { result: { ok: true, removed } };
    }
    return fail('denied', 'UNKNOWN_MEMORY_TOOL', 'memory.unknown-tool');
  } catch (error) {
    await record(action.toolName, 'failed', 'memory-tool-error');
    if (/owner|revok|admission|no longer/i.test(error instanceof Error ? error.message : String(error))) {
      return fail('denied', 'TASK_REVOKED', 'task-grant.revoked');
    }
    return fail('failed', 'MEMORY_TOOL_FAILED', 'memory.execution-failed');
  }
}
