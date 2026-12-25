import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPayload } from '@sparkii/approval';
import { ErrorStore } from '../electron/main/error-store.js';
import { MemoryService } from '../electron/main/memory/service.js';
import { executeMemoryToolAction } from '../electron/main/memory/tools.js';
import { userMemoryFile } from '../electron/main/memory/settings.js';
import { buildAgentSaddle } from '../electron/main/saddle.js';

let root: string;
let dataDir: string;
let errors: ErrorStore;
let service: MemoryService;
let audit: ReturnType<typeof vi.fn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sparkii-tools-'));
  dataDir = join(root, 'data');
  errors = new ErrorStore(join(dataDir, 'errors.db'));
  service = new MemoryService({ dataDir, errors, sessionExists: () => true });
  audit = vi.fn(async () => ({}));
});

afterEach(() => {
  service.close();
  errors.close();
  rmSync(root, { recursive: true, force: true });
});

function action(toolName: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: 'a1', subjectId: 'u1', taskId: 'task:1', sessionId: 'sess-1', agentId: 'general', profileId: 'general',
    toolName, capability: toolName === 'memory_search' ? 'memory.read' : 'memory.write',
    approvalClass: 'auto', resources: [{ kind: 'memory', value: 'memory', scope: 'external' }],
    payload, payloadHash: hashPayload(payload), risk: 'read', reason: 'r', ...extra,
  } as any;
}

function deps(over: Record<string, unknown> = {}) {
  return {
    service, audit: { append: audit }, actor: 'u1', sessionId: 'sess-1', profileId: 'general',
    assertOwner: () => {}, ...over,
  } as any;
}

describe('memory tools — unified executor', () => {
  it('memory_remember 直接写入 active 并审计', async () => {
    const out = await executeMemoryToolAction(action('memory_remember', { text: '用户偏好用中文汇报' }), deps());
    expect(out).toMatchObject({ result: { ok: true } });
    expect(service.buildBlock({ profileId: 'general' })).toContain('用户偏好用中文汇报');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'memory.remember', decision: 'allowed' }));
  });

  it('memory_forget 执行 hit 绑定的删除并持有审计，目标变化时零删除', async () => {
    const added = service.addMemory({ scope: 'user', text: '这条将被忘掉' });
    const digest = hashPayload([{ id: added.id, textSha256: hashPayload(added.text) }]);
    const changed = await executeMemoryToolAction(
      action('memory_forget', { query: '将被忘掉', hitIds: [added.id], hitDigest: 'stale' }, { approvalClass: 'human_required', risk: 'high-risk' }),
      deps(),
    );
    expect(changed).toMatchObject({ failure: { code: 'MEMORY_TARGETS_CHANGED', ruleId: 'memory.targets-changed' } });
    expect(service.store.rowFor(added.id)).toBeTruthy();
    const approved = await executeMemoryToolAction(
      action('memory_forget', { query: '将被忘掉', hitIds: [added.id], hitDigest: digest }, { approvalClass: 'human_required', risk: 'high-risk' }),
      deps(),
    );
    expect(approved).toMatchObject({ result: { ok: true, removed: 1 } });
    expect(service.store.rowFor(added.id)).toBeUndefined();
    expect(service.searchMemory('将被忘掉')).toHaveLength(0);
    expect(readFileSync(userMemoryFile(dataDir), 'utf8')).not.toContain(added.id);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'memory.forget', decision: 'allowed' }));
  });

  it('R8 memory_forget 在 owner/admission 变化时停止删除并拒绝', async () => {
    const added = service.addMemory({ scope: 'user', text: '审批等待期间必须保留' });
    const digest = hashPayload([{ id: added.id, textSha256: hashPayload(added.text) }]);
    let calls = 0;
    const assertOwner = vi.fn(() => {
      calls += 1;
      if (calls > 1) throw new Error('runtime owner replaced');
    });
    const out = await executeMemoryToolAction(
      action('memory_forget', { query: '审批等待期间', hitIds: [added.id], hitDigest: digest }, { approvalClass: 'human_required', risk: 'high-risk' }),
      deps({ assertOwner }),
    );
    expect(out).toMatchObject({ failure: { decision: 'denied', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' } });
    expect(service.store.rowFor(added.id)).toBeTruthy();
  });

  it('memory_search 只读命中并强化，审计只含 query 摘要', async () => {
    const secret = 'RAW_QUERY_SECRET';
    service.addMemory({ scope: 'user', text: '用户要求先给结论的汇报格式' });
    const out = await executeMemoryToolAction(action('memory_search', { query: secret }), deps());
    expect(out).toMatchObject({ result: { ok: true } });
    expect((out as any).result.hits).toEqual(expect.any(Array));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'memory.search' }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain(secret);
  });

  it('总开关关闭时返回 MEMORY_DISABLED 且无写入无检索', async () => {
    service.saveSettings({ enabled: false });
    const out = await executeMemoryToolAction(action('memory_remember', { text: 'x' }), deps());
    expect(out).toMatchObject({ failure: { decision: 'denied', code: 'MEMORY_DISABLED', ruleId: 'memory.disabled' } });
    expect(service.searchMemory('x')).toEqual([]);
  });

  it('memory_remember(scope: agent) 使用当前 profileId', async () => {
    const out = await executeMemoryToolAction(
      action('memory_remember', { scope: 'agent', text: '智能体偏好先给结论' }),
      deps({ profileId: 'general' }),
    );
    expect(out).toMatchObject({ result: { ok: true } });
    expect(service.list().scopes.find((s) => s.scope === 'agent:general')?.entries[0]?.text).toBe('智能体偏好先给结论');
  });

  it('工具名与鞍附加同源：签名 agent 清单不变，平台统一追加', () => {
    const agent = { tools: ['read'], skillsDir: '/skills', systemPrompt: 'p' };
    const saddle = buildAgentSaddle(agent as never, '/cwd', '/ws', undefined, undefined, '', true);
    expect(saddle.tools).toEqual(['read', 'memory_remember', 'memory_forget', 'memory_search']);
    expect(agent.tools).toEqual(['read']);
    const without = buildAgentSaddle(agent as never, '/cwd', '/ws');
    expect(without.tools).toEqual(['read']);
  });
});
