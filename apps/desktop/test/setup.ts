import { vi } from 'vitest';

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
