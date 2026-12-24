import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { resolveToolDefinitions, WORKSPACE_NOT_CREATED } from "../src/tool-registry.js";
import type { ProposalDecision } from "../src/pi-runtime-transport.js";

const propose = vi.fn(async () => ({ approved: false, proposalId: "x", status: "denied" }) as ProposalDecision);
const requestAction = vi.fn(async (request: any) => ({
  requestId: request.requestId,
  status: "executed" as const,
  decision: {
    decision: "allow" as const,
    ruleId: "workspace.write",
    reason: "workspace",
  },
  result: { path: request.args.path },
}));

const approveRead = async (request: any) => ({
  requestId: request.requestId,
  status: "executed" as const,
  decision: { decision: "allow" as const, ruleId: "workspace.read", reason: "ok" },
  result: { authorized: true, canonicalPath: request.args.path },
});

describe("resolveToolDefinitions", () => {
  it("resolves coding and connector tool names", () => {
    const defs = resolveToolDefinitions(["read", "bash", "document.read"], {
      cwd: tmpdir(), workspaceRoot: mkdtempSync(join(tmpdir(), "ws-")), propose,
    });
    expect(defs.map((d) => d.name).sort()).toEqual(["bash", "document_read", "read"]);
  });

  it("fails closed on unknown tool names", () => {
    expect(() => resolveToolDefinitions(["read", "nope"], { cwd: tmpdir(), propose })).toThrow(/unknown tool in saddle: nope/);
  });

  it("wires coding writes to the Runtime action requester", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    const defs = resolveToolDefinitions(["write"], {
      cwd: tmpdir(),
      workspaceRoot: ws,
      propose,
      requestAction,
    });
    const write = defs[0] as any;
    await write.execute(
      "call-write",
      { path: "a.txt", content: "x" },
      undefined,
      () => {},
      {},
    );
    expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "write",
      toolCallId: "call-write",
      args: { path: join(ws, "a.txt"), content: "x" },
    }));
    expect(propose).not.toHaveBeenCalled();
  });

  it("resolves the ontology connector tool surface", () => {
    const defs = resolveToolDefinitions(["ontology.graph_summary"], {
      cwd: tmpdir(), workspaceRoot: mkdtempSync(join(tmpdir(), "ws-")), propose,
    });
    expect(defs.map((d) => d.name)).toEqual(["ontology_graph_summary"]);
  });

  it("read tool returns WORKSPACE_NOT_CREATED when workspace missing", async () => {
    const ws = join(tmpdir(), "missing-ws-" + Date.now());
    const defs = resolveToolDefinitions(["read"], { cwd: tmpdir(), workspaceRoot: ws, propose });
    const read = defs[0];
    const result = await (read as any).execute("t1", { path: join(ws, "a.txt") }, undefined, undefined, {});
    expect((result as any).content?.[0]?.text).toBe(WORKSPACE_NOT_CREATED);
  });

  it("resolves relative read paths against workspaceRoot instead of anchor cwd", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    writeFileSync(join(ws, "a.txt"), "hello workspace", "utf8");
    const anchor = mkdtempSync(join(tmpdir(), "anchor-"));
    const defs = resolveToolDefinitions(["read"], { cwd: anchor, workspaceRoot: ws, propose, requestAction: approveRead });
    const read = defs[0];
    const result = await (read as any).execute("t1", { path: "a.txt" }, undefined, undefined, {});
    expect((result as any).content?.[0]?.text).toContain("hello workspace");
  });

  it("read tool returns inline image content for an image file", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    writeFileSync(join(ws, "pixel.png"), png);
    const defs = resolveToolDefinitions(["read"], { cwd: tmpdir(), workspaceRoot: ws, propose, requestAction: approveRead });
    const read = defs[0];
    const result = await (read as any).execute("t1", { path: "pixel.png" }, undefined, undefined, {});
    const content = (result as any).content;
    expect(Array.isArray(content)).toBe(true);
    const image = content.find((c: any) => c.type === "image");
    expect(image).toBeDefined();
    expect(image.mimeType).toBe("image/png");
    expect(typeof image.data).toBe("string");
    expect(image.data.length).toBeGreaterThan(0);
  });

  it("reads a skill-root file when the workspace does not exist", async () => {
    const skillsDir = mkdtempSync(join(tmpdir(), "skills-"));
    mkdirSync(join(skillsDir, "foo"), { recursive: true });
    writeFileSync(join(skillsDir, "foo", "SKILL.md"), "skill body", "utf8");
    const ws = join(tmpdir(), "missing-ws-skill-" + Date.now());
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(), workspaceRoot: ws, skillsDir, propose,
    });
    const result = await (defs[0] as any).execute(
      "t1",
      { path: join(skillsDir, "foo", "SKILL.md") },
      undefined,
      undefined,
      {},
    );
    expect((result as any).content?.[0]?.text).toContain("skill body");
    expect((result as any).content?.[0]?.text).not.toBe(WORKSPACE_NOT_CREATED);
  });

  it("still reads workspace files when the workspace exists", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    const skillsDir = mkdtempSync(join(tmpdir(), "skills-"));
    writeFileSync(join(ws, "a.txt"), "hello workspace", "utf8");
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(), workspaceRoot: ws, skillsDir, propose, requestAction: approveRead,
    });
    const result = await (defs[0] as any).execute("t1", { path: "a.txt" }, undefined, undefined, {});
    expect((result as any).content?.[0]?.text).toContain("hello workspace");
  });

  it("delegates another agent's skill path to Main instead of judging locally", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    const skillsDir = mkdtempSync(join(tmpdir(), "skills-own-"));
    const otherSkills = mkdtempSync(join(tmpdir(), "skills-other-"));
    mkdirSync(join(otherSkills, "secret"), { recursive: true });
    writeFileSync(join(otherSkills, "secret", "SKILL.md"), "other agent skill", "utf8");
    const otherPath = join(otherSkills, "secret", "SKILL.md");
    const requestAction = vi.fn(async (request: any) => ({
      requestId: request.requestId,
      status: "denied" as const,
      decision: { decision: "deny" as const, ruleId: "test.deny", reason: "not authorized" },
    }));
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(), workspaceRoot: ws, skillsDir, propose, requestAction,
    });
    const result = await (defs[0] as any).execute("t1", { path: otherPath }, undefined, undefined, {});
    const text = (result as any).content?.[0]?.text ?? '';
    expect(result.isError).toBe(true);
    expect(text).toContain('拒绝访问');
    expect(text).not.toContain('other agent skill');
    expect(text).not.toContain('OUTSIDE_WORKSPACE');
    expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'read',
      args: expect.objectContaining({ path: otherPath }),
    }));
  });

  it("delegates trust-anchor reads to Main policy (no local trust-anchor name denial)", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    const envPath = join(ws, ".env");
    writeFileSync(envPath, "SECRET=value", "utf8");
    const requests: any[] = [];
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(),
      workspaceRoot: ws,
      propose,
      requestAction: async (request) => {
        requests.push(request);
        return {
          requestId: request.requestId,
          status: "executed",
          decision: { decision: "allow", ruleId: "user.approved", reason: "approved" },
          result: { authorized: true, canonicalPath: envPath },
        };
      },
    });
    const result = await (defs[0] as any).execute(
      "t1",
      { path: ".env" },
      undefined,
      undefined,
      {},
    );
    expect(requests).toHaveLength(1);
    expect((result as any).content?.[0]?.text).toContain("SECRET=value");
  });

  it("rejects symlink escapes locally after Main authorization", async () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    writeFileSync(join(outside, "secret.txt"), "outside-secret", "utf8");
    symlinkSync(outside, join(ws, "escape"), process.platform === "win32" ? "junction" : "dir");
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(),
      workspaceRoot: ws,
      propose,
      requestAction: async (request) => ({
        requestId: request.requestId,
        status: "executed",
        decision: { decision: "allow", ruleId: "workspace.read", reason: "main approved" },
        result: { authorized: true, canonicalPath: request.args.path },
      }),
    });
    const result = await (defs[0] as any).execute(
      "t1",
      { path: "escape/secret.txt" },
      undefined,
      undefined,
      {},
    );
    expect((result as any).content?.[0]?.text).toMatch(/拒绝访问/);
    expect((result as any).content?.[0]?.text).not.toContain("outside-secret");
  });

  it("denies directly reading a hard-linked file", async () => {
    const root = mkdtempSync(join(tmpdir(), "hardlink-"));
    const ws = join(root, "ws");
    mkdirSync(ws);
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "shared-secret", "utf8");
    linkSync(outside, join(ws, "shared.txt"));
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(), workspaceRoot: ws, propose,
    });
    const result = await (defs[0] as any).execute(
      "t1",
      { path: "shared.txt" },
      undefined,
      undefined,
      {},
    );
    expect((result as any).content?.[0]?.text).toMatch(/hard|拒绝访问/);
    expect((result as any).content?.[0]?.text).not.toContain("shared-secret");
  });

  it("runs external read, ls, grep and find with Main canonicalPath and no OUTSIDE_WORKSPACE", async () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-ext-'));
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    const file = join(outside, 'note.txt');
    writeFileSync(file, 'hello external content');
    const requests: any[] = [];
    const requestAction = vi.fn(async (r: any) => {
      requests.push(r);
      const target = typeof r.args.path === 'string' && r.args.path ? r.args.path : ws;
      return {
        requestId: r.requestId,
        status: 'executed' as const,
        decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'read' },
        result: { canonicalPath: target },
      };
    });
    const defs = resolveToolDefinitions(['read', 'ls', 'grep', 'find'], {
      cwd: ws, workspaceRoot: ws, propose, requestAction,
    });
    const byName = new Map(defs.map((d) => [d.name, d]));
    const readResult = await (byName.get('read') as any).execute('c-read', { path: file }, undefined, undefined, { cwd: ws });
    expect(readResult.isError).not.toBe(true);
    expect(JSON.stringify(readResult)).toContain('hello external content');
    expect(JSON.stringify(readResult)).not.toContain('OUTSIDE_WORKSPACE');
    const lsResult = await (byName.get('ls') as any).execute('c-ls', { path: outside }, undefined, undefined, { cwd: ws });
    expect(lsResult.isError).not.toBe(true);
    expect(lsResult.content?.[0]?.text).toContain('note.txt');
    const grepResult = await (byName.get('grep') as any).execute('c-grep', { pattern: 'hello', path: outside }, undefined, undefined, { cwd: ws });
    expect(grepResult.isError).not.toBe(true);
    expect(grepResult.content?.[0]?.text).toContain('hello external content');
    const findResult = await (byName.get('find') as any).execute('c-find', { path: outside, pattern: '*.txt' }, undefined, undefined, { cwd: ws });
    expect(findResult.isError).not.toBe(true);
    expect(findResult.content?.[0]?.text).toContain('note.txt');
    for (const out of [lsResult, grepResult, findResult]) {
      expect(JSON.stringify(out)).not.toContain('OUTSIDE_WORKSPACE');
    }
    expect(requests.map((r) => r.toolName).sort()).toEqual(['find', 'grep', 'ls', 'read']);
  });

  it('routes a credential-named file inside skillsDir through Main instead of local skill bypass', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-skill-env-'));
    const skillsDir = mkdtempSync(join(tmpdir(), 'skills-env-'));
    writeFileSync(join(skillsDir, '.env'), 'SKILL_SECRET=1', 'utf8');
    const requestAction = vi.fn(async (request: any) => ({
      requestId: request.requestId,
      status: 'denied' as const,
      decision: { decision: 'deny' as const, ruleId: 'platform.high-risk-confirm', reason: 'needs approval' },
    }));
    const defs = resolveToolDefinitions(['read'], {
      cwd: tmpdir(), workspaceRoot: ws, skillsDir, propose, requestAction,
    });
    const result = await (defs[0] as any).execute('t-env', { path: join(skillsDir, '.env') }, undefined, undefined, {});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('SKILL_SECRET');
    expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'read' }));
  });

  it("asks Main before reading a workspace file", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-"));
    const target = join(ws, "a.txt");
    writeFileSync(target, "authorized-content", "utf8");
    const actionRequests: any[] = [];
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(),
      workspaceRoot: ws,
      propose,
      requestAction: async (request) => {
        actionRequests.push(request);
        return {
          requestId: request.requestId,
          status: "executed",
          decision: { decision: "allow", ruleId: "workspace.read", reason: "main approved" },
          result: { authorized: true, canonicalPath: target },
        };
      },
    });
    const result = await (defs[0] as any).execute(
      "t1",
      { path: "a.txt" },
      undefined,
      undefined,
      {},
    );
    expect((result as any).content?.[0]?.text).toContain("authorized-content");
    expect(actionRequests).toHaveLength(1);
    expect(actionRequests[0]).toMatchObject({
      toolName: "read",
      toolCallId: "t1",
      args: { path: target },
    });
  });

  it("rejects a canonical .sparkii path returned by the runtime authorization boundary", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-reserved-"));
    mkdirSync(join(ws, ".sparkii"));
    writeFileSync(join(ws, ".sparkii", "memory.json"), "reserved-secret", "utf8");
    writeFileSync(join(ws, "a.txt"), "ordinary", "utf8");
    const defs = resolveToolDefinitions(["read"], {
      cwd: ws,
      workspaceRoot: ws,
      propose,
      requestAction: async () => ({
        requestId: "r1",
        status: "executed" as const,
        decision: { decision: "allow" as const, ruleId: "workspace.read", reason: "test" },
        result: { authorized: true, canonicalPath: join(ws, ".sparkii", "memory.json") },
      }),
    });
    const result = await (defs[0] as any).execute("t1", { path: "a.txt" }, undefined, undefined, {});
    expect(result.content?.[0]?.text).toMatch(/拒绝访问/);
    expect(result.content?.[0]?.text).not.toContain("reserved-secret");
  });

  it("still returns WORKSPACE_NOT_CREATED for workspace paths when workspace is missing", async () => {
    const skillsDir = mkdtempSync(join(tmpdir(), "skills-"));
    const ws = join(tmpdir(), "missing-ws-still-" + Date.now());
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(), workspaceRoot: ws, skillsDir, propose,
    });
    const result = await (defs[0] as any).execute("t1", { path: join(ws, "a.txt") }, undefined, undefined, {});
    expect((result as any).content?.[0]?.text).toBe(WORKSPACE_NOT_CREATED);
  });

  it("lists a skill-root directory when the workspace does not exist", async () => {
    const skillsDir = mkdtempSync(join(tmpdir(), "skills-"));
    mkdirSync(join(skillsDir, "foo"), { recursive: true });
    writeFileSync(join(skillsDir, "foo", "SKILL.md"), "skill body", "utf8");
    const ws = join(tmpdir(), "missing-ws-ls-" + Date.now());
    const defs = resolveToolDefinitions(["ls"], {
      cwd: tmpdir(), workspaceRoot: ws, skillsDir, propose,
    });
    const result = await (defs[0] as any).execute("t1", { path: join(skillsDir, "foo") }, undefined, undefined, {});
    const text = (result as any).content?.[0]?.text ?? "";
    expect(text).toContain("SKILL.md");
    expect(text).not.toBe(WORKSPACE_NOT_CREATED);
  });

  describe("recursive path fence", () => {
    const canary = "R7-RETAINED-CONTENT-CANARY";

    function workspaceFixture() {
      const ws = mkdtempSync(join(tmpdir(), "ws-r7-fence-"));
      mkdirSync(join(ws, ".sparkii", "code.txt.sparkii"), { recursive: true });
      mkdirSync(join(ws, "src", "nested", ".sparkii"), { recursive: true });
      mkdirSync(join(ws, "src", "upper", ".SPARKII"), { recursive: true });
      writeFileSync(join(ws, ".sparkii", "code.txt.sparkii", "memory.json"), canary, "utf8");
      writeFileSync(join(ws, "src", "nested", ".sparkii", "memory.json"), canary, "utf8");
      writeFileSync(join(ws, "src", "upper", ".SPARKII", "memory.json"), canary, "utf8");
      writeFileSync(join(ws, "src", "app.ts"), `export const visible = "${canary}";`, "utf8");
      writeFileSync(join(ws, "notes.txt"), `${canary}\nordinary workspace notes`, "utf8");
      return ws;
    }

    function approvingAdapter() {
      return vi.fn(async (request: any) => ({
        requestId: request.requestId,
        status: "executed" as const,
        decision: { decision: "allow" as const, ruleId: "workspace.read", reason: "root approved" },
        result: { authorized: true, canonicalPath: request.args.path },
      }));
    }

    async function execute(
      name: string,
      ws: string,
      params: Record<string, unknown>,
      requestAction = approvingAdapter(),
    ) {
      const tool = resolveToolDefinitions([name], {
        cwd: ws,
        workspaceRoot: ws,
        propose,
        requestAction,
      }).find((definition) => definition.name === name)!;
      const result = await (tool as any).execute(
        `call-${name}`,
        params,
        undefined,
        undefined,
        {},
      );
      return { result, requestAction };
    }

    it("grep excludes root and nested .sparkii content before formatting output", async () => {
      const ws = workspaceFixture();
      const { result, requestAction } = await execute("grep", ws, { pattern: canary, path: "." });
      const text = result.content?.[0]?.text ?? "";
      expect(text).toContain("src/app.ts");
      expect(text).not.toContain(".sparkii");
      expect(text).not.toContain("memory.json");
      expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({
        toolName: "grep",
        args: expect.objectContaining({ path: ws }),
      }));
    });

    it("grep cannot reinclude .sparkii through an explicit positive glob", async () => {
      const ws = workspaceFixture();
      const { result } = await execute("grep", ws, {
        pattern: canary,
        path: ".",
        glob: "**/.sparkii/**",
      });
      expect(result.content?.[0]?.text).not.toContain(canary);
      expect(result.content?.[0]?.text).not.toContain(".sparkii");
    });

    it("grep preserves caller glob filtering without reopening retained directories", async () => {
      const ws = workspaceFixture();
      const { result } = await execute("grep", ws, { pattern: canary, path: ".", glob: "*.txt" });
      const text = result.content?.[0]?.text ?? "";
      expect(text).toContain("notes.txt");
      expect(text).not.toContain("src/app.ts");
      expect(text).not.toContain(".sparkii");
    });

    it("find excludes retained directories while returning ordinary workspace files", async () => {
      const ws = workspaceFixture();
      const { result } = await execute("find", ws, { pattern: "**/*", path: "." });
      const text = result.content?.[0]?.text ?? "";
      expect(text).toContain("src/app.ts");
      expect(text).toContain("notes.txt");
      expect(text).not.toContain(".sparkii");
      expect(text).not.toContain("memory.json");
    });

    it("find anchors relative path patterns at the search directory", async () => {
      const ws = workspaceFixture();
      mkdirSync(join(ws, "pkg", "src"), { recursive: true });
      writeFileSync(join(ws, "pkg", "src", "nested.ts"), "nested", "utf8");
      const direct = await execute("find", ws, { pattern: "src/*.ts", path: "." });
      const directText = direct.result.content?.[0]?.text ?? "";
      expect(directText).toContain("src/app.ts");
      expect(directText).not.toContain("pkg/src/nested.ts");
      const recursive = await execute("find", ws, { pattern: "**/src/*.ts", path: "." });
      const recursiveText = recursive.result.content?.[0]?.text ?? "";
      expect(recursiveText).toContain("src/app.ts");
      expect(recursiveText).toContain("pkg/src/nested.ts");
    });

    it("find cannot target .sparkii with its glob pattern", async () => {
      const ws = workspaceFixture();
      const { result } = await execute("find", ws, { pattern: "**/.sparkii/**", path: "." });
      expect(result.content?.[0]?.text).not.toContain("memory.json");
      expect(result.content?.[0]?.text).not.toContain(".sparkii");
    });

    it("ls filters .sparkii before entries are counted or formatted", async () => {
      const ws = workspaceFixture();
      const { result } = await execute("ls", ws, { path: ".", limit: 2 });
      const text = result.content?.[0]?.text ?? "";
      expect(text).toContain("notes.txt");
      expect(text).toContain("src/");
      expect(text).not.toContain(".sparkii");
    });

    it.each(["grep", "find", "ls"])("%s rejects direct .sparkii paths before approval", async (name) => {
      const ws = workspaceFixture();
      const { result, requestAction } = await execute(name, ws, {
        path: ".sparkii",
        pattern: canary,
      });
      expect(result.content?.[0]?.text).toMatch(/拒绝访问/);
      expect(result.content?.[0]?.text).not.toContain(canary);
      expect(requestAction).not.toHaveBeenCalled();
    });

    it.each(["grep", "find", "ls"])("%s rejects an approved directory alias into .sparkii", async (name) => {
      const ws = workspaceFixture();
      const alias = join(ws, "retained-link");
      symlinkSync(join(ws, ".sparkii"), alias, process.platform === "win32" ? "junction" : "dir");
      const { result } = await execute(name, ws, { path: alias, pattern: canary });
      expect(result.content?.[0]?.text).toMatch(/拒绝访问/);
      expect(result.content?.[0]?.text).not.toContain(canary);
      expect(result.content?.[0]?.text).not.toContain("memory.json");
    });

    it("grep revalidates an approved alias when Main omits canonicalPath", async () => {
      const ws = workspaceFixture();
      const alias = join(ws, "retained-link");
      symlinkSync(join(ws, ".sparkii"), alias, process.platform === "win32" ? "junction" : "dir");
      const requestAction = vi.fn(async (request: any) => ({
        requestId: request.requestId,
        status: "executed" as const,
        decision: { decision: "allow" as const, ruleId: "workspace.read", reason: "root approved" },
        result: { authorized: true },
      }));
      const { result } = await execute("grep", ws, { path: alias, pattern: canary }, requestAction);
      expect(requestAction).toHaveBeenCalledOnce();
      expect(result.content?.[0]?.text).toMatch(/拒绝访问/);
      expect(result.content?.[0]?.text).not.toContain(canary);
    });

    it("does not follow a real directory link into retained content", async () => {
      const ws = workspaceFixture();
      symlinkSync(join(ws, ".sparkii"), join(ws, "retained-link"), process.platform === "win32" ? "junction" : "dir");
      const grep = await execute("grep", ws, { pattern: canary, path: "." });
      const find = await execute("find", ws, { pattern: "**/*", path: "." });
      expect(grep.result.content?.[0]?.text).not.toContain("retained-link");
      expect(find.result.content?.[0]?.text).not.toContain("retained-link/");
      expect(find.result.content?.[0]?.text).not.toContain("memory.json");
    });
  });

  it("isolates own skill roots locally and delegates other skill roots to Main", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "data-"));
    const packageDir = mkdtempSync(join(tmpdir(), "pkg-"));
    const userSkills = join(dataDir, "agents", "general", "skills");
    const packageSkills = join(packageDir, "agent", "skills");
    mkdirSync(join(userSkills, "extra-user-skill"), { recursive: true });
    mkdirSync(join(packageSkills, "clause_extract"), { recursive: true });
    writeFileSync(join(userSkills, "extra-user-skill", "SKILL.md"), "user library skill", "utf8");
    writeFileSync(join(packageSkills, "clause_extract", "SKILL.md"), "package skill", "utf8");
    const ws = mkdtempSync(join(tmpdir(), "ws-iso-"));
    const userPath = join(userSkills, "extra-user-skill", "SKILL.md");
    const packagePath = join(packageSkills, "clause_extract", "SKILL.md");

    const generalRead = resolveToolDefinitions(["read"], {
      cwd: tmpdir(), workspaceRoot: ws, skillsDir: userSkills, propose,
    })[0] as any;
    const ownUser = await generalRead.execute("t1", { path: userPath }, undefined, undefined, {});
    const crossPackage = await generalRead.execute("t2", { path: packagePath }, undefined, undefined, {});
    expect(ownUser.content?.[0]?.text).toContain("user library skill");
    expect(crossPackage.isError).toBe(true);
    expect(crossPackage.content?.[0]?.text).toContain('拒绝访问');
    expect(crossPackage.content?.[0]?.text).not.toContain('package skill');
    expect(crossPackage.content?.[0]?.text).not.toContain('OUTSIDE_WORKSPACE');

    const packageRead = resolveToolDefinitions(["read"], {
      cwd: tmpdir(), workspaceRoot: ws, skillsDir: packageSkills, propose,
    })[0] as any;
    const ownPackage = await packageRead.execute("t3", { path: packagePath }, undefined, undefined, {});
    const crossUser = await packageRead.execute("t4", { path: userPath }, undefined, undefined, {});
    expect(ownPackage.content?.[0]?.text).toContain("package skill");
    expect(crossUser.isError).toBe(true);
    expect(crossUser.content?.[0]?.text).toContain('拒绝访问');
    expect(crossUser.content?.[0]?.text).not.toContain('user library skill');
    expect(crossUser.content?.[0]?.text).not.toContain('OUTSIDE_WORKSPACE');
  });

  it("accepts Main canonical paths when workspaceRoot itself is a symlink/junction", async () => {
    const realWs = mkdtempSync(join(tmpdir(), "ws-root-link-real-"));
    mkdirSync(join(realWs, "input"), { recursive: true });
    writeFileSync(join(realWs, "a.txt"), "hello canonical root", "utf8");
    writeFileSync(join(realWs, "input", "manifest.md"), "# list", "utf8");
    const base = mkdtempSync(join(tmpdir(), "ws-root-link-link-"));
    const linkRoot = join(base, "workspace-link");
    symlinkSync(realWs, linkRoot, process.platform === "win32" ? "junction" : "dir");
    const anchor = mkdtempSync(join(tmpdir(), "apps-desktop-"));
    const actions: any[] = [];
    const defs = resolveToolDefinitions(["read", "ls"], {
      cwd: anchor,
      workspaceRoot: linkRoot,
      propose,
      requestAction: async (request) => {
        actions.push(request);
        const rawPath = String(request.args.path ?? ".");
        const canonicalPath = rawPath.startsWith(linkRoot)
          ? join(realWs, rawPath.slice(linkRoot.length).replace(/^[\\/]+/, ""))
          : rawPath;
        return {
          requestId: request.requestId,
          status: "executed",
          decision: { decision: "allow", ruleId: "workspace.read", reason: "ok" },
          result: { authorized: true, canonicalPath },
        };
      },
    });
    const byName = new Map(defs.map((d) => [d.name, d as any]));
    const read = await byName.get("read")!.execute("t-link-read", { path: "a.txt" }, undefined, undefined, { cwd: anchor });
    expect(read.isError).not.toBe(true);
    expect(read.content?.[0]?.text).toContain("hello canonical root");
    const ls = await byName.get("ls")!.execute("t-link-ls", { path: "." }, undefined, undefined, { cwd: anchor });
    expect(ls.isError).not.toBe(true);
    expect(ls.content?.[0]?.text).toContain("a.txt");
    expect(ls.content?.[0]?.text).toContain("input/");
  });

  it("resolves relative ls against workspaceRoot when ctx.cwd is the app anchor", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-ls-relative-"));
    mkdirSync(join(ws, "input"), { recursive: true });
    mkdirSync(join(ws, ".sparkii"), { recursive: true });
    writeFileSync(join(ws, "input", "manifest.md"), "# list", "utf8");
    writeFileSync(join(ws, ".sparkii", "memory.json"), "secret", "utf8");
    const anchor = mkdtempSync(join(tmpdir(), "apps-desktop-"));
    const actions: any[] = [];
    const defs = resolveToolDefinitions(["ls"], {
      cwd: anchor,
      workspaceRoot: ws,
      propose,
      requestAction: async (request) => {
        actions.push(request);
        return {
          requestId: request.requestId,
          status: "executed",
          decision: { decision: "allow", ruleId: "workspace.read", reason: "ok" },
          result: { authorized: true, canonicalPath: request.args.path },
        };
      },
    });
    const result = await (defs[0] as any).execute("t-ls", { path: "input" }, undefined, undefined, { cwd: anchor });
    expect(result.isError).not.toBe(true);
    expect(result.content?.[0]?.text).toContain("manifest.md");
    expect(result.content?.[0]?.text).not.toContain(".sparkii");
    expect(actions[0]).toMatchObject({ toolName: "ls", args: { path: join(ws, "input") } });
  });

  it("read on a directory returns an actionable DIRECTORY error telling the model to use ls", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-read-dir-"));
    mkdirSync(join(ws, "input"), { recursive: true });
    writeFileSync(join(ws, "input", "manifest.md"), "# list", "utf8");
    const reports: any[] = [];
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(),
      workspaceRoot: ws,
      propose,
      requestAction: async (request) => ({
        requestId: request.requestId,
        status: "executed",
        decision: { decision: "allow", ruleId: "workspace.read", reason: "ok" },
        result: { authorized: true, canonicalPath: request.args.path },
      }),
      reportToolOutcome: (event) => reports.push(event),
    });
    const result = await (defs[0] as any).execute("t-dir", { path: "input" }, undefined, undefined, {});
    expect(result.isError).toBe(true);
    const text = result.content?.[0]?.text ?? "";
    expect(text).toContain("DIRECTORY");
    expect(text).toMatch(/ls/);
    expect(text).toContain("input");
    expect(text).not.toContain("EISDIR: illegal operation");
    expect(reports).toContainEqual(expect.objectContaining({
      decision: 'denied',
      toolName: 'read',
      code: 'DIRECTORY',
      rawPath: 'input',
      workspaceRoot: ws,
    }));
  });

  it("reports structured local guard denials and post-authorization local failures", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-audit-"));
    const reports: any[] = [];
    const defs = resolveToolDefinitions(["read"], {
      cwd: tmpdir(),
      workspaceRoot: ws,
      propose,
      reportToolOutcome: (event) => reports.push(event),
      requestAction: async (request) => ({
        requestId: request.requestId,
        status: "executed",
        decision: { decision: "allow", ruleId: "workspace.read", reason: "ok" },
        result: { authorized: true, canonicalPath: request.args.path },
      }),
    });
    const read = defs[0] as any;
    const reserved = await read.execute("t-out", { path: ".sparkii/secret.txt" }, undefined, undefined, {});
    expect(reserved.isError).toBe(true);
    expect(reserved.content?.[0]?.text).toContain("PLATFORM_RESERVED");
    expect(reports).toContainEqual(expect.objectContaining({
      decision: 'denied',
      toolName: 'read',
      code: 'PLATFORM_RESERVED',
      rawPath: '.sparkii/secret.txt',
      workspaceRoot: ws,
    }));

    await expect(read.execute("t-missing", { path: "missing.txt" }, undefined, undefined, {}))
      .rejects.toThrow(/ENOENT/);
    expect(reports).toContainEqual(expect.objectContaining({
      decision: 'failed',
      toolName: 'read',
      code: 'ENOENT',
      rawPath: 'missing.txt',
      resolvedPath: join(ws, 'missing.txt'),
      workspaceRoot: ws,
    }));
  });

  it("general agent relative edit/write/delete/move resolve against workspaceRoot with wrong ctx.cwd", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ws-general-"));
    mkdirSync(join(ws, "input"), { recursive: true });
    writeFileSync(join(ws, "input", "requirements.json"), '{"old":true}', "utf8");
    const anchor = mkdtempSync(join(tmpdir(), "general-anchor-"));
    const actions: any[] = [];
    const defs = resolveToolDefinitions(
      ["read", "ls", "grep", "find", "write", "edit", "delete", "move"],
      {
        cwd: anchor,
        workspaceRoot: ws,
        propose,
        requestAction: async (request) => {
          actions.push(request);
          return {
            requestId: request.requestId,
            status: "executed",
            decision: { decision: "allow", ruleId: "workspace.read", reason: "ok" },
            result: { authorized: true, canonicalPath: request.args.path },
          };
        },
      },
    );
    const byName = new Map(defs.map((d) => [d.name, d as any]));
    await byName.get('write')!.execute('g-write', { path: 'output/notes.md', content: 'x' }, undefined, undefined, { cwd: anchor });
    await byName.get('edit')!.execute('g-edit', {
      path: 'input/requirements.json',
      edits: [{ oldText: 'true', newText: 'false' }],
    }, undefined, undefined, { cwd: anchor });
    await byName.get('delete')!.execute('g-delete', { path: 'generated' }, undefined, undefined, { cwd: anchor });
    await byName.get('move')!.execute('g-move', { from: 'a.txt', to: 'b.txt' }, undefined, undefined, { cwd: anchor });
    const grepOut = await byName.get('grep')!.execute('g-grep', { pattern: 'old', path: 'input/requirements.json' }, undefined, undefined, { cwd: anchor });
    expect(grepOut.content?.[0]?.text).toContain('old');
    const findOut = await byName.get('find')!.execute('g-find', { pattern: '**/*', path: '.' }, undefined, undefined, { cwd: anchor });
    expect(findOut.content?.[0]?.text).toContain('requirements.json');
    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'write', args: expect.objectContaining({ path: join(ws, 'output', 'notes.md') }) }),
      expect.objectContaining({ toolName: 'edit', args: { path: join(ws, 'input', 'requirements.json'), content: '{"old":false}' } }),
      expect.objectContaining({ toolName: 'delete', args: { path: join(ws, 'generated') } }),
      expect.objectContaining({ toolName: 'move', args: { from: join(ws, 'a.txt'), to: join(ws, 'b.txt') } }),
      expect.objectContaining({ toolName: 'grep', args: expect.objectContaining({ path: join(ws, 'input', 'requirements.json') }) }),
      expect.objectContaining({ toolName: 'find', args: expect.objectContaining({ path: join(ws) }) }),
    ]));
    expect(actions.filter((action) => action.toolName === 'read')).toHaveLength(0);
  });
});

it('routes unified saddle tools through requestAction instead of legacy propose/connectorRead', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'ws-'));
  const legacyPropose = vi.fn(async () => ({ approved: false, proposalId: 'x', status: 'denied' }) as ProposalDecision);
  const connectorRead = vi.fn();
  const unifiedRequestAction = vi.fn(async (request: any) => ({
    requestId: request.requestId,
    status: 'executed' as const,
    decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' },
    result: { ok: true },
  }));
  const defs = resolveToolDefinitions(['knowledge.search'], {
    cwd: tmpdir(), workspaceRoot: ws, propose: legacyPropose,
    requestAction: unifiedRequestAction, connectorRead, unifiedTools: ['knowledge.search'],
  });
  const out = await (defs[0] as any).execute('c-unified', { query: 'x' });
  expect(unifiedRequestAction).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'knowledge.search', args: { query: 'x' } }));
  expect(legacyPropose).not.toHaveBeenCalled();
  expect(connectorRead).not.toHaveBeenCalled();
  expect(JSON.parse(out.content[0].text)).toMatchObject({ ok: true });
});
