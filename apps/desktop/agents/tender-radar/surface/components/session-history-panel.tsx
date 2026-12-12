import { isComposing } from '@sparkii/ui';

/** 历史列表里的一行：标题、相对时间、最后使用的上下文。 */
export interface SessionHistoryRow {
  id: string;
  title: string;
  when: string;
  /** 最后使用的上下文（不是「当时的」）：商机标题 / 「某商机（已不可用）」/「未知」。 */
  context: string;
  active: boolean;
}

/**
 * 历史对话列表（一行布局放在 ⋯ 浮层里，两行布局是行 1「历史」按钮的浮层）。
 *
 * 列表本身只负责画与选中：数据由宿主 `listChatSessions` 现读现给（不缓存副本），
 * 点一行只回到宿主的采用路径（restoreFrame → focusSession / openSession），
 * 这里绝不直接切 `effectiveSessionId` —— 那会绕过隐私账本核对。
 *
 * 键盘：Esc / 外层浮层管；这里的 Enter 要过 `isComposing`（@sparkii/ui）——
 * 输入法组字中的 Enter 是「确认候选」，不是「打开这条会话」。
 */
export function SessionHistoryPanel({
  rows,
  loading,
  error,
  onPick,
}: {
  rows: SessionHistoryRow[];
  loading: boolean;
  error: string | null;
  onPick(sessionId: string): void;
}) {
  return <div className="chat-history" data-testid="session-history">
    <span className="chat-head-label">历史对话</span>
    {error ? <p className="chat-history-state" role="alert">{error}</p> : null}
    {!error && loading ? <p className="chat-history-state">正在读取历史对话…</p> : null}
    {!error && !loading && rows.length === 0 ? <p className="chat-history-state">还没有历史对话</p> : null}
    {rows.length > 0 ? <div className="chat-history-list" role="menu" aria-label="历史对话">
      {rows.map((row) => <button
        key={row.id}
        type="button"
        role="menuitem"
        className="chat-history-item"
        data-testid="session-history-item"
        data-history-item={row.id}
        data-session-id={row.id}
        data-active={row.active ? 'true' : 'false'}
        aria-current={row.active ? 'true' : undefined}
        title={`${row.title} · ${row.when} · ${row.context}`}
        onClick={() => onPick(row.id)}
        onKeyDown={(event) => { if (event.key === 'Enter' && isComposing(event.nativeEvent)) event.preventDefault(); }}
      >
        <span className="chat-history-title">{row.title}</span>
        <span className="chat-history-meta">
          <span className="chat-history-time">{row.when}</span>
          <span className="chat-history-context">{row.context}</span>
        </span>
      </button>)}
    </div> : null}
  </div>;
}
