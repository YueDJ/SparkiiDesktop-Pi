/**
 * 标书项目归属分类（desktop design §8.2 N4）。
 *
 * 三类：
 *  1. `source.kind === 'tender-radar'` 且 `effectiveAccountId === currentAccountScope` → 当前账号可见；
 *  2. `source.kind === 'tender-radar'` 且 `effectiveAccountId === 'local'` → 仅「本机未归属项目」入口；
 *  3. 无 `source` 的手动/历史项目 → 保持现有跨账号本机可见性，不列入未归属、不可认领。
 *
 * `unconfirmed` 没有 scope：不列任何项目（包括手动项目）。
 *
 * 渲染层只接触不透明 scopeId（主进程按 accountKey 派生的哈希）或已剥离/替换的
 * source.accountId，绝不比较或缓存平台 userId 原文。
 */
import { effectiveAccountId, type ProjectFile, type ProjectSource } from './project-store.js';

export type ProjectAccountState = 'confirmed' | 'unconfirmed' | 'local';

export interface ProjectAccountView {
  state: ProjectAccountState;
  /** 主进程返回的不透明账号作用域（confirmed 为派生哈希，local 为 'local'）；unconfirmed 无。 */
  scopeId?: string;
  email?: string;
}

export type ProjectOwnershipKind = 'current' | 'unclaimed' | 'manual' | 'foreign';

export function isRadarSource(source?: ProjectSource | null): source is ProjectSource {
  return Boolean(source && source.kind === 'tender-radar');
}

export function isOpaqueProjectScope(scopeId: string): boolean {
  return scopeId === 'local' || /^scope_[A-Za-z0-9_-]+$/.test(scopeId);
}

export function projectOwnership(
  project: Pick<ProjectFile, 'source'>,
  account: ProjectAccountView,
): ProjectOwnershipKind {
  if (account.state === 'unconfirmed') return 'foreign';
  const source = project.source;
  if (!isRadarSource(source)) return 'manual';
  const owner = effectiveAccountId(source);
  if (account.state === 'local') {
    return owner === 'local' ? 'current' : 'foreign';
  }
  const scopeId = account.scopeId ?? '';
  if (!scopeId) return owner === 'local' ? 'unclaimed' : 'foreign';
  if (owner === scopeId) return 'current';
  if (owner === 'local') return 'unclaimed';
  return 'foreign';
}

export function partitionProjects<T extends Pick<ProjectFile, 'source'>>(
  projects: ReadonlyArray<T>,
  account: ProjectAccountView,
): { visible: T[]; unclaimed: T[]; foreign: T[] } {
  const visible: T[] = [];
  const unclaimed: T[] = [];
  const foreign: T[] = [];
  for (const project of projects) {
    const kind = projectOwnership(project, account);
    if (kind === 'foreign') foreign.push(project);
    else if (kind === 'unclaimed') unclaimed.push(project);
    else visible.push(project);
  }
  return { visible, unclaimed, foreign };
}

/** 导出按钮归属：当前账号雷达项目与手动/历史项目可用；其他账号/未归属雷达项目不可用。 */
export function canExportProject(project: Pick<ProjectFile, 'source'>, account: ProjectAccountView): boolean {
  const kind = projectOwnership(project, account);
  if (kind === 'manual') return true;
  return kind === 'current';
}

/**
 * 渲染层/缓存可见的项目副本：把 source.accountId 替换为不透明 scope（当前账号 = scopeId，
 * 未归属 = 'local'），其他账号/不可认领项直接剥离，userId 原文不进入 React 列表状态或缓存。
 * `snapshot` 不含账号身份，原样保留。
 */
export function sanitizeProjectForRenderer<T extends ProjectFile>(
  project: T,
  ownership: ProjectOwnershipKind,
  scopeId: string,
): T {
  if (!isRadarSource(project.source)) return project;
  const nextSource: ProjectSource = { ...project.source };
  if (ownership === 'current') nextSource.accountId = scopeId;
  else if (ownership === 'unclaimed') nextSource.accountId = 'local';
  else delete nextSource.accountId;
  return { ...project, source: nextSource };
}
