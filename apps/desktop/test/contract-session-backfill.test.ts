import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendPiSessionName, listPiSessions } from '@sparkii/agent-host';
import {
  backfillContractReviewSessionTitles,
  type ContractTitleBackfillRow,
} from '../electron/main/contract-review/session-title-backfill.js';

async function makeSessionFile(dir: string, id: string, withUserMessage = false): Promise<string> {
  const file = join(dir, `${id}.jsonl`);
  const lines = [JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-12-25T00:00:00.000Z', cwd: dir })];
  if (withUserMessage) {
    lines.push(JSON.stringify({
      type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-25T00:00:01.000Z',
      message: { role: 'user', content: '<skill name="contract_review_group">body</skill>' },
    }));
  }
  await writeFile(file, lines.join('\n'), 'utf8');
  return file;
}

describe('appendPiSessionName + backfillContractReviewSessionTitles', () => {
  it('writes a Pi session_info name that listPiSessions exposes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'backfill-pi-'));
    const file = await makeSessionFile(dir, 's1', true);
    expect(appendPiSessionName(file, '采购合同（2026）')).toBe(true);
    const text = await readFile(file, 'utf8');
    expect(text).toContain('"type":"session_info"');
    expect(text).toContain('"name":"采购合同（2026）"');
    const sessions = await listPiSessions(dir);
    expect(sessions.find((s) => s.id === 's1')?.name).toBe('采购合同（2026）');
    // 同值不重复追加；已有不同标题时绝不覆盖（历史回填不能盖掉用户/已有标题）
    expect(appendPiSessionName(file, '采购合同（2026）')).toBe(true);
    expect(await readFile(file, 'utf8')).toBe(text);
    expect(appendPiSessionName(file, '另一个回填标题')).toBe(false);
    expect(await readFile(file, 'utf8')).toBe(text);
  });

  it('backfills untitled contract-review sessions from review meta fileName and skips user-renamed/locked/other agents', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'backfill-helper-'));
    const a = await makeSessionFile(dir, 'a');
    const b = await makeSessionFile(dir, 'b');
    const c = await makeSessionFile(dir, 'c');
    const d = await makeSessionFile(dir, 'd');
    const e = await makeSessionFile(dir, 'e', true);
    appendPiSessionName(e, '用户手改的旧标题');
    const appendSessionTitle = vi.fn(async (piFile: string, title: string) => {
      return appendPiSessionName(piFile, title);
    });
    const rows: ContractTitleBackfillRow[] = [
      { id: 'a', profileId: 'contract-review', piFile: a },
      { id: 'b', profileId: 'contract-review', piFile: b, title: '用户改的名字' },
      { id: 'c', profileId: 'contract-review', piFile: c },
      { id: 'd', profileId: 'general', piFile: d },
      { id: 'e', profileId: 'contract-review', piFile: e },
    ];
    let cLocked = true;
    const updated = await backfillContractReviewSessionTitles({
      rows,
      resolveReview: async (row) => (row.id === 'a' || row.id === 'b' || row.id === 'e' ? { userKey: 'u'.repeat(16), reviewId: 'rv_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } : row.id === 'c' ? { userKey: 'u'.repeat(16), reviewId: 'rv_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } : null),
      readDocumentFileName: async (_userKey, reviewId) => (
        reviewId.endsWith('aaaaaaaaaaaa') ? '采购合同（2026）.pdf' : '销售合同.docx'
      ),
      isLockedByUser: (id) => id === 'c' && cLocked,
      appendSessionTitle,
    });
    expect(updated).toBe(1);
    expect(rows[0]!.title).toBe('采购合同（2026）.pdf');
    expect(rows[1]!.title).toBe('用户改的名字');
    expect(rows[2]!.title).toBeUndefined();
    expect(rows[3]!.title).toBeUndefined();
    expect(rows[4]!.title).toBeUndefined();
    expect(await readFile(e, 'utf8')).toContain('"name":"用户手改的旧标题"');
    expect(await readFile(e, 'utf8')).not.toContain('采购合同（2026）');
    expect(appendSessionTitle).toHaveBeenCalledTimes(2);
    expect(appendSessionTitle).toHaveBeenCalledWith(a, '采购合同（2026）.pdf');
    expect(appendSessionTitle).toHaveBeenCalledWith(e, '采购合同（2026）.pdf');
    expect((await listPiSessions(dir)).find((s) => s.id === 'a')?.name).toBe('采购合同（2026）.pdf');

    // unlocked session is backfilled on the next pass; user lock still blocks
    rows[2]!.title = undefined;
    const lockedAgain = await backfillContractReviewSessionTitles({
      rows: [rows[2]!],
      resolveReview: async () => ({ userKey: 'u'.repeat(16), reviewId: 'rv_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
      readDocumentFileName: async () => '销售合同.docx',
      isLockedByUser: () => true,
      appendSessionTitle,
    });
    expect(lockedAgain).toBe(0);
    expect(rows[2]!.title).toBeUndefined();
    cLocked = false;
    const unlockedAgain = await backfillContractReviewSessionTitles({
      rows: [rows[2]!],
      resolveReview: async () => ({ userKey: 'u'.repeat(16), reviewId: 'rv_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
      readDocumentFileName: async () => '销售合同.docx',
      isLockedByUser: () => false,
      appendSessionTitle,
    });
    expect(unlockedAgain).toBe(1);
    expect(rows[2]!.title).toBe('销售合同.docx');
  });

  it('rechecks the user lock right before append so a rename during await cannot be overwritten', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'backfill-race-'));
    const file = await makeSessionFile(dir, 'race');
    let locked = false;
    const appendSessionTitle = vi.fn(async (piFile: string, title: string) => appendPiSessionName(piFile, title));
    const updated = await backfillContractReviewSessionTitles({
      rows: [{ id: 'race', profileId: 'contract-review', piFile: file }],
      resolveReview: async () => {
        await Promise.resolve();
        locked = true; // 模拟 await 期间用户刚改名并置位 titleLockedByUser
        return { userKey: 'u'.repeat(16), reviewId: 'rv_cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
      },
      readDocumentFileName: async () => '合同.pdf',
      isLockedByUser: () => locked,
      appendSessionTitle,
    });
    expect(updated).toBe(0);
    expect(appendSessionTitle).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).not.toContain('session_info');
  });
});
