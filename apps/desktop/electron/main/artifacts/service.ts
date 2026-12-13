/**
 * P0 产物版本服务（设计 §4.1 / 任务 §1）。
 *
 * 三件事，缺一条就退回事故形态：
 *  1. **版本 = fenced 读出来的字节的 sha256**（`workspace-file-service` 的 readBytes，
 *     带 admission + 审计）。绝不按 workspacePath 裸读、绝不用 mtime。
 *  2. `fs.watch` 只当提示；真值靠读 + 哈希定版，事件丢了最多慢一拍。
 *  3. 事件 = `{ workspaceId, seq, changes }`，`path` 永远是工作区相对路径；`seq` 全局
 *     单调递增（渲染层据此丢弃乱序/重放）。
 *
 * P0 是**只读**能力：这里没有任何写盘路径，审计顺序也不动（读盘审计由 fenced 服务负责）。
 */
import { createHash } from 'node:crypto';
import { admitWorkspace, resolveSinglePath, type ProtectedRoot, type WorkspacePathProbe } from '@sparkii/approval';
import type { ArtifactChange, ArtifactEventPayload } from '../../../shared/artifacts/events.js';
import { createChangeBatcher, type ChangeBatcher } from './merge.js';
import { isArtifactChangePath, artifactPathOf, normalizeArtifactPath } from '../../../shared/artifacts/paths.js';
import { versionOf } from './version.js';
import { fsArtifactWatch, type ArtifactWatchFactory } from './watch.js';

/** 只借 fenced 服务的一个能力：读字节。 */
export interface ArtifactByteReader {
  execute(
    op: 'readBytes',
    req: { sessionId: string; path: string },
  ): Promise<{ ok: boolean; bytesBase64?: string; code?: string }>;
}

export interface ArtifactServiceDeps {
  chatSessions: { get(id: string): { workspacePath?: string; profileId?: string } | undefined };
  security: { protectedRoots: ProtectedRoot[]; pathProbe: WorkspacePathProbe } | undefined;
  workspaceFiles: ArtifactByteReader;
  /** 推给渲染层的唯一出口（ipc 用 `webContents.send('sparkii:event:artifact')`）。 */
  emit: (payload: ArtifactEventPayload) => void;
  /** 测试注入；默认真 `fs.watch`。 */
  watch?: ArtifactWatchFactory;
  /** 同批合并窗口，默认 80ms（第一条始终立即发）。 */
  windowMs?: number;
  /**
   * P1 图管线钩子（可选）：P0 基座不强依赖它。
   *  - 工作区建立/重新打开 ⇒ `register`（注册 + 先做一轮 reconcile）；
   *  - 已提交的 artifact 变化 ⇒ `changes`（重算受影响 figure 并发 pipeline 快照）。
   */
  pipeline?: {
    register(input: { workspaceId: string; root: string; sessionId: string }): void | Promise<void>;
    changes(input: { workspaceId: string; changes: ArtifactChange[] }): void;
  };
}

export interface ArtifactWorkspaceRef {
  workspaceId: string;
  /** 当前主进程的全局事件序号：渲染层用它挡住「挂载前/重放」的旧载荷。 */
  seq: number;
}

/**
 * 一次快照读的结果：**版本 + 文本一起回来**（设计 §5「缓存键 = 版本」）。
 *
 * 列表页读的是**没打开的项目**：它不能订阅事件、也不该有一个自己的「读文件」口径。
 * 版本是内容哈希，所以同一个版本 ⇒ 同一份字节 ⇒ 上次解析出来的结论仍然成立；
 * 这也顺手修掉「摘要重写了但 `project.updatedAt` 没动，列表永远显示旧分数」。
 */
export interface ArtifactSnapshotEntry {
  /** `sha256(bytes)` 前 16 位（与事件里的 `version` 同口径）。 */
  version: string;
  /** UTF-8 文本（快照只用于文本产物；二进制在这里没有意义）。 */
  text: string;
}

