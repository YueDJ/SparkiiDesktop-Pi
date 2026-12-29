import type { RpcCommand, RpcResponse, NormalizedEvent } from "./types.js";
import type { ProposalRequest } from "@sparkii/approval";
import type { RuntimeOriginToken } from "./runtime-actions.js";
import type {
  ActionExecutionResult,
  RuntimeActionRequest,
} from "./runtime-actions.js";
import type { ToolAuditEvent } from "./tool-audit.js";

export interface ProposalDecision {
  approved: boolean;
  /** 仅当存在 Gate proposal 时存在（初始审批/超时/隐私/业务拒绝）；pre-submit 拒绝（admission/owner/task 失效，未调用 gate.submit）缺失。 */
  proposalId?: string;
  status: string;
  result?: unknown;
  /** How far the user meant the approval to reach. Absent means a single action. */
  approvalScope?: 'once' | 'task' | 'session' | 'trust-dir';
  code?: string;
  ruleId?: string;
  reason?: string;
  cancelReason?: 'task-revoked' | 'owner-inactive' | 'user-denied' | 'user-cancelled' | 'timeout' | 'privacy-redacted';
}

export type ConnectorReadRequest = {
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
  supportsImages?: boolean;
  imageLimits?: Record<string, number>;
};

export type ConnectorReadResult = {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
  images?: Array<{ page?: number; total?: number; mimeType?: string; data?: string; width?: number; height?: number; bytes?: number }>;
};

export type PiRuntimeEnvelope =
  | { direction: "main-to-runtime"; id: string; command: RpcCommand }
  | { direction: "runtime-to-main"; id: string; response: RpcResponse }
  | { direction: "runtime-to-main"; event: NormalizedEvent; sessionGeneration?: number }
  | { direction: "runtime-to-main"; ready: true }
  | { direction: "runtime-to-main"; action: RuntimeActionRequest; sessionGeneration?: number; originToken?: RuntimeOriginToken }
  | { direction: "main-to-runtime"; requestId: string; actionResult: ActionExecutionResult; sessionGeneration?: number }
  | { direction: "runtime-to-main"; toolAudit: ToolAuditEvent; sessionGeneration?: number; originToken?: RuntimeOriginToken }
  | { direction: "runtime-to-main"; contentPolicyError: { code: string; message: string; count?: number }; sessionGeneration?: number }
  | { direction: "runtime-to-main"; contentPolicyErrors: Array<{ code: string; message: string; count?: number }>; sessionGeneration?: number }
  | { direction: "runtime-to-main"; contentPolicyDiagnostics: Array<{ code: string; severity: "info" | "warn"; message: string; count?: number }>; sessionGeneration?: number };

export function readyEnvelope(): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", ready: true };
}

export interface PiRuntimeEventContext {
  sessionGeneration: number;
}

export interface PiRuntimeRequestContext {
  client: PiRuntimeClient;
  sessionGeneration: number;
  originToken?: RuntimeOriginToken;
}

export interface PiRuntimeClient {
  readonly origin: string;
  sessionGeneration(): number;
  send(command: RpcCommand): Promise<RpcResponse>;
  onEvent(callback: (event: NormalizedEvent, context: PiRuntimeEventContext) => void): () => void;
  close(): void;
}

export interface PiRuntimeHostHandle {
  postMessage(envelope: PiRuntimeEnvelope): void;
  onMessage(callback: (envelope: PiRuntimeEnvelope) => void): () => void;
  onExit(callback: (code: number | null) => void): () => void;
  kill(): void;
}

export function commandEnvelope(id: string, command: RpcCommand): PiRuntimeEnvelope {
  return { direction: "main-to-runtime", id, command };
}

export function responseEnvelope(id: string, response: RpcResponse): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", id, response };
}

export function eventEnvelope(event: NormalizedEvent, sessionGeneration = 0): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", event, sessionGeneration };
}

export function contentPolicyErrorEnvelope(
  contentPolicyError: { code: string; message: string; count?: number },
  sessionGeneration = 0,
): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", contentPolicyError, sessionGeneration };
}

export function contentPolicyErrorsEnvelope(
  contentPolicyErrors: Array<{ code: string; message: string; count?: number }>,
  sessionGeneration = 0,
): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", contentPolicyErrors, sessionGeneration };
}

export function contentPolicyDiagnosticsEnvelope(
  contentPolicyDiagnostics: Array<{ code: string; severity: "info" | "warn"; message: string; count?: number }>,
  sessionGeneration = 0,
): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", contentPolicyDiagnostics, sessionGeneration };
}
