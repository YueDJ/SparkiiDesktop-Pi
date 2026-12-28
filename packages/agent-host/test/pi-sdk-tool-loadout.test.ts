import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentSession,
  createBashToolDefinition,
  createReadToolDefinition,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { resolveToolDefinitions } from "../src/tool-registry.js";

/**
 * Pi 1.0 起，模型可见工具集由会话内部的「工具注册表 + loadout」推导：
 * 每次 prompt 前 `_preparePromptAndToolLoadout()` 会用注册表过滤 `selectedTools` 并回写
 * `agent.state.tools`。0.84.x 允许直接赋值 `session.agent.state.tools`，1.0 会被覆盖成空。
 * 本文件锁定升级后必须成立的装配契约（离线，不访问 provider）。
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-loadout-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function inMemorySettings() {
  return SettingsManager.inMemory({ cacheWarming: "off" });
}

describe("pi 1.0 tool loadout", () => {
  it("declares exactly the saddle tools (customTools + tools)", async () => {
    const cwd = tempDir();
    const read = createReadToolDefinition(cwd, { autoResizeImages: false });
    const bash = createBashToolDefinition(cwd);

    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: inMemorySettings(),
      customTools: [read, bash],
      tools: [read.name, bash.name],
    });
    try {
      const active = [...session.getActiveToolNames()].sort();
      // 不多不少：既不能缺鞍里的工具，也不能因 usesDefaultTools 多出内置工具
      expect(active).toEqual([bash.name, read.name].sort());
      expect(active).not.toContain("write");
      expect(active).not.toContain("edit");
      expect(active).not.toContain("codemode");
      expect(active).not.toContain("tool_search");
    } finally {
      session.dispose();
    }
  });

  it("lists knowledge-qa runtime tools in the system prompt <tools> section instead of (none)", async () => {
    const cwd = tempDir();
    const defs = resolveToolDefinitions(["knowledge.search", "knowledge.fetch_document"], {
      cwd, workspaceRoot: cwd, requestAction: vi.fn(async () => ({ requestId: "r", status: "executed" as const, decision: { decision: "allow" as const, ruleId: "x", reason: "ok" }, result: { ok: true } })),
    });
    expect(defs.map((def) => def.name)).toEqual(["knowledge_search", "knowledge_fetch_document"]);
    expect(defs.every((def) => typeof (def as any).promptSnippet === "string" && (def as any).promptSnippet.length > 0)).toBe(true);
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: inMemorySettings(),
      customTools: defs,
      tools: defs.map((def) => def.name),
      noTools: "builtin",
    });
    try {
      expect(session.systemPrompt).toContain("<tools>");
      expect(session.systemPrompt).toContain("knowledge_search");
      expect(session.systemPrompt).not.toContain("<tools>\n(none)");
      // The persisted system-message patch (sections.tools) must list knowledge_search, not (none).
      const update = (session as any)._preparePromptAndToolLoadout((session as any)._currentBaseSystemPromptOptions());
      expect(update?.sections?.tools).toContain('knowledge_search');
      expect(update?.sections?.tools).toContain('knowledge_fetch_document');
      expect(update?.sections?.tools).not.toContain('(none)');
    } finally {
      session.dispose();
    }
  });

  it("leaks the default builtin tools when customTools is passed without tools", async () => {
    const cwd = tempDir();
    const read = createReadToolDefinition(cwd, { autoResizeImages: false });

    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: inMemorySettings(),
      customTools: [read],
    });
    try {
      const active = session.getActiveToolNames();
      // 这就是为什么 pi-sdk-runtime 必须同时传 tools：只传 customTools 会激活默认内置工具
      expect(active).toContain("bash");
      expect(active).toContain("read");
    } finally {
      session.dispose();
    }
  });

  it("disables a tool again when only the remaining name is activated", async () => {
    const cwd = tempDir();
    const read = createReadToolDefinition(cwd, { autoResizeImages: false });
    const bash = createBashToolDefinition(cwd);

    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: inMemorySettings(),
      customTools: [read, bash],
      tools: [read.name, bash.name],
    });
    try {
      expect([...session.getActiveToolNames()].sort()).toEqual([bash.name, read.name].sort());
      // 换鞍（缩小工具集）：注册表里仍在，但不再声明给模型
      session.setActiveToolsByName([read.name]);
      expect(session.getActiveToolNames()).toEqual([read.name]);
    } finally {
      session.dispose();
    }
  });
});