export interface ArtifactService {
  resolveWorkspace(sessionId: string): Promise<ArtifactWorkspaceRef | null>;
  /** 全局递增序号：artifact 与 pipeline 两种载荷共用一个序列（渲染层按 seq 丢旧载荷）。 */
  nextSeq(): number;
  versions(sessionId: string, paths: readonly string[]): Promise<Record<string, string>>;
  /**
   * 统一快照接口：`path → {version, text}`（不存在/读不出就不出现在结果里）。
   * 读仍走 fenced `readBytes`（准入 + 审计），所以它不是一个绕过围栏的第二读法。
   */
  snapshot(sessionId: string, paths: readonly string[]): Promise<Record<string, ArtifactSnapshotEntry>>;
  /** 工作区搬迁/删会话/退出：关掉 watcher 与定时器。 */
  dispose(): void;
}

interface WorkspaceEntry {
  workspaceId: string;
  root: string;
  sessionId: string;
  /** path → 最近一次确认的版本（只在主进程内存里；真值永远在盘上）。 */
  files: Map<string, string>;
  batcher: ChangeBatcher;
  close: () => void;
}

/** `workspaceId = sha256(canonicalRoot)` 前 16 位：渲染层只持有它，不接触绝对路径。 */
function workspaceIdOf(canonicalRoot: string): string {
  return createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 16);
}

