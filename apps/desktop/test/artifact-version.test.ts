/**
 * P0 观测底座 —— 版本的纯逻辑（sha256 定版 + 前沿触发、80ms 按产物 key 合并）。
 *
 * 钉住三件事（设计 §4.1 / §4.3）：
 *  ① **版本 = 文件内容哈希**，不是 mtime、不是自增计数：同内容两次写 → 同版本
 *    （不重复发事件），改一个字节 → 新版本（必须发事件）。
 *  ② **第一条立即发**，同批其余用窗口按 `path` 合并成一条（后来的覆盖先来的）。
 *  ③ 忽略表与路径归一：绝对路径永远不进载荷（渲染层只收工作区相对路径）。
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { versionOf } from '../electron/main/artifacts/version.js';
import {
  artifactPathOf,
  isIgnoredArtifactPath,
  isWatchedArtifactPath,
  normalizeArtifactPath,
} from '../shared/artifacts/paths.js';
import { createChangeBatcher } from '../electron/main/artifacts/merge.js';

describe('versionOf：内容哈希才是版本', () => {
  it('等于 sha256 前 16 位，且同内容同版本', () => {
    const bytes = Buffer.from('# 第一章\n\n正文', 'utf8');
    const expected = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    expect(versionOf(bytes)).toBe(expected);
    expect(versionOf(Buffer.from(bytes))).toBe(expected);
    // 字符串入口 = UTF-8 字节，不是 UTF-16 / 不是 JSON 包裹。
    expect(versionOf('# 第一章\n\n正文')).toBe(expected);
  });

  it('改一个字节就换版本（mtime 与长度都可能相同）', () => {
    expect(versionOf('甲甲甲')).not.toBe(versionOf('甲甲乙'));
  });
});

describe('paths：监听面与忽略表', () => {
  it('只认 output/**、project.json、input/**', () => {
    expect(isWatchedArtifactPath('output/manuscript/01.md')).toBe(true);
    expect(isWatchedArtifactPath('output/figures/a.png')).toBe(true);
    expect(isWatchedArtifactPath('project.json')).toBe(true);
    expect(isWatchedArtifactPath('input/requirements.json')).toBe(true);
    expect(isWatchedArtifactPath('README.md')).toBe(false);
    expect(isWatchedArtifactPath('project.json.bak')).toBe(false);
  });

  it('忽略点文件/点目录、*.tmp、output/versions/**', () => {
    expect(isIgnoredArtifactPath('output/.pipeline/state.json')).toBe(true);
    expect(isIgnoredArtifactPath('output/manuscript/.隐藏.md')).toBe(true);
    expect(isIgnoredArtifactPath('output/manuscript/01.md.tmp')).toBe(true);
    expect(isIgnoredArtifactPath('output/manuscript/.x1.tmp')).toBe(true);
    expect(isIgnoredArtifactPath('output/versions/v3/01.md')).toBe(true);
    expect(isIgnoredArtifactPath('output/manuscript/01.md')).toBe(false);
    // 就算表面命中，忽略表优先：两者同时成立时必须判忽略。
    expect(isWatchedArtifactPath('output/versions/v3/01.md')).toBe(true);
    expect(isIgnoredArtifactPath('output/versions/v3/01.md')).toBe(true);
  });

  it('归一：去 ./、统一分隔符；绝对路径与穿越一律 null', () => {
    expect(normalizeArtifactPath('./output\\manuscript\\01.md')).toBe('output/manuscript/01.md');
    expect(normalizeArtifactPath('C:/w/bid/output/manuscript/01.md')).toBeNull();
    expect(normalizeArtifactPath('C:\\w\\bid\\output\\01.md')).toBeNull();
    expect(normalizeArtifactPath('/home/a/output/01.md')).toBeNull();
    expect(normalizeArtifactPath('output/../project.json')).toBeNull();
    expect(normalizeArtifactPath('')).toBeNull();
  });

  it('fs.watch 给的绝对文件名 → 工作区相对路径；根外 null', () => {
    const root = 'C:\\Users\\me\\Bid';
    expect(artifactPathOf('C:\\Users\\me\\Bid\\output\\manuscript\\01.md', root)).toBe('output/manuscript/01.md');
    expect(artifactPathOf('C:\\Users\\me\\Bid\\project.json', root)).toBe('project.json');
    expect(artifactPathOf('C:\\Users\\me\\Other\\x.md', root)).toBeNull();
    // 大小写不敏感（Windows 真实路径）但仍返回相对部分。
    expect(artifactPathOf('c:\\users\\me\\bid\\input\\a.md', root)).toBe('input/a.md');
  });
});

describe('createChangeBatcher：前沿触发 + 80ms 按 path 合并', () => {
  it('第一条立即发，窗口内的其余合成一条（同 path 后者覆盖）', () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn();
      const batcher = createChangeBatcher({ emit });
      const a1 = { path: 'output/manuscript/01.md', version: 'v1', kind: 'artifact' as const };
      const b1 = { path: 'project.json', version: 'p1', kind: 'artifact' as const };
      const a2 = { path: 'output/manuscript/01.md', version: 'v2', kind: 'artifact' as const };
      batcher.push(a1);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenLastCalledWith([a1]);
      batcher.push(b1);
      batcher.push(a2);
      expect(emit).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(80);
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenLastCalledWith([b1, a2]);
      // 窗口关闭后再来一条：又是一次前沿立即发。
      batcher.push({ path: 'project.json', version: 'p2', kind: 'artifact' });
      expect(emit).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('一次 push 多条：第一条立即发，其余窗口内合并', () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn();
      const batcher = createChangeBatcher({ emit });
      batcher.pushAll([
        { path: 'project.json', version: 'p1', kind: 'artifact' },
        { path: 'output/manuscript/01.md', version: 'v1', kind: 'artifact' },
        { path: 'output/manuscript/02.md', version: 'w1', kind: 'artifact' },
      ]);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit.mock.calls[0][0].map((c: { path: string }) => c.path)).toEqual(['project.json']);
      vi.advanceTimersByTime(80);
      expect(emit.mock.calls[1][0].map((c: { path: string }) => c.path)).toEqual([
        'output/manuscript/01.md',
        'output/manuscript/02.md',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('dispose 之后不再发（卸载/退出不悬空定时器）', () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn();
      const batcher = createChangeBatcher({ emit });
      batcher.push({ path: 'project.json', version: 'p1', kind: 'artifact' });
      batcher.push({ path: 'project.json', version: 'p2', kind: 'artifact' });
      batcher.dispose();
      vi.advanceTimersByTime(200);
      expect(emit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
