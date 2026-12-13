/**
 * P1b：渲染层消费 `kind:'pipeline'` 状态事件（设计 §4.1 / I10 / §9-⑦）。
 *
 * 与 `useArtifactVersions` **共用同一个事件通道**（`api.on('artifact')`）：
 *  - `changes.length > 0` 的是 P0 文件版本事件，这里不碰；
 *  - `kind:'pipeline'` 的是状态快照 diff，按 `seq` 去重后合并进 `tasks`。
 *
 * 为什么**不**调状态快照 API：`output/.pipeline/state.json` 在 watcher/对账的忽略表里，
 * 把它当 UI 真源就会出现「盘上有状态、屏幕上没有」。状态真源 = 队列发布的事件流。
 * 这也是 `pipelineStatus` / `figureStatus` 这类 API 在本 hook 里一次都不出现的原因。
 */
import { useEffect, useRef, useState } from 'react';
import {
  isPipelineEventPayload,
  type PipelineFigureSnapshot,
  type PipelineReconcileInfo,
} from '../../../shared/artifacts/pipeline-events.js';
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';

export interface PipelineStateView {
  /** name → 最新状态快照（事件是 diff，这里合并成全量视图）。 */
  tasks: Map<string, PipelineFigureSnapshot>;
  reconcile: PipelineReconcileInfo | null;
  leaseSessionId: string | null;
  /** 最近一条被接受的 pipeline 事件序号（0 = 还没收到过）。 */
  seq: number;
}

function sparkiiApi(): Partial<SparkiiApi> {
  return ((window as unknown as { sparkii?: Partial<SparkiiApi> }).sparkii ?? {});
}

const EMPTY: PipelineStateView = {
  tasks: new Map(),
  reconcile: null,
  leaseSessionId: null,
  seq: 0,
};

export function usePipelineState(
  sessionId: string | null | undefined,
  /** 工作区搬迁后作为重新解析 workspaceId 的触发器（与 useArtifactVersions 同口径）。 */
  workspaceKey?: string | null,
): PipelineStateView {
  const [state, setState] = useState<PipelineStateView>(EMPTY);
  const sessionRef = useRef<string | null>(null);
  const workspaceRef = useRef<string | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    if (sessionRef.current !== (sessionId ?? null)) {
      sessionRef.current = sessionId ?? null;
      workspaceRef.current = null;
      seqRef.current = 0;
      setState(EMPTY);
    }
    if (!sessionId) return undefined;
    const api = sparkiiApi();
    let cancelled = false;
    let ready = false;
    const queued: unknown[] = [];

    const apply = (payload: unknown) => {
      if (cancelled || !isPipelineEventPayload(payload)) return;
      const workspaceId = workspaceRef.current;
      if (!workspaceId || payload.workspaceId !== workspaceId) return;
      // 先按 seq 去重再更新快照：重放 / 乱序一律不许盖回旧状态。
      if (payload.seq <= seqRef.current) return;
      seqRef.current = payload.seq;
      setState((prev) => {
        const tasks = new Map(prev.tasks);
        for (const task of payload.tasks) {
          if (task && typeof task.name === 'string') tasks.set(task.name, task);
        }
        return {
          tasks,
          reconcile: payload.reconcile ?? prev.reconcile,
          leaseSessionId: payload.lease?.sessionId ?? prev.leaseSessionId,
          seq: payload.seq,
        };
      });
    };

    const off = api.on?.('artifact', (payload: unknown) => {
      if (!ready) {
        queued.push(payload);
        return;
      }
      apply(payload);
    });

    void (async () => {
      try {
        const resolved = await api.artifactsResolveWorkspace?.({ sessionId });
        if (cancelled) return;
        if (resolved?.workspaceId) {
          workspaceRef.current = resolved.workspaceId;
          if (typeof resolved.seq === 'number') seqRef.current = resolved.seq;
          ready = true;
          for (const payload of queued.splice(0)) apply(payload);
        }
      } catch {
        // 观测能力不可用（旧主进程 / 测试桩）不影响写作：正文仍可照常显示。
      }
    })();

    return () => {
      cancelled = true;
      off?.();
    };
  }, [sessionId, workspaceKey ?? '']);

  return state;
}

/** 成功补齐的总数 / 队列总数（「正在补齐图表 3/7」里的 7）。 */
export function pipelineProgress(tasks: ReadonlyMap<string, PipelineFigureSnapshot>): {
  total: number;
  rendering: number;
} {
  let rendering = 0;
  for (const task of tasks.values()) if (task.asset === 'rendering') rendering += 1;
  return { total: tasks.size, rendering };
}

/** 失败清单（主界面只留一行摘要，明细进弹窗）。 */
export function failedFigures(
  tasks: ReadonlyMap<string, PipelineFigureSnapshot>,
): PipelineFigureSnapshot[] {
  return [...tasks.values()]
    .filter((task) => task.asset === 'failed')
    .sort((left, right) => left.name.localeCompare(right.name));
}
