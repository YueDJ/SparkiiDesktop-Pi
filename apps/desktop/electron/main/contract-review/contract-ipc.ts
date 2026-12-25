/**
 * 合同审核 P0 · IPC（W1 建配置通道；W4 在 registerContractReviewIpc Append 审核/决策/preflight handler）。
 *
 * 冻结通道名来自 CONTRACT_IPC_CHANNELS（W0 §2.4）：
 * - W1: sparkii:contractConfigState / contractConfigRefresh / contractConfigUpdateNow
 *       + 事件 sparkii:event:contract-config + openPlatformContractSettings
 * - W4 Append: contractPreflight / contractStartReview（唯一 resume 路径 resume:true+reviewId）
 *       / contractCancelReview / contractGetReview / contractListReviews / contractSaveDecision
 * - 不注册 sparkii:contractResume / 任何 admin 写通道代理；contractExport 由 W5 合并后 Append。
 * - 进度事件：sparkii:event:contract-review-progress（CONTRACT_REVIEW_PROGRESS_EVENT）。
 */
import { ipcMain, shell } from 'electron';
import { basename, extname } from 'node:path';
import {
  CONTRACT_IPC_CHANNELS,
  type ContractConfigViewState,
  type ContractPreflightDraftInput,
  type ContractPreflightRequest,
  type ContractStartReviewInput,
  type ContractStartReviewRequest,
  type PinnedLawLibraryRef,
} from '../../../shared/contract-review/types-config.js';
import { bundledLawPointer } from './law-library-runtime.js';
import { contractSessionTitle } from '../../../shared/contract-review/title.js';
import {
  documentErrorMessage,
  documentPreflightError,
  hasFilePathLikeText,
  type DocumentReadFailure,
} from '../../../shared/contract-review/document-errors.js';
import type { ContractConfigService, ContractPlatformSession } from './config-service.js';
import type { ContractExportService } from './export-service.js';
import { registerContractExportIpc } from './export-ipc.js';
import type {
  ContractCancelReviewRequest,
  ContractCancelReviewResult,
  ContractGetReviewRequest,
  ContractGetReviewResult,
  ContractListReviewsRequest,
  ContractListReviewsResult,
  ContractReviewListItem,
  ContractReviewResultState,
  ContractReviewRunArgs,
  ContractSaveDecisionRequest,
  ContractSaveDecisionResult,
  ContractStartReviewResult,
  ContractReviewProgressEvent,
} from '../../../shared/contract-review/runtime-types.js';
import { CONTRACT_REVIEW_PROGRESS_EVENT } from '../../../shared/contract-review/runtime-types.js';
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import type { ReviewDecisionsFile, ReviewResultPackage } from '../../../shared/contract-review/domain.js';
import {
  DecisionError,
  applyDecisionAction,
  createDecisionsFile,
  decisionsDigest,
  ensureDecisionsForItems,
  recomputeResultSummary,
  type DecisionAction,
} from '../../../shared/contract-review/decisions.js';
import { runContractPreflight } from './preflight.js';
import {
  ContractRunRegistry,
  createContractRunRegistry,
  type ContractRunHandle,
} from './run-registry.js';
import {
  createReviewMeta,
  isValidReviewId,
  listReviewIds,
  newReviewId,
  readDecisionsFile,
  readPinnedSnapshot,
  readProgress,
  readResultPackage,
  readReviewMeta,
  scanReviewOwners,
  updateReviewMeta,
  writeDecisionsFile,
  writeProgress,
  writeReviewMeta,
} from './review-store.js';
import {
  advanceProgressPhase,
  createInitialProgress,
  markProgressStatus,
} from './progress.js';

export interface ContractIpcPlatform extends ContractPlatformSession {
  contractRoles?(): string[];
  contractServerBaseUrl?(): string | null;
}

export interface ContractIpcWindow {
  webContents: { send(channel: string, payload: unknown): void };
}

export interface ContractParsedDocumentResult {
  ok: true;
  structure: DocumentStructure;
  fileName: string;
  kind: 'pdf' | 'docx' | 'txt';
  pageCount?: number;
  parserVersion: string;
}
export type ContractParseDocumentResult =
  | ContractParsedDocumentResult
  | {
    ok: false;
    error: string;
    code?: string;
    fsCode?: string;
    errno?: number;
    parseCode?: string;
  };

export interface ContractReviewRuntime {
  getSession(sessionId: string): { id: string; profileId: string; workspacePath?: string | null } | null;
  currentUserKey(): string;
  scopeKey(): string;
  assertDocumentAccess(
    sessionId: string,
    documentPath: string,
  ): Promise<
    | { ok: true; path: string }
    | { ok: false; error: string; code?: string; fsCode?: string; errno?: number }
  >;
  parseDocument(sessionId: string, documentPath: string): Promise<ContractParseDocumentResult>;
  runReview(args: ContractReviewRunArgs): Promise<void>;
  appendSessionEntry(sessionId: string, customType: string, data: Record<string, unknown>): Promise<void>;
  cancelSession(sessionId: string): Promise<void>;
  readSessionCustomEntry?(sessionId: string, customType: string): Promise<Record<string, unknown> | null>;
  /**
   * 主进程已在 review meta/session/user/scope/owner 校验通过后调用：记住并重新授权该 review 的文档路径
   * （不会接受 renderer 任意路径；用于 TTL 过期后的 resume/历史预览）。
   */
  authorizeReviewDocument?(sessionId: string, documentPath: string): void;
}

