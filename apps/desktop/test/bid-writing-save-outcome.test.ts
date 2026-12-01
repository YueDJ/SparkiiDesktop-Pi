/**
 * 保存结果文案（P1-17 / S1）—— 快照失败不许谎称「已生成版本快照」。
 *
 * 口径：正文一定照常保存；快照那一步的结果单独决定文案与是否给重试入口。
 */
import { describe, it, expect } from 'vitest';
import {
  describeSaveOutcome,
  SAVE_OK_TEXT,
  SAVE_SNAPSHOT_FAILED_TEXT,
  SAVE_UNCHANGED_TEXT,
  SAVE_WRITE_FAILED_TEXT,
} from '../agents/bid-writing/surface/save-outcome.js';

describe('保存结果文案', () => {
  it('正文写入 + 新快照写成 → 「已保存并生成版本快照」', () => {
    const r = describeSaveOutcome({ wrote: true, snapshot: 'created' });
    expect(r.text).toBe(SAVE_OK_TEXT);
    expect(r.tone).toBe('ok');
    expect(r.canRetrySnapshot).toBe(false);
  });

  it('正文写入 + 快照失败 → 明说已保存正文、快照失败、可重试，且不宣称快照已生成', () => {
    const r = describeSaveOutcome({ wrote: true, snapshot: 'failed' });
    expect(r.text).toBe(SAVE_SNAPSHOT_FAILED_TEXT);
    expect(r.text).toContain('已保存正文');
    expect(r.text).toContain('可重试');
    expect(r.text).not.toContain(SAVE_OK_TEXT);
    expect(r.tone).toBe('error');
    expect(r.canRetrySnapshot).toBe(true);
  });

  it('正文没变（无需归档旧内容）→ 说清沿用现有版本，不谎称新版本', () => {
    const r = describeSaveOutcome({ wrote: true, snapshot: 'skipped' });
    expect(r.text).toBe(SAVE_UNCHANGED_TEXT);
    expect(r.tone).toBe('ok');
    expect(r.canRetrySnapshot).toBe(false);
  });

  it('正文写入失败 → 不提「已保存」，也不给快照重试入口', () => {
    const r = describeSaveOutcome({ wrote: false, snapshot: 'failed' });
    expect(r.text).toBe(SAVE_WRITE_FAILED_TEXT);
    expect(r.text).not.toContain('已保存');
    expect(r.tone).toBe('error');
    expect(r.canRetrySnapshot).toBe(false);
  });
});
