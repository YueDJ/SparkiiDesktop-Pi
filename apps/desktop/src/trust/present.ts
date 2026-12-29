import { isIndividualOnlyProposal, type ApprovalPreviewKind } from '@sparkii/approval';

export const PREVIEW_VISIBLE_LINES = 5;

export const HIGH_RISK_WARNING_COPY =
  '高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问';

export type ApprovalViewModel = {
  title: string;
  ruleId: string | null;
  reason: string | null;
  impact: string | null;
  noiseHint: string | null;
  individualOnly: boolean;
  subtitle: string | null;
  highRiskCategory: string | null;
  preview: {
    kind: ApprovalPreviewKind | 'none';
    lines: string[];
    visibleLines: string[];
    hiddenCount: number;
  };
  chrome: {
    mode: 'panel' | 'modal';
    showRisk: boolean;
    showCountdown: boolean;
    showNote: boolean;
  };
  actions: {
    reject: '拒绝';
    allow: '允许';
    allowOnce: string;
    confirmAllow: '再次确认允许';
    session: string | null;
    trustDir: string | null;
  };
};

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function previewLines(preview: unknown): string[] {
  const rec = recordOf(preview);
  if (!Array.isArray(rec.lines)) return [];
  return rec.lines.filter((line): line is string => typeof line === 'string');
}

function previewKind(preview: unknown): ApprovalPreviewKind | 'none' {
  const rec = recordOf(preview);
  return rec.kind === 'diff' || rec.kind === 'text' ? rec.kind : 'none';
}

export function isIndividualOnlyApproval(proposal: unknown): boolean {
  const rec = recordOf(proposal);
  return isIndividualOnlyProposal({
    risk: typeof rec.risk === 'string' ? rec.risk as never : 'write',
    ruleId: typeof rec.ruleId === 'string' ? rec.ruleId : undefined,
    individualOnly: rec.individualOnly === true,
  });
}

export function present(proposal: unknown): ApprovalViewModel {
  const rec = recordOf(proposal);
  const highRisk = rec.risk === 'high-risk';
  const requireApprovalRule = !highRisk && isIndividualOnlyApproval(rec);
  const individualOnly = highRisk || requireApprovalRule;
  const capability = typeof rec.capability === 'string' ? rec.capability : '';
  const resourceKind = typeof rec.resourceKind === 'string' ? rec.resourceKind : '';
  const memoryEligible = rec.memoryEligible === 'session-shell' || rec.memoryEligible === 'session-tool'
    ? rec.memoryEligible : null;
  const kind = previewKind(rec.preview);
  const lines = kind === 'none' ? [] : previewLines(rec.preview);
  const externalPathWrite = !individualOnly && capability === 'fs.write' && resourceKind === 'path';
  const session = !individualOnly && memoryEligible === 'session-shell'
    ? '本会话允许普通 Shell'
    : !individualOnly && memoryEligible === 'session-tool'
      ? '本会话允许此工具'
      : null;
  const trustDir = externalPathWrite && memoryEligible === null ? '信任此目录' : null;
  const ruleId = typeof rec.ruleId === 'string' && rec.ruleId.trim() ? rec.ruleId.trim() : null;
  const reason = typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : null;
  const impactParts = [capability, resourceKind].filter((part) => typeof part === 'string' && part.trim().length > 0);
  const impact = impactParts.length ? impactParts.join(' · ') : null;
  const noiseHint = highRisk
    ? '高危操作永远逐次确认（不可关闭/不可批量/不受静音影响）'
    : requireApprovalRule
      ? '该 Profile 要求每次确认（不可关闭/不可批量/不可暂停绕过，仅可逐条允许一次或拒绝）'
      : session
        ? `如何以后不再弹：点「${session}」（仅本次会话有效，重启失效）`
        : trustDir
          ? '如何以后不再弹：点「信任此目录」（高危目录不可信任；设置→权限与审批可撤销）'
          : '如何以后不再弹：在「设置 → 运行 → 权限与审批」管理信任目录与会话级授权';
  return {
    title: (typeof rec.summary === 'string' ? rec.summary : '').trim() || '需要你确认',
    ruleId,
    reason,
    impact,
    noiseHint,
    individualOnly,
    subtitle: highRisk
      ? HIGH_RISK_WARNING_COPY
      : requireApprovalRule ? '该 Profile 要求每次确认（不可关闭/不可批量/不受静音影响）' : null,
    highRiskCategory: typeof rec.highRiskCategory === 'string' ? rec.highRiskCategory : null,
    preview: {
      kind,
      lines,
      visibleLines: lines.slice(0, PREVIEW_VISIBLE_LINES),
      hiddenCount: Math.max(0, lines.length - PREVIEW_VISIBLE_LINES),
    },
    chrome: {
      mode: highRisk ? 'modal' : 'panel',
      showRisk: highRisk,
      showCountdown: highRisk,
      showNote: highRisk,
    },
    actions: {
      reject: '拒绝',
      allow: '允许',
      allowOnce: highRisk ? '允许' : session ? '允许一次' : trustDir || requireApprovalRule ? '仅本次' : '允许',
      confirmAllow: '再次确认允许',
      session,
      trustDir,
    },
  };
}

export function partitionApprovals<T>(pending: T[]): { routine: T[]; highRisk: T[] } {
  const routine: T[] = [];
  const highRisk: T[] = [];
  for (const proposal of pending) {
    if (present(proposal).chrome.mode === 'modal') highRisk.push(proposal);
    else routine.push(proposal);
  }
  return { routine, highRisk };
}
