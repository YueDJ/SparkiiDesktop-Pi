const DONE_SENTINEL = '[DONE]';

/**
 * 平台网关旧版会把内部传输哨兵 `[DONE]` 写进正文尾部；只精确剥离末尾哨兵，
 * 不碰正文/代码块里正常提到的 `[DONE]`。连续 `[DONE][DONE]` 一并清掉。
 */
export function stripTrailingDoneSentinels(input: string): string {
  if (typeof input !== 'string' || input.length === 0) return input;
  let out = input;
  for (;;) {
    const trimmedEnd = out.replace(/\s+$/, '');
    if (!trimmedEnd.endsWith(DONE_SENTINEL)) break;
    out = trimmedEnd.slice(0, -DONE_SENTINEL.length).replace(/\s+$/, '');
  }
  return out;
}
