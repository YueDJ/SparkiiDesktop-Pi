import type { ApprovalPreviewKind } from '@sparkii/approval';

export const PREVIEW_VISIBLE_LINES = 5;

export const HIGH_RISK_WARNING_COPY =
  '高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问';

export type ApprovalViewModel = {
  title: string;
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

export function present(proposal: unknown): ApprovalViewModel {
  const rec = recordOf(proposal);
  const highRisk = rec.risk === 'high-risk';
  const capability = typeof rec.capability === 'string' ? rec.capability : '';
  const resourceKind = typeof rec.resourceKind === 'string' ? rec.resourceKind : '';
  const memoryEligible = rec.memoryEligible === 'session-shell' || rec.memoryEligible === 'session-tool'
    ? rec.memoryEligible : null;
  const kind = previewKind(rec.preview);
  const lines = kind === 'none' ? [] : previewLines(rec.preview);
  const externalPathWrite = !highRisk && capability === 'fs.write' && resourceKind === 'path';
  const session = !highRisk && memoryEligible === 'session-shell'
    ? '本会话允许普通 Shell'
    : !highRisk && memoryEligible === 'session-tool'
      ? '本会话允许此工具'
      : null;
  const trustDir = externalPathWrite && memoryEligible === null ? '信任此目录' : null;
  return {
    title: (typeof rec.summary === 'string' ? rec.summary : '').trim() || '需要你确认',
    subtitle: highRisk ? HIGH_RISK_WARNING_COPY : null,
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
      allowOnce: highRisk ? '允许' : session ? '允许一次' : trustDir ? '仅本次' : '允许',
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
