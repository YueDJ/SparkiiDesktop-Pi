import { attachmentVersionKey } from '@sparkii/connectors';
import type { AgentDataPrincipal, AgentDataService } from './agent-data-service.js';
import type { RadarAttachmentIndexRow, RadarLifecycleService } from './radar-lifecycle-service.js';
import type { RadarAccountResolution } from './tender-radar-account.js';

export const LEGACY_ATTACHMENT_ROOT = 'radar-cache/attachments';
export const ATTACHMENT_ACCOUNT_ROOT = 'radar-cache/accounts';
export const ATTACHMENT_LEGACY_VERSION_INDEX = -1;
export const ATTACHMENT_MAX_STORE_BYTES = 2 * 1024 * 1024;

/** Deterministic single-account attachment quotas (desktop design §7.2, BLOCK 9). */
export const ATTACHMENT_CACHE_MAX_BYTES = 512 * 1024 * 1024;
export const ATTACHMENT_ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;
export const ATTACHMENT_TOTAL_MAX_BYTES = 768 * 1024 * 1024;
export const ATTACHMENT_CACHE_MAX_FILES = 2000;
export const ATTACHMENT_OLD_VERSION_KEEP = 1;

export interface AttachmentTenderLike {
  id: string;
  version?: number;
  attachmentsVersion?: number | null;
  archiveState?: string;
}

export interface AttachmentSyncTenderLike extends AttachmentTenderLike {
  attachments?: string[] | null;
}

export interface AttachmentVersionInfo {
  segment: string;
  /** Numeric attachmentsVersion for the index; -1 when falling back to v<version>. */
  indexVersion: number;
  /** True when a finite numeric attachmentsVersion was present (including 0). */
  hasAttachmentsVersion: boolean;
}

export interface AttachmentCleanupResult {
  removedCount: number;
  removedBytes: number;
  remainingCount: number;
  remainingBytes: number;
  activeBytes: number;
  archiveBytes: number;
  failedCount: number;
  ok: boolean;
  /** Non-sensitive failure code counts retained for diagnostics/retry (no paths/account plaintext). */
  failureCodes?: Record<string, number>;
}

export interface AttachmentCleanupLog extends AttachmentCleanupResult {
  reason: string;
  at: number;
}

export interface AttachmentQuotaOptions {
  cacheMaxBytes?: number;
  archiveMaxBytes?: number;
  totalMaxBytes?: number;
  maxFiles?: number;
  oldVersionKeep?: number;
  maxStoreBytes?: number;
  onLog?: (log: AttachmentCleanupLog) => void;
}

export function attachmentFileExtension(name: string): string {
  return /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? 'bin';
}

/**
 * Version segment for an attachment cache key. `attachmentsVersion` present as
 * a finite number (including 0) always wins; only missing/null falls back to v<version>.
 */
export function attachmentCacheVersionInfo(tender: AttachmentTenderLike): AttachmentVersionInfo {
  const hasAttachmentsVersion = typeof tender.attachmentsVersion === 'number' && Number.isFinite(tender.attachmentsVersion);
  if (hasAttachmentsVersion) {
    return {
      segment: attachmentVersionKey({ attachmentsVersion: tender.attachmentsVersion as number, version: tender.version ?? 0 }),
      indexVersion: tender.attachmentsVersion as number,
      hasAttachmentsVersion: true,
    };
  }
  const version = typeof tender.version === 'number' && Number.isFinite(tender.version) ? tender.version : 0;
  return {
    segment: attachmentVersionKey({ version, attachmentsVersion: undefined as unknown as number }),
    indexVersion: ATTACHMENT_LEGACY_VERSION_INDEX,
    hasAttachmentsVersion: false,
  };
}

/** Contract literal relative key: `<tenderId>/<vSegment>/<attachmentId>.<ext>`. */
export function attachmentRelativeKey(
  tenderId: string,
  segment: string,
  attachmentId: string,
  name: string,
): string {
  return `${encodeURIComponent(tenderId)}/${segment}/${encodeURIComponent(attachmentId)}.${attachmentFileExtension(name)}`;
}

export function accountAttachmentRoot(accountKey: string): string {
  return `${ATTACHMENT_ACCOUNT_ROOT}/${encodeURIComponent(accountKey)}/attachments`;
}

export function accountAttachmentPath(
  accountKey: string,
  tenderId: string,
  segment: string,
  attachmentId: string,
  name: string,
): string {
  return `${accountAttachmentRoot(accountKey)}/${attachmentRelativeKey(tenderId, segment, attachmentId, name)}`;
}

