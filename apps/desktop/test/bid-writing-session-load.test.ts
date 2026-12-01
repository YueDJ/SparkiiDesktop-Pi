/**
 * 会话加载代际保护（P1-11 / S4）—— 过期请求整体丢弃。
 */
import { describe, it, expect, vi } from 'vitest';
import {
  createSessionLoadGuard,
  runExclusiveSessionLoad,
  type SessionLoadDeps,
} from '../agents/bid-writing/surface/session-load.js';
import type { ProjectFile } from '../agents/bid-writing/surface/project-store.js';

function project(id: string, over: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id,
    name: `项目 ${id}`,
    status: 'drafting',
    workspacePath: `C:/w/${id}`,
    knowledgeBases: [],
    chapters: [{ id: '1', title: '投标函', file: '01-投标函.md', status: 'todo' }],
    progress: { done: 0, total: 1 },
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

function deps(over: Partial<SessionLoadDeps> = {}): SessionLoadDeps {
  return {
    readProject: vi.fn(async (sid: string) => (sid === 'empty' ? null : project(sid))),
    readChapter: vi.fn(async (sid: string) => `# ${sid} 正文`),
    ...over,
  };
}

describe('createSessionLoadGuard', () => {
  it('新的 start() 让旧票据过期，只认最新一次会话', () => {
    const guard = createSessionLoadGuard();
    const first = guard.start('s1');
    expect(guard.isCurrent(first)).toBe(true);
    const second = guard.start('s2');
    expect(guard.isCurrent(first)).toBe(false);
    expect(guard.isCurrent(second)).toBe(true);
    expect(guard.activeSessionId()).toBe('s2');
  });

  it('leave() 作废所有在途请求（切到空会话 / 卸载）', () => {
    const guard = createSessionLoadGuard();
    const token = guard.start('s1');
    guard.leave();
    expect(guard.isCurrent(token)).toBe(false);
    expect(guard.activeSessionId()).toBeNull();
  });
});

describe('runExclusiveSessionLoad', () => {
  it('加载 project + 上次停的那一章正文', async () => {
    const guard = createSessionLoadGuard();
    const token = guard.start('s1');
    const outcome = await runExclusiveSessionLoad({
      guard,
      token,
      deps: deps({ readChapter: vi.fn(async () => '# 已写正文') }),
    });
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.project.id).toBe('s1');
    expect(outcome.chapterId).toBe('1');
    expect(outcome.chapterText).toBe('# 已写正文');
  });

  it('会话切走后旧请求返回 stale，不带回任何旧项目的标题/正文', async () => {
    const guard = createSessionLoadGuard();
    let releaseOld: (value: ProjectFile | null) => void = () => {};
    const slow = new Promise<ProjectFile | null>((resolve) => { releaseOld = resolve; });
    const first = guard.start('old');
    const pending = runExclusiveSessionLoad({
      guard,
      token: first,
      deps: deps({ readProject: vi.fn(async () => slow) }),
    });
    // 用户在第一次还没返回时就切到新会话。
    const second = guard.start('new');
    releaseOld(project('old'));
    const staleOutcome = await pending;
    expect(staleOutcome).toEqual({ status: 'stale' });
    const fresh = await runExclusiveSessionLoad({ guard, token: second, deps: deps() });
    expect(fresh.status).toBe('ready');
    if (fresh.status === 'ready') expect(fresh.project.id).toBe('new');
  });

  it('会话没有 project.json → missing（不是"有项目但空白"）', async () => {
    const guard = createSessionLoadGuard();
    const outcome = await runExclusiveSessionLoad({
      guard,
      token: guard.start('empty'),
      deps: deps(),
    });
    expect(outcome).toEqual({ status: 'missing' });
  });

  it('project.json 读取拒绝也当作 missing，不把异常抛到界面', async () => {
    const guard = createSessionLoadGuard();
    const outcome = await runExclusiveSessionLoad({
      guard,
      token: guard.start('s1'),
      deps: deps({ readProject: vi.fn(async () => { throw new Error('IPC down'); }) }),
    });
    expect(outcome.status).toBe('missing');
  });

  it('正文读取期间会话又切走了 → 结果仍是 stale', async () => {
    const guard = createSessionLoadGuard();
    const token = guard.start('s1');
    const pending = runExclusiveSessionLoad({
      guard,
      token,
      deps: deps({
        readChapter: vi.fn(async () => {
          guard.start('s2');
          return '# 迟到的正文';
        }),
      }),
    });
    expect(await pending).toEqual({ status: 'stale' });
  });
});
