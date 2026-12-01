/**
 * 版本回看（数据）— 恢复动作的回归。
 *
 * 「恢复这一版」必须写成新的当前内容 + 留一条新版本：先给恢复前的当前稿留快照，
 * 再把目标版本的内容写回，最后以恢复后的状态收一条新版本。任何一步失败都不能
 * 静默覆盖历史（审计 §4 差距 8）。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  loadIndex,
  restoreFile,
  restoreVersion,
  snapshot,
  snapshotIfChanged,
} from '../agents/bid-writing/surface/version-store.js';

afterEach(() => {
  delete (window as any).sparkii;
});

function makeStore(files: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(files));
  const api = {
    workspaceRead: vi.fn(async ({ path }: { path: string }) => (store.has(path)
      ? { ok: true, op: 'read', path, content: store.get(path) }
      : { ok: false, code: 'INVALID', reason: 'missing' })),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      store.set(path, content);
      return { ok: true, op: 'write', path };
    }),
  };
  (window as any).sparkii = api;
  return { store, api };
}

const INDEX = 'output/versions/index.json';

describe('snapshot', () => {
  it('records the snapshot size so the version list can show it', async () => {
    const { store } = makeStore({});
    const meta = await snapshot('s1', { '01-投标函.md': '一二三四五', '03-技术方案.md': '六七八' }, '初稿');
    expect(meta).not.toBeNull();
    expect(meta!.bytes).toBe(24); // 8 个汉字 = 24 UTF-8 bytes
    expect(store.get('output/versions/v1/01-投标函.md')).toBe('一二三四五');
    expect(JSON.parse(store.get(INDEX)!)[0].bytes).toBe(24);
  });

  it('does not append a version when nothing changed', async () => {
    makeStore({});
    await snapshot('s1', { '01-投标函.md': '同一份内容' }, '初稿');
    const again = await snapshotIfChanged('s1', { '01-投标函.md': '同一份内容' }, '恢复前');
    expect(again!.version).toBe(1);
    expect(await loadIndex('s1')).toHaveLength(1);
  });
});

describe('restoreVersion', () => {
  it('writes the old text back as the new current content and appends a version', async () => {
    const { store } = makeStore({
      [INDEX]: JSON.stringify([
        { version: 1, createdAt: 1, note: '初稿', files: { '01-投标函.md': 'h1' } },
      ]),
      'output/versions/v1/01-投标函.md': '第一版投标函',
    });
    const written = new Map<string, string>([['01-投标函.md', '现在的投标函']]);
    const write = vi.fn(async (path: string, text: string) => {
      written.set(path, text);
      return true;
    });

    const out = await restoreVersion('s1', 1, { '01-投标函.md': '现在的投标函' }, write, '恢复到 v1');

    expect(out.ok).toBe(true);
    expect(out.restored).toEqual(['01-投标函.md']);
    expect(written.get('01-投标函.md')).toBe('第一版投标函');
    const index = await loadIndex('s1');
    // v1 仍在历史里（没有被改写），末尾多一条「恢复到 v1」的新版本。
    expect(index.map((v) => v.version)).toEqual([1, 2, 3]);
    expect(index[1].note).toBe('恢复 v1 前的当前稿');
    expect(index[2].note).toBe('恢复到 v1');
    expect(store.get('output/versions/v3/01-投标函.md')).toBe('第一版投标函');
  });

  it('keeps the pre-restore manuscript recoverable (no silent overwrite)', async () => {
    makeStore({
      [INDEX]: JSON.stringify([
        { version: 1, createdAt: 1, note: '初稿', files: { '01-投标函.md': 'h1' } },
      ]),
      'output/versions/v1/01-投标函.md': '第一版投标函',
    });
    const write = vi.fn(async () => true);
    const out = await restoreVersion('s1', 1, { '01-投标函.md': '现在的投标函' }, write, '恢复到 v1');
    expect(out.ok).toBe(true);
    const before = await loadIndex('s1');
    // 恢复前的那份稿子还回得去。
    const preVersion = before.find((v) => v.note === '恢复 v1 前的当前稿')!.version;
    expect(await restoreFile('s1', preVersion, '01-投标函.md')).toBe('现在的投标函');
  });

  it('fails closed when the target version never had the file', async () => {
    makeStore({
      [INDEX]: JSON.stringify([
        { version: 1, createdAt: 1, note: '初稿', files: { '01-投标函.md': 'h1' } },
      ]),
      'output/versions/v1/01-投标函.md': '第一版投标函',
    });
    const write = vi.fn(async () => true);
    const out = await restoreVersion('s1', 1, { '09-附件.md': '不在快照里的文件' }, write, '恢复到 v1');
    expect(out.ok).toBe(true);
    expect(out.restored).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });
});
