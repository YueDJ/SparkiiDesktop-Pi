import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { listPiSessions, readPiSessionEntries, readPiSessionMessages, resetSessionCatalogStats, sessionCatalogStats } from "../src/session-catalog.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("session-catalog", () => {
  it("reads messages from a session jsonl file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sparkii-cat-"));
    const file = join(dir, "s.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "2026-08-26T00:00:00.000Z", cwd: dir }),
        JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-08-26T00:00:01.000Z", message: { role: "user", content: "hi" } }),
      ].join("\n"),
      "utf8",
    );
    const messages = readPiSessionMessages(file);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toBe("hi");
  });

  it("reads full session entries including tool calls and compaction", () => {
    const dir = mkdtempSync(join(tmpdir(), "sparkii-cat-entries-"));
    const file = join(dir, "s.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "2026-08-26T00:00:00.000Z", cwd: dir }),
        JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-08-26T00:00:01.000Z", message: { role: "user", content: "hi" } }),
        JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-08-26T00:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }] } }),
        JSON.stringify({ type: "compaction", id: "c1", parentId: "m2", timestamp: "2026-08-26T00:00:03.000Z", summary: "summarized", firstKeptEntryId: "m2", tokensBefore: 1000 }),
      ].join("\n"),
      "utf8",
    );

    const entries = readPiSessionEntries(file);
    expect(entries.map((e) => e.type)).toEqual(["message", "message", "compaction"]);
    expect(entries[1]).toMatchObject({ type: "message", id: "m2" });
    expect(entries[2]).toMatchObject({ type: "compaction", tokensBefore: 1000 });
  });

  it("filters legacy approval custom entries from readPiSessionEntries", () => {
    const dir = mkdtempSync(join(tmpdir(), "sparkii-session-catalog-"));
    const file = join(dir, "s.jsonl");
    writeFileSync(file, [
      { type: "session", id: "s1", version: 3 },
      { type: "message", id: "m1", message: { role: "user", content: "hi" } },
      { type: "custom", id: "c1", customType: "approval_required", data: { requestId: "r1", toolName: "write" } },
      { type: "custom", id: "c2", customType: "approval_resolved", data: { requestId: "r1", status: "approved" } },
      { type: "custom", id: "c3", customType: "workflow_state", data: { stepId: "report" } },
    ].map((e) => JSON.stringify(e)).join("\n"));
    const entries = readPiSessionEntries(file) as Array<Record<string, unknown>>;
    expect(entries.some((e) => e.type === "custom" && String(e.customType).startsWith("approval_"))).toBe(false);
    expect(entries.some((e) => e.type === "custom" && e.customType === "workflow_state")).toBe(true);
  });

  it("maps SessionManager.listAll results into summaries", async () => {
    const created = new Date("2026-08-26T00:00:00.000Z");
    const modified = new Date("2026-08-26T00:01:00.000Z");
    const spy = vi.spyOn(SessionManager, "listAll").mockResolvedValue([
      {
        id: "s1",
        path: "/tmp/sessions/s1.jsonl",
        cwd: "/tmp",
        name: "标题",
        created,
        modified,
        messageCount: 3,
        firstMessage: "第一条消息",
        allMessagesText: "全部消息",
      },
    ] as any);

    const sessions = await listPiSessions("/tmp/sessions");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      id: "s1",
      path: "/tmp/sessions/s1.jsonl",
      cwd: "/tmp",
      name: "标题",
      firstMessage: "第一条消息",
      created,
      modified,
      messageCount: 3,
    });
    expect(spy).toHaveBeenCalledWith("/tmp/sessions");
  });

  it("reuses summaries while the JSONL directory is unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sparkii-cat-cache-"));
    const file = join(dir, "s.jsonl");
    writeFileSync(file, "{}\n", "utf8");
    const created = new Date("2026-08-26T00:00:00.000Z");
    const modified = new Date("2026-08-26T00:01:00.000Z");
    const spy = vi.spyOn(SessionManager, "listAll").mockResolvedValue([{
      id: "s1", path: file, cwd: dir, name: "标题", created, modified,
      messageCount: 1, firstMessage: "第一条消息", allMessagesText: "全部消息",
    }] as any);

    const first = await listPiSessions(dir);
    first[0].firstMessage = "调用方修改";
    first[0].modified.setTime(0);
    const second = await listPiSessions(dir);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(second[0].firstMessage).toBe("第一条消息");
    expect(second[0].modified).toEqual(modified);

    writeFileSync(file, "{}\n{}\n", "utf8");
    await listPiSessions(dir);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent scans of the same directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sparkii-cat-concurrent-"));
    const file = join(dir, "s.jsonl");
    writeFileSync(file, "{}\n", "utf8");
    let finish!: (sessions: any[]) => void;
    const pending = new Promise<any[]>((resolve) => { finish = resolve; });
    const spy = vi.spyOn(SessionManager, "listAll").mockReturnValue(pending);

    const first = listPiSessions(dir);
    const second = listPiSessions(dir);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    finish([]);

    expect(await first).toEqual([]);
    expect(await second).toEqual([]);
  });

  it("parses a 20-file directory once and serves repeats from the fingerprint cache", async () => {
    resetSessionCatalogStats();
    const dir = mkdtempSync(join(tmpdir(), "sparkii-cat-20-"));
    const files: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const file = join(dir, `s${index}.jsonl`);
      files.push(file);
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "session", version: 3, id: `s${index}`, timestamp: "2026-08-26T00:00:00.000Z", cwd: dir }),
          JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-08-26T00:00:01.000Z", message: { role: "user", content: `hi ${index}` } }),
        ].join("\n"),
        "utf8",
      );
    }

    const first = await listPiSessions(dir);
    expect(first).toHaveLength(20);
    expect(sessionCatalogStats.parses).toBe(1);

    const started = Date.now();
    const second = await listPiSessions(dir);
    const elapsed = Date.now() - started;

    expect(second).toHaveLength(20);
    // 同一目录二次调用：不再解析任何 JSONL，只剩 readdir + stat 指纹。
    expect(sessionCatalogStats.parses).toBe(1);
    expect(sessionCatalogStats.cacheHits).toBe(1);
    expect(elapsed).toBeLessThan(300);

    // 改一份文件（内容长度变了）就必须重新解析，并拿到新内容。
    writeFileSync(files[0], `${JSON.stringify({ type: "session", version: 3, id: "s0", timestamp: "2026-08-26T00:00:00.000Z", cwd: dir })}\n${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-08-26T00:00:01.000Z", message: { role: "user", content: "hi 0" } })}\n${JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-08-26T00:00:02.000Z", message: { role: "user", content: "changed" } })}\n`, "utf8");
    const third = await listPiSessions(dir);
    expect(sessionCatalogStats.parses).toBe(2);
    expect(third.find((session) => session.id === "s0")?.messageCount).toBe(2);
  });

  it('reads slimmed/reference entries from a migrated session file without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-cat-slim-'));
    const file = join(dir, 's.jsonl');
    writeFileSync(file, [
      { type: 'session', version: 3, id: 's', timestamp: '2026-12-24T00:00:00.000Z', cwd: dir },
      { type: 'message', id: 'm1', timestamp: '2026-12-24T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 12, lineCount: 2, redacted: true, note: '正文已引用化，需要时请重新 read 该文件' } }] } },
      { type: 'message', id: 'm2', timestamp: '2026-12-24T00:00:02.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'HEAD\n[truncated: totalBytes=999, sha256=' + 'b'.repeat(64) + ']' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n'));
    const entries = readPiSessionEntries(file) as any[];
    expect(entries).toHaveLength(2);
    expect(entries[0].message.content[0].arguments.redacted).toBe(true);
    expect(entries[1].message.content[0].text).toContain('[truncated: totalBytes=999');
  });
});
