/**
 * PR-2 的硬验收（plan §4.5 / §7.1-1..11）：命令层的顺序、提交点、回滚、审计、幂等、单飞、
 * 崩溃窗口。这些断言必须在**坏的实现**上会红：
 *  - 少了回滚 → 第 3/4 条红（rollback 一次都没被调）；
 *  - 判定分散（第二次 validateTarget）→ 第 1 条红（resolveTarget 调用次数 = 1）；
 *  - 失败写两条/不写 `context.blocked` → 审计计数断言红；
 *  - 崩溃目录自动删 → 第 5 条红（`existsSync` 还是 true）。
 */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALREADY_IMPORTING,
  IMPORT_INFLIGHT_FILE,
  createBidImportCommand,
  findOrphanImportWorkspaces,
  type BidImportHost,
  type BidImportRequest,
} from '../electron/main/bid-import.js';

const TARGET = 'demo-tender-001';
const OWNER = 'desktop:tester';

interface FakeHostOptions {
  existing?: { sessionId: string; projectId?: string; workspacePath?: string } | null;
  resolve?: { ok: true; target: Record<string, unknown> } | { ok: false; error: { code: string; message: string; requestId?: string } };
  attachments?: { ok: true; files: unknown[] } | { ok: false; error: { code: string; message: string; requestId?: string } };
  create?: 'ok' | 'workspace-failed';
  commit?: 'ok' | 'throw' | { ok: false; error: { code: string; message: string } };
  residue?: string[];
  notifyThrows?: boolean;
  rollbackResidue?: string[];
  /** 让第一次 `resolveTarget` 卡住，用来验证并发第二条的行为（测试末尾 `release()`）。 */
  hold?: boolean;
}

/** 一个「记录顺序」的 fake host：所有副作用都进 calls，断言就看这个数组。 */
function fakeHost(options: FakeHostOptions = {}) {
  const calls: string[] = [];
  const audit: Array<{ event: string; action: string; targetTenderId: string }> = [];
  const finishCalls: Array<{ sessionId: string; outcome: 'committed' | 'failed' }> = [];
  const workspacePath = join(tmpdir(), 'sparkii-import-unit', 'glow-fox-k7m');
  let releaseGate: () => void = () => {};
  const gate = options.hold ? new Promise<void>((resolve) => { releaseGate = resolve; }) : Promise.resolve();

  const host: BidImportHost = {
    resolveTarget: vi.fn(async (input) => {
      calls.push('resolveTarget');
      if (options.resolve) return options.resolve;
      await gate;
      return { ok: true as const, target: { id: input.targetTenderId, privacy: 'team', title: '团队商机' } };
    }),
    loadAttachments: vi.fn(async () => {
      calls.push('loadAttachments');
      return options.attachments ?? { ok: true as const, files: [] };
    }),
    findExisting: vi.fn(async () => {
      calls.push('findExisting');
      return options.existing ?? null;
    }),
    openExisting: vi.fn(() => { calls.push('openExisting'); }),
    createSession: vi.fn(async () => {
      calls.push('createSession');
      if (options.create === 'workspace-failed') {
        return {
          ok: false as const,
          error: { code: 'WORKSPACE_FAILED', message: 'admission denied' },
          partial: { sessionId: 'sess-1', workspacePath, autoAllocated: true },
        };
      }
      return {
        ok: true as const,
        sessionId: 'sess-1',
        workspacePath,
        autoAllocated: true,
        contextDir: '.sparkii-attachments/context-1',
        handoff: {
          sparkiiHandoff: 1 as const,
          createdAt: 1,
          promptContext: { targetTenderId: TARGET, tender: { id: TARGET, privacy: 'team' } },
          files: [],
        },
      };
    }),
    commit: vi.fn(async () => {
      calls.push('commit');
      if (options.commit === 'throw') throw new Error('writeProject failed');
      if (options.commit && options.commit !== 'ok') return options.commit;
      return { ok: true as const, projectId: 'bid-1', importedMaterials: 2, residue: options.residue ?? [] };
    }),
    rollback: vi.fn(async () => {
      calls.push('rollback');
      return options.rollbackResidue ?? [];
    }),
    auditContext: vi.fn(async (input) => {
      audit.push({ event: input.event, action: input.action, targetTenderId: input.targetTenderId });
    }),
    notifyOpened: vi.fn(() => {
      calls.push('notifyOpened');
      if (options.notifyThrows) throw new Error('renderer gone');
    }),
    clearInflight: vi.fn(async () => { calls.push('clearInflight'); }),
    finishImport: vi.fn((input: { sessionId: string; outcome: 'committed' | 'failed' }) => {
      finishCalls.push(input);
    }),
  };
  return { host, calls, audit, finishCalls, workspacePath, release: () => releaseGate() };
}

