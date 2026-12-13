/**
 * 图管线的编排层（设计 §3.1 / §4.1 / §4.2 / §6；任务 §1–§4）。
 *
 * 职责边界（别把活干重）：
 *  - **入队/去重/退避/强制执行 deadline** 全在 `figure-queue.ts`（这里只决定"该不该编"）；
 *  - **写盘身份与出处** 全在 `pipeline-principal.ts`（这里只调 `promote.ts` 的封装）；
 *  - **状态快照** 在这里合成：`deriveFigureState(facts)` × 队列任务 → 与上次发布值 diff；
 *  - 状态**只经 `pipeline` 事件**出去（`state.json` 是重启恢复缓存，watch/reconcile 都不碰）。
 *
 * 三个触发点：
 *  1. `register()`：打开项目（`artifactsResolveWorkspace`）即注册 → 先做一轮完整 reconcile；
 *  2. `handleChanges()`：artifact 事件里 `output/figures/**` 的变化 → 重算受影响 figure；
 *  3. 周期 reconcile（30s ±10%）→ 漏事件兜底；租约无效时改用 **workspace 级内部身份**
 *     继续（审计 `sessionId:null`），不许因为"没会话"永久停摆。
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, rename, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isSameOrDescendantPath, resolvePath } from '@sparkii/approval';
import type { AuditStore } from '@sparkii/approval';
import type { DiagramSpec } from '../../../shared/figures/figure-converter.js';
import { normalizeSpec, toDrawioXml } from '../../../shared/figures/figure-converter.js';
import { htmlRenderTarget, toHtml, figureWarnings } from '../../../shared/figures/figure-html.js';
import { figurePrintScale } from '../../../shared/figure-print.js';
import { renderPlaceholderHtml, PLACEHOLDER_HEIGHT, PLACEHOLDER_WIDTH } from '../../../shared/figures/figure-placeholder.js';
import type { ArtifactChange } from '../../../shared/artifacts/events.js';
import {
  MAX_ATTEMPTS,
  PIPELINE_RENDERER,
  PRINT_PROFILE,
  type PipelineErrorCode,
} from '../../../shared/artifacts/pipeline-constants.js';
import {
  deriveFigureState,
  diffPipelineSnapshots,
  isTerminalFailure,
  toPipelineSnapshot,
  type FigureJobFact,
} from '../../../shared/artifacts/figure-state.js';
import type {
  PipelineEventPayload,
  PipelineFigureSnapshot,
  PipelineReconcileInfo,
} from '../../../shared/artifacts/pipeline-events.js';
import {
  hasDrawioSource,
  readFigureProvenance,
  type FigureProvenance,
} from '../../../shared/artifacts/figure-provenance.js';
import type { WorkspaceFileFence } from '../security/workspace-file-service.js';
import { createFigureQueue, type FigureQueue, type FigureQueueFailure, type FigureRenderOutcome } from './figure-queue.js';
import { createPipelinePrincipal, type PipelinePrincipal } from './pipeline-principal.js';
import { createLeaseResolver, type LeaseSessionRecord, type LeaseResolver } from './leases.js';
import { figurePngPath, figureSpecPath, promoteFigurePng, promoteManualFigurePng } from './promote.js';
import { versionOf } from './version.js';

export interface FigurePipelineRenderRequest {
  name: string;
  html: string;
  width: number;
  height: number;
  scale: number;
  sourceXml?: string;
  provenance: FigureProvenance;
}

export type FigurePipelineRenderOutcome =
  | { ok: true; png: Buffer }
  | { ok: false; error?: string };

export interface FigurePipelineDeps {
  chatSessions: { list(profileId?: string): LeaseSessionRecord[] };
  fence: WorkspaceFileFence;
  audit: Pick<AuditStore, 'append'>;
  /** 渲染能力（ipc 注入 `diagramRenderer.render`；测试注入 fake）。 */
  render(request: FigurePipelineRenderRequest): Promise<FigurePipelineRenderOutcome>;
  /** `pipeline` 事件出口（与 artifact 事件同一通道，见 pipeline-events.ts）。 */
  emit(payload: PipelineEventPayload): void;
  /** 与 artifact 服务共享的全局序号（渲染层按 seq 丢重放，不能各算各的）。 */
  nextSeq(): number;
  now?(): number;
  setTimer?(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer?(handle: ReturnType<typeof setTimeout>): void;
  /** 周期对账间隔；`null` = 关闭（测试直接调 `reconcile`）。默认 30s ±10%。 */
  reconcileIntervalMs?: number | null;
  /** 抖动源（测试注入常量 0.5 ⇒ 30s）。 */
  jitter?(): number;
  rendererName?: string;
}

