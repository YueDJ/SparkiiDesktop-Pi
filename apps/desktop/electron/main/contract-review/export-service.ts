/**
 * 合同审核导出服务（W5）：构建导出模型 → 文件名/路径围栏 → report.export 审批提案 →
 * 等待审批/执行结果 → 原子写 export-log.json。
 *
 * T3 硬约束：
 * - 导出/审批时始终从当前 session record 取 workspacePath（不读审核时缓存路径）；
 * - 提交时用 fence.admit + verifyTarget 校验目标在 `<current workspace>/output/contract-review/` 内；
 * - 审批执行前由 `verifyContractExportWorkspaceTarget` 再次核对当前 session workspace 与
 *   提案捕获的 canonical workspace 一致，不一致 fail closed（不写旧路径、不重建旧目录）。
 *
 * 不信任 renderer 传入路径/内容；不弹原生保存框；不把 base64/content 写入摘要/审计。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { connectorWriteProposal, safePresentationLine } from '@sparkii/agent-host';
import type {
  ConnectorActionExecutor,
  ConnectorExecutionStatePort,
  ConnectorExportAudit,
  MainAdmissionToken,
  Proposal,
  ProposalRequest,
  SecurityAction,
  TaskGrant,
} from '@sparkii/approval';
import { buildBusinessAction } from '../security/connector-action-executor.js';
import type { DocumentStructure } from '@sparkii/connectors';
import type {
  ReviewDecisionsFile,
  ReviewResultPackage,
} from '../../../shared/contract-review/domain.js';
import type {
  ContractExportKind,
  ContractExportRequest,
  ContractExportResult,
  PinnedConfigSnapshot,
} from '../../../shared/contract-review/types-config.js';
import {
  CONTRACT_EXPORT_REL_DIR,
  contractExportRelPath,
  validateExportFileName,
} from '../../../shared/contract-review/export/filename.js';
import { summarizeDecisions } from '../../../shared/contract-review/decisions.js';
import { assertSafeContractUserKey, contractUserDir } from './config-cache.js';
import type { WorkspaceFileFence } from '../security/workspace-file-service.js';
import { writeDocumentStructure } from './review-store.js';
import { buildContractExportDocx } from './export-docx.js';

export const REVIEW_ID_RE = /^rv_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const USER_KEY_RE = /^[0-9a-f]{16}$/;

export interface ContractReviewMeta {
  reviewId?: string;
  userKey?: string;
  sessionId?: string;
  document?: {
    fileName?: string;
    path?: string;
    kind?: string;
    sha256?: string;
    pageCount?: number;
    parserVersion?: string;
  };
  [key: string]: unknown;
}

export interface ContractExportSessionLike {
  id: string;
  profileId?: string;
  workspacePath: string;
}

export interface LoadedReviewBundle {
  meta: ContractReviewMeta;
  result: ReviewResultPackage;
  decisions: ReviewDecisionsFile | null;
  snapshot: PinnedConfigSnapshot | null;
  structure: DocumentStructure | null;
  decisionsDigest: string;
  resultDigest: string;
}

export interface ExportProposalRequest extends ProposalRequest {
  requestId: string;
}

export interface ExportDecision {
  approved: boolean;
  status: string;
  proposalId?: string;
  requestId?: string;
  result?: unknown;
}

export interface ExportProposeInput {
  sessionId: string;
  profileId: string;
  request: ExportProposalRequest;
  workspaceRoot: string;
  workspaceCanonicalRoot: string;
  targetPath: string;
  reviewId: string;
  kind: ContractExportKind;
  fileName: string;
}

export interface ContractExportProposeResult {
  decision: ExportDecision;
  proposal?: Proposal;
  action?: SecurityAction;
  grant?: TaskGrant;
  state?: ConnectorExecutionStatePort;
  assertOwner?: () => void;
  admission?: MainAdmissionToken;
  release?: () => Promise<void>;
}

export interface ContractExportServiceDeps {
  dataDir: string;
  /** 当前用户隔离键（W1 configService.getState().userKey）。 */
  resolveUserKey: () => string;
  readSession: (sessionId: string) => ContractExportSessionLike | undefined;
  fence: WorkspaceFileFence;
  /** 走现有审批门（Main 内 broker.route / report.export 提案）；测试可注入假门。 */
  propose: (input: ExportProposeInput) => Promise<ContractExportProposeResult>;
  connectorExecutor: ConnectorActionExecutor;
  audit: ConnectorExportAudit;
  bindSavePath: import('@sparkii/approval').ConnectorExportRequest['bindSavePath'];
  /** 成功/失败追加 session 自定义条目 `contract_export`（best-effort）。 */
  recordSessionEntry?: (sessionId: string, customType: string, data: Record<string, unknown>) => Promise<void> | void;
  /** 解析合同 DocumentStructure（修订/清洁版需要）；缺省尝试 review 目录 structure.json。 */
  loadStructure?: (meta: ContractReviewMeta) => Promise<DocumentStructure | null>;
  /** 可注入的 review 读取器（测试/兼容 W4 review-store）；缺省读文件。 */
  loadReview?: (args: {
    userKey: string;
    reviewId: string;
    sessionId: string;
    reviewDir: string;
  }) => Promise<Omit<LoadedReviewBundle, 'structure'> | null>;
  now?: () => Date;
}

