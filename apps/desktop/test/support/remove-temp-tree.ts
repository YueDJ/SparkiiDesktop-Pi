import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';

/**
 * 删临时目录：删后校验 + 有界重试。
 *
 * 为什么需要：`platform-session` 在 `init()` 之后仍会**故意**留一条后台迁移
 * （`void this.supersedeLegacyIfNeeded('startup')` / `ensureManagedSince`），
 * 它可能恰好在用例结束、`afterEach` 递归删除的同时落一次 settings.json。
 * POSIX 的递归 rmdir 是逐个 unlink 再 rmdir：目录刚好在这一瞬间被写进新文件
 * 就是 `ENOTEMPTY`（Windows 上表现为 `EBUSY`/`EPERM`）。
 *
 * 这里不靠「等久一点」掩盖竞态，而是把判据换成**可验证的事实**：目录真的不存在
 * 才算删完；每次失败让出一个事件循环（setTimeout 0），让还在飞的写入先落地。
 * 失败次数有界（默认 500 轮 ≈ 数百毫秒），超限即抛错——真有泄漏的句柄时仍然会红。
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
