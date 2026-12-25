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
    appendPiSessionName(file, '采购合同（2026）');
    const text = await readFile(file, 'utf8');
    expect(text).toContain('"type":"session_info"');
    expect(text).toContain('"name":"采购合同（2026）"');
    const sessions = await listPiSessions(dir);
    expect(sessions.find((s) => s.id === 's1')?.name).toBe('采购合同（2026）');
  });

  it('backfills untitled contract-review sessions from review meta fileName and skips user-renamed/locked/other agents', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'backfill-helper-'));
    const a = await makeSessionFile(dir, 'a');
    const b = await makeSessionFile(dir, 'b');
    const c = await makeSessionFile(dir, 'c');
    const d = await makeSessionFile(dir, 'd');
    const appendSessionTitle = vi.fn(async (piFile: string, title: string) => {
      appendPiSessionName(piFile, title);
    });
    const rows: ContractTitleBackfillRow[] = [
      { id: 'a', profileId: 'contract-review', piFile: a },
      { id: 'b', profileId: 'contract-review', piFile: b, title: '用户改的名字' },
      { id: 'c', profileId: 'contract-review', piFile: c },
      { id: 'd', profileId: 'general', piFile: d },
    ];
    let cLocked = true;
    const updated = await backfillContractReviewSessionTitles({
      rows,
      resolveReview: async (row) => (row.id === 'a' || row.id === 'b' ? { userKey: 'u'.repeat(16), reviewId: 'rv_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } : row.id === 'c' ? { userKey: 'u'.repeat(16), reviewId: 'rv_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } : null),
      readDocumentFileName: async (_userKey, reviewId) => (
        reviewId.endsWith('aaaaaaaaaaaa') ? '采购合同（2026）.pdf' : '销售合同.docx'
      ),
      isLockedByUser: (id) => id === 'c' && cLocked,
      appendSessionTitle,
    });
    expect(updated).toBe(1);
    expect(rows[0]!.title).toBe('采购合同（2026）');
    expect(rows[1]!.title).toBe('用户改的名字');
    expect(rows[2]!.title).toBeUndefined();
    expect(rows[3]!.title).toBeUndefined();
    expect(appendSessionTitle).toHaveBeenCalledTimes(1);
    expect(appendSessionTitle).toHaveBeenCalledWith(a, '采购合同（2026）');
    expect((await listPiSessions(dir)).find((s) => s.id === 'a')?.name).toBe('采购合同（2026）');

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
    expect(rows[2]!.title).toBe('销售合同');
  });
});
