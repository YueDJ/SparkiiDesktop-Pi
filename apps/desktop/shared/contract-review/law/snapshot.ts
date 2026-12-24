/**
 * 法规库快照校验：契约终版 §8.1 / spec §3.5.1 单点实现。
 *
 * - 条目 checksum = sha256Hex(UTF-8(entry_id + "\n" + law_name + "\n" + article_no + "\n" + text))
 * - 顶层 checksum = sha256Hex(JSON.stringify(entries))，字段顺序固定
 *   entry_id, law_name, article_no, text, checksum，UTF-8 原字符、不转义 <>&、无多余空白。
 * - entry_count 派生（若存在必须 === entries.length）。
 */
import { sha256Hex } from '../../manuscript/hash.js';
import bundledLibrary from './library.json';

export interface LawEntry {
  entry_id: string;
  law_name: string;
  article_no: string;
  text: string;
  checksum: string;
}

export interface LawSnapshotFile {
  id: string;
  version: string;
  updated_at?: string;
  checksum: string;
  entry_count?: number;
  entries: LawEntry[];
}

export interface ValidatedLawSnapshot {
  id: string;
  version: string;
  updatedAt?: string;
  checksum: string;
  entryCount: number;
  entries: LawEntry[];
}

export interface LawSnapshotValidationResult {
  valid: boolean;
  errors: string[];
  snapshot: ValidatedLawSnapshot | null;
}

export class LawSnapshotValidationError extends Error {
  readonly errors: string[];
  constructor(source: string, errors: string[]) {
    super(`invalid law snapshot (${source}): ${errors.join('; ')}`);
    this.name = 'LawSnapshotValidationError';
    this.errors = errors;
  }
}

const CHECKSUM_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^\d{4}\.\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 条目 checksum（四字段以 \n 拼接，UTF-8）。 */
export function computeEntryChecksum(
  entry: Pick<LawEntry, 'entry_id' | 'law_name' | 'article_no' | 'text'>,
): string {
  return sha256Hex(
    `${entry.entry_id}\n${entry.law_name}\n${entry.article_no}\n${entry.text}`,
  );
}

/**
 * 顶层 checksum：紧凑 JSON 数组，字段顺序固定；JS JSON.stringify 默认不转义 <>&、
 * 输出 UTF-8 原字符（等价 Go json.Marshal + SetEscapeHTML(false)）。
 */
export function computeManifestChecksum(entries: readonly LawEntry[]): string {
  const canonical = entries.map((entry) => ({
    entry_id: entry.entry_id,
    law_name: entry.law_name,
    article_no: entry.article_no,
    text: entry.text,
    checksum: entry.checksum,
  }));
  return sha256Hex(JSON.stringify(canonical));
}