export interface ContractIpcContext {
  configService: ContractConfigService;
  platform: ContractIpcPlatform;
  getWindow?: () => ContractIpcWindow | null;
  openExternal?: (url: string) => Promise<void> | void;
  /** 测试/上层需要可观测事件时注入；缺省走 getWindow().webContents.send。 */
  onConfigEvent?: (state: ContractConfigViewState) => void;
  /** W4 additive：数据目录 + 运行时适配（ipc.ts 注入；W1 测试可缺省）。 */
  dataDir?: string;
  reviewRuntime?: ContractReviewRuntime;
  now?: () => number;
  reviewEnsureFreshTimeoutMs?: number;
  /** N4：startReview pin 前解析法规库快照（复用 LawLibraryClient/ETag；失败不阻断）。 */
  prepareLawSnapshot?: (pointer: PinnedLawLibraryRef) => Promise<void>;
  reviewPrepareLawTimeoutMs?: number;
  contractRunRegistry?: ContractRunRegistry;
  /** W5：合同导出服务（Main 注入；缺省不注册导出通道，保持配置 IPC 测试兼容）。 */
  exportService?: ContractExportService;
  /** 主进程领域层发布会话标题（注入 applyChatTitle；缺省不发布，保持单元测试兼容）。 */
  publishSessionTitle?: (
    sessionId: string,
    title: string,
    source?: 'user' | 'agent',
  ) => Promise<{ ok?: boolean; reason?: string } | void> | { ok?: boolean; reason?: string } | void;
  /** 主进程诊断日志（只记元数据：code/fileName/扩展名/来源/错误码，不记内容或完整路径）。 */
  logDiagnostic?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
}

const VALID_CONTRACT_TYPES = new Set(['bim', 'software', 'procurement', 'subcontract', 'nda', 'service', 'sales', 'lease', 'other']);
const VALID_ROLES = new Set(['party_a', 'party_b']);
const VALID_BUSINESS_LINES = new Set(['bim', 'software', 'procurement', 'subcontract', 'other']);
const VALID_DECISION_ACTIONS = new Set(['accept', 'ignore', 'use_fallback', 'needs_legal', 'edit_text', 'reset']);
const USER_KEY_RE = /^[0-9a-f]{16}$/;

export function isPlatformAdminRoles(roles: readonly string[]): boolean {
  return roles.some((role) => role === 'admin' || role === 'super_admin');
}

/**
 * 仅允许 http/https 同源地址，拼固定管理台路径；不拼接深链、不接受任意输入 URL。
 * server.base_url 带路径时也只取同源 origin。
 */
export function resolvePlatformContractSettingsUrl(rawBaseUrl: string | null | undefined): string | null {
  if (typeof rawBaseUrl !== 'string' || !rawBaseUrl.trim()) return null;
  try {
    const base = new URL(rawBaseUrl.trim());
    if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
    if (base.username || base.password) return null;
    return new URL('/user-setting/contract-review-settings', base.origin).toString();
  } catch {
    return null;
  }
}

/** 配置通道注册（W1 拥；W4/W5/W6 不改这里，往 registerContractReviewIpc Append 各自 register*）。 */
export function registerContractConfigIpc(ctx: ContractIpcContext): void {
  ipcMain.handle(CONTRACT_IPC_CHANNELS.configState, () => ctx.configService.getState());

  ipcMain.handle(CONTRACT_IPC_CHANNELS.configRefresh, (_event, input: unknown) => {
    const forceAcl = input !== null
      && typeof input === 'object'
      && !Array.isArray(input)
      && (input as { forceAcl?: unknown }).forceAcl === true;
    return ctx.configService.refresh({ forceAcl });
  });

  ipcMain.handle(CONTRACT_IPC_CHANNELS.configUpdateNow, () => ctx.configService.configUpdateNow());

  ipcMain.handle(CONTRACT_IPC_CHANNELS.openPlatformSettings, async () => {
    const roles = ctx.platform.contractRoles?.() ?? [];
    if (!isPlatformAdminRoles(roles)) {
      return { ok: false, error: '仅管理员可打开平台设置' };
    }
    const url = resolvePlatformContractSettingsUrl(ctx.platform.contractServerBaseUrl?.() ?? null);
    if (!url) {
      return { ok: false, error: '平台地址无效或不受支持' };
    }
    try {
      const open = ctx.openExternal ?? ((target: string) => shell.openExternal(target));
      await open(url);
      return { ok: true };
    } catch {
      return { ok: false, error: '无法打开浏览器' };
    }
  });

  ctx.configService.onChange((state) => {
    const payload = sanitizeConfigEvent(state);
    if (ctx.onConfigEvent) {
      ctx.onConfigEvent(payload);
      return;
    }
    try {
      ctx.getWindow?.()?.webContents.send(CONTRACT_IPC_CHANNELS.configEvent, payload);
    } catch {
      // 窗口已关闭/未就绪时忽略广播失败；状态仍由 configState 读取。
    }
  });
}

/** 事件只推 view state（脱敏）；深拷贝避免接收方拿到内部引用。 */
function sanitizeConfigEvent(state: ContractConfigViewState): ContractConfigViewState {
  return JSON.parse(JSON.stringify(state)) as ContractConfigViewState;
}

// ── W4 Append: preflight / review / decisions / cancel ───────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const trimmed = message.trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || /\n\s+at\s/.test(trimmed) || /stack/i.test(trimmed)) return fallback;
  if (hasFilePathLikeText(trimmed)) return fallback;
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}

function failure(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { ok: false as const, error: { code, message, ...extra } };
}

function documentFailureFromAccess(access: { error: string; code?: string; fsCode?: string; errno?: number }) {
  const code = access.code && /^DOCUMENT_/.test(access.code)
    ? access.code
    : (access.code ? documentPreflightError({ error: access.code as DocumentReadFailure['error'] }).code : 'DOCUMENT_DENIED');
  const mapped = documentErrorMessage(code);
  const message = mapped ?? (access.error || '没有权限读取该合同文档');
  return failure(code, message, {
    ...(access.fsCode ? { fsCode: access.fsCode } : {}),
    ...(typeof access.errno === 'number' ? { errno: access.errno } : {}),
  });
}