export interface FigurePipeline {
  /** 打开项目即注册：admit 过的工作区根 + 当前会话（可 null = workspace 级身份）。 */
  register(input: { workspaceId: string; root: string; sessionId?: string | null }): Promise<void>;
  /** artifact 变化（P0 事件批次原样转进来）；只关心 `output/figures/**`。 */
  handleChanges(input: { workspaceId: string; changes: readonly ArtifactChange[] }): void;
  /** 一轮完整对账（枚举 → 投递 → 发布快照）。 */
  reconcile(workspaceId: string): Promise<void>;
  /** 导出期素材占位图：走同一条写入身份（PNG + staging 指纹），不再裸写。 */
  renderPlaceholder(input: {
    workspaceId: string;
    sessionId?: string | null;
    /** 位图文件名（不含扩展名，如 `pending-营业执照-ab12cd34`）。 */
    file: string;
    /** 素材名（画在占位图上的标题）。 */
    title: string;
    hint: string;
    /** `pending-figures` 给的旧指纹路径；管线统一落到 `output/.pipeline/staging/`。 */
    stampPath: string;
    stamp: string;
  }): Promise<{ ok: boolean; reason?: string }>;
  /** 当前会话租约（测试/审计用）。 */
  leaseOf(workspaceId: string): string | null;
  /** P1b 红卡出口：清零终态失败的有界尝试并重新入队（人点「重试」）。 */
  retry(input: { workspaceId: string; name: string }): Promise<PipelineActionResult>;
  /** P1b 人工图：只清 `specDrift`，PNG 一个字节不动（「保留人工图」）。 */
  keepManual(input: { workspaceId: string; name: string }): Promise<PipelineActionResult>;
  /** P1b 人工图：带 `userConfirmed` 令牌用新源重绘（备份 → 写回 → 审计）。 */
  acceptRedraw(input: { workspaceId: string; name: string; token: string }): Promise<PipelineActionResult>;
  /**
   * 当前已发布的图快照（与 `pipeline` 事件里的 `tasks[]` 同一份数据）。
   * 「重新检查并补齐」用它把「本次对账之后还缺什么」当场答给渲染层，不必等事件到达。
   */
  snapshot(workspaceId: string): PipelineFigureSnapshot[];
  /**
   * 队列里此刻是否有渲染**正在执行**（退避等待不算）。
   * 这是「一次渲染彻底落地」的状态信号：测试夹具靠它按状态推进假时钟，不靠墙钟。
   */
  running(workspaceId: string): boolean;
  dispose(): void;
}

export type PipelineActionResult = { ok: true } | { ok: false; reason: string };

const FIGURE_FILE_RE = /^(.+)\.(json|png|drawio)$/i;
const STATE_PATH = 'output/.pipeline/state.json';
const STAGING_DIR = 'output/.pipeline/staging';

interface FigureFact {
  spec?: { version: string; bytes: number; spec: DiagramSpec | null; parseError?: boolean };
  png?: { version: string; provenance: FigureProvenance | null; legacyOwn: boolean };
  drawio: boolean;
  pendingPlaceholder: boolean;
  warnings?: string[];
}

interface CacheEntry {
  lastAttemptAt?: number;
  attempts?: number;
  lastError?: { code: PipelineErrorCode; message: string; at: number };
  lastCompiledSpecHash?: string;
  observedSpecHash?: string;
  specDrift?: boolean;
  leaseSessionId?: string | null;
}

interface StateFile {
  version: 1;
  figures: Record<string, CacheEntry>;
}

