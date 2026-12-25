import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DOCUMENT_GRANT_TTL_MS,
  grantDocumentPath,
  isDocumentPathAllowed,
  readGrantedDocumentBytes,
  resetGrantedDocumentPaths,
} from '../electron/main/document-bytes.js';
import { createSessionDocumentAccess } from '../electron/main/session-document-access.js';

afterEach(() => {
  resetGrantedDocumentPaths();
  vi.useRealTimers();
});

describe('session document access reauthorization (grant TTL recovery)', () => {
  it('re-authorizes a remembered path for the same session after drop TTL expiry, never arbitrary paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-doc-access-'));
    const doc = join(dir, '合同.pdf');
    const other = join(dir, 'other.pdf');
    await writeFile(doc, '%PDF-1.4');
    await writeFile(other, '%PDF-1.4');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T00:00:00.000Z'));

    const access = createSessionDocumentAccess();
    grantDocumentPath(doc, 'drop', { ttlMs: 1000 });
    access.remember('session-1', doc);
    expect(isDocumentPathAllowed(doc, {})).toBe(true);
    await expect(readGrantedDocumentBytes(doc, {})).resolves.toMatchObject({ kind: 'pdf', fileName: '合同.pdf' });

    vi.advanceTimersByTime(1001);
    expect(isDocumentPathAllowed(doc, {})).toBe(false);
    await expect(readGrantedDocumentBytes(doc, {})).resolves.toEqual({ error: 'denied' });

    // 其它会话/任意未记住路径不能借 reauthorize 获得授权
    expect(access.reauthorize('session-other', doc)).toBe(false);
    expect(access.reauthorize('session-1', other)).toBe(false);
    await expect(readGrantedDocumentBytes(doc, {})).resolves.toEqual({ error: 'denied' });
    await expect(readGrantedDocumentBytes(other, {})).resolves.toEqual({ error: 'denied' });

    // 同一会话曾经成功访问过的路径可恢复（process 内长期审核/继续/预览）
    expect(access.reauthorize('session-1', doc)).toBe(true);
    await expect(readGrantedDocumentBytes(doc, {})).resolves.toMatchObject({ kind: 'pdf', fileName: '合同.pdf' });
    await expect(readGrantedDocumentBytes(other, {})).resolves.toEqual({ error: 'denied' });
  });

  it('chooser grants stay valid for the process lifetime (no TTL regression)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-doc-chooser-'));
    const doc = join(dir, 'chosen.pdf');
    await writeFile(doc, '%PDF-1.4');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T00:00:00.000Z'));
    grantDocumentPath(doc, 'chooser');
    vi.advanceTimersByTime(DOCUMENT_GRANT_TTL_MS * 3);
    expect(isDocumentPathAllowed(doc, {})).toBe(true);
    await expect(readGrantedDocumentBytes(doc, {})).resolves.toMatchObject({ kind: 'pdf', fileName: 'chosen.pdf' });
  });

  it('review re-grants are process-lifetime valid and clearable per session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-doc-review-'));
    const doc = join(dir, 'review.pdf');
    await writeFile(doc, '%PDF-1.4');
    const access = createSessionDocumentAccess();
    access.remember('session-r', doc);
    expect(access.reauthorize('session-r', doc)).toBe(true);
    access.clear('session-r');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T00:00:00.000Z'));
    vi.advanceTimersByTime(DOCUMENT_GRANT_TTL_MS * 2);
    await expect(readGrantedDocumentBytes(doc, {})).resolves.toMatchObject({ kind: 'pdf', fileName: 'review.pdf' });
    expect(access.reauthorize('session-r', doc)).toBe(false);
  });
});