export interface ExportFailureResult {
  ok: false;
  error: { code: string; message: string; retryable: boolean };
}

type ExportLogEntry = Record<string, unknown>;

function errorResult(
  code: string,
  message: string,
  retryable: boolean,
  kind?: ContractExportKind,
): ContractExportResult {
  return { ok: false, ...(kind ? { kind } : {}), error: { code, message, retryable } };
}

export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, val]) => [key, sort(val)]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function computeDecisionsDigest(decisions: ReviewDecisionsFile | null): string {
  if (!decisions) return sha256Hex('null');
  if (typeof decisions.digest === 'string' && decisions.digest.trim()) return decisions.digest;
  return sha256Hex(canonicalJson(decisions.decisions ?? {}));
}

export function reviewDirPath(dataDir: string, userKey: string, reviewId: string): string {
  assertSafeContractUserKey(userKey);
  if (typeof reviewId !== 'string' || !REVIEW_ID_RE.test(reviewId)) {
    throw new Error('无效的审核标识');
  }
  const reviewsRoot = resolve(contractUserDir(dataDir, userKey), 'reviews');
  const dir = resolve(reviewsRoot, reviewId);
  if (dir !== reviewsRoot && !dir.startsWith(reviewsRoot + sep)) {
    throw new Error('审核记录路径越界');
  }
  return dir;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateResultPackage(value: unknown): value is ReviewResultPackage {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== 2) return false;
  if (typeof value.reviewId !== 'string' || typeof value.sessionId !== 'string') return false;
  if (!Array.isArray(value.items)) return false;
  if (!isRecord(value.summary) || !isRecord(value.input) || !isRecord(value.document)) return false;
  return true;
}

function asDecisionsFile(value: unknown): ReviewDecisionsFile | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== 1) return null;
  if (!isRecord(value.decisions)) return null;
  return value as unknown as ReviewDecisionsFile;
}

export function normalizeComparablePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function sameComparablePath(a: string, b: string): boolean {
  return normalizeComparablePath(a) === normalizeComparablePath(b);
}

interface LoadedFromDisk {
  bundle: Omit<LoadedReviewBundle, 'structure'>;
  meta: ContractReviewMeta;
}

async function readJsonFile(file: string): Promise<unknown | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ExportFailure('REVIEW_DATA_INVALID', '审核记录数据损坏，请重新审核', false);
  }
}

class ExportFailure extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ExportFailure';
  }
}

async function defaultLoadReview(
  deps: ContractExportServiceDeps,
  args: { userKey: string; reviewId: string; sessionId: string; reviewDir: string },
): Promise<LoadedFromDisk | null> {
  const metaRaw = await readJsonFile(join(args.reviewDir, 'meta.json'));
  if (metaRaw === null) return null;
  if (!isRecord(metaRaw)) throw new ExportFailure('REVIEW_DATA_INVALID', '审核记录数据损坏，请重新审核', false);
  const meta = metaRaw as ContractReviewMeta;

  const resultRaw = await readJsonFile(join(args.reviewDir, 'result.json'));
  if (resultRaw === null) throw new ExportFailure('REVIEW_DATA_INVALID', '审核结果文件缺失，请重新审核', false);
  if (!validateResultPackage(resultRaw)) {
    throw new ExportFailure('REVIEW_DATA_INVALID', '审核结果数据损坏，请重新审核', false);
  }
  const result = resultRaw;

  let decisions: ReviewDecisionsFile | null = null;
  const decisionsRaw = await readJsonFile(join(args.reviewDir, 'decisions.json')).catch(() => null);
  if (decisionsRaw !== null) decisions = asDecisionsFile(decisionsRaw);

  let snapshot: PinnedConfigSnapshot | null = null;
  const snapshotRaw = await readJsonFile(join(args.reviewDir, 'config-snapshot.json')).catch(() => null);
  if (isRecord(snapshotRaw)) snapshot = snapshotRaw as unknown as PinnedConfigSnapshot;

  const decisionsDigest = computeDecisionsDigest(decisions);
  const resultDigest = sha256Hex(canonicalJson(result));
  return {
    meta,
    bundle: { meta, result, decisions, snapshot, decisionsDigest, resultDigest },
  };
}

interface LoadedStructure {
  structure: DocumentStructure;
  source: 'stored' | 'rebuilt';
}

