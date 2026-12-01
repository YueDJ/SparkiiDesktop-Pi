/**
 * 「保存正文 + 版本快照」两步结果 → 一句真话（P1-17 / S1）。
 *
 * 产品口径（2026-12-02 定）：正文永远照常落盘，绝不能因为快照失败丢掉用户写的字；
 * 但也**绝不许**在快照失败时宣称「已生成版本快照」。失败时给一句可重试的说明，
 * 由界面在状态栏旁挂「重试版本快照」入口。
 *
 * 纯函数：只有文案与两个判定位，方便单测钉住措辞。
 */

/** 保存时快照那一步的实际结果。 */
export type SnapshotAttempt =
  /** 真的写了一版新快照（`snapshot()` 返回 meta）。 */
  | 'created'
  /** 正文与磁盘一致，没有需要归档的旧内容（沿用现有版本）。 */
  | 'skipped'
  /** `snapshot()` 返回 null：索引/文件没写成。 */
  | 'failed';

export interface SaveOutcome {
  /** 状态栏文案。 */
  text: string;
  tone: 'info' | 'ok' | 'error';
  /** 是否要给用户一个「重试版本快照」入口。 */
  canRetrySnapshot: boolean;
}

export const SAVE_OK_TEXT = '已保存并生成版本快照';
export const SAVE_UNCHANGED_TEXT = '已保存（正文与现有版本快照一致）';
/** 快照那一步失败的统一说法（保存与合并两条路径共用，措辞不漂移）。 */
export const SNAPSHOT_RETRY_HINT = '版本快照失败（可重试）';
export const SAVE_SNAPSHOT_FAILED_TEXT = `已保存正文，${SNAPSHOT_RETRY_HINT}`;
export const SAVE_WRITE_FAILED_TEXT = '保存失败：没有写入权限、文件被占用或工作区不可用，请重试';

export function describeSaveOutcome(input: { wrote: boolean; snapshot: SnapshotAttempt }): SaveOutcome {
  // 正文没写进去：既不能说「已保存」，也不能给快照重试（重试会归档一份没保存的内容）。
  if (!input.wrote) {
    return { text: SAVE_WRITE_FAILED_TEXT, tone: 'error', canRetrySnapshot: false };
  }
  if (input.snapshot === 'failed') {
    return { text: SAVE_SNAPSHOT_FAILED_TEXT, tone: 'error', canRetrySnapshot: true };
  }
  if (input.snapshot === 'skipped') {
    return { text: SAVE_UNCHANGED_TEXT, tone: 'ok', canRetrySnapshot: false };
  }
  return { text: SAVE_OK_TEXT, tone: 'ok', canRetrySnapshot: false };
}
