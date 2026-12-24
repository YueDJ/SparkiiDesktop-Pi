import { attachmentVersionKey } from '@sparkii/connectors';
import type { AgentDataPrincipal, AgentDataService } from './agent-data-service.js';
import type { RadarLifecycleService } from './radar-lifecycle-service.js';
import type { RadarAccountResolution } from './tender-radar-account.js';

export const LEGACY_ATTACHMENT_ROOT = 'radar-cache/attachments';
export const ATTACHMENT_ACCOUNT_ROOT = 'radar-cache/accounts';
export const ATTACHMENT_LEGACY_VERSION_INDEX = -1;

export interface AttachmentTenderLike {
  id: string;
  version?: number;
  attachmentsVersion?: number | null;
  archiveState?: string;
}

export interface AttachmentVersionInfo {
  segment: string;
  /** Numeric attachmentsVersion for the index; -1 when falling back to v<version>. */
  indexVersion: number;
  /** True when a finite numeric attachmentsVersion was present (including 0). */
  hasAttachmentsVersion: boolean;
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

export interface TenderRadarAttachmentCacheOptions {
  agentData: AgentDataService;
  lifecycle: RadarLifecycleService;
  resolveAccount?: () => RadarAccountResolution;
  now?: () => number;
}

export type AttachmentReadResult =
  | { ok: true; hit: true; bytes: Uint8Array; path: string; indexVersion: number; migrated?: boolean }
  | { ok: true; hit: false; path: string; indexVersion: number }
  | { ok: false; error: { code: string; message: string } };

const unconfirmed = (): { ok: false; error: { code: string; message: string } } => ({
  ok: false, error: { code: 'IDENTITY_UNCONFIRMED', message: '当前账号尚未确认，请联网后重试' },
});

function nodeToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}
function nodeFromBase64(content: string): Uint8Array {
  return new Uint8Array(Buffer.from(content, 'base64'));
}

/**
 * Account-rooted attachment cache + index + legacy unowned-path ownership
 * (desktop design §7.1 / §7.2; key/index/ownership only — quota cleanup is P1-5).
 */
export class TenderRadarAttachmentCache {
  private readonly agentData: AgentDataService;
  private readonly lifecycle: RadarLifecycleService;
  private readonly resolveAccount: () => RadarAccountResolution;
  private readonly now: () => number;

  constructor(options: TenderRadarAttachmentCacheOptions) {
    this.agentData = options.agentData;
    this.lifecycle = options.lifecycle;
    this.resolveAccount = options.resolveAccount ?? (() => ({ state: 'local', accountKey: 'local' }));
    this.now = options.now ?? (() => Date.now());
  }

  private async account(principal: AgentDataPrincipal): Promise<{ ok: true; resolution: RadarAccountResolution & { accountKey: string } } | { ok: false; error: { code: string; message: string } }> {
    void principal;
    const resolution = this.resolveAccount();
    if (resolution.state === 'unconfirmed') return unconfirmed();
    return { ok: true, resolution };
  }

  private async readBytes(path: string, principal: AgentDataPrincipal): Promise<Uint8Array | null> {
    const result = await this.agentData.read('tender-radar', path, principal);
    if (!result.ok || typeof result.content !== 'string') return null;
    try { return nodeFromBase64(result.content); } catch { return null; }
  }

  async readAttachment(
    principal: AgentDataPrincipal,
    tender: AttachmentTenderLike,
    attachmentId: string,
    name: string,
    contentType = 'application/octet-stream',
  ): Promise<AttachmentReadResult> {
    const account = await this.account(principal);
    if (!account.ok) return account;
    const accountKey = account.resolution.accountKey;
    const info = attachmentCacheVersionInfo(tender);
    const currentPath = accountAttachmentPath(accountKey, tender.id, info.segment, attachmentId, name);

    const indexed = this.lifecycle.getAttachmentIndex(accountKey, tender.id, attachmentId, info.indexVersion);
    if (indexed) {
      // Fallback v<version> rows all share attachments_version=-1; the path is part of the key.
      // A path mismatch (version bumped) is a miss and drops the stale index row.
      if (indexed.path !== currentPath) {
        this.lifecycle.deleteAttachmentIndex(accountKey, tender.id, attachmentId, info.indexVersion);
      } else {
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
            await this.agentData.delete('tender-radar', currentPath, principal).catch(() => undefined);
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
  ): Promise<{ ok: true; path: string; indexVersion: number } | { ok: false; error: { code: string; message: string } }> {
    const account = await this.account(principal);
    if (!account.ok) return account;
    const accountKey = account.resolution.accountKey;
    const info = attachmentCacheVersionInfo(tender);
    const path = accountAttachmentPath(accountKey, tender.id, info.segment, attachmentId, name);
    const written = await this.agentData.write('tender-radar', path, nodeToBase64(bytes), principal);
    if (!written.ok) return { ok: false, error: written.error };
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
    return { ok: true, path, indexVersion: info.indexVersion };
  }

  /** Delete one account's cached bytes + index rows (logout/switch/removed). */
  async clearAccountAttachments(accountKey: string, principal: AgentDataPrincipal): Promise<void> {
    this.lifecycle.deleteAccountAttachmentIndex(accountKey);
    const root = accountAttachmentRoot(accountKey);
    const result = await this.agentData.delete('tender-radar', root, principal);
    if (!result.ok && result.error.code !== 'NOT_FOUND') {
      throw Object.assign(new Error(result.error.message), { code: result.error.code });
    }
  }

  /** Delete one tender's cached bytes + index rows (removed/deleted/conflict deleted). */
  async clearTenderAttachments(accountKey: string, tenderId: string, principal: AgentDataPrincipal): Promise<void> {
    this.lifecycle.deleteTenderAttachmentIndex(accountKey, tenderId);
    const root = `${accountAttachmentRoot(accountKey)}/${encodeURIComponent(tenderId)}`;
    const result = await this.agentData.delete('tender-radar', root, principal);
    if (!result.ok && result.error.code !== 'NOT_FOUND') {
      throw Object.assign(new Error(result.error.message), { code: result.error.code });
    }
  }

  /** Delete every unowned legacy path under `radar-cache/attachments/**`. */
  async clearLegacyPaths(principal: AgentDataPrincipal): Promise<void> {
    const result = await this.agentData.delete('tender-radar', LEGACY_ATTACHMENT_ROOT, principal);
    if (!result.ok && result.error.code !== 'NOT_FOUND') {
      throw Object.assign(new Error(result.error.message), { code: result.error.code });
    }
  }

  /** Existing legacy path helper kept for callers reading the current miss key. */
  legacyPathFor(tender: AttachmentTenderLike, attachmentId: string, name: string): string {
    const version = typeof tender.version === 'number' && Number.isFinite(tender.version) ? tender.version : 0;
    return legacyAttachmentPath(tender.id, version, attachmentId, name);
  }
}