function documentFileMeta(path: string): { fileName: string; extension: string } {
  const fileName = basename(String(path ?? '')) || 'unknown';
  return { fileName, extension: extname(fileName).toLowerCase() || 'none' };
}

function logPreflightFailure(
  ctx: ContractIpcContext,
  details: {
    code: string;
    documentPath: string;
    source: 'chooser' | 'drop';
    errorCode?: string;
    errno?: number;
  },
): void {
  try {
    const meta = documentFileMeta(details.documentPath);
    ctx.logDiagnostic?.('warn', 'contract preflight failed', {
      code: details.code,
      fileName: meta.fileName,
      extension: meta.extension,
      source: details.source,
      ...(details.errorCode ? { errorCode: details.errorCode } : {}),
      ...(typeof details.errno === 'number' ? { errno: details.errno } : {}),
    });
  } catch { /* diagnostics must never fail the request */ }
}

async function publishContractSessionTitle(
  ctx: ContractIpcContext,
  sessionId: string,
  fileName: string,
  published: Map<string, string>,
): Promise<void> {
  if (typeof ctx.publishSessionTitle !== 'function') return;
  const title = contractSessionTitle(fileName);
  if (!title) return;
  if (published.get(sessionId) === title) return;
  try {
    const result = await ctx.publishSessionTitle(sessionId, title, 'agent');
    if (!result || result.ok !== false) published.set(sessionId, title);
  } catch { /* title publishing is best-effort and must not fail preflight/startReview */ }
}

function nowMsOf(ctx: ContractIpcContext): number {
  return (ctx.now ?? (() => Date.now()))();
}

function nowIsoOf(ctx: ContractIpcContext): string {
  return new Date(nowMsOf(ctx)).toISOString();
}

function validateDraftInput(raw: unknown): { ok: true; value: ContractPreflightDraftInput | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!isRecord(raw)) return { ok: false, error: '审核输入格式无效' };
  const out: ContractPreflightDraftInput = {};
  if (raw.contractType !== undefined) {
    if (typeof raw.contractType !== 'string' || !VALID_CONTRACT_TYPES.has(raw.contractType)) {
      return { ok: false, error: '合同类型无效' };
    }
    out.contractType = raw.contractType as ContractPreflightDraftInput['contractType'];
  }
  if (raw.myRole !== undefined) {
    if (typeof raw.myRole !== 'string' || !VALID_ROLES.has(raw.myRole)) {
      return { ok: false, error: '我方身份无效' };
    }
    out.myRole = raw.myRole as ContractPreflightDraftInput['myRole'];
  }
  if (raw.businessLines !== undefined) {
    if (!Array.isArray(raw.businessLines) || raw.businessLines.some((line) => typeof line !== 'string' || !VALID_BUSINESS_LINES.has(line))) {
      return { ok: false, error: '业务线选择无效' };
    }
    out.businessLines = raw.businessLines as ContractPreflightDraftInput['businessLines'];
  }
  if (raw.templateId !== undefined) {
    if (typeof raw.templateId !== 'string') return { ok: false, error: '模板标识无效' };
    out.templateId = raw.templateId;
  }
  return { ok: true, value: out };
}

function validateStartInput(raw: unknown): { ok: true; value: ContractStartReviewInput } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (!isRecord(raw)) return { ok: false, error: '审核输入格式无效' };
  return validateDraftInput(raw) as { ok: true; value: ContractStartReviewInput } | { ok: false; error: string };
}

interface OwnerScope {
  scopeKey: string;
  userKey: string;
}

async function resolveSessionOwner(
  ctx: ContractIpcContext,
  sessionId: string,
): Promise<OwnerScope | null> {
  const dataDir = ctx.dataDir;
  const runtime = ctx.reviewRuntime;
  if (!dataDir || !runtime) return null;
  const owners = await scanReviewOwners(dataDir).catch(() => new Map());
  const fromMeta = owners.get(sessionId);
  if (fromMeta) return { scopeKey: fromMeta.scopeKey, userKey: fromMeta.userKey };
  if (runtime.readSessionCustomEntry) {
    try {
      const entry = await runtime.readSessionCustomEntry(sessionId, 'contract_owner');
      if (entry && typeof entry === 'object') {
        const scopeKey = typeof entry.scopeKey === 'string' && entry.scopeKey
          ? entry.scopeKey
          : typeof entry.userKey === 'string' && entry.userKey
            ? entry.userKey
            : null;
        const userKey = typeof entry.userKey === 'string' ? entry.userKey : scopeKey ?? '';
        if (scopeKey && userKey) return { scopeKey, userKey };
      }
    } catch { /* ignore */ }
  }
  return null;
}

function requireW4Context(ctx: ContractIpcContext): { dataDir: string; runtime: ContractReviewRuntime; userKey: string; scopeKey: string } | null {
  if (!ctx.dataDir || !ctx.reviewRuntime) return null;
  const userKey = ctx.reviewRuntime.currentUserKey();
  const scopeKey = ctx.reviewRuntime.scopeKey();
  if (!USER_KEY_RE.test(userKey)) return null;
  return { dataDir: ctx.dataDir, runtime: ctx.reviewRuntime, userKey, scopeKey };
}

function notifyProgress(ctx: ContractIpcContext, event: ContractReviewProgressEvent): void {
  try {
    ctx.getWindow?.()?.webContents.send(CONTRACT_REVIEW_PROGRESS_EVENT, event);
  } catch { /* window closed */ }
}

