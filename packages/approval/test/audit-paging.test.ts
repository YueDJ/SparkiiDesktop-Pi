import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { AUDIT_COALESCED_ACTIONS, AuditStore, type AuditEvent } from '../src/audit.js';

/**
 * 审计页“打开就卡死”的回归护栏。
 *
 * 真机症状：84,510 行的库上，打开审计一次 11 秒起跳，主进程全程同步阻塞（实测）
 * 26~90 秒；翻页 / 筛选 / 导出各再来一遍。根因不是渲染，是数据层三件事：
 *   1. `redact()` 的 `marker = this.marker()` 默认参数逐字段求值 → 一条查询 58 万次
 *      两条 SQL + sha256（这一项就占 10.66 s）；
 *   2. `SELECT *` 无 LIMIT、ts 上无索引，分页在 JS 层做 → 每一页都全表读；
 *   3. facets 靠把整表拉进 JS 再 reduce。
 * 下面每一条都钉住对应的修复，防止回退。
 */

const stores: AuditStore[] = [];

function open(dir?: string): AuditStore {
  const store = new AuditStore(join(dir ?? mkdtempSync(join(tmpdir(), 'audit-page-')), 'audit.db'));
  stores.push(store);
  return store;
}

afterEach(() => {
  stores.splice(0).forEach((store) => store.close());
});

function rows(store: AuditStore): Array<Record<string, unknown>> {
  return (store as unknown as { db: { prepare: (sql: string) => { all: () => Array<Record<string, unknown>> } } })
    .db.prepare('SELECT * FROM audit').all();
}

describe('AuditStore 分页与查询下推', () => {
  it('给 ts 建了幂等索引，游标分页才有索引可用', () => {
    const store = open();
    const indexes = (store as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ name: string }> } } })
      .db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all()
      .map((row) => row.name);
    expect(indexes).toContain('audit_ts_id');
  });

  it('queryPage 只回一页，游标是 (ts, id) 双键且不重不漏', async () => {
    const store = open();
    const base = 1_700_000_000_000;
    for (let i = 0; i < 25; i += 1) {
      await store.append({ actor: 'u', action: 'tool.read', resource: `f-${i}` });
    }
    // append 用的是真实时钟，把它们改成递增 ts 才能断言顺序。
    (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } })
      .db.prepare('UPDATE audit SET ts = ? + rowid').run(base);

    const first = await store.queryPage({ limit: 10 });
    expect(first.rows).toHaveLength(10);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeTypeOf('string');

    const second = await store.queryPage({ limit: 10, cursor: first.nextCursor! });
    expect(second.rows).toHaveLength(10);
    const firstIds = new Set(first.rows.map((row) => row.id));
    expect(second.rows.some((row) => firstIds.has(row.id))).toBe(false);
    // 倒序：后一页的 ts 必须严格小于前一页最后一行的 ts。
    expect(second.rows[0].ts).toBeLessThan(first.rows[first.rows.length - 1].ts);

    const third = await store.queryPage({ limit: 10, cursor: second.nextCursor! });
    expect(third.rows).toHaveLength(5);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
  });

  it('事件类型 / 结果 / 会话归属都在 SQL 里筛，不靠调用方再过滤一遍', async () => {
    const store = open();
    await store.append({ actor: 'u', action: 'tool.read', sessionId: 's-a', decision: 'allowed' });
    await store.append({ actor: 'u', action: 'tool.write', sessionId: 's-a', decision: 'denied' });
    await store.append({ actor: 'u', action: 'report.export', sessionId: 's-b', decision: 'allowed' });

    const tool = await store.queryPage({ limit: 10, eventType: 'tool' });
    expect(tool.rows.map((row) => row.action).sort()).toEqual(['tool.read', 'tool.write']);

    const notExecuted = await store.queryPage({ limit: 10, result: 'not-executed' });
    expect(notExecuted.rows.map((row) => row.action)).toEqual(['tool.write']);

    const bySession = await store.queryPage({ limit: 10, sessionIds: ['s-a'] });
    expect(bySession.rows).toHaveLength(2);

    const unattributed = await store.queryPage({ limit: 10, excludeSessionIds: ['s-a', 's-b'] });
    expect(unattributed.rows).toHaveLength(0);

    const emptyScope = await store.queryPage({ limit: 10, sessionIds: [] });
    expect(emptyScope.rows).toHaveLength(0);

    // total 与 count 走同一个谓词，不能出现“显示 3 / 共 2 条”。
    expect(await store.count({ eventType: 'tool' })).toBe(2);
    expect(await store.count()).toBe(3);
  });

  it('facets 由 SQL 聚合得出，结果与整表在内存里统计一致', async () => {
    const store = open();
    await store.append({ actor: 'u', action: 'tool.read', sessionId: 's-a', decision: 'allowed' });
    await store.append({ actor: 'u', action: 'tool.write', sessionId: 's-a', decision: 'denied' });
    await store.append({ actor: 'u', action: 'report.export', sessionId: 's-b', decision: 'allowed' });
    await store.append({ actor: 'u', action: 'report.export', decision: 'expired' });

    const counts = await store.facetCounts({ fresh: true });
    expect(counts.total).toBe(4);
    expect(counts.notExecuted).toBe(2);
    const actions = new Map(counts.actions.map((entry) => [entry.action, entry.count]));
    expect(actions.get('tool.read')).toBe(1);
    expect(actions.get('report.export')).toBe(2);
    const sessions = new Map(counts.sessions.map((entry) => [entry.sessionId, entry.count]));
    expect(sessions.get('s-a')).toBe(2);
    expect(sessions.get('s-b')).toBe(1);
    expect(sessions.get(null)).toBe(1);
  });
});

