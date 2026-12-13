/**
 * P0 主进程产物版本服务（设计 §4.1 / 任务 §1）。
 *
 * 这一层钉的是**真值来源**：版本只能是「fenced 读出来的字节的 sha256」，`fs.watch`
 * 只当"哪条路径可能变了"的提示；因此这里的用例全部是「写盘（或删盘）+ 注入提示」，
 * 不做任何轮询、不拿 mtime 当版本。
 *
 * 覆盖：一次写盘一条事件；同内容重写不发；删除带 `deleted`；20 次写盘 20 条事件且
 * seq 单调；忽略表（`.tmp` / 点文件 / `output/versions/**`）不读盘不发事件；
 * 监听面外不发；载荷里没有任何绝对路径；`workspaceId` 是根哈希；`versions()` 走 fenced
 * 服务并拒绝绝对路径 / 穿越；watcher 每个工作区一个、dispose 关闭。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspacePathProbe } from '@sparkii/approval';
import { createWorkspaceFileService } from '../electron/main/security/workspace-file-service.js';
import { createArtifactService } from '../electron/main/artifacts/service.js';
import { versionOf } from '../electron/main/artifacts/version.js';
import type { ArtifactEventPayload } from '../shared/artifacts/events.js';

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function makeProbe(): WorkspacePathProbe {
  return {
    inspect: async (target) => {
      const abs = resolve(target);
      const exists = existsSync(abs);
      const { statSync } = await import('node:fs');
      return {
        displayPath: target,
        canonicalPath: abs,
        identity: `mock:${key(abs)}`,
        nearestExistingAncestor: abs,
        isDirectory: exists ? statSync(abs).isDirectory() : false,
        isReparsePoint: false,
        exists,
      };
    },
    isSameOrDescendant: async (root, target) => {
      const r = key(root);
      const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left, right) => key(left) === key(right),
  };
}

function setup(options?: { windowMs?: number }) {
  const base = mkdtempSync(join(tmpdir(), 'artifact-service-'));
  const workspace = join(base, 'bid');
  mkdirSync(join(workspace, 'output', 'manuscript'), { recursive: true });
  mkdirSync(join(workspace, 'output', 'versions', 'v1'), { recursive: true });
  mkdirSync(join(workspace, 'output', '.pipeline'), { recursive: true });
  mkdirSync(join(workspace, 'input'), { recursive: true });
  writeFileSync(join(workspace, 'project.json'), '{"name":"x"}');
  writeFileSync(join(workspace, 'output', 'manuscript', '01.md'), '# 一\n\n甲');
  writeFileSync(join(workspace, 'output', 'versions', 'v1', '01.md'), '# 旧');

  const audits: unknown[] = [];
  const rec = { id: 's1', profileId: 'bid-writing', workspacePath: workspace };
  const fileService = createWorkspaceFileService({
    chatSessions: { get: (id: string) => (id === 's1' ? rec : undefined) } as never,
    audit: { append: async (event: unknown) => { audits.push(event); return event as never; } } as never,
    security: { pathProbe: makeProbe(), protectedRoots: [] } as never,
    subjectUserId: 'u1',
  });

  const readCalls: string[] = [];
  const payloads: ArtifactEventPayload[] = [];
  const hints: Array<(paths: string[]) => void> = [];
  const closeSpy = vi.fn();
  const watchRoots: string[] = [];

  const service = createArtifactService({
    chatSessions: { get: (id: string) => (id === 's1' ? rec : undefined) } as never,
    security: { pathProbe: makeProbe(), protectedRoots: [] } as never,
    workspaceFiles: {
      execute: async (op, req) => {
        readCalls.push(req.path);
        return fileService.execute(op, req);
      },
    },
    emit: (payload) => payloads.push(payload),
    watch: ({ root, onHint }) => {
      watchRoots.push(root);
      hints.push(onHint);
      return { close: closeSpy };
    },
    windowMs: options?.windowMs ?? 0,
  });

  /** 模拟 fs.watch 的一条提示（绝对文件名，和真实 watcher 一样）。 */
  const hint = (relative: string) => {
    for (const fn of hints) fn([join(workspace, relative)]);
  };
  const write = (relative: string, content: string) => {
    // 与产品同形的原子替换（temp + rename）：写入过程不存在"读到半截"的窗口。
    const target = join(workspace, relative);
    const temp = join(workspace, `.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(temp, content);
    renameSync(temp, target);
  };
  return { service, workspace, base, payloads, readCalls, hint, write, closeSpy, watchRoots };
}

const tick = (ms = 5) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/** 等条件成立（主进程读盘是异步的，固定 sleep 在 CI 负载下会抖）。 */
async function until(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await tick(5);
  }
}

describe('artifact service — 版本由 fenced 读 + 哈希定，watcher 只是提示', () => {
  it('resolveWorkspace：workspaceId 是根哈希（不是绝对路径），seq 从 0 起', async () => {
    const { service, workspace } = setup();
    const resolved = await service.resolveWorkspace('s1');
    expect(resolved).not.toBeNull();
    expect(resolved!.workspaceId).toBe(
      createHash('sha256').update(resolve(workspace)).digest('hex').slice(0, 16),
    );
    expect(resolved!.workspaceId).not.toContain(workspace);
    expect(resolved!.seq).toBe(0);
    service.dispose();
  });

  it('一次写盘 ⇒ 恰好一条事件，版本 = 内容哈希', async () => {
    const { service, payloads, hint, write } = setup();
    await service.resolveWorkspace('s1');
    write('output/manuscript/01.md', '# 一\n\n甲（重写）');
    hint('output/manuscript/01.md');
    await until(() => payloads.flatMap((p) => p.changes).length === 1, 'one change');
    const all = payloads.flatMap((p) => p.changes);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      path: 'output/manuscript/01.md',
      version: versionOf('# 一\n\n甲（重写）'),
      kind: 'artifact',
    });
    expect(all[0].deleted).toBeUndefined();
    service.dispose();
  });

  it('同内容重写不发事件（版本相同 = 没有变化）', async () => {
    const { service, payloads, hint, write } = setup();
    await service.resolveWorkspace('s1');
    hint('output/manuscript/01.md');
    await until(() => payloads.flatMap((p) => p.changes).length === 1, 'initial change');
    write('output/manuscript/01.md', '# 一\n\n甲'); // 内容不变
    hint('output/manuscript/01.md');
    await tick(200);
    expect(payloads.flatMap((p) => p.changes)).toHaveLength(1);
    service.dispose();
  });

  it('删除 ⇒ 一条 deleted 事件（不是静默消失）', async () => {
    const { service, payloads, hint, workspace } = setup();
    await service.resolveWorkspace('s1');
    hint('output/manuscript/01.md');
    await until(() => payloads.flatMap((p) => p.changes).length === 1, 'initial change');
    rmSync(join(workspace, 'output', 'manuscript', '01.md'));
    hint('output/manuscript/01.md');
    await until(() => payloads.flatMap((p) => p.changes).length === 2, 'delete change');
    const after = payloads.flatMap((p) => p.changes);
    expect(after[after.length - 1]).toMatchObject({ path: 'output/manuscript/01.md', deleted: true });
    service.dispose();
  });

  it('连续 20 次写盘 ⇒ 20 条事件、seq 单调递增、无丢失无重复', async () => {
    // 每次写盘都等到“这一次的变化真的发出去了”再写下一次：批次合并窗口（80ms）
    // 不会把两次独立的写盘吞成一条，这才是“20 次重读”的主进程侧前提。
    const { service, payloads, hint, write } = setup();
    await service.resolveWorkspace('s1');
    for (let index = 1; index <= 20; index += 1) {
      write('output/manuscript/01.md', `# 一\n\n第 ${index} 稿`);
      hint('output/manuscript/01.md');
      await until(() => payloads.flatMap((p) => p.changes).length === index, `change ${index}`);
    }
    const changes = payloads.flatMap((p) => p.changes);
    expect(changes.map((c) => c.version)).toEqual(
      Array.from({ length: 20 }, (_, i) => versionOf(`# 一\n\n第 ${i + 1} 稿`)),
    );
    // 每条事件携带自己的 seq；整体单调 +1（载荷里不允许跳号/倒退）。
    const seqs = payloads.map((p) => p.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    service.dispose();
  });

  it('忽略表：*.tmp / 点文件 / output/versions/** 既不读盘也不发事件', async () => {
    const { service, payloads, readCalls, hint, write } = setup();
    await service.resolveWorkspace('s1');
    readCalls.length = 0;
    write('output/manuscript/.01.md.tmp', '# 临时');
    write('output/manuscript/.隐藏.md', '# 隐藏');
    write('output/versions/v1/01.md', '# 快照');
    write('output/.pipeline/state.json', '{}');
    for (const path of ['output/manuscript/.01.md.tmp', 'output/manuscript/.隐藏.md', 'output/versions/v1/01.md', 'output/.pipeline/state.json']) {
      hint(path);
    }
    await tick();
    expect(payloads).toEqual([]);
    expect(readCalls).toEqual([]);
    service.dispose();
  });

  it('监听面外（工作区根下的 README / 其它目录）不发事件', async () => {
    const { service, payloads, hint, write } = setup();
    await service.resolveWorkspace('s1');
    write('README.md', '# 说明');
    hint('README.md');
    await tick();
    expect(payloads).toEqual([]);
    service.dispose();
  });

  it('载荷里没有任何绝对路径（渲染层永不接触磁盘路径）', async () => {
    const { service, payloads, hint, write, workspace } = setup();
    await service.resolveWorkspace('s1');
    write('output/manuscript/01.md', '# 一\n\n乙');
    write('project.json', '{"name":"y"}');
    hint('output/manuscript/01.md');
    hint('project.json');
    await tick();
    const serialized = JSON.stringify(payloads);
    expect(serialized).not.toContain(workspace.replace(/\\/g, '\\\\'));
    expect(serialized).not.toContain(workspace);
    expect(serialized).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(serialized).not.toMatch(/"(?:\/|\\\\)/);
    for (const change of payloads.flatMap((p) => p.changes)) {
      expect(change.path.startsWith('/')).toBe(false);
      expect(change.path.includes('\\')).toBe(false);
    }
    service.dispose();
  });

  it('versions()：走 fenced 服务读，绝对路径 / 穿越 / 忽略项被丢弃', async () => {
    const { service, readCalls } = setup();
    const versions = await service.versions('s1', [
      'output/manuscript/01.md',
      'project.json',
      '../secret.txt',
      'C:/Windows/win.ini',
      'output/versions/v1/01.md',
    ]);
    expect(versions).toEqual({
      'output/manuscript/01.md': versionOf('# 一\n\n甲'),
      'project.json': versionOf('{"name":"x"}'),
    });
    expect(readCalls).toEqual(['output/manuscript/01.md', 'project.json']);
    service.dispose();
  });

  it('watcher 每个工作区只建一个，dispose 关闭', async () => {
    const { service, watchRoots, closeSpy, workspace } = setup();
    await service.resolveWorkspace('s1');
    await service.resolveWorkspace('s1');
    await service.versions('s1', ['project.json']);
    expect(watchRoots).toEqual([resolve(workspace)]);
    service.dispose();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
