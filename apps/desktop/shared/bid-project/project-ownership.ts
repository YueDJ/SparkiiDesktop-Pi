/**
 * 标书项目归属分类（desktop design §8.2 N4）。
 *
 * 三类：
 *  1. `source.kind === 'tender-radar'` 且 `effectiveAccountId === currentAccountKey` → 当前账号可见；
 *  2. `source.kind === 'tender-radar'` 且 `effectiveAccountId === 'local'` → 仅「本机未归属项目」入口；
 *  3. 无 `source` 的手动/历史项目 → 保持现有跨账号本机可见性，不列入未归属、不可认领。
 *
 * `unconfirmed` 没有 accountKey：不列任何项目（包括手动项目）。
 */
import { effectiveAccountId, type ProjectFile, type ProjectSource } from './project-store.js';

export type ProjectAccountState = 'confirmed' | 'unconfirmed' | 'local';

export interface ProjectAccountView {
  state: ProjectAccountState;
  /** confirmed = 平台 userId；local = 'local'；unconfirmed 无 key。 */
  accountKey?: string;
  email?: string;
}

export type ProjectOwnershipKind = 'current' | 'unclaimed' | 'manual' | 'foreign';

export function isRadarSource(source?: ProjectSource | null): source is ProjectSource {
  return Boolean(source && source.kind === 'tender-radar');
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
  const accountKey = account.accountKey ?? '';
  if (!accountKey) return owner === 'local' ? 'unclaimed' : 'foreign';
  if (owner === accountKey) return 'current';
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