/** Unclaimed old path (no account prefix): migration source only. */
export function legacyAttachmentPath(
  tenderId: string,
  version: number,
  attachmentId: string,
  name: string,
): string {
  return `${LEGACY_ATTACHMENT_ROOT}/${encodeURIComponent(tenderId)}/v${version}/${encodeURIComponent(attachmentId)}.${attachmentFileExtension(name)}`;
}

export interface TenderRadarAttachmentCacheOptions extends AttachmentQuotaOptions {
  agentData: AgentDataService;
  lifecycle: RadarLifecycleService;
  resolveAccount?: () => RadarAccountResolution;
  now?: () => number;
}

export type AttachmentReadResult =
  | { ok: true; hit: true; bytes: Uint8Array; path: string; indexVersion: number; migrated?: boolean }
  | { ok: true; hit: false; path: string; indexVersion: number }
  | { ok: false; error: { code: string; message: string } };

export interface AttachmentWriteResult {
  ok: true;
  path: string;
  indexVersion: number;
  cleanup: AttachmentCleanupResult;
}

interface TenderVersionHint {
  attachmentsVersion?: number | null;
  version?: number | null;
  archiveState?: string;
}

const unconfirmed = (): { ok: false; error: { code: string; message: string } } => ({
  ok: false, error: { code: 'IDENTITY_UNCONFIRMED', message: '当前账号尚未确认，请联网后重试' },
});

function nodeToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}
function nodeFromBase64(content: string): Uint8Array {
  return new Uint8Array(Buffer.from(content, 'base64'));
}
function fallbackPathVersion(path: string): number {
  const match = /\/v(\d+)\/[^/]+$/.exec(path);
  return match ? Number(match[1]) : 0;
}
function versionKeyOf(row: RadarAttachmentIndexRow): number {
  return row.attachmentsVersion >= 0 ? row.attachmentsVersion : fallbackPathVersion(row.path);
}
const oldestAccess = (a: RadarAttachmentIndexRow, b: RadarAttachmentIndexRow): number =>
  a.lastAccessAt - b.lastAccessAt || a.downloadedAt - b.downloadedAt || a.tenderId.localeCompare(b.tenderId)
  || a.attachmentId.localeCompare(b.attachmentId) || a.attachmentsVersion - b.attachmentsVersion;

/**
 * Account-rooted attachment cache + index + legacy unowned-path ownership +
 * deterministic quota cleanup / supersede / archive copies (desktop design §7).
 */
export class TenderRadarAttachmentCache {
  private readonly agentData: AgentDataService;
  private readonly lifecycle: RadarLifecycleService;
  private readonly resolveAccount: () => RadarAccountResolution;
  private readonly now: () => number;
  private readonly cacheMaxBytes: number;
  private readonly archiveMaxBytes: number;
  private readonly totalMaxBytes: number;
  private readonly maxFiles: number;
  private readonly oldVersionKeep: number;
  private readonly maxStoreBytes: number;
  private readonly onLog?: (log: AttachmentCleanupLog) => void;
  private readonly cleanupLogs = new Map<string, AttachmentCleanupLog>();

  constructor(options: TenderRadarAttachmentCacheOptions) {
    this.agentData = options.agentData;
    this.lifecycle = options.lifecycle;
    this.resolveAccount = options.resolveAccount ?? (() => ({ state: 'local', accountKey: 'local' }));
    this.now = options.now ?? (() => Date.now());
    this.cacheMaxBytes = options.cacheMaxBytes ?? ATTACHMENT_CACHE_MAX_BYTES;
    this.archiveMaxBytes = options.archiveMaxBytes ?? ATTACHMENT_ARCHIVE_MAX_BYTES;
    this.totalMaxBytes = options.totalMaxBytes ?? ATTACHMENT_TOTAL_MAX_BYTES;
    this.maxFiles = options.maxFiles ?? ATTACHMENT_CACHE_MAX_FILES;
    this.oldVersionKeep = options.oldVersionKeep ?? ATTACHMENT_OLD_VERSION_KEEP;
    this.maxStoreBytes = options.maxStoreBytes ?? ATTACHMENT_MAX_STORE_BYTES;
    this.onLog = options.onLog;
  }

