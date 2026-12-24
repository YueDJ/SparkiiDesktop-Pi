/**
 * 审核进度模型（spec §4.4.4）：四阶段 UI 映射（解析/对照清单/核对原文/生成建议），
 * 纯函数构造/推进，持久化与事件由 orchestrator 调用 review-store 完成。
 */
import type { ContractProgress, ContractProgressPhase } from '../../../shared/contract-review/domain.js';

export type ProgressStageId = ContractProgress['stages'][number]['id'];
export type ProgressStageState = ContractProgress['stages'][number]['state'];

export const PROGRESS_STAGE_LABELS: Record<ProgressStageId, string> = {
  parse: '解析',
  checklist: '对照清单',
  verify: '核对原文',
  suggest: '生成建议',
};

const STAGE_ORDER: ProgressStageId[] = ['parse', 'checklist', 'verify', 'suggest'];

export function phaseStage(phase: ContractProgressPhase): ProgressStageId {
  switch (phase) {
    case 'prepare':
    case 'parse':
      return 'parse';
    case 'deterministic':
    case 'retrieve':
      return 'checklist';
    case 'review':
    case 'verify':
      return 'verify';
    case 'finalize':
      return 'suggest';
  }
}

export function createInitialProgress(input: {
  reviewId: string;
  sessionId: string;
  runId: string;
  now: string;
}): ContractProgress {
  return {
    reviewId: input.reviewId,
    sessionId: input.sessionId,
    runId: input.runId,
    status: 'running',
    phase: 'prepare',
    stages: STAGE_ORDER.map((id) => ({
      id,
      label: PROGRESS_STAGE_LABELS[id],
      state: 'pending',
    })),
    groups: [],
    startedAt: input.now,
    updatedAt: input.now,
  };
}

/** 推进 phase 并同步四阶段状态（当前阶段 active，之前的 done）。 */
export function advanceProgressPhase(
  progress: ContractProgress,
  phase: ContractProgressPhase,
  now: string,
): ContractProgress {
  const stage = phaseStage(phase);
  const currentIndex = STAGE_ORDER.indexOf(stage);
  const stages = progress.stages.map((item) => {
    const index = STAGE_ORDER.indexOf(item.id);
    let state = item.state;
    if (index < currentIndex) state = 'done';
    else if (index === currentIndex) state = 'active';
    else state = 'pending';
    return { ...item, state };
  });
  return {
    ...progress,
    phase,
    stages,
    updatedAt: now,
  };
}

export function setProgressStageState(
  progress: ContractProgress,
  stageId: ProgressStageId,
  state: ProgressStageState,
  now: string,
): ContractProgress {
  return {
    ...progress,
    stages: progress.stages.map((item) => (item.id === stageId ? { ...item, state } : item)),
    updatedAt: now,
  };
}

export function addProgressGroups(
  progress: ContractProgress,
  groups: Array<{ id: string; title: string }>,
  now: string,
): ContractProgress {
  const existing = new Map(progress.groups.map((group) => [group.id, group]));
  const nextGroups = groups.map((group) => {
    const prior = existing.get(group.id);
    if (prior) return prior;
    return { id: group.id, title: group.title, state: 'pending' as const, attempts: 0 };
  });
  return { ...progress, groups: nextGroups, updatedAt: now };
}

export function updateProgressGroup(
  progress: ContractProgress,
  groupId: string,
  patch: Partial<ContractProgress['groups'][number]>,
  now: string,
): ContractProgress {
  let found = false;
  const groups = progress.groups.map((group) => {
    if (group.id !== groupId) return group;
    found = true;
    return { ...group, ...patch };
  });
  if (!found) {
    groups.push({
      id: groupId,
      title: groupId,
      state: patch.state ?? 'pending',
      attempts: patch.attempts ?? 0,
      ...(patch.error !== undefined ? { error: patch.error } : {}),
    });
  }
  return { ...progress, groups, updatedAt: now };
}

export function markProgressStatus(
  progress: ContractProgress,
  status: ContractProgress['status'],
  now: string,
  error?: { code: string; message: string },
): ContractProgress {
  const allDone = status === 'completed' || status === 'partial';
  const stages = allDone
    ? progress.stages.map((item) => ({ ...item, state: 'done' as const }))
    : progress.stages;
  return {
    ...progress,
    status,
    stages,
    updatedAt: now,
    ...(error ? { error } : {}),
  };
}

/** 供 orchestrator/UI 展示的安全副本。 */
export function cloneProgress(progress: ContractProgress): ContractProgress {
  return JSON.parse(JSON.stringify(progress)) as ContractProgress;
}
