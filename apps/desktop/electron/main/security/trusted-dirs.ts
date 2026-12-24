import type { ProtectedRoot, WorkspacePathProbe } from '@sparkii/approval';
import { isAbsolutePath, resolvePath, resolveProtectedRootRiskClass } from '@sparkii/approval';
import { win32 } from 'node:path';
import { loadSettings, updateSettings, type ApprovalTrustedDir } from '../settings.js';

export interface TrustedDirAuditSink {
  append(event: {
    actor: string;
    action: string;
    resource?: string;
    payloadSummary?: string;
    ruleId?: string;
    decision?: string;
  }): Promise<unknown>;
}

export interface TrustedDirStore {
  init(): Promise<void>;
  list(): ApprovalTrustedDir[];
  paths(): string[];
  add(
    rawPath: string,
    source: ApprovalTrustedDir['source'],
    opts?: { workspaceRoot?: string; workspaceRoots?: string[] },
  ): Promise<
    | { ok: true; entry: ApprovalTrustedDir }
    | { ok: false; error: { code: string; message: string } }
  >;
  remove(path: string): Promise<{ ok: boolean }>;
}

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isUncRoot(value: string): boolean {
  if (!/^[\\/]{2}[^\\/]/.test(value)) return false;
  try {
    const normalized = win32.normalize(value.replace(/\//g, '\\'));
    return /^\\\\[^\\]+\\[^\\]+\\*$/.test(normalized);
  } catch {
    return false;
  }
}

function isRootPath(value: string): boolean {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return false;
  const extended = trimmed.replace(/^\\\\\?\\/i, '');
  if (extended !== trimmed) {
    if (/^UNC\\/i.test(extended)) return isUncRoot(`\\\\${extended.slice(4)}`);
    return /^[a-z]:[\\/]*$/i.test(extended) || /^[\\/]+$/.test(extended);
  }
  if (/^[a-z]:[\\/]*$/i.test(trimmed)) return true;
  if (/^[\\/]+$/.test(trimmed)) return true;
  return isUncRoot(trimmed);
}

export function createTrustedDirStore(opts: {
  dataDir: string;
  probe: WorkspacePathProbe;
  protectedRoots: ProtectedRoot[];
  audit?: TrustedDirAuditSink;
  actor?: () => string;
}): TrustedDirStore {
  let entries: ApprovalTrustedDir[] = [];
  const actor = opts.actor ?? (() => 'agent');

  const persist = async (next: ApprovalTrustedDir[]): Promise<void> => {
    await updateSettings(opts.dataDir, (prev) => ({ ...prev, approvalTrustedDirs: next }));
  };

  const validateTarget = async (
    target: string,
    workspaceRoots: string[],
  ): Promise<
    | { ok: true; canonical: string }
    | { ok: false; error: { code: string; message: string } }
  > => {
    let inspected;
    try {
      inspected = await opts.probe.inspect(target);
    } catch (error) {
      return { ok: false, error: { code: 'PROBE_FAILED', message: error instanceof Error ? error.message : String(error) } };
    }
    const canonical = inspected.canonicalPath;
    if (!inspected.exists || !inspected.isDirectory) {
      return { ok: false, error: { code: 'NOT_DIRECTORY', message: '信任目录必须是已存在的文件夹' } };
    }
    if (inspected.isReparsePoint || isRootPath(canonical) || isRootPath(target)) {
      return { ok: false, error: { code: 'INVALID_TRUSTED_ROOT', message: '不能信任盘符根、文件系统根、UNC 根或 reparse 目录' } };
    }
    for (const root of opts.protectedRoots) {
      const riskClass = resolveProtectedRootRiskClass(root);
      if (
        riskClass === 'deny'
        && (
          await opts.probe.isSameObject(root.path, canonical)
          || await opts.probe.isSameOrDescendant(canonical, root.path)
        )
      ) {
        return { ok: false, error: { code: 'PROTECTED_ROOT', message: '不能信任用户主目录根、盘符根或其祖先目录' } };
      }
      if (
        riskClass === 'high-risk'
        && (
          await opts.probe.isSameObject(root.path, canonical)
          || await opts.probe.isSameOrDescendant(root.path, canonical)
          || await opts.probe.isSameOrDescendant(canonical, root.path)
        )
      ) {
        return { ok: false, error: { code: 'HIGH_RISK_ROOT', message: '高危目录或其祖先/子目录不能加入信任目录' } };
      }
    }
    const canonicalKey = key(canonical);
    for (const workspaceRoot of workspaceRoots) {
      const wsKey = key(workspaceRoot);
      if (!wsKey) continue;
      if (canonicalKey === wsKey || wsKey.startsWith(`${canonicalKey}/`)) {
        return { ok: false, error: { code: 'WORKSPACE_ROOT', message: '工作区根及其父/祖先目录不能加入信任目录' } };
      }
    }
    return { ok: true, canonical };
  };

  return {
    async init() {
      const settings = await loadSettings(opts.dataDir);
      const seen = new Set<string>();
      entries = [];
      for (const raw of settings.approvalTrustedDirs ?? []) {
        if (!raw || typeof raw.path !== 'string' || !raw.path.trim()) continue;
        if (raw.source !== 'settings' && raw.source !== 'approval-card') continue;
        const rawPath = raw.path.trim();
        const target = isAbsolutePath(rawPath) ? rawPath : resolvePath('C:/', rawPath);
        const checked = await validateTarget(target, []);
        if (!checked.ok) continue;
        const k = key(checked.canonical);
        if (seen.has(k)) continue;
        seen.add(k);
        entries.push({
          path: checked.canonical,
          addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now(),
          source: raw.source,
        });
      }
    },
    list: () => entries.map((entry) => ({ ...entry })),
    paths: () => entries.map((entry) => entry.path),
    async add(rawPath, source, addOpts) {
      const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
      if (!trimmed) {
        return { ok: false, error: { code: 'INVALID_PATH', message: '路径不能为空' } };
      }
      const workspaceRoots = [...new Set(
        [addOpts?.workspaceRoot, ...(addOpts?.workspaceRoots ?? [])]
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0),
      )];
      const target = isAbsolutePath(trimmed)
        ? trimmed
        : resolvePath(addOpts?.workspaceRoot ?? workspaceRoots[0] ?? 'C:/', trimmed);
      const checked = await validateTarget(target, workspaceRoots);
      if (!checked.ok) return { ok: false, error: checked.error };
      const canonical = checked.canonical;
      if (entries.some((entry) => key(entry.path) === key(canonical))) {
        return { ok: false, error: { code: 'ALREADY_TRUSTED', message: '该目录已在信任目录中' } };
      }
      const entry: ApprovalTrustedDir = { path: canonical, addedAt: Date.now(), source };
      const previous = entries;
      entries = [...entries, entry];
      try {
        await persist(entries);
      } catch (error) {
        entries = previous;
        return { ok: false, error: { code: 'PERSIST_FAILED', message: error instanceof Error ? error.message : String(error) } };
      }
      try {
        await opts.audit?.append({
          actor: actor(),
          action: 'trust-dir.added',
          resource: canonical,
          payloadSummary: JSON.stringify({ source }),
          ruleId: 'trust-dir.added',
          decision: 'allowed',
        });
      } catch (error) {
        entries = previous;
        await persist(previous).catch(() => undefined);
        return { ok: false, error: { code: 'AUDIT_FAILED', message: error instanceof Error ? error.message : String(error) } };
      }
      return { ok: true, entry };
    },
    async remove(path) {
      const targetKey = key(String(path ?? ''));
      const previous = entries;
      const next = entries.filter((entry) => key(entry.path) !== targetKey);
      if (next.length === previous.length) return { ok: false };
      entries = next;
      try {
        await persist(next);
      } catch {
        entries = previous;
        return { ok: false };
      }
      try {
        await opts.audit?.append({
          actor: actor(),
          action: 'trust-dir.removed',
          resource: path,
          ruleId: 'trust-dir.removed',
          decision: 'allowed',
        });
      } catch {
        entries = previous;
        await persist(previous).catch(() => undefined);
        return { ok: false };
      }
      return { ok: true };
    },
  };
}