export function validateLawSnapshot(
  raw: unknown,
  options?: { expectedId?: string },
): LawSnapshotValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, errors: ['snapshot must be an object'], snapshot: null };
  }
  const id = raw.id;
  const version = raw.version;
  const checksum = raw.checksum;
  const updatedAt = raw.updated_at;
  const entryCountRaw = raw.entry_count;
  const entriesRaw = raw.entries;

  if (typeof id !== 'string' || id.trim().length === 0) errors.push('id must be a non-empty string');
  else if (options?.expectedId !== undefined && id !== options.expectedId) {
    errors.push(`id mismatch: expected ${options.expectedId}, got ${id}`);
  }
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    errors.push('version must be YYYY.MM');
  }
  if (updatedAt !== undefined && typeof updatedAt !== 'string') {
    errors.push('updated_at must be a string when present');
  }
  if (typeof checksum !== 'string' || !CHECKSUM_RE.test(checksum)) {
    errors.push('checksum must be 64 lowercase hex chars');
  }
  if (entryCountRaw !== undefined && !Number.isInteger(entryCountRaw)) {
    errors.push('entry_count must be an integer when present');
  }
  if (!Array.isArray(entriesRaw)) {
    errors.push('entries must be an array');
  }

  const entries: LawEntry[] = [];
  if (Array.isArray(entriesRaw)) {
    if (entryCountRaw !== undefined && Number.isInteger(entryCountRaw)
      && entryCountRaw !== entriesRaw.length) {
      errors.push(`entry_count mismatch: declared ${String(entryCountRaw)}, actual ${entriesRaw.length}`);
    }
    const seenIds = new Set<string>();
    entriesRaw.forEach((item, index) => {
      const path = `entries[${index}]`;
      if (!isRecord(item)) {
        errors.push(`${path} must be an object`);
        return;
      }
      const entryId = item.entry_id;
      const lawName = item.law_name;
      const articleNo = item.article_no;
      const text = item.text;
      const entryChecksum = item.checksum;
      let ok = true;
      if (typeof entryId !== 'string' || entryId.trim().length === 0) {
        errors.push(`${path}.entry_id must be a non-empty string`);
        ok = false;
      } else if (seenIds.has(entryId)) {
        errors.push(`${path}.entry_id duplicate ${entryId}`);
        ok = false;
      } else {
        seenIds.add(entryId);
      }
      if (typeof lawName !== 'string' || lawName.trim().length === 0) {
        errors.push(`${path}.law_name must be a non-empty string`);
        ok = false;
      }
      if (typeof articleNo !== 'string' || articleNo.trim().length === 0) {
        errors.push(`${path}.article_no must be a non-empty string`);
        ok = false;
      }
      if (typeof text !== 'string' || text.length === 0) {
        errors.push(`${path}.text must be a non-empty string`);
        ok = false;
      }
      if (typeof entryChecksum !== 'string' || !CHECKSUM_RE.test(entryChecksum)) {
        errors.push(`${path}.checksum must be 64 lowercase hex chars`);
        ok = false;
      }
      if (!ok) return;
      const entry: LawEntry = {
        entry_id: entryId as string,
        law_name: lawName as string,
        article_no: articleNo as string,
        text: text as string,
        checksum: entryChecksum as string,
      };
      const computed = computeEntryChecksum(entry);
      if (computed !== entry.checksum) {
        errors.push(`${path}.checksum mismatch: declared ${entry.checksum}, computed ${computed}`);
        return;
      }
      entries.push(entry);
    });

    // 只有 entries 结构全部可用时才计算 manifest checksum，避免级联噪音。
    if (errors.length === 0 && typeof checksum === 'string') {
      const computedManifest = computeManifestChecksum(entries);
      if (computedManifest !== checksum) {
        errors.push(`manifest checksum mismatch: declared ${checksum}, computed ${computedManifest}`);
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, snapshot: null };
  }
  return {
    valid: true,
    errors: [],
    snapshot: {
      id: id as string,
      version: version as string,
      ...(updatedAt !== undefined ? { updatedAt: updatedAt as string } : {}),
      checksum: checksum as string,
      entryCount: entries.length,
      entries,
    },
  };
}

export function parseLawSnapshotOrThrow(
  raw: unknown,
  source = 'snapshot',
  options?: { expectedId?: string },
): ValidatedLawSnapshot {
  const result = validateLawSnapshot(raw, options);
  if (!result.valid || !result.snapshot) {
    throw new LawSnapshotValidationError(source, result.errors);
  }
  return result.snapshot;
}

let cachedBundled: ValidatedLawSnapshot | null = null;

/** 加载内置离线快照；校验失败 fail loud（不静默使用坏档）。 */
export function loadBundledLawSnapshot(): ValidatedLawSnapshot {
  if (!cachedBundled) {
    cachedBundled = parseLawSnapshotOrThrow(bundledLibrary, 'bundled library.json');
  }
  return cachedBundled;
}

export function getBundledLawSnapshotRaw(): unknown {
  return bundledLibrary;
}