  private async account(): Promise<{ ok: true; resolution: RadarAccountResolution & { accountKey: string } } | { ok: false; error: { code: string; message: string } }> {
    const resolution = this.resolveAccount();
    if (resolution.state === 'unconfirmed') return unconfirmed();
    return { ok: true, resolution };
  }

  private async readBytes(path: string, principal: AgentDataPrincipal): Promise<Uint8Array | null> {
    const result = await this.agentData.read('tender-radar', path, principal);
    if (!result.ok || typeof result.content !== 'string') return null;
    try { return nodeFromBase64(result.content); } catch { return null; }
  }

  private async deleteBytesResult(path: string, principal: AgentDataPrincipal): Promise<{ ok: true } | { ok: false; code: string }> {
    try {
      const result = await this.agentData.delete('tender-radar', path, principal);
      if (result.ok || result.error.code === 'NOT_FOUND') return { ok: true };
      return { ok: false, code: result.error.code || 'DELETE_FAILED' };
    } catch {
      return { ok: false, code: 'DELETE_FAILED' };
    }
  }

  private async deleteBytes(path: string, principal: AgentDataPrincipal): Promise<boolean> {
    return (await this.deleteBytesResult(path, principal)).ok;
  }

  private async deletePathBestEffort(path: string, principal: AgentDataPrincipal): Promise<{ ok: true } | { ok: false; code: string }> {
    return this.deleteBytesResult(path, principal);
  }

  private recordLog(accountKey: string, reason: string, result: AttachmentCleanupResult): AttachmentCleanupLog {
    const log: AttachmentCleanupLog = { ...result, reason, at: this.now() };
    this.cleanupLogs.set(accountKey, log);
    try { this.onLog?.(log); } catch { /* logging must not break cleanup */ }
    return log;
  }

  async readAttachment(
    principal: AgentDataPrincipal,
    tender: AttachmentTenderLike,
    attachmentId: string,
    name: string,
    contentType = 'application/octet-stream',
  ): Promise<AttachmentReadResult> {
    const account = await this.account();
    if (!account.ok) return account;
    const accountKey = account.resolution.accountKey;
    const info = attachmentCacheVersionInfo(tender);
    const currentPath = accountAttachmentPath(accountKey, tender.id, info.segment, attachmentId, name);

    const indexed = this.lifecycle.getAttachmentIndex(accountKey, tender.id, attachmentId, info.indexVersion);
    if (indexed) {
      // Fallback v<version> rows all share attachments_version=-1; the path is part of the key.
      // A path mismatch (version bumped) is a miss; keep the old row/copy for quota policy.
      if (indexed.path === currentPath) {
        const bytes = await this.readBytes(indexed.path, principal);
        if (bytes) {
          this.lifecycle.touchAttachmentIndex(accountKey, tender.id, attachmentId, info.indexVersion, this.now());
          return { ok: true, hit: true, bytes, path: indexed.path, indexVersion: info.indexVersion };
        }
        // File disappeared: drop the stale index row and treat as a miss.
        this.lifecycle.deleteAttachmentIndex(accountKey, tender.id, attachmentId, info.indexVersion);
      }
    }

    // Legacy unowned path is only a migration source for a confirmed account and
    // only when the current key falls back to v<version> (a known attachmentsVersion
    // cannot prove the old bytes belong to the new version).
    if (account.resolution.state === 'confirmed' && !info.hasAttachmentsVersion) {
      const version = typeof tender.version === 'number' && Number.isFinite(tender.version) ? tender.version : 0;
      const legacy = legacyAttachmentPath(tender.id, version, attachmentId, name);
      const legacyBytes = await this.readBytes(legacy, principal);
      if (legacyBytes) {
        const write = await this.agentData.write('tender-radar', currentPath, nodeToBase64(legacyBytes), principal);
        if (write.ok) {
          const at = this.now();
          this.lifecycle.upsertAttachmentIndex(accountKey, {
            tenderId: tender.id,
            attachmentId,
            attachmentsVersion: ATTACHMENT_LEGACY_VERSION_INDEX,
            path: currentPath,
            name,
            contentType,
            sizeBytes: legacyBytes.byteLength,
            downloadedAt: at,
            lastAccessAt: at,
            superseded: 0,
            archivedOwner: tender.archiveState === 'archived' ? 1 : 0,
          });
          const deleted = await this.agentData.delete('tender-radar', legacy, principal);
          if (!deleted.ok && deleted.error.code !== 'NOT_FOUND') {
            // Do not leave a claimed copy while the unowned legacy key survives (another account could claim it).
            await this.deleteBytes(currentPath, principal);
            this.lifecycle.deleteAttachmentIndex(accountKey, tender.id, attachmentId, ATTACHMENT_LEGACY_VERSION_INDEX);
            return { ok: false, error: { code: 'ATTACHMENT_MIGRATION_FAILED', message: '附件迁移时无法删除旧缓存键' } };
          }
          return {
            ok: true, hit: true, bytes: legacyBytes, path: currentPath,
            indexVersion: ATTACHMENT_LEGACY_VERSION_INDEX, migrated: true,
          };
        }
      }
    }
    return { ok: true, hit: false, path: currentPath, indexVersion: info.indexVersion };
  }

