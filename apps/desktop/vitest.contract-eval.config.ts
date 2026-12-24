import { defineConfig } from 'vitest/config';

/**
 * 可选真实模型评测配置（不进入默认 CI；默认 vitest.config 只匹配 *.test.*）。
 * 用法见 test/contract-review-eval.ts。
 */
export default defineConfig({
  test: {
    root: '.',
    include: ['test/contract-review-eval.ts'],
    environment: 'node',
    pool: 'forks',
    testTimeout: 30 * 60_000,
  },
});
