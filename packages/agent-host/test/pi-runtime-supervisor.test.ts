import { describe, it, expect, vi } from "vitest";
import {
  PiRuntimeSupervisor,
} from "../src/pi-runtime-supervisor.js";
import {
  responseEnvelope,
  eventEnvelope,
  proposalEnvelope,
  proposalDecisionEnvelope,
  readyEnvelope,
  connectorReadResultEnvelope,
  contentPolicyErrorEnvelope,
  type PiRuntimeEnvelope,
  type PiRuntimeHostHandle,
} from "../src/pi-runtime-transport.js";
import {
  actionResultEnvelope,
  runtimeActionEnvelope,
  type RuntimeActionRequest,
} from "../src/runtime-actions.js";
import { toolAuditEnvelope } from "../src/tool-audit.js";

class FakeHandle implements PiRuntimeHostHandle {
  sent: PiRuntimeEnvelope[] = [];
  private messageCb?: (env: PiRuntimeEnvelope) => void;
  private exitCb?: (code: number | null) => void;
  killed = false;

  postMessage(envelope: PiRuntimeEnvelope) { this.sent.push(envelope); }
  onMessage(cb: (env: PiRuntimeEnvelope) => void) { this.messageCb = cb; return () => { this.messageCb = undefined; }; }
  onExit(cb: (code: number | null) => void) { this.exitCb = cb; return () => { this.exitCb = undefined; }; }
  emit(envelope: PiRuntimeEnvelope) { this.messageCb?.(envelope); }
  kill() { this.killed = true; this.exitCb?.(1); }
}