const request = (overrides: Partial<BidImportRequest> = {}): BidImportRequest => ({
  agentId: 'bid-writing',
  targetTenderId: TARGET,
  source: 'renderer',
  owner: OWNER,
  ...overrides,
});

describe('PR-2 command: the happy path is one pass, one commit, one navigation', () => {
  it('runs GET → attachments → createSession → commit → return, with exactly one verification and one context.opened', async () => {
    const { host, calls, audit } = fakeHost();
    const command = createBidImportCommand(host);
    const result = await command.importTender(request());

    expect(result).toMatchObject({
      ok: true, projectId: 'bid-1', sessionId: 'sess-1', importedMaterials: 2, reused: false,
    });
    // 顺序就是契约：判定一次 → 附件（0..n）→ 建会话 → 提交点 → 结果。
    expect(calls).toEqual([
      'findExisting', 'resolveTarget', 'loadAttachments', 'createSession', 'commit', 'clearInflight', 'notifyOpened',
    ]);
    // 没有第二次复核（今天是 3 次 teamTarget / 3 次 /v1/me）。
    expect(host.resolveTarget).toHaveBeenCalledTimes(1);
    expect(host.loadAttachments).toHaveBeenCalledTimes(1);
    expect(host.createSession).toHaveBeenCalledTimes(1);
    expect(host.commit).toHaveBeenCalledTimes(1);
    // 导航只在提交点之后发一次。
    expect(host.notifyOpened).toHaveBeenCalledWith('bid-writing', 'sess-1');
    // 审计：成功正好一条 context.opened，action/targetTenderId 与今天一致。
    expect(audit).toEqual([{ event: 'context.opened', action: 'bid.create_project', targetTenderId: TARGET }]);
  });

  it('zero attachments contract: loadAttachments ok:true files:[] still creates the project and commits', async () => {
    // 否定式回归：若把“零附件”当失败，这条会在 createSession/commit 之前就返回 ATTACHMENT_FAILED → 红。
    const { host, calls, audit } = fakeHost({ attachments: { ok: true, files: [] } });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({ ok: true, projectId: 'bid-1', sessionId: 'sess-1', reused: false });
    expect(calls).toEqual([
      'findExisting', 'resolveTarget', 'loadAttachments', 'createSession', 'commit', 'clearInflight', 'notifyOpened',
    ]);
    expect(host.createSession).toHaveBeenCalledTimes(1);
    expect(host.commit).toHaveBeenCalledTimes(1);
    expect(audit).toEqual([{ event: 'context.opened', action: 'bid.create_project', targetTenderId: TARGET }]);
  });

  it('notifies finishImport committed only after success, and failed on commit/notify failures', async () => {
    const ok = fakeHost();
    await createBidImportCommand(ok.host).importTender(request());
    expect(ok.finishCalls).toEqual([{ sessionId: 'sess-1', outcome: 'committed' }]);

    const commitFail = fakeHost({ commit: { ok: false, error: { code: 'PROJECT_COMMIT_FAILED', message: 'x' } } });
    await createBidImportCommand(commitFail.host).importTender(request());
    expect(commitFail.finishCalls).toEqual([{ sessionId: 'sess-1', outcome: 'failed' }]);

    const notifyFail = fakeHost({ notifyThrows: true });
    const notifyResult = await createBidImportCommand(notifyFail.host).importTender(request());
    expect(notifyResult).toMatchObject({ ok: false, code: 'OPEN_FAILED' });
    expect(notifyFail.finishCalls).toEqual([{ sessionId: 'sess-1', outcome: 'failed' }]);
  });

  it('carries the post-commit residue (workspaceDelete failed) instead of swallowing it', async () => {
    const { host } = fakeHost({ residue: ['.sparkii-attachments/context-1'] });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({ ok: true, residue: ['.sparkii-attachments/context-1'] });
  });
});