  async writeAttachment(
    principal: AgentDataPrincipal,
    tender: AttachmentTenderLike,
    attachmentId: string,
    name: string,
    bytes: Uint8Array,
    contentType = 'application/octet-stream',
  ): Promise<AttachmentWriteResult | { ok: false; error: { code: string; message: string } }> {
    const account = await this.account();
    if (!account.ok) return account;
    if (bytes.byteLength > this.maxStoreBytes) {
      return { ok: false, error: { code: 'ATTACHMENT_TOO_LARGE', message: '附件超过 2 MB，不写入本机缓存' } };
    }
    const accountKey = account.resolution.accountKey;
    const info = attachmentCacheVersionInfo(tender);
    const path = accountAttachmentPath(accountKey, tender.id, info.segment, attachmentId, name);
    const existing = this.lifecycle.getAttachmentIndex(accountKey, tender.id, attachmentId, info.indexVersion);
    const replacingPath = existing && existing.path !== path ? existing.path : undefined;
    const written = await this.agentData.write('tender-radar', path, nodeToBase64(bytes), principal);
    if (!written.ok) return { ok: false, error: written.error };
    if (replacingPath) {
      const oldRemoved = await this.deleteBytesResult(replacingPath, principal);
      if (!oldRemoved.ok) {
        // Roll back the new file; keep the old index row + bytes intact instead of leaving an orphan.
        await this.deleteBytes(path, principal);
        return {
          ok: false,
          error: { code: 'ATTACHMENT_OLD_COPY_DELETE_FAILED', message: '附件旧缓存删除失败，未覆盖索引' },
        };
      }
    }
    const at = this.now();
    this.lifecycle.upsertAttachmentIndex(accountKey, {
      tenderId: tender.id,
      attachmentId,
      attachmentsVersion: info.indexVersion,
      path,
      name,
      contentType,
      sizeBytes: bytes.byteLength,
      downloadedAt: at,
      lastAccessAt: at,
      superseded: 0,
      archivedOwner: tender.archiveState === 'archived' ? 1 : 0,
    });
    const hints = new Map<string, TenderVersionHint>();
    hints.set(tender.id, {
      attachmentsVersion: info.hasAttachmentsVersion ? info.indexVersion : null,
      version: typeof tender.version === 'number' && Number.isFinite(tender.version) ? tender.version : 0,
      ...(tender.archiveState ? { archiveState: tender.archiveState } : {}),
    });
    const cleanup = await this.cleanupAccount(accountKey, principal, 'write', { hints });
    return { ok: true, path, indexVersion: info.indexVersion, cleanup };
  }

  /**
   * Mark supersede/archive flags from current platform tender metadata and run
   * quota cleanup (active superseded copies follow policy; archived copies keep).
   */
  async syncTenderMetadata(
    principal: AgentDataPrincipal,
    tender: AttachmentSyncTenderLike,
  ): Promise<
    | { ok: true; flags: { updated: number; superseded: number; archived: number }; cleanup: AttachmentCleanupResult }
    | { ok: false; error: { code: string; message: string } }
  > {
    const account = await this.account();
    if (!account.ok) return account;
    const accountKey = account.resolution.accountKey;
    const flags = this.lifecycle.syncAttachmentFlags(accountKey, tender.id, {
      ...(Array.isArray(tender.attachments) ? { attachments: tender.attachments } : {}),
      ...(typeof tender.archiveState === 'string' ? { archiveState: tender.archiveState } : {}),
      ...(typeof tender.version === 'number' && Number.isFinite(tender.version) ? { version: tender.version } : {}),
      attachmentsVersion: typeof tender.attachmentsVersion === 'number' && Number.isFinite(tender.attachmentsVersion)
        ? tender.attachmentsVersion : null,
    });
    const hints = new Map<string, TenderVersionHint>();
    hints.set(tender.id, {
      attachmentsVersion: typeof tender.attachmentsVersion === 'number' && Number.isFinite(tender.attachmentsVersion)
        ? tender.attachmentsVersion : null,
      version: typeof tender.version === 'number' && Number.isFinite(tender.version) ? tender.version : 0,
      ...(tender.archiveState ? { archiveState: tender.archiveState } : {}),
    });
    const cleanup = await this.cleanupAccount(accountKey, principal, 'supersede', { hints });
    return { ok: true, flags, cleanup };
  }

