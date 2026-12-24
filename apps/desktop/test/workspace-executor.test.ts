import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  hashPayload,
  type ExecutionAuthorization,
  type ResourceRef,
  type SecurityAction,
  type TaskGrant,
  type WorkspacePathProbe,
} from '@sparkii/approval';
import {
  WorkspaceExecutionError,
  createWorkspaceExecutor,
} from '../electron/main/security/workspace-executor.js';

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function probe(reparse = new Set<string>()): WorkspacePathProbe {
  return {
    inspect: async (target) => ({
      displayPath: target,
      canonicalPath: target,
      identity: `mock:${key(target)}`,
      nearestExistingAncestor: target,
      isDirectory: existsSync(target) ? statSync(target).isDirectory() : false,
      isReparsePoint: reparse.has(key(target)),
      exists: existsSync(target),
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root);
      const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left, right) => key(left) === key(right),
  };
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-executor-'));
  const workspace = join(base, 'workspace');
  const scratch = join(base, 'scratch', 't1');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  const grant: TaskGrant = {
    taskId: 't1',
    sessionId: 's1',
    agentId: 'general',
    profileId: 'general',
    actorId: 'u1',
    unattended: false,
    planMode: 'execute',
    permissionMode: 'ask',
    workspaceRoot: workspace,
    workspaceIdentity: `mock:${key(workspace)}`,
    inputRoots: [],
    scratchRoot: scratch,
    networkDomains: [],
    externalCapabilities: [],
    createdAt: 1,
    expiresAt: Date.now() + 60_000,
  };
  return { base, workspace, scratch, grant };
}

function resource(path: string, scope: ResourceRef['scope'] = 'workspace'): ResourceRef {
  return {
    kind: 'path',
    value: path,
    identity: `mock:${key(path)}`,
    parentIdentity: `mock:${key(dirname(path))}`,
    scope,
  };
}

function action(
  toolName: string,
  args: Record<string, unknown>,
  resources: ResourceRef[],
  id = `a-${toolName}`,
): SecurityAction {
  return {
    id,
    subjectId: 'u1',
    taskId: 't1',
    sessionId: 's1',
    agentId: 'general',
    profileId: 'general',
    toolName,
    capability: 'fs.write',
    resources,
    payload: args,
    payloadHash: hashPayload(args),
    risk: 'write',
    reason: 'workspace',
  };
}

function authFor(a: SecurityAction, approvedHighRisk = false): ExecutionAuthorization {
  return { approvedHighRisk, actionId: a.id, approvedPayloadHash: a.payloadHash };
}

function executor(s: ReturnType<typeof setup>, trusted: string[] = [], probeOverride = probe()) {
  return createWorkspaceExecutor({
    probe: probeOverride,
    dataDir: join(s.base, 'data'),
    trustedDirs: () => trusted,
  });
}

