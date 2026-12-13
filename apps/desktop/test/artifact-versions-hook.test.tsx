/**
 * P0 `useArtifactVersions`（任务 §2）：按 seq 去重、按 workspaceId 过滤、删除移除 key、
 * 挂载时用当前 seq 播种（跨刷新重放挡得住）、迟到的快照不许盖回新版本。
 *
 * 「明文路径」也在这里再钉一次：渲染层拿到的 key 只能是工作区相对路径。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, waitFor, cleanup } from '@testing-library/react';
import { useArtifactVersions } from '../agents/bid-writing/surface/use-artifact-versions.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

function makeApi(options?: { seededSeq?: number }) {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const api: any = {
    on: vi.fn((channel: string, cb: (payload: any) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => set.delete(cb);
    }),
    artifactsResolveWorkspace: vi.fn(async () => ({ workspaceId: 'ws-hook', seq: options?.seededSeq ?? 0 })),
    artifactsVersions: vi.fn(async () => ({
      'output/manuscript/01.md': 'snap-1',
      'project.json': 'snap-p',
    })),
  };
  const emit = (channel: string, payload: unknown) => {
    for (const listener of listeners.get(channel) ?? []) listener(payload);
  };
  const artifact = (seq: number, changes: unknown[], workspaceId = 'ws-hook') =>
    emit('artifact', { workspaceId, seq, changes });
  return { api, artifact };
}

function Probe({ sessionId, paths }: { sessionId: string; paths: string[] }) {
  const { versions, batch } = useArtifactVersions(sessionId, paths);
  return (
    <div data-testid="out">
      {JSON.stringify({
        versions: [...versions.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        seq: batch?.seq ?? null,
      })}
    </div>
  );
}

function snapshot(): { versions: Array<[string, string]>; seq: number | null } {
  return JSON.parse(screen.getByTestId('out').textContent ?? '{}');
}

const PATHS = ['output/manuscript/01.md', 'project.json'];

describe('useArtifactVersions', () => {
  it('挂载先取快照（key 是相对路径），事件按 seq 增量更新', async () => {
    const { api, artifact } = makeApi();
    (window as any).sparkii = api;
    render(<Probe sessionId="s1" paths={PATHS} />);
    await waitFor(() => expect(snapshot().versions.length).toBe(2));
    expect(snapshot().seq).toBeNull();

    act(() => {
      artifact(1, [{ path: 'output/manuscript/01.md', version: 'v1', kind: 'artifact' }]);
    });
    expect(snapshot()).toMatchObject({
      seq: 1,
      versions: [['output/manuscript/01.md', 'v1'], ['project.json', 'snap-p']],
    });
    for (const [path] of snapshot().versions) {
      expect(path).not.toMatch(/^[A-Za-z]:[\\/]/);
      expect(path.startsWith('/')).toBe(false);
    }
  });

  it('乱序 seq（先 5 后 3）被丢弃：不回退', async () => {
    const { api, artifact } = makeApi();
    (window as any).sparkii = api;
    render(<Probe sessionId="s1" paths={PATHS} />);
    await waitFor(() => expect(snapshot().versions.length).toBe(2));
    act(() => {
      artifact(5, [{ path: 'output/manuscript/01.md', version: 'v5', kind: 'artifact' }]);
    });
    expect(snapshot().versions).toContainEqual(['output/manuscript/01.md', 'v5']);
    act(() => {
      artifact(3, [{ path: 'output/manuscript/01.md', version: 'v3', kind: 'artifact' }]);
    });
    expect(snapshot().versions).toContainEqual(['output/manuscript/01.md', 'v5']);
    expect(snapshot().seq).toBe(5);
  });

  it('挂载时用当前 seq 播种：重放旧载荷（seq <= 已见）不生效', async () => {
    const { api, artifact } = makeApi({ seededSeq: 10 });
    (window as any).sparkii = api;
    render(<Probe sessionId="s1" paths={PATHS} />);
    await waitFor(() => expect(snapshot().versions.length).toBe(2));
    act(() => {
      artifact(8, [{ path: 'output/manuscript/01.md', version: 'replay', kind: 'artifact' }]);
    });
    expect(snapshot().versions).toContainEqual(['output/manuscript/01.md', 'snap-1']);
    expect(snapshot().seq).toBeNull();
    act(() => {
      artifact(11, [{ path: 'output/manuscript/01.md', version: 'fresh', kind: 'artifact' }]);
    });
    expect(snapshot().versions).toContainEqual(['output/manuscript/01.md', 'fresh']);
    expect(snapshot().seq).toBe(11);
  });

  it('别的 workspaceId 的事件一律不认（多项目不串台）', async () => {
    const { api, artifact } = makeApi();
    (window as any).sparkii = api;
    render(<Probe sessionId="s1" paths={PATHS} />);
    await waitFor(() => expect(snapshot().versions.length).toBe(2));
    act(() => {
      artifact(1, [{ path: 'output/manuscript/01.md', version: 'other', kind: 'artifact' }], 'ws-other');
    });
    expect(snapshot().versions).toContainEqual(['output/manuscript/01.md', 'snap-1']);
    expect(snapshot().seq).toBeNull();
  });

  it('删除事件移除 key（不留一个指向已删文件的版本）', async () => {
    const { api, artifact } = makeApi();
    (window as any).sparkii = api;
    render(<Probe sessionId="s1" paths={PATHS} />);
    await waitFor(() => expect(snapshot().versions.length).toBe(2));
    act(() => {
      artifact(1, [{ path: 'output/manuscript/01.md', version: '', kind: 'artifact', deleted: true }]);
    });
    expect(snapshot().versions).toEqual([['project.json', 'snap-p']]);
  });
});
