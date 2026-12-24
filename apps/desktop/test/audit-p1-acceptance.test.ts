import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ApprovalGate, AuditStore, TaskGrantRegistry, evaluatePolicy,
  type PolicyOutcome, type ProtectedRoot, type SecurityAction, type WorkspacePathProbe,
} from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';
import { createActionNormalizer, DEFAULT_TOOL_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createWorkspaceFileService } from '../electron/main/security/workspace-file-service.js';

const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
function probe(): WorkspacePathProbe {
  return {
    inspect: async (target) => ({
      displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
      nearestExistingAncestor: target, isDirectory: existsSync(target) && !target.endsWith('.txt'),
      isReparsePoint: false, exists: existsSync(target),
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root); const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (a, b) => key(a) === key(b),
  };
}

async function world(choice: 'once' | 'deny' = 'once') {
  const base = mkdtempSync(join(tmpdir(), 'p1-audit-'));
  const workspace = join(base, 'ws');
  const scratch = join(base, 'data', 'tasks', 't1', 'scratch');
  const outside = join(base, 'outside');
  for (const dir of [workspace, scratch, outside]) {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dir, { recursive: true });
  }
  const roots: ProtectedRoot[] = [
    { path: join(base, 'data'), policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
  ];
  const pathProbe = probe();
  const audit = new AuditStore(join(base, 'audit.db'));
  const normalizer = createActionNormalizer({ descriptors: DEFAULT_TOOL_DESCRIPTORS, protectedRoots: roots, probe: pathProbe });
  const grant = {
    taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
    unattended: false, planMode: 'execute' as const, permissionMode: 'ask' as const,
    workspaceRoot: workspace, workspaceIdentity: `object:${key(workspace)}`, inputRoots: [],
    scratchRoot: scratch, networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60_000,
  };
  const registry = new TaskGrantRegistry();
  const lifecycle = new TaskLifecycle(registry);
  await lifecycle.start(async () => grant, () => {}, undefined, 's1');
  const gate = new ApprovalGate({
    policy: { requireApproval: [], timeoutMs: 300_000, highRiskDoubleConfirm: true },
    rbac: new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]),
    audit,
  });
  const executed: SecurityAction[] = [];
  const router = createRuntimeActionRouter({
    allowShellExecution: true, lifecycle, normalizer,
    profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
    platformReady: () => true,
    execute: async (action) => {
      executed.push(action);
      if (action.toolName === 'write' || action.toolName === 'edit') {
        const params = action.payload as { path: string; content?: string };
        writeFileSync(params.path, params.content ?? 'x');
      }
      return { result: { ok: true } };
    },
    requestApproval: async (action, _grant, outcome) => {
      const p = await gate.submit({
        requestId: action.id, toolName: action.toolName, targetSystem: `platform:${action.capability}`,
        summary: action.reason, payload: action.payload, risk: outcome.risk ?? action.risk,
        executionMode: 'caller', auditMode: 'engine-action',
      }, { profileId: action.profileId, sessionId: action.sessionId, actor: 'u1' });
      if (choice === 'deny') return { choice: 'deny' as const };
      await gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true);
      return { choice: 'once' as const, proposalId: p.id };
    },
    validateApproval: (action) => action,
    revalidate: async () => true,
    approvalMemory: createSessionApprovalMemory(),
    audit,
  });
  return { base, workspace, outside, audit, gate, router, executed };
}

describe('P1 audit acceptance', () => {
  it('P1-A1: 10 workspace writes add 0 audit rows and payloads never contain content', async () => {
    const w = await world();
    for (let i = 0; i < 10; i += 1) {
      const out = await w.router.route({
        requestId: `w${i}`, toolName: 'write',
        args: { path: join(w.workspace, `f${i}.txt`), content: `BODY_SECRET_${i}` },
      }, 's1');
      expect(out.status).toBe('executed');
    }
    expect(await w.audit.query({})).toHaveLength(0);
    const denied = await w.router.route({
      requestId: 'w-escape', toolName: 'write',
      args: { path: join(w.workspace, '.sparkii', 'x.txt'), content: 'BODY_SECRET_NO' },
    }, 's1');
    expect(denied.status).toBe('denied');
    const rows = await w.audit.query({ action: 'action.denied' });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('BODY_SECRET');
    w.audit.close();
  });

  it('P1-A1b: workspaceFile success adds 0 rows, denial adds 1 failed row', async () => {
    const w = await world();
    const rec = { id: 's1', profileId: 'general', workspacePath: w.workspace };
    const service = createWorkspaceFileService({
      chatSessions: { get: (id: string) => (id === 's1' ? rec : undefined) } as never,
      audit: w.audit,
      security: { pathProbe: probe(), protectedRoots: [] } as never,
      subjectUserId: 'u1',
    });
    for (let i = 0; i < 10; i += 1) {
      expect((await service.execute('write', { sessionId: 's1', path: `a${i}.txt`, content: 'x' })).ok).toBe(true);
      expect((await service.execute('read', { sessionId: 's1', path: `a${i}.txt` })).ok).toBe(true);
    }
    expect(await w.audit.query({})).toHaveLength(0);
    const denied = await service.execute('read', { sessionId: 's1', path: '../outside/secret.txt' });
    expect(denied.ok).toBe(false);
    const rows = await w.audit.query({ action: 'workspace-file.read' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: 'failed', risk: 'read', scope: 'workspace' });
    w.audit.close();
  });

  it('P1-A2: approved external write has exactly action.ask + action.approved and no proposal/executed', async () => {
    const w = await world('once');
    const out = await w.router.route({
      requestId: 'ext-ok', toolName: 'write',
      args: { path: join(w.outside, 'a.txt'), content: 'EXT_BODY_SECRET' },
    }, 's1');
    expect(out.status).toBe('executed');
    const rows = await w.audit.query({});
    // AuditStore.query 固定 ORDER BY ts DESC, id DESC；同毫秒下按随机 UUID 倒序，不能断言数组顺序。
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.action).sort()).toEqual(['action.approved', 'action.ask']);
    expect(rows.every((r) => r.scope === 'external' && r.risk === 'write')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('EXT_BODY_SECRET');
    expect(JSON.stringify(rows)).not.toContain('proposal.');
    w.audit.close();
  });

  it('P1-A2 denied: external write has action.ask + action.denied only', async () => {
    const w = await world('deny');
    const out = await w.router.route({
      requestId: 'ext-deny', toolName: 'write',
      args: { path: join(w.outside, 'a.txt'), content: 'EXT_BODY_SECRET' },
    }, 's1');
    expect(out.status).toBe('denied');
    const rows = await w.audit.query({});
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.action).sort()).toEqual(['action.ask', 'action.denied']);
    expect(rows.find((r) => r.action === 'action.denied')).toMatchObject({ decision: 'denied', risk: 'write', scope: 'external' });
    w.audit.close();
  });

  it('P1-A8: business proposal keeps metadata-only proposal.* and never writes action.*', async () => {
    const w = await world();
    const p = await w.gate.submit({
      requestId: 'biz-1', toolName: 'report.export', targetSystem: 'report',
      summary: '导出', payload: { title: 'SECRET_TITLE', content: 'TOP_SECRET_BODY' },
      risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
    }, { profileId: 'contract-review', sessionId: 's1', actor: 'u1' });
    await w.gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true);
    const rows = await w.audit.query({});
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.action).sort()).toEqual(['proposal.approved', 'proposal.created']);
    expect(rows.some((r) => r.action.startsWith('action.'))).toBe(false);
    expect(JSON.stringify(rows)).not.toContain('SECRET');
    w.audit.close();
  });
});
