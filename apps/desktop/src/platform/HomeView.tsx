import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { RuntimePoolSummary } from '@sparkii/ui';
import { Button, Countdown, RiskBadge, SearchIcon } from '@sparkii/ui';
import type { ShellAgent, ShellSession, ScreenId } from '../shell/Shell.js';
import type { ApprovalProposalLike } from '../trust/types.js';
import { present } from '../trust/present.js';
import {
  collectWorkItems,
  formatDateLabel,
  formatWorkTime,
  greetingForHour,
  groupAgentsBySurface,
  initialOf,
  pickContinueWork,
  sortRecentWork,
  summarizeAgentRuntime,
  summarizeAgentWork,
  type WorkItem,
} from './home-model.js';
import './home.css';

export interface HomeViewProps {
  userName: string;
  agents: ShellAgent[];
  /** 按 agentId 隔离的会话目录（App 的 sessions，原样传入，不做二次加工）。 */
  sessions?: Record<string, ShellSession[]>;
  runtimePool?: RuntimePoolSummary;
  pendingApprovals: ApprovalProposalLike[];
  /**
   * 会话目录是否已首次返回（App 在第一次 listChatSessions 成功后置 true）。
   * false 时首页不画「还没有会话」这类空态，而是给骨架 —— 否则真机上前 2~3 秒
   * 看起来像「没有工作」。缺省视为已加载，不改变别的调用方。
   */
  sessionsLoaded?: boolean;
  timeoutMs?: number;
  /** 测试注入的「现在」；缺省用本机时间。 */
  now?: number;
  onNavigate(screen: ScreenId): void;
  onOpenSession?(agentId: string, sessionId: string): void;
  /** 「查看全部」：聚焦左栏会话搜索，不新造页面。 */
  onFocusSessionSearch?(): void;
}

const RECENT_LIMIT = 5;

type PaletteEntry = {
  key: string;
  kind: 'command' | 'agent' | 'session';
  label: string;
  hint: string;
  run(): void;
};

/**
 * 首页 = 开工工作台（设计说明 §2）：先继续，再处理，最后选择新工作。
 * 组件只组合区块，选择逻辑全部来自 home-model.ts 的纯函数。
 */
