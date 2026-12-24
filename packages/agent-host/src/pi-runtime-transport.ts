import type { ToolImage } from "@sparkii/connectors";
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

export type ConnectorReadImageLimits = {
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  jpegQuality?: number;
};

export type ConnectorReadRequest = {
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Current model capability gate: only render page images when true. */
  supportsImages?: boolean;
  imageLimits?: ConnectorReadImageLimits;
};

export type ConnectorReadResult = {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
  /** 独立图片通道（主进程 → 子进程）；base64 仅内存/本轮模型使用，不落盘。 */
  images?: ToolImage[];
};

export type PiRuntimeEnvelope =
  | { direction: "main-to-runtime"; id: string; command: RpcCommand }
  | { direction: "runtime-to-main"; id: string; response: RpcResponse }
  | { direction: "runtime-to-main"; event: NormalizedEvent; sessionGeneration?: number }
  | { direction: "runtime-to-main"; ready: true }
  | { direction: "runtime-to-main"; proposal: ProposalRequest & { requestId: string }; sessionGeneration?: number; originToken?: RuntimeOriginToken }
  | { direction: "main-to-runtime"; requestId: string; proposalDecision: ProposalDecision; sessionGeneration?: number }
  | { direction: "runtime-to-main"; action: RuntimeActionRequest; sessionGeneration?: number; originToken?: RuntimeOriginToken }
  | { direction: "main-to-runtime"; requestId: string; actionResult: ActionExecutionResult; sessionGeneration?: number }
  | { direction: "runtime-to-main"; connectorRead: ConnectorReadRequest; sessionGeneration?: number; originToken?: RuntimeOriginToken }
  | { direction: "main-to-runtime"; requestId: string; connectorReadResult: ConnectorReadResult; sessionGeneration?: number }
  | { direction: "runtime-to-main"; toolAudit: ToolAuditEvent; sessionGeneration?: number; originToken?: RuntimeOriginToken }
  | { direction: "runtime-to-main"; contentPolicyError: { code: string; message: string }; sessionGeneration?: number };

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

export function proposalEnvelope(proposal: ProposalRequest & { requestId: string }, sessionGeneration = 0, originToken?: RuntimeOriginToken): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", proposal, sessionGeneration, ...(originToken ? { originToken } : {}) };
}

export function proposalDecisionEnvelope(
  requestId: string,
  proposalDecision: ProposalDecision,
  sessionGeneration = 0,
): PiRuntimeEnvelope {
  return { direction: "main-to-runtime", requestId, proposalDecision, sessionGeneration };
}

export function connectorReadEnvelope(connectorRead: ConnectorReadRequest, sessionGeneration = 0, originToken?: RuntimeOriginToken): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", connectorRead, sessionGeneration, ...(originToken ? { originToken } : {}) };
}

export function connectorReadResultEnvelope(
  requestId: string,
  connectorReadResult: ConnectorReadResult,
  sessionGeneration = 0,
): PiRuntimeEnvelope {
  return { direction: "main-to-runtime", requestId, connectorReadResult, sessionGeneration };
}

export function contentPolicyErrorEnvelope(
  contentPolicyError: { code: string; message: string },
  sessionGeneration = 0,
): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", contentPolicyError, sessionGeneration };
}