describe('PR-2 command: the platform verdict maps to the documented codes', () => {
  const cases: Array<[string, string, boolean]> = [
    ['TARGET_DENIED', 'TARGET_DENIED', false],
    ['TARGET_CHANGED', 'TARGET_DENIED', false],
    ['TARGET_UNKNOWN', 'TARGET_UNKNOWN', false],
    ['ROLE_DENIED', 'ROLE_DENIED', false],
    ['PLATFORM_SESSION_EXPIRED', 'PLATFORM_EXPIRED', false],
    ['CONNECTOR_IO', 'PLATFORM_OFFLINE', true],
  ];
  for (const [platformCode, expected, retryable] of cases) {
    it(`maps ${platformCode} to ${expected} and writes exactly one context.blocked`, async () => {
      const { host, calls, audit } = fakeHost({ resolve: { ok: false, error: { code: platformCode, message: 'x' } } });
      const result = await createBidImportCommand(host).importTender(request());
      expect(result).toMatchObject({ ok: false, code: expected, retryable });
      // 被拒绝的商机绝不能被并进 TARGET_UNKNOWN（这一条在坏实现上会红）。
      if (platformCode === 'TARGET_DENIED') expect((result as { code: string }).code).not.toBe('TARGET_UNKNOWN');
      expect(calls).toEqual(['findExisting', 'resolveTarget']);
      expect(audit).toEqual([{ event: 'context.blocked', action: 'bid.create_project', targetTenderId: TARGET }]);
    });
  }

  it('propagates the platform requestId from resolveTarget into the failed result', async () => {
    const { host, calls, audit } = fakeHost({
      resolve: { ok: false, error: { code: 'PLATFORM_SESSION_EXPIRED', message: 'x', requestId: 'req-target-401' } },
    });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({ ok: false, code: 'PLATFORM_EXPIRED', requestId: 'req-target-401' });
    expect(calls).toEqual(['findExisting', 'resolveTarget']);
    expect(host.loadAttachments).not.toHaveBeenCalled();
    expect(audit).toEqual([{ event: 'context.blocked', action: 'bid.create_project', targetTenderId: TARGET }]);
  });

  it('does not create a session when the attachments cannot be read', async () => {
    const { host, calls, audit } = fakeHost({
      attachments: { ok: false, error: { code: 'CONTEXT_FILES_DENIED', message: 'x' } },
    });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({ ok: false, code: 'ATTACHMENT_FAILED' });
    expect(calls).toEqual(['findExisting', 'resolveTarget', 'loadAttachments']);
    expect(audit.filter((entry) => entry.event === 'context.blocked')).toHaveLength(1);
  });

  it.each([
    ['ATTACHMENT_TOO_LARGE', '附件合计超过 16 MB，项目没有建成。'],
    ['ATTACHMENT_UNREADABLE', '商机附件回包无法读取，项目没有建成。'],
    ['ATTACHMENT_METADATA_INVALID', '商机附件信息不合法，项目没有建成。'],
    ['ATTACHMENT_DOWNLOAD_FAILED', '商机附件下载失败，项目没有建成。'],
  ] as const)('keeps the attachment failure reason %s, its honest copy and the platform requestId', async (code, message) => {
    const { host, calls, audit } = fakeHost({
      attachments: { ok: false, error: { code, message, requestId: 'req-attach-123' } },
    });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({ ok: false, code, message, requestId: 'req-attach-123' });
    expect(calls).toEqual(['findExisting', 'resolveTarget', 'loadAttachments']);
    expect(host.createSession).not.toHaveBeenCalled();
    expect(host.commit).not.toHaveBeenCalled();
    expect(audit.filter((entry) => entry.event === 'context.blocked')).toHaveLength(1);
  });

  it('does not invent a requestId for local attachment metadata validation failures', async () => {
    const { host } = fakeHost({
      attachments: { ok: false, error: { code: 'ATTACHMENT_METADATA_INVALID', message: 'team attachment metadata is invalid' } },
    });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({ ok: false, code: 'ATTACHMENT_METADATA_INVALID' });
    expect((result as { requestId?: string }).requestId).toBeUndefined();
  });
});

