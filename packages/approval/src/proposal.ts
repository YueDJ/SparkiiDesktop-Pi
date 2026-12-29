import { createHash, randomUUID } from 'node:crypto';
import type { SideEffect } from '@sparkii/connectors';
import type { ConnectorAuditMode } from './security/connector-contract.js';
import type { ApprovalPresentation, HighRiskReason } from './security/types.js';

export { DEFAULT_APPROVAL_TIMEOUT_MS } from './constants.js';

export type ProposalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'executed' | 'failed';
export type ApprovalPreviewKind = 'diff' | 'text';
export interface ApprovalPreview { kind: ApprovalPreviewKind; lines: string[]; }
export interface ProposalRequest {
  toolName: string; targetSystem: string; summary: string;
  preview?: ApprovalPreview; payload: unknown; risk: SideEffect;
  /** `caller` means the initiating platform router executes after approval. */
  executionMode?: 'proposal' | 'caller';
  auditMode?: ConnectorAuditMode;
  timeoutMs?: number;
  capability?: string;
  resourceKind?: string;
  memoryEligible?: 'session-shell' | 'session-tool' | null;
  highRiskCategory?: HighRiskReason;
  parentProposalId?: string;
  parentActionId?: string;
  presentation?: ApprovalPresentation;
  ruleId?: string;
  reason?: string;
  individualOnly?: boolean;
}
export type ProposalSubmission = ProposalRequest & { requestId: string };

/** 必须逐条确认：高风险 / profile.require-approval / 显式标记，绝不可批量或暂停绕过。 */
export function isIndividualOnlyProposal(proposal: Pick<Proposal, 'risk' | 'ruleId' | 'individualOnly'>): boolean {
  return proposal.risk === 'high-risk'
    || proposal.ruleId === 'profile.require-approval'
    || proposal.individualOnly === true;
}
export interface Proposal {
  id: string; requestId: string; profileId: string; sessionId: string;
  taskId?: string;
  toolName: string; targetSystem: string; summary: string;
  preview?: ApprovalPreview;
  payloadHash: string; payload: unknown; risk: SideEffect;
  executionMode: 'proposal' | 'caller';
  auditMode?: ConnectorAuditMode;
  status: ProposalStatus; createdAt: number;
  decidedAt?: number; decisionBy?: string; decisionNote?: string;
  execution?: { ok: boolean; result?: unknown; error?: string };
  privacyRedacted?: boolean;
  timeoutMs?: number;
  capability?: string;
  resourceKind?: string;
  memoryEligible?: 'session-shell' | 'session-tool' | null;
  highRiskCategory?: HighRiskReason;
  parentProposalId?: string;
  parentActionId?: string;
  presentation?: ApprovalPresentation;
  ruleId?: string;
  reason?: string;
  individualOnly?: boolean;
}

export function toPreviewLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, val]) => [k, sort(val)]));
    return v;
  };
  return JSON.stringify(sort(value));
}
export function hashPayload(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
const SUMMARY_OMITTED_KEYS = new Set(['content', 'bytesBase64', 'base64']);

function summarizeSafeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length > 4096 || /^data:/.test(value)) return '[omitted]';
    return value;
  }
  if (Array.isArray(value)) return value.map(summarizeSafeValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (SUMMARY_OMITTED_KEYS.has(key) || /(?:base64|binary|imagebytes)$/i.test(key)) continue;
      out[key] = summarizeSafeValue(child);
    }
    return out;
  }
  return value;
}

export function summarizePayload(value: unknown, maxLen = 512): string {
  // 审批摘要/审计只需可读元数据：不把文件内容/base64/长串写进 payloadSummary。
  const s = canonicalJson(summarizeSafeValue(value));
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

export function createProposal(req: ProposalSubmission, meta: { profileId: string; sessionId: string; taskId?: string }): Proposal {
  return {
    id: randomUUID(), requestId: req.requestId, ...meta, toolName: req.toolName, targetSystem: req.targetSystem,
    summary: req.summary, payloadHash: hashPayload(req.payload), payload: req.payload,
    risk: req.risk, executionMode: req.executionMode ?? 'proposal',
    ...(req.auditMode !== undefined ? { auditMode: req.auditMode } : {}),
    status: 'pending', createdAt: Date.now(),
    ...(req.preview !== undefined ? { preview: req.preview } : {}),
    ...(req.presentation !== undefined ? { presentation: req.presentation } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(req.capability !== undefined ? { capability: req.capability } : {}),
    ...(req.resourceKind !== undefined ? { resourceKind: req.resourceKind } : {}),
    ...(req.memoryEligible !== undefined ? { memoryEligible: req.memoryEligible } : {}),
    ...(req.highRiskCategory !== undefined ? { highRiskCategory: req.highRiskCategory } : {}),
    ...(req.parentProposalId !== undefined ? { parentProposalId: req.parentProposalId } : {}),
    ...(req.parentActionId !== undefined ? { parentActionId: req.parentActionId } : {}),
    ...(req.ruleId !== undefined ? { ruleId: req.ruleId } : {}),
    ...(req.reason !== undefined ? { reason: req.reason } : {}),
    ...(req.individualOnly !== undefined ? { individualOnly: req.individualOnly } : {}),
  };
}

const allowed: Record<ProposalStatus, ProposalStatus[]> = {
  pending: ['approved', 'denied', 'expired'],
  approved: ['executed', 'failed'],
  denied: [], expired: [], executed: [], failed: [],
};

export function transition(p: Proposal, to: Exclude<ProposalStatus, 'pending'>): Proposal {
  if (!allowed[p.status].includes(to)) throw new Error(`illegal proposal transition ${p.status} -> ${to}`);
  return { ...p, status: to, decidedAt: to === 'denied' || to === 'expired' || to === 'executed' || to === 'failed' ? Date.now() : p.decidedAt };
}

export function isBusinessAuditedProposal(
  proposal: Pick<Proposal, 'executionMode' | 'auditMode'>,
): boolean {
  if (proposal.auditMode === 'engine-action') return false;
  if (proposal.auditMode === 'business-proposal') return true;
  return proposal.executionMode !== 'caller';
}
