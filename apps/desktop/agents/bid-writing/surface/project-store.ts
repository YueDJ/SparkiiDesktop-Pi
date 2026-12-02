/**
 * project.json data model + CRUD over the generic P1 workspace file IPC.
 * Agent-local logic — no platform changes, no business branch in platform core.
 * All reads/writes are fenced by the P1 service (Workspace Admission + audit).
 */
import type { SparkiiApi, WorkspaceFileResult } from '../../../src/types/sparkii-api.js';
import { chapterProgress, chapterStatusOf, type ChapterStatus } from './chapter-status.js';
import { forgetCachedProject } from './project-list-cache.js';

export interface Chapter {
  id: string;
  title: string;
  file?: string;
  blockId?: string;
  /**
   * 四态：未开始 `todo` / 草稿 `draft` / 待复核 `review` / 定稿 `final`。
   * 老项目没有这个字段 → 按 `todo` 读（`normalizeChapterStatus`），不迁移、不改盘；
   * 早期三值 `todo/editing/done` 分别读成 `todo/draft/final`。
   */
  status?: ChapterStatus;
}

export interface KnowledgeBase {
  datasetId: string;
  name: string;
}

export interface ProjectFile {
  id: string;
  name: string;
  client?: string | null;
  deadline?: string | null;
  projectCode?: string | null;
  template?: string | null;
  /**
   * setup    = project skeleton created, user has NOT confirmed writing yet;
   *            no LLM turn has been dispatched. Reference info can be added.
   * drafting = user confirmed; the collaborative writing session has started.
   * exported = final DOCX was compiled.
   */
  status: 'setup' | 'drafting' | 'exported';
  workspacePath: string;
  knowledgeBases: KnowledgeBase[];
  chapters: Chapter[];
  progress: { done: number; total: number };
  version: number;
  createdAt: number;
  updatedAt: number;
}

export const PROJECT_FILE = 'project.json';

/**
 * 大纲不是预置的：新建项目时章节列表为空，由智能体根据招标文件/补充需求
 * 生成（outline 技能），并通过 write 工具更新 project.json 的 chapters 字段。
 */
export const EMPTY_CHAPTERS: Chapter[] = [];

function api(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

export function newProject(input: {
  id: string;
  name: string;
  workspacePath: string;
  client?: string;
  deadline?: string;
  projectCode?: string;
  template?: string;
  knowledgeBases?: KnowledgeBase[];
}): ProjectFile {
  const now = Date.now();
  return {
    id: input.id,
    name: input.name,
    client: input.client ?? null,
    deadline: input.deadline ?? null,
    projectCode: input.projectCode ?? null,
    template: input.template ?? null,
    status: 'setup',
    workspacePath: input.workspacePath,
    knowledgeBases: input.knowledgeBases ?? [],
    chapters: EMPTY_CHAPTERS.map((c) => ({ ...c })),
    progress: { done: 0, total: EMPTY_CHAPTERS.length },
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

export async function readProject(sessionId: string): Promise<ProjectFile | null> {
  const r: WorkspaceFileResult = await api().workspaceRead({ sessionId, path: PROJECT_FILE });
  if (!r.ok || typeof r.content !== 'string') return null;
  try {
    return normalizeProject(JSON.parse(r.content) as ProjectFile);
  } catch {
    return null;
  }
}

/**
 * 读后归一化（只在内存里）：缺 `status` / 写着早期三值的章节统一成四态，
 * 下游（徽标、进度、导出前校验）不必各自猜一遍。**不写盘**——老文件保持不变，
 * 只有用户真的动了大纲或状态才落新值。
 */
export function normalizeProject(project: ProjectFile): ProjectFile {
  const chapters = Array.isArray(project.chapters) ? project.chapters : [];
  return {
    ...project,
    chapters: chapters.map((chapter) => ({ ...chapter, status: chapterStatusOf(chapter) })),
  };
}

export async function writeProject(sessionId: string, project: ProjectFile): Promise<boolean> {
  // 唯一写路径：顺手把 `progress` 对齐成真实定稿数，别让文件里留着 0/0 的装饰数字。
  const next = { ...project, progress: chapterProgress(project.chapters), updatedAt: Date.now() };
  const r: WorkspaceFileResult = await api().workspaceWrite({
    sessionId,
    path: PROJECT_FILE,
    content: JSON.stringify(next, null, 2),
  });
  // 唯一写路径 = 唯一失效点：project.json 一变，列表的持久缓存立刻作废，
  // 下一次打开列表必然重读这一行（导出 / 保存 / 改章节状态 / 换项目都走这里）。
  if (r.ok) forgetCachedProject(next);
  return r.ok;
}

/** Ensure the workspace skeleton (input/output/manuscript/figures/versions/final) exists. */
export async function ensureSkeleton(sessionId: string): Promise<void> {
  const dirs = [
    'input',
    'output',
    'output/manuscript',
    'output/figures',
    'output/versions',
    'output/final',
  ];
  // Independent paths — mkdir is recursive in the fenced IPC, so order does not
  // matter. Parallel cuts six serial admission+audit round trips on project
  // creation (perf; no change to path validation or audit semantics).
  await Promise.all(dirs.map((path) => api().workspaceMkdir({ sessionId, path })));
}

export async function readChapter(sessionId: string, file: string): Promise<string> {
  const r: WorkspaceFileResult = await api().workspaceRead({
    sessionId,
    path: `output/manuscript/${file}`,
  });
  return r.ok && typeof r.content === 'string' ? r.content : '';
}

export async function writeChapter(sessionId: string, file: string, content: string): Promise<boolean> {
  const r: WorkspaceFileResult = await api().workspaceWrite({
    sessionId,
    path: `output/manuscript/${file}`,
    content,
  });
  return r.ok;
}
