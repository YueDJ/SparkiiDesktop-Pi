/**
 * `project.json.source` 判重的读取层（PR-4a）。
 *
 * 为什么这组测试能抓住真机上的那个问题：渲染层的 `Map` 在“切到标书写作”时随 surface
 * 一起销毁，能跨导航站住的只有盘上的 `project.json.source.targetTenderId`。这里测的正是
 * 主进程那一层：
 *  - 命中就返回那一份（含项目名/状态，按钮次行要用）；
 *  - 手动新建的项目**没有** `source`，不能被误判成“已导入”；
 *  - 同一商机多份时取 `importedAt` 最新的一份（supersede）；
 *  - 复用列表那套缓存：mtime 没变就不重复走 fenced 读（这是性能门的机制）。
 *
 * 性能门（任务要求）：200 个真实生成的项目上量一次扫描的 p95。数字直接打印在
 * 测试输出里，PR 描述照抄；> 30ms 就必须降级（本片本来就只做详情页，列表行标记是 PR-4 完整版）。
 */
import { mkdtemp, mkdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createProjectTitleResolver } from '../electron/main/chat-session-titles.js';

const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** 一个 `project.json` 落在自己工作区里的会话行。 */
interface Fixture {
  sessionId: string;
  workspacePath: string;
}

/** 把 n 个真实项目落盘（真文件 + 真 mtime），最后一个放判重要命中的那一份。 */
async function seedProjects(count: number, options: { withSourceAt?: number } = {}): Promise<Fixture[]> {
  const root = await mkdtemp(join(tmpdir(), 'sparkii-project-lookup-'));
  roots.push(root);
  const fixtures: Fixture[] = [];
  for (let index = 0; index < count; index += 1) {
    const workspacePath = join(root, `project-${String(index).padStart(3, '0')}`);
    await mkdir(workspacePath, { recursive: true });
    const source = index === options.withSourceAt
      ? { kind: 'tender-radar', targetTenderId: 'demo-tender-001', importedAt: 1700000000000 + index }
      : undefined;
    await writeFile(join(workspacePath, 'project.json'), JSON.stringify({
      id: `bid-${index}`,
      name: `项目 ${index}`,
      status: index % 2 === 0 ? 'setup' : 'drafting',
      ...(source ? { source } : {}),
    }), 'utf8');
    fixtures.push({ sessionId: `session-${index}`, workspacePath });
  }
  return fixtures;
}

/** 与生产同一口径的 fenced 读（真 fs）：只把准入换成本地读，其余逻辑一行不改。 */
function resolverFor(fixtures: Fixture[]) {
  const pathOf = new Map(fixtures.map((fixture) => [fixture.sessionId, fixture.workspacePath]));
  const readProjectFile = vi.fn(async (sessionId: string) => {
    const workspacePath = pathOf.get(sessionId);
    if (!workspacePath) return { ok: false as const };
    try {
      return { ok: true as const, content: await readFile(join(workspacePath, 'project.json'), 'utf8') };
    } catch {
      return { ok: false as const };
    }
  });
  const resolver = createProjectTitleResolver({
    readProjectFile,
    projectMtime: async (workspacePath) => {
      try {
        return (await stat(join(workspacePath, 'project.json'))).mtimeMs;
      } catch {
        return null;
      }
    },
  });
  const rows = fixtures.map((fixture) => ({ id: fixture.sessionId, workspacePath: fixture.workspacePath }));
  return { resolver, rows, readProjectFile };
}

const isTender = (target: string) => (source: { targetTenderId?: string }) => source.targetTenderId === target;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index];
}