describe('PR-2 command: a pre-commit failure rolls everything back (zero residue)', () => {
  it('rolls back when project.json (the commit point) cannot be written', async () => {
    const { host, calls, audit } = fakeHost({ commit: 'throw' });
    const result = await createBidImportCommand(host).importTender(request());

    expect(result).toMatchObject({ ok: false, code: 'PROJECT_COMMIT_FAILED' });
    // 回滚真的发生，且收到的是**本次**会话/工作区/交接目录（不是别的东西）。
    expect(host.rollback).toHaveBeenCalledTimes(1);
    expect(host.rollback).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      workspacePath: expect.any(String),
      autoAllocated: true,
      contextDir: '.sparkii-attachments/context-1',
    });
    // 残留为空 → 不出现 residue 字段（§7.1-3）。
    expect((result as { residue?: string[] }).residue ?? []).toEqual([]);
    // 没有导航（用户还留在雷达），失败正好一条 context.blocked。
    expect(host.notifyOpened).not.toHaveBeenCalled();
    expect(audit).toEqual([{ event: 'context.blocked', action: 'bid.create_project', targetTenderId: TARGET }]);
    // 崩溃标记也清掉了（成功/失败都删）。
    expect(calls).toContain('clearInflight');
  });

  it('rolls back when initializeSessionAdmission fails (the old bare return)', async () => {
    const { host, audit } = fakeHost({ create: 'workspace-failed' });
    const result = await createBidImportCommand(host).importTender(request());

    expect(result).toMatchObject({ ok: false, code: 'WORKSPACE_FAILED' });
    // 裸 return 的坏实现上 rollback 一次都不会被调 → 这条会红。
    expect(host.rollback).toHaveBeenCalledTimes(1);
    expect(host.rollback).toHaveBeenCalledWith({
      sessionId: 'sess-1', workspacePath: expect.any(String), autoAllocated: true,
    });
    expect(host.commit).not.toHaveBeenCalled();
    expect(host.notifyOpened).not.toHaveBeenCalled();
    expect(audit.filter((entry) => entry.event === 'context.blocked')).toHaveLength(1);
  });

  it('surfaces whatever the rollback could not clean, without hiding the failure', async () => {
    const { host } = fakeHost({ commit: 'throw', rollbackResidue: ['pi-session:sess-1'] });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({ ok: false, code: 'PROJECT_COMMIT_FAILED', residue: ['pi-session:sess-1'] });
  });

  it('reports OPEN_FAILED (never "not created") when the committed project cannot be opened', async () => {
    const { host, audit } = fakeHost({ notifyThrows: true });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({ ok: false, code: 'OPEN_FAILED' });
    // 失败仍然只写一条 context.blocked。
    expect(audit.filter((entry) => entry.event === 'context.blocked')).toHaveLength(1);
    expect(audit.filter((entry) => entry.event === 'context.opened')).toHaveLength(0);
    // 提交点之后再失败：不许回滚已建好的项目。
    expect(host.rollback).not.toHaveBeenCalled();
  });
});

