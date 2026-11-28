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
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
        }
        if (def.sideEffect === "read") {
          if (!("handler" in def) || typeof def.handler !== "function") {
            return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: { code: "CONNECTOR_DENIED", message: "external read handler is not installed in child" } }) }], details: {} };
          }
          const result = await def.handler(params, {
            profileId: process.env.SPARKII_PROFILE_ID ?? "dev",
            sessionId: process.env.SPARKII_SESSION_ID ?? "session",
            actor: "agent",
            requestId: toolCallId,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
        }
        const decision = await opts.propose(connectorWriteProposal(def.name, params, {
          requestId: toolCallId,
          risk: def.sideEffect,
          ...('approval' in def && def.approval ? { presentation: def.approval } : {}),
        }));
        return { content: [{ type: "text", text: JSON.stringify(decision) }], details: {} };
      },
    };
  });
}
