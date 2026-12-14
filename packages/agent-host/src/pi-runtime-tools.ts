import type { ProposalRequest } from "@sparkii/approval";
import type { ToolDef, ExternalToolDefinition } from "@sparkii/connectors";
import { jsonSchemaToTypeBox } from "./bridge/typebox.js";
import type { ConnectorReadRequest, ConnectorReadResult, ProposalDecision } from "./pi-runtime-transport.js";
import { connectorWriteProposal } from "./write-tool-presentation.js";

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>;
}

function isToolFailure(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const rec = result as Record<string, unknown>;
  if (rec.ok === false || rec.success === false || rec.error !== undefined) return true;
  return rec.approved === false && typeof rec.status === 'string'
    && ['denied', 'expired', 'failed'].includes(rec.status);
}

function toolExecutionResult(result: unknown): {
  content: Array<{ type: string; text: string }>;
  details: unknown;
  isError?: boolean;
} {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    details: {},
    ...(isToolFailure(result) ? { isError: true } : {}),
  };
}

export function buildPiRuntimeTools(opts: {
  tools: Array<ToolDef | ExternalToolDefinition>;
  propose: (
    request: ProposalRequest & { requestId: string },
  ) => Promise<ProposalDecision>;
  connectorRead?: (request: ConnectorReadRequest) => Promise<ConnectorReadResult>;
}): PiToolDefinition[] {
  return opts.tools.map((def) => {
    // Model APIs restrict function names to [a-zA-Z0-9_-]; keep the original
    // name for proposals while exposing a sanitized name to the agent SDK.
    const sdkName = def.name.replace(/[^a-zA-Z0-9_-]+/g, "_");
    return {
      name: sdkName,
      label: sdkName,
      description: def.description,
      parameters: jsonSchemaToTypeBox(def.params),
      async execute(toolCallId: string, params: Record<string, unknown>) {
        if (def.host === "main" && def.sideEffect === "read") {
          const result = opts.connectorRead
            ? await opts.connectorRead({
              requestId: toolCallId,
              toolName: def.name,
              args: params,
            })
            : { ok: false, error: { code: "CONNECTOR_DENIED", message: "unhandled" } };
          return toolExecutionResult(result);
        }
        if (def.sideEffect === "read") {
          if (!("handler" in def) || typeof def.handler !== "function") {
            return toolExecutionResult({ ok: false, error: { code: "CONNECTOR_DENIED", message: "external read handler is not installed in child" } });
          }
          const result = await def.handler(params, {
            profileId: process.env.SPARKII_PROFILE_ID ?? "dev",
            sessionId: process.env.SPARKII_SESSION_ID ?? "session",
            actor: "agent",
            requestId: toolCallId,
          });
          return toolExecutionResult(result);
        }
        const decision = await opts.propose(connectorWriteProposal(def.name, params, {
          requestId: toolCallId,
          risk: def.sideEffect,
          ...('approval' in def && def.approval ? { presentation: def.approval } : {}),
        }));
        return toolExecutionResult(decision);
      },
    };
  });
}
