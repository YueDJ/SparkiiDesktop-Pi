/**
 * P1 图管线测试夹具：真文件系统（临时目录）+ 真 workspace fence（mock probe）+
 * 注入时钟 + 假渲染器（回写带 `sparkii` 的合法 PNG）。
 *
 * 为什么不用 mock fs：principal 的围栏（admission/verifyTarget/原子写）和 reconcile 的
 * 目录枚举是这期的主要风险点，mock 掉就测不到「拒绝时真的没落盘」。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { WorkspacePathProbe } from '@sparkii/approval';
import { createWorkspaceFileFence } from '../../electron/main/security/workspace-file-service.js';
import {
  createFigurePipeline,
  type FigurePipeline,
  type FigurePipelineRenderRequest,
} from '../../electron/main/artifacts/pipeline.js';
import type { ArtifactEventPayload } from '../../shared/artifacts/events.js';
import type { PipelineEventPayload } from '../../shared/artifacts/pipeline-events.js';
import { BACKOFF_MS } from '../../shared/artifacts/pipeline-constants.js';
import { embedFigureProvenance } from '../../shared/artifacts/figure-provenance.js';
import { createFakeClock, flushMicrotasks, type FakeClock } from './fake-clock.js';
import { fakePng } from './fake-png.js';

export interface FakeRenderOutcome {
  ok: boolean;
  png?: Buffer;
  error?: string;
}

export interface PipelineHarnessOptions {
  /** `output/figures/` 下的初始文件（文件名 → 文本或字节）。 */
  figures?: Record<string, string | Buffer>;
  /** 额外的工作区文件（相对路径 → 内容）。 */
  files?: Record<string, string | Buffer>;
  sessions?: Array<{ id: string; workspacePath: string; updatedAt: number; archived?: boolean }>;
  render?: (request: FigurePipelineRenderRequest) => Promise<FakeRenderOutcome> | FakeRenderOutcome;
  reconcileIntervalMs?: number | null;
  clock?: FakeClock;
  now?: () => number;
  /** 复用已有工作区（state.json 删除后"重开"的用例）。 */
  workspace?: string;
}

export interface AuditRecord {
  event: {
    actor?: string;
    action?: string;
    resource?: string;
    decision?: string;
    ruleId?: string;
    sessionId?: string;
    payloadSummary?: string;
  };
  /** 审计写入时目标文件是否已存在（用来断言 write → audit 的顺序）。 */
  resourceExisted: boolean;
}

export interface PipelineHarness {
  workspace: string;
  workspaceId: string;
  clock: FakeClock;
  pipeline: FigurePipeline;
  rendered: FigurePipelineRenderRequest[];
  emitted: Array<PipelineEventPayload | ArtifactEventPayload>;
  audits: AuditRecord[];
  sessions: Array<{ id: string; workspacePath: string; updatedAt: number; archived?: boolean }>;
  writeFile(relative: string, content: string | Buffer): void;
  readFile(relative: string): Buffer;
  removeFile(relative: string): void;
  exists(relative: string): boolean;
  register(): Promise<void>;
  /** 跑完所有微任务 + 让队列排空（假渲染器同步完成，无需推进时钟）。 */
  settle(): Promise<void>;
  /**
   * 等一个条件成立。**按状态推进，不按墙钟**：每轮冲刷微任务 → 有在飞渲染就先等它落地
   * → 再让出一次事件循环。用尽 `maxTurns` 轮仍不成立就报错（带上快照，不静默）。
   *
   * 以前的实现是 `while (Date.now() - started < 8000) sleep(5)`：CI 满载时用例会以
   * 「等不到」变红，而真实原因只是机器慢——那 8s 预算是墙钟，不是状态。
   */
  waitFor(predicate: () => boolean, maxTurns?: number): Promise<void>;
  /**
   * 把注入时钟推到 `predicate()` 成立为止（状态驱动，不是“推满 N 步”）。
   *
   * 不变量：**只在没有在飞渲染时前进假时钟**。`render()` 是真实异步（fs 读 spec、
   * 原子写 PNG），退避/重试定时器要等这次 render 的结果回到队列后才以
   * `当前假时间 + 退避` 注册；如果假时钟在 render 还在飞时推过那一步，定时器就落在
   * 已经走过的假时间上，之后的 `waitFor` 只等真实时间，永远等不到 → 8s 超时。
   * 所以这里每步推进前先等 `render` 的结果落地（含队列处理结果的窗口），
   * 这样任何一次推进都不可能越过尚未注册的定时器。
   *
   * 返回推进的步数；`maxSteps` 用尽仍不成立则报错（带上假时间/定时器/快照，不静默）。
   */
  advanceUntil(predicate: () => boolean, options?: AdvanceUntilOptions): Promise<number>;
  pipelineEvents(): PipelineEventPayload[];
  lastSnapshotByName(): Map<string, PipelineEventPayload['tasks'][number]>;
}

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function makeProbe(): WorkspacePathProbe {
  return {
    inspect: async (target) => {
      const abs = resolve(target);
      const exists = existsSync(abs);
      const { statSync: statSyncLocal } = await import('node:fs');
      return {
        displayPath: target,
        canonicalPath: abs,
        identity: `mock:${key(abs)}`,
        nearestExistingAncestor: abs,
        isDirectory: exists ? statSyncLocal(abs).isDirectory() : false,
        isReparsePoint: false,
        exists,
      };
    },
    isSameOrDescendant: async (root, target) => {
      const rootKey = key(root);
      const targetKey = key(target);
      return targetKey === rootKey || targetKey.startsWith(`${rootKey}/`);
    },
    isSameObject: async (left, right) => key(left) === key(right),
  };
}