describe('WorkspaceExecutor', () => {
  it('creates nested files atomically inside the workspace', async () => {
    const s = setup();
    const target = join(s.workspace, 'src', 'nested', 'a.txt');
    const a = action('write', { path: target, content: 'hello' }, [resource(target)]);
    const result = await executor(s).execute(a, s.grant, authFor(a));
    expect(readFileSync(target, 'utf8')).toBe('hello');
    expect(result).toMatchObject({
      path: target,
      changes: [{ path: target, kind: 'created' }],
    });
  });

  it('lazily creates a missing admitted workspace on the first write', async () => {
    const s = setup();
    const missingWorkspace = join(s.base, 'lazy-workspace');
    const target = join(missingWorkspace, 'a.txt');
    const grant = {
      ...s.grant,
      workspaceRoot: missingWorkspace,
      workspaceIdentity: `mock:${key(missingWorkspace)}`,
    };
    const a = action('write', { path: target, content: 'x' }, [{
      ...resource(target),
      parentIdentity: `mock:${key(missingWorkspace)}`,
    }]);
    await expect(executor(s).execute(a, grant, authFor(a))).resolves.toMatchObject({ path: target });
    expect(readFileSync(target, 'utf8')).toBe('x');
  });

  it('can create and register a missing workspace before shell execution', async () => {
    const s = setup();
    const missingWorkspace = join(s.base, 'shell-workspace');
    const grant = {
      ...s.grant,
      workspaceRoot: missingWorkspace,
      workspaceIdentity: `mock:${key(missingWorkspace)}`,
    };
    const executorInstance = executor(s);
    const created = await executorInstance.ensureWorkspace(grant);
    expect(created.canonicalPath).toBe(missingWorkspace);
    expect(existsSync(missingWorkspace)).toBe(true);
    expect(executorInstance.liveWorkspaceIdentity(grant.taskId))
      .toBe(`mock:${key(missingWorkspace)}`);
  });

  it('replaces existing content without writing a partial file', async () => {
    const s = setup();
    const target = join(s.workspace, 'a.txt');
    writeFileSync(target, 'old');
    const a = action('write', { path: target, content: 'new' }, [resource(target)]);
    await executor(s).execute(a, s.grant, authFor(a));
    expect(readFileSync(target, 'utf8')).toBe('new');
  });

  it('writes task scratch but rejects input-resource writes', async () => {
    const s = setup();
    const scratchPath = join(s.scratch, 'temp.txt');
    const scratchAction = action('write', { path: scratchPath, content: 'x' }, [resource(scratchPath, 'scratch')]);
    await expect(executor(s).execute(scratchAction, s.grant, authFor(scratchAction)))
      .resolves.toMatchObject({ path: scratchPath });

    const inputPath = join(s.base, 'input.txt');
    const inputAction = action('write', { path: inputPath, content: 'x' }, [resource(inputPath, 'input')]);
    await expect(executor(s).execute(inputAction, s.grant, authFor(inputAction)))
      .rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  });

  it('rejects a target identity or parent identity change before mutation', async () => {
    const s = setup();
    const target = join(s.workspace, 'a.txt');
    writeFileSync(target, 'old');
    const changedIdentity = action('write', { path: target, content: 'new' }, [{
      ...resource(target),
      identity: 'mock:replaced',
    }]);
    await expect(executor(s).execute(changedIdentity, s.grant, authFor(changedIdentity)))
      .rejects.toMatchObject({ code: 'TARGET_CHANGED' });
    expect(readFileSync(target, 'utf8')).toBe('old');

    const changedParent = action('write', { path: target, content: 'new' }, [{
      ...resource(target),
      parentIdentity: 'mock:other-parent',
    }]);
    await expect(executor(s).execute(changedParent, s.grant, authFor(changedParent)))
      .rejects.toMatchObject({ code: 'PARENT_CHANGED' });
  });

  it('rejects a payload whose hash no longer matches the normalized action', async () => {
    const s = setup();
    const target = join(s.workspace, 'a.txt');
    writeFileSync(target, 'old');
    const a = { ...action('write', { path: target, content: 'new' }, [resource(target)]), payloadHash: 'not-the-payload-hash' };
    await expect(executor(s).execute(a, s.grant, { ...authFor(a), approvedPayloadHash: a.payloadHash }))
      .rejects.toMatchObject({ code: 'PAYLOAD_CHANGED' });
    expect(readFileSync(target, 'utf8')).toBe('old');
  });

  it('rejects reparse targets and requires approval for credential high-risk targets', async () => {
    const s = setup();
    const target = join(s.workspace, 'link.txt');
    const reparseExecutor = executor(s, [], probe(new Set([key(target)])));
    const reparseAction = action('write', { path: target, content: 'x' }, [resource(target)]);
    await expect(reparseExecutor.execute(reparseAction, s.grant, authFor(reparseAction)))
      .rejects.toBeInstanceOf(WorkspaceExecutionError);

    const env = join(s.workspace, '.env');
    const credential = action('write', { path: env, content: 'SECRET=x' }, [{
      ...resource(env),
      highRiskReason: 'credentials',
    }]);
    await expect(executor(s).execute(credential, s.grant, authFor(credential)))
      .rejects.toMatchObject({ code: 'HIGH_RISK_UNAPPROVED' });
  });

  it('rejects files with hardlink aliases instead of modifying the shared object', async () => {
    const s = setup();
    const outside = join(s.base, 'outside.txt');
    const inside = join(s.workspace, 'hardlink.txt');
    writeFileSync(outside, 'original');
    linkSync(outside, inside);
    const a = action('write', { path: inside, content: 'changed' }, [resource(inside)]);
    await expect(executor(s).execute(a, s.grant, authFor(a)))
      .rejects.toMatchObject({ code: 'HARDLINK_ALIAS' });
    expect(readFileSync(outside, 'utf8')).toBe('original');
  });

  it('deletes ordinary files and subdirectories but never the workspace root', async () => {
    const s = setup();
    const directory = join(s.workspace, 'generated');
    const file = join(directory, 'a.txt');
    mkdirSync(directory);
    writeFileSync(file, 'x');
    const deleteAction = action('delete', { path: directory }, [resource(directory)]);
    const result = await executor(s).execute(deleteAction, s.grant, authFor(deleteAction));
    expect(existsSync(directory)).toBe(false);
    expect(result.changes).toEqual([
      { path: file, kind: 'deleted' },
      { path: directory, kind: 'deleted' },
    ]);

    const rootDelete = action('delete', { path: s.workspace }, [resource(s.workspace)]);
    await expect(executor(s).execute(rootDelete, s.grant, authFor(rootDelete)))
      .rejects.toMatchObject({ code: 'CRITICAL_TARGET' });
    expect(existsSync(s.workspace)).toBe(true);
  });

  it.each(['.sparkii', '.SpArKiI'])(
    'rejects deleting an ordinary parent containing nested %s/secret',
    async (reservedName) => {
      const s = setup();
      const parent = join(s.workspace, 'generated');
      const secret = join(parent, 'nested', reservedName, 'secret');
      mkdirSync(dirname(secret), { recursive: true });
      writeFileSync(secret, 'keep');
      const a = action('delete', { path: parent }, [resource(parent)]);

      await expect(executor(s).execute(a, s.grant, authFor(a)))
        .rejects.toMatchObject({ code: 'DENIED' });
      expect(existsSync(parent)).toBe(true);
      expect(readFileSync(secret, 'utf8')).toBe('keep');
    },
  );

  it.each(['.sparkii', '.SpArKiI'])(
    'rejects moving an ordinary parent containing nested %s/secret',
    async (reservedName) => {
      const s = setup();
      const from = join(s.workspace, 'generated');
      const to = join(s.workspace, 'moved');
      const secret = join(from, 'nested', reservedName, 'secret');
      mkdirSync(dirname(secret), { recursive: true });
      writeFileSync(secret, 'keep');
      const a = action('move', { from, to }, [resource(from), resource(to)]);

      await expect(executor(s).execute(a, s.grant, authFor(a)))
        .rejects.toMatchObject({ code: 'DENIED' });
      expect(existsSync(from)).toBe(true);
      expect(existsSync(to)).toBe(false);
      expect(readFileSync(secret, 'utf8')).toBe('keep');
    },
  );

  it('continues to reject direct reserved delete and move requests', async () => {
    const s = setup();
    const reserved = join(s.workspace, '.sparkii');
    const secret = join(reserved, 'secret');
    const to = join(s.workspace, 'moved-secret');
    mkdirSync(reserved);
    writeFileSync(secret, 'keep');
    const deleteReserved = action('delete', { path: reserved }, [resource(reserved)]);
    await expect(executor(s).execute(deleteReserved, s.grant, authFor(deleteReserved)))
      .rejects.toMatchObject({ code: 'DENIED' });
    const moveReserved = action('move', { from: reserved, to }, [resource(reserved), resource(to)]);
    await expect(executor(s).execute(moveReserved, s.grant, authFor(moveReserved)))
      .rejects.toMatchObject({ code: 'DENIED' });
    expect(readFileSync(secret, 'utf8')).toBe('keep');
    expect(existsSync(to)).toBe(false);
  });

  it('moves an ordinary directory without reserved descendants', async () => {
    const s = setup();
    const from = join(s.workspace, 'generated');
    const to = join(s.workspace, 'moved');
    const file = join(from, 'nested', 'a.txt');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'keep');
    const a = action('move', { from, to }, [resource(from), resource(to)]);

    await expect(executor(s).execute(a, s.grant, authFor(a))).resolves.toMatchObject({ path: to });
    expect(existsSync(from)).toBe(false);
    expect(readFileSync(join(to, 'nested', 'a.txt'), 'utf8')).toBe('keep');
  });

  it('moves files inside the workspace and allows an authorized external destination', async () => {
    const s = setup();
    const from = join(s.workspace, 'a.txt');
    const to = join(s.workspace, 'renamed.txt');
    writeFileSync(from, 'x');
    const a = action('move', { from, to }, [resource(from), resource(to)]);
    await expect(executor(s).execute(a, s.grant, authFor(a))).resolves.toMatchObject({
      path: to,
      changes: [{ path: from, to, kind: 'moved' }],
    });
    expect(existsSync(from)).toBe(false);
    expect(readFileSync(to, 'utf8')).toBe('x');

    const outside = join(s.base, 'outside.txt');
    const externalMove = action('move', { from: to, to: outside }, [resource(to), resource(outside, 'external')]);
    await expect(executor(s).execute(externalMove, s.grant, authFor(externalMove)))
      .resolves.toMatchObject({ path: outside });
    expect(existsSync(to)).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('x');
  });

  it('writes to an external scope target without requiring it under workspaceRoot', async () => {
    const s = setup();
    const external = join(s.base, 'outside', 'nested', 'a.txt');
    const a = action('write', { path: external, content: 'ok' }, [resource(external, 'external')]);
    const result = await executor(s).execute(a, s.grant, authFor(a));
    expect(readFileSync(external, 'utf8')).toBe('ok');
    expect(result.path).toBe(external);
  });

  it('creates missing directories under a trusted directory but rejects outside trusted roots', async () => {
    const s = setup();
    const trustedRoot = join(s.base, 'trusted');
    mkdirSync(trustedRoot, { recursive: true });
    const target = join(trustedRoot, 'new', 'a.txt');
    const a = action('write', { path: target, content: 't' }, [resource(target, 'trusted')]);
    await executor(s, [trustedRoot]).execute(a, s.grant, authFor(a));
    expect(readFileSync(target, 'utf8')).toBe('t');

    const evil = action('write', { path: target, content: 'x' }, [resource(target, 'trusted')]);
    await expect(executor(s, []).execute(evil, s.grant, authFor(evil)))
      .rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  });

  it('requires approvedHighRisk for high-risk targets and writes when authorized', async () => {
    const s = setup();
    const highRiskDir = join(s.base, 'data-dir');
    mkdirSync(highRiskDir, { recursive: true });
    const target = join(highRiskDir, 'probe.txt');
    const a = action('write', { path: target, content: 'ok' }, [resource(target, 'high-risk')]);
    await expect(executor(s).execute(a, s.grant, authFor(a, false)))
      .rejects.toMatchObject({ code: 'HIGH_RISK_UNAPPROVED' });
    await executor(s).execute(a, s.grant, authFor(a, true));
    expect(readFileSync(target, 'utf8')).toBe('ok');
  });

  it('rejects a stale authorization binding', async () => {
    const s = setup();
    const target = join(s.workspace, 'a.txt');
    const a = action('write', { path: target, content: 'x' }, [resource(target)]);
    await expect(executor(s).execute(a, s.grant, {
      approvedHighRisk: false,
      actionId: a.id,
      approvedPayloadHash: 'wrong',
    })).rejects.toMatchObject({ code: 'AUTHORIZATION_INVALID' });
  });

  it('backs up an existing workspace file and restores it when the write fails', async () => {
    const s = setup();
    const target = join(s.workspace, 'a.txt');
    writeFileSync(target, 'old');
    const a = action('write', { path: target, content: 'new' }, [resource(target)]);
    const result = await executor(s).execute(a, s.grant, authFor(a));
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(result.backupPath && readFileSync(result.backupPath, 'utf8')).toBe('old');

    const badDataDir = join(s.base, 'not-a-dir');
    writeFileSync(badDataDir, 'file');
    const failing = createWorkspaceExecutor({ probe: probe(), dataDir: badDataDir });
    const a2 = action('write', { path: target, content: 'fail' }, [resource(target)], 'a-fail');
    const a2Auth = authFor(a2);
    await expect(failing.execute(a2, s.grant, a2Auth)).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
    expect(readFileSync(target, 'utf8')).toBe('new');
  });

  it('rejects critical scopes, hard-link aliases, reserved targets and input writes', async () => {
    const s = setup();
    const target = join(s.workspace, 'alias.txt');
    writeFileSync(join(s.workspace, 'orig.txt'), 'x');
    linkSync(join(s.workspace, 'orig.txt'), target);
    const alias = action('write', { path: target, content: 'x' }, [{
      ...resource(target),
      hardDenyReason: 'alias',
      trustAnchor: true,
      scope: 'critical',
    }]);
    await expect(executor(s).execute(alias, s.grant, authFor(alias)))
      .rejects.toMatchObject({ code: 'CRITICAL_TARGET' });
    const reserved = action('write', { path: join(s.workspace, '.sparkii', 'a.txt'), content: 'x' }, [resource(join(s.workspace, '.sparkii', 'a.txt'))]);
    await expect(executor(s).execute(reserved, s.grant, authFor(reserved)))
      .rejects.toMatchObject({ code: 'DENIED' });
    const input = action('write', { path: join(s.base, 'input.txt'), content: 'x' }, [resource(join(s.base, 'input.txt'), 'input')]);
    await expect(executor(s).execute(input, s.grant, authFor(input)))
      .rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  });
});