describe('AuditStore 降噪（高频读事件聚合）', () => {
  it('同一会话同一天同一个文件的重复读只占一行，并累计次数与首次时间', async () => {
    const store = open();
    const first = await store.append({ actor: 'u', action: 'workspace-file.read', resource: 'a.md', sessionId: 's-1', decision: 'allowed' });
    const second = await store.append({ actor: 'u', action: 'workspace-file.read', resource: 'a.md', sessionId: 's-1', decision: 'allowed' });
    const third = await store.append({ actor: 'u', action: 'workspace-file.read', resource: 'a.md', sessionId: 's-1', decision: 'allowed' });

    expect(rows(store)).toHaveLength(1);
    expect(second.id).toBe(first.id);
    expect(third.id).toBe(first.id);
    expect(third.eventCount).toBe(3);
    expect(third.firstTs).toBe(first.ts);

    // 不同文件 / 不同会话 / 非读事件都不许被合掉。
    await store.append({ actor: 'u', action: 'workspace-file.read', resource: 'b.md', sessionId: 's-1', decision: 'allowed' });
    await store.append({ actor: 'u', action: 'workspace-file.read', resource: 'a.md', sessionId: 's-2', decision: 'allowed' });
    await store.append({ actor: 'u', action: 'proposal.created', resource: 'a.md', sessionId: 's-1' });
    await store.append({ actor: 'u', action: 'proposal.created', resource: 'a.md', sessionId: 's-1' });
    expect(rows(store)).toHaveLength(5);

    const listed = await store.query({ action: 'workspace-file.read' });
    expect(listed.find((row) => row.resource === 'a.md' && row.sessionId === 's-1')?.eventCount).toBe(3);
  });

  it('被拒绝的读尝试永远逐条留痕（证明“试过被拦”，不是“读过”）', async () => {
    const store = open();
    await store.append({ actor: 'u', action: 'workspace-file.read', resource: 'a.md', sessionId: 's-1', decision: 'denied' });
    await store.append({ actor: 'u', action: 'workspace-file.read', resource: 'a.md', sessionId: 's-1', decision: 'denied' });
    await store.append({ actor: 'u', action: 'workspace-file.read', resource: 'a.md', sessionId: 's-1', decision: 'failed' });
    expect(rows(store)).toHaveLength(3);
  });

  it('compactReadHistory 把存量读事件折成聚合行，且只跑一次', async () => {
    const store = open();
    for (let i = 0; i < 12; i += 1) {
      await store.append({ actor: 'u', action: 'workspace-file.read', resource: `f-${i % 3}.md`, sessionId: 's-1', decision: 'allowed' });
      // 直接写库模拟“降噪之前留下的历史行”：同一天同会话同文件的 12 条独立记录。
    }
    const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown; all: () => Array<Record<string, unknown>> } } }).db;
    // 现有写入路径已经把 12 条折成 3 行了；再手工拆回 12 条历史形态。
    const aggregated = db.prepare('SELECT * FROM audit').all();
    expect(aggregated.length).toBe(3);
    db.prepare('UPDATE audit SET event_count = 1, coalesce_key = NULL').run();
    for (const row of aggregated) {
      for (let i = 0; i < 3; i += 1) {
        db.prepare(`INSERT INTO audit (id, ts, actor, action, resource, decision, session_id, event_count)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)`).run(`${row.id}-${i}`, Number(row.ts) + i, row.actor, row.action, row.resource, row.decision, row.session_id);
      }
    }
    expect(db.prepare('SELECT count(*) AS c FROM audit').get()).toMatchObject({ c: 12 });

    const result = await store.compactReadHistory();
    expect(result).toMatchObject({ coalesced: 12, groups: 3 });
    expect(db.prepare('SELECT count(*) AS c FROM audit').get()).toMatchObject({ c: 4 }); // 3 条聚合 + 1 条自身审计
    const folded = db.prepare("SELECT * FROM audit WHERE action = 'workspace-file.read'").all();
    expect(folded).toHaveLength(3);
    expect(folded.every((row) => Number(row.event_count) === 4)).toBe(true);

    expect(await store.compactReadHistory()).toBeNull();
    expect(AUDIT_COALESCED_ACTIONS.has('workspace-file.read')).toBe(true);
  });
});

describe('AuditStore 保留策略：归档是搬家不是删除', () => {
  it('按行数上限把最旧的行搬进按月归档库，并写自身审计', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-archive-'));
    const store = open(dir);
    const base = Date.now() - 12_000; // 都在 90 天窗口内，只看行数上限
    for (let i = 0; i < 12; i += 1) {
      await store.append({ actor: 'u', action: 'proposal.created', resource: `f-${i}` });
    }
    const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db;
    db.prepare('UPDATE audit SET ts = ? + rowid').run(base);

    const result = await store.archive({ maxRows: 5, retentionDays: 90, now: Date.now() });
    expect(result.archived).toBe(7);
    expect(result.remaining).toBe(5); // 自身审计之前的剩余行数
    expect(result.files.length).toBeGreaterThan(0);
    expect(await store.count()).toBe(6); // 5 条保留 + 1 条自身审计
    const events: AuditEvent[] = await store.query({ action: 'audit.archived' });
    expect(events).toHaveLength(1);
    expect(events[0].payloadSummary).toContain('搬走 7 行');
    // 归档库里能看到被搬走的行，主库里看不到。
    const archived: AuditEvent[] = await store.query({ action: 'proposal.created' });
    expect(archived).toHaveLength(5);
  });

  it('没有超出保留口径时不动任何一行', async () => {
    const store = open();
    await store.append({ actor: 'u', action: 'proposal.created' });
    const result = await store.archive({ maxRows: 50_000, retentionDays: 90 });
    expect(result.archived).toBe(0);
    expect(await store.count()).toBe(1);
  });
});