function normalizeStructure(raw: unknown, label: string): DocumentStructure {
  if (
    !isRecord(raw)
    || !Array.isArray(raw.blocks)
    || typeof raw.text !== 'string'
    || (raw.tables !== undefined && !Array.isArray(raw.tables))
  ) {
    throw new ExportFailure('STRUCTURE_INVALID', `${label}损坏，请重新审核后再导出`, false);
  }
  const allowedKinds = new Set(['heading', 'paragraph', 'table', 'listItem', 'pageBreak']);
  for (const block of raw.blocks) {
    if (
      !isRecord(block)
      || typeof block.id !== 'string'
      || typeof block.kind !== 'string'
      || !allowedKinds.has(block.kind)
      || typeof block.text !== 'string'
      || typeof block.charStart !== 'number'
      || typeof block.charEnd !== 'number'
    ) {
      throw new ExportFailure('STRUCTURE_INVALID', `${label}损坏，请重新审核后再导出`, false);
    }
  }
  if (Array.isArray(raw.tables)) {
    for (const table of raw.tables) {
      if (!isRecord(table) || !Array.isArray(table.rows)) {
        throw new ExportFailure('STRUCTURE_INVALID', `${label}损坏，请重新审核后再导出`, false);
      }
      for (const row of table.rows) {
        if (!isRecord(row) || !Array.isArray(row.cells)) {
          throw new ExportFailure('STRUCTURE_INVALID', `${label}损坏，请重新审核后再导出`, false);
        }
        for (const cell of row.cells) {
          if (
            !isRecord(cell)
            || typeof cell.colIndex !== 'number'
            || typeof cell.text !== 'string'
            || typeof cell.charStart !== 'number'
            || typeof cell.charEnd !== 'number'
          ) {
            throw new ExportFailure('STRUCTURE_INVALID', `${label}损坏，请重新审核后再导出`, false);
          }
        }
      }
    }
  }
  const parserVersion = typeof raw.parserVersion === 'string' && raw.parserVersion.trim()
    ? raw.parserVersion
    : 'unknown';
  return { ...(raw as unknown as DocumentStructure), parserVersion };
}

function assertStructureMatchesMeta(
  structure: DocumentStructure,
  meta: ContractReviewMeta,
  storedTextSha?: string,
  fallbackSha?: string,
): void {
  const actual = sha256Hex(structure.text);
  if (storedTextSha && storedTextSha !== actual) {
    throw new ExportFailure('STRUCTURE_INVALID', '合同结构记录校验失败，请重新审核后再导出', false);
  }
  const metaSha = typeof meta?.document?.sha256 === 'string' ? meta.document.sha256.trim() : '';
  const resultSha = typeof fallbackSha === 'string' ? fallbackSha.trim() : '';
  for (const expected of [metaSha, resultSha]) {
    if (expected && expected !== actual) {
      throw new ExportFailure('STRUCTURE_MISMATCH', '合同结构记录与审核时的原文不一致，请重新审核后再导出', false);
    }
  }
}

function assertStructureHasContractBody(structure: DocumentStructure): void {
  if (!structure || !Array.isArray(structure.blocks) || structure.blocks.length === 0 || !structure.text.trim()) {
    throw new ExportFailure('STRUCTURE_EMPTY', '合同正文结构为空，无法导出修订版/清洁版，请重新审核后再试', true);
  }
}

/**
 * 结构单一真相：只读 reviewDir/structure.json，并校验与 meta.document.sha256 一致。
 * 历史记录缺 structure.json 时才走注入的审核同链路重建（executeDocumentRead/OCR），
 * 重建结果必须非空、校验一致、原子写回 structure.json 并标记 source=rebuilt。
 * 绝不再让导出层用另一套 pdfjs 原生解析重解析扫描 PDF。
 */
async function loadStructureFor(
  deps: ContractExportServiceDeps,
  args: {
    userKey: string;
    reviewId: string;
    reviewDir: string;
    meta: ContractReviewMeta;
    expectedSha?: string;
  },
): Promise<LoadedStructure> {
  const file = join(args.reviewDir, 'structure.json');
  let rawText: string | null = null;
  try {
    rawText = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code && code !== 'ENOENT') {
      throw new ExportFailure('STRUCTURE_UNAVAILABLE', '合同结构记录无法读取，请重新审核后再导出', true);
    }
  }
  if (rawText !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      throw new ExportFailure('STRUCTURE_INVALID', '合同结构记录损坏，请重新审核后再导出', false);
    }
    const structure = normalizeStructure(parsed, '合同结构记录');
    assertStructureHasContractBody(structure);
    const storedTextSha = isRecord(parsed) && typeof parsed.textSha256 === 'string' ? parsed.textSha256 : undefined;
    assertStructureMatchesMeta(structure, args.meta, storedTextSha, args.expectedSha);
    return { structure, source: 'stored' };
  }
  if (!deps.loadStructure) {
    throw new ExportFailure('STRUCTURE_UNAVAILABLE', '合同结构缺失，请重新审核后再导出', true);
  }
  let rebuilt: DocumentStructure | null;
  try {
    rebuilt = await deps.loadStructure(args.meta);
  } catch (error) {
    if (error instanceof ExportFailure) throw error;
    const message = error instanceof Error && error.message.trim() ? error.message.trim() : '';
    throw new ExportFailure(
      'STRUCTURE_UNAVAILABLE',
      message ? `合同结构缺失且重建失败：${message}` : '合同结构缺失且重建失败，请重新审核后再导出',
      true,
    );
  }
  if (!rebuilt) {
    throw new ExportFailure('STRUCTURE_UNAVAILABLE', '合同结构缺失且重建结果为空，请重新审核后再导出', true);
  }
  const structure = normalizeStructure(rebuilt, '重建的合同结构');
  // 先校验非空/一致性再写盘：空的 OCR/重建结果绝不能先落 structure.json 毒化后续导出。
  assertStructureHasContractBody(structure);
  assertStructureMatchesMeta(structure, args.meta, undefined, args.expectedSha);
  try {
    await writeDocumentStructure(deps.dataDir, args.userKey, args.reviewId, structure, { source: 'rebuilt' });
  } catch {
    throw new ExportFailure('STRUCTURE_UNAVAILABLE', '合同结构重建后无法保存，请检查磁盘空间后重试', true);
  }
  return { structure, source: 'rebuilt' };
}

