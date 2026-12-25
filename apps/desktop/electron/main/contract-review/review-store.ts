/**
 * 审核记录/结果/决策/进度持久化（B13/B14/T4；spec §4.10）。
 *
 * 路径：<dataDir>/contract-review/users/<userKey>/reviews/<reviewId>/
 *   meta.json / config-snapshot.json / effective-rules.json / engine.json /
 *   result.json / decisions.json / progress.json / partial/groups/<groupId>.json
 *
 * - reviewId 严格正则（rv_<uuid v4 小写>）；
 * - 路径 path.resolve 围栏 + 拒绝符号链接；
 * - 所有 JSON 先写 .tmp 再 rename 原子替换；
 * - result.json 损坏 → 人类可读错误；decisions.json 损坏 → 隔离 .corrupt-* 后按默认继续；
 * - 只按 userKey 目录读写（不跨用户扫描；scanReviewOwners 仅用于 R6 会话归属过滤，不返回内容）。
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import {
  contractUserDir,
  contractUserKey,
  reviewConfigSnapshotPath,
} from './config-cache.js';
import type {
  ContractProgress,
  ReviewDecisionsFile,
  ReviewResultPackage,
} from '../../../shared/contract-review/domain.js';
import type { PinnedConfigSnapshot } from '../../../shared/contract-review/types-config.js';
import type { EffectiveRuleSet } from '../../../shared/contract-review/rules/schema.js';
import {
  normalizeReviewPackage,
  parseReviewPackage,
} from '../../../shared/contract-review/result/schema.js';
import { validateDecisionsFile } from '../../../shared/contract-review/decisions.js';
import type {
  ContractReviewMetaFile,
  ContractReviewWindowDocumentMeta,
} from '../../../shared/contract-review/runtime-types.js';
import type { DocumentStructure } from '@sparkii/connectors';
import { sha256Hex } from '../../../shared/manuscript/hash.js';

export const REVIEW_ID_RE = /^rv_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const LOCAL_REVIEW_SCOPE = 'local';

export function localContractUserKey(): string {
  return contractUserKey('', {});
}

export function newReviewId(): string {
  return `rv_${randomUUID()}`;
}

export function isValidReviewId(value: unknown): value is string {
  return typeof value === 'string' && REVIEW_ID_RE.test(value);
}

export function assertReviewId(value: unknown): asserts value is string {
  if (!isValidReviewId(value)) throw new Error('无效的审核标识');
}

export function reviewDirPath(dataDir: string, userKey: string, reviewId: string): string {
  assertReviewId(reviewId);
  const userDir = contractUserDir(dataDir, userKey);
  const reviewsRoot = resolve(userDir, 'reviews');
  const dir = resolve(reviewsRoot, reviewId);
  if (dir === reviewsRoot || !dir.startsWith(reviewsRoot + sep)) {
    throw new Error('审核路径越界');
  }
  return dir;
}

async function assertNotSymlinkPath(target: string): Promise<void> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new Error('审核记录路径不安全');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (error instanceof Error && error.message === '审核记录路径不安全') throw error;
    // 其他 lstat 错误不放大成路径错误；后续读取会给出更准确的人类可读错误。
  }
}

async function ensureReviewDir(dataDir: string, userKey: string, reviewId: string): Promise<string> {
  const dir = reviewDirPath(dataDir, userKey, reviewId);
  await assertNotSymlinkPath(dir);
  await mkdir(dir, { recursive: true });
  await assertNotSymlinkPath(dir);
  return dir;
}

async function atomicWriteText(file: string, text: string): Promise<void> {
  await assertNotSymlinkPath(dirname(file));
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temp, text, 'utf8');
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readTextSafe(file: string): Promise<{ exists: boolean; text?: string; error?: 'symlink' | 'io' }> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return { exists: true, error: 'symlink' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
  }
  try {
    const text = await readFile(file, 'utf8');
    return { exists: true, text };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
    return { exists: true, error: 'io' };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export type JsonReadResult =
  | { ok: true; value: unknown }
  | { ok: false; code: 'MISSING' | 'CORRUPT' | 'UNSAFE'; message: string };

async function readJsonFile(file: string, corruptLabel: string): Promise<JsonReadResult> {
  const read = await readTextSafe(file);
  if (!read.exists) return { ok: false, code: 'MISSING', message: `${corruptLabel}不存在` };
  if (read.error === 'symlink') return { ok: false, code: 'UNSAFE', message: `${corruptLabel}路径不安全` };
  if (read.error || read.text === undefined) return { ok: false, code: 'CORRUPT', message: `${corruptLabel}无法读取` };
  try {
    return { ok: true, value: JSON.parse(read.text) as unknown };
  } catch {
    return { ok: false, code: 'CORRUPT', message: `${corruptLabel}已损坏` };
  }
}

export async function quarantineReviewFile(
  dataDir: string,
  userKey: string,
  reviewId: string,
  relativeName: string,
  now: () => number = () => Date.now(),
): Promise<string | null> {
  const dir = reviewDirPath(dataDir, userKey, reviewId);
  const file = resolve(dir, relativeName);
  if (!file.startsWith(dir + sep)) return null;
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  const target = `${file}.corrupt-${stamp}`;
  try {
    await rename(file, target);
    return target;
  } catch {
    return null;
  }
}

// ── meta.json ────────────────────────────────────────────────────────────

export function createReviewMeta(input: {
  reviewId: string;
  sessionId: string;
  userKey: string;
  scopeKey?: string;
  documentPath: string;
  input: ContractReviewMetaFile['input'];
  snapshot: PinnedConfigSnapshot;
  now?: string;
  fileName?: string;
  kind?: 'pdf' | 'docx' | 'txt';
}): ContractReviewMetaFile {
  const now = input.now ?? new Date().toISOString();
  const document: ContractReviewWindowDocumentMeta = {
    fileName: input.fileName ?? input.documentPath.split(/[\\/]/).filter(Boolean).pop() ?? 'contract',
    path: input.documentPath,
    kind: input.kind ?? kindFromFileName(input.fileName ?? input.documentPath),
  };
  return {
    schemaVersion: 1,
    reviewId: input.reviewId,
    sessionId: input.sessionId,
    userKey: input.userKey,
    owner: { userKey: input.userKey, sessionId: input.sessionId },
    ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
    documentPath: input.documentPath,
    document,
    input: input.input ?? {},
    createdAt: now,
    updatedAt: now,
    status: 'running',
    seedVersion: input.snapshot.seedVersion,
    configSource: input.snapshot.source === 'enterprise' ? 'enterprise' : 'builtin',
    configVersion: input.snapshot.source === 'enterprise'
      ? (input.snapshot.configVersion ?? input.snapshot.config.configVersion ?? null)
      : null,
    lawLibrary: {
      id: input.snapshot.lawLibrary?.id ?? '',
      version: input.snapshot.lawLibrary?.version ?? '',
      checksum: input.snapshot.lawLibrary?.checksum ?? '',
      snapshotSource: input.snapshot.lawSnapshotSource ?? 'none',
    },
  };
}

function kindFromFileName(name: string): 'pdf' | 'docx' | 'txt' {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.docx')) return 'docx';
  return 'txt';
}

function validateMeta(raw: unknown, expected: { reviewId: string; userKey: string }): ContractReviewMetaFile | null {
  if (!isRecord(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  if (raw.reviewId !== expected.reviewId || raw.userKey !== expected.userKey) return null;
  if (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) return null;
  if (!isRecord(raw.owner) || raw.owner.userKey !== expected.userKey || typeof raw.owner.sessionId !== 'string') return null;
  if (typeof raw.documentPath !== 'string') return null;
  if (!isRecord(raw.document) || typeof raw.document.fileName !== 'string') return null;
  if (!isRecord(raw.input)) return null;
  if (typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') return null;
  if (typeof raw.status !== 'string') return null;
  if (typeof raw.seedVersion !== 'string') return null;
  const configSource = raw.configSource === 'enterprise' ? 'enterprise' : raw.configSource === 'builtin' ? 'builtin' : null;
  if (!configSource) return null;
  if (raw.configVersion !== null && !(typeof raw.configVersion === 'number' && Number.isInteger(raw.configVersion) && raw.configVersion >= 1)) return null;
  if (!isRecord(raw.lawLibrary)) return null;
  return raw as unknown as ContractReviewMetaFile;
}

export async function writeReviewMeta(
  dataDir: string,
  userKey: string,
  meta: ContractReviewMetaFile,
): Promise<void> {
  if (meta.userKey !== userKey) throw new Error('审核记录归属不一致，拒绝写入');
  assertReviewId(meta.reviewId);
  const dir = await ensureReviewDir(dataDir, userKey, meta.reviewId);
  await atomicWriteText(join(dir, 'meta.json'), JSON.stringify(meta));
}

export type ReviewMetaReadResult =
  | { ok: true; meta: ContractReviewMetaFile }
  | { ok: false; code: 'MISSING' | 'CORRUPT' | 'UNSAFE'; message: string };

export async function readReviewMeta(
  dataDir: string,
  userKey: string,
  reviewId: string,
): Promise<ReviewMetaReadResult> {
  if (!isValidReviewId(reviewId)) return { ok: false, code: 'CORRUPT', message: '无效的审核标识' };
  const dir = reviewDirPath(dataDir, userKey, reviewId);
  const file = join(dir, 'meta.json');
  const read = await readJsonFile(file, '审核记录');
  if (!read.ok) {
    if (read.code === 'MISSING') return { ok: false, code: 'MISSING', message: '审核记录不存在或已被移除' };
    if (read.code === 'UNSAFE') return { ok: false, code: 'UNSAFE', message: '审核记录路径不安全，无法读取' };
    return { ok: false, code: 'CORRUPT', message: '审核记录已损坏，无法读取；请重新发起审核' };
  }
  const meta = validateMeta(read.value, { reviewId, userKey });
  if (!meta) return { ok: false, code: 'CORRUPT', message: '审核记录格式无效，请重新发起审核' };
  return { ok: true, meta };
}

export async function updateReviewMeta(
  dataDir: string,
  userKey: string,
  reviewId: string,
  patch: Partial<ContractReviewMetaFile>,
  now: string = new Date().toISOString(),
): Promise<ContractReviewMetaFile | null> {
  const existing = await readReviewMeta(dataDir, userKey, reviewId);
  if (!existing.ok) return null;
  const next: ContractReviewMetaFile = {
    ...existing.meta,
    ...patch,
    schemaVersion: 1,
    reviewId: existing.meta.reviewId,
    userKey: existing.meta.userKey,
    sessionId: existing.meta.sessionId,
    owner: patch.owner ?? existing.meta.owner,
    updatedAt: now,
  };
  await writeReviewMeta(dataDir, userKey, next);
  return next;
}

// ── config-snapshot.json ────────────────────────────────────────────────

export type PinnedSnapshotReadResult =
  | { ok: true; snapshot: PinnedConfigSnapshot }
  | { ok: false; code: 'MISSING' | 'CORRUPT' | 'UNSAFE'; message: string };

export async function readPinnedSnapshot(
  dataDir: string,
  userKey: string,
  reviewId: string,
): Promise<PinnedSnapshotReadResult> {
  if (!isValidReviewId(reviewId)) return { ok: false, code: 'CORRUPT', message: '无效的审核标识' };
  const file = reviewConfigSnapshotPath(dataDir, userKey, reviewId);
  const read = await readJsonFile(file, '配置快照');
  if (!read.ok) {
    if (read.code === 'MISSING') return { ok: false, code: 'MISSING', message: '配置快照缺失，无法继续审核，请重新发起审核' };
    if (read.code === 'UNSAFE') return { ok: false, code: 'UNSAFE', message: '配置快照路径不安全，无法读取' };
    return { ok: false, code: 'CORRUPT', message: '配置快照已损坏，无法继续审核，请重新发起审核' };
  }
  const raw = read.value;
  if (!isRecord(raw)
    || raw.schemaVersion !== 1
    || raw.reviewId !== reviewId
    || raw.userKey !== userKey
    || (raw.source !== 'enterprise' && raw.source !== 'builtin')
    || (raw.configVersion !== null && !(typeof raw.configVersion === 'number' && Number.isInteger(raw.configVersion) && raw.configVersion >= 1))
    || !isRecord(raw.config)
    || typeof raw.seedVersion !== 'string'
    || !isRecord(raw.lawLibrary)
    || !isRecord(raw.knowledge)) {
    return { ok: false, code: 'CORRUPT', message: '配置快照格式无效，无法继续审核，请重新发起审核' };
  }
  if (raw.source === 'enterprise' && raw.configVersion === null) {
    return { ok: false, code: 'CORRUPT', message: '配置快照格式无效，无法继续审核，请重新发起审核' };
  }
  return { ok: true, snapshot: raw as unknown as PinnedConfigSnapshot };
}

// ── structure.json（审核阶段真实使用的 DocumentStructure；导出单一真相）────

export interface StoredDocumentStructure extends DocumentStructure {
  schemaVersion?: 1;
  /** sha256Hex(structure.text)：与 meta.document.sha256 校验，避免结构/审核错配。 */
  textSha256?: string;
  /** 结构来源（审核阶段写入=review；历史重建=rebuilt，由导出层记录日志）。 */
  source?: 'review' | 'rebuilt';
}

