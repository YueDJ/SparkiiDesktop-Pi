import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { link, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createCodingToolDefinitions,
  type CodingToolsContext,
} from '../src/coding-tools.js';
import type {
  ActionExecutionResult,
  RuntimeActionRequest,
} from '../src/runtime-actions.js';

const toolCtx = {
  // Real Pi sessions carry the process/anchor cwd (historically apps/desktop),
  // never the project workspaceRoot. Tool relative paths must not use this.
  cwd: join(tmpdir(), 'apps-desktop-anchor'),
  sessionManager: {
    getSessionId: () => 'test-session',
    getSessionFile: () => null,
  },
};

const allowDecision = {
  decision: 'allow' as const,
  ruleId: 'workspace.write',
  reason: '工作区内文件修改',
};

function executed(
  requestId: string,
  result: unknown,
): ActionExecutionResult {
  return {
    requestId,
    status: 'executed',
    decision: allowDecision,
    result,
  };
}

function harness(overrides: Partial<CodingToolsContext> = {}) {
  const requests: RuntimeActionRequest[] = [];
  const requestAction = vi.fn(async (request: RuntimeActionRequest) => {
    requests.push(request);
    return executed(request.requestId, {
      exitCode: 0,
      output: 'ok',
      path: request.args.path,
    });
  });
  const records: Array<{ customType: string; data: Record<string, unknown> }> = [];
  const reports: any[] = [];
  const context: CodingToolsContext = {
    cwd: join(tmpdir(), 'anchor'),
    workspaceRoot: mkdtempSync(join(tmpdir(), 'ws-')),
    requestAction,
    recordSessionEntry: (customType, data) => records.push({ customType, data }),
    reportToolOutcome: (event) => reports.push(event),
    ...overrides,
  };
  return { context, requestAction, requests, records, reports };
}

