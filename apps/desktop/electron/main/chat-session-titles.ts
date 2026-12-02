/**
 * `project.json` display titles for `sparkii:listChatSessions` (main process only).
 *
 * Why this module exists: a session whose Pi jsonl has no `name` yet (a project
 * created but never chatted with, or right after a restart) has no title of its
 * own, so the list falls back to the workspace's `project.json.name`. That read
 * must go through the fenced workspace-file service — but the fence is not
 * cheap: `admitWorkspace` walks ~100 canonical path probes per call (see
 * runtime.ts: the reparse-point attribute reader is a resident native probe
 * precisely because of that). Doing it once per session, serially, is what made
 * the list take seconds on real machines.
 *
 * So this module keeps the fence and removes the amplification:
 *  - **per workspace, not per session** — sessions that share a workspace share
 *    one project file and therefore one read (a real machine has many sessions
 *    per project);
 *  - **bounded concurrency** — cold scans overlap independent admissions
 *    instead of paying them one after another;
 *  - **mtime revalidation** — a warm call only `stat`s `project.json` and reuses
 *    the cached title while the file is untouched, so a steady-state list does
 *    no admission at all. A rename/edit/new project bumps mtime and the next
 *    call reads again, which is the invalidation rule.
 *
 * Security note: the cache is keyed by `workspacePath`, but the file is never
 * read by that path. Content still comes from the fenced service, keyed by a
 * real session record id — the same session whose row is waiting for the title,
 * so the admitted workspace is the one the row actually belongs to. Only the
 * *mtime* of the candidate path is taken directly (no content, no bytes leave
 * the main process), and only to decide whether the cached value is stale.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/** The subset of a list row this resolver reads and writes. */
export interface ChatSessionTitleRow {
  id: string;
  title?: string;
  workspacePath?: string;
}

/** Result shape of the fenced workspace-file `read` op (`WorkspaceFileResult`). */
export type FencedReadResult =
  | { ok: true; content?: unknown }
  | { ok: false };

export interface ProjectTitleResolverDeps {
  /**
   * Fenced `project.json` read for one session. Must stay keyed by a session id
   * (never by a bare workspace path) — that is the security contract.
   */
  readProjectFile: (sessionId: string) => Promise<FencedReadResult>;
  /** mtime of `<workspacePath>/project.json` in ms, or null when absent. */
  projectMtime?: (workspacePath: string) => Promise<number | null>;
  /** Max concurrent fenced reads during one scan. */
  concurrency?: number;
  /** Max cached workspaces (oldest insertion evicted first). */
  cacheLimit?: number;
}

export interface ProjectTitleResolver {
  /** Fill `row.title` for every untitled row that has a readable project.json. */
  apply: (rows: ChatSessionTitleRow[]) => Promise<void>;
  /** Drop every cached title (tests, or a caller that knows the files moved). */
  clearCache: () => void;
  /** Cached workspace count (diagnostics). */
  cacheSize: () => number;
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_CACHE_LIMIT = 512;

interface CacheEntry {
  mtime: number | null;
  title: string | null;
}

function workspaceKey(workspacePath: string): string {
  // Case-insensitive, separator-insensitive key: two rows pointing at the same
  // directory through different spellings must share one read.
  return workspacePath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

async function defaultProjectMtime(workspacePath: string): Promise<number | null> {
  try {
    const info = await stat(join(workspacePath, 'project.json'));
    return info.mtimeMs;
  } catch {
    // Missing, unreadable or redacted-away workspace: nothing to read.
    return null;
  }
}

/** Same acceptance rule the list has always used for `project.json.name`. */
function titleFromResult(result: FencedReadResult): string | null {
  if (!result.ok || typeof result.content !== 'string') return null;
  try {
    const parsed = JSON.parse(result.content) as { name?: unknown };
    if (typeof parsed?.name === 'string' && parsed.name.trim()) return parsed.name.trim();
  } catch {
    // Malformed project.json must not fail the list; keep the original fallback.
  }
  return null;
}

export function createProjectTitleResolver(deps: ProjectTitleResolverDeps): ProjectTitleResolver {
  const readMtime = deps.projectMtime ?? defaultProjectMtime;
  const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_CONCURRENCY);
  const cacheLimit = Math.max(1, deps.cacheLimit ?? DEFAULT_CACHE_LIMIT);
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<string | null>>();

  const remember = (key: string, mtime: number | null, title: string | null) => {
    cache.delete(key);
    cache.set(key, { mtime, title });
    while (cache.size > cacheLimit) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  };

  const load = async (
    key: string,
    workspacePath: string,
    sessionId: string,
  ): Promise<string | null> => {
    const mtime = await readMtime(workspacePath);
    const cached = cache.get(key);
    if (cached && cached.mtime === mtime) return cached.title;

    const running = inFlight.get(key);
    if (running) return running;

    const pending = (async () => {
      try {
        const title = titleFromResult(await deps.readProjectFile(sessionId));
        remember(key, mtime, title);
        return title;
      } catch {
        // A denied/failed read keeps whatever we had cached; the row just stays untitled.
        return cached?.title ?? null;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, pending);
    return pending;
  };

  const apply = async (rows: ChatSessionTitleRow[]): Promise<void> => {
    const groups = new Map<string, { workspacePath: string; sessionId: string; rows: ChatSessionTitleRow[] }>();
    for (const row of rows) {
      if (row.title) continue;
      const workspacePath = String(row.workspacePath ?? '').trim();
      if (!workspacePath) continue;
      const key = workspaceKey(workspacePath);
      const group = groups.get(key);
      if (group) group.rows.push(row);
      else groups.set(key, { workspacePath, sessionId: row.id, rows: [row] });
    }
    if (groups.size === 0) return;

    const targets = [...groups.entries()];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < targets.length) {
        const [key, group] = targets[next++];
        const title = await load(key, group.workspacePath, group.sessionId);
        if (!title) continue;
        for (const row of group.rows) {
          if (!row.title) row.title = title;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()),
    );
  };

  return {
    apply,
    clearCache: () => {
      cache.clear();
      inFlight.clear();
    },
    cacheSize: () => cache.size,
  };
}
