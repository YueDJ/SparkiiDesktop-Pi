/**
 * P0 产物版本 = **文件内容哈希**（设计 §3 / §4.3）。
 *
 * 为什么不是 mtime、不是自增计数：同 mtime 同长度替换发现不了（§10-3），自增计数
 * 在进程重启 / 多写者下会漂移。内容哈希是文件自身的属性，重启后照样能比。
 *
 * 截前 16 位十六进制（64 bit）是附录 A 的口径：足够区分同一次会话里的任何两次写，
 * 载荷也更小；它仍然完全由 sha256 派生，不是第二种版本。
 */
import { createHash } from 'node:crypto';

/** 版本字符串取 sha256 十六进制的前多少个字符。 */
export const ARTIFACT_VERSION_LENGTH = 16;

/** `bytes`（或 UTF-8 字符串）→ 版本。纯函数，不读盘、不看 mtime。 */
export function versionOf(bytes: Uint8Array | string): string {
  const buffer = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  return createHash('sha256').update(buffer).digest('hex').slice(0, ARTIFACT_VERSION_LENGTH);
}