export function buildExportPresentation(input: {
  result: ReviewResultPackage;
  kind: ContractExportKind;
  fileName: string;
  decisions: ReviewDecisionsFile | null;
}): { summary: string; details: string[] } {
  const kindLabel = input.kind === 'opinion' ? '审查意见书' : input.kind === 'revised' ? '修订版' : '清洁版';
  const contractName = input.result.document.fileName || '合同';
  const counts = input.result.summary;
  const decisionSummary = summarizeDecisions(
    input.result.items,
    input.decisions?.decisions ?? null,
  );
  const decisionNeedsLegal = decisionSummary.needsLegal;
  const summary = `导出${kindLabel}：${contractName} → ${input.fileName}（必改 ${counts.mustFix} / 建议争取 ${counts.negotiate} / 需确认 ${counts.lowConfirm} / 需法务 ${decisionNeedsLegal} / 已采纳 ${decisionSummary.accepted}）`;
  const details = [
    `导出位置：当前工作区 ${CONTRACT_EXPORT_REL_DIR}/${input.fileName}`,
    `发现总数：${counts.total}；必改 ${counts.mustFix}；建议争取 ${counts.negotiate}；需确认 ${counts.lowConfirm}；需法务确认 ${decisionNeedsLegal}；已采纳 ${decisionSummary.accepted}`,
    ...(input.kind !== 'opinion'
      ? [`${kindLabel}始终包含完整原合同正文${decisionSummary.accepted === 0 ? '（当前已采纳 0 条：仅原文）' : ''}；无法定位或重叠的已采纳/需法务项列入文末「未自动应用的建议」。`]
      : []),
    '此操作将写入本地工作区文件，需要你的审批。',
  ];
  return { summary, details };
}

