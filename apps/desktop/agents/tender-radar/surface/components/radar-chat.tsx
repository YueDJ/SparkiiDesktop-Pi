import { useEffect, useRef, useState } from 'react';
import type { AgentSession } from '../../../../src/surface/contract.js';
import { Icon } from './icons.js';
import { isPrivate, type Opportunity } from '../model.js';

export function RadarChat({ item, session, open, onToggle, onSend, onStop, privacy, onPrivacy, busy, disabledReason }: {
  item: Opportunity | null; session: AgentSession; open: boolean; onToggle(): void; onSend(text: string): Promise<void>; onStop(): void;
  privacy: { privateModelAllowed: boolean; personalContextAllowed: boolean };
  onPrivacy(key: 'privateModelAllowed' | 'personalContextAllowed', value: boolean): void;
  busy: boolean; disabledReason?: string;
}) {
  const [draft, setDraft] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) listRef.current?.scrollTo({ top: listRef.current.scrollHeight }); }, [session.entries.length, session.streaming, open]);
  useEffect(() => { setDraft(''); }, [item?.id]);
  const locked = Boolean(item && isPrivate(item) && !privacy.privateModelAllowed);
  const send = async () => {
    const text = draft.trim();
    if (!text || locked || disabledReason) return;
    setDraft('');
    await onSend(text);
  };
  return <>
    <button className="chat-fab" aria-label="打开聊天" onClick={onToggle}><Icon name="chat" />聊天</button>
    <aside className={`chat-panel ${open ? 'chat-open' : ''}`} aria-label="招标雷达对话">
      <header className="chat-head"><div><strong>对话</strong><span className="context-chip">{item ? item.title : '当前列表'}</span></div><div className="chat-switches"><button className={`icon-btn ${privacy.privateModelAllowed ? 'active' : ''}`} title="我的商机" aria-label="我的商机" aria-pressed={privacy.privateModelAllowed} disabled={busy} onClick={() => onPrivacy('privateModelAllowed', !privacy.privateModelAllowed)}><Icon name="user" /></button><button className={`icon-btn ${privacy.personalContextAllowed ? 'active' : ''}`} title="我的补充" aria-label="我的补充" aria-pressed={privacy.personalContextAllowed} disabled={busy} onClick={() => onPrivacy('personalContextAllowed', !privacy.personalContextAllowed)}><Icon name="lock" /></button><button className="icon-btn chat-collapse" aria-label="收起聊天" onClick={onToggle}><Icon name="close" /></button></div></header>
      <div className="chat-context-line"><Icon name="lock" size={10} /><span>{privacy.privateModelAllowed ? '我的商机可进入对话' : '私人商机不进入对话'}{privacy.personalContextAllowed ? ' · 补充已启用' : ' · 补充未启用'}</span></div>
      <div className="chat-messages" ref={listRef} aria-live="polite">
        {session.entries.length === 0 ? <div className="chat-empty"><span className="empty-icon"><Icon name="spark" size={22} /></span><h3>从当前商机开始</h3><div className="chat-suggestions">{['解释当前匹配度', '对比列表前两个商机', '起草团队跟进话术'].map((text) => <button key={text} disabled={locked || Boolean(disabledReason)} onClick={() => void onSend(text)}>{text}</button>)}</div></div> : session.entries.map((entry) => entry.kind === 'message' ? <div className={`chat-message ${entry.role}`} key={entry.id}><span>{entry.role === 'assistant' ? '招标雷达' : '我'}</span><div>{entry.text}{entry.streaming ? <i className="stream-cursor" /> : null}</div></div> : entry.kind === 'event' ? <div className="chat-event" key={entry.id}>{entry.label}</div> : null)}
        {locked ? <div className="chat-locked"><Icon name="lock" />开启“我的商机”后可对话</div> : null}
      </div>
      <div className="chat-composer">{session.streaming ? <button className="btn small stop" onClick={onStop}>停止</button> : null}<textarea data-chat-input aria-label="对话内容" value={draft} disabled={locked || Boolean(disabledReason)} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send(); } }} placeholder={locked ? '我的商机未允许进入对话' : disabledReason ?? '询问当前商机…'} rows={3} /><div className="composer-foot"><span>Enter 发送 · Shift+Enter 换行</span><button className="send-btn" aria-label="发送" disabled={!draft.trim() || locked || Boolean(disabledReason) || busy} onClick={() => void send()}><Icon name="arrow" /></button></div></div>
    </aside>
  </>;
}
