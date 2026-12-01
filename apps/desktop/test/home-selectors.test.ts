import { describe, it, expect } from 'vitest';
import type { ShellAgent, ShellSession } from '../src/shell/Shell.js';
import {
  buildRecentWorkItems,
  collectWorkItems,
  formatWorkTime,
  groupAgentsBySurface,
  selectContinueWork,
  summarizeAgentRuntime,
  summarizeAgentWork,
} from '../src/platform/home-model.js';

const NOW = new Date('2026-12-01T10:30:00').getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

const AGENTS: ShellAgent[] = [
  { id: 'bid', name: '标书写作', status: 'idle', surfaceType: 'custom', projectScoped: true },
  { id: 'contract', name: '合同审核', status: 'running', surfaceType: 'workflow' },
  { id: 'general', name: '通用助手', status: 'idle', surfaceType: 'chat' },
];

function session(id: string, patch: Partial<ShellSession> = {}): ShellSession {
  return { id, name: id, state: '', ...patch };
}

describe('selectContinueWork', () => {
  it('picks the most recently updated recoverable session across agents', () => {
    const sessions: Record<string, ShellSession[]> = {
      contract: [session('c1', { name: '采购合同', updatedAt: NOW - 3 * HOUR })],
      general: [session('g1', { name: '数据出境合规', updatedAt: NOW - 5 * MIN })],
    };
    const item = selectContinueWork(sessions, AGENTS);
    expect(item?.sessionId).toBe('g1');
    expect(item?.agentId).toBe('general');
    expect(item?.agentName).toBe('通用助手');
    expect(item?.agentInitial).toBe('通');
  });

  it('never offers archived or empty sessions', () => {
    const sessions: Record<string, ShellSession[]> = {
      contract: [
        session('archived', { name: '旧合同', updatedAt: NOW - MIN, archived: true }),
        session('empty', { name: '新会话 · 刚刚', updatedAt: NOW, empty: true }),
        session('kept', { name: '供应商框架协议', updatedAt: NOW - 2 * HOUR }),
      ],
    };
    expect(selectContinueWork(sessions, AGENTS)?.sessionId).toBe('kept');
  });

  it('returns null when only archived/empty work exists, so the card can degrade', () => {
    const sessions: Record<string, ShellSession[]> = {
      contract: [session('a', { archived: true, updatedAt: NOW })],
      general: [session('b', { empty: true, updatedAt: NOW })],
    };
    expect(selectContinueWork(sessions, AGENTS)).toBeNull();
  });

  it('opens the latest session of a project workspace instead of every session of it', () => {
    const sessions: Record<string, ShellSession[]> = {
      bid: [
        session('b-old', { name: '智慧园区 · 旧会话', workspacePath: 'C:/w/park', workspaceName: '智慧园区项目', updatedAt: NOW - 4 * HOUR }),
        session('b-new', { name: '智慧园区 · 新会话', workspacePath: 'C:/w/park', workspaceName: '智慧园区项目', updatedAt: NOW - 10 * MIN }),
        session('b-other', { name: '政务云 · 会话', workspacePath: 'C:/w/cloud', workspaceName: '政务云迁移', updatedAt: NOW - 2 * HOUR }),
      ],
    };
    const item = selectContinueWork(sessions, AGENTS);
    expect(item?.sessionId).toBe('b-new');
    expect(item?.title).toBe('智慧园区项目');
    expect(item?.projectScoped).toBe(true);
    expect(item?.workspacePath).toBe('C:/w/park');
    // 两个项目 → 两条候选，不是三条会话。
    expect(collectWorkItems(sessions, AGENTS)).toHaveLength(2);
  });

  it('keeps the pinned session first in recents without faking its activity time', () => {
    const pinnedAt = NOW - 8 * HOUR;
    const sessions: Record<string, ShellSession[]> = {
      contract: [session('pinned', { name: '置顶合同', pinned: true, updatedAt: pinnedAt })],
      general: [session('fresh', { name: '刚聊过的', updatedAt: NOW - MIN })],
    };
    const items = buildRecentWorkItems(sessions, AGENTS);
    expect(items.map((item) => item.sessionId)).toEqual(['pinned', 'fresh']);
    expect(items[0]?.updatedAt).toBe(pinnedAt);
    // 继续上次工作仍按真实活跃时间，不跟着置顶走。
    expect(selectContinueWork(sessions, AGENTS)?.sessionId).toBe('fresh');
  });

  it('limits the recent index to the first screen and reports per-agent summaries', () => {
    const sessions: Record<string, ShellSession[]> = {
      contract: [
        session('c1', { name: '合同甲', updatedAt: NOW - MIN }),
        session('c2', { name: '合同乙', updatedAt: NOW - 2 * MIN }),
        session('c3', { name: '合同丙', updatedAt: NOW - 3 * MIN }),
      ],
      general: [
        session('g1', { name: '问答甲', updatedAt: NOW - 4 * MIN }),
        session('g2', { name: '问答乙', updatedAt: NOW - 5 * MIN }),
      ],
    };
    const items = buildRecentWorkItems(sessions, AGENTS, { limit: 5 });
    expect(items).toHaveLength(5);
    expect(items[0]?.sessionId).toBe('c1');
    expect(summarizeAgentWork(items, 'general')).toBe('问答甲');
    expect(summarizeAgentWork(items, 'bid')).toBeUndefined();
  });

  it('keeps sessions whose agent is not in the list (still a real session)', () => {
    const sessions: Record<string, ShellSession[]> = {
      legacy: [session('l1', { name: '历史会话', updatedAt: NOW })],
    };
    const item = selectContinueWork(sessions, []);
    expect(item?.agentId).toBe('legacy');
    expect(item?.agentName).toBe('legacy');
  });
});

