/**
 * 会话内容事件：首条用户消息落盘，或一轮处理收尾。
 *
 * 侧栏 / 对话记录里的标题、首条消息摘要、活跃时间、排序全由 `listChatSessions`
 * 决定，所以这些事件到了就要重取一次目录；否则新会话会一直停在创建时的空行上
 * （`(no messages)` / 「新会话」），直到用户碰巧触发别的刷新（切换智能体 / 点历史）。
 * 流式期间每段文字都刷一遍盘没意义，所以只看用户消息和轮次收尾。
 *
 * 规则只放一份：壳层（App.tsx 的侧栏）与智能体 surface（标书写作的对话记录）
 * 必须用同一套判据，否则两边会一个刷新、一个不刷新。
 */
const SESSION_TURN_END_EVENTS = new Set(['agent_end', 'agent_settled']);

export function isSessionContentEvent(payload: unknown): boolean {
  const p = (payload ?? {}) as { type?: unknown; message?: { role?: unknown } };
  const type = String(p.type ?? '');
  if (SESSION_TURN_END_EVENTS.has(type)) return true;
  if (type !== 'message_start' && type !== 'message_end') return false;
  return String(p.message?.role ?? '') === 'user';
}