export async function writeDocumentStructure(
  dataDir: string,
  userKey: string,
  reviewId: string,
  structure: DocumentStructure,
  options: { parserVersion?: string; source?: 'review' | 'rebuilt' } = {},
): Promise<StoredDocumentStructure> {
  if (!isValidReviewId(reviewId)) throw new Error('无效的审核标识');
  if (
    !structure
    || typeof structure.text !== 'string'
    || !Array.isArray(structure.blocks)
    || structure.blocks.length === 0
    || !structure.text.trim()
  ) {
    throw new Error('合同正文结构为空或无效，拒绝写入');
  }
  const parserVersion = options.parserVersion?.trim()
    || (typeof structure.parserVersion === 'string' && structure.parserVersion.trim())
    || 'unknown';
  const stored: StoredDocumentStructure = {
    schemaVersion: 1,
    ...structure,
    parserVersion,
    textSha256: sha256Hex(structure.text),
    ...(options.source ? { source: options.source } : {}),
  };
  const dir = await ensureReviewDir(dataDir, userKey, reviewId);
  await atomicWriteText(join(dir, 'structure.json'), JSON.stringify(stored));
  return stored;
}

export async function readDocumentStructure(
  dataDir: string,
  userKey: string,
  reviewId: string,
): Promise<StoredDocumentStructure | null> {
  if (!isValidReviewId(reviewId)) return null;
  const file = join(reviewDirPath(dataDir, userKey, reviewId), 'structure.json');
  const read = await readJsonFile(file, '合同结构');
  if (!read.ok) return null;
  const raw = read.value;
  if (!isRecord(raw)
    || typeof raw.parserVersion !== 'string'
    || typeof raw.text !== 'string'
    || !Array.isArray(raw.blocks)) {
    return null;
  }
  return raw as unknown as StoredDocumentStructure;
}