  /** Read one exact indexed local copy (used for archived historical copies; never network). */
  async readLocalCopy(
    principal: AgentDataPrincipal,
    tenderId: string,
    attachmentId: string,
    attachmentsVersion: number,
  ): Promise<{ ok: true; hit: true; bytes: Uint8Array; contentType: string; name: string } | { ok: true; hit: false } | { ok: false; error: { code: string; message: string } }> {
    const account = await this.account();
    if (!account.ok) return account;
    const accountKey = account.resolution.accountKey;
    const row = this.lifecycle.getAttachmentIndex(accountKey, tenderId, attachmentId, attachmentsVersion);
    if (!row) return { ok: true, hit: false };
    const bytes = await this.readBytes(row.path, principal);
    if (!bytes) {
      this.lifecycle.deleteAttachmentIndex(accountKey, tenderId, attachmentId, attachmentsVersion);
      return { ok: true, hit: false };
    }
    this.lifecycle.touchAttachmentIndex(accountKey, tenderId, attachmentId, attachmentsVersion, this.now());
    return { ok: true, hit: true, bytes, contentType: row.contentType, name: row.name };
  }

  listTenderCopies(accountKey: string, tenderId: string): RadarAttachmentIndexRow[] {
    return this.lifecycle.listAttachmentIndex(accountKey, tenderId);
  }

