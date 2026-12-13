/**
 * P0 渲染层产物版本 hook（设计 §4.1 / 任务 §2）。
 *
 * 它只做三件事：
 *  1. 订阅 `sparkii:event:artifact`（preload 通用通道），按 `workspaceId` 过滤；
 *  2. 按 `seq` 去重：**丢弃比已见值小的载荷**（挂载时用 `artifactsResolveWorkspace`
 *     返回的当前 seq 播种，跨刷新重放也挡得住）；
 *  3. 首次挂载按路径拉一次版本快照（`artifactsVersions`），供调用方比对/展示。
 *
 * 注意：这里**不做任何去抖**。合并是主进程的职责（前沿立即发 + 80ms 按 path 合并），
 * 渲染层再加尾沿去抖就会回到事故形态（写盘后要等"静默"才刷新，实测 +7.06s）。
 */
import { useEffect, useRef, useState } from 'react';
import type { ArtifactChange, ArtifactEventPayload, SparkiiApi } from '../../../src/types/sparkii-api.js';

export interface ArtifactEventBatch {
  workspaceId: string;
  seq: number;
  changes: ArtifactChange[];
}

export interface ArtifactVersionsState {
  /** path → version（内容 sha256 前 16 位）。删除事件的 key 会被移除。 */
  versions: Map<string, string>;
  /** 最近一条**被接受**的事件（seq 单调递增）；调用方据此决定要不要重读正文。 */
  batch: ArtifactEventBatch | null;
  /**
   * 挂载时的版本快照已尝试过一轮（成功/不可用都算）。P1b 按版本读图的订阅方用它
   * 区分「还在等版本」与「根本没有版本可等」：前者停在 loading，后者才允许降级读取。
   */
  ready: boolean;
}

function sparkiiApi(): Partial<SparkiiApi> {
  return ((window as unknown as { sparkii?: Partial<SparkiiApi> }).sparkii ?? {});
}

function isArtifactChange(value: unknown): value is ArtifactChange {
  const rec = value as Partial<ArtifactChange> | null | undefined;
  return Boolean(rec && typeof rec.path === 'string' && typeof rec.version === 'string');
}

export function useArtifactVersions(
  sessionId: string | null | undefined,
  paths: readonly string[],
  /** 工作区被搬迁后这里会变：作为重新解析 workspaceId / watcher 根的触发器。 */
  workspaceKey?: string | null,
): ArtifactVersionsState {
  const [versions, setVersions] = useState<Map<string, string>>(() => new Map());
  const [batch, setBatch] = useState<ArtifactEventBatch | null>(null);
  const [ready, setReady] = useState(false);
  // 路径数组每次渲染都是新引用：用 join 出来的 key 当依赖，避免每帧重订阅。
  const pathKey = paths.join('\n');
  const pathsRef = useRef<readonly string[]>(paths);
  pathsRef.current = paths;
  const workspaceRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const sessionRef = useRef<string | null>(null);

  useEffect(() => {
    // 换会话：整份状态属于上一条会话，一起重置（旧事件不许盖到新会话上）。
    if (sessionRef.current !== (sessionId ?? null)) {
      sessionRef.current = sessionId ?? null;
      workspaceRef.current = null;
      seqRef.current = 0;
      setVersions(new Map());
      setBatch(null);
      setReady(false);
    }
    if (!sessionId) return undefined;
    const api = sparkiiApi();
    let cancelled = false;
    let ready = false;
    const queued: ArtifactEventPayload[] = [];

    const apply = (payload: ArtifactEventPayload) => {
      if (cancelled) return;
      if (!payload || typeof payload.workspaceId !== 'string' || typeof payload.seq !== 'number') return;
      const workspaceId = workspaceRef.current;
      // 还没解析出 workspaceId 时不猜：直接丢（调用方会在同一会话内重新解析）。
      if (!workspaceId || payload.workspaceId !== workspaceId) return;
      // 乱序 / 重放：比已见值小的 seq 一律丢弃（绝不回退到旧版本）。
      if (payload.seq <= seqRef.current) return;
      const changes = Array.isArray(payload.changes) ? payload.changes.filter(isArtifactChange) : [];
      if (changes.length === 0) return;
      seqRef.current = payload.seq;
      setVersions((prev) => {
        const next = new Map(prev);
        for (const change of changes) {
          if (change.deleted) next.delete(change.path);
          else next.set(change.path, change.version);
        }
        return next;
      });
      setBatch({ workspaceId: payload.workspaceId, seq: payload.seq, changes });
    };

    const off = api.on?.('artifact', (payload: unknown) => {
      const event = payload as ArtifactEventPayload;
      if (!ready) {
        queued.push(event);
        return;
      }
      apply(event);
    });

    void (async () => {
      try {
        const resolved = await api.artifactsResolveWorkspace?.({ sessionId });
        if (cancelled) return;
        if (resolved?.workspaceId) {
          workspaceRef.current = resolved.workspaceId;
          // 播种当前序号：挂载前（或上一次刷新时）的事件不会再被当成新变化。
          if (typeof resolved.seq === 'number') seqRef.current = resolved.seq;
          ready = true;
          for (const event of queued.splice(0)) apply(event);
        }
        const fetched = await api.artifactsVersions?.({ sessionId, paths: [...pathsRef.current] });
        if (cancelled || !fetched) return;
        setVersions((prev) => {
          const next = new Map(prev);
          // 事件更新的值优先：迟到的快照不许把已接受的新版本盖回去。
          for (const [path, version] of Object.entries(fetched)) {
            if (!next.has(path)) next.set(path, version);
          }
          return next;
        });
      } catch {
        // 观测能力不可用（旧主进程 / 测试桩）不影响写作：正文仍由打开会话时的整本读取兜底。
      } finally {
        if (!cancelled) setReady(true);
      }
    })();

    return () => {
      cancelled = true;
      off?.();
    };
  }, [sessionId, pathKey, workspaceKey ?? '']);

  return { versions, batch, ready };
}
