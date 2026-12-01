/**
 * 首页「开工工作台」的纯选择逻辑（设计说明 §2 / §3.7）。
 *
 * 这里只做会话、智能体与运行池的派生，不读 IPC、不认识标书或合同等业务域：
 * 平台知道什么就显示什么，没有数据就返回空，绝不补齐示例数字。
 * 组件（HomeView）只组合这些结果，规则本身在没有 Electron 的环境里可单测。
 */
import type { RuntimePoolSummary } from '@sparkii/ui';
import type { ShellAgent, ShellSession } from '../shell/Shell.js';

/** 工作面归属：平台型 surface 与对话型 surface 是两种不同的开工形态。 */
export type WorkSurface = 'platform' | 'chat';

/** 一条可恢复的工作（一份项目会话或一条普通会话）。 */
export interface WorkItem {
  agentId: string;
  agentName: string;
  /** 智能体名的首字，做卡片图标；不引入按 id 的业务映射。 */
  agentInitial: string;
  sessionId: string;
  title: string;
  /** 置顶只影响「最近会话」排序；缺更新时间时不伪造一个。 */
  pinned: boolean;
  /** 项目型 agent 按 workspacePath 归并后的一个项目。 */
  projectScoped: boolean;
  workspacePath?: string;
  /** 上次位置（会话自身的 state）；平台没给就不填，界面也不显示。 */
  location?: string;
  updatedAt?: number;
}

export interface RecentWorkOptions {
  /** 首屏条数；不传则全部返回。 */
  limit?: number;
}

export interface AgentRuntimeSummary {
  running: number;
  queued: number;
  queuePosition?: number;
  tone: 'running' | 'queued' | 'idle';
  /** 卡片上那一行状态文字，例如「1 个任务运行中」「空闲」。 */
  label: string;
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** 智能体名首字，卡片图标用；不引入按 id 的业务映射。 */
export function initialOf(name: string): string {
  const trimmed = name.trim();
  return trimmed ? Array.from(trimmed)[0]! : '·';
}

function updatedAtOf(item: WorkItem): number {
  return item.updatedAt ?? 0;
}

function byUpdatedAtDesc(a: WorkItem, b: WorkItem): number {
  return updatedAtOf(b) - updatedAtOf(a);
}

/**
 * 可恢复：未归档、不是空会话、有标题。
 * 空会话（还没有任何消息）在侧栏仍然可见，但它不是「继续上次工作」的对象。
 */
function isRecoverable(session: ShellSession): boolean {
  if (session.archived) return false;
  if (session.empty) return false;
  return Boolean(session.name && session.name.trim());
}

function makeItem(
  agentId: string,
  agent: ShellAgent | undefined,
  session: ShellSession,
  overrides: Partial<WorkItem>,
): WorkItem {
  const agentName = agent?.name ?? agentId;
  return {
    agentId,
    agentName,
    agentInitial: initialOf(agentName),
    sessionId: session.id,
    title: session.name,
    pinned: session.pinned === true,
    projectScoped: agent?.projectScoped === true,
    workspacePath: session.workspacePath,
    location: session.state?.trim() ? session.state.trim() : undefined,
    updatedAt: session.updatedAt,
    ...overrides,
  };
}

/**
 * 收集所有智能体的可恢复工作。
 *
 * 项目型智能体与侧栏同口径：按 workspacePath 归并成一个项目，取该项目里
 * updatedAt 最新的会话作为「打开哪个会话」；项目名优先取 project.json 的
 * workspaceName（侧栏同样这么做），缺失时退回最新会话名。
 * 归并后的 updatedAt 就是最新会话自己的时间，不因为别人置顶而变新。
 */
export function collectWorkItems(
  sessions: Record<string, ShellSession[]>,
  agents: ShellAgent[],
): WorkItem[] {
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const orderedIds = [
    ...agents.map((agent) => agent.id),
    ...Object.keys(sessions).filter((id) => !agentById.has(id)),
  ].filter((id, index, all) => all.indexOf(id) === index);

  const items: WorkItem[] = [];
  for (const agentId of orderedIds) {
    const agent = agentById.get(agentId);
    const rows = (sessions[agentId] ?? []).filter(isRecoverable);
    if (rows.length === 0) continue;

    if (agent?.projectScoped) {
      const byWorkspace = new Map<string, ShellSession[]>();
      for (const row of rows) {
        const key = row.workspacePath || row.id;
        const bucket = byWorkspace.get(key);
        if (bucket) bucket.push(row);
        else byWorkspace.set(key, [row]);
      }
      for (const bucket of byWorkspace.values()) {
        const latest = [...bucket].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]!;
        // 项目名与侧栏一致：project.json.name 只读派生，缺失才退回会话名。
        items.push(makeItem(agentId, agent, latest, {
          title: bucket.find((row) => row.workspaceName)?.workspaceName ?? latest.name,
          pinned: bucket.some((row) => row.pinned === true),
          projectScoped: true,
          workspacePath: bucket.find((row) => row.workspacePath)?.workspacePath ?? latest.workspacePath,
        }));
      }
      continue;
    }

    for (const row of rows) items.push(makeItem(agentId, agent, row, {}));
  }
  return items;
}

