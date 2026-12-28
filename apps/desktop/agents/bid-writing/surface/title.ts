/**
 * FORKED 2026-11-23 from agents/general/surface/title.ts.
 * Bid-writing owns this copy; two-phase titles must not touch general chat.
 */
import { stripDoneSentinelsForProvider } from '../../../shared/trailing-sentinel.js';

type TitleEntry = {
  kind: string;
  role?: string;
  text?: string;
  streaming?: boolean;
  provider?: string;
};

export function placeholderOf(userText: string): string {
  const text = userText.trim();
  return text ? `标书 · ${text.slice(0, 16)}` : '标书对话';
}

function firstMessageEntry(entries: readonly TitleEntry[], role: 'user' | 'assistant'): { text: string; provider?: string } | undefined {
  for (const entry of entries) {
    if (entry.kind !== 'message' || entry.role !== role || entry.streaming) continue;
    const text = entry.text?.trim() ?? '';
    if (text) return { text, ...(entry.provider ? { provider: entry.provider } : {}) };
  }
  return undefined;
}

export function firstUserText(entries: readonly TitleEntry[]): string | undefined {
  return firstMessageEntry(entries, 'user')?.text;
}

export function firstAssistantText(entries: readonly TitleEntry[]): string | undefined {
  const entry = firstMessageEntry(entries, 'assistant');
  return entry === undefined ? undefined : stripDoneSentinelsForProvider(entry.text, entry.provider);
}

export function firstAssistantProvider(entries: readonly TitleEntry[]): string | undefined {
  return firstMessageEntry(entries, 'assistant')?.provider;
}

export function shortTitlePrompt(userText: string, assistantText: string, assistantProvider?: string): string {
  return [
    '请根据下面的对话写一个不超过20字的会话标题。',
    '只输出标题，不要解释，不要引号。',
    `用户：${userText}`,
    `助手：${stripDoneSentinelsForProvider(assistantText, assistantProvider)}`,
  ].join('\n');
}

export type TitleDecision =
  | { action: 'placeholder'; title: string }
  | { action: 'short'; prompt: string }
  | { action: 'none' };

export function decideTitle(input: {
  currentTitle?: string;
  firstUserText?: string;
  firstAssistantText?: string;
}): TitleDecision {
  const user = input.firstUserText?.trim();
  if (!user) return { action: 'none' };
  const current = input.currentTitle?.trim() ?? '';
  if (!current) return { action: 'placeholder', title: placeholderOf(user) };
  const assistant = input.firstAssistantText?.trim();
  if (assistant && current === placeholderOf(user)) {
    return { action: 'short', prompt: shortTitlePrompt(user, assistant) };
  }
  return { action: 'none' };
}