export function createArtifactService(deps: ArtifactServiceDeps): ArtifactService {
  const watch = deps.watch ?? fsArtifactWatch;
  const entries = new Map<string, WorkspaceEntry>();
  /** 同一根的并发解析只做一次（否则会建两个 watcher）。 */
  const resolving = new Map<string, Promise<WorkspaceEntry | null>>();
  let seq = 0;

  const nextSeq = () => {
    seq += 1;
    return seq;
  };

  const emitFor = (entry: WorkspaceEntry, changes: ArtifactChange[]) => {
    deps.emit({ workspaceId: entry.workspaceId, seq: nextSeq(), changes });
    // 产物变化同步告知管线：重算受影响 figure（规则在 pipeline，不在 watcher）。
    deps.pipeline?.changes({ workspaceId: entry.workspaceId, changes });
  };

  const refreshPath = async (entry: WorkspaceEntry, relative: string): Promise<void> => {
    const result = await deps.workspaceFiles.execute('readBytes', {
      sessionId: entry.sessionId,
      path: relative,
    });
    let change: ArtifactChange | null = null;
    if (result?.ok && typeof result.bytesBase64 === 'string') {
      const version = versionOf(Buffer.from(result.bytesBase64, 'base64'));
      // 版本相同 = 没有变化（同内容重写不制造事件）。
      if (entry.files.get(relative) === version) return;
      entry.files.set(relative, version);
      change = { path: relative, version, kind: 'artifact' };
    } else {
      // 只有「目标不存在」才算删除；IO 抖动不能把正文判成没了。
      if (result?.code !== 'INVALID' || !entry.files.has(relative)) return;
      entry.files.delete(relative);
      change = { path: relative, version: '', kind: 'artifact', deleted: true };
    }
    entry.batcher.push(change);
  };

  const handleHints = async (entry: WorkspaceEntry, hints: readonly string[]): Promise<void> => {
    const targets: string[] = [];
    for (const hint of hints) {
      if (!hint) {
        // 平台没给文件名：回落到已跟踪路径（有界，最多是已知产物数）。
        targets.push(...entry.files.keys());
        continue;
      }
      const relative = artifactPathOf(hint, entry.root) ?? normalizeArtifactPath(hint);
      if (relative) targets.push(relative);
    }
    for (const relative of targets) {
      if (!isArtifactChangePath(relative)) continue;
      await refreshPath(entry, relative);
    }
  };

  const createEntry = async (sessionId: string, workspaceRoot: string): Promise<WorkspaceEntry | null> => {
    if (!deps.security) return null;
    const admission = await admitWorkspace({
      target: workspaceRoot,
      protectedRoots: deps.security.protectedRoots,
      probe: deps.security.pathProbe,
    });
    if (!admission.ok || !admission.canonicalPath) return null;
    const root = resolveSinglePath(admission.canonicalPath);
    const workspaceId = workspaceIdOf(root);
    const existing = entries.get(workspaceId);
    if (existing) {
      existing.sessionId = sessionId;
      // 打开项目时重选租约（多会话取 updated_at 最大）。
      void deps.pipeline?.register({ workspaceId, root, sessionId });
      return existing;
    }
    const entry: WorkspaceEntry = {
      workspaceId,
      root,
      sessionId,
      files: new Map(),
      batcher: createChangeBatcher({
        emit: (changes) => emitFor(entry, changes),
        ...(deps.windowMs === undefined ? {} : { windowMs: deps.windowMs }),
      }),
      close: () => {},
    };
    entry.close = watch({ root, onHint: (paths) => { void handleHints(entry, paths); } }).close;
    entries.set(workspaceId, entry);
    // 历史项目自动收敛：打开即注册管线并 reconcile（不点任何按钮）。
    void deps.pipeline?.register({ workspaceId, root, sessionId });
    return entry;
  };

  const ensureEntry = async (sessionId: string): Promise<WorkspaceEntry | null> => {
    const record = deps.chatSessions.get(sessionId);
    const workspaceRoot = String(record?.workspacePath ?? '').trim();
    if (!workspaceRoot) return null;
    const key = workspaceRoot.toLowerCase();
    const pending = resolving.get(key);
    if (pending) return pending;
    const task = createEntry(sessionId, workspaceRoot).finally(() => resolving.delete(key));
    resolving.set(key, task);
    return task;
  };

  return {
    async resolveWorkspace(sessionId) {
      const entry = await ensureEntry(sessionId);
      return entry ? { workspaceId: entry.workspaceId, seq } : null;
    },

    nextSeq,

    async versions(sessionId, paths) {
      const entry = await ensureEntry(sessionId);
      if (!entry) return {};
      const result: Record<string, string> = {};
      for (const raw of paths ?? []) {
        const relative = normalizeArtifactPath(String(raw ?? ''));
        if (!relative || !isArtifactChangePath(relative)) continue;
        const read = await deps.workspaceFiles.execute('readBytes', { sessionId, path: relative });
        if (!read?.ok || typeof read.bytesBase64 !== 'string') continue;
        const version = versionOf(Buffer.from(read.bytesBase64, 'base64'));
        entry.files.set(relative, version);
        result[relative] = version;
      }
      return result;
    },

    async snapshot(sessionId, paths) {
      // 刻意**不**走 `ensureEntry`：列表页会对 17 个没打开的项目各问一次，
      // 一旦注册就会给每个工作区建 watcher、并与图管线建联（还会触发一轮 reconcile）——
      // 只为读一份小摘要而惊动 17 个管线不是这笔交易。这里直接走 fenced 读（准入 + 审计不变），
      // 版本由读出来的字节现算；没注册也不影响「版本 = 内容哈希」这个契约。
      const result: Record<string, ArtifactSnapshotEntry> = {};
      for (const raw of paths ?? []) {
        const relative = normalizeArtifactPath(String(raw ?? ''));
        if (!relative || !isArtifactChangePath(relative)) continue;
        const read = await deps.workspaceFiles.execute('readBytes', { sessionId, path: relative });
        if (!read?.ok || typeof read.bytesBase64 !== 'string') continue;
        const bytes = Buffer.from(read.bytesBase64, 'base64');
        result[relative] = { version: versionOf(bytes), text: bytes.toString('utf8') };
      }
      return result;
    },

    dispose() {
      for (const entry of entries.values()) {
        entry.close();
        entry.batcher.dispose();
      }
      entries.clear();
      resolving.clear();
    },
  };
}
