import type { PrivacyFlags } from './model.js';

/**
 * 招标雷达的历史会话回访：每一条会话自己记着一份「私有内容入对话」的状态。
 *
 * 主进程只在 `privacy/sessions/<id>.json` 里记 {isolated, epoch, privacyRevision}（隐私版本 +
 * 是否已隔离），它不回答"这条会话当时开着哪几个开关"。所以面板在同一层的
 * `privacy/session-flags/<id>.json` 里记一份纯布尔值的账本：只有开/关两个标记，没有批注、
 * 联系人或商机正文，不越过本地私人数据（personal/store.json）的边界，也不新增 IPC。
 *
 * 采用规则：采用历史会话只会放宽设置、绝不收紧 —— 收紧会推进隐私版本，主进程的
 * sessionPromptGuard 会把刚采用的这条会话判成 SESSION_ISOLATED。因此 `next` 永远是
 * 当前开关与账本记录的并集；只要两者不同就先问用户（见 adoptionCopy）。
 */

export interface SessionPrivacyRecord extends PrivacyFlags { recordedAt: string }
export type AdoptionDecision = {
  /** 账本记录的状态和面板当前状态不一致：采用前必须先确认。 */
  differs: boolean;
  /** 采用后真正生效的设置（只会放宽）。 */
  next: PrivacyFlags;
  /** 采用后可以进入对话的私有内容。 */
  entering: string[];
  /** 确认框正文；differs 为 false 时为空串。 */
  copy: string;
};

const LABELS: ReadonlyArray<readonly [keyof PrivacyFlags, string]> = [
  ['privateModelAllowed', '我的商机'],
  ['personalContextAllowed', '我的补充'],
];

const flags = (value: { privateModelAllowed?: boolean; personalContextAllowed?: boolean }): PrivacyFlags => ({
  privateModelAllowed: value.privateModelAllowed === true,
  personalContextAllowed: value.personalContextAllowed === true,
});

/** 每条会话一份，路径与主进程的 privacy/sessions/<id>.json 同级。会话 id 一律转义。 */
export function sessionFlagsPath(sessionId: string): string {
  return `privacy/session-flags/${encodeURIComponent(sessionId)}.json`;
}

/** 账本损坏或不存在一律当"没有记录"处理：宁可多问一次，也不要读出一个瞎猜的状态。 */
export function parseSessionFlags(content: string | null | undefined): PrivacyFlags | null {
  if (typeof content !== 'string' || !content) return null;
  try {
    const value = JSON.parse(content) as Record<string, unknown> | null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.privateModelAllowed !== 'boolean' || typeof value.personalContextAllowed !== 'boolean') return null;
    return flags(value as { privateModelAllowed: boolean; personalContextAllowed: boolean });
  } catch { return null; }
}

export function serializeSessionFlags(current: PrivacyFlags, recordedAt: string): string {
  return JSON.stringify({ ...flags(current), recordedAt });
}

export function samePrivacy(a: PrivacyFlags, b: PrivacyFlags): boolean {
  return a.privateModelAllowed === b.privateModelAllowed && a.personalContextAllowed === b.personalContextAllowed;
}

/** 采用历史会话前要问的那句话：说明这次对话会把私有内容带进模型上下文。 */
export function adoptionCopy(recorded: PrivacyFlags, current: PrivacyFlags): string {
  const next = {
    privateModelAllowed: recorded.privateModelAllowed || current.privateModelAllowed,
    personalContextAllowed: recorded.personalContextAllowed || current.personalContextAllowed,
  };
  const entering = LABELS.filter(([key]) => next[key]).map(([, label]) => label);
  const opened = LABELS.filter(([key]) => next[key] && !current[key]).map(([, label]) => label);
  const recordedNames = LABELS.filter(([key]) => recorded[key]).map(([, label]) => label);
  if (recordedNames.length === 0) {
    // recorded 比当前更严（当时关着，而当前开着）：沿用当前设置，不能为了"对齐"去收紧
    // —— 收紧会推进隐私版本并把这条会话隔离掉。
    return `这条对话是在关闭私有内容的状态下进行的。采用后沿用当前设置（${entering.join('、')}可以进入对话），这次对话的私有内容会进入模型上下文。`;
  }
  return `这条对话是在「${recordedNames.join('」「')}可以进入对话」的状态下进行的。采用它会把这次对话的私有内容带进模型上下文${opened.length > 0 ? `，并打开「${opened.join('」「')}进入对话」` : ''}。`;
}

export function adoptionPrivacy(current: PrivacyFlags, recorded: PrivacyFlags | null): AdoptionDecision {
  if (!recorded) return { differs: false, next: flags(current), entering: [], copy: '' };
  if (samePrivacy(recorded, current)) return { differs: false, next: flags(current), entering: [], copy: '' };
  const next = {
    privateModelAllowed: recorded.privateModelAllowed || current.privateModelAllowed,
    personalContextAllowed: recorded.personalContextAllowed || current.personalContextAllowed,
  };
  return {
    differs: true,
    next,
    entering: LABELS.filter(([key]) => next[key]).map(([, label]) => label),
    copy: adoptionCopy(recorded, current),
  };
}
