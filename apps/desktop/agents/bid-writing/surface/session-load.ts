/**
 * 会话加载的代际保护（P1-11 / S4）。
 *
 * 标书工作台一次会话加载要串四步：project.json → 全章节 → 当前章 → 资料/要求。
 * 用户快速切会话时，上一次加载的迟到结果会把新会话的标题/大纲/正文盖成旧项目
 * （即"串项目"）。这里用代际票据解决：每次 `start()` 让之前所有票据过期，
 * 每个 `setState` 之前都必须先问 `isCurrent(token)`；过期请求整体丢弃。
 *
 * 纯逻辑、不碰 React：jsdom 集成测试只用来验"界面最终属于新会话"。
 */
import type { ProjectFile } from './project-store.js';

export interface SessionLoadToken {
  readonly sessionId: string;
  readonly generation: number;
}

export interface SessionLoadGuard {
  /** 开始一次加载：作废之前所有在途请求，返回本次票据。 */
  start(sessionId: string): SessionLoadToken;
  /** 离开会话 / 卸载：作废所有在途请求。 */
  leave(): void;
  /** 这张票据是否仍属于"当前会话的当前请求"。 */
  isCurrent(token: SessionLoadToken): boolean;
  /** 当前生效的会话 id（没有则是 null）。 */
  activeSessionId(): string | null;
}

export function createSessionLoadGuard(): SessionLoadGuard {
  let generation = 0;
  let active: string | null = null;
  return {
    start(sessionId: string): SessionLoadToken {
      generation += 1;
      active = sessionId;
      return { sessionId, generation };
    },
    leave(): void {
      generation += 1;
      active = null;
    },
    isCurrent(token: SessionLoadToken): boolean {
      return active === token.sessionId && generation === token.generation;
    },
    activeSessionId(): string | null {
      return active;
    },
  };
}

export interface SessionLoadDeps {
  readProject(sessionId: string): Promise<ProjectFile | null>;
  readChapter(sessionId: string, file: string): Promise<string>;
  /** 上次停在哪一章（项目级 localStorage 偏好）；没有就落到第一章。 */
  savedChapterId?(project: ProjectFile): string | null;
}

export type SessionLoadOutcome =
  /** 请求已过期：调用方必须丢弃，不写任何 state。 */
  | { status: 'stale' }
  /** 会话存在但读不到 project.json（空会话 / 文件损坏）。 */
  | { status: 'missing' }
  | { status: 'ready'; project: ProjectFile; chapterId: string | null; chapterText: string };

export async function runExclusiveSessionLoad(input: {
  guard: SessionLoadGuard;
  token: SessionLoadToken;
  deps: SessionLoadDeps;
}): Promise<SessionLoadOutcome> {
  const { guard, token, deps } = input;
  if (!guard.isCurrent(token)) return { status: 'stale' };

  let project: ProjectFile | null = null;
  try {
    project = await deps.readProject(token.sessionId);
  } catch {
    project = null;
  }
  if (!guard.isCurrent(token)) return { status: 'stale' };
  if (!project) return { status: 'missing' };

  // 回到上次停的那一章；没有偏好就落到第一章。
  const saved = deps.savedChapterId?.(project) ?? null;
  const chapter = project.chapters.find((c) => c.id === saved) ?? project.chapters[0] ?? null;
  if (!chapter?.file) {
    // 没有正文文件（大纲还没有章节）：保留空正文，调用方不设当前章。
    return { status: 'ready', project, chapterId: null, chapterText: '' };
  }

  let chapterText = '';
  try {
    chapterText = await deps.readChapter(token.sessionId, chapter.file);
  } catch {
    chapterText = '';
  }
  // 正文还在路上时用户又切走了：整份结果丢弃，绝不写成新会话的正文。
  if (!guard.isCurrent(token)) return { status: 'stale' };
  return { status: 'ready', project, chapterId: chapter.id, chapterText };
}