export function HomeView(props: HomeViewProps) {
  const { userName, agents, sessions = {}, sessionsLoaded = true, runtimePool, pendingApprovals, timeoutMs = 120000, now = Date.now(), onNavigate, onOpenSession, onFocusSessionSearch } = props;
  const sessionsLoading = sessionsLoaded === false;

  const work = useMemo(() => collectWorkItems(sessions, agents), [sessions, agents]);
  const continueWork = useMemo(() => pickContinueWork(work), [work]);
  const recent = useMemo(() => sortRecentWork(work, { limit: RECENT_LIMIT }), [work]);
  const groups = useMemo(() => groupAgentsBySurface(agents), [agents]);

  const [menu, setMenu] = useState<'none' | 'command' | 'new-work'>('none');
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const openWork = (item: WorkItem) => {
    if (onOpenSession) onOpenSession(item.agentId, item.sessionId);
    else onNavigate(item.agentId);
  };

  const startWork = (agentId: string) => {
    setMenu('none');
    onNavigate(agentId);
  };

  const queue = runtimePool?.queue ?? [];
  const pendingCount = pendingApprovals.length + queue.length;

  // 命令面板只搜三类东西：固定命令、已安装智能体、已加载到目录里的会话标题。
  const entries: PaletteEntry[] = [
    { key: 'cmd-approvals', kind: 'command', label: '打开审批中心', hint: '命令', run: () => onNavigate('approvals') },
    { key: 'cmd-audit', kind: 'command', label: '打开审计记录', hint: '命令', run: () => onNavigate('audit') },
    { key: 'cmd-settings', kind: 'command', label: '打开系统设置', hint: '命令', run: () => onNavigate('settings') },
    ...agents.map((agent) => ({
      key: `agent-${agent.id}`,
      kind: 'agent' as const,
      label: agent.name,
      hint: agent.surfaceType === 'chat' ? '对话工作面 · 新建' : '平台工作面 · 新建',
      run: () => onNavigate(agent.id),
    })),
    ...work.map((item) => ({
      key: `session-${item.agentId}-${item.sessionId}`,
      kind: 'session' as const,
      label: item.title,
      hint: `${item.agentName} · 会话`,
      run: () => openWork(item),
    })),
  ];

  const needle = query.trim().toLowerCase();
  const matches = needle
    ? entries.filter((entry) => `${entry.label} ${entry.hint}`.toLowerCase().includes(needle))
    : entries;

  useEffect(() => {
    if (menu !== 'command') setQuery('');
    setActiveIndex(0);
  }, [menu, query]);

  // Ctrl/Cmd+K 是设计契约里的命令入口；只在首页生效，不抢全局快捷键。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setMenu((cur) => (cur === 'command' ? 'none' : 'command'));
        return;
      }
      if (event.key === 'Escape') setMenu('none');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const onPaletteKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((i) => Math.min(matches.length - 1, i + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((i) => Math.max(0, i - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const entry = matches[activeIndex] ?? matches[0];
      if (!entry) return;
      setMenu('none');
      entry.run();
    }
  };

  return (
    <div className="home-workspace">
      <header className="home-head">
        <div className="home-greeting">
          <h1 data-testid="home-greeting">{greetingForHour(new Date(now).getHours())}，{userName || '你'}</h1>
          <p>
            {formatDateLabel(now)}
            {pendingCount > 0 ? ` · 今天有 ${pendingCount} 项待你处理` : ''}
          </p>
        </div>
        <div className="home-head-actions">
          <div className="home-command-wrap">
            <button
              type="button"
              className="home-command"
              aria-label="搜索或输入命令"
              aria-expanded={menu === 'command'}
              onClick={() => setMenu((cur) => (cur === 'command' ? 'none' : 'command'))}
            >
              <SearchIcon />
              <span className="home-command-copy">搜索或输入命令…</span>
              <span className="home-command-key">Ctrl K</span>
            </button>
            {menu === 'command' && (
              <div className="home-palette" role="dialog" aria-label="命令面板">
                <input
                  autoFocus
                  className="home-palette-input"
                  value={query}
                  placeholder="搜索命令、智能体或会话标题…"
                  aria-label="搜索命令、智能体或会话标题"
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={onPaletteKeyDown}
                />
                <div className="home-palette-list" role="listbox">
                  {matches.length === 0 && <p className="home-empty">没有匹配的命令、智能体或会话</p>}
                  {matches.map((entry, index) => (
                    <button
                      key={entry.key}
                      type="button"
                      role="option"
                      aria-selected={index === activeIndex}
                      className={`home-palette-item${index === activeIndex ? ' is-active' : ''}`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => { setMenu('none'); entry.run(); }}
                    >
                      <span className="home-palette-label">{entry.label}</span>
                      <span className="home-palette-hint">{entry.hint}</span>
                    </button>
                  ))}
                </div>
                <p className="home-palette-foot">只搜索命令、智能体与已加载的会话标题</p>
              </div>
            )}
          </div>
          <div className="home-command-wrap">
            <Button variant="primary" aria-expanded={menu === 'new-work'} onClick={() => setMenu((cur) => (cur === 'new-work' ? 'none' : 'new-work'))}>
              ＋ 新建工作
            </Button>
            {menu === 'new-work' && (
              <div className="home-palette home-new-work" role="dialog" aria-label="新建工作">
                <p className="home-section-label">选择一个智能体</p>
                <div className="home-new-work-list">
                  {agents.map((agent) => (
                    <button key={agent.id} type="button" className="home-palette-item" onClick={() => startWork(agent.id)}>
                      <span className="home-palette-label">{agent.name}</span>
                      <span className="home-palette-hint">{agent.surfaceType === 'chat' ? '新建会话' : '进入工作面'}</span>
                    </button>
                  ))}
                </div>
                {agents.length === 0 && <p className="home-empty">还没有安装智能体</p>}
              </div>
            )}
          </div>
        </div>
      </header>

      <div className="home-focus">
        <section className="home-card home-continue" aria-label="继续上次工作">
          {sessionsLoading ? (
            <>
              <div className="home-eyebrow">
                <span aria-hidden="true">↻</span>
                <span>继续上次工作</span>
              </div>
              <div className="home-skeleton" role="status" aria-label="正在加载会话">
                <span className="home-skeleton-line home-skeleton-line--title" />
                <span className="home-skeleton-line" />
              </div>
            </>
          ) : continueWork ? (
            <>
              <div className="home-eyebrow">
                <span aria-hidden="true">↻</span>
                <span>继续上次工作</span>
                <span aria-hidden="true">·</span>
                <span>{continueWork.agentName}</span>
              </div>
              <div className="home-continue-main">
                <div className="home-continue-copy">
                  <h2 className="home-continue-title" title={continueWork.title}>{continueWork.title}</h2>
                  <p className="home-continue-meta">
                    {continueWork.location ? `上次停在「${continueWork.location}」` : null}
                    {continueWork.location && formatWorkTime(continueWork.updatedAt, now) ? ' · ' : null}
                    {formatWorkTime(continueWork.updatedAt, now) ? `${formatWorkTime(continueWork.updatedAt, now)} 更新` : null}
                  </p>
                </div>
                <div className="home-continue-actions">
                  <Button variant="primary" onClick={() => openWork(continueWork)}>继续 →</Button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="home-eyebrow">开始第一项工作</div>
              <div className="home-continue-main">
                <div className="home-continue-copy">
                  <p className="home-continue-meta">
                    {agents.length > 0 ? '还没有可恢复的会话，选一个智能体开始。' : '还没有安装智能体，先完成安装再开始工作。'}
                  </p>
                </div>
                <div className="home-continue-actions">
                  {agents.slice(0, 3).map((agent) => (
                    <Button key={agent.id} variant="secondary" size="sm" onClick={() => startWork(agent.id)}>{agent.name}</Button>
                  ))}
                </div>
              </div>
            </>
          )}
        </section>

        <section className="home-card home-pending" aria-label="待你处理">
          <div className="home-card-head">
            <h2 className="home-card-title">
              待你处理
              {pendingCount > 0 && <span className="home-count">{pendingCount}</span>}
            </h2>
          </div>
          {pendingCount === 0 ? (
            <p className="home-empty">没有待你处理的事项</p>
          ) : (
            <div className="home-pending-list">
              {pendingApprovals.map((proposal) => {
                const vm = present(proposal);
                return (
                  <button key={proposal.id} type="button" className="home-pending-row" onClick={() => onNavigate('approvals')}>
                    <span className={`home-pending-icon${proposal.risk === 'high-risk' ? ' is-risk' : ''}`} aria-hidden="true">审</span>
                    <span className="home-pending-copy">
                      <span className="home-pending-name" title={vm.title}>{vm.title}</span>
                      <span className="home-pending-sub">{vm.subtitle ?? '待审批'}</span>
                    </span>
                    <span className="home-pending-meta">
                      {vm.chrome.showRisk && <RiskBadge risk={proposal.risk} />}
                      {vm.chrome.showCountdown && <Countdown until={proposal.createdAt + timeoutMs} className="home-countdown" />}
                    </span>
                  </button>
                );
              })}
              {queue.map((item) => (
                <div key={item.queueId} className="home-pending-row is-static">
                  <span className="home-pending-icon" aria-hidden="true">排</span>
                  <span className="home-pending-copy">
                    <span className="home-pending-name" title={item.label}>{item.label}</span>
                    <span className="home-pending-sub">{item.profileName} · 排队中</span>
                  </span>
                  <span className="home-pending-meta">第 {item.position} 位</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <div className="home-lower">
        <section className="home-card home-agents" aria-label="智能体">
          <div className="home-card-head">
            <h2 className="home-card-title">智能体</h2>
          </div>
          {groups.platform.length > 0 && (
            <>
              <p className="home-section-label">平台工作面</p>
              <div className="home-platform-grid">
                {groups.platform.map((agent) => {
                  const runtime = summarizeAgentRuntime(agent, runtimePool);
                  const summary = summarizeAgentWork(work, agent.id);
                  return (
                    <div key={agent.id} className="home-tile">
                      <button type="button" className="home-tile-main" data-testid={`agent-card-${agent.id}`} onClick={() => startWork(agent.id)} title={agent.name}>
                        <span className="home-tile-logo" aria-hidden="true">{initialOf(agent.name)}</span>
                        <span className="home-tile-copy">
                          <span className="home-tile-name">{agent.name}</span>
                          <span className={`home-tile-state home-tile-state--${runtime.tone}`}>{runtime.label}</span>
                          {summary && <span className="home-tile-desc" title={summary}>{summary}</span>}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="home-tile-new"
                        aria-label={`在${agent.name}开始新工作`}
                        onClick={() => startWork(agent.id)}
                      >
                        ＋
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}
          {groups.chat.length > 0 && (
            <>
              <p className="home-section-label">对话工作面</p>
              <div className="home-chat-grid">
                {groups.chat.map((agent) => {
                  const runtime = summarizeAgentRuntime(agent, runtimePool);
                  const summary = summarizeAgentWork(work, agent.id);
                  return (
                    <button key={agent.id} type="button" className="home-tile home-tile--chat" data-testid={`agent-card-${agent.id}`} onClick={() => startWork(agent.id)} title={agent.name}>
                      <span className="home-tile-logo" aria-hidden="true">{initialOf(agent.name)}</span>
                      <span className="home-tile-copy">
                        <span className="home-tile-name">{agent.name}</span>
                        <span className={`home-tile-state home-tile-state--${runtime.tone}`}>{runtime.label}</span>
                        {summary && <span className="home-tile-desc" title={summary}>{summary}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
          {agents.length === 0 && <p className="home-empty">还没有安装智能体</p>}
        </section>

        <section className="home-card home-recent" aria-label="最近会话">
          <div className="home-card-head">
            <h2 className="home-card-title">最近会话</h2>
            {work.length > RECENT_LIMIT && onFocusSessionSearch && (
              <button type="button" className="home-link" onClick={() => onFocusSessionSearch()}>查看全部 →</button>
            )}
          </div>
          {sessionsLoading ? (
            <div className="home-skeleton home-skeleton--rows" role="status" aria-label="正在加载会话">
              <span className="home-skeleton-row" />
              <span className="home-skeleton-row" />
              <span className="home-skeleton-row" />
            </div>
          ) : recent.length === 0 ? (
            <p className="home-empty">还没有会话</p>
          ) : (
            <div className="home-recent-list">
              {recent.map((item) => (
                <button
                  key={`${item.agentId}-${item.sessionId}`}
                  type="button"
                  className="home-recent-row"
                  onClick={() => openWork(item)}
                  title={`${item.title} · ${item.agentName}`}
                >
                  <span className="home-recent-icon" aria-hidden="true">{item.agentInitial}</span>
                  <span className="home-recent-copy">
                    <span className="home-recent-name">
                      {item.title}
                      {item.pinned && <span className="home-recent-pin">置顶</span>}
                    </span>
                    <span className="home-recent-meta">
                      <span>{item.agentName}</span>
                      {formatWorkTime(item.updatedAt, now) ? <><span aria-hidden="true">·</span><span>{formatWorkTime(item.updatedAt, now)}</span></> : null}
                    </span>
                  </span>
                  <span className="home-recent-go">继续</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

