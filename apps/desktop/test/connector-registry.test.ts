import { describe, it, expect } from "vitest";
import { ConnectorExecutor, AuditStore, createProposal } from "@sparkii/approval";
import { registerConnectorHandlers } from "../electron/main/connector-registry.js";

describe("connector registry", () => {
  it("does not register retired report.export handler", async () => {
    const audit = new AuditStore(":memory:");
    const executor = new ConnectorExecutor(audit);
    registerConnectorHandlers(executor, new Set(["report.export"]));
    expect((executor as any).handlers?.has?.("report.export") ?? false).toBe(false);
    audit.close();
  });
});
