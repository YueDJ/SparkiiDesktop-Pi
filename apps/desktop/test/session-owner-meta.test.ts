import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from './support/remove-temp-tree.js';
import {
  CONTRACT_SESSION_OWNER_SCHEMA_VERSION,
  deleteContractSessionOwnerRecord,
  readContractSessionOwnerRecord,
  writeContractSessionOwnerRecord,
} from '../electron/main/contract-review/session-owner-meta.js';
import {
  normalizeContractOwnerPayload,
  resolveContractSessionOwnerFromStores,
  sessionIdCandidatesFromPiFile,
} from '../electron/main/contract-review/session-owner.js';

describe('contract session owner metadata', () => {
  it('atomically persists schemaVersion/sessionId/userKey/scopeKey/createdAt and deletes cleanly', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'owner-meta-'));
    try {
      expect(await readContractSessionOwnerRecord(dataDir, 'session-1')).toBeNull();
      await writeContractSessionOwnerRecord(dataDir, {
        sessionId: 'session-1',
        userKey: 'aaaaaaaaaaaaaaaa',
        scopeKey: 'aaaaaaaaaaaaaaaa',
        createdAt: '2026-12-25T00:00:00.000Z',
      });
      expect(await readContractSessionOwnerRecord(dataDir, 'session-1')).toEqual({
        schemaVersion: CONTRACT_SESSION_OWNER_SCHEMA_VERSION,
        sessionId: 'session-1',
        userKey: 'aaaaaaaaaaaaaaaa',
        scopeKey: 'aaaaaaaaaaaaaaaa',
        createdAt: '2026-12-25T00:00:00.000Z',
      });
      // 覆盖写仍走临时文件 rename，不留 .tmp 残骸
      await writeContractSessionOwnerRecord(dataDir, {
        sessionId: 'session-1',
        userKey: 'bbbbbbbbbbbbbbbb',
        scopeKey: 'local',
      });
      const updated = await readContractSessionOwnerRecord(dataDir, 'session-1');
      expect(updated).toMatchObject({ userKey: 'bbbbbbbbbbbbbbbb', scopeKey: 'local' });
      expect(updated?.createdAt).toBeTruthy();
      const files = await readdir(join(dataDir, 'contract-review', 'session-owners'));
      expect(files).toEqual(['session-1.json']);

      await deleteContractSessionOwnerRecord(dataDir, 'session-1');
      expect(await readContractSessionOwnerRecord(dataDir, 'session-1')).toBeNull();
      expect(existsSync(join(dataDir, 'contract-review', 'session-owners', 'session-1.json'))).toBe(false);
    } finally {
      await removeTempTree(dataDir);
    }
  });

  it('rejects traversal/invalid session ids, empty keys and corrupt records', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'owner-meta-safe-'));
    try {
      await expect(writeContractSessionOwnerRecord(dataDir, {
        sessionId: '../escape', userKey: 'aaaaaaaaaaaaaaaa', scopeKey: 'local',
      })).rejects.toThrow(/无效的合同会话标识/);
      await expect(writeContractSessionOwnerRecord(dataDir, {
        sessionId: 'a/b', userKey: 'aaaaaaaaaaaaaaaa', scopeKey: 'local',
      })).rejects.toThrow(/无效的合同会话标识/);
      await expect(writeContractSessionOwnerRecord(dataDir, {
        sessionId: 'a..b', userKey: 'aaaaaaaaaaaaaaaa', scopeKey: 'local',
      })).rejects.toThrow(/无效的合同会话标识/);
      await expect(writeContractSessionOwnerRecord(dataDir, {
        sessionId: 'session-2', userKey: '   ', scopeKey: 'local',
      })).rejects.toThrow(/归属信息不完整/);
      expect(await readContractSessionOwnerRecord(dataDir, '../escape')).toBeNull();
      await deleteContractSessionOwnerRecord(dataDir, '../escape');

      // 损坏/错 sessionId/错 schema 的记录一律忽略
      const dir = join(dataDir, 'contract-review', 'session-owners');
      await writeContractSessionOwnerRecord(dataDir, {
        sessionId: 'session-3', userKey: 'aaaaaaaaaaaaaaaa', scopeKey: 'local',
      });
      await writeFile(join(dir, 'session-3.json'), '{broken', 'utf8');
      expect(await readContractSessionOwnerRecord(dataDir, 'session-3')).toBeNull();
      await writeFile(join(dir, 'session-3.json'), JSON.stringify({
        schemaVersion: 1, sessionId: 'other', userKey: 'aaaaaaaaaaaaaaaa', scopeKey: 'local',
        createdAt: '2026-12-25T00:00:00.000Z',
      }), 'utf8');
      expect(await readContractSessionOwnerRecord(dataDir, 'session-3')).toBeNull();
    } finally {
      await removeTempTree(dataDir);
    }
  });

  it('resolves owner in order review meta -> main owner record -> Pi contract_owner; supports Pi header/file dual identity', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'owner-resolve-'));
    try {
      const USER_A = 'aaaaaaaaaaaaaaaa';
      const USER_B = 'bbbbbbbbbbbbbbbb';
      // 1) Pi entry fallback when neither meta nor owner record exists
      expect(await resolveContractSessionOwnerFromStores({
        dataDir,
        sessionId: 'pi-only',
        readPiOwner: () => ({ sessionId: 'pi-only', userKey: USER_B, scopeKey: USER_B }),
      })).toEqual({ scopeKey: USER_B, userKey: USER_B });
      // 2) owner record wins over Pi entry
      await writeContractSessionOwnerRecord(dataDir, {
        sessionId: 'owner-record', userKey: USER_A, scopeKey: USER_A,
      });
      expect(await resolveContractSessionOwnerFromStores({
        dataDir,
        sessionId: 'owner-record',
        readPiOwner: () => ({ sessionId: 'owner-record', userKey: USER_B, scopeKey: USER_B }),
      })).toEqual({ scopeKey: USER_A, userKey: USER_A });
      // 3) Pi header id != 文件名里的稳定 id：文件名后缀别名命中 owner 记录（不信任 Pi 里的 owner 覆盖）
      expect(sessionIdCandidatesFromPiFile('C:/sessions/2026-12-25T00-00-00-000Z_stable-id-1.jsonl'))
        .toEqual(['stable-id-1']);
      await writeContractSessionOwnerRecord(dataDir, {
        sessionId: 'stable-id-1', userKey: USER_A, scopeKey: USER_A,
      });
      expect(await resolveContractSessionOwnerFromStores({
        dataDir,
        sessionId: 'header-rewritten-1',
        piFile: 'C:/sessions/2026-12-25T00-00-00-000Z_stable-id-1.jsonl',
        readPiOwner: () => ({ sessionId: 'stable-id-1', userKey: USER_B, scopeKey: USER_B }),
      })).toEqual({ scopeKey: USER_A, userKey: USER_A });
      // 4) Pi 条目 data.sessionId 指向历史稳定 id 时也能命中主进程 owner 记录
      expect(await resolveContractSessionOwnerFromStores({
        dataDir,
        sessionId: 'header-rewritten-2',
        readPiOwner: () => ({ sessionId: 'stable-id-1', userKey: USER_B, scopeKey: USER_B }),
      })).toEqual({ scopeKey: USER_A, userKey: USER_A });
      expect(normalizeContractOwnerPayload({ scopeKey: 'local', userKey: 'u', reviewId: 'rv_x' }))
        .toEqual({ scopeKey: 'local', userKey: 'u', reviewId: 'rv_x' });
      expect(normalizeContractOwnerPayload({ scopeKey: 'local' })).toEqual({ scopeKey: 'local', userKey: 'local' });
      expect(normalizeContractOwnerPayload(null)).toBeNull();
    } finally {
      await removeTempTree(dataDir);
    }
  });
});