// ── effective-rules.json / engine.json ─────────────────────────────────

export async function writeEffectiveRules(
  dataDir: string,
  userKey: string,
  reviewId: string,
  effectiveRules: EffectiveRuleSet,
): Promise<void> {
  const dir = await ensureReviewDir(dataDir, userKey, reviewId);
  await atomicWriteText(join(dir, 'effective-rules.json'), JSON.stringify(effectiveRules));
}

export async function readEffectiveRules(
  dataDir: string,
  userKey: string,
  reviewId: string,
): Promise<EffectiveRuleSet | null> {
  if (!isValidReviewId(reviewId)) return null;
  const file = join(reviewDirPath(dataDir, userKey, reviewId), 'effective-rules.json');
  const read = await readJsonFile(file, '生效规则快照');
  if (!read.ok) return null;
  const raw = read.value;
  if (!isRecord(raw) || typeof raw.seedVersion !== 'string' || !Array.isArray(raw.rules) || !Array.isArray(raw.allRules)) {
    return null;
  }
  return raw as unknown as EffectiveRuleSet;
}

export interface StoredEngineSnapshot {
  engineVersion: string;
  clauses: unknown[];
  elements: Record<string, unknown>;
  checks: unknown[];
  findings: unknown[];
  stats: Record<string, unknown>;
  templateCheck?: unknown;
  templateDiagnostics?: unknown;
}