async function writeExportLogEntry(reviewDir: string, reviewId: string, entry: ExportLogEntry): Promise<void> {
  const file = join(reviewDir, 'export-log.json');
  let existing: { schemaVersion: 1; reviewId: string; entries: ExportLogEntry[] } = {
    schemaVersion: 1,
    reviewId,
    entries: [],
  };
  try {
    const text = await readFile(file, 'utf8');
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed) && Array.isArray(parsed.entries)) {
      existing = {
        schemaVersion: 1,
        reviewId: typeof parsed.reviewId === 'string' ? parsed.reviewId : reviewId,
        entries: parsed.entries as ExportLogEntry[],
      };
    }
  } catch {
    // 不存在或损坏时重新建立导出日志（不阻塞导出结果）。
  }
  existing.entries.push(entry);
  await mkdir(reviewDir, { recursive: true });
  const temp = join(reviewDir, `.export-log.json.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(temp, JSON.stringify(existing, null, 2), 'utf8');
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function verifyContractExportWorkspaceTarget(input: {
  payload: unknown;
  currentWorkspacePath: string | undefined;
  fence: WorkspaceFileFence;
}): Promise<{ ok: true; targetPath: string } | { ok: false; code: string; message: string }> {
  const payload = isRecord(input.payload) ? input.payload : {};
  const contractReview = payload.contractReview;
  if (!isRecord(contractReview)) {
    // 非合同导出：不改变旧 report.export 行为。
    const path = typeof payload.path === 'string' ? payload.path : '';
    return path
      ? { ok: true, targetPath: path }
      : { ok: false, code: 'EXPORT_TARGET_INVALID', message: '导出目标缺失' };
  }
  const fileName = typeof contractReview.fileName === 'string' ? contractReview.fileName : '';
  const kind = contractReview.kind;
  const check = validateExportFileName(fileName);
  if (!check.ok) return { ok: false, code: 'EXPORT_TARGET_INVALID', message: check.message };
  if (kind !== 'opinion' && kind !== 'revised' && kind !== 'clean') {
    return { ok: false, code: 'EXPORT_TARGET_INVALID', message: '导出类型无效' };
  }
  const expectedRel = contractExportRelPath(check.fileName);
  if (contractReview.targetRelPath !== expectedRel) {
    return { ok: false, code: 'EXPORT_TARGET_INVALID', message: '导出目标路径无效' };
  }
  const capturedCanonical = typeof contractReview.workspaceCanonicalRoot === 'string'
    ? contractReview.workspaceCanonicalRoot
    : '';
  const capturedRoot = typeof contractReview.workspaceRoot === 'string'
    ? contractReview.workspaceRoot
    : '';
  if (!capturedCanonical || !capturedRoot) {
    return { ok: false, code: 'EXPORT_TARGET_INVALID', message: '导出工作区信息缺失' };
  }
  if (!input.currentWorkspacePath || !String(input.currentWorkspacePath).trim()) {
    return { ok: false, code: 'EXPORT_WORKSPACE_CHANGED', message: '工作区已变更，请重新导出' };
  }
  const admitted = await input.fence.admit(String(input.currentWorkspacePath), undefined);
  if (!admitted.ok) {
    return { ok: false, code: 'EXPORT_WORKSPACE_CHANGED', message: '工作区已变更，请重新导出' };
  }
  if (
    !sameComparablePath(admitted.ctx.canonicalRoot, capturedCanonical)
    || !sameComparablePath(admitted.ctx.workspaceRoot, capturedRoot)
  ) {
    return { ok: false, code: 'EXPORT_WORKSPACE_CHANGED', message: '工作区已变更，请重新导出' };
  }
  const verified = await input.fence.verifyTarget(admitted.ctx, expectedRel, true);
  if (!verified.ok) {
    return { ok: false, code: 'EXPORT_TARGET_INVALID', message: `导出路径被拒绝：${verified.reason}` };
  }
  const payloadPath = typeof payload.path === 'string' ? payload.path : '';
  if (!payloadPath || !sameComparablePath(resolve(payloadPath), resolve(verified.target))) {
    return { ok: false, code: 'EXPORT_TARGET_INVALID', message: '导出目标已被篡改，请重新导出' };
  }
  return { ok: true, targetPath: verified.target };
}

export class ContractExportService {
  private readonly pending = new Map<string, Promise<ContractExportResult>>();

  constructor(private readonly deps: ContractExportServiceDeps) {}

  export(request: ContractExportRequest): Promise<ContractExportResult> {
    const kind = request && typeof request === 'object' ? request.kind : undefined;
    if (kind !== 'opinion' && kind !== 'revised' && kind !== 'clean') {
      return Promise.resolve(errorResult('INVALID_EXPORT_KIND', '导出类型无效', false));
    }
    const fileNameCheck = validateExportFileName(request?.fileName);
    if (!fileNameCheck.ok) {
      return Promise.resolve(errorResult(fileNameCheck.code, fileNameCheck.message, false, kind));
    }
    const reviewId = typeof request?.reviewId === 'string' ? request.reviewId : '';
    if (!REVIEW_ID_RE.test(reviewId)) {
      return Promise.resolve(errorResult('INVALID_REVIEW_ID', '审核标识无效', false, kind));
    }
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : '';
    if (!sessionId) {
      return Promise.resolve(errorResult('INVALID_SESSION', '会话信息缺失，无法导出', false, kind));
    }
    const key = `${sessionId}:${reviewId}:${kind}`;
    const existing = this.pending.get(key);
    if (existing) return existing;
    const task = this.runExport({
      sessionId,
      reviewId,
      kind,
      fileName: fileNameCheck.fileName,
    }).finally(() => {
      if (this.pending.get(key) === task) this.pending.delete(key);
    });
    this.pending.set(key, task);
    return task;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private async recordSession(sessionId: string, entry: ExportLogEntry): Promise<void> {
    if (!this.deps.recordSessionEntry) return;
    try {
      await this.deps.recordSessionEntry(sessionId, 'contract_export', entry);
    } catch {
      // session 条目追加失败不影响导出结果；export-log.json 已记录。
    }
  }

  private async writeLog(reviewDir: string, reviewId: string, entry: ExportLogEntry, sessionId: string): Promise<void> {
    try {
      await writeExportLogEntry(reviewDir, reviewId, entry);
    } catch {
      // 日志写失败不把成功导出变成失败；仍通知 session best-effort。
    }
    await this.recordSession(sessionId, entry);
  }

  private async runExport(args: {
    sessionId: string;
    reviewId: string;
    kind: ContractExportKind;
    fileName: string;
  }): Promise<ContractExportResult> {
    const { sessionId, reviewId, kind, fileName } = args;
    const now = this.now();
    let userKey = '';
    try {
      userKey = String(this.deps.resolveUserKey() ?? '');
    } catch {
      return errorResult('REVIEW_FORBIDDEN', '当前用户信息无效，无法导出', false, kind);
    }
    if (!USER_KEY_RE.test(userKey)) {
      return errorResult('REVIEW_FORBIDDEN', '当前用户信息无效，无法导出', false, kind);
    }
    const session = this.deps.readSession(sessionId);
    if (!session || !String(session.workspacePath ?? '').trim()) {
      return errorResult('SESSION_NOT_FOUND', '会话不存在或工作区缺失，无法导出', false, kind);
    }
    let reviewDir: string;
    try {
      reviewDir = reviewDirPath(this.deps.dataDir, userKey, reviewId);
    } catch {
      return errorResult('REVIEW_FORBIDDEN', '审核记录路径无效', false, kind);
    }

    let loaded: LoadedReviewBundle | null = null;
    let structure: DocumentStructure | null = null;
    let structureSource: 'stored' | 'rebuilt' | undefined;
    try {
      let base: Omit<LoadedReviewBundle, 'structure'> | null = null;
      if (this.deps.loadReview) {
        base = await this.deps.loadReview({ userKey, reviewId, sessionId, reviewDir });
        if (base) {
          base = {
            ...base,
            decisionsDigest: base.decisionsDigest || computeDecisionsDigest(base.decisions),
            resultDigest: base.resultDigest || sha256Hex(canonicalJson(base.result)),
          };
        }
      } else {
        const disk = await defaultLoadReview(this.deps, { userKey, reviewId, sessionId, reviewDir });
        base = disk?.bundle ?? null;
      }
      if (base) {
        // 归属校验必须在任何结构加载/重建/写盘副作用之前。
        if (base.meta.sessionId !== sessionId || base.meta.userKey !== userKey) {
          return errorResult('REVIEW_FORBIDDEN', '无权导出该审核记录', false, kind);
        }
        if (base.result.sessionId !== sessionId || base.result.reviewId !== reviewId) {
          return errorResult('REVIEW_FORBIDDEN', '审核记录与会话不匹配', false, kind);
        }
        // 意见书不需要合同结构，也不允许借导出触发结构重解析。
        if (kind === 'revised' || kind === 'clean') {
          const resultShaRaw = (base.result.document as { sha256?: unknown } | undefined)?.sha256;
          const expectedSha = typeof resultShaRaw === 'string' ? resultShaRaw : undefined;
          const loadedStructure = await loadStructureFor(this.deps, {
            userKey,
            reviewId,
            reviewDir,
            meta: base.meta,
            ...(expectedSha ? { expectedSha } : {}),
          });
          structure = loadedStructure.structure;
          structureSource = loadedStructure.source;
          assertStructureHasContractBody(structure);
        }
        loaded = { ...base, structure };
      }
    } catch (error) {
      if (error instanceof ExportFailure) {
        return errorResult(error.code, error.message, error.retryable, kind);
      }
      return errorResult('REVIEW_DATA_INVALID', '审核记录数据损坏，请重新审核', false, kind);
    }
    if (!loaded) {
      return errorResult('REVIEW_NOT_FOUND', '未找到审核记录，请重新审核', false, kind);
    }
    if ((kind === 'revised' || kind === 'clean') && !loaded.structure) {
      return errorResult('STRUCTURE_UNAVAILABLE', '合同结构缺失，请重新审核后再导出', true, kind);
    }

    // 先生成字节（审批期间 decisions 变化不影响已生成内容）。
    let docxBuffer: Buffer;
    let warnings: string[];
    try {
      const built = await buildContractExportDocx(kind, {
        result: loaded.result,
        decisions: loaded.decisions,
        snapshot: loaded.snapshot,
        structure: loaded.structure,
        exportedAt: now.toISOString(),
        timestamp: now.toISOString(),
      });
      docxBuffer = built.buffer;
      warnings = built.warnings;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message === 'DOCUMENT_STRUCTURE_EMPTY') {
        return errorResult('STRUCTURE_EMPTY', '合同正文结构为空，无法导出修订版/清洁版，请重新审核后再试', true, kind);
      }
      if (message === 'DOCUMENT_STRUCTURE_UNAVAILABLE') {
        return errorResult('STRUCTURE_UNAVAILABLE', '合同结构缺失，请重新审核后再导出', true, kind);
      }
      return errorResult('EXPORT_GENERATION_FAILED', '生成导出文档失败，请稍后重试', true, kind);
    }

    // T3：始终按当前 session record 的工作区解析目标，且根目录必须真实存在。
    const currentWorkspace = String(session.workspacePath ?? '').trim();
    let rootInfo;
    try {
      rootInfo = await stat(currentWorkspace);
    } catch {
      return errorResult('WORKSPACE_MISSING', '当前会话工作区不存在，请重新发起审核后重试', true, kind);
    }
    if (!rootInfo.isDirectory()) {
      return errorResult('WORKSPACE_MISSING', '当前会话工作区不可用，请重新发起审核后重试', true, kind);
    }
    const admitted = await this.deps.fence.admit(currentWorkspace, session.profileId);
    if (!admitted.ok) {
      return errorResult('EXPORT_PATH_DENIED', `导出目录不可用：${admitted.reason}`, false, kind);
    }
    const rel = contractExportRelPath(fileName);
    const verified = await this.deps.fence.verifyTarget(admitted.ctx, rel, true);
    if (!verified.ok) {
      return errorResult('EXPORT_PATH_DENIED', `导出路径被拒绝：${verified.reason}`, false, kind);
    }
    const targetPath = verified.target;
    if (!sameComparablePath(targetPath, resolve(admitted.ctx.canonicalRoot, rel))) {
      return errorResult('EXPORT_PATH_DENIED', '导出路径不在当前工作区固定导出目录内', false, kind);
    }
    const normalizedTarget = normalizeComparablePath(targetPath);
    const normalizedExportPrefix = `${normalizeComparablePath(admitted.ctx.canonicalRoot)}/${CONTRACT_EXPORT_REL_DIR.toLowerCase()}/`;
    if (!normalizedTarget.startsWith(normalizedExportPrefix)) {
      return errorResult('EXPORT_PATH_DENIED', '导出路径不在当前工作区固定导出目录内', false, kind);
    }

    const presentation = buildExportPresentation({
      result: loaded.result,
      kind,
      fileName,
      decisions: loaded.decisions,
    });
    // N3：审批 payload 与 presentation / 列表 / UI 同口径（按 decisions 重算 needsLegal 等四计数）。
    const decisionSummary = summarizeDecisions(loaded.result.items, loaded.decisions?.decisions ?? null);
    const contractReviewPayload = {
      reviewId,
      sessionId,
      kind,
      fileName,
      targetRelPath: rel,
      contractName: loaded.result.document.fileName,
      workspaceRoot: admitted.ctx.workspaceRoot,
      workspaceCanonicalRoot: admitted.ctx.canonicalRoot,
      decisionsDigest: loaded.decisionsDigest,
      resultDigest: loaded.resultDigest,
      counts: {
        total: decisionSummary.total,
        mustFix: decisionSummary.mustFix,
        negotiate: decisionSummary.negotiate,
        lowConfirm: decisionSummary.lowConfirm,
        needsLegal: decisionSummary.needsLegal,
      },
    };
    const proposalArgs = {
      title: `合同审查意见书-${loaded.result.document.fileName}`,
      format: 'docx',
      path: targetPath,
      content: docxBuffer.toString('base64'),
      contractReview: contractReviewPayload,
    };
    const safeSummary = safePresentationLine(presentation.summary, 240) ?? '合同导出';
    const safeDetails = presentation.details
      .map((line) => safePresentationLine(line, 300))
      .filter((line): line is string => Boolean(line));
    const safePresentation = { summary: safeSummary, details: safeDetails.length > 0 ? safeDetails : [safeSummary] };
    const proposalRequest = connectorWriteProposal('report.export', proposalArgs, {
      requestId: randomUUID(),
      risk: 'write',
      presentation: safePresentation,
      memoryEligible: null,
      auditMode: 'business-proposal',
    }) as ExportProposalRequest;

    let ctx: ContractExportProposeResult;
    try {
      ctx = await this.deps.propose({
        sessionId,
        profileId: session.profileId ?? 'contract-review',
        request: proposalRequest,
        workspaceRoot: admitted.ctx.workspaceRoot,
        workspaceCanonicalRoot: admitted.ctx.canonicalRoot,
        targetPath,
        reviewId,
        kind,
        fileName,
      });
    } catch {
      const entry: ExportLogEntry = {
        kind,
        fileName,
        targetPath,
        proposalId: proposalRequest.requestId,
        at: this.now().toISOString(),
        status: 'failed',
        errorCode: 'EXPORT_FAILED',
        errorMessage: '导出失败，请稍后重试',
        resultDigest: loaded.resultDigest,
        decisionsDigest: loaded.decisionsDigest,
      };
      await this.writeLog(reviewDir, reviewId, entry, sessionId);
      return errorResult('EXPORT_FAILED', '导出失败，请稍后重试', true, kind);
    }

    if (!ctx?.decision?.approved) {
      const status = ctx?.decision?.status;
      let code = status === 'expired' ? 'EXPORT_APPROVAL_EXPIRED' : status === 'denied' ? 'EXPORT_DENIED' : status === 'failed' ? 'EXPORT_WRITE_FAILED' : 'EXPORT_NOT_APPROVED';
      let message = status === 'expired' ? '审批已过期，请重试（如审批已过期，会再次提示）'
        : status === 'denied' ? '已取消导出（审批未通过），请重试'
        : status === 'failed' ? '导出文件写入失败，请检查工作区是否可写后重试'
        : '导出未获批准，请重试（重试会再次请求审批）';
      let logStatus = status === 'expired' ? 'expired' : status === 'denied' ? 'denied' : 'failed';
      if (status === 'failed') {
        let workspaceChanged = false;
        try {
          const current = this.deps.readSession(sessionId);
          const currentCheck = await verifyContractExportWorkspaceTarget({ payload: proposalArgs, currentWorkspacePath: current?.workspacePath, fence: this.deps.fence });
          workspaceChanged = !currentCheck.ok && currentCheck.code === 'EXPORT_WORKSPACE_CHANGED';
        } catch { workspaceChanged = false; }
        if (workspaceChanged) {
          code = 'EXPORT_WORKSPACE_CHANGED'; message = '工作区已变更，请重新导出'; logStatus = 'failed';
        }
      }
      await this.writeLog(reviewDir, reviewId, { kind, fileName, targetPath, proposalId: proposalRequest.requestId, at: this.now().toISOString(), status: logStatus, errorCode: code, errorMessage: message, resultDigest: loaded.resultDigest, decisionsDigest: loaded.decisionsDigest }, sessionId);
      return errorResult(code, message, true, kind);
    }
    const { proposal, action, grant, state, assertOwner, admission, release } = ctx;
    if (!proposal || !grant || !state || !assertOwner || !admission || !release) {
      try { await release?.(); } catch { /* best effort */ }
      return errorResult('EXPORT_FAILED', '导出失败（TASK_REVOKED），请稍后重试', true, kind);
    }
    try {
      const result = await this.deps.connectorExecutor.executeApprovedExport({
        proposal, action: action ?? buildBusinessAction(proposal, grant), grant, admission,
        auditMode: 'business-proposal', audit: this.deps.audit, state, assertOwner, bindSavePath: this.deps.bindSavePath,
      });
      if (!result.ok) {
        let mapped: { code: string; retryable: boolean };
        if (result.error.code === 'EXPORT_PATH_CANCELED' || result.error.code === 'EXPORT_HIGH_RISK_DENIED' || result.error.code === 'EXPORT_OVERWRITE_CANCELLED') {
          mapped = { code: 'EXPORT_DENIED', retryable: true };
        } else if (result.error.code === 'TARGET_DENIED' || result.error.code === 'TARGET_CHANGED') {
          let workspaceChanged = false;
          try {
            const current = this.deps.readSession(sessionId);
            const currentCheck = await verifyContractExportWorkspaceTarget({ payload: proposalArgs, currentWorkspacePath: current?.workspacePath, fence: this.deps.fence });
            workspaceChanged = !currentCheck.ok && currentCheck.code === 'EXPORT_WORKSPACE_CHANGED';
          } catch { workspaceChanged = false; }
          mapped = { code: workspaceChanged ? 'EXPORT_WORKSPACE_CHANGED' : 'EXPORT_TARGET_INVALID', retryable: false };
        } else if (result.error.code === 'BACKUP_FAILED' || result.error.code === 'ATOMIC_WRITE_FAILED' || result.error.code === 'IO_FAILED') {
          mapped = { code: 'EXPORT_WRITE_FAILED', retryable: true };
        } else {
          mapped = { code: 'EXPORT_FAILED', retryable: true };
        }
        const humanMessage = mapped.code === 'EXPORT_DENIED' ? '已取消导出（审批未通过），请重试'
          : mapped.code === 'EXPORT_WORKSPACE_CHANGED' ? '工作区已变更，请重新导出'
          : mapped.code === 'EXPORT_WRITE_FAILED' ? '导出文件写入失败，请检查工作区是否可写后重试'
          : mapped.code === 'EXPORT_TARGET_INVALID' ? '导出目标无效，请重新导出'
          : '导出失败，请稍后重试';
        await this.writeLog(reviewDir, reviewId, { kind, fileName, targetPath, proposalId: result.canonicalProposalId ?? proposalRequest.requestId, at: this.now().toISOString(), status: mapped.code === 'EXPORT_DENIED' ? 'denied' : 'failed', errorCode: mapped.code, errorMessage: humanMessage, resultDigest: loaded.resultDigest, decisionsDigest: loaded.decisionsDigest }, sessionId);
        return errorResult(mapped.code, humanMessage, mapped.retryable, kind);
      }
      const written = await stat(result.path);
      if (!written.isFile() || written.size !== docxBuffer.length) {
        await this.writeLog(reviewDir, reviewId, { kind, fileName, targetPath, proposalId: result.canonicalProposalId, at: this.now().toISOString(), status: 'failed', errorCode: 'EXPORT_WRITE_FAILED', errorMessage: '写入文件校验失败', resultDigest: loaded.resultDigest, decisionsDigest: loaded.decisionsDigest }, sessionId);
        return errorResult('EXPORT_WRITE_FAILED', '导出文件写入失败，请检查工作区是否可写后重试', true, kind);
      }
      const digest = sha256Hex(docxBuffer);
      await this.writeLog(reviewDir, reviewId, { kind, fileName, targetPath: result.path, proposalId: result.canonicalProposalId, approvedAt: this.now().toISOString(), at: this.now().toISOString(), size: written.size, sha256: digest, resultDigest: loaded.resultDigest, decisionsDigest: loaded.decisionsDigest, ...(structureSource ? { structureSource } : {}), ...(structureSource === 'rebuilt' ? { structureRebuilt: true } : {}), ...(structure ? { structureParserVersion: structure.parserVersion } : {}), status: 'succeeded', ...(warnings.length ? { warnings } : {}) }, sessionId);
      return { ok: true, kind, fileName, targetPath: result.path, ...(warnings.length ? { warnings } : {}) };
    } finally {
      await release?.();
    }
  }
}
