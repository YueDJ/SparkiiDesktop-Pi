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
  /** 真实等待一个条件（fs 回调 + 队列推进需要真实时间片）。 */
  waitFor(predicate: () => boolean, timeoutMs?: number): Promise<void>;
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
    waitFor: async (predicate, timeoutMs = 8000) => {
      const started = Date.now();
      for (;;) {
        await flushMicrotasks(6);
        if (predicate()) return;
        if (Date.now() - started > timeoutMs) {
          throw new Error('waitFor 超时');
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    },
    pipelineEvents: () => emitted.filter((payload): payload is PipelineEventPayload => (
      (payload as PipelineEventPayload).kind === 'pipeline'
    )),
    lastSnapshotByName: () => {
      const map = new Map<string, PipelineEventPayload['tasks'][number]>();
      for (const event of emitted) {
        if ((event as PipelineEventPayload).kind !== 'pipeline') continue;
        for (const task of (event as PipelineEventPayload).tasks) map.set(task.name, task);
      }
      return map;
    },
  };
}