/**
 * 「继续上次工作」：所有未归档会话里最近且可恢复的一项。
 * 置顶不参与这里的排序 —— 置顶是侧栏的人工排序，不能伪造活跃时间。
 */
export function pickContinueWork(items: WorkItem[]): WorkItem | null {
  const [first] = [...items].sort(byUpdatedAtDesc);
  return first ?? null;
}

export function selectContinueWork(
  sessions: Record<string, ShellSession[]>,
  agents: ShellAgent[],
): WorkItem | null {
  return pickContinueWork(collectWorkItems(sessions, agents));
}

/**
 * 「最近会话」：首屏是跨智能体的快捷恢复索引。
 * 置顶在前，其余按更新时间倒序；没有更新时间的项排在末尾（不伪造时间）。
 */
export function sortRecentWork(items: WorkItem[], options: RecentWorkOptions = {}): WorkItem[] {
  const ordered = [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const byTime = byUpdatedAtDesc(a, b);
    if (byTime !== 0) return byTime;
    return a.title.localeCompare(b.title);
  });
  return options.limit ? ordered.slice(0, options.limit) : ordered;
}

export function buildRecentWorkItems(
  sessions: Record<string, ShellSession[]>,
  agents: ShellAgent[],
  options: RecentWorkOptions = {},
): WorkItem[] {
  return sortRecentWork(collectWorkItems(sessions, agents), options);
}

/**
 * 智能体区按 surfaceType 分组，不按 agentId 写业务分支。
 * 设计口径：workflow / custom / dashboard 属平台工作面，chat 属对话工作面；
 * 没声明 surfaceType 的智能体渲染的是完整 surface，归平台侧。
 */
export function groupAgentsBySurface(agents: ShellAgent[]): { platform: ShellAgent[]; chat: ShellAgent[] } {
  const platform: ShellAgent[] = [];
  const chat: ShellAgent[] = [];
  for (const agent of agents) {
    if (agent.surfaceType === 'chat') chat.push(agent);
    else platform.push(agent);
  }
  return { platform, chat };
}

/**
 * 卡片的运行 / 排队状态来自运行池（真实任务数），运行池缺席时退回智能体状态。
 * 只报事实：几个任务在跑、几个在排队、排队第几位。
 */
export function summarizeAgentRuntime(
  agent: ShellAgent,
  runtimePool?: RuntimePoolSummary,
): AgentRuntimeSummary {
  const running = runtimePool
    ? runtimePool.sessions.filter((entry) => entry.profileId === agent.id).length
    : agent.status === 'running' ? 1 : 0;
  const queue = runtimePool
    ? runtimePool.queue.filter((entry) => entry.profileId === agent.id)
    : [];
  const queued = runtimePool ? queue.length : agent.status === 'queued' ? 1 : 0;
  const queuePosition = queue[0]?.position ?? agent.queuePosition;

  if (running > 0) return { running, queued, queuePosition, tone: 'running', label: `${running} 个任务运行中` };
  if (queued > 0) {
    return {
      running,
      queued,
      queuePosition,
      tone: 'queued',
      label: queuePosition ? `${queued} 个任务排队 · 第 ${queuePosition} 位` : `${queued} 个任务排队`,
    };
  }
  return { running, queued, queuePosition, tone: 'idle', label: '空闲' };
}

/** 每个智能体最近一条可恢复工作的标题，做卡片上那一行真实摘要；没有就不显示。 */
export function summarizeAgentWork(items: WorkItem[], agentId: string): string | undefined {
  const mine = items.filter((item) => item.agentId === agentId).sort(byUpdatedAtDesc);
  return mine[0]?.title;
}

/** 相对时间：今天 / 昨天 / 周几 / 具体日期，精确到分钟；没有时间戳就没有文字。 */
export function formatWorkTime(updatedAt: number | undefined, now: number = Date.now()): string | undefined {
  if (!updatedAt || !Number.isFinite(updatedAt)) return undefined;
  const then = new Date(updatedAt);
  const current = new Date(now);
  const diff = now - updatedAt;
  const hm = `${pad(then.getHours())}:${pad(then.getMinutes())}`;
  // 时钟偏差（后端时间比本机快）时只报时刻，不写「-3 分钟前」。
  if (diff < 0) return hm;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (then.toDateString() === current.toDateString()) return `今天 ${hm}`;
  const yesterday = new Date(current);
  yesterday.setDate(current.getDate() - 1);
  if (then.toDateString() === yesterday.toDateString()) return `昨天 ${hm}`;
  if (diff < 6 * 86_400_000) return `${WEEKDAYS[then.getDay()]} ${hm}`;
  return `${pad(then.getMonth() + 1)}-${pad(then.getDate())} ${hm}`;
}

/** 问候只跟时段有关，不做欢迎横幅；具体待办数由页面自己拼。 */
export function greetingForHour(hour: number): string {
  if (hour < 5) return '夜深了';
  if (hour < 12) return '上午好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

/** 页头第二行只报日期，不打大面积欢迎语。 */
export function formatDateLabel(now: number = Date.now()): string {
  const date = new Date(now);
  return `${date.getMonth() + 1}月${date.getDate()}日，${WEEKDAYS[date.getDay()]}`;
}