  /** Cleanup deterministic ordering (design §7.2 rules 1–4). */
  async cleanupAccount(
    accountKey: string,
    principal: AgentDataPrincipal,
    reason: string,
    opts: { hints?: Map<string, TenderVersionHint> } = {},
  ): Promise<AttachmentCleanupResult> {
    const rows = [...this.lifecycle.listAttachmentIndex(accountKey)];
    let removedCount = 0;
    let removedBytes = 0;
    let failedCount = 0;
    const failureCodes: Record<string, number> = {};
    const failedKeys = new Set<string>();
    const rowKey = (row: RadarAttachmentIndexRow): string =>
      `${row.tenderId}\u0000${row.attachmentId}\u0000${row.attachmentsVersion}`;
    const noteFailure = (code: string): void => {
      failedCount += 1;
      failureCodes[code] = (failureCodes[code] ?? 0) + 1;
    };

    const hints = new Map<string, TenderVersionHint>();
    for (const info of this.lifecycle.listTenderAttachmentVersionInfo(accountKey)) {
      hints.set(info.tenderId, {
        attachmentsVersion: info.attachmentsVersion,
        version: info.version,
        archiveState: info.archiveState,
      });
    }
    for (const [tenderId, hint] of opts.hints ?? []) {
      const existing = hints.get(tenderId);
      hints.set(tenderId, { ...existing, ...hint });
    }

    const groupMax = new Map<string, number>();
    for (const row of rows) {
      const key = `${row.tenderId}\u0000${row.attachmentId}`;
      const current = groupMax.get(key);
      const version = versionKeyOf(row);
      if (current === undefined || version > current) groupMax.set(key, version);
    }
    const isCurrent = (row: RadarAttachmentIndexRow): boolean => {
      const hint = hints.get(row.tenderId);
      if (hint) {
        const hasAttachmentVersion = typeof hint.attachmentsVersion === 'number' && Number.isFinite(hint.attachmentsVersion);
        if (hasAttachmentVersion) return row.attachmentsVersion === hint.attachmentsVersion;
        if (typeof hint.version === 'number' && Number.isFinite(hint.version)) {
          return row.attachmentsVersion === ATTACHMENT_LEGACY_VERSION_INDEX && fallbackPathVersion(row.path) === hint.version;
        }
      }
      const max = groupMax.get(`${row.tenderId}\u0000${row.attachmentId}`);
      if (max === undefined) return true;
      return row.attachmentsVersion >= 0
        ? row.attachmentsVersion === max
        : fallbackPathVersion(row.path) === max;
    };

    const totals = () => {
      let activeBytes = 0;
      let archiveBytes = 0;
      let remainingBytes = 0;
      for (const row of rows) {
        remainingBytes += row.sizeBytes;
        if (row.archivedOwner === 1) archiveBytes += row.sizeBytes;
        else activeBytes += row.sizeBytes;
      }
      return { activeBytes, archiveBytes, remainingBytes, count: rows.length };
    };
    const removeRow = async (row: RadarAttachmentIndexRow): Promise<boolean> => {
      const key = rowKey(row);
      if (failedKeys.has(key)) return false;
      // Bytes first: only a confirmed delete (or NOT_FOUND) may remove the index row.
      // On failure keep both row and bytes so the next cleanup/retry can still see them.
      const deleted = await this.deleteBytesResult(row.path, principal);
      if (!deleted.ok) {
        failedKeys.add(key);
        noteFailure(deleted.code);
        return false;
      }
      const index = rows.findIndex((entry) => entry.accountKey === row.accountKey && entry.tenderId === row.tenderId
        && entry.attachmentId === row.attachmentId && entry.attachmentsVersion === row.attachmentsVersion);
      if (index >= 0) rows.splice(index, 1);
      this.lifecycle.deleteAttachmentIndex(accountKey, row.tenderId, row.attachmentId, row.attachmentsVersion);
      failedKeys.delete(key);
      removedCount += 1;
      removedBytes += row.sizeBytes;
      return true;
    };

    // Rule 1: non-archived historical versions beyond KEEP (oldest first, superseded preferred).
    const groups = new Map<string, RadarAttachmentIndexRow[]>();
    for (const row of rows) {
      const key = `${row.tenderId}\u0000${row.attachmentId}`;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
    for (const groupRows of groups.values()) {
      const activeRows = groupRows.filter((row) => row.archivedOwner === 0);
      if (!activeRows.length) continue;
      const historical = activeRows.filter((row) => !isCurrent(row));
      if (historical.length <= this.oldVersionKeep) continue;
      historical.sort((a, b) => b.superseded - a.superseded || a.downloadedAt - b.downloadedAt || oldestAccess(a, b));
      const excess = historical.length - this.oldVersionKeep;
      for (const victim of historical.slice(0, excess)) {
        if (!(await removeRow(victim))) break;
      }
    }

    const activeRowsOf = () => rows.filter((row) => row.archivedOwner === 0);
    const archiveRowsOf = () => rows.filter((row) => row.archivedOwner === 1);

    // Rule 2: active quota (bytes) and total file count cleanup; archive is lower priority.
    let safety = rows.length + 1;
    while (safety-- > 0) {
      const totalsNow = totals();
      if (totalsNow.activeBytes <= this.cacheMaxBytes && totalsNow.count <= this.maxFiles) break;
      const active = activeRowsOf().filter((row) => !failedKeys.has(rowKey(row)));
      const nonCurrent = active.filter((row) => !isCurrent(row) || row.superseded === 1).sort(oldestAccess);
      let victim: RadarAttachmentIndexRow | undefined = nonCurrent[0];
      if (!victim && totalsNow.activeBytes > this.cacheMaxBytes) {
        victim = active.slice().sort(oldestAccess)[0];
      }
      if (!victim) break;
      if (!(await removeRow(victim)) && !failedKeys.has(rowKey(victim))) break;
    }

    // Rule 3: archived lower-priority cleanup (historical/superseded first, then current).
    safety = rows.length + 1;
    while (safety-- > 0) {
      const totalsNow = totals();
      const overArchive = totalsNow.archiveBytes > this.archiveMaxBytes;
      const overTotal = totalsNow.remainingBytes > this.totalMaxBytes;
      const overFiles = totalsNow.count > this.maxFiles;
      if (!overArchive && !overTotal && !overFiles) break;
      const archive = archiveRowsOf().filter((row) => !failedKeys.has(rowKey(row)));
      const nonCurrent = archive.filter((row) => !isCurrent(row) || row.superseded === 1).sort(oldestAccess);
      const victim = nonCurrent[0] ?? archive.slice().sort(oldestAccess)[0];
      if (!victim) break;
      await removeRow(victim);
    }

    // Rule 4: final hard total constraint.
    safety = rows.length + 1;
    while (safety-- > 0) {
      const totalsNow = totals();
      if (totalsNow.remainingBytes <= this.totalMaxBytes && totalsNow.count <= this.maxFiles) break;
      const sorted = rows.filter((row) => !failedKeys.has(rowKey(row))).sort((a, b) => {
        const aHistoric = (!isCurrent(a) || a.superseded === 1) ? 0 : 1;
        const bHistoric = (!isCurrent(b) || b.superseded === 1) ? 0 : 1;
        return aHistoric - bHistoric || b.archivedOwner - a.archivedOwner || oldestAccess(a, b);
      });
      const victim = sorted[0];
      if (!victim) break;
      await removeRow(victim);
    }

    const final = totals();
    const result: AttachmentCleanupResult = {
      removedCount,
      removedBytes,
      remainingCount: final.count,
      remainingBytes: final.remainingBytes,
      activeBytes: final.activeBytes,
      archiveBytes: final.archiveBytes,
      failedCount,
      ok: failedCount === 0,
      ...(Object.keys(failureCodes).length ? { failureCodes } : {}),
    };
    this.recordLog(accountKey, reason, result);
    return result;
  }

  async cleanupCurrentAccount(
    principal: AgentDataPrincipal,
    reason = 'manual',
  ): Promise<AttachmentCleanupLog | null> {
    const resolution = this.resolveAccount();
    if (resolution.state === 'unconfirmed') return null;
    const result = await this.cleanupAccount(resolution.accountKey, principal, reason);
    return { ...result, reason, at: this.now() };
  }

  getLastCleanup(accountKey?: string): AttachmentCleanupLog | undefined {
    if (accountKey) return this.cleanupLogs.get(accountKey);
    const values = [...this.cleanupLogs.values()];
    return values.at(-1);
  }

  /** Startup background idle cleanup once (design §7.2 trigger). */
  scheduleIdleCleanup(principalProvider: () => AgentDataPrincipal | undefined, delayMs = 1500): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const principal = principalProvider();
      if (!principal) return;
      void this.cleanupCurrentAccount(principal, 'startup').catch(() => undefined);
    }, delayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  }

  /** Delete one tender's cached bytes + index rows (deleted/excluded removed, design §3.4). */
  async clearTenderAttachments(
    accountKey: string,
    tenderId: string,
    principal: AgentDataPrincipal,
    reason = 'tender-removed',
  ): Promise<{ ok: boolean; removedCount: number; removedBytes: number; failedCount: number; failureCodes?: Record<string, number> }> {
    const rows = this.lifecycle.listAttachmentIndex(accountKey, tenderId);
    const failureCodes: Record<string, number> = {};
    let failedCount = 0;
    const noteFailure = (code: string): void => {
      failedCount += 1;
      failureCodes[code] = (failureCodes[code] ?? 0) + 1;
    };
    for (const row of rows) {
      const deleted = await this.deleteBytesResult(row.path, principal);
      if (!deleted.ok) noteFailure(deleted.code);
    }
    const tenderDir = `${accountAttachmentRoot(accountKey)}/${encodeURIComponent(tenderId)}`;
    if (failedCount === 0) {
      const dirResult = await this.deletePathBestEffort(tenderDir, principal);
      if (!dirResult.ok) noteFailure(dirResult.code);
    }
    const legacyTenderDir = `${LEGACY_ATTACHMENT_ROOT}/${encodeURIComponent(tenderId)}`;
    if (failedCount === 0) {
      // Best-effort legacy unowned path cleanup for the removed tender; another account cannot own it.
      const legacyResult = await this.deletePathBestEffort(legacyTenderDir, principal);
      if (!legacyResult.ok) noteFailure(legacyResult.code);
    }
    const totalBytes = rows.reduce((sum, row) => sum + row.sizeBytes, 0);
    if (failedCount === 0) {
      this.lifecycle.deleteTenderAttachmentIndex(accountKey, tenderId);
      this.recordLog(accountKey, reason, {
        removedCount: rows.length,
        removedBytes: totalBytes,
        remainingCount: 0,
        remainingBytes: 0,
        activeBytes: 0,
        archiveBytes: 0,
        failedCount: 0,
        ok: true,
      });
      return { ok: true, removedCount: rows.length, removedBytes: totalBytes, failedCount: 0 };
    }
    // Keep every index row when any byte delete failed; retry will see NOT_FOUND for already-removed files.
    const remaining = this.lifecycle.listAttachmentIndex(accountKey, tenderId);
    const remainingBytes = remaining.reduce((sum, row) => sum + row.sizeBytes, 0);
    this.recordLog(accountKey, reason, {
      removedCount: 0,
      removedBytes: 0,
      remainingCount: remaining.length,
      remainingBytes,
      activeBytes: remaining.filter((row) => row.archivedOwner === 0).reduce((sum, row) => sum + row.sizeBytes, 0),
      archiveBytes: remaining.filter((row) => row.archivedOwner === 1).reduce((sum, row) => sum + row.sizeBytes, 0),
      failedCount,
      ok: false,
      failureCodes,
    });
    return { ok: false, removedCount: 0, removedBytes: 0, failedCount, failureCodes };
  }

  /** Delete one account's cached bytes + index rows (logout/switch/removed). */
  async clearAccountAttachments(accountKey: string, principal: AgentDataPrincipal, reason = 'logout'): Promise<void> {
    const rows = this.lifecycle.listAttachmentIndex(accountKey);
    const totalBytes = rows.reduce((sum, row) => sum + row.sizeBytes, 0);
    const root = accountAttachmentRoot(accountKey);
    const result = await this.deletePathBestEffort(root, principal);
    if (!result.ok) {
      this.recordLog(accountKey, reason, {
        removedCount: 0,
        removedBytes: 0,
        remainingCount: rows.length,
        remainingBytes: totalBytes,
        activeBytes: rows.filter((row) => row.archivedOwner === 0).reduce((sum, row) => sum + row.sizeBytes, 0),
        archiveBytes: rows.filter((row) => row.archivedOwner === 1).reduce((sum, row) => sum + row.sizeBytes, 0),
        failedCount: 1,
        ok: false,
        failureCodes: { [result.code]: 1 },
      });
      throw Object.assign(new Error('agent-data account attachment cleanup failed'), { code: result.code });
    }
    this.lifecycle.deleteAccountAttachmentIndex(accountKey);
    this.recordLog(accountKey, reason, {
      removedCount: rows.length,
      removedBytes: totalBytes,
      remainingCount: 0,
      remainingBytes: 0,
      activeBytes: 0,
      archiveBytes: 0,
      failedCount: 0,
      ok: true,
    });
  }

  /** Delete every unowned legacy path under `radar-cache/attachments/**`. */
  async clearLegacyPaths(principal: AgentDataPrincipal): Promise<void> {
    const result = await this.agentData.delete('tender-radar', LEGACY_ATTACHMENT_ROOT, principal);
    if (!result.ok && result.error.code !== 'NOT_FOUND') {
      throw Object.assign(new Error(result.error.message), { code: result.error.code });
    }
  }

  /** Alias: deterministic quota cleanup for one account. */
  async cleanup(
    accountKey: string,
    principal: AgentDataPrincipal,
    reason = 'manual',
    opts: { hints?: Map<string, TenderVersionHint> } = {},
  ): Promise<AttachmentCleanupResult> {
    return this.cleanupAccount(accountKey, principal, reason, opts);
  }

  /** Alias: enforce quota for one account. */
  async enforceQuota(accountKey: string, principal: AgentDataPrincipal, reason = 'manual'): Promise<AttachmentCleanupResult> {
    return this.cleanupAccount(accountKey, principal, reason);
  }

  /** Alias: read + mark supersede/archive flags from tender metadata. */
  async syncTenderAttachments(
    principal: AgentDataPrincipal,
    tender: AttachmentSyncTenderLike,
  ): Promise<
    | { ok: true; flags: { updated: number; superseded: number; archived: number }; cleanup: AttachmentCleanupResult }
    | { ok: false; error: { code: string; message: string } }
  > {
    return this.syncTenderMetadata(principal, tender);
  }

  /** Alias: clear one tender's index + bytes. */
  async clearTender(
    accountKey: string,
    tenderId: string,
    principal: AgentDataPrincipal,
    reason = 'tender-removed',
  ): Promise<{ ok: boolean; removedCount: number; removedBytes: number; failedCount: number; failureCodes?: Record<string, number> }> {
    return this.clearTenderAttachments(accountKey, tenderId, principal, reason);
  }

  /** Existing legacy path helper kept for callers reading the current miss key. */
  legacyPathFor(tender: AttachmentTenderLike, attachmentId: string, name: string): string {
    const version = typeof tender.version === 'number' && Number.isFinite(tender.version) ? tender.version : 0;
    return legacyAttachmentPath(tender.id, version, attachmentId, name);
  }
}