describe('PR-2 command: idempotency and single flight', () => {
  it('reuses the project already on disk and builds nothing', async () => {
    const { host, calls, audit } = fakeHost({
      existing: { sessionId: 'sess-old', projectId: 'bid-old', workspacePath: '/tmp/old' },
    });
    const result = await createBidImportCommand(host).importTender(request());
    expect(result).toMatchObject({
      ok: true, reused: true, sessionId: 'sess-old', projectId: 'bid-old', workspacePath: '/tmp/old', importedMaterials: 0,
    });
    expect(calls).toEqual(['findExisting', 'openExisting']);
    expect(host.resolveTarget).not.toHaveBeenCalled();
    expect(host.loadAttachments).not.toHaveBeenCalled();
    expect(host.createSession).not.toHaveBeenCalled();
    expect(audit).toEqual([{ event: 'context.opened', action: 'bid.create_project', targetTenderId: TARGET }]);
  });

  /**
   * F4 的「新建一份」（PR-4 的 supersede）：用户已经确认要另起一份，命令必须真的建第二份。
   * 坏实现（跳过 force）会在第一条断言就红：它会把旧那份 openExisting 一下、reused:true 回来。
   */
  it('force builds a second project instead of reusing the one on disk', async () => {
    const { host, calls, audit } = fakeHost({
      existing: { sessionId: 'sess-old', projectId: 'bid-old', workspacePath: '/tmp/old' },
    });
    const result = await createBidImportCommand(host).importTender(request({ force: true }));
    expect(result).toMatchObject({ ok: true, reused: false, sessionId: 'sess-1', importedMaterials: 2 });
    // 完全不看盘上判重；建会话 + 提交点各一次，导航一次。
    expect(host.findExisting).not.toHaveBeenCalled();
    expect(host.openExisting).not.toHaveBeenCalled();
    expect(calls).toEqual(['resolveTarget', 'loadAttachments', 'createSession', 'commit', 'clearInflight', 'notifyOpened']);
    // 审计仍与今天完全一致（事件名 / action / targetTenderId 不动）。
    expect(audit).toEqual([{ event: 'context.opened', action: 'bid.create_project', targetTenderId: TARGET }]);
  });

  it('answers the concurrent second call with ALREADY_IMPORTING and does not verify twice', async () => {
    const { host, release } = fakeHost({ hold: true });
    const command = createBidImportCommand(host);
    const first = command.importTender(request());
    // 全局 1 把 + 按商机 1 把：第二条立刻回来，不排队等平台。
    const second = await command.importTender(request());
    expect(second).toMatchObject({ ok: false, code: ALREADY_IMPORTING });
    // 另一条商机也拿不到并发的第二把。
    const other = await command.importTender(request({ targetTenderId: 'other-tender' }));
    expect(other).toMatchObject({ ok: false, code: ALREADY_IMPORTING });
    release();
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(host.resolveTarget).toHaveBeenCalledTimes(1);
    expect(host.createSession).toHaveBeenCalledTimes(1);
  });

  it('rejects an unsafe or empty tender id without touching the platform', async () => {
    const { host, calls } = fakeHost();
    const result = await createBidImportCommand(host).importTender(request({ targetTenderId: '../evil' }));
    expect(result).toMatchObject({ ok: false, code: 'TARGET_UNKNOWN' });
    expect(calls).toEqual([]);
  });
});

describe('PR-2 crash window: the startup scan lists orphans and never deletes them', () => {
  it('lists a crashed workspace (no project.json, no session row) and keeps it on disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sparkii-orphans-'));
    try {
      const agentRoot = join(root, 'bid-writing');
      const crashed = join(agentRoot, 'glow-fox-k7m');
      const alive = join(agentRoot, 'warm-heron-p4q');
      const manual = join(agentRoot, 'quiet-lark-r7t');
      mkdirSync(crashed, { recursive: true });
      mkdirSync(alive, { recursive: true });
      mkdirSync(manual, { recursive: true });
      // 崩溃现场：分配了工作区 + 写了标记，但没跑回滚、没有 project.json、没有会话行。
      writeFileSync(join(crashed, IMPORT_INFLIGHT_FILE), JSON.stringify({ targetTenderId: TARGET, startedAt: 1 }));
      // 活工作区：有 project.json。
      writeFileSync(join(alive, 'project.json'), '{"id":"bid-1"}');
      // 用户手建的空目录：没有 project.json，但会话表里有它的行。
      const orphans = findOrphanImportWorkspaces({
        workspacesRoot: agentRoot,
        sessionWorkspacePaths: [manual],
      });
      expect(orphans.map((entry) => entry.workspacePath)).toEqual([crashed]);
      expect(orphans[0].inflight).toBe(true);
      // **没有自动删**：目录与标记都还在，等人处理。
      expect(existsSync(crashed)).toBe(true);
      expect(existsSync(join(crashed, IMPORT_INFLIGHT_FILE))).toBe(true);
      expect(existsSync(manual)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns nothing when the agent has no workspaces yet', () => {
    expect(findOrphanImportWorkspaces({ workspacesRoot: join(tmpdir(), 'sparkii-does-not-exist'), sessionWorkspacePaths: [] }))
      .toEqual([]);
  });
});
