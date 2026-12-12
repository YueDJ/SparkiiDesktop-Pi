/**
 * 测试用的显式内存 Storage。
 *
 * 不要依赖“环境自带一个全局 localStorage”：Node 26 把这个名字注册成了实验性全局，
 * vitest 的 jsdom 环境因此不再铺 jsdom 自己那份，同一份测试在那台机器上就会挂在
 * `Cannot read properties of undefined (reading 'clear')` —— CI（Node 22）绿、本机全红，
 * 看着像产品坏了。stubGlobal 之后 Node 22 / 26、任何 jsdom 版本跑的都是这里的实现。
 *
 * 用法：
 *   beforeEach(() => { storage = installMemoryStorage(); });
 *   afterEach(() => { vi.unstubAllGlobals(); });
 * 断言读 `storage`（或 stub 本身），不要读全局。
 */
import { vi } from 'vitest';

export function memoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() { return store.size; },
  } as Storage;
}

/** 装一个干净的内存 Storage 到全局（配合 afterEach 的 vi.unstubAllGlobals() 收掉）。 */
export function installMemoryStorage(): Storage {
  const storage = memoryStorage();
  vi.stubGlobal('localStorage', storage);
  return storage;
}
