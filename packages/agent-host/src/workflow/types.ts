import type { ProposalRequest, Proposal } from '@sparkii/approval';
import type { ToolResult } from '@sparkii/connectors';

export interface WorkflowStep {
  id: string;
  type: 'tool' | 'skill' | 'llm' | 'human';
  ref: string;
  inputs?: { from: string | string[] };
  map?: Record<string, string>;
  template?: string;
}
/**
 * B7：engine 从单值 'linear' 放宽为 'linear' | 'contract-review'；
 * steps 可选（合同专用编排器使用 v2/engine=contract-review/phases，无 steps）。
 * 其它智能体 version:1/engine:linear 语义逐字不变。
 */
export interface WorkflowDef {
  version: 1 | 2;
  engine: 'linear' | 'contract-review';
  steps?: WorkflowStep[];
  phases?: string[];
}
export interface RunContext {
  profileId: string; sessionId: string; actor: string; input: Record<string, unknown>;
  sendPrompt(text: string, task?: string): Promise<string>;
  runTool(toolName: string, args: unknown): Promise<ToolResult>;
  requestApproval(req: ProposalRequest): Promise<Proposal>;
}
export type WorkflowEvent =
  | { type: 'step_started'; stepId: string }
  | { type: 'step_completed'; stepId: string; output: unknown }
  | { type: 'tool_call'; stepId: string; toolName: string }
  | { type: 'approval_required'; stepId: string; proposalId: string }
  | { type: 'workflow_completed'; result: unknown }
  | { type: 'workflow_failed'; stepId: string; error: { code: string; message: string } };
export interface WorkflowRunner { run(def: WorkflowDef, ctx: RunContext): AsyncIterable<WorkflowEvent>; }