export async function writeEngineSnapshot(
  dataDir: string,
  userKey: string,
  reviewId: string,
  engine: unknown,
): Promise<void> {
  const dir = await ensureReviewDir(dataDir, userKey, reviewId);
  await atomicWriteText(join(dir, 'engine.json'), JSON.stringify(engine));
}

export async function readEngineSnapshot(
  dataDir: string,
  userKey: string,
  reviewId: string,
): Promise<StoredEngineSnapshot | null> {
  if (!isValidReviewId(reviewId)) return null;
  const file = join(reviewDirPath(dataDir, userKey, reviewId), 'engine.json');
  const read = await readJsonFile(file, '引擎快照');
  if (!read.ok) return null;
  const raw = read.value;
  if (!isRecord(raw)
    || typeof raw.engineVersion !== 'string'
    || !Array.isArray(raw.clauses)
    || !isRecord(raw.elements)
    || !Array.isArray(raw.checks)
    || !Array.isArray(raw.findings)
    || !isRecord(raw.stats)) {
    return null;
  }
  return raw as unknown as StoredEngineSnapshot;
}

// ── result.json ─────────────────────────────────────────────────────────

export async function writeResultPackage(
  dataDir: string,
  userKey: string,
  reviewId: string,
  pkg: ReviewResultPackage,
): Promise<void> {
  const normalized = normalizeReviewPackage(pkg);
  if (normalized.reviewId !== reviewId) throw new Error('结果包 reviewId 与目录不一致，拒绝写入');
  const dir = await ensureReviewDir(dataDir, userKey, reviewId);
  await atomicWriteText(join(dir, 'result.json'), JSON.stringify(normalized));
}

