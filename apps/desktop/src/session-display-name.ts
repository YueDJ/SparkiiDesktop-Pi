/**
 * 会话显示名（侧栏 / 顶栏 / 项目会话行共用一份规则）。
 *
 * 单独成模块是为了让自定义 surface 能直接引到这里：它原先住在 `App.tsx`，
 * surface 反向 import `App.js` 就形成
 * `App → surface-registry → surface → App` 的模块环。规则本身与 App 无关，
 * 只依赖主进程目录 API 的字段，所以放在壳层之外更干净，也保证标题只有一处真源。
 */

/**
 * 主进程 `listChatSessions` 给「还没有任何消息」的会话填的占位首条消息
 * （`electron/main/ipc.ts`）。它只是目录 API 的标记，绝不该变成界面标题。
 */
const NO_MESSAGES_FIRST_MESSAGE = '(no messages)';

/** 空会话的辅助信息：新会话只补相对时间，让「刚建的」和「几天没动的」能区分。
 *  导出是给自定义 surface 的历史列表用的：相对时间只有这一份口径，别在别处再写一套。 */
export function relativeTimeLabel(updatedAt?: number, now = Date.now()): string {
  const at = Number(updatedAt) || 0;
  const diff = now - at;
  if (!at || diff < 0) return '';
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(at).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

/** `sessionDisplayName` 的输入：目录 API 里与会话名相关的字段（全部可选）。 */
export interface SessionDisplayNameInput {
  title?: string;
  firstMessage?: string;
  updatedAt?: number;
  empty?: boolean;
}

/**
 * Pi 会把 skill/斜杠命令信封原样存进首条用户消息（例如
 * `<skill name="contract_review_group" ...>...` 或 `/skill:contract_review_group {...}`）。
 * 这些是内部协议文本，绝不能被当成会话标题展示；其他智能体同理。
 */
function isInternalSkillEnvelope(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^<skill\b/i.test(trimmed)) return true;
  if (/^\/skill:/i.test(trimmed)) return true;
  if (/^<command-(name|message)\b/i.test(trimmed)) return true;
  if (/^<local-command-/i.test(trimmed)) return true;
  if (/^\/contract_review[a-z0-9_-]*(?:\s|$)/i.test(trimmed)) return true;
  return false;
}

function internalSkillName(text: string): string | null {
  const trimmed = text.trim();
  const attr = /^<skill\b[^>]*\bname\s*=\s*["']?([^"'\s>]+)/i.exec(trimmed);
  if (attr?.[1]) return attr[1];
  const slash = /^\/skill:([^\s]+)/i.exec(trimmed);
  if (slash?.[1]) return slash[1];
  const bareContract = /^\/(contract_review[a-z0-9_-]*)(?:\s|$)/i.exec(trimmed);
  if (bareContract?.[1]) return bareContract[1];
  const commandInner = /^<command-name>\s*\/?(?:skill:)?\/?([^\s<]+)/i.exec(trimmed);
  if (commandInner?.[1]) return commandInner[1];
  return null;
}

function fallbackForInternalEnvelope(text: string | undefined): string | null {
  if (!text || !isInternalSkillEnvelope(text)) return null;
  const skill = internalSkillName(text);
  if (skill && /^contract_review/i.test(skill)) return '合同审核';
  return null;
}

/**
 * 侧栏 / 顶栏的会话显示名，只读派生，不回写任何地方。优先级：
 * 1. `title`：Pi jsonl 的会话名（用户改名或 Agent 公布，唯一真相）；
 * 2. 首条用户消息摘要：会话已经聊过、但还没有名字时的兜底（过滤内部 skill 信封）；
 * 3. 「新会话 · 相对时间」：还没聊过的空会话（投标撰写这类项目会话在
 *    第 1 项上已经有项目名，不会走到这里）。
 * 绝不显示内部 id、UUID 片段、`(no messages)` 占位符或裸时间戳当标题。
 */
export function sessionDisplayName(s: SessionDisplayNameInput): string {
  const title = typeof s.title === 'string' ? s.title.trim() : '';
  if (title && !isInternalSkillEnvelope(title)) return title;
  const firstMessage = typeof s.firstMessage === 'string' ? s.firstMessage.trim() : '';
  if (
    firstMessage
    && firstMessage !== NO_MESSAGES_FIRST_MESSAGE
    && s.empty !== true
    && !isInternalSkillEnvelope(firstMessage)
  ) {
    return firstMessage.slice(0, 20);
  }
  const internalFallback = fallbackForInternalEnvelope(title) ?? fallbackForInternalEnvelope(firstMessage);
  if (internalFallback) return internalFallback;
  const relative = relativeTimeLabel(s.updatedAt);
  return relative ? `新会话 · ${relative}` : '新会话';
}
