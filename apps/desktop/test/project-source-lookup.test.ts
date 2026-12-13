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

  it('performance gate: one scan over 200 generated projects stays well under 30ms p95 (warm)', async () => {
    const fixtures = await seedProjects(200, { withSourceAt: 199 });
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
});
