import { configure } from '@testing-library/react';
import { vi } from 'vitest';

// CI 的共享 runner 在整套桌面套件并行跑时偶尔会顿一下：Testing Library 默认的
// asyncUtilTimeout 只有 1s，waitFor/findBy 在「保存按钮还没从 disabled 变回 enabled」
// 这类真实异步收敛上会随机超时（contract-ui-regression 连点幂等、tender-radar-surface
// F4 都栽在这里）。统一把默认等待上限提到 5s，而不是逐个测试打补丁。
// 这个 setup 只挂在根 vitest.config.ts 的桌面 jsdom project 上，不影响 packages 的 node 测试。
// 已核对：没有测试依赖「waitFor/findBy 在 1s 内必须超时/reject」的语义；显式传了
// { timeout } 的用例仍以各自的局部设置为准。
configure({ asyncUtilTimeout: 5000 });

// Node 的实验性 webstorage 全局会把 `localStorage` 这个名字占住，jsdom 于是不再安装
// 自己的实现：之后每个用到 localStorage 的测试都会单独炸在 `reading 'clear' of undefined`，
// 看上去像产品坏了 14 次。这里点名根因，只炸一条。
// 只查 jsdom 环境（`document` 存在）：`@vitest-environment node` 的测试本来就没有 localStorage。
const jsdomEnvironment = typeof document !== 'undefined';
if (jsdomEnvironment && typeof globalThis.localStorage === 'undefined') {
  throw new Error(
    '测试环境里没有 localStorage：Node 的实验性 webstorage 全局占住了这个名字，jsdom 因此没有挂自己的实现。' +
      '请检查 vitest.config.ts 里 fork 的 execArgv 是否包含 --no-experimental-webstorage，以及当前 Node 版本是否支持它。',
  );
}

const PromiseAny = Promise as typeof Promise & {
  try?: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => Promise<unknown>;
};
if (typeof PromiseAny.try !== 'function') {
  PromiseAny.try = (fn, ...args) => Promise.resolve().then(() => fn(...args));
}

vi.mock('pdfjs-dist', () => ({
  getDocument: () => ({ promise: Promise.reject(new Error('pdfjs mocked in tests')) }),
  GlobalWorkerOptions: { workerSrc: '' },
}));

vi.mock('pdfjs-dist/build/pdf.worker.min.mjs', () => ({}));
