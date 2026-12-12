import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';

/**
 * 删临时目录：删后校验 + 有界重试。
 *
 * 用它的用例（`platform-session`）在 teardown 里先 `await session.whenIdle()`，
 * 把 `init()` / `bootstrap()` 留下的后台迁移与托管标记写入等完，再来删目录。
 * 剩下的重试只兜底文件系统本身：POSIX 的递归 rmdir 是逐个 unlink 再 rmdir，
 * Windows 上刚关闭的句柄也可能让删除短暂 `EBUSY` / `EPERM`。
 *
 * 这里不靠「等久一点」掩盖竞态，而是把判据换成**可验证的事实**：目录真的不存在
 * 才算删完；每次失败让出一个事件循环。失败次数有界（默认 500 轮 ≈ 数百毫秒），
 * 超限即抛错——真有泄漏的句柄时仍然会红。
 */
export async function removeTempTree(dir: string, attempts = 500): Promise<void> {
  if (!dir) return;
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      last = error;
      const code = (error as NodeJS.ErrnoException).code;
      // 这些码都表示「目录里又出现了东西 / 有句柄正拿着」：可重试。
      if (code !== 'ENOTEMPTY' && code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTDIR') {
        throw error;
      }
    }
    if (!existsSync(dir)) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(
    `临时目录在 ${attempts} 次重试后仍未删净：${dir}${last ? `（最后一次错误：${String(last)}）` : ''}`,
  );
}