describe('project source lookup (cross-navigation dedupe)', () => {
  it('finds the one project whose source matches and reports the button copy inputs', async () => {
    const fixtures = await seedProjects(3, { withSourceAt: 1 });
    const { resolver, rows } = resolverFor(fixtures);
    const hit = await resolver.findLatestBySource(rows, isTender('demo-tender-001'));
    expect(hit).toMatchObject({ sessionId: 'session-1', name: '项目 1', status: 'drafting', importedAt: 1700000000001 });
  });

  it('never matches a hand-made project (no source) or another tender', async () => {
    const fixtures = await seedProjects(3); // 没有一个带 source
    const { resolver, rows } = resolverFor(fixtures);
    expect(await resolver.findLatestBySource(rows, isTender('demo-tender-001'))).toBeNull();
    expect(await resolver.findLatestBySource(rows, isTender('demo-tender-999'))).toBeNull();
  });

  it('takes the newest importedAt when the same tender has more than one project', async () => {
    const fixtures = await seedProjects(2, { withSourceAt: 0 });
    // 第二份手工补写：同一 targetTenderId、importedAt 更晚（plan §6-C3 的 supersede）。
    await writeFile(join(fixtures[1].workspacePath, 'project.json'), JSON.stringify({
      id: 'bid-late', name: '导入得更晚的那份', status: 'setup',
      source: { kind: 'tender-radar', targetTenderId: 'demo-tender-001', importedAt: 1800000000000 },
    }), 'utf8');
    const { resolver, rows } = resolverFor(fixtures);
    const hit = await resolver.findLatestBySource(rows, isTender('demo-tender-001'));
    expect(hit).toMatchObject({ sessionId: 'session-1', name: '导入得更晚的那份', importedAt: 1800000000000 });
  });

  it('reuses the mtime cache: a warm scan does no fenced read, a touched file re-reads', async () => {
    const fixtures = await seedProjects(2, { withSourceAt: 1 });
    const { resolver, rows, readProjectFile } = resolverFor(fixtures);
    await resolver.findLatestBySource(rows, isTender('demo-tender-001'));
    expect(readProjectFile).toHaveBeenCalledTimes(2);
    // 暖态：只有 stat，没有 fenced 读（这是列表与判重共享同一个工作区缓存的那一层）。
    await resolver.findLatestBySource(rows, isTender('demo-tender-001'));
    expect(readProjectFile).toHaveBeenCalledTimes(2);
    // 项目变了（writeProject 会改 mtime）→ 下一次必须重读，不能拿旧值判重。
    await writeFile(join(fixtures[1].workspacePath, 'project.json'), JSON.stringify({
      id: 'bid-renamed', name: '改过名的项目', status: 'setup',
      source: { kind: 'tender-radar', targetTenderId: 'demo-tender-001', importedAt: 1700000000001 },
    }), 'utf8');
    const hit = await resolver.findLatestBySource(rows, isTender('demo-tender-001'));
    expect(hit).toMatchObject({ name: '改过名的项目' });
    expect(readProjectFile).toHaveBeenCalledTimes(3);
  });

  it('takes the newest importedAt for the batch reader and leaves the superseded project on disk', async () => {
    // 同一商机两份：旧的先导（importedAt 小），新的一份后导（importedAt 大）。
    const fixtures = await seedProjects(2, { withSourceAt: 0 });
    await writeFile(join(fixtures[1].workspacePath, 'project.json'), JSON.stringify({
      id: 'bid-new', name: '新建的那一份', status: 'setup',
      source: { kind: 'tender-radar', targetTenderId: 'demo-tender-001', importedAt: 1800000000000 },
    }), 'utf8');
    const { resolver, rows } = resolverFor(fixtures);
    const hits = await resolver.findLatestBySourceBatch(rows, ['demo-tender-001']);
    expect(hits.get('demo-tender-001')).toMatchObject({ sessionId: 'session-1', name: '新建的那一份', importedAt: 1800000000000 });
    // supersede 不是删除：旧的那份仍在盘上，标书写作里照常能打开。
    expect(JSON.parse(await readFile(join(fixtures[0].workspacePath, 'project.json'), 'utf8'))).toMatchObject({
      id: 'bid-0', source: { targetTenderId: 'demo-tender-001', importedAt: 1700000000000 },
    });
    // 单条读者与批量读者是同一个口径。
    expect(await resolver.findLatestBySource(rows, isTender('demo-tender-001'))).toMatchObject({ sessionId: 'session-1' });
  });

  it('answers many tenders from one scan (one fenced read per workspace, never per row)', async () => {
    const fixtures = await seedProjects(4, { withSourceAt: 1 });
    // 另外两条商机各占一个工作区。
    await writeFile(join(fixtures[2].workspacePath, 'project.json'), JSON.stringify({
      id: 'bid-2', name: '项目 2 的另一条商机', status: 'drafting',
      source: { kind: 'tender-radar', targetTenderId: 'demo-tender-002', importedAt: 1700000000002 },
    }), 'utf8');
    await writeFile(join(fixtures[3].workspacePath, 'project.json'), JSON.stringify({
      id: 'bid-3', name: '项目 3 的第三条商机', status: 'setup',
      source: { kind: 'tender-radar', targetTenderId: 'demo-tender-003', importedAt: 1700000000003 },
    }), 'utf8');
    const { resolver, rows, readProjectFile } = resolverFor(fixtures);
    const hits = await resolver.findLatestBySourceBatch(rows, ['demo-tender-001', 'demo-tender-002', 'demo-tender-003', 'demo-tender-404']);
    expect([...hits.keys()].sort()).toEqual(['demo-tender-001', 'demo-tender-002', 'demo-tender-003']);
    expect(hits.get('demo-tender-002')).toMatchObject({ sessionId: 'session-2', status: 'drafting' });
    expect(hits.has('demo-tender-404')).toBe(false);
    // 一次批量 = 每个工作区最多一次 fenced 读（4 个），不是「行数 × 查询数」。
    expect(readProjectFile).toHaveBeenCalledTimes(4);
    // 空列表不扫盘。
    expect((await resolver.findLatestBySourceBatch(rows, [])).size).toBe(0);
    expect(readProjectFile).toHaveBeenCalledTimes(4);
  });

  it('performance gate: one scan over 200 generated projects stays well under 30ms p95 (warm)', async () => {    const fixtures = await seedProjects(200, { withSourceAt: 199 });
    const { resolver, rows } = resolverFor(fixtures);
    // 冷态：每份都要真读一次（首次打开、列表还没扫过）。
    const cold: number[] = [];
    const warm: number[] = [];
    for (let round = 0; round < 15; round += 1) {
      resolver.clearCache();
      const coldStart = performance.now();
      await resolver.findLatestBySource(rows, isTender('demo-tender-001'));
      cold.push(performance.now() - coldStart);
      const warmStart = performance.now();
      const hit = await resolver.findLatestBySource(rows, isTender('demo-tender-001'));
      warm.push(performance.now() - warmStart);
      // 最坏情况：命中的是第 200 份（扫完才找到），且必须真的是它。
      expect(hit).toMatchObject({ sessionId: 'session-199', name: '项目 199' });
    }
    const coldP95 = p95(cold);
    const warmP95 = p95(warm);
    console.log(`[PR-4a perf] 200 projects: cold p95=${coldP95.toFixed(2)}ms warm p95=${warmP95.toFixed(2)}ms`);
    // 门：> 30ms 就得降级（只在详情页显示已导入、列表行不上）。暖态是本片的实际路径。
    expect(warmP95).toBeLessThan(30);
    expect(coldP95).toBeLessThan(1000);
  });

  it('PR-4 performance gate: the batch lookup over 200 projects with 200 targets stays under 30ms p95 (warm)', async () => {
    // 最真实的列表形状：200 份项目、200 条商机，每条商机都一份（全部命中）。
    const root = await mkdtemp(join(tmpdir(), 'sparkii-project-lookup-batch-'));
    roots.push(root);
    const fixtures: Fixture[] = [];
    for (let index = 0; index < 200; index += 1) {
      const workspacePath = join(root, `project-${String(index).padStart(3, '0')}`);
      await mkdir(workspacePath, { recursive: true });
      const target = `demo-tender-${String(index).padStart(3, '0')}`;
      await writeFile(join(workspacePath, 'project.json'), JSON.stringify({
        id: `bid-${index}`, name: `项目 ${index}`, status: index % 2 === 0 ? 'setup' : 'drafting',
        source: { kind: 'tender-radar', targetTenderId: target, importedAt: 1700000000000 + index },
      }), 'utf8');
      fixtures.push({ sessionId: `session-${index}`, workspacePath });
    }
    const { resolver, rows } = resolverFor(fixtures);
    const targets = fixtures.map((_, index) => `demo-tender-${String(index).padStart(3, '0')}`);
    const cold: number[] = [];
    const warm: number[] = [];
    for (let round = 0; round < 15; round += 1) {
      resolver.clearCache();
      const coldStart = performance.now();
      const hits = await resolver.findLatestBySourceBatch(rows, targets);
      cold.push(performance.now() - coldStart);
      const warmStart = performance.now();
      const warmHits = await resolver.findLatestBySourceBatch(rows, targets);
      warm.push(performance.now() - warmStart);
      expect(hits.size).toBe(200);
      expect(warmHits.get('demo-tender-199')).toMatchObject({ sessionId: 'session-199' });
    }
    const coldP95 = p95(cold);
    const warmP95 = p95(warm);
    console.log(`[PR-4 perf] 200 projects / 200 targets batch: cold p95=${coldP95.toFixed(2)}ms warm p95=${warmP95.toFixed(2)}ms`);
    // 门：> 30ms 就降级为「只在详情页显示已导入、列表行不上」并在 PR 描述里写明。
    expect(warmP95).toBeLessThan(30);
    expect(coldP95).toBeLessThan(1000);
  });
});