function workspaceIdOf(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 16);
}

export interface AdvanceUntilOptions {
  /** 每次推进的假时间（默认 `BACKOFF_MS[0]`，即最小退避，保证不跳过任何退避定时器）。 */
  stepMs?: number;
  /** 推进步数上限（默认 40 步 = 20s 假时间；用尽仍不成立就报错）。 */
  maxSteps?: number;
}

export function createPipelineHarness(options: PipelineHarnessOptions = {}): PipelineHarness {
  const base = options.workspace ? dirname(options.workspace) : mkdtempSync(join(tmpdir(), 'figure-pipeline-'));
  const workspace = options.workspace ?? join(base, 'bid');
  mkdirSync(join(workspace, 'output', 'figures'), { recursive: true });
  mkdirSync(join(workspace, 'output', 'manuscript'), { recursive: true });
  mkdirSync(join(workspace, 'output', '.pipeline'), { recursive: true });
  writeFileSync(join(workspace, 'project.json'), '{"name":"fixture"}');

  const writeFile = (relative: string, content: string | Buffer) => {
    const absolute = join(workspace, relative);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  for (const [relative, content] of Object.entries(options.files ?? {})) writeFile(relative, content);
  for (const [name, content] of Object.entries(options.figures ?? {})) writeFile(`output/figures/${name}`, content);

  const clock = options.clock ?? createFakeClock();
  const sessions = options.sessions ?? [{ id: 's1', workspacePath: workspace, updatedAt: 1 }];
  const audits: AuditRecord[] = [];
  const emitted: Array<PipelineEventPayload | ArtifactEventPayload> = [];
  const rendered: FigurePipelineRenderRequest[] = [];
  let seq = 0;

  const lastSnapshotByName = (): Map<string, PipelineEventPayload['tasks'][number]> => {
    const map = new Map<string, PipelineEventPayload['tasks'][number]>();
    for (const event of emitted) {
      if ((event as PipelineEventPayload).kind !== 'pipeline') continue;
      for (const task of (event as PipelineEventPayload).tasks) map.set(task.name, task);
    }
    return map;
  };

  const fence = createWorkspaceFileFence({
    pathProbe: makeProbe(),
    protectedRoots: [],
  } as never);

  const pipeline = createFigurePipeline({
    chatSessions: { list: () => sessions },
    fence,
    audit: {
      append: async (event: never) => {
        const record = event as AuditRecord['event'];
        const existed = record.resource
          ? existsSync(join(workspace, String(record.resource)))
          : false;
        audits.push({ event: record, resourceExisted: existed });
        return event;
      },
    } as never,
    render: async (request) => {
      rendered.push(request);
      if (options.render) return options.render(request);
      // 默认：真渲染器的替身——把派生键写进 PNG（否则 principal 会把我们自己的图当 manual）。
      return { ok: true, png: embedFigureProvenance(fakePng(), request.provenance) };
    },
    emit: (payload) => {
      emitted.push(payload);
    },
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    now: options.now ?? clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...(options.reconcileIntervalMs === undefined ? {} : { reconcileIntervalMs: options.reconcileIntervalMs }),
  });

  const workspaceId = workspaceIdOf(resolve(workspace));

  /**
   * 队列里是否有渲染**正在执行**（状态事实，不是计时器）。
   *
   * 注意不能用 snapshot 的 `asset === 'rendering'`：退避等待中的任务也是 `rendering`，
   * 那会让「等渲染落地」永远等不到（它要等假时钟推过去）。
   */
  const renderingNow = (): boolean => pipeline.running(workspaceId);

  /** 轰事件循环直到条件成立；只数「轮」，不看秒。 */
  const drain = async (predicate: () => boolean, maxTurns: number): Promise<boolean> => {
    for (let turn = 0; turn < maxTurns; turn += 1) {
      await flushMicrotasks(4);
      if (predicate()) return true;
      // 0ms 让位：把事件循环交给 poll 阶段（假时钟不动，真实时间也不参与判定）。
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return false;
  };

  /**
   * 等「一次渲染彻底落地」：队列里没有任何任务处于 `rendering`。
   *
   * 为什么不用真实毫秒：`render()` 只是整条渲染链路里的一步，
   * 它后面还有 principal 的原子写与发布；状态（`rendering` 何时消失）才是完成信号。
   * 退避定时器在假时钟上，所以这里只等状态，不推时钟——到点由 `clock.advance` 触发。
   */
  const waitRenderingSettled = async (): Promise<void> => {
    for (let turn = 0; turn < 4000; turn += 1) {
      await flushMicrotasks(4);
      if (!renderingNow()) {
        await flushMicrotasks(4);
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    throw new Error(
      `waitRenderingSettled: 4000 轮后仍有任务在 rendering；假时间 t=${clock.now()}，`
      + `pendingTimers=${clock.pendingTimers()}，rendered=${rendered.length}，`
      + `snapshot=${JSON.stringify([...lastSnapshotByName()])}`,
    );
  };

  return {
    workspace,
    workspaceId,
    clock,
    pipeline,
    rendered,
    emitted,
    audits,
    sessions,
    writeFile,
    readFile: (relative) => readFileSync(join(workspace, relative)),
    removeFile: (relative) => {
      rmSync(join(workspace, relative), { force: true });
    },
    exists: (relative) => {
      try {
        statSync(join(workspace, relative));
        return true;
      } catch {
        return false;
      }
    },
    /**
     * 冲刷事件循环，直到 `predicate()` 成立或轮数耗尽。
     *
     * **不读墙钟**：每轮 = 若干次微任务冲刷 + 一次 0ms 定时器让位（让 fs 的
     * threadpool 回调有机会跑完）。旧实现是 `while (Date.now() - started < 8000) sleep(5)`，
     * CI 满载时用例会以「等不到」变红——那是机器的秒数，不是被测状态。
     */
    drain,
    register: async () => {
      await pipeline.register({
        workspaceId,
        root: resolve(workspace),
        sessionId: sessions[0]?.id ?? null,
      });
      await flushMicrotasks(12);
    },
    settle: async () => {
      await flushMicrotasks(20);
    },
    waitFor: async (predicate, maxTurns = 4000) => {
      if (await drain(predicate, maxTurns)) return;
      throw new Error(
        `waitFor: ${maxTurns} 轮事件循环后条件仍不成立；`
        + `假时间 t=${clock.now()}，pendingTimers=${clock.pendingTimers()}，`
        + `rendered=${rendered.length}，snapshot=${JSON.stringify([...lastSnapshotByName()])}`,
      );
    },
    advanceUntil: async (predicate, advanceOptions = {}) => {
      const stepMs = advanceOptions.stepMs ?? BACKOFF_MS[0] ?? 500;
      const maxSteps = advanceOptions.maxSteps ?? 40;

      let steps = 0;
      for (;;) {
        await flushMicrotasks(4);
        if (predicate()) return steps;
        // 关键：有在飞渲染就先让它落地，假时钟不许动。
        await waitRenderingSettled();
        if (predicate()) return steps;
        if (steps >= maxSteps) {
          throw new Error(
            `advanceUntil: 推进 ${steps} 步（每步 ${stepMs}ms）后条件仍不成立；`
            + `假时间 t=${clock.now()}，pendingTimers=${clock.pendingTimers()}，`
            + `rendered=${rendered.length}，snapshot=${JSON.stringify([...lastSnapshotByName()])}`,
          );
        }
        await clock.advance(stepMs);
        steps += 1;
      }
    },
    pipelineEvents: () => emitted.filter((payload): payload is PipelineEventPayload => (
      (payload as PipelineEventPayload).kind === 'pipeline'
    )),
    lastSnapshotByName,
  };
}
