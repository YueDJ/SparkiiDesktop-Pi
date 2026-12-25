import { readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  parseSessionEntries,
  SessionManager,
  type SessionEntry,
  type SessionInfo,
} from "@earendil-works/pi-coding-agent";

export interface PiSessionSummary {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  firstMessage: string;
  created: Date;
  modified: Date;
  messageCount: number;
}

interface CatalogCacheEntry {
  fingerprint: string;
  sessions: PiSessionSummary[];
  pending?: { fingerprint: string; promise: Promise<PiSessionSummary[]> };
}

const catalogCache = new Map<string, CatalogCacheEntry>();

/**
 * Cheap, per-process counters for the directory cache. They exist so a
 * regression can be pinned by a test ("the second call must not re-parse") and
 * so the session-list performance report has numbers instead of guesses.
 */
export interface SessionCatalogStats {
  /** listPiSessions invocations. */
  scans: number;
  /** Full JSONL directory parses (SessionManager.listAll). */
  parses: number;
  /** Scans served from the fingerprint cache. */
  cacheHits: number;
  /** Scans that joined an in-flight parse of the same directory. */
  coalesced: number;
}

export const sessionCatalogStats: SessionCatalogStats = {
  scans: 0,
  parses: 0,
  cacheHits: 0,
  coalesced: 0,
};

export function resetSessionCatalogStats(): void {
  sessionCatalogStats.scans = 0;
  sessionCatalogStats.parses = 0;
  sessionCatalogStats.cacheHits = 0;
  sessionCatalogStats.coalesced = 0;
}

async function catalogFingerprint(sessionDir: string): Promise<string | null> {
  try {
    const names = (await readdir(sessionDir)).filter((name) => name.endsWith(".jsonl")).sort();
    const stats = await Promise.all(names.map((name) => stat(join(sessionDir, name), { bigint: true })));
    return names.map((name, index) => {
      const info = stats[index];
      return `${name}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    }).join("\n");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : null;
  }
}

function cloneSummaries(sessions: PiSessionSummary[]): PiSessionSummary[] {
  return sessions.map((session) => ({
    ...session,
    created: new Date(session.created),
    modified: new Date(session.modified),
  }));
}

export async function listPiSessions(sessionDir: string): Promise<PiSessionSummary[]> {
  const dir = resolve(sessionDir);
  sessionCatalogStats.scans += 1;
  const fingerprint = await catalogFingerprint(dir);
  if (fingerprint === null) return [];
  const cached = catalogCache.get(dir);
  if (cached?.fingerprint === fingerprint && !cached.pending) {
    sessionCatalogStats.cacheHits += 1;
    return cloneSummaries(cached.sessions);
  }
  if (cached?.pending?.fingerprint === fingerprint) {
    sessionCatalogStats.coalesced += 1;
    return cloneSummaries(await cached.pending.promise);
  }

  const promise = SessionManager.listAll(sessionDir).then((sessions: SessionInfo[]) => sessions.map((session) => ({
    id: session.id,
    path: session.path,
    cwd: session.cwd,
    name: session.name,
    firstMessage: session.firstMessage,
    created: session.created,
    modified: session.modified,
    messageCount: session.messageCount,
  })));
  catalogCache.set(dir, {
    fingerprint: cached?.fingerprint ?? "",
    sessions: cached?.sessions ?? [],
    pending: { fingerprint, promise },
  });
  sessionCatalogStats.parses += 1;
  try {
    const sessions = await promise;
    if (catalogCache.get(dir)?.pending?.promise === promise) {
      catalogCache.set(dir, { fingerprint, sessions });
    }
    return cloneSummaries(sessions);
  } finally {
    const current = catalogCache.get(dir);
    if (current?.pending?.promise === promise) {
      catalogCache.set(dir, { fingerprint: current.fingerprint, sessions: current.sessions });
    }
  }
}

/**
 * Append a Pi session display name directly on disk (historical backfill only).
 * Never overwrites an existing non-empty session name: user/agent title updates must
 * go through the normal set_session_name / applyChatTitle path so locks are respected.
 * Returns true when the target name is already present or was appended; false when an
 * existing different title blocked the write.
 */
export function appendPiSessionName(filePath: string, name: string): boolean {
  const trimmed = name.replace(/[\r\n]+/g, " ").trim();
  if (!trimmed) return false;
  const manager = SessionManager.open(filePath);
  const existing = manager.getSessionName()?.trim();
  if (existing) return existing === trimmed;
  manager.appendSessionInfo(trimmed);
  return true;
}

export function readPiSessionMessages(filePath: string): Array<{ role: string; content: unknown }> {
  const entries = parseSessionEntries(readFileSync(filePath, "utf8"));
  return entries
    .filter((entry): entry is Extract<typeof entry, { type: "message" }> => entry.type === "message")
    .map((entry) => entry.message as { role: string; content: unknown });
}

const LEGACY_APPROVAL_CUSTOM_TYPES = new Set(['approval_required', 'approval_resolved']);

export function readPiSessionEntries(filePath: string): SessionEntry[] {
  const entries = parseSessionEntries(readFileSync(filePath, "utf8"));
  return entries.filter((entry): entry is SessionEntry => {
    if (entry.type === "session") return false;
    const rec = entry as { type?: unknown; customType?: unknown };
    if (rec.type === 'custom' && LEGACY_APPROVAL_CUSTOM_TYPES.has(String(rec.customType ?? ''))) {
      return false;
    }
    return true;
  });
}

export interface WorkflowStepMarker {
  stepId: string;
  attempt?: number;
  status?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface WorkflowStateEvent {
  stepId?: string;
  action: string;
  [key: string]: unknown;
}

export interface WorkflowTimeline {
  steps: WorkflowStepMarker[];
  stateEvents: WorkflowStateEvent[];
}

export function parseWorkflowTimeline(entries: Array<Record<string, unknown>>): WorkflowTimeline {
  const steps: WorkflowStepMarker[] = [];
  const stateEvents: WorkflowStateEvent[] = [];
  for (const entry of entries) {
    if (entry.type === 'workflow_step_start' || entry.type === 'workflow_step_end') {
      steps.push({
        stepId: String(entry.stepId ?? ''),
        attempt: typeof entry.attempt === 'number' ? entry.attempt : undefined,
        status: typeof entry.status === 'string' ? entry.status : undefined,
        startedAt: typeof entry.startedAt === 'string' ? entry.startedAt : undefined,
        finishedAt: typeof entry.finishedAt === 'string' ? entry.finishedAt : undefined,
      });
    }
    if (entry.type === 'workflow_state') {
      const { type: _type, ...rest } = entry as Record<string, unknown>;
      stateEvents.push({ action: String(rest.action ?? ''), ...rest } as WorkflowStateEvent);
    }
  }
  return { steps, stateEvents };
}