describe('groupAgentsBySurface', () => {
  it('splits by surfaceType, not by agent id', () => {
    const groups = groupAgentsBySurface(AGENTS);
    expect(groups.platform.map((a) => a.id)).toEqual(['bid', 'contract']);
    expect(groups.chat.map((a) => a.id)).toEqual(['general']);
  });

  it('treats agents without a surfaceType as platform surfaces', () => {
    const groups = groupAgentsBySurface([{ id: 'x', name: 'X', status: 'idle' }]);
    expect(groups.platform.map((a) => a.id)).toEqual(['x']);
    expect(groups.chat).toEqual([]);
  });
});

describe('summarizeAgentRuntime', () => {
  it('counts real running and queued work from the runtime pool', () => {
    const summary = summarizeAgentRuntime(AGENTS[1]!, {
      active: 2,
      queued: 1,
      maxAgents: 4,
      sessions: [
        { sessionId: 's1', profileId: 'contract', profileName: '合同审核', label: 's1', status: 'running' },
        { sessionId: 's2', profileId: 'contract', profileName: '合同审核', label: 's2', status: 'running' },
        { sessionId: 's3', profileId: 'bid', profileName: '标书写作', label: 's3', status: 'running' },
      ],
      queue: [{ queueId: 'q1', profileId: 'contract', profileName: '合同审核', label: 'q1', position: 2 }],
    });
    expect(summary).toMatchObject({ running: 2, queued: 1, tone: 'running', label: '2 个任务运行中' });
  });

  it('falls back to the agent status and never invents a number', () => {
    const idle = summarizeAgentRuntime(AGENTS[0]!);
    expect(idle).toMatchObject({ running: 0, queued: 0, tone: 'idle', label: '空闲' });
    const queued = summarizeAgentRuntime({ ...AGENTS[0]!, status: 'queued', queuePosition: 1 });
    expect(queued.label).toBe('1 个任务排队 · 第 1 位');
  });
});

describe('formatWorkTime', () => {
  it('reports relative time for today, yesterday and older work', () => {
    expect(formatWorkTime(NOW - 30_000, NOW)).toBe('刚刚');
    expect(formatWorkTime(NOW - 20 * MIN, NOW)).toBe('20 分钟前');
    expect(formatWorkTime(new Date('2026-12-01T08:12:00').getTime(), NOW)).toBe('今天 08:12');
    expect(formatWorkTime(new Date('2026-11-30T10:18:00').getTime(), NOW)).toBe('昨天 10:18');
    expect(formatWorkTime(new Date('2026-11-25T08:05:00').getTime(), NOW)).toBe('11-25 08:05');
  });

  it('returns undefined when the platform has no timestamp', () => {
    expect(formatWorkTime(undefined, NOW)).toBeUndefined();
    expect(formatWorkTime(0, NOW)).toBeUndefined();
  });
});