async function handleRunError(
  ctx: ContractIpcContext,
  runtime: ContractReviewRuntime,
  args: { dataDir: string; userKey: string; reviewId: string; sessionId: string },
  error: unknown,
): Promise<void> {
  const message = safeErrorMessage(error, '审核执行失败，请稍后重试');
  try {
    const existing = await readProgress(args.dataDir, args.userKey, args.reviewId);
    if (!existing || existing.status === 'running') {
      const now = nowIsoOf(ctx);
      const base = existing ?? createInitialProgress({
        reviewId: args.reviewId,
        sessionId: args.sessionId,
        runId: `run_${nowMsOf(ctx)}`,
        now,
      });
      const failed = markProgressStatus(advanceProgressPhase(base, base.phase, now), 'failed', now, {
        code: 'REVIEW_FAILED',
        message,
      });
      await writeProgress(args.dataDir, args.userKey, args.reviewId, failed).catch(() => undefined);
      notifyProgress(ctx, { reviewId: args.reviewId, sessionId: args.sessionId, progress: failed });
      await updateReviewMeta(args.dataDir, args.userKey, args.reviewId, { status: 'failed' }, now).catch(() => null);
    }
  } catch { /* best-effort */ }
  try {
    await runtime.appendSessionEntry(args.sessionId, 'contract_progress', {
      reviewId: args.reviewId,
      status: 'failed',
      error: { code: 'REVIEW_FAILED', message },
      updatedAt: nowIsoOf(ctx),
    });
  } catch { /* best-effort */ }
}

/** 等待 ensureFresh 外层上限（默认 5s）；超时/失败都不阻断 pin（回退缓存/内置）。 */
async function boundedEnsureFresh(ctx: ContractIpcContext): Promise<void> {
  const timeoutMs = ctx.reviewEnsureFreshTimeoutMs ?? 5000;
  let promise: Promise<unknown>;
  try {
    promise = Promise.resolve(ctx.configService.ensureFresh({ forceAcl: true, reason: 'start-review' }));
  } catch {
    return;
  }
  promise.catch(() => undefined);
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(finish, finish);
  });
}

/** N4：pin 前在有限时间内解析法规库快照（失败/超时不阻断 pin，回退缓存/内置）。 */
async function prepareLawBeforePin(ctx: ContractIpcContext): Promise<void> {
  if (!ctx.prepareLawSnapshot) return;
  const active = typeof ctx.configService.getActiveConfig === 'function'
    ? ctx.configService.getActiveConfig()
    : null;
  const pointer: PinnedLawLibraryRef = active?.lawLibrary?.id
    ? { id: active.lawLibrary.id, version: active.lawLibrary.version, checksum: active.lawLibrary.checksum }
    : bundledLawPointer();
  const timeoutMs = ctx.reviewPrepareLawTimeoutMs ?? 2000;
  let promise: Promise<void>;
  try {
    promise = Promise.resolve(ctx.prepareLawSnapshot(pointer));
  } catch {
    return;
  }
  promise.catch(() => undefined);
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(finish, finish);
  });
}

export function registerContractPreflightIpc(
  ctx: ContractIpcContext,
  publishedTitles: Map<string, string> = new Map(),
): void {
  ipcMain.handle(CONTRACT_IPC_CHANNELS.preflight, async (_event, rawReq: unknown) => {
    const rawPath = isRecord(rawReq) && typeof rawReq.documentPath === 'string' ? rawReq.documentPath : '';
    const source: 'chooser' | 'drop' = isRecord(rawReq) && rawReq.source === 'drop' ? 'drop' : 'chooser';
    try {
      const req = isRecord(rawReq) ? rawReq as Partial<ContractPreflightRequest> : null;
      if (!req || typeof req.sessionId !== 'string' || !req.sessionId.trim()) {
        throw new Error('缺少会话标识');
      }
      if (typeof req.documentPath !== 'string' || !req.documentPath.trim()) {
        throw new Error('缺少合同文档路径');
      }
      const draft = validateDraftInput(req.draftInput);
      if (!draft.ok) throw new Error(draft.error);
      const w4 = requireW4Context(ctx);
      if (!w4) throw new Error('合同审核服务尚未就绪');
      const { runtime, scopeKey } = w4;
      const session = runtime.getSession(req.sessionId);
      if (!session) throw new Error('会话不存在，请先创建会话');
      if (session.profileId !== 'contract-review') throw new Error('当前会话不属于合同审核智能体');
      const owner = await resolveSessionOwner(ctx, req.sessionId);
      if (owner && owner.scopeKey !== scopeKey) throw new Error('无权访问该会话');
      const access = await runtime.assertDocumentAccess(req.sessionId, req.documentPath);
      if (!access.ok) {
        const failureInfo = documentFailureFromAccess(access);
        logPreflightFailure(ctx, {
          code: failureInfo.error.code,
          documentPath: req.documentPath,
          source,
          ...(access.fsCode ? { errorCode: access.fsCode } : access.code ? { errorCode: access.code } : {}),
          ...(typeof access.errno === 'number' ? { errno: access.errno } : {}),
        });
        return failureInfo;
      }
      const parsed = await runtime.parseDocument(req.sessionId, access.path);
      if (!parsed.ok) {
        const code = parsed.code && /^DOCUMENT_/.test(parsed.code) ? parsed.code : 'DOCUMENT_PARSE_FAILED';
        const message = documentErrorMessage(code) ?? parsed.error ?? '合同文档解析失败，请确认文件未损坏后重试';
        logPreflightFailure(ctx, {
          code,
          documentPath: access.path,
          source,
          errorCode: parsed.parseCode ?? parsed.fsCode ?? parsed.code ?? code,
          ...(typeof parsed.errno === 'number' ? { errno: parsed.errno } : {}),
        });
        return failure(code, message, {
          ...(parsed.fsCode ? { fsCode: parsed.fsCode } : {}),
          ...(typeof parsed.errno === 'number' ? { errno: parsed.errno } : {}),
        });
      }
      const configState = ctx.configService.getState();
      const summary = configState.configSummary;
      const active = typeof ctx.configService.getActiveConfig === 'function'
        ? ctx.configService.getActiveConfig()
        : null;
      const result = runContractPreflight({
        structure: parsed.structure,
        fileName: parsed.fileName,
        configSummary: summary,
        ...(summary.source === 'enterprise' && active?.reviewRules ? { reviewRules: active.reviewRules } : {}),
        ...(draft.value ? { draftInput: draft.value } : {}),
      });
      await publishContractSessionTitle(ctx, req.sessionId, parsed.fileName, publishedTitles);
      return result;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      logPreflightFailure(ctx, {
        code: typeof code === 'string' && code ? code : 'PREFLIGHT_FAILED',
        documentPath: rawPath,
        source,
        errorCode: typeof code === 'string' && code ? code : 'PREFLIGHT_FAILED',
      });
      throw new Error(safeErrorMessage(error, '合同预检失败，请稍后重试'));
    }
  });
}

