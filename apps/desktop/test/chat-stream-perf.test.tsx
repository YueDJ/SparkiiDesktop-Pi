/**
 * 流式对话的性能契约（审计 P1-4 / 复核 F2）。
 *
 * 两条可量化的断言，都不需要真机：
 * 1. 一次流式 tick 里重算 Markdown 的气泡数 —— 只该是正在流式的那一条，不是整段历史；
 * 2. 一次流式 tick 里读取 entries 数组下标的次数 —— 关联 custom 行的扫描必须是线性的，
 *    不能随历史条数二次增长（旧实现每条 assistant 都前后各扫一遍）。
 *
 * 计数手段：`react-markdown` 用 mock 数渲染次数；entries 用 Proxy 数下标读取次数。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

const perf = vi.hoisted(() => ({ markdownRenders: 0 }));

vi.mock('react-markdown', () => ({
  default: (props: { children?: unknown }) => {
    perf.markdownRenders += 1;
    return <div data-testid="md">{props.children as never}</div>;
  },
}));

import { StandardChatSurface } from '../src/surface/standard-chat.js';
import type { SessionEntry } from '../src/surface/contract.js';

afterEach(cleanup);

function makeApi() {
  return {
    on: vi.fn(() => () => {}),
    getChatSession: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    getPermissionModeState: vi.fn().mockResolvedValue({ mode: 'ask', allowedModes: ['ask'], taskActive: false, hostShellAvailable: false, reviewerAvailable: false, limitations: [] }),
    listThinkingLevels: vi.fn().mockResolvedValue(['off', 'high']),
    getModelOptions: vi.fn().mockResolvedValue({ provider: 'deepseek', models: ['deepseek-v4-flash'], defaultModel: 'deepseek-v4-flash' }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [] }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/docs/ws' }),
    getPathForFile: vi.fn((f: File) => f.name),
  } as never;
}

const user = (id: string, text: string): SessionEntry => ({ kind: 'message', id, role: 'user', text, streaming: false });
const assistant = (id: string, text: string, streaming = false): SessionEntry => ({ kind: 'message', id, role: 'assistant', text, streaming });
const custom = (id: string): SessionEntry => ({ kind: 'custom', id, customType: 'demo', data: {} });

function props(sessionId: string, entries: SessionEntry[]) {
  return {
    agent: { id: 'general', name: '通用智能体', surfaceType: 'chat' },
    sessionId,
    mode: 'live' as const,
    session: { entries, streaming: true, meta: {} },
    actions: {
      newSession: vi.fn(),
      openSession: vi.fn(),
      startWorkflow: vi.fn(),
      review: vi.fn(),
      requestExport: vi.fn(),
      chooseDocument: vi.fn().mockResolvedValue({}),
      readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    },
  };
}

/** 500 轮一问一答 + 一条正在流式的尾条：历史越长，每拍重建的代价越明显。 */
function multiTurnHistory(turns: number): SessionEntry[] {
  const entries: SessionEntry[] = [];
  for (let i = 0; i < turns; i++) {
    entries.push(user(`u${i}`, `问题 ${i}`));
    entries.push(assistant(`a${i}`, `答复 ${i}`));
    entries.push(custom(`c${i}`));
  }
  entries.push(assistant('tail', '流式中…', true));
  return entries;
}

/** 单轮长会话（一次提问后 agent 连续跑很多步）：旧实现的向后扫描在这里是 O(n²)。 */
function longTurnHistory(pairs: number): SessionEntry[] {
  const entries: SessionEntry[] = [user('u0', '开始')];
  for (let i = 0; i < pairs; i++) {
    entries.push(assistant(`a${i}`, `第 ${i} 步`));
    entries.push(custom(`c${i}`));
    entries.push({ kind: 'tool', id: `t${i}`, toolName: 'read_file', input: { path: `f${i}.ts` }, result: { ok: true } });
  }
  entries.push(assistant('tail', '流式中…', true));
  return entries;
}

/** 流式一拍：只换掉尾条对象，其余条目保持同一引用（与 applyChatEvent 的增量语义一致）。 */
function tick(entries: SessionEntry[], text: string): SessionEntry[] {
  const last = entries[entries.length - 1] as Extract<SessionEntry, { kind: 'message' }>;
  return [...entries.slice(0, -1), { ...last, text }];
}

function countingProxy(entries: SessionEntry[]): { entries: SessionEntry[]; reads: () => number } {
  let reads = 0;
  const proxy = new Proxy(entries, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  return { entries: proxy, reads: () => reads };
}

describe('流式每拍的重建代价', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { sparkii: unknown } }).window.sparkii = makeApi();
    perf.markdownRenders = 0;
  });

  it('500 轮历史 + 一次流式追加：每拍只重算正在流式的那一条 Markdown', async () => {
    const entries = multiTurnHistory(500);
    const { rerender } = render(<StandardChatSurface {...props('perf', entries)} />);
    // 等 mount 后的异步 setState（模型选项 / 设置）落定，再开始计数。
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    perf.markdownRenders = 0;
    let next = entries;
    for (let i = 0; i < 5; i++) {
      next = tick(next, `流式中…${i}`);
      await act(async () => { rerender(<StandardChatSurface {...props('perf', next)} />); });
    }
    const perTick = perf.markdownRenders / 5;
    console.log(`[perf] 1001 条历史 · 每拍 Markdown 重算 ${perTick} 次`);
    expect(perf.markdownRenders).toBeGreaterThan(0);
    expect(perTick).toBeLessThanOrEqual(2);
  });

  it('单轮长会话 1000+ 条：每拍 entries 下标读取随条数线性增长，不二次爆炸', async () => {
    const entries = longTurnHistory(500);
    const { rerender } = render(<StandardChatSurface {...props('perf2', entries)} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    let current = entries;
    let totalReads = 0;
    for (let i = 0; i < 4; i++) {
      current = tick(current, `流式中…${i}`);
      const probe = countingProxy(current);
      const before = probe.reads();
      await act(async () => { rerender(<StandardChatSurface {...props('perf2', probe.entries)} />); });
      totalReads += probe.reads() - before;
    }
    const perTick = totalReads / 4;
    const n = current.length;
    console.log(`[perf] ${n} 条历史 · 每拍 entries 下标读取 ${perTick} 次`);
    expect(perTick).toBeLessThan(n * 1.5);
  });
});
