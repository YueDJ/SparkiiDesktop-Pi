import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeActionRequest } from '../src/runtime-actions.js';
import {
  createDeleteToolDefinition,
  createMoveToolDefinition,
} from '../src/workspace-tools.js';

function allow(request: RuntimeActionRequest) {
  return {
    requestId: request.requestId,
    status: 'executed' as const,
    decision: {
      decision: 'allow' as const,
      ruleId: 'workspace.write',
      reason: 'workspace',
    },
    result: { path: request.args.path ?? request.args.to },
  };
}

function harness() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'ws-tools-'));
  const requestAction = vi.fn(async (request: RuntimeActionRequest) => allow(request));
  return { workspaceRoot, requestAction };
}

const toolCtx = {
  sessionManager: {
    getSessionId: () => 's1',
    getSessionFile: () => null,
  },
};

describe('workspace tools', () => {
  it('declares structured delete and move schemas', () => {
    const h = harness();
    const del = createDeleteToolDefinition({
      cwd: h.workspaceRoot,
      workspaceRoot: h.workspaceRoot,
      requestAction: h.requestAction,
    });
    const move = createMoveToolDefinition({
      cwd: h.workspaceRoot,
      workspaceRoot: h.workspaceRoot,
      requestAction: h.requestAction,
    });
    expect(del).toMatchObject({
      name: 'delete',
      parameters: {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
      },
    });
    expect(move).toMatchObject({
      name: 'move',
      parameters: {
        type: 'object',
        required: ['from', 'to'],
        additionalProperties: false,
      },
    });
  });

  it('sends delete as a Runtime Action with a workspace-relative target', async () => {
    const h = harness();
    const tool = createDeleteToolDefinition({
      cwd: h.workspaceRoot,
      workspaceRoot: h.workspaceRoot,
      requestAction: h.requestAction,
    });
    await (tool as any).execute(
      'call-delete',
      { path: 'generated' },
      undefined,
      () => {},
      toolCtx,
    );
    expect(h.requestAction).toHaveBeenCalledWith({
      requestId: expect.any(String),
      toolCallId: 'call-delete',
      toolName: 'delete',
      args: { path: join(h.workspaceRoot, 'generated') },
    });
  });

  it('sends move source and destination without trusting a Runtime scope', async () => {
    const h = harness();
    const tool = createMoveToolDefinition({
      cwd: h.workspaceRoot,
      workspaceRoot: h.workspaceRoot,
      requestAction: h.requestAction,
    });
    await (tool as any).execute(
      'call-move',
      { from: 'a.txt', to: 'src/b.txt' },
      undefined,
      () => {},
      toolCtx,
    );
    expect(h.requestAction).toHaveBeenCalledWith({
      requestId: expect.any(String),
      toolCallId: 'call-move',
      toolName: 'move',
      args: {
        from: join(h.workspaceRoot, 'a.txt'),
        to: join(h.workspaceRoot, 'src', 'b.txt'),
      },
    });
  });

  it.each(['delete', 'move'] as const)('%s rejects a recursive target containing .sparkii before Main is called', async (name) => {
    const h = harness();
    const source = join(h.workspaceRoot, 'src');
    mkdirSync(join(source, '.sparkii'), { recursive: true });
    writeFileSync(join(source, '.sparkii', 'memory.json'), 'retained-content');
    writeFileSync(join(source, 'app.ts'), 'ordinary');
    const tool = name === 'delete'
      ? createDeleteToolDefinition({ cwd: h.workspaceRoot, workspaceRoot: h.workspaceRoot, requestAction: h.requestAction })
      : createMoveToolDefinition({ cwd: h.workspaceRoot, workspaceRoot: h.workspaceRoot, requestAction: h.requestAction });

    await expect((tool as any).execute(
      `call-${name}`,
      name === 'delete' ? { path: 'src' } : { from: 'src', to: 'renamed' },
      undefined,
      () => {},
      toolCtx,
    )).rejects.toThrow(/\.sparkii 是平台保留目录/);
    expect(h.requestAction).not.toHaveBeenCalled();
  });

  it('forwards an external delete target to Main instead of throwing OUTSIDE_WORKSPACE', async () => {
    const requests: RuntimeActionRequest[] = [];
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'ws-tools-del-ws-'));
    const externalDir = mkdtempSync(join(tmpdir(), 'ws-tools-del-external-'));
    const external = join(externalDir, 'target.txt');
    const ctx = {
      cwd: workspaceRoot,
      workspaceRoot,
      requestAction: async (r: RuntimeActionRequest) => {
        requests.push(r);
        return allow(r);
      },
    };
    const del = createDeleteToolDefinition(ctx);
    await (del as any).execute('call-del', { path: external });
    expect(requests).toHaveLength(1);
    expect(requests[0].toolName).toBe('delete');
    expect(requests[0].args.path).toBe(external);
  });

  it('forwards an external move destination to Main instead of throwing OUTSIDE_WORKSPACE', async () => {
    const requests: RuntimeActionRequest[] = [];
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'ws-tools-move-ws-'));
    const externalDir = mkdtempSync(join(tmpdir(), 'ws-tools-move-external-'));
    const from = join(workspaceRoot, 'a.txt');
    writeFileSync(from, 'x');
    const to = join(externalDir, 'moved.txt');
    const ctx = {
      cwd: workspaceRoot,
      workspaceRoot,
      requestAction: async (r: RuntimeActionRequest) => {
        requests.push(r);
        return allow(r);
      },
    };
    const move = createMoveToolDefinition(ctx);
    await (move as any).execute('call-move-ext', { from, to });
    expect(requests).toHaveLength(1);
    expect(requests[0].toolName).toBe('move');
    expect(requests[0].args).toEqual({ from, to });
  });

  it('rejects delete/move of symlink/junction paths without touching targets', async () => {
    const h = harness();
    const targetDir = join(h.workspaceRoot, 'target-dir');
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'keep.txt'), 'keep');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(targetDir, join(h.workspaceRoot, 'link-dir'), linkType);
    writeFileSync(join(h.workspaceRoot, 'source.txt'), 'source');
    const reports: any[] = [];
    const del = createDeleteToolDefinition({
      cwd: h.workspaceRoot,
      workspaceRoot: h.workspaceRoot,
      requestAction: h.requestAction,
      reportToolOutcome: (event) => reports.push(event),
    });
    const move = createMoveToolDefinition({
      cwd: h.workspaceRoot,
      workspaceRoot: h.workspaceRoot,
      requestAction: h.requestAction,
      reportToolOutcome: (event) => reports.push(event),
    });
    await expect((del as any).execute('del-link', { path: 'link-dir' }, undefined, () => {}, toolCtx))
      .rejects.toThrow(/REPARSE_POINT/);
    await expect((move as any).execute('move-link', { from: 'link-dir', to: 'moved' }, undefined, () => {}, toolCtx))
      .rejects.toThrow(/REPARSE_POINT/);
    await expect((move as any).execute('move-into-link', { from: 'source.txt', to: 'link-dir/source.txt' }, undefined, () => {}, toolCtx))
      .rejects.toThrow(/REPARSE_POINT/);
    expect(h.requestAction).not.toHaveBeenCalled();
    expect(readFileSync(join(targetDir, 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(targetDir)).toBe(true);
    expect(existsSync(join(h.workspaceRoot, 'moved'))).toBe(false);
    expect(existsSync(join(targetDir, 'source.txt'))).toBe(false);
    expect(reports.filter((e) => e.code === 'REPARSE_POINT')).toHaveLength(3);
  });

  it('reports the actual failing side for move target rejections', async () => {
    const h = harness();
    const reports: any[] = [];
    const move = createMoveToolDefinition({
      cwd: h.workspaceRoot,
      workspaceRoot: h.workspaceRoot,
      requestAction: h.requestAction,
      reportToolOutcome: (event) => reports.push(event),
    });
    await expect((move as any).execute('move-to-reserved', { from: 'a.txt', to: '.sparkii/outside.txt' }, undefined, () => {}, toolCtx))
      .rejects.toThrow(/PLATFORM_RESERVED/);
    expect(reports).toContainEqual(expect.objectContaining({
      decision: 'denied',
      toolName: 'move',
      rawPath: '.sparkii/outside.txt',
      code: 'PLATFORM_RESERVED',
    }));
  });

  it('allows normal relative delete/move when workspaceRoot itself is a symlink/junction', async () => {
    const realWs = mkdtempSync(join(tmpdir(), 'ws-tools-link-root-real-'));
    writeFileSync(join(realWs, 'a.txt'), 'a');
    const base = mkdtempSync(join(tmpdir(), 'ws-tools-link-root-link-'));
    const linkRoot = join(base, 'workspace-link');
    symlinkSync(realWs, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const h = harness();
    const move = createMoveToolDefinition({
      cwd: linkRoot,
      workspaceRoot: linkRoot,
      requestAction: h.requestAction,
    });
    await (move as any).execute('move-root-link', { from: 'a.txt', to: 'b.txt' }, undefined, () => {}, toolCtx);
    expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'move',
      args: { from: join(realWs, 'a.txt'), to: join(realWs, 'b.txt') },
    }));
  });

  it('reports structured audit for local guard denials and nested .sparkii', async () => {
    const h = harness();
    const reports: any[] = [];
    const source = join(h.workspaceRoot, 'src');
    mkdirSync(join(source, '.sparkii'), { recursive: true });
    writeFileSync(join(source, '.sparkii', 'memory.json'), 'retained-content');
    const del = createDeleteToolDefinition({
      cwd: h.workspaceRoot,
      workspaceRoot: h.workspaceRoot,
      requestAction: h.requestAction,
      reportToolOutcome: (event) => reports.push(event),
    });
    await expect((del as any).execute('call-reserved', { path: 'src' }, undefined, () => {}, toolCtx))
      .rejects.toThrow(/\.sparkii 是平台保留目录/);
    expect(reports).toContainEqual(expect.objectContaining({
      decision: 'denied',
      toolName: 'delete',
      rawPath: 'src',
      workspaceRoot: h.workspaceRoot,
      code: 'PLATFORM_RESERVED',
    }));
    await expect((del as any).execute('call-empty', { path: '' }, undefined, () => {}, toolCtx))
      .rejects.toThrow(/路径不能为空/);
    expect(reports).toContainEqual(expect.objectContaining({
      decision: 'denied',
      toolName: 'delete',
      rawPath: '',
      code: 'INVALID_PATH',
      workspaceRoot: h.workspaceRoot,
    }));
  });
});
