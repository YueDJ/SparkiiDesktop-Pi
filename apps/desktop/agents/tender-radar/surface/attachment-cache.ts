import type { Tender } from '@sparkii/connectors';
import { TenderRadarError } from '@sparkii/connectors/src/tender-radar/index.js';

export interface AttachmentReadBytes {
  name: string;
  bytes: Uint8Array;
  contentType?: string;
  warning?: string;
}

export interface LocalActionResponse {
  ok: boolean;
  data?: unknown;
  error?: string | { code?: string; message?: string };
}
export type LocalActionCaller = (
  service: string,
  action: string,
  args?: Record<string, unknown>,
) => Promise<LocalActionResponse>;

export interface AttachmentCopyRef {
  attachmentId: string;
  attachmentsVersion: number;
  name: string;
  contentType: string;
}

export function attachmentBytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

export function attachmentBase64ToBytes(content: string): Uint8Array {
  const binary = atob(content);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function legacyAttachmentCachePath(tenderId: string, tenderVersion: number, attachmentId: string, name: string): string {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? 'bin';
  return `radar-cache/attachments/${encodeURIComponent(tenderId)}/v${tenderVersion}/${encodeURIComponent(attachmentId)}.${ext}`;
}

export function teamAttachmentTenderMeta(item: Tender): Record<string, unknown> {
  return {
    id: item.id,
    version: item.version,
    ...(typeof item.attachmentsVersion === 'number' ? { attachmentsVersion: item.attachmentsVersion } : { attachmentsVersion: null }),
    ...(typeof item.archiveState === 'string' ? { archiveState: item.archiveState } : {}),
  };
}

export function isAttachmentMissingError(reason: unknown): boolean {
  const code = reason instanceof TenderRadarError ? reason.code : undefined;
  const status = reason !== null && typeof reason === 'object' && 'status' in reason
    ? Number((reason as { status?: unknown }).status) : undefined;
  return code === 'NOT_FOUND' || status === 404;
}

/**
 * Index-driven team attachment read flow (desktop design §7.2):
 * 1) main index current key -> bytes (no network);
 * 2) miss -> network GET bytes;
 * 3) <=2MB -> main writes new version key + upsert index + quota cleanup (>2MB never stored);
 * 4) missing platform attachment (404) is a platform state, not a network error.
 */
export async function readTeamAttachmentBytes(opts: {
  item: Tender;
  attachmentId: string;
  file: { name: string; contentType?: string };
  localAction?: LocalActionCaller;
  legacyPath: string;
  legacyRead?: (path: string) => Promise<{ ok: boolean; content?: string }>;
  legacyWrite?: (path: string, content: string) => Promise<unknown>;
  getNetworkBytes: (tenderId: string, attachmentId: string) => Promise<Uint8Array>;
  onCacheWritten?: () => void;
}): Promise<AttachmentReadBytes> {
  const { item, attachmentId, file, localAction } = opts;
  const contentType = typeof file.contentType === 'string' && file.contentType ? file.contentType : undefined;
  const displayContentType = contentType ?? 'application/octet-stream';
  const tenderMeta = teamAttachmentTenderMeta(item);
  let mainCache = false;
  if (localAction) {
    const result = await localAction('tender-radar', 'attachment.read', {
      tender: tenderMeta, attachmentId, name: file.name, ...(contentType ? { contentType } : {}),
    });
    if (result.ok && result.data && typeof result.data === 'object'
      && typeof (result.data as { hit?: unknown }).hit === 'boolean') {
      mainCache = true;
      const data = result.data as { hit: boolean; bytes?: string };
      if (data.hit && typeof data.bytes === 'string') {
        return { name: file.name, bytes: attachmentBase64ToBytes(data.bytes), contentType };
      }
    } else if (!result.ok) {
      const code = typeof result.error === 'object' ? result.error?.code : undefined;
      const message = typeof result.error === 'object' ? result.error?.message
        : typeof result.error === 'string' ? result.error : undefined;
      // Older shells/tests without a wired main attachment cache fall back to the legacy direct path.
      if (code && code !== 'UNAVAILABLE') throw new Error(message || '附件读取失败');
    }
  }
  if (!mainCache && opts.legacyRead) {
    try {
      const cached = await opts.legacyRead(opts.legacyPath);
      if (cached.ok && typeof cached.content === 'string') {
        return { name: file.name, bytes: attachmentBase64ToBytes(cached.content), contentType };
      }
    } catch { /* cache miss is expected */ }
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await opts.getNetworkBytes(item.id, attachmentId));
  } catch (reason) {
    if (isAttachmentMissingError(reason)) throw new Error('平台未提供该附件（已清空或已替换）');
    throw reason;
  }
  let warning: string | undefined;
  if (bytes.length <= 2 * 1024 * 1024) {
    if (mainCache && localAction) {
      try {
        const result = await localAction('tender-radar', 'attachment.store', {
          tender: tenderMeta, attachmentId, name: file.name, contentType: displayContentType,
          bytes: attachmentBytesToBase64(bytes),
        });
        if (result.ok && result.data && typeof result.data === 'object'
          && (result.data as { cleanupFailed?: unknown }).cleanupFailed === true) {
          warning = '附件已读取，但本机旧缓存清理失败；可稍后再次读取以重试清理。';
        }
        opts.onCacheWritten?.();
      } catch { /* cache is best-effort; the next open refetches */ }
    } else if (!mainCache && opts.legacyWrite) {
      try {
        await opts.legacyWrite(opts.legacyPath, attachmentBytesToBase64(bytes));
      } catch { /* cache is best-effort; the next open refetches */ }
    }
  }
  return { name: file.name, bytes, contentType, ...(warning ? { warning } : {}) };
}

/** Read an archived/historical local copy only; never touches the network. */
export async function readLocalAttachmentCopyBytes(opts: {
  tenderId: string;
  copy: AttachmentCopyRef;
  localAction?: LocalActionCaller;
  onCacheTouched?: () => void;
}): Promise<AttachmentReadBytes> {
  if (!opts.localAction) throw new Error('平台未提供该附件（已清空或已替换）');
  const result = await opts.localAction('tender-radar', 'attachment.read-copy', {
    tenderId: opts.tenderId, attachmentId: opts.copy.attachmentId, attachmentsVersion: opts.copy.attachmentsVersion,
  });
  if (result.ok && result.data && typeof result.data === 'object'
    && (result.data as { hit?: unknown }).hit === true
    && typeof (result.data as { bytes?: unknown }).bytes === 'string') {
    const data = result.data as { bytes: string; contentType?: string; name?: string };
    opts.onCacheTouched?.();
    return {
      name: opts.copy.name,
      bytes: attachmentBase64ToBytes(data.bytes),
      contentType: typeof data.contentType === 'string' ? data.contentType : opts.copy.contentType,
    };
  }
  throw new Error('平台未提供该附件（已清空或已替换）');
}
