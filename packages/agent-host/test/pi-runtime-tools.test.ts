import { describe, it, expect, vi } from "vitest";
import { buildPiRuntimeTools } from "../src/pi-runtime-tools.js";

describe("buildPiRuntimeTools", () => {
  it("executes read tools locally", async () => {
    const read = {
      name: "document.read", description: "read", sideEffect: "read" as const,
      params: { type: "object", properties: { path: { type: "string" } } },
      handler: vi.fn(async () => ({ ok: true, data: { text: "hello" } })),
    };
    const tools = buildPiRuntimeTools({ tools: [read], propose: vi.fn() });
    expect(tools[0].name).toBe("document_read");
    const result = await tools[0].execute("id1", { path: "a.pdf" });
    expect(read.handler).toHaveBeenCalled();
    expect(result.content[0].text).toContain("hello");
  });

  it("proposes write tools instead of executing them", async () => {
    const write = {
      name: "report.export", description: "export", sideEffect: "write" as const,
      params: { type: "object", properties: {} },
      handler: vi.fn(),
    };
    const propose = vi.fn(async () => ({ approved: false, proposalId: "p1", status: "denied" }));
    const tools = buildPiRuntimeTools({ tools: [write], propose });
    expect(tools[0].name).toBe("report_export");
    const result = await tools[0].execute("id2", { path: "a.docx" });
    expect(write.handler).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("denied");
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "report.export",
      risk: "write",
      summary: "导出报告",
    }));
    expect(String(propose.mock.calls[0][0].summary)).not.toContain("{");
  });

  it("uses 导出《title》 when report.export has a title", async () => {
    const write = {
      name: "report.export", description: "export", sideEffect: "write" as const,
      params: { type: "object", properties: {} },
      handler: vi.fn(),
    };
    const propose = vi.fn(async () => ({ approved: true, proposalId: "p1", status: "approved" }));
    const tools = buildPiRuntimeTools({ tools: [write], propose });
    await tools[0].execute("id3", { title: "采购合同", sections: [{ heading: "摘要" }] });
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({
      summary: "导出《采购合同》",
      preview: { kind: "text", lines: ["摘要"] },
    }));
  });

  it("routes main-hosted reads through the main connector", async () => {
    const read = {
      name: "knowledge.search",
      description: "search",
      sideEffect: "read" as const,
      host: "main" as const,
      params: { type: "object", properties: {} },
      handler: vi.fn(),
    };
    const connectorRead = vi.fn(async () => ({ ok: true as const, data: { items: [] } }));
    const tools = buildPiRuntimeTools({ tools: [read], propose: vi.fn(), connectorRead });
    const result = await tools[0].execute("id4", { query: "q" });
    expect(read.handler).not.toHaveBeenCalled();
    expect(connectorRead).toHaveBeenCalledWith(expect.objectContaining({ toolName: "knowledge.search", args: { query: "q" } }));
    expect(JSON.parse(result.content[0].text)).toMatchObject({ ok: true, data: { items: [] } });
  });

  it('marks a main-hosted read failure as isError for the runtime and UI', async () => {
    const read = {
      name: 'knowledge.fetch_document',
      description: 'fetch',
      sideEffect: 'read' as const,
      host: 'main' as const,
      params: { type: 'object', properties: {} },
      handler: vi.fn(),
    };
    const connectorRead = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'CONNECTOR_IO', message: '原文下载超时（180 秒）' },
    }));
    const tools = buildPiRuntimeTools({ tools: [read], propose: vi.fn(), connectorRead });
    const result = await tools[0].execute('id-fail', { documentId: 'd1', datasetId: 'ds' }) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ ok: false, error: { code: 'CONNECTOR_IO' } });
  });

  it("proposes main-hosted writes instead of routing them through connector reads", async () => {
    const write = {
      name: "personal.notes.save",
      description: "save",
      sideEffect: "write" as const,
      host: "main" as const,
      params: { type: "object", properties: {} },
    };
    const propose = vi.fn(async () => ({ approved: true, proposalId: "p1", status: "approved" }));
    const connectorRead = vi.fn();
    const tools = buildPiRuntimeTools({ tools: [write], propose, connectorRead });
    await tools[0].execute("id5", { targetTenderId: "M-1", text: "note" });
    expect(connectorRead).not.toHaveBeenCalled();
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ toolName: "personal.notes.save", risk: "write" }));
  });

  it("carries trusted approval presentation from an external write declaration", async () => {
    const write = {
      name: "tender.generate_analysis", description: "generate", sideEffect: "high-risk" as const,
      host: "main" as const,
      params: { type: "object", properties: {} },
      approval: { summary: "生成团队详评", details: ["预计成本 ¥2 · 约 1–3 分钟 · 缓存优先"] },
    };
    const propose = vi.fn(async () => ({ approved: false, proposalId: "p1", status: "denied" }));
    const tools = buildPiRuntimeTools({ tools: [write], propose });
    await tools[0].execute("id6", { targetTenderId: "T-1" });
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "tender.generate_analysis",
      summary: "生成团队详评",
      preview: { kind: "text", lines: ["预计成本 ¥2 · 约 1–3 分钟 · 缓存优先"] },
    }));
  });
});

import { buildUnifiedPiRuntimeTools, actionResultToToolResult } from '../src/pi-runtime-tools.js';
import { declareExternalTool } from '@sparkii/connectors';
it('routes every unified tool through requestAction and never calls handler', async () => {
  const handler = vi.fn();
  const tool = declareExternalTool({ name: 'tender.status', description: 'x', params: { type: 'object', properties: {} }, sideEffect: 'write' } as any, handler);
  const requestAction = vi.fn(async () => ({ requestId: 'c1', status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' }, result: { ok: true } }));
  const [def] = buildUnifiedPiRuntimeTools({ tools: [tool], requestAction });
  const out = await def.execute('c1', { a: 1 }, undefined, undefined, { model: { input: ['text', 'image'], inputLimits: { images: { resize: { maxWidth: 100, maxHeight: 100, maxBytes: 1000, jpegQuality: 80 } } } } });
  expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'c1', toolCallId: 'c1', toolName: 'tender.status', args: { a: 1 }, executionHints: { supportsImages: true, imageLimits: { maxWidth: 100, maxHeight: 100, maxBytes: 1000, jpegQuality: 80 } } }));
  expect(handler).not.toHaveBeenCalled();
  expect(out.isError).toBeUndefined();
  const denied = actionResultToToolResult({ requestId: 'c2', status: 'denied', decision: { decision: 'deny', ruleId: 'x', reason: 'nope' }, error: { code: 'ACTION_DENIED', message: 'nope' } });
  expect(denied.isError).toBe(true);
});