interface WorkspaceState {
  workspaceId: string;
  root: string;
  sessionId: string | null;
  facts: Map<string, FigureFact>;
  cache: Map<string, CacheEntry>;
  names: Set<string>;
  published: Map<string, PipelineFigureSnapshot>;
  queue: FigureQueue;
  reconcileTimer?: ReturnType<typeof setTimeout>;
  reconcileInFlight: boolean;
  lastTickAt: number;
  lastReconcileError?: { code: string; message: string };
  disposed: boolean;
}

function workspaceIdOf(canonicalRoot: string): string {
  return createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 16);
}

export function createFigurePipeline(deps: FigurePipelineDeps): FigurePipeline {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));
  const rendererName = deps.rendererName ?? PIPELINE_RENDERER;
  const states = new Map<string, WorkspaceState>();
  const principal: PipelinePrincipal = createPipelinePrincipal({ fence: deps.fence, audit: deps.audit, now });
  const leases: LeaseResolver = createLeaseResolver({ chatSessions: deps.chatSessions });

  const queue = createFigureQueue({
    now,
    render: (job) => renderFigure(job),
    onTransition: (workspaceId) => {
      const state = states.get(workspaceId);
      if (state) publish(state);
    },
    onFailure: (job, failure) => recordFailure(job, failure),
    onSuccess: (job) => recordSuccess(job),
    ...(deps.setTimer ? { setTimer: deps.setTimer } : {}),
    ...(deps.clearTimer ? { clearTimer: deps.clearTimer } : {}),
  });

  /** 工作区内的路径读取：先证明"仍在已 admit 的根内"，再读；不解释事件。 */
  const absoluteOf = (state: WorkspaceState, relative: string): string | null => {
    const absolute = resolvePath(state.root, relative);
    return isSameOrDescendantPath(state.root, absolute) ? absolute : null;
  };

  const readRel = async (state: WorkspaceState, relative: string): Promise<Buffer | null> => {
    const absolute = absoluteOf(state, relative);
    if (!absolute) return null;
    try {
      return await readFile(absolute);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
  };

  const listFigureEntries = async (state: WorkspaceState): Promise<Set<string>> => {
    const absolute = absoluteOf(state, 'output/figures');
    if (!absolute) return new Set();
    try {
      const entries = await readdir(absolute);
      return new Set(
        entries.filter((entry) => !entry.startsWith('.') && !entry.toLowerCase().endsWith('.tmp')),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return new Set();
      throw error;
    }
  };

  const loadStateFile = async (state: WorkspaceState): Promise<void> => {
    const bytes = await readRel(state, STATE_PATH);
    if (!bytes) return;
    try {
      const parsed = JSON.parse(bytes.toString('utf8')) as Partial<StateFile> | null;
      if (parsed?.version !== 1 || !parsed.figures || typeof parsed.figures !== 'object') return;
      for (const [name, entry] of Object.entries(parsed.figures)) {
        if (entry && typeof entry === 'object') state.cache.set(name, entry as CacheEntry);
      }
    } catch {
      // 坏缓存不是真源：删掉缓存只重置一次有界重试，结论仍由文件事实重算。
    }
  };

  let stateWriteChain: Promise<void> = Promise.resolve();
  const persistState = (state: WorkspaceState): void => {
    const absolute = absoluteOf(state, STATE_PATH);
    if (!absolute) return;
    const payload: StateFile = { version: 1, figures: Object.fromEntries(state.cache) };
    stateWriteChain = stateWriteChain.then(async () => {
      try {
        await mkdir(dirname(absolute), { recursive: true });
        const temp = `${absolute}.${Math.random().toString(36).slice(2)}.tmp`;
        await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        await rename(temp, absolute);
      } catch {
        // 缓存写失败不影响正确性（真值永远在盘上的产物 + 文件事实）。
      }
    });
  };

  const refreshName = async (state: WorkspaceState, name: string, entries: Set<string>): Promise<FigureFact> => {
    const fact: FigureFact = {
      drawio: entries.has(`${name}.drawio`),
      pendingPlaceholder: name.startsWith('pending-'),
    };
    const specBytes = await readRel(state, figureSpecPath(name));
    if (specBytes) {
      let spec: DiagramSpec | null = null;
      let parseError = false;
      try {
        spec = normalizeSpec(JSON.parse(specBytes.toString('utf8')));
        parseError = spec === null;
      } catch {
        parseError = true;
      }
      fact.spec = { version: versionOf(specBytes), bytes: specBytes.length, spec, ...(parseError ? { parseError: true } : {}) };
      if (spec) {
        try {
          fact.warnings = figureWarnings(spec);
        } catch {
          fact.warnings = undefined;
        }
      }
    }
    const pngBytes = await readRel(state, figurePngPath(name));
    if (pngBytes) {
      fact.png = {
        version: versionOf(pngBytes),
        provenance: readFigureProvenance(pngBytes),
        legacyOwn: hasDrawioSource(pngBytes),
      };
    }
    return fact;
  };

  /** 枚举 + 读事实。返回"上一次观察到的 spec 版本"用于 manual.specDrift 的一次性判定。 */
  const refreshAll = async (state: WorkspaceState): Promise<void> => {
    const entries = await listFigureEntries(state);
    const names = new Set<string>();
    for (const entry of entries) {
      const match = FIGURE_FILE_RE.exec(entry);
      if (match) names.add(match[1]);
    }
    state.names = names;
    for (const name of names) state.facts.set(name, await refreshName(state, name, entries));
    for (const name of [...state.facts.keys()]) if (!names.has(name)) state.facts.delete(name);
  };

  const refreshSome = async (state: WorkspaceState, wanted: Iterable<string>): Promise<void> => {
    const entries = await listFigureEntries(state);
    const wantedList = [...wanted];
    for (const name of wantedList) {
      if (!entries.has(`${name}.json`) && !entries.has(`${name}.png`) && !entries.has(`${name}.drawio`)) {
        state.facts.delete(name);
        state.names.delete(name);
        continue;
      }
      state.names.add(name);
      state.facts.set(name, await refreshName(state, name, entries));
    }
    // 目录里新出现的 figure（例如另一个会话刚写进来）也纳入，避免漏掉。
    for (const entry of entries) {
      const match = FIGURE_FILE_RE.exec(entry);
      if (!match || state.facts.has(match[1])) continue;
      state.names.add(match[1]);
      state.facts.set(match[1], await refreshName(state, match[1], entries));
    }
  };

  const jobFactOf = (state: WorkspaceState, name: string): FigureJobFact | undefined => {
    const job = state.queue.jobOf(state.workspaceId, name);
    if (!job) return undefined;
    return {
      queuedAt: job.queuedAt,
      queuePosition: job.queuePosition,
      attempt: job.attempt,
      running: job.running,
      deadlineAt: job.deadlineAt,
      ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
    };
  };

  const publish = (state: WorkspaceState, reconcile?: PipelineReconcileInfo): void => {
    if (state.disposed) return;
    const next = new Map<string, PipelineFigureSnapshot>();
    for (const name of [...state.names].sort()) {
      const fact = state.facts.get(name) ?? { drawio: false, pendingPlaceholder: name.startsWith('pending-') };
      const cache = state.cache.get(name);
      const jobFactor = jobFactOf(state, name);
      const derived = deriveFigureState(
        {
          name,
          ...(fact.spec ? { spec: { version: fact.spec.version, bytes: fact.spec.bytes } } : {}),
          ...(fact.png ? { png: fact.png } : {}),
          drawio: fact.drawio,
          pendingPlaceholder: fact.pendingPlaceholder,
          ...(jobFactor ? { job: jobFactor } : {}),
          ...(cache?.lastError ? { lastError: cache.lastError } : {}),
          ...(cache?.observedSpecHash ? { observedSpecHash: cache.observedSpecHash } : {}),
          ...(cache?.specDrift ? { specDrift: true } : {}),
          now: now(),
        },
        PRINT_PROFILE,
        cache?.attempts ?? 0,
      );
      next.set(name, toPipelineSnapshot(derived, fact.warnings));
    }
    const changed = diffPipelineSnapshots(state.published, next);
    state.published = next;
    // 快照没变就不发（reconcile 成功不是心跳）；只有对账**失败**必须通报，不许静默停摆。
    if (changed.length === 0 && !reconcile?.error) return;
    deps.emit({
      workspaceId: state.workspaceId,
      seq: deps.nextSeq(),
      kind: 'pipeline',
      changes: [],
      tasks: changed,
      lease: { sessionId: state.sessionId },
      ...(reconcile ? { reconcile } : {}),
    });
  };

  /** 该不该为这张图投递编译（manual 永不自动编；终态等 spec 变化或人点）。 */
  const shouldCompile = (state: WorkspaceState, name: string): boolean => {
    const fact = state.facts.get(name);
    if (!fact?.spec) return false;
    // 注意：**不能**因为"已有任务"就提前 return——运行中 spec 又变了的话，
    // 新身份必须投递进队列（queue 对同身份去重；不同身份属于"后写覆盖先写"）。
    const png = fact.png;
    // manual：既没有 sparkii 也没有 mxfile ⇒ 用户的图，永不自动覆盖。
    if (png && !png.provenance && !png.legacyOwn) return false;
    // current：出处命中当前 spec + 当前打印口径。
    if (png?.provenance
      && png.provenance.specHash === fact.spec.version
      && png.provenance.printProfile === PRINT_PROFILE) return false;
    // 同一 spec 版本已经终态失败：等版本变化或人点，不自动重来。
    const cache = state.cache.get(name);
    if (
      cache?.lastError
      && cache.lastCompiledSpecHash === fact.spec.version
      && (isTerminalFailure(cache.lastError) || (cache.attempts ?? 0) >= MAX_ATTEMPTS)
    ) return false;
    return true;
  };

  const enqueueFigure = (state: WorkspaceState, name: string): void => {
    const spec = state.facts.get(name)?.spec;
    if (!spec) return;
    state.queue.enqueue({
      workspaceId: state.workspaceId,
      name,
      specVersion: spec.version,
      printProfile: PRINT_PROFILE,
    });
  };

  /** 一轮对账：租约 → 枚举 → 投递 → 发布（失败必须通报，不许静默）。 */
  async function reconcileWorkspace(state: WorkspaceState): Promise<void> {
    if (state.disposed) return;
    if (state.reconcileInFlight) return;
    state.reconcileInFlight = true;
    try {
      state.sessionId = leases.resolve(state.root);
      const running = state.queue.jobs(state.workspaceId).some((job) => job.running);
      if (!running) {
        await refreshAll(state);
        for (const name of state.names) if (shouldCompile(state, name)) enqueueFigure(state, name);
        // 先发布（用变更前的 observed 值判 manual.specDrift），再提交观察值。
        state.lastTickAt = now();
        state.lastReconcileError = undefined;
        publish(state, { lastTickAt: state.lastTickAt });
        commitObserved(state);
      } else {
        // 编译中跳过：burst / 重活期间对账只是噪音。
        state.lastTickAt = now();
      }
    } catch (error) {
      state.lastTickAt = now();
      state.lastReconcileError = {
        code: 'IO_FAILED',
        message: error instanceof Error ? error.message : String(error),
      };
      publish(state, { lastTickAt: state.lastTickAt, error: state.lastReconcileError });
    } finally {
      state.reconcileInFlight = false;
      scheduleReconcile(state);
    }
  }

  /** 记录观察到的 spec 版本；manual 的图同时置 `specDrift`（跨发布保留，直到人处理）。 */
  const commitObserved = (state: WorkspaceState): void => {
    let dirty = false;
    for (const [name, fact] of state.facts) {
      if (!fact.spec) continue;
      const cache = state.cache.get(name) ?? {};
      const previous = cache.observedSpecHash;
      if (previous !== fact.spec.version) {
        if (previous && fact.png && !fact.png.provenance && !fact.png.legacyOwn) {
          cache.specDrift = true;
          dirty = true;
        }
        cache.observedSpecHash = fact.spec.version;
        dirty = true;
      }
      cache.leaseSessionId = state.sessionId;
      state.cache.set(name, cache);
    }
    if (dirty) persistState(state);
  };

  function scheduleReconcile(state: WorkspaceState): void {
    if (state.disposed) return;
    // 默认 30s ±10%（设计 §4.2 的漏事件兜底）；只有显式 `null` 才关闭（测试直接调 reconcile）。
    const base = deps.reconcileIntervalMs === undefined ? 30_000 : deps.reconcileIntervalMs;
    if (base === null) return;
    if (state.reconcileTimer !== undefined) clearTimer(state.reconcileTimer);
    const jitter = deps.jitter ? deps.jitter() : Math.random();
    const interval = Math.max(1000, Math.round(base * (0.9 + jitter * 0.2)));
    state.reconcileTimer = setTimer(() => {
      state.reconcileTimer = undefined;
      void reconcileWorkspace(state);
    }, interval);
  }

  function recordFailure(
    job: { workspaceId: string; name: string; specVersion: string; printProfile: string },
    failure: FigureQueueFailure,
  ): void {
    const state = states.get(job.workspaceId);
    if (!state) return;
    const cache = state.cache.get(job.name) ?? {};
    cache.lastAttemptAt = now();
    cache.attempts = failure.attempts;
    cache.lastError = { code: failure.code, message: failure.message, at: now() };
    cache.lastCompiledSpecHash = job.specVersion;
    cache.leaseSessionId = state.sessionId;
    state.cache.set(job.name, cache);
    persistState(state);
  }

  function recordSuccess(job: { workspaceId: string; name: string; specVersion: string }): void {
    const state = states.get(job.workspaceId);
    if (!state) return;
    const cache = state.cache.get(job.name) ?? {};
    cache.lastAttemptAt = now();
    cache.attempts = 0;
    cache.lastCompiledSpecHash = job.specVersion;
    cache.observedSpecHash = job.specVersion;
    cache.specDrift = false;
    delete cache.lastError;
    cache.leaseSessionId = state.sessionId;
    state.cache.set(job.name, cache);
    persistState(state);
  }

  /** 队列的 render 回调：读当前 spec → 渲染 → **经 principal 原子提升**。 */
  async function renderFigure(job: {
    workspaceId: string;
    name: string;
    specVersion: string;
    printProfile: string;
  }, options?: { token?: string }): Promise<FigureRenderOutcome> {
    const state = states.get(job.workspaceId);
    if (!state) return { ok: false, code: 'NO_SESSION', message: '工作区未注册' };
    const specBytes = await readRel(state, figureSpecPath(job.name));
    if (!specBytes) return { ok: false, code: 'BAD_SOURCE', message: '图源已不存在' };
    const specHash = versionOf(specBytes);
    if (specHash !== job.specVersion) {
      // spec 已更新：旧任务让位（队列会把新身份排进来）。
      return { ok: false, code: 'RENDER_FAILED', message: '图源已更新，作废本次渲染' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(specBytes.toString('utf8'));
    } catch {
      return { ok: false, code: 'BAD_SOURCE', message: '图源不是合法 JSON' };
    }
    const spec = normalizeSpec(parsed);
    if (!spec) return { ok: false, code: 'BAD_SOURCE', message: '图源不可识别（normalizeSpec 返回 null）' };

    const figure = toHtml(spec);
    const target = htmlRenderTarget(figure);
    const rendered = await deps.render({
      name: job.name,
      html: figure.html,
      width: target.width,
      height: target.height,
      scale: target.scale,
      sourceXml: toDrawioXml(spec),
      provenance: { specHash, printProfile: job.printProfile, renderer: rendererName },
    });
    if (!rendered.ok) {
      return { ok: false, code: 'RENDER_FAILED', message: rendered.error ?? '渲染失败' };
    }
    if (!rendered.png) return { ok: false, code: 'RENDER_FAILED', message: '渲染器没有返回 PNG' };
    const promoted = options?.token
      ? await promoteManualFigurePng(principal, {
        workspaceRoot: state.root,
        workspaceId: state.workspaceId,
        sessionId: state.sessionId,
        name: job.name,
        specVersion: specHash,
        png: rendered.png,
        token: options.token,
      })
      : await promoteFigurePng(principal, {
        workspaceRoot: state.root,
        workspaceId: state.workspaceId,
        sessionId: state.sessionId,
        name: job.name,
        specVersion: specHash,
        png: rendered.png,
      });
    if (!promoted.ok) return { ok: false, code: promoted.code, message: promoted.reason };
    // 写入后立刻回读事实，队列的 transition 发布才是 current（不是 stale）。
    await refreshSome(state, [job.name]);
    return { ok: true };
  }

  return {
    async register(input) {
      const existing = states.get(input.workspaceId);
      if (existing && !existing.disposed) {
        // 打开项目时重选租约（多会话取 updated_at 最大）。
        existing.sessionId = leases.resolve(input.root) ?? (input.sessionId ?? null);
        existing.root = input.root;
        await reconcileWorkspace(existing);
        return;
      }
      const state: WorkspaceState = {
        workspaceId: input.workspaceId,
        root: input.root,
        sessionId: leases.resolve(input.root) ?? (input.sessionId ?? null),
        facts: new Map(),
        cache: new Map(),
        names: new Set(),
        published: new Map(),
        queue,
        reconcileInFlight: false,
        lastTickAt: 0,
        disposed: false,
      };
      states.set(input.workspaceId, state);
      try {
        await loadStateFile(state);
      } catch {
        // 缓存坏了按空处理（文件事实才是真源）。
      }
      await reconcileWorkspace(state);
    },

    handleChanges(input) {
      const state = states.get(input.workspaceId);
      if (!state || state.disposed) return;
      const touched = new Set<string>();
      for (const change of input.changes) {
        const match = /^output\/figures\/([^/]+)\.(json|png|drawio)$/i.exec(String(change?.path ?? ''));
        if (match) touched.add(match[1]);
      }
      if (touched.size === 0) return;
      void (async () => {
        try {
          await refreshSome(state, touched);
          for (const name of touched) if (shouldCompile(state, name)) enqueueFigure(state, name);
          publish(state);
          commitObserved(state);
        } catch (error) {
          state.lastReconcileError = {
            code: 'IO_FAILED',
            message: error instanceof Error ? error.message : String(error),
          };
          publish(state, { lastTickAt: now(), error: state.lastReconcileError });
        }
      })();
    },

    reconcile(workspaceId) {
      const state = states.get(workspaceId);
      if (!state || state.disposed) return Promise.resolve();
      return reconcileWorkspace(state);
    },

    async renderPlaceholder(input) {
      const state = states.get(input.workspaceId);
      if (!state) return { ok: false, reason: '工作区未注册' };
      const sessionId = input.sessionId ?? state.sessionId;
      const figure = renderPlaceholderHtml(input.title, input.hint);
      const specHash = versionOf(`${input.file}\n${input.title}\n${input.hint}\n${PLACEHOLDER_WIDTH}x${PLACEHOLDER_HEIGHT}`);
      const rendered = await deps.render({
        name: input.file,
        html: figure.html,
        width: figure.width,
        height: figure.height,
        scale: figurePrintScale(figure.width),
        provenance: { specHash, printProfile: `placeholder-${PLACEHOLDER_WIDTH}x${PLACEHOLDER_HEIGHT}`, renderer: 'placeholder' },
      });
      if (!rendered.ok) return { ok: false, reason: rendered.error ?? '渲染失败' };
      if (!rendered.png) return { ok: false, reason: '渲染器没有返回 PNG' };
      const pngPath = figurePngPath(input.file);
      const promoted = await principal.writeDerived({
        workspaceRoot: state.root,
        workspaceId: state.workspaceId,
        sessionId,
        path: pngPath,
        bytesBase64: rendered.png.toString('base64'),
        derivedFrom: { specPath: pngPath, specVersion: specHash },
      });
      if (!promoted.ok) return { ok: false, reason: promoted.reason };
      const stamp = await principal.writeDerived({
        workspaceRoot: state.root,
        workspaceId: state.workspaceId,
        sessionId,
        path: stagingStampPath(input.stampPath),
        content: input.stamp,
        derivedFrom: { specPath: pngPath, specVersion: specHash },
      });
      if (!stamp.ok) return { ok: false, reason: stamp.reason };
      await refreshSome(state, [input.file]);
      publish(state);
      return { ok: true };
    },

    leaseOf(workspaceId) {
      return states.get(workspaceId)?.sessionId ?? null;
    },

    async retry(input) {
      const state = states.get(input.workspaceId);
      if (!state || state.disposed) return { ok: false, reason: '工作区未注册' };
      const fact = state.facts.get(input.name);
      if (!fact?.spec) return { ok: false, reason: '没有可重绘的图源' };
      // 人工图（无 sparkii、无老管线 mxfile）永不自动覆盖；要重绘走「用新源重绘」。
      if (fact.png && !fact.png.provenance && !fact.png.legacyOwn) {
        return { ok: false, reason: '这是一张人工图，不能用重试覆盖' };
      }
      const cache = state.cache.get(input.name) ?? {};
      delete cache.lastError;
      delete cache.lastCompiledSpecHash;
      cache.attempts = 0;
      state.cache.set(input.name, cache);
      persistState(state);
      // 先发布一次（failed → stale），再入队（队列 onTransition 会发 rendering）。
      publish(state);
      enqueueFigure(state, input.name);
      return { ok: true };
    },

    async keepManual(input) {
      const state = states.get(input.workspaceId);
      if (!state || state.disposed) return { ok: false, reason: '工作区未注册' };
      const fact = state.facts.get(input.name);
      if (!fact?.spec) return { ok: false, reason: '没有可保留的图源变化' };
      const cache = state.cache.get(input.name) ?? {};
      cache.specDrift = false;
      cache.observedSpecHash = fact.spec.version;
      state.cache.set(input.name, cache);
      persistState(state);
      publish(state);
      return { ok: true };
    },

    async acceptRedraw(input) {
      const state = states.get(input.workspaceId);
      if (!state || state.disposed) return { ok: false, reason: '工作区未注册' };
      const token = String(input.token ?? '').trim();
      if (!token) return { ok: false, reason: '缺少人工确认令牌，未写回' };
      const fact = state.facts.get(input.name);
      if (!fact?.spec) return { ok: false, reason: '没有可重绘的图源' };
      const outcome = await renderFigure({
        workspaceId: state.workspaceId,
        name: input.name,
        specVersion: fact.spec.version,
        printProfile: PRINT_PROFILE,
      }, { token });
      if (!outcome.ok) return { ok: false, reason: outcome.message ?? '重绘失败' };
      const cache = state.cache.get(input.name) ?? {};
      cache.specDrift = false;
      cache.observedSpecHash = fact.spec.version;
      cache.lastCompiledSpecHash = fact.spec.version;
      cache.attempts = 0;
      delete cache.lastError;
      state.cache.set(input.name, cache);
      persistState(state);
      publish(state);
      return { ok: true };
    },

    snapshot(workspaceId) {
      const state = states.get(workspaceId);
      if (!state || state.disposed) return [];
      return [...state.published.values()];
    },

    running(workspaceId) {
      const state = states.get(workspaceId);
      if (!state || state.disposed) return false;
      return state.queue.jobs(workspaceId).some((job) => job.running);
    },

    dispose() {
      for (const state of states.values()) {
        state.disposed = true;
        if (state.reconcileTimer !== undefined) clearTimer(state.reconcileTimer);
        state.reconcileTimer = undefined;
      }
      queue.dispose();
      states.clear();
    },
  };
}

/** 占位图指纹在 staging 里的文件名（`output/.pipeline/staging/<basename>`）。 */
export function stampNameOf(stampPath: string): string {
  return String(stampPath ?? '').split(/[\\/]/).pop() ?? '';
}

/** `output/.pipeline/staging/<basename>`：把旧的 `output/figures/*.txt` 指纹映射到暂存目录。 */
export function stagingStampPath(stampPath: string): string {
  return `${STAGING_DIR}/${stampNameOf(stampPath)}`;
}

export { workspaceIdOf };