describe('createCodingToolDefinitions', () => {
  it('registers native bash/edit/write definitions', () => {
    const { context } = harness();
    expect(createCodingToolDefinitions(context).map((d) => d.name).sort())
      .toEqual(['bash', 'edit', 'write']);
  });

  it('disables model shell before it can reach the runtime action router', async () => {
    const h = harness();
    const bash = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'bash')!;
    const result = await (bash as any).execute(
      'call-1',
      { command: 'cat alias/memory.json' },
      undefined,
      () => {},
      toolCtx,
    );

    expect(h.requestAction).not.toHaveBeenCalled();
    expect((result as any).content?.[0]?.text).toContain('模型 Shell 已禁用');
    expect(h.records).toEqual([]);
  });

  it('sends write through the action protocol without approval rows', async () => {
    const h = harness();
    const write = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'write')!;
    await (write as any).execute(
      'call-write',
      { path: join(h.context.workspaceRoot, 'a.txt'), content: 'x' },
      undefined,
      undefined,
      toolCtx,
    );

    expect(h.requestAction).toHaveBeenCalledWith({
      requestId: expect.any(String),
      toolCallId: 'call-write',
      toolName: 'write',
      args: {
        path: join(h.context.workspaceRoot, 'a.txt'),
        content: 'x',
      },
    });
    expect(h.records).toEqual([]);
  });

  it('sends edit content through the same Main-verified write path', async () => {
    const h = harness();
    await writeFile(join(h.context.workspaceRoot, 'a.txt'), 'old');
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;
    await (edit as any).execute(
      'call-edit',
      {
        path: join(h.context.workspaceRoot, 'a.txt'),
        edits: [{ oldText: 'old', newText: 'new' }],
      },
      undefined,
      undefined,
      toolCtx,
    );

    expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'edit',
      toolCallId: 'call-edit',
      args: {
        path: join(h.context.workspaceRoot, 'a.txt'),
        content: 'new',
      },
    }));
    expect(h.requests.map((request) => request.toolName)).toEqual(['read', 'edit']);
    expect(h.records).toEqual([]);
  });

  it('does not read or match oldText until Main authorizes the edit source', async () => {
    const h = harness();
    const path = join(h.context.workspaceRoot, 'a.txt');
    await writeFile(path, 'before-authorization');
    h.requestAction.mockImplementationOnce(async (request: RuntimeActionRequest) => {
      h.requests.push(request);
      await writeFile(path, 'after-authorization');
      return executed(request.requestId, { authorized: true });
    });
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;

    await (edit as any).execute(
      'call-edit',
      {
        path,
        edits: [{ oldText: 'after-authorization', newText: 'new' }],
      },
      undefined,
      undefined,
      toolCtx,
    );

    expect(h.requests.map((request) => request.toolName)).toEqual(['read', 'edit']);
    expect(h.requests[0]).toEqual(expect.objectContaining({
      toolName: 'read',
      toolCallId: 'call-edit',
      args: { path },
    }));
    expect(h.requests[1].args).toEqual({ path, content: 'new' });
  });

  it('does not expose oldText matches through a protected hard-link alias', async () => {
    const h = harness();
    const reserved = join(h.context.workspaceRoot, '.sparkii');
    const protectedFile = join(reserved, 'memory.json');
    const alias = join(h.context.workspaceRoot, 'memory-alias.json');
    await mkdir(reserved);
    await writeFile(protectedFile, '{"secret":"protected-value"}');
    await link(protectedFile, alias);
    h.requestAction.mockImplementation(async (request: RuntimeActionRequest) => {
      h.requests.push(request);
      return {
        requestId: request.requestId,
        status: 'denied',
        decision: {
          decision: 'deny' as const,
          ruleId: 'platform.trust-anchor',
          reason: 'protected alias',
        },
      };
    });
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;
    const attempt = (oldText: string) => (edit as any).execute(
      'call-alias',
      { path: alias, edits: [{ oldText, newText: 'changed' }] },
      undefined,
      undefined,
      toolCtx,
    );

    await expect(attempt('protected-value')).rejects.toThrow('未执行:denied');
    await expect(attempt('not-in-the-file')).rejects.toThrow('未执行:denied');
    expect(h.requests.map((request) => request.toolName)).toEqual(['read', 'read']);
    expect(await readFile(protectedFile, 'utf8')).toBe('{"secret":"protected-value"}');
  });

  it('rejects a hard-linked source after read authorization without matching it', async () => {
    const h = harness();
    const source = join(h.context.workspaceRoot, 'source.txt');
    const alias = join(h.context.workspaceRoot, 'alias.txt');
    await writeFile(source, 'protected-value');
    await link(source, alias);
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;

    await expect((edit as any).execute(
      'call-hardlink',
      { path: alias, edits: [{ oldText: 'protected-value', newText: 'changed' }] },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/hard-linked/);
    expect(h.requests.map((request) => request.toolName)).toEqual(['read']);
    expect(await readFile(source, 'utf8')).toBe('protected-value');
  });

  it('blocks writes outside the workspace before requesting an action', async () => {
    const h = harness();
    const write = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'write')!;
    await expect((write as any).execute(
      'call-outside',
      { path: join(tmpdir(), 'outside.txt'), content: 'x' },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/不在工作区/);
    expect(h.requestAction).not.toHaveBeenCalled();
  });

  it('blocks write/edit through a symlink escaping the workspace before Main', async () => {
    const h = harness();
    const outside = mkdtempSync(join(tmpdir(), 'outside-dir-'));
    symlinkSync(outside, join(h.context.workspaceRoot, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const write = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'write')!;
    await expect((write as any).execute(
      'call-symlink',
      { path: 'escape/evil.txt', content: 'x' },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/OUTSIDE_WORKSPACE/);
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;
    await expect((edit as any).execute(
      'call-symlink-edit',
      { path: 'escape/evil.txt', edits: [{ oldText: 'a', newText: 'b' }] },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/OUTSIDE_WORKSPACE/);
    expect(h.requestAction).not.toHaveBeenCalled();
    expect(h.reports.every((event) => event.code === 'OUTSIDE_WORKSPACE')).toBe(true);
  });

  it('rejects write/edit through an internal symlink/junction without touching its target', async () => {
    const h = harness();
    const realDir = join(h.context.workspaceRoot, 'real');
    mkdirSync(realDir, { recursive: true });
    await writeFile(join(realDir, 'target.txt'), 'original');
    symlinkSync(realDir, join(h.context.workspaceRoot, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    const write = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'write')!;
    await expect((write as any).execute(
      'call-internal-link-write',
      { path: 'alias/target.txt', content: 'overwritten' },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/REPARSE_POINT/);
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;
    await expect((edit as any).execute(
      'call-internal-link-edit',
      { path: 'alias/target.txt', edits: [{ oldText: 'original', newText: 'changed' }] },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/REPARSE_POINT/);
    expect(h.requestAction).not.toHaveBeenCalled();
    expect(await readFile(join(realDir, 'target.txt'), 'utf8')).toBe('original');
    expect(h.reports.every((event) => event.code === 'REPARSE_POINT' || event.code === 'OUTSIDE_WORKSPACE')).toBe(true);
  });

  it('resolves relative write/edit correctly when workspaceRoot itself is a symlink/junction', async () => {
    const realWs = mkdtempSync(join(tmpdir(), 'ws-symlink-root-real-'));
    mkdirSync(join(realWs, 'input'), { recursive: true });
    await writeFile(join(realWs, 'input', 'requirements.json'), '{"old":true}');
    const base = mkdtempSync(join(tmpdir(), 'ws-symlink-root-link-'));
    const linkRoot = join(base, 'workspace-link');
    symlinkSync(realWs, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const h = harness({ workspaceRoot: linkRoot });
    const write = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'write')!;
    await (write as any).execute(
      'call-root-link-write',
      { path: 'output/note.md', content: 'x' },
      undefined,
      undefined,
      toolCtx,
    );
    expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'write',
      args: expect.objectContaining({ path: join(realWs, 'output', 'note.md'), content: 'x' }),
    }));
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;
    await (edit as any).execute(
      'call-root-link-edit',
      { path: 'input/requirements.json', edits: [{ oldText: 'true', newText: 'false' }] },
      undefined,
      undefined,
      toolCtx,
    );
    expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'edit',
      args: expect.objectContaining({ path: join(realWs, 'input', 'requirements.json'), content: '{"old":false}' }),
    }));
    expect(existsSync(linkRoot)).toBe(true);
  });

  it('resolves relative write paths against the workspace, not the process anchor', async () => {
    const h = harness();
    const write = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'write')!;
    await (write as any).execute(
      'call-relative',
      { path: 'src/a.txt', content: 'x' },
      undefined,
      undefined,
      toolCtx,
    );
    expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
      args: {
        path: join(h.context.workspaceRoot, 'src', 'a.txt'),
        content: 'x',
      },
    }));
  });

  it('resolves relative edit paths against the workspace when ctx.cwd is the app anchor', async () => {
    const h = harness();
    await writeFile(join(h.context.workspaceRoot, 'input', 'requirements.json'), '{"old":true}', { flag: 'w' }).catch(async () => {
      await mkdir(join(h.context.workspaceRoot, 'input'), { recursive: true });
      await writeFile(join(h.context.workspaceRoot, 'input', 'requirements.json'), '{"old":true}');
    });
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;
    await (edit as any).execute(
      'call-relative-edit',
      { path: 'input/requirements.json', edits: [{ oldText: 'true', newText: 'false' }] },
      undefined,
      undefined,
      toolCtx,
    );
    expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'edit',
      args: {
        path: join(h.context.workspaceRoot, 'input', 'requirements.json'),
        content: '{"old":false}',
      },
    }));
  });

  it('reports structured denied/failed local audit events without file content', async () => {
    const h = harness();
    const write = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'write')!;
    await expect((write as any).execute(
      'call-audit-outside',
      { path: '../outside.txt', content: 'SECRET-CONTENT' },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/OUTSIDE_WORKSPACE/);
    expect(h.reports).toContainEqual(expect.objectContaining({
      decision: 'denied',
      toolName: 'write',
      toolCallId: 'call-audit-outside',
      rawPath: '../outside.txt',
      workspaceRoot: h.context.workspaceRoot,
      code: 'OUTSIDE_WORKSPACE',
    }));
    expect(JSON.stringify(h.reports)).not.toContain('SECRET-CONTENT');

    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;
    await expect((edit as any).execute(
      'call-audit-missing',
      { path: 'input/missing.json', edits: [{ oldText: 'a', newText: 'b' }] },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/ENOENT/);
    expect(h.reports).toContainEqual(expect.objectContaining({
      decision: 'failed',
      toolName: 'edit',
      toolCallId: 'call-audit-missing',
      rawPath: 'input/missing.json',
      resolvedPath: join(h.context.workspaceRoot, 'input', 'missing.json'),
      workspaceRoot: h.context.workspaceRoot,
      code: 'ENOENT',
    }));
  });

  it('fails closed when Main denies the action', async () => {
    const h = harness();
    h.requestAction.mockResolvedValueOnce({
      requestId: 'denied',
      status: 'denied',
      decision: {
        decision: 'deny',
        ruleId: 'platform.critical-target',
        reason: 'critical',
      },
    });
    const write = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'write')!;
    await expect((write as any).execute(
      'call-denied',
      { path: join(h.context.workspaceRoot, 'a.txt'), content: 'x' },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/未执行/);
    expect(h.records).toEqual([]);
  });
});