export type ReviewResultReadResult =
  | { ok: true; result: ReviewResultPackage }
  | { ok: false; code: 'MISSING' | 'INVALID' | 'UNSAFE'; message: string };

export async function readResultPackage(
  dataDir: string,
  userKey: string,
  reviewId: string,
): Promise<ReviewResultReadResult> {
  if (!isValidReviewId(reviewId)) return { ok: false, code: 'INVALID', message: '审查结果无法读取（格式无效）' };
  const file = join(reviewDirPath(dataDir, userKey, reviewId), 'result.json');
  const read = await readJsonFile(file, '审查结果');
  if (!read.ok) {
    if (read.code === 'MISSING') return { ok: false, code: 'MISSING', message: '审查结果尚未生成' };
    if (read.code === 'UNSAFE') return { ok: false, code: 'INVALID', message: '审查结果路径不安全，无法读取' };
    return { ok: false, code: 'INVALID', message: '审查结果无法读取（格式无效），请重新审核' };
  }
  const parsed = parseReviewPackage(read.value);
  if (parsed.kind !== 'v2') {
    return { ok: false, code: 'INVALID', message: '审查结果无法读取（格式无效），请重新审核' };
  }
  if (parsed.package.reviewId !== reviewId) {
    return { ok: false, code: 'INVALID', message: '审查结果无法读取（审核标识不一致），请重新审核' };
  }
  return { ok: true, result: parsed.package };
}