export function registerContractReviewFlowIpc(
  ctx: ContractIpcContext,
  registry: ContractRunRegistry,
  publishedTitles: Map<string, string> = new Map(),
): void {
  ipcMain.handle(CONTRACT_IPC_CHANNELS.startReview, async (_event, rawReq: unknown): Promise<ContractStartReviewResult> => {
    try {
      const req = isRecord(rawReq) ? rawReq as Partial<ContractStartReviewRequest> : null;
      if (!req || typeof req.sessionId !== 'string' || !req.sessionId.trim()) {
        return failure('INVALID_REQUEST', '缺少会话标识');
      }
      const w4 = requireW4Context(ctx);
      if (!w4) return failure('UNAVAILABLE', '合同审核服务尚未就绪');
      const { dataDir, runtime, userKey, scopeKey } = w4;
      const sessionId = req.sessionId;
      const session = runtime.getSession(sessionId);
      if (!session) return failure('SESSION_NOT_FOUND', '会话不存在，请先创建会话');
      if (session.profileId !== 'contract-review') return failure('FORBIDDEN', '当前会话不属于合同审核智能体');
      const owner = await resolveSessionOwner(ctx, sessionId);
      if (owner && owner.scopeKey !== scopeKey) return failure('FORBIDDEN', '无权访问该会话');

      if (req.resume === true) {
        if (typeof req.reviewId !== 'string' || !isValidReviewId(req.reviewId)) {
          return failure('INVALID_REVIEW_ID', '无效的审核标识');
        }
        const reviewId = req.reviewId;
        const metaRead = await readReviewMeta(dataDir, userKey, reviewId);
        if (!metaRead.ok) return failure('META_MISSING', metaRead.message);
        const meta = metaRead.meta;
        if (meta.sessionId !== sessionId || meta.userKey !== userKey) {
          return failure('FORBIDDEN', '无权继续该审核，请使用原会话与原账号');
        }
        if (meta.scopeKey && meta.scopeKey !== scopeKey) {
          return failure('FORBIDDEN', '无权继续该审核，请使用原会话与原账号');
        }
        if (meta.owner?.userKey && meta.owner.userKey !== userKey) {
          return failure('FORBIDDEN', '无权继续该审核，请使用原会话与原账号');
        }
        if (owner && owner.userKey !== userKey) {
          return failure('FORBIDDEN', '无权继续该审核，请使用原会话与原账号');
        }
        // owner/meta 校验已通过：主进程按 review meta 记录的原文档路径恢复授权（TTL 过期后仍可 resume）。
        const trustedReviewPath = (typeof meta.document?.path === 'string' && meta.document.path)
          || meta.documentPath;
        if (trustedReviewPath) runtime.authorizeReviewDocument?.(sessionId, trustedReviewPath);
        // resume 唯一路径：只读原快照，不 ensureFresh/不 pinForReview/不新建 reviewId。
        const snapshotRead = await readPinnedSnapshot(dataDir, userKey, reviewId);
        if (!snapshotRead.ok) return failure('SNAPSHOT_MISSING', snapshotRead.message);
        const documentPath = typeof req.documentPath === 'string' && req.documentPath.trim()
          ? req.documentPath.trim()
          : meta.documentPath;
        if (!documentPath) return failure('DOCUMENT_MISSING', '缺少原合同文档路径，无法继续审核');
        const access = await runtime.assertDocumentAccess(sessionId, documentPath);
        if (!access.ok) return documentFailureFromAccess(access);
        const reserved = registry.reserve(sessionId, reviewId, nowMsOf(ctx));
        if (!reserved.ok || !reserved.handle) return failure('REVIEW_IN_PROGRESS', reserved.error?.message ?? '该审核正在进行中');
        const handle = reserved.handle;
        registry.setCancelHandler(handle, () => { void runtime.cancelSession(sessionId).catch(() => undefined); });
        const args: ContractReviewRunArgs = {
          reviewId,
          sessionId,
          userKey,
          scopeKey,
          documentPath: access.path,
          input: meta.input ?? {},
          snapshot: snapshotRead.snapshot,
          resume: true,
          runId: handle.runId,
          isCancelled: () => handle.cancelled,
        };
        const background = Promise.resolve()
          .then(() => runtime.runReview(args))
          .catch((error) => handleRunError(ctx, runtime, { dataDir, userKey, reviewId, sessionId }, error));
        registry.attachPromise(handle, background);
        await publishContractSessionTitle(ctx, sessionId, meta.document.fileName, publishedTitles);
        return { ok: true, reviewId, sessionId, resumed: true };
      }

      if (typeof req.documentPath !== 'string' || !req.documentPath.trim()) {
        return failure('DOCUMENT_MISSING', '缺少合同文档路径');
      }
      const inputCheck = validateStartInput(req.input);
      if (!inputCheck.ok) return failure('INVALID_INPUT', inputCheck.error);
      const input = inputCheck.value;
      const access = await runtime.assertDocumentAccess(sessionId, req.documentPath.trim());
      if (!access.ok) return documentFailureFromAccess(access);
      const documentPath = access.path || req.documentPath.trim();

      const reviewId = newReviewId();
      // 同步预留（double click 单飞）：先占槽再做任何 await。
      const reserved = registry.reserve(sessionId, reviewId, nowMsOf(ctx));
      if (!reserved.ok || !reserved.handle) return failure('REVIEW_IN_PROGRESS', reserved.error?.message ?? '该会话已有审核正在进行中');
      const handle: ContractRunHandle = reserved.handle;
      registry.setCancelHandler(handle, () => { void runtime.cancelSession(sessionId).catch(() => undefined); });
      try {
        // B15 启动时序：reviewId → ensureFresh(forceAcl:true, 外层 5s 上限) →
        // N4 法规库快照解析（复用实例/ETag，失败不阻断）→ pinForReview → 编排器
        await boundedEnsureFresh(ctx);
        await prepareLawBeforePin(ctx);
        const snapshot = await ctx.configService.pinForReview(reviewId);
        if (!snapshot || snapshot.reviewId !== reviewId || snapshot.userKey !== userKey) {
          throw new Error('无法保存配置快照，请稍后重试');
        }
        const meta = createReviewMeta({
          reviewId,
          sessionId,
          userKey,
          scopeKey,
          documentPath,
          input,
          snapshot,
          now: nowIsoOf(ctx),
        });
        await writeReviewMeta(dataDir, userKey, meta);
        await publishContractSessionTitle(ctx, sessionId, meta.document.fileName, publishedTitles);
        try {
          await runtime.appendSessionEntry(sessionId, 'contract_owner', {
            reviewId,
            sessionId,
            userKey,
            scopeKey,
          });
        } catch { /* meta 已记录 owner；session entry 失败不阻断 */ }
        const args: ContractReviewRunArgs = {
          reviewId,
          sessionId,
          userKey,
          scopeKey,
          documentPath,
          input,
          snapshot,
          resume: false,
          runId: handle.runId,
          isCancelled: () => handle.cancelled,
        };
        const background = Promise.resolve()
          .then(() => runtime.runReview(args))
          .catch((error) => handleRunError(ctx, runtime, { dataDir, userKey, reviewId, sessionId }, error));
        registry.attachPromise(handle, background);
        return { ok: true, reviewId, sessionId, resumed: false };
      } catch (error) {
        registry.release(handle);
        return failure('START_FAILED', safeErrorMessage(error, '开始审核失败，请稍后重试'));
      }
    } catch (error) {
      return failure('START_FAILED', safeErrorMessage(error, '开始审核失败，请稍后重试'));
    }
  });

  ipcMain.handle(CONTRACT_IPC_CHANNELS.getReview, async (_event, rawReq: unknown): Promise<ContractGetReviewResult> => {
    try {
      const req = isRecord(rawReq) ? rawReq as Partial<ContractGetReviewRequest> : null;
      if (!req || typeof req.sessionId !== 'string' || typeof req.reviewId !== 'string' || !isValidReviewId(req.reviewId)) {
        return failure('INVALID_REVIEW_ID', '无效的审核标识');
      }
      const w4 = requireW4Context(ctx);
      if (!w4) return failure('UNAVAILABLE', '合同审核服务尚未就绪');
      const { dataDir, runtime, userKey, scopeKey } = w4;
      const metaRead = await readReviewMeta(dataDir, userKey, req.reviewId);
      if (!metaRead.ok) return failure(metaRead.code === 'MISSING' ? 'REVIEW_NOT_FOUND' : 'REVIEW_INVALID', metaRead.message);
      const meta = metaRead.meta;
      if (meta.sessionId !== req.sessionId) return failure('FORBIDDEN', '无权访问该审核记录');
      if (meta.userKey !== userKey) return failure('FORBIDDEN', '无权访问该审核记录');
      if (meta.scopeKey && meta.scopeKey !== scopeKey) return failure('FORBIDDEN', '无权访问该审核记录');
      const owner = await resolveSessionOwner(ctx, req.sessionId);
      if (owner && owner.scopeKey !== scopeKey) return failure('FORBIDDEN', '无权访问该审核记录');
      // owner/meta 校验通过：为历史结果/文档预览恢复该 review 的文档授权（TTL 过期后仍可预览）。
      const reviewDocPath = (typeof meta.document?.path === 'string' && meta.document.path) || meta.documentPath;
      if (reviewDocPath) runtime.authorizeReviewDocument?.(meta.sessionId, reviewDocPath);

      const progress = await readProgress(dataDir, userKey, req.reviewId);
      const resultRead = await readResultPackage(dataDir, userKey, req.reviewId);
      let result: ReviewResultPackage | null = null;
      let resultState: ContractReviewResultState;
      let resultError: string | undefined;
      if (resultRead.ok) {
        result = resultRead.result;
        resultState = result.status === 'completed' ? 'completed' : result.status === 'partial' ? 'partial' : 'failed';
      } else if (resultRead.code === 'INVALID') {
        resultState = 'invalid';
        resultError = resultRead.message;
      } else {
        if (progress?.status === 'running' || meta.status === 'running') {
          resultState = 'running';
        } else if (progress?.status === 'cancelled' || meta.status === 'cancelled') {
          resultState = 'cancelled';
        } else if (progress?.status === 'failed' || meta.status === 'failed') {
          resultState = 'failed';
        } else {
          resultState = 'missing';
          if (progress?.status === 'completed' || progress?.status === 'partial') {
            resultError = '审查结果记录缺失，请重新审核';
          }
        }
      }

      let decisions: ReviewDecisionsFile | null = null;
      let decisionsRecovered = false;
      let summary: ReviewResultPackage['summary'] | null = null;
      const now = nowIsoOf(ctx);
      if (result) {
        const readDecisions = await readDecisionsFile(dataDir, userKey, req.reviewId, () => nowMsOf(ctx));
        decisionsRecovered = readDecisions.recovered;
        if (readDecisions.file) {
          const ensured = ensureDecisionsForItems(readDecisions.file, result.items, now);
          decisions = ensured.file;
          if (ensured.changed) await writeDecisionsFile(dataDir, userKey, req.reviewId, ensured.file).catch(() => undefined);
        } else {
          decisions = createDecisionsFile({ reviewId: req.reviewId, items: result.items, now });
          await writeDecisionsFile(dataDir, userKey, req.reviewId, decisions).catch(() => undefined);
        }
        summary = recomputeResultSummary(result, decisions?.decisions ?? null);
      } else {
        const readDecisions = await readDecisionsFile(dataDir, userKey, req.reviewId, () => nowMsOf(ctx));
        decisions = readDecisions.file;
        decisionsRecovered = readDecisions.recovered;
      }
      return {
        ok: true,
        reviewId: req.reviewId,
        meta,
        progress,
        result,
        resultState,
        ...(resultError ? { resultError } : {}),
        decisions,
        ...(decisionsRecovered ? { decisionsRecovered: true } : {}),
        summary,
      };
    } catch (error) {
      return failure('GET_FAILED', safeErrorMessage(error, '读取审核记录失败，请稍后重试'));
    }
  });

  ipcMain.handle(CONTRACT_IPC_CHANNELS.listReviews, async (_event, rawReq: unknown): Promise<ContractListReviewsResult> => {
    try {
      const req = isRecord(rawReq) ? rawReq as Partial<ContractListReviewsRequest> : {};
      const w4 = requireW4Context(ctx);
      if (!w4) return failure('UNAVAILABLE', '合同审核服务尚未就绪');
      const { dataDir, runtime, userKey, scopeKey } = w4;
      const reviewIds = await listReviewIds(dataDir, userKey);
      const reviews: ContractReviewListItem[] = [];
      for (const reviewId of reviewIds) {
        const metaRead = await readReviewMeta(dataDir, userKey, reviewId).catch(() => null);
        if (!metaRead?.ok) continue;
        const meta = metaRead.meta;
        if (meta.userKey !== userKey) continue;
        if (meta.scopeKey && meta.scopeKey !== scopeKey) continue;
        if (typeof req.sessionId === 'string' && req.sessionId && meta.sessionId !== req.sessionId) continue;
        const session = runtime.getSession(meta.sessionId);
        if (session && session.profileId !== 'contract-review') continue;
        const progress = await readProgress(dataDir, userKey, reviewId);
        const resultRead = await readResultPackage(dataDir, userKey, reviewId);
        let counts: { total: number; mustFix: number; negotiate: number; lowConfirm: number; needsLegal: number } | null = null;
        if (resultRead.ok) {
          const readDecisions = await readDecisionsFile(dataDir, userKey, reviewId, () => nowMsOf(ctx));
          const summary = recomputeResultSummary(resultRead.result, readDecisions.file?.decisions ?? null);
          counts = {
            total: summary.total,
            mustFix: summary.mustFix,
            negotiate: summary.negotiate,
            lowConfirm: summary.lowConfirm,
            needsLegal: summary.needsLegal,
          };
        }
        reviews.push({
          reviewId,
          sessionId: meta.sessionId,
          ...(meta.document?.fileName ? { fileName: meta.document.fileName } : {}),
          ...(meta.documentPath ? { documentPath: meta.documentPath } : {}),
          status: meta.status,
          ...(progress ? { progressStatus: progress.status } : {}),
          configVersion: meta.configVersion,
          configSource: meta.configSource,
          seedVersion: meta.seedVersion,
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          ...(counts ?? {}),
          ...(session ? {} : { sessionMissing: true }),
        });
      }
      reviews.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
      return { ok: true, reviews };
    } catch (error) {
      return failure('LIST_FAILED', safeErrorMessage(error, '读取最近审核列表失败，请稍后重试'));
    }
  });

  ipcMain.handle(CONTRACT_IPC_CHANNELS.saveDecision, async (_event, rawReq: unknown): Promise<ContractSaveDecisionResult> => {
    try {
      const req = isRecord(rawReq) ? rawReq as Partial<ContractSaveDecisionRequest> : null;
      if (!req
        || typeof req.sessionId !== 'string'
        || typeof req.reviewId !== 'string'
        || !isValidReviewId(req.reviewId)
        || typeof req.reviewPointId !== 'string'
        || typeof req.action !== 'string'
        || !VALID_DECISION_ACTIONS.has(req.action)) {
        return failure('INVALID_REQUEST', '复核操作无效');
      }
      const w4 = requireW4Context(ctx);
      if (!w4) return failure('UNAVAILABLE', '合同审核服务尚未就绪');
      const { dataDir, runtime, userKey, scopeKey } = w4;
      const metaRead = await readReviewMeta(dataDir, userKey, req.reviewId);
      if (!metaRead.ok) return failure(metaRead.code === 'MISSING' ? 'REVIEW_NOT_FOUND' : 'REVIEW_INVALID', metaRead.message);
      const meta = metaRead.meta;
      if (meta.sessionId !== req.sessionId || meta.userKey !== userKey) {
        return failure('FORBIDDEN', '无权修改该审核记录');
      }
      if (meta.scopeKey && meta.scopeKey !== scopeKey) return failure('FORBIDDEN', '无权修改该审核记录');
      const owner = await resolveSessionOwner(ctx, req.sessionId);
      if (owner && owner.scopeKey !== scopeKey) return failure('FORBIDDEN', '无权修改该审核记录');
      const resultRead = await readResultPackage(dataDir, userKey, req.reviewId);
      if (!resultRead.ok) {
        return failure(resultRead.code === 'MISSING' ? 'RESULT_MISSING' : 'RESULT_INVALID', resultRead.message);
      }
      const result = resultRead.result;
      const now = nowIsoOf(ctx);
      const readDecisions = await readDecisionsFile(dataDir, userKey, req.reviewId, () => nowMsOf(ctx));
      let current = readDecisions.file ?? createDecisionsFile({ reviewId: req.reviewId, items: result.items, now });
      const ensured = ensureDecisionsForItems(current, result.items, now);
      if (ensured.changed) current = ensured.file;

      const action: DecisionAction = {
        reviewPointId: req.reviewPointId,
        action: req.action as DecisionAction['action'],
        ...(req.needsLegal !== undefined ? { needsLegal: req.needsLegal } : {}),
        ...(req.finalText !== undefined ? { finalText: req.finalText } : {}),
        ...(req.note !== undefined ? { note: req.note } : {}),
      };
      let applied;
      try {
        applied = applyDecisionAction(current, result.items, action, now);
      } catch (error) {
        if (error instanceof DecisionError) return failure(error.code, error.message);
        throw error;
      }
      if (applied.changed) {
        await writeDecisionsFile(dataDir, userKey, req.reviewId, applied.file);
        try {
          await runtime.appendSessionEntry(req.sessionId, 'contract_decision', {
            reviewId: req.reviewId,
            reviewPointId: req.reviewPointId,
            action: req.action,
            decision: applied.decision,
            digest: decisionsDigest(applied.file.decisions),
            at: now,
          });
        } catch { /* best-effort */ }
      }
      return {
        ok: true,
        reviewId: req.reviewId,
        decisions: applied.file,
        decision: applied.decision,
        summary: recomputeResultSummary(result, applied.file.decisions),
        changed: applied.changed,
      };
    } catch (error) {
      return failure('DECISION_FAILED', safeErrorMessage(error, '保存复核决策失败，请稍后重试'));
    }
  });

  ipcMain.handle(CONTRACT_IPC_CHANNELS.cancelReview, async (_event, rawReq: unknown): Promise<ContractCancelReviewResult> => {
    try {
      const req = isRecord(rawReq) ? rawReq as Partial<ContractCancelReviewRequest> : null;
      if (!req || typeof req.sessionId !== 'string' || !req.sessionId.trim()) {
        return { ok: false, cancelled: false, error: { code: 'INVALID_REQUEST', message: '缺少会话标识' } };
      }
      const w4 = requireW4Context(ctx);
      if (!w4) return { ok: false, cancelled: false, error: { code: 'UNAVAILABLE', message: '合同审核服务尚未就绪' } };
      const { dataDir, runtime, userKey, scopeKey } = w4;
      const reviewId = typeof req.reviewId === 'string' && req.reviewId ? req.reviewId : undefined;
      if (reviewId !== undefined && !isValidReviewId(reviewId)) {
        return { ok: false, cancelled: false, error: { code: 'INVALID_REVIEW_ID', message: '无效的审核标识' } };
      }
      if (reviewId) {
        const metaRead = await readReviewMeta(dataDir, userKey, reviewId);
        if (!metaRead.ok) {
          return { ok: false, cancelled: false, error: { code: 'REVIEW_NOT_FOUND', message: metaRead.message } };
        }
        if (metaRead.meta.sessionId !== req.sessionId || metaRead.meta.userKey !== userKey) {
          return { ok: false, cancelled: false, error: { code: 'FORBIDDEN', message: '无权取消该审核' } };
        }
        if (metaRead.meta.scopeKey && metaRead.meta.scopeKey !== scopeKey) {
          return { ok: false, cancelled: false, error: { code: 'FORBIDDEN', message: '无权取消该审核' } };
        }
      }
      const activeCancelled = registry.cancel(req.sessionId, reviewId);
      if (activeCancelled) {
        try { await runtime.cancelSession(req.sessionId); } catch { /* abort best-effort */ }
        return { ok: true, cancelled: true };
      }
      if (reviewId) {
        const progress = await readProgress(dataDir, userKey, reviewId);
        if (progress && progress.status === 'running') {
          const now = nowIsoOf(ctx);
          const cancelled = markProgressStatus(progress, 'cancelled', now);
          await writeProgress(dataDir, userKey, reviewId, cancelled).catch(() => undefined);
          await updateReviewMeta(dataDir, userKey, reviewId, { status: 'cancelled' }, now).catch(() => null);
          notifyProgress(ctx, { reviewId, sessionId: req.sessionId, progress: cancelled });
          return { ok: true, cancelled: true };
        }
      }
      return { ok: true, cancelled: false };
    } catch (error) {
      return { ok: false, cancelled: false, error: { code: 'CANCEL_FAILED', message: safeErrorMessage(error, '取消审核失败，请稍后重试') } };
    }
  });
}

/**
 * 合同审核 IPC 总入口。W1 注册配置通道 + 打开平台设置；
 * W4 在此 Append preflight / review / decisions / cancel（不注册 contractResume / contractExport）。
 */
export function registerContractReviewIpc(ctx: ContractIpcContext): void {
  registerContractConfigIpc(ctx);
  registerContractExportIpc(ctx);
  const registry = ctx.contractRunRegistry ?? createContractRunRegistry();
  const publishedTitles = new Map<string, string>();
  registerContractPreflightIpc(ctx, publishedTitles);
  registerContractReviewFlowIpc(ctx, registry, publishedTitles);
}
