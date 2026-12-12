import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = dirname(fileURLToPath(import.meta.url));

/**
 * 新版 Node 自带一个实验性 webstorage 全局：`localStorage` 这个名字被它占住
 * （并打印 `ExperimentalWarning: localStorage is not available because
 * --localstorage-file was not provided.`），jsdom 因此不再安装自己的实现，
 * 测试里任何 `localStorage.getItem/clear` 都会炸在 `undefined` 上。
 *
 * 给 fork 出来的测试进程加 `--no-experimental-webstorage` 就恢复了。
 * 但老版本 Node 没有这个 flag，硬塞会让整个 fork 起不来（等于把 CI 弄挂），
 * 所以这里按“能不能用”探一次：跑得通才加，跑不通就完全不加。
 */
function webstorageExecArgv(): string[] {
  try {
    execFileSync(process.execPath, ['--no-experimental-webstorage', '-e', ''], { stdio: 'ignore' });
    return ['--no-experimental-webstorage'];
  } catch {
    return [];
  }
}

const execArgv = webstorageExecArgv();

export default defineConfig({
  test: {
    root,
    projects: [
      { test: { include: ['packages/**/test/**/*.test.ts'], pool: 'forks', execArgv } },
      {
        esbuild: { jsx: 'automatic' },
        test: {
          include: ['apps/**/test/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
          pool: 'forks',
          execArgv,
          setupFiles: ['apps/desktop/test/setup.ts'],
        },
      },
    ],
  },
});
