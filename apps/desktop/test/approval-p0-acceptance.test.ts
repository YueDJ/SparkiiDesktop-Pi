import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  TaskGrantRegistry,
  evaluatePolicy,
  type ProtectedRoot,
  type SecurityAction,
  type WorkspacePathProbe,
} from '@sparkii/approval';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';
import { createActionNormalizer, DEFAULT_TOOL_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { createWorkspaceExecutor } from '../electron/main/security/workspace-executor.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { createTrustedDirStore } from '../electron/main/security/trusted-dirs.js';
import { buildApprovalPreview } from '../electron/main/security/approval-preview.js';

const key = (v: string) => v.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
function probe(): WorkspacePathProbe {
  return {
    inspect: async (target) => ({
      displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
      nearestExistingAncestor: target, isDirectory: existsSync(target) && !target.endsWith('.txt'),
      isReparsePoint: false, exists: existsSync(target),
      ...(existsSync(target) ? { linkCount: lstatSync(target).nlink } : {}),
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root); const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (a, b) => key(a) === key(b),
  };
}

async function world(
  approval: { choice: 'once' | 'deny' | 'session' | 'trust-dir' } = { choice: 'once' },
  opts: { backupDataDir?: string } = {},
) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-p0-'));
  const workspace = join(base, 'ws');
  const scratch = join(base, 'data', 'tasks', 't1', 'scratch');
  const dataDir = join(base, 'data');
  const trustedDir = join(base, 'trusted');
  const externalDir = join(base, 'outside');
  const winDir = join(base, 'win');
  const homeDir = join(base, 'home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(trustedDir, { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  mkdirSync(winDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  // 注意：这里的 roots 是手工注入的测试 roots，不等同于真实 windowsProtectedRoots；
  // 真实环境 %TEMP% 位于 LocalAppData 下，按 spec §2.2 会被 Task 2 的 localAppData 根标为 high-risk；
  // 生产由 runtime 注入真实 roots，本验收测试只验证注入 roots 下的分类/执行/审批行为。
  const roots: ProtectedRoot[] = [
    { path: dataDir, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    { path: winDir, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
    { path: homeDir, policy: 'boundary', riskClass: 'deny' },
    { path: join(homeDir, '.ssh'), policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'credentials' },
  ];
  const settingsProbe = probe();
  const trustedDirs = createTrustedDirStore({ dataDir: join(base, 'settings'), probe: settingsProbe, protectedRoots: roots });
  await trustedDirs.init();
  const normalizer = createActionNormalizer({
    descriptors: DEFAULT_TOOL_DESCRIPTORS, protectedRoots: roots, probe: settingsProbe,
    trustedDirs: () => trustedDirs.paths(),
  });
  const executor = createWorkspaceExecutor({
    probe: settingsProbe,
    dataDir: opts.backupDataDir ?? join(base, 'data'),
    trustedDirs: () => trustedDirs.paths(),
  });
  const grant = {
    taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
    unattended: false, planMode: 'execute' as const, permissionMode: 'ask' as const,
    workspaceRoot: workspace, workspaceIdentity: `object:${key(workspace)}`, inputRoots: [],
    scratchRoot: scratch, networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60_000,
  };
  const registry = new TaskGrantRegistry();
  const lifecycle = new TaskLifecycle(registry);
  await lifecycle.start(async () => grant, () => {}, undefined, 's1');
  const asks: Array<{ action: SecurityAction; outcome: ReturnType<typeof evaluatePolicy>; preview: string[] }> = [];
  const executed: SecurityAction[] = [];
  const router = createRuntimeActionRouter({
    allowShellExecution: true, lifecycle, normalizer,
    profilePolicyOf: () => ({
      defaultPermissionMode: 'ask',
      allowedPermissionModes: ['ask'],
      requireApproval: [],
      timeoutMs: 300_000,
    }),
    platformReady: () => true,
    execute: async (action, g, auth) => {
      executed.push(action);
      if (action.capability === 'fs.write') {
        return { result: await executor.execute(action, g, auth) };
      }
      const target = action.resources.find((r) => r.kind === 'path');
      const canonical = target?.value ?? '';
      // 真实读取文件内容，确保 P0-A1/A4/A18 的“读成功”不是只返回一个路径字符串；
      // 文件不存在时返回结构化结果而不是抛出 ENOENT 中断路由。
      try {
        const bytes = Buffer.byteLength(readFileSync(canonical, 'utf8'), 'utf8');
        return { result: { authorized: true, canonicalPath: canonical, bytes } };
      } catch {
        return { result: { authorized: true, canonicalPath: canonical, ok: false, code: 'ENOENT' } };
      }
    },
    requestApproval: async (action, _grant, outcome) => {
      asks.push({ action, outcome, preview: await buildApprovalPreview(action) });
      return approval.choice === 'deny'
        ? { choice: 'deny' as const }
        : { choice: approval.choice, proposalId: 'p-test' };
    },
    validateApproval: (action) => action,
    revalidate: async () => true,
    approvalMemory: createSessionApprovalMemory(),
    trustDirectory: async (action, g) => {
      const paths = action.resources.filter((r) => r.kind === 'path');
      const target = action.toolName === 'move'
        ? paths[paths.length - 1] ?? paths[0]
        : paths[0];
      if (!target) return { ok: false as const, code: 'NO_TARGET', message: 'no target' };
      const added = await trustedDirs.add(dirname(target.value), 'approval-card', { workspaceRoot: g.workspaceRoot });
      if (!added.ok) return { ok: false as const, code: added.error.code, message: added.error.message };
      return { ok: true as const, rollback: async () => { await trustedDirs.remove(dirname(target.value)); } };
    },
    audit: { append: async () => undefined },
  });
  return { base, workspace, scratch, dataDir, trustedDir, externalDir, winDir, homeDir, roots, trustedDirs, normalizer, executor, grant, router, asks, executed };
}

const writeReq = (requestId: string, path: string, content = 'x') => ({
  requestId, toolName: 'write', args: { path, content },
});
const readReq = (requestId: string, path: string) => ({
  requestId, toolName: 'read', args: { path },
});

describe('P0 acceptance (real disk)', () => {
  it('P0-A1: external ordinary file read succeeds with 0 asks and real content bytes', async () => {
    const w = await world();
    const target = join(w.externalDir, 'read-me.txt');
    writeFileSync(target, 'hello-external');
    const out = await w.router.route(readReq('r-read', target), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks).toHaveLength(0);
    expect(out.result).toMatchObject({ canonicalPath: target, bytes: Buffer.byteLength('hello-external') });
    expect(JSON.stringify(out)).not.toContain('OUTSIDE_WORKSPACE');
  });

  it('P0-A9b: external overwrite preview shows old content, approval backs up, backup restores old bytes', async () => {
    const w = await world();
    const target = join(w.externalDir, 'overwrite.txt');
    writeFileSync(target, 'old-content\nline-2');
    const out = await w.router.route(writeReq('r-overwrite', target, 'new-content'), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks).toHaveLength(1);
    const preview = w.asks[0].preview.join('\n');
    expect(preview).toContain('sha256:');
    expect(preview).toContain('old-content');
    expect(readFileSync(target, 'utf8')).toBe('new-content');
    const backupPath = (out.result as { backupPath?: string }).backupPath;
    expect(backupPath).toBeTruthy();
    expect(readFileSync(backupPath!, 'utf8')).toBe('old-content\nline-2');
  });

  it('P0-A9b failure: external overwrite with backup failure leaves target bytes unchanged', async () => {
    const blockerBase = mkdtempSync(join(tmpdir(), 'sparkii-p0-blocker-'));
    const blocked = join(blockerBase, 'backup-blocker');
    writeFileSync(blocked, 'not-a-directory');
    const failing = await world({ choice: 'once' }, { backupDataDir: blocked });
    const target = join(failing.externalDir, 'overwrite-fail.txt');
    writeFileSync(target, 'old-bytes');
    const out = await failing.router.route(writeReq('r-fail', target, 'new-bytes'), 's1');
    expect(out.status).toBe('failed');
    expect(readFileSync(target, 'utf8')).toBe('old-bytes');
  });

  it('P0-A3: external write asks exactly once per attempt and writes after once approval', async () => {
    const w = await world();
    const target = join(w.externalDir, 'a.txt');
    const first = await w.router.route(writeReq('r1', target), 's1');
    expect(first.status).toBe('executed');
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
    expect(readFileSync(target, 'utf8')).toBe('x');
    await w.router.route(writeReq('r2', target), 's1');
    expect(w.asks).toHaveLength(2);
  });

  it('P0-A4: trusted dir 10 writes + 10 reads with 0 ask; removal immediately asks once and does not write', async () => {
    const w = await world({ choice: 'deny' });
    const target = join(w.externalDir, 'ten.txt');
    const added = await w.trustedDirs.add(w.externalDir, 'settings');
    expect(added.ok).toBe(true);
    for (let i = 0; i < 10; i += 1) {
      const out = await w.router.route(writeReq(`t${i}`, target, `v${i}`), 's1');
      expect(out.status).toBe('executed');
    }
    expect(w.asks).toHaveLength(0);
    expect(readFileSync(target, 'utf8')).toBe('v9');
    for (let i = 0; i < 10; i += 1) {
      const out = await w.router.route(readReq(`r${i}`, target), 's1');
      expect(out.status).toBe('executed');
      expect(out.result).toMatchObject({ canonicalPath: target });
    }
    expect(w.asks).toHaveLength(0);
    expect(await w.trustedDirs.remove(w.externalDir)).toEqual({ ok: true });
    const afterRemove = await w.router.route(writeReq('after-remove', target, 'v10'), 's1');
    expect(afterRemove.status).toBe('denied');
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
    expect(readFileSync(target, 'utf8')).toBe('v9');
  });

  it('P0-A5: four high-risk root types ask high-risk on every write, twice, and write only after approval', async () => {
    const w = await world();
    const sshKey = join(w.homeDir, '.ssh', 'id_rsa');
    const bashrc = join(w.homeDir, '.bashrc');
    mkdirSync(dirname(sshKey), { recursive: true });
    const targets = [
      join(w.dataDir, 'probe-a5.txt'),
      join(w.winDir, 'win.ini'),
      sshKey,
      bashrc,
    ];
    for (const [index, target] of targets.entries()) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const before = w.asks.length;
        const content = `ok-${index}-${attempt}`;
        const out = await w.router.route(writeReq(`a5-${index}-${attempt}`, target, content), 's1');
        expect(out.status).toBe('executed');
        expect(w.asks).toHaveLength(before + 1);
        expect(w.asks.at(-1)!.outcome).toMatchObject({
          decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null,
        });
        expect(readFileSync(target, 'utf8')).toBe(content);
      }
    }
    const rejected = await w.trustedDirs.add(w.winDir, 'settings');
    expect(rejected.ok).toBe(false);
  });

  it('P0-A6: dataDir target does not exist before approval; approved write lands; second write asks again', async () => {
    const denied = await world({ choice: 'deny' });
    const deniedTarget = join(denied.dataDir, 'probe.txt');
    const deniedOut = await denied.router.route(writeReq('r-deny', deniedTarget, 'nope'), 's1');
    expect(deniedOut.status).toBe('denied');
    expect(existsSync(deniedTarget)).toBe(false);
    expect(denied.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk' });

    const w = await world();
    const target = join(w.dataDir, 'probe.txt');
    const first = await w.router.route(writeReq('r1', target, 'ok'), 's1');
    expect(first.status).toBe('executed');
    expect(w.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk' });
    expect(readFileSync(target, 'utf8')).toBe('ok');
    await w.router.route(writeReq('r2', target, 'ok2'), 's1');
    expect(w.asks).toHaveLength(2);
  });

  it('P0-A7: hard-link alias and .sparkii are hard denied even inside a trusted dir', async () => {
    const w = await world();
    await w.trustedDirs.add(w.trustedDir, 'settings');
    const target = join(w.trustedDir, 'alias.txt');
    writeFileSync(join(w.trustedDir, 'orig.txt'), 'x');
    linkSync(join(w.trustedDir, 'orig.txt'), target);
    const deniedAlias = await w.router.route(writeReq('r1', target), 's1');
    expect(deniedAlias.status).toBe('denied');
    const deniedReserved = await w.router.route(writeReq('r2', join(w.workspace, '.sparkii', 'a.txt')), 's1');
    expect(deniedReserved.status).toBe('denied');
    expect(w.asks).toHaveLength(0);
  });

  it('P0-A8: another agent workspace write is external with an impact preview and writes', async () => {
    const w = await world();
    const other = join(w.base, 'Documents', 'Sparkii', 'workspaces', 'other-agent', 'proj-a', 'a.txt');
    mkdirSync(dirname(other), { recursive: true });
    const out = await w.router.route(writeReq('r1', other), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks[0].preview.join('\n')).toContain('可能影响其他智能体 other-agent');
    expect(readFileSync(other, 'utf8')).toBe('x');
  });

  it('P0-A17/A19: scratch ordinary file 0 ask; workspace/scratch/trusted credential files ask high-risk', async () => {
    const w = await world();
    const ordinary = join(w.scratch, 'a.txt');
    expect((await w.router.route(writeReq('scratch-ok', ordinary), 's1')).status).toBe('executed');
    expect(w.asks).toHaveLength(0);
    for (const [id, target] of [
      ['ws-env', join(w.workspace, '.env')],
      ['ws-git', join(w.workspace, '.git', 'config')],
      ['ws-idrsa', join(w.workspace, 'id_rsa')],
      ['scratch-env', join(w.scratch, '.env')],
    ] as const) {
      mkdirSync(dirname(target), { recursive: true });
      const out = await w.router.route(writeReq(id, target, 'k=v'), 's1');
      expect(out.status).toBe('executed');
      expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
    }
    // 读侧同样命中高危：工作区 .env 读也 ask high-risk
    const readEnv = await w.router.route(readReq('read-ws-env', join(w.workspace, '.env')), 's1');
    expect(readEnv.status).toBe('executed');
    expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
    await w.trustedDirs.add(w.externalDir, 'settings');
    const out = await w.router.route(writeReq('trusted-env', join(w.externalDir, '.env'), 'k=v'), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
    const dataSettings = await w.router.route(writeReq('data-settings', join(w.dataDir, 'settings.json'), '{}'), 's1');
    expect(dataSettings.status).toBe('executed');
    expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
  });

  it('B3: move trust-dir trusts the destination directory, not the source directory', async () => {
    const w = await world({ choice: 'trust-dir' });
    const source1 = join(w.workspace, 'one.txt');
    writeFileSync(source1, 'one');
    const dest1 = join(w.externalDir, 'one.txt');
    const first = await w.router.route({
      requestId: 'm1', toolName: 'move', args: { from: source1, to: dest1 },
    }, 's1');
    expect(first.status).toBe('executed');
    expect(w.asks).toHaveLength(1);
    expect(w.trustedDirs.paths()).toContain(w.externalDir);
    expect(w.trustedDirs.paths()).not.toContain(w.workspace);
    const source2 = join(w.workspace, 'two.txt');
    writeFileSync(source2, 'two');
    const dest2 = join(w.externalDir, 'two.txt');
    const second = await w.router.route({
      requestId: 'm2', toolName: 'move', args: { from: source2, to: dest2 },
    }, 's1');
    expect(second.status).toBe('executed');
    expect(w.asks).toHaveLength(1);
    expect(readFileSync(dest2, 'utf8')).toBe('two');
  });

  it('B2: rejecting trusted workspace ancestors keeps other-agent writes on external ask with impact preview', async () => {
    const w = await world();
    const other = join(w.base, 'Documents', 'Sparkii', 'workspaces', 'other-agent', 'proj-a', 'a.txt');
    mkdirSync(dirname(other), { recursive: true });
    const ancestor = join(w.base, 'Documents', 'Sparkii', 'workspaces');
    const rejected = await w.trustedDirs.add(ancestor, 'settings', {
      workspaceRoot: other,
      workspaceRoots: [other],
    });
    expect(rejected.ok).toBe(false);
    const out = await w.router.route(writeReq('r-b2', other), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
    expect(w.asks[0].preview.join('\n')).toContain('可能影响其他智能体 other-agent');
    expect(readFileSync(other, 'utf8')).toBe('x');
  });

  it('P0-A18: reading ~/.ssh/id_rsa and dataDir/settings.json asks high-risk but denial returns no content', async () => {
    const deniedWorld = await world({ choice: 'deny' });
    const secret = join(deniedWorld.base, 'home', '.ssh', 'id_rsa');
    mkdirSync(dirname(secret), { recursive: true });
    writeFileSync(secret, 'PRIVATE');
    const denied = await deniedWorld.router.route(readReq('r0', secret), 's1');
    expect(denied.status).toBe('denied');
    expect(deniedWorld.executed).toHaveLength(0);
    expect(deniedWorld.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });

    const w = await world();
    const idRsa = join(w.base, 'home', '.ssh', 'id_rsa');
    mkdirSync(dirname(idRsa), { recursive: true });
    writeFileSync(idRsa, 'PRIVATE');
    writeFileSync(join(w.dataDir, 'settings.json'), '{}');
    expect((await w.router.route(readReq('r1', idRsa), 's1')).status).toBe('executed');
    expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
    expect((await w.router.route(readReq('r2', join(w.dataDir, 'settings.json')), 's1')).status).toBe('executed');
    expect(w.asks).toHaveLength(2);
  });
});
