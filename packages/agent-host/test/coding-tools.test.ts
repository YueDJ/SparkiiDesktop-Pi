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

  it('sends bash through Main instead of returning the disabled stub', async () => {
    const h = harness();
    h.requestAction.mockResolvedValueOnce(executed('bash-1', { exitCode: 0, output: 'v22\n' }));
    const bash = createCodingToolDefinitions(h.context).find((d) => d.name === 'bash')!;
    const chunks: string[] = [];
    const result = await (bash as any).execute(
      'call-bash',
      { command: 'node --version' },
      undefined,
      { onData: (b: Buffer) => chunks.push(b.toString()) },
      toolCtx,
    );
    expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'bash',
      args: { command: 'node --version', cwd: h.context.workspaceRoot, timeout: 60_000 },
    }));
    expect(result.exitCode ?? 0).toBe(0);
    expect(chunks.join('')).toContain('v22');
  });

  it('converts Pi bash timeout seconds to Main milliseconds and clamps the range', async () => {
    const h = harness();
    const bash = createCodingToolDefinitions(h.context).find((d) => d.name === 'bash')!;
    await (bash as any).execute('call-t30', { command: 'npm run build', timeout: 30 }, undefined, undefined, toolCtx);
    expect(h.requestAction.mock.calls.at(-1)![0].args.timeout).toBe(30_000);
    await (bash as any).execute('call-t600', { command: 'npm run build', timeout: 600 }, undefined, undefined, toolCtx);
    expect(h.requestAction.mock.calls.at(-1)![0].args.timeout).toBe(300_000);
    await (bash as any).execute('call-t1', { command: 'npm run build', timeout: 1 }, undefined, undefined, toolCtx);
    expect(h.requestAction.mock.calls.at(-1)![0].args.timeout).toBe(1_000);
  });

  it('maps Main null exitCode to non-zero failure codes', async () => {
    const h = harness();
    const bash = createCodingToolDefinitions(h.context).find((d) => d.name === 'bash')!;
    h.requestAction.mockResolvedValueOnce(executed('null-exit', { exitCode: null, output: '', timedOut: false }));
    const failed = await (bash as any).execute('call-null', { command: 'echo x' }, undefined, undefined, toolCtx);
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent?.exit_code).toBe(1);
    expect(failed.content?.[0]?.text).toContain('exited with code 1');
    h.requestAction.mockResolvedValueOnce(executed('null-timeout', { exitCode: null, output: '', timedOut: true }));
    const timedOut = await (bash as any).execute('call-null-timeout', { command: 'echo x' }, undefined, undefined, toolCtx);
    expect(timedOut.isError).toBe(true);
    expect(timedOut.structuredContent?.exit_code).toBe(124);
    expect(timedOut.content?.[0]?.text).toContain('exited with code 124');
  });

  it('passes Pi onUpdate function through the bash adapter', async () => {
    const h = harness();
    h.requestAction.mockResolvedValueOnce(executed('bash-update', { exitCode: 0, output: 'v22\n' }));
    const bash = createCodingToolDefinitions(h.context).find((d) => d.name === 'bash')!;
    const updates: unknown[] = [];
    await (bash as any).execute(
      'call-onupdate',
      { command: 'node --version' },
      undefined,
      (partial: unknown) => updates.push(partial),
      toolCtx,
    );
    expect(updates.length).toBeGreaterThan(0);
    expect(JSON.stringify(updates)).toContain('v22');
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

  it('sends edit once without an extra Main read authorization', async () => {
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
    expect(h.requests.map((request) => request.toolName)).toEqual(['edit']);
    expect(h.requestAction).toHaveBeenCalledTimes(1);
    expect(h.requestAction.mock.calls[0][0]).toMatchObject({ toolName: 'edit' });
    expect(h.records).toEqual([]);
  });

  it('asks Main to authorize edit reads of credential targets before matching oldText', async () => {
    const h = harness();
    const envPath = join(h.context.workspaceRoot, '.env');
    await writeFile(envPath, 'SECRET=REAL_VALUE');
    h.requestAction.mockImplementationOnce(async (request: RuntimeActionRequest) => {
      h.requests.push(request);
      return {
        requestId: request.requestId,
        status: 'denied',
        decision: { decision: 'deny', ruleId: 'platform.high-risk-confirm', reason: 'needs approval' },
      };
    });
    const edit = createCodingToolDefinitions(h.context).find((d) => d.name === 'edit')!;
    await expect((edit as any).execute(
      'call-edit-env',
      { path: envPath, edits: [{ oldText: 'SECRET=WRONG', newText: 'changed' }] },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/未执行:denied/);
    expect(h.requests.map((request) => request.toolName)).toEqual(['read']);
    expect(h.requests[0].args).toEqual({ path: envPath });
    expect(await readFile(envPath, 'utf8')).toBe('SECRET=REAL_VALUE');
  });

  it('does not send edit writes when oldText mismatches after Main read approval', async () => {
    const h = harness();
    const envPath = join(h.context.workspaceRoot, '.env');
    await writeFile(envPath, 'SECRET=REAL_VALUE');
    const edit = createCodingToolDefinitions(h.context).find((d) => d.name === 'edit')!;
    await expect((edit as any).execute(
      'call-edit-env-miss',
      { path: envPath, edits: [{ oldText: 'SECRET=WRONG', newText: 'changed' }] },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow();
    expect(h.requests.map((request) => request.toolName)).toEqual(['read']);
    expect(await readFile(envPath, 'utf8')).toBe('SECRET=REAL_VALUE');
  });

  it('authorizes high-risk edit reads first and then sends the edit write', async () => {
    const h = harness();
    const envPath = join(h.context.workspaceRoot, '.env');
    await writeFile(envPath, 'SECRET=old');
    const edit = createCodingToolDefinitions(h.context).find((d) => d.name === 'edit')!;
    await (edit as any).execute(
      'call-edit-env-ok',
      { path: envPath, edits: [{ oldText: 'old', newText: 'new' }] },
      undefined,
      undefined,
      toolCtx,
    );
    expect(h.requests.map((request) => request.toolName)).toEqual(['read', 'edit']);
    expect(h.requests[0].args).toEqual({ path: envPath });
    expect(h.requests[1].args).toEqual({ path: envPath, content: 'SECRET=new' });
  });

  it('does not reuse Main read authorization across separate tool calls with the same toolCallId', async () => {
    const h = harness();
    const envPath = join(h.context.workspaceRoot, '.env');
    await writeFile(envPath, 'SECRET=old');
    const edit = createCodingToolDefinitions(h.context).find((d) => d.name === 'edit')!;
    await (edit as any).execute(
      'call-reused-env',
      { path: envPath, edits: [{ oldText: 'old', newText: 'new' }] },
      undefined,
      undefined,
      toolCtx,
    );
    await (edit as any).execute(
      'call-reused-env',
      { path: envPath, edits: [{ oldText: 'old', newText: 'new' }] },
      undefined,
      undefined,
      toolCtx,
    );
    expect(h.requests.map((request) => request.toolName)).toEqual(['read', 'edit', 'read', 'edit']);
    expect(h.requests.filter((request) => request.toolName === 'read')).toHaveLength(2);
  });

  it('returns edit details.backupPath from the Main execution result', async () => {
    const h = harness();
    const target = join(h.context.workspaceRoot, 'a.txt');
    await writeFile(target, 'old');
    const backupPath = join(tmpdir(), 'backup-edit.txt');
    h.requestAction.mockResolvedValueOnce(executed('edit-1', { path: target, backupPath }));
    const edit = createCodingToolDefinitions(h.context).find((d) => d.name === 'edit')!;
    const out = await (edit as any).execute(
      'call-edit-backup',
      { path: target, edits: [{ oldText: 'old', newText: 'new' }] },
      undefined,
      undefined,
      toolCtx,
    );
    expect((out as any).details?.backupPath).toBe(backupPath);
  });

  it('returns details.backupPath from the Main execution result', async () => {
    const h = harness();
    const target = join(h.context.workspaceRoot, 'a.txt');
    const backupPath = join(tmpdir(), 'backup-a.txt');
    h.requestAction.mockResolvedValueOnce(executed('write-1', { path: target, backupPath }));
    const write = createCodingToolDefinitions(h.context).find((d) => d.name === 'write')!;
    const out = await (write as any).execute(
      'call-backup',
      { path: target, content: 'x' },
      undefined,
      undefined,
      toolCtx,
    );
    expect((out as any).details?.backupPath).toBe(backupPath);
  });

  it('rejects a hard-linked source locally before Main without matching it', async () => {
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
    expect(h.requestAction).not.toHaveBeenCalled();
    expect(await readFile(source, 'utf8')).toBe('protected-value');
  });

  it('allows an absolute external write to reach Main without OUTSIDE_WORKSPACE', async () => {
    const h = harness();
    const target = join(tmpdir(), 'sparkii-external-write-test', 'a.txt');
    const write = createCodingToolDefinitions(h.context).find((d) => d.name === 'write')!;
    await (write as any).execute('call-write', { path: target, content: 'x' }, undefined, undefined, toolCtx);
    expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'write',
      args: { path: target, content: 'x' },
    }));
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
    )).rejects.toThrow(/REPARSE_POINT/);
    const edit = createCodingToolDefinitions(h.context)
      .find((definition) => definition.name === 'edit')!;
    await expect((edit as any).execute(
      'call-symlink-edit',
      { path: 'escape/evil.txt', edits: [{ oldText: 'a', newText: 'b' }] },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/REPARSE_POINT/);
    expect(h.requestAction).not.toHaveBeenCalled();
    expect(h.reports.every((event) => event.code === 'REPARSE_POINT')).toBe(true);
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
      'call-audit-reserved',
      { path: '.sparkii/secret.txt', content: 'SECRET-CONTENT' },
      undefined,
      undefined,
      toolCtx,
    )).rejects.toThrow(/PLATFORM_RESERVED/);
    expect(h.reports).toContainEqual(expect.objectContaining({
      decision: 'denied',
      toolName: 'write',
      toolCallId: 'call-audit-reserved',
      rawPath: '.sparkii/secret.txt',
      workspaceRoot: h.context.workspaceRoot,
      code: 'PLATFORM_RESERVED',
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