// ── decisions.json ──────────────────────────────────────────────────────

export async function writeDecisionsFile(
  dataDir: string,
  userKey: string,
  reviewId: string,
  file: ReviewDecisionsFile,
): Promise<void> {
  if (file.reviewId !== reviewId) throw new Error('决策文件 reviewId 不一致，拒绝写入');
  const validated = validateDecisionsFile(file);
  if (!validated.valid) throw new Error(`决策文件格式无效：${validated.reason}`);
  const dir = await ensureReviewDir(dataDir, userKey, reviewId);
  await atomicWriteText(join(dir, 'decisions.json'), JSON.stringify(validated.file));
}

export type DecisionsReadResult =
  | { ok: true; file: ReviewDecisionsFile | null; recovered: boolean; message?: string };

export async function readDecisionsFile(
  dataDir: string,
  userKey: string,
  reviewId: string,
  now: () => number = () => Date.now(),
): Promise<DecisionsReadResult> {
  if (!isValidReviewId(reviewId)) return { ok: true, file: null, recovered: false };
  const file = join(reviewDirPath(dataDir, userKey, reviewId), 'decisions.json');
  const read = await readJsonFile(file, '复核决策');
  if (!read.ok) {
    if (read.code === 'MISSING') return { ok: true, file: null, recovered: false };
    if (read.code === 'CORRUPT') {
      await quarantineReviewFile(dataDir, userKey, reviewId, 'decisions.json', now).catch(() => null);
      return { ok: true, file: null, recovered: true, message: '复核状态可能已丢失（决策文件损坏已隔离）' };
    }
    return { ok: true, file: null, recovered: true, message: '复核状态可能已丢失' };
  }
  const validated = validateDecisionsFile(read.value);
  if (!validated.valid || validated.file.reviewId !== reviewId) {
    await quarantineReviewFile(dataDir, userKey, reviewId, 'decisions.json', now).catch(() => null);
    return { ok: true, file: null, recovered: true, message: '复核状态可能已丢失（决策文件损坏已隔离）' };
  }
  return { ok: true, file: validated.file, recovered: false };
}

// ── progress.json ───────────────────────────────────────────────────────

export async function writeProgress(
  dataDir: string,
  userKey: string,
  reviewId: string,
  progress: ContractProgress,
): Promise<void> {
  const dir = await ensureReviewDir(dataDir, userKey, reviewId);
  await atomicWriteText(join(dir, 'progress.json'), JSON.stringify(progress));
}

export async function readProgress(
  dataDir: string,
  userKey: string,
  reviewId: string,
): Promise<ContractProgress | null> {
  if (!isValidReviewId(reviewId)) return null;
  const file = join(reviewDirPath(dataDir, userKey, reviewId), 'progress.json');
  const read = await readJsonFile(file, '审核进度');
  if (!read.ok) return null;
  const raw = read.value;
  if (!isRecord(raw)
    || raw.reviewId !== reviewId
    || typeof raw.sessionId !== 'string'
    || typeof raw.runId !== 'string'
    || typeof raw.status !== 'string'
    || typeof raw.phase !== 'string'
    || !Array.isArray(raw.stages)
    || !Array.isArray(raw.groups)
    || typeof raw.startedAt !== 'string'
    || typeof raw.updatedAt !== 'string') {
    return null;
  }
  return raw as unknown as ContractProgress;
}

// ── partial/groups/<groupId>.json ───────────────────────────────────────