describe("PiRuntimeSupervisor", () => {
  it("starts idempotently and sends commands", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const a = await sup.start();
    const b = await sup.start();
    expect(a).toBe(b);
    handle.emit(readyEnvelope());
    const p = a.send({ type: "abort" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sent = handle.sent[0];
    expect(sent).toMatchObject({ direction: "main-to-runtime", command: { type: "abort" } });
    const id = "id" in sent ? sent.id : "";
    handle.emit(responseEnvelope(id, { id, type: "response", command: "abort", success: true }));
    await expect(p).resolves.toMatchObject({ success: true });
  });

  it("rejects send when no response arrives", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle, { readinessTimeoutMs: 1000, sendTimeoutMs: 100 });
    const client = await sup.start();
    handle.emit(readyEnvelope());
    await expect(client.send({ type: "abort" })).rejects.toThrow(/timed out/);
  });

  it("rejects pending sends when the child exits", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle, { readinessTimeoutMs: 1000, sendTimeoutMs: 5000 });
    const client = await sup.start();
    handle.emit(readyEnvelope());
    const p = client.send({ type: "abort" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    handle.kill();
    await expect(p).rejects.toThrow(/exited/);
  });

  it("rejects later sends immediately after the child has exited", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle, { readinessTimeoutMs: 1000, sendTimeoutMs: 5000 });
    const client = await sup.start();
    handle.emit(readyEnvelope());
    handle.kill();
    await expect(client.send({ type: "new_session" })).rejects.toThrow(/exited/);
  });

  it("streams events and routes proposals", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const onEvent = vi.fn();
    const onProposal = vi.fn(async () => ({ approved: false, proposalId: "p1", status: "denied" }));
    sup.onProposal(onProposal);
    const client = await sup.start();
    client.onEvent(onEvent);
    handle.emit(eventEnvelope({ type: "agent_start" }));
    expect(onEvent).toHaveBeenCalledWith({ type: "agent_start" }, { sessionGeneration: 0 });

    const proposal = {
      requestId: "p1", toolName: "report.export", targetSystem: "report",
      summary: "export", payload: { path: "a.docx" }, risk: "write" as const,
    };
    handle.emit(proposalEnvelope(proposal, 0, "origin-p1"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onProposal).toHaveBeenCalledWith(proposal, expect.objectContaining({ client, sessionGeneration: 0, originToken: "origin-p1" }));
    expect(handle.sent).toContainEqual(proposalDecisionEnvelope("p1", { approved: false, proposalId: "p1", status: "denied" }));
  });

  it("denies a proposal when the approval handler rejects", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    sup.onProposal(async () => { throw new Error("broker failed"); });
    const client = await sup.start();
    handle.emit(proposalEnvelope({
      requestId: "p2", toolName: "report.export", targetSystem: "report",
      summary: "export", payload: { path: "a.docx" }, risk: "write",
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handle.sent).toContainEqual(proposalDecisionEnvelope("p2", {
      approved: false, proposalId: "p2", status: "denied",
    }));
    expect(client).toBeTruthy();
  });

  it("forwards structured tool audit envelopes to the Main handler", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const onToolAudit = vi.fn();
    sup.onToolAudit(onToolAudit);
    const client = await sup.start();
    expect(client).toBeTruthy();
    handle.emit(toolAuditEnvelope({
      decision: 'denied',
      toolName: 'write',
      rawPath: '../outside.txt',
      resolvedPath: '../outside.txt',
      workspaceRoot: 'C:/ws',
      code: 'OUTSIDE_WORKSPACE',
      ruleId: 'tool.guard.outside_workspace',
    }, 0, 'origin-1'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onToolAudit).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'denied', toolName: 'write', code: 'OUTSIDE_WORKSPACE' }),
      expect.objectContaining({ sessionGeneration: 0, originToken: 'origin-1' }),
    );
    expect(handle.sent).toEqual([]);
  });

  it("forwards content policy errors only for the current session generation", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const onContentPolicyError = vi.fn();
    sup.onContentPolicyError(onContentPolicyError);
    const client = await sup.start();
    expect(client).toBeTruthy();
    handle.emit(contentPolicyErrorEnvelope({ code: 'serialize-error', message: 'bad json' }, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onContentPolicyError).toHaveBeenCalledWith(
      { code: 'serialize-error', message: 'bad json' },
      expect.objectContaining({ sessionGeneration: 0 }),
    );
    onContentPolicyError.mockClear();
    handle.emit(contentPolicyErrorEnvelope({ code: 'serialize-error', message: 'stale' }, 7));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onContentPolicyError).not.toHaveBeenCalled();
  });

  it("routes connector_read to the handler and replies", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const onConnectorRead = vi.fn(async () => ({ ok: true, data: { chunks: [] } }));
    sup.onConnectorRead(onConnectorRead);
    await sup.start();
    handle.emit({
      direction: "runtime-to-main",
      connectorRead: { requestId: "r1", toolName: "knowledge.search", args: { query: "q" } },
      originToken: "origin-r1",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onConnectorRead).toHaveBeenCalledWith({
      requestId: "r1", toolName: "knowledge.search", args: { query: "q" },
    }, expect.objectContaining({ sessionGeneration: 0, originToken: "origin-r1" }));
    expect(handle.sent).toContainEqual(connectorReadResultEnvelope("r1", { ok: true, data: { chunks: [] } }));
  });

  it("routes raw Runtime actions to Main and returns the correlated result", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const request: RuntimeActionRequest = {
      requestId: "a1",
      toolCallId: "call-1",
      toolName: "write",
      args: { path: "C:/ws/a.txt", content: "x" },
    };
    const onAction = vi.fn(async () => ({
      requestId: "a1",
      status: "executed" as const,
      decision: {
        decision: "allow" as const,
        ruleId: "workspace.write",
        reason: "workspace",
      },
      result: { path: "C:/ws/a.txt" },
    }));
    sup.onAction(onAction);
    await sup.start();
    handle.emit(runtimeActionEnvelope(request, 0, "origin-a1"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onAction).toHaveBeenCalledWith(request, expect.objectContaining({ sessionGeneration: 0, originToken: "origin-a1" }));
    expect(handle.sent).toContainEqual(actionResultEnvelope("a1", {
      requestId: "a1",
      status: "executed",
      decision: {
        decision: "allow",
        ruleId: "workspace.write",
        reason: "workspace",
      },
      result: { path: "C:/ws/a.txt" },
    }));
  });

  it("R8 final review rejects late runtime requests and events from a replaced session", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const onAction = vi.fn(async (request: RuntimeActionRequest) => ({
      requestId: request.requestId,
      status: "executed" as const,
      decision: { decision: "allow" as const, ruleId: "test", reason: "test" },
    }));
    const onProposal = vi.fn(async () => ({ approved: false, proposalId: "late-p", status: "denied" }));
    const onConnectorRead = vi.fn(async () => ({ ok: true, data: {} }));
    const onEvent = vi.fn();
    sup.onAction(onAction);
    sup.onProposal(onProposal);
    sup.onConnectorRead(onConnectorRead);
    const client = await sup.start();
    client.onEvent(onEvent);
    handle.emit(readyEnvelope());
    const replaced = client.send({ type: "new_session" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const command = handle.sent.at(-1)!;
    const id = "id" in command ? command.id : "";
    handle.emit(responseEnvelope(id, {
      id, type: "response", command: "new_session", success: true, data: { sessionGeneration: 1 },
    }));
    await replaced;
    expect(client.origin).toMatch(/^[0-9a-f-]{36}$/);
    expect(client.sessionGeneration()).toBe(1);

    handle.emit(eventEnvelope({ type: "agent_start" }, 0));
    handle.emit(proposalEnvelope({
      requestId: "late-p", toolName: "report.export", targetSystem: "report",
      summary: "late", payload: {}, risk: "write",
    }, 0, "origin-late"));
    handle.emit(runtimeActionEnvelope({ requestId: "late-a", toolName: "write", args: {} }, 0, "origin-late"));
    handle.emit({
      direction: "runtime-to-main", sessionGeneration: 0, originToken: "origin-late",
      connectorRead: { requestId: "late-r", toolName: "knowledge.search", args: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onEvent).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
    expect(onProposal).not.toHaveBeenCalled();
    expect(onConnectorRead).not.toHaveBeenCalled();
    expect(handle.sent).toContainEqual(expect.objectContaining({
      requestId: "late-p", sessionGeneration: 0,
      proposalDecision: expect.objectContaining({ status: "denied" }),
    }));
    expect(handle.sent).toContainEqual(expect.objectContaining({
      requestId: "late-a", sessionGeneration: 0,
      actionResult: expect.objectContaining({ status: "denied", decision: expect.objectContaining({ ruleId: "platform.stale-runtime-request" }) }),
    }));
    expect(handle.sent).toContainEqual(expect.objectContaining({
      requestId: "late-r", sessionGeneration: 0,
      connectorReadResult: expect.objectContaining({ error: expect.objectContaining({ code: "STALE_RUNTIME_REQUEST" }) }),
    }));
  });

  it("R8 B1 fails closed for same-generation action, proposal and connector envelopes without origin", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const onAction = vi.fn();
    const onProposal = vi.fn();
    const onConnectorRead = vi.fn();
    sup.onAction(onAction);
    sup.onProposal(onProposal);
    sup.onConnectorRead(onConnectorRead);
    await sup.start();
    handle.emit(runtimeActionEnvelope({ requestId: "no-origin-a", toolName: "write", args: {} }));
    handle.emit(proposalEnvelope({
      requestId: "no-origin-p", toolName: "report.export", targetSystem: "report",
      summary: "late", payload: {}, risk: "write",
    }));
    handle.emit({
      direction: "runtime-to-main",
      connectorRead: { requestId: "no-origin-r", toolName: "knowledge.search", args: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onAction).not.toHaveBeenCalled();
    expect(onProposal).not.toHaveBeenCalled();
    expect(onConnectorRead).not.toHaveBeenCalled();
    expect(handle.sent).toContainEqual(expect.objectContaining({
      requestId: "no-origin-a",
      actionResult: expect.objectContaining({ status: "denied", error: expect.objectContaining({ code: "ORIGIN_REQUIRED" }) }),
    }));
    expect(handle.sent).toContainEqual(expect.objectContaining({
      requestId: "no-origin-p", proposalDecision: expect.objectContaining({ approved: false }),
    }));
    expect(handle.sent).toContainEqual(expect.objectContaining({
      requestId: "no-origin-r", connectorReadResult: expect.objectContaining({ error: expect.objectContaining({ code: "ORIGIN_REQUIRED" }) }),
    }));
  });

  it("fails closed when no Runtime action handler is registered", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    await sup.start();
    handle.emit(runtimeActionEnvelope({
      requestId: "a2",
      toolName: "bash",
      args: { command: "echo unsafe" },
    }, 0, "origin-a2"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handle.sent).toContainEqual(expect.objectContaining({
      direction: "main-to-runtime",
      requestId: "a2",
      actionResult: expect.objectContaining({
        status: "denied",
        decision: expect.objectContaining({
          decision: "deny",
          ruleId: "platform.action-handler-unavailable",
        }),
      }),
    }));
  });

  it("denies connector_read when no handler is registered", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    await sup.start();
    handle.emit({
      direction: "runtime-to-main", originToken: "origin-r2",
      connectorRead: { requestId: "r2", toolName: "knowledge.search", args: { query: "q" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handle.sent).toContainEqual(connectorReadResultEnvelope("r2", {
      ok: false,
      error: { code: "CONNECTOR_DENIED", message: "unhandled" },
    }));
  });

  it("clears the client and reports exit", async () => {
    const handle = new FakeHandle();
    const sup = new PiRuntimeSupervisor(() => handle);
    const onExit = vi.fn();
    sup.onExit(onExit);
    await sup.start();
    handle.emit(readyEnvelope());
    handle.kill();
    expect(onExit).toHaveBeenCalledWith(1);
    expect(handle.killed).toBe(true);
  });

  describe("M3：stop() 等待子进程真正退出", () => {
    /** 手动控制退出时机的句柄：kill() 不自动触发 exit。 */
    class ManualHandle implements PiRuntimeHostHandle {
      kills = 0;
      private messageCb?: (env: PiRuntimeEnvelope) => void;
      private exitCbs = new Set<(code: number | null) => void>();
      postMessage(_envelope: PiRuntimeEnvelope) { /* 测试不需要应答 */ }
      onMessage(cb: (env: PiRuntimeEnvelope) => void) { this.messageCb = cb; return () => { this.messageCb = undefined; }; }
      onExit(cb: (code: number | null) => void) { this.exitCbs.add(cb); return () => { this.exitCbs.delete(cb); }; }
      kill() { this.kills += 1; }
      emitExit(code: number | null = 0) { for (const cb of [...this.exitCbs]) cb(code); }
      ready() { this.messageCb?.(readyEnvelope()); }
    }

    it("kill 不阻塞 stop：exit 到达后 stop 才 resolve", async () => {
      const handle = new ManualHandle();
      const sup = new PiRuntimeSupervisor(() => handle);
      await sup.start();
      let exitedAt = 0;
      const stop = sup.stop();
      // 还没退出 ⇒ stop 必须仍在等
      await new Promise((resolve) => setTimeout(resolve, 10));
      let settled = false;
      void stop.then(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      exitedAt = Date.now();
      handle.emitExit(0);
      await stop;
      expect(Date.now()).toBeGreaterThanOrEqual(exitedAt);
      expect(handle.kills).toBe(1);
    });

    it("超时后强杀仍无 exit 确认：stop 必须拒绝，不得假报关机成功", async () => {
      const handle = new ManualHandle();
      const logger = { warn: vi.fn() };
      const sup = new PiRuntimeSupervisor(() => handle, { stopTimeoutMs: 50, logger });
      await sup.start();
      const startedAt = Date.now();
      await expect(sup.stop()).rejects.toThrow(/did not exit after forced kill/);
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(40);
      expect(elapsed).toBeLessThan(2_000);
      expect(handle.kills).toBe(2);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("did not exit"));
    });

    it("强杀宽限期内出现 exit：stop 等待确认后成功返回", async () => {
      const handle = new ManualHandle();
      const sup = new PiRuntimeSupervisor(() => handle, { stopTimeoutMs: 30 });
      await sup.start();
      const stop = sup.stop();
      setTimeout(() => handle.emitExit(0), 45);
      await expect(stop).resolves.toBeUndefined();
      expect(handle.kills).toBe(2);
    });

    it("句柄同一性守卫（防御性）：旧句柄迟到 exit 不清理新句柄、不通知 onExit", async () => {
      const first = new ManualHandle();
      const second = new ManualHandle();
      const handles = [first, second];
      const sup = new PiRuntimeSupervisor(
        () => handles.shift()!,
        { stopTimeoutMs: 30, sendTimeoutMs: 50 },
      );
      const onExit = vi.fn();
      sup.onExit(onExit);
      const client1 = await sup.start();
      await expect(sup.stop()).rejects.toThrow(/did not exit after forced kill/); // 第一个句柄不会自己退出
      const client2 = await sup.start();
      expect(client2).not.toBe(client1);
      first.emitExit(1);                                // 旧句柄迟到 exit
      expect(onExit).not.toHaveBeenCalledWith(1);       // 不得把「当前运行时退出了」报给订阅者
      // 新句柄仍然可用：start() 幂等返回同一个 client，send 不会因旧 exit 被拒。
      second.ready();
      expect(await sup.start()).toBe(client2);
      const p = client2.send({ type: "abort" });
      // 没有应答 ⇒ 走 sendTimeout；关键是它**不是**「runtime exited」。
      await expect(p).rejects.toThrow(/timed out/);
    });
  });
});
