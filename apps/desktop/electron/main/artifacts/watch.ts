/**
 * P0 watcher：`fs.watch` 只当「哪条路径可能变了」的**提示**（设计 §4.1 / §11）。
 *
 * Windows 上递归 watch 的事件类型与到达顺序都不保证（一次原子写盘可能先来 temp、
 * 再来 rename，也可能合并成一条），所以这里**不解释事件**：把绝对文件名交给服务，
 * 由服务走 fenced 读 + 哈希定版。漏一条提示只影响时延，不影响正确性。
 */
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';

export interface ArtifactWatch {
  close(): void;
}

export interface ArtifactWatchOptions {
  /** 规范化的工作区根（绝对路径）。 */
  root: string;
  /** 提示：绝对文件名；空串表示平台没给文件名（由服务回落到已跟踪路径）。 */
  onHint: (paths: string[]) => void;
}

export type ArtifactWatchFactory = (options: ArtifactWatchOptions) => ArtifactWatch;

export const fsArtifactWatch: ArtifactWatchFactory = ({ root, onHint }) => {
  let watcher: FSWatcher | null = null;
  try {
    watcher = fsWatch(root, { recursive: true }, (_event, filename) => {
      const name = typeof filename === 'string' ? filename : '';
      onHint([name ? join(root, name) : '']);
    });
    // 工作区被搬走/删除时 watcher 会报错：吞掉，下一轮 resolve 会按新根重建。
    watcher.on('error', () => {});
  } catch {
    watcher = null;
  }
  return {
    close() {
      try {
        watcher?.close();
      } catch {
        /* 已经关掉了 */
      }
      watcher = null;
    },
  };
};
