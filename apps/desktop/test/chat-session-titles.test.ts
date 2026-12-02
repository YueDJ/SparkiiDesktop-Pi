import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  createProjectTitleResolver,
  type ChatSessionTitleRow,
  type FencedReadResult,
} from '../electron/main/chat-session-titles.js';

interface Harness {
  rows: ChatSessionTitleRow[];
  reads: string[];
  readCount: () => number;
  maxInFlight: () => number;
  resolver: ReturnType<typeof createProjectTitleResolver>;
}

/**
 * 20 sessions over 10 workspaces — the shape the real list has (several chat
 * sessions per project), with one workspace refusing to answer like a denied
 * fenced read does.
 */
function harness(options?: {
  latencyMs?: number;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'sparkii-titles-'));
  const latency = options?.latencyMs ?? 0;
  const rows: ChatSessionTitleRow[] = [];
  for (let index = 0; index < 20; index += 1) {
    const workspace = join(root, `ws-${index % 10}`);
    rows.push({ id: `session-${index}`, workspacePath: workspace });
  }
  for (let workspace = 0; workspace < 10; workspace += 1) {
    const dir = join(root, `ws-${workspace}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: `项目 ws-${workspace}` }), 'utf8');
  }

  const reads: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const resolver = createProjectTitleResolver({
    readProjectFile: async (sessionId): Promise<FencedReadResult> => {
      reads.push(sessionId);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency));
        // 真的读盘：mtime 失效那条用例靠它验证「改文件就能拿到新值」。
        const path = rows.find((row) => row.id === sessionId)?.workspacePath ?? '';
        try {
          return { ok: true, content: readFileSync(join(path, 'project.json'), 'utf8') };
        } catch {
          return { ok: false } as FencedReadResult;
        }
      } finally {
        inFlight -= 1;
      }
    },
  });

  return { rows, reads, readCount: () => reads.length, maxInFlight: () => peak, resolver };
}

describe('createProjectTitleResolver', () => {
  it('reads project.json once per workspace, not once per session', async () => {
    const test = harness();
    await test.resolver.apply(test.rows);

    expect(test.readCount()).toBe(10);
    expect(new Set(test.reads).size).toBe(10);
    expect(new Set(test.rows.map((row) => row.title)).size).toBe(10);
    // Every session of a workspace gets that workspace's title.
    const byWorkspace = new Map(test.rows.map((row) => [row.workspacePath, row.title]));
    for (const row of test.rows) expect(row.title).toBe(byWorkspace.get(row.workspacePath));
  });

  it('reuses cached titles while project.json is untouched (no second read)', async () => {
    const test = harness();
    await test.resolver.apply(test.rows);
    expect(test.readCount()).toBe(10);

    const again = harnessRows(test.rows);
    await test.resolver.apply(again);

    expect(test.readCount()).toBe(10);
    expect(again.every((row) => typeof row.title === 'string')).toBe(true);
  });

  it('keeps a warm 20-session / 10-workspace list well under 300ms', async () => {
    const test = harness();
    await test.resolver.apply(test.rows);

    const warm = harnessRows(test.rows);
    const started = Date.now();
    await test.resolver.apply(warm);
    const elapsed = Date.now() - started;

    expect(warm.every((row) => typeof row.title === 'string')).toBe(true);
    expect(elapsed).toBeLessThan(300);
  });

  it('bounds fenced reads to 4 at a time on a cold scan', async () => {
    const test = harness({ latencyMs: 5 });
    await test.resolver.apply(test.rows);

    expect(test.readCount()).toBe(10);
    expect(test.maxInFlight()).toBeLessThanOrEqual(4);
    expect(test.maxInFlight()).toBeGreaterThan(1);
  });

  it('coalesces concurrent scans of the same workspaces', async () => {
    const test = harness({ latencyMs: 5 });
    const [first, second] = [harnessRows(test.rows), harnessRows(test.rows)];

    await Promise.all([test.resolver.apply(first), test.resolver.apply(second)]);

    expect(test.readCount()).toBeLessThanOrEqual(10);
    expect(first.every((row) => typeof row.title === 'string')).toBe(true);
    expect(second.every((row) => typeof row.title === 'string')).toBe(true);
  });

  it('re-reads after project.json changes (mtime invalidation)', async () => {
    const test = harness();
    await test.resolver.apply(test.rows);
    expect(test.rows[0].title).toBe('项目 ws-0');

    const workspace = String(test.rows[0].workspacePath);
    const file = join(workspace, 'project.json');
    writeFileSync(file, JSON.stringify({ name: '新名字' }), 'utf8');
    utimesSync(file, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));

    const changed = harnessRows(test.rows);
    await test.resolver.apply(changed);

    expect(test.readCount()).toBe(11);
    expect(changed[0].title).toBe('新名字');
    // Only the edited workspace is re-read.
    expect(changed.find((row) => row.workspacePath !== workspace)?.title).toBe('项目 ws-1');
  });

  it('treats a missing project.json as an empty title and caches that too', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-titles-missing-'));
    const readProjectFile = vi.fn(async (): Promise<FencedReadResult> => ({ ok: false }));
    const resolver = createProjectTitleResolver({ readProjectFile });
    const rows: ChatSessionTitleRow[] = [
      { id: 'a', workspacePath: join(root, 'no-project') },
      { id: 'b', workspacePath: join(root, 'no-project') },
    ];

    await resolver.apply(rows);
    expect(rows.some((row) => row.title)).toBe(false);
    expect(readProjectFile).toHaveBeenCalledTimes(1);

    await resolver.apply([{ id: 'c', workspacePath: join(root, 'no-project') }]);
    expect(readProjectFile).toHaveBeenCalledTimes(1);
  });

  it('keeps the original title when project.json is malformed or already titled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-titles-bad-'));
    const readProjectFile = vi.fn(async (): Promise<FencedReadResult> => ({ ok: true, content: '{not json' }));
    const resolver = createProjectTitleResolver({ readProjectFile });

    const rows: ChatSessionTitleRow[] = [
      { id: 'bad', workspacePath: join(root, 'ws-bad') },
      { id: 'titled', title: '已有标题', workspacePath: join(root, 'ws-titled') },
    ];
    await resolver.apply(rows);

    expect(rows[0].title).toBeUndefined();
    expect(rows[1].title).toBe('已有标题');
    expect(readProjectFile).toHaveBeenCalledTimes(1);
    expect(readProjectFile).toHaveBeenCalledWith('bad');
  });

  it('never reads for rows without a workspace', async () => {
    const readProjectFile = vi.fn(async (): Promise<FencedReadResult> => ({ ok: true, content: '{"name":"x"}' }));
    const resolver = createProjectTitleResolver({ readProjectFile });

    const rows: ChatSessionTitleRow[] = [{ id: 'nowhere' }, { id: 'blank', workspacePath: '   ' }];
    await resolver.apply(rows);

    expect(readProjectFile).not.toHaveBeenCalled();
    expect(rows.every((row) => row.title === undefined)).toBe(true);
  });
});

/**
 * 诊断用例（只在 win32 跑，会打印数字）：用**真实的**平台探测器 + 真实 Workspace
 * Admission 量一次 fenced read 的代价，再把它代进 20 会话 / 10 工作区的旧写法与新写法。
 * 数字写进 docs/superpowers/reports/2026-12-03-session-list-perf.md。
 */
/** Fresh copies of the same rows, so a second scan cannot see the first writes. */
function harnessRows(rows: ChatSessionTitleRow[]): ChatSessionTitleRow[] {
  return rows.map((row) => ({ id: row.id, workspacePath: row.workspacePath }));
}

describe.skipIf(process.platform !== 'win32')('fenced project.json read cost (diagnostic)', () => {
  it('measures one admission, then replays 20 sessions over 10 workspaces', async () => {
    const { createWindowsPathProbe, windowsProtectedRoots } = await import('../electron/main/security/windows-platform.js');
    const { createWorkspaceFileService } = await import('../electron/main/security/workspace-file-service.js');

    // 工作区放在仓库的 .sparkii-data/ 下：和生产一样不在 AppData 闭包根内，且已被 git 忽略。
    const scratch = join(process.cwd(), '.sparkii-data');
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, 'fence-'));
    const records = new Map<string, { id: string; profileId: string; workspacePath: string }>();
    const rows: ChatSessionTitleRow[] = [];
    for (let index = 0; index < 20; index += 1) {
      const workspace = join(root, `ws-${index % 10}`);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, 'project.json'), JSON.stringify({ name: `标书 ${index % 10}` }), 'utf8');
      const id = `session-${index}`;
      rows.push({ id, workspacePath: workspace });
      records.set(id, { id, profileId: 'bid-writing', workspacePath: workspace });
    }

    const options = {
      home: process.env.USERPROFILE ?? 'C:/Users/YDJ',
      windowsDir: process.env.SystemRoot ?? 'C:/Windows',
      programFiles: process.env.ProgramFiles ?? 'C:/Program Files',
      programFilesX86: process.env['ProgramFiles(x86)'],
      programData: process.env.ProgramData ?? 'C:/ProgramData',
      appData: process.env.APPDATA ?? join(root, 'appdata'),
      localAppData: process.env.LOCALAPPDATA ?? join(root, 'localappdata'),
      dataDir: join(root, 'data'),
      volumes: [process.env.SystemDrive ? `${process.env.SystemDrive}/` : 'C:/'],
    };
    const real = createWindowsPathProbe({ ...options, readReparsePointAttribute: async () => 0 });
    let inspects = 0;
    const pathProbe = {
      inspect: (target: string) => { inspects += 1; return real.inspect(target); },
      isSameOrDescendant: (left: string, right: string) => { inspects += 2; return real.isSameOrDescendant(left, right); },
      isSameObject: (left: string, right: string) => { inspects += 2; return real.isSameObject(left, right); },
    };
    const service = createWorkspaceFileService({
      chatSessions: { get: (id: string) => records.get(id) } as never,
      audit: { append: async (event: unknown) => event } as never,
      security: { pathProbe, protectedRoots: windowsProtectedRoots(options) } as never,
      subjectUserId: 'perf',
    });
    const read = (sessionId: string) => service.execute('read', { sessionId, path: 'project.json' });

    const started = Date.now();
    for (const row of rows.slice(0, 3)) {
      const result = await read(row.id);
      expect(result.ok).toBe(true);
    }
    const perReadMs = (Date.now() - started) / 3;
    const perReadInspects = Math.round(inspects / 3);

    // 新写法：真 resolver + 按 perReadMs 校准的假 reader（真代码路径，只锁住耗时模型）。
    const resolver = createProjectTitleResolver({
      readProjectFile: async () => {
        if (perReadMs > 0) await new Promise((resolve) => setTimeout(resolve, perReadMs));
        return { ok: true, content: JSON.stringify({ name: '标书' }) };
      },
    });
    const coldStart = Date.now();
    await resolver.apply(harnessRows(rows));
    const coldMs = Date.now() - coldStart;
    const warmRows = harnessRows(rows);
    const warmStart = Date.now();
    await resolver.apply(warmRows);
    const warmMs = Date.now() - warmStart;

    const serialMs = Math.round(perReadMs * rows.length);
    console.log(`[session-list-perf] 20 sessions / 10 workspaces, real Windows probe:\n`
      + `  one fenced read          = ${perReadMs.toFixed(1)}ms, ${perReadInspects} canonical path probes\n`
      + `  old: per-session serial  = ${serialMs}ms (${rows.length} reads)\n`
      + `  new: per-workspace cold  = ${Math.round(coldMs)}ms (10 reads, 4 at a time)\n`
      + `  new: warm cache hit      = ${Math.round(warmMs)}ms (0 reads)`);

    expect(warmRows.every((row) => typeof row.title === 'string')).toBe(true);
    expect(warmMs).toBeLessThan(300);
    expect(coldMs).toBeLessThan(serialMs);
  }, 120_000);
});