const GROUP_ID_RE = /^[A-Za-z0-9_.-]+$/;

function partialGroupPath(dataDir: string, userKey: string, reviewId: string, groupId: string): string {
  if (!GROUP_ID_RE.test(groupId) || groupId === '.' || groupId === '..' || groupId.includes('..')) {
    throw new Error('无效的审核分组标识');
  }
  const dir = reviewDirPath(dataDir, userKey, reviewId);
  const target = resolve(dir, 'partial', 'groups', `${groupId}.json`);
  const root = resolve(dir, 'partial', 'groups');
  if (!target.startsWith(root + sep)) throw new Error('审核分组路径越界');
  return target;
}

export interface PartialGroupFile {
  schemaVersion: 1;
  reviewId: string;
  groupId: string;
  status: 'completed' | 'failed';
  drafts: unknown[];
  rawOutput?: string;
  attempts: number;
  error?: string;
  updatedAt: string;
}

export async function writePartialGroup(
  dataDir: string,
  userKey: string,
  reviewId: string,
  file: PartialGroupFile,
): Promise<void> {
  if (file.reviewId !== reviewId) throw new Error('分组结果 reviewId 不一致');
  const target = partialGroupPath(dataDir, userKey, reviewId, file.groupId);
  await atomicWriteText(target, JSON.stringify(file));
}

export async function readPartialGroup(
  dataDir: string,
  userKey: string,
  reviewId: string,
  groupId: string,
): Promise<PartialGroupFile | null> {
  if (!isValidReviewId(reviewId)) return null;
  let target: string;
  try {
    target = partialGroupPath(dataDir, userKey, reviewId, groupId);
  } catch {
    return null;
  }
  const read = await readJsonFile(target, '分组结果');
  if (!read.ok) return null;
  const raw = read.value;
  if (!isRecord(raw)
    || raw.schemaVersion !== 1
    || raw.reviewId !== reviewId
    || raw.groupId !== groupId
    || (raw.status !== 'completed' && raw.status !== 'failed')
    || !Array.isArray(raw.drafts)
    || typeof raw.attempts !== 'number'
    || typeof raw.updatedAt !== 'string') {
    return null;
  }
  return raw as unknown as PartialGroupFile;
}

// ── 列表 / 归属索引 ─────────────────────────────────────────────────────

export async function listReviewIds(dataDir: string, userKey: string): Promise<string[]> {
  let reviewsRoot: string;
  try {
    const userDir = contractUserDir(dataDir, userKey);
    reviewsRoot = resolve(userDir, 'reviews');
    const entries = await readdir(reviewsRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && isValidReviewId(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export interface ReviewOwnerRecord {
  userKey: string;
  scopeKey: string;
  reviewId: string;
  sessionId: string;
  updatedAt: string;
}

/** R6：扫描全部 userKey 的 review meta 以解析会话归属（只返回归属键，不返回内容）。 */
export async function scanReviewOwners(dataDir: string): Promise<Map<string, ReviewOwnerRecord>> {
  const map = new Map<string, ReviewOwnerRecord>();
  const usersRoot = resolve(dataDir, 'contract-review', 'users');
  let users: string[] = [];
  try {
    users = (await readdir(usersRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return map;
  }
  for (const userKey of users) {
    const reviewIds = await listReviewIds(dataDir, userKey);
    for (const reviewId of reviewIds) {
      const metaRead = await readReviewMeta(dataDir, userKey, reviewId).catch(() => null);
      if (!metaRead?.ok) continue;
      const meta = metaRead.meta;
      const scopeKey = meta.scopeKey ?? meta.userKey;
      const existing = map.get(meta.sessionId);
      if (!existing || existing.updatedAt < meta.updatedAt) {
        map.set(meta.sessionId, {
          userKey,
          scopeKey,
          reviewId,
          sessionId: meta.sessionId,
          updatedAt: meta.updatedAt,
        });
      }
    }
  }
  return map;
}
