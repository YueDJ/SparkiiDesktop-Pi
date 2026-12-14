import { isContextMode, type ContextMode, type PrivacyFlags } from './model.js';

/**
 * 招标雷达的历史会话回访：每一条会话自己记着一份「私有内容入对话」的状态。
 *
 * 主进程只在 `privacy/sessions/<id>.json` 里记 {isolated, epoch, privacyRevision}（隐私版本 +
 * 是否已隔离），它不回答"这条会话当时开着哪几个开关"。所以面板在同一层的
 * `privacy/session-flags/<id>.json` 里记一份账本：开/关两个布尔标记（采用前必须核对），
 * 加上最后用过的上下文模式与商机 id；没有批注、联系人、商机正文或对话行，
 * 不越过本地私人数据（personal/store.json）的边界；读写经主进程校验的 connectorLocalAction
 * （`session.flags.read/write`），renderer 不直接触碰主进程保留的 `privacy/` 路径。
 *
 * 采用规则：采用历史会话只会放宽设置、绝不收紧 —— 收紧会推进隐私版本，主进程的
 * sessionPromptGuard 会把刚采用的这条会话判成 SESSION_ISOLATED。因此 `next` 永远是
 * 当前开关与账本记录的并集；只要两者不同就先问用户（见 adoptionCopy）。
 */

/**
 * 会话里最后用过的上下文。历史列表显示的是「最后使用的」，不是「当时的」—— 当时是什么
 * 已经无法复原，写个猜测进去就是替用户编历史。只记模式与商机 id（一个标识符，不是正文），
 * 不越本地私人数据的边界。
 */
export interface LastContext { mode: ContextMode; tenderId?: string }
/** 一条会话的账本：隐私开关（采用前必须核对）+ 最后用过的上下文（历史列表显示用）。 */
export interface SessionFlagsRecord { privacy: PrivacyFlags; lastContext: LastContext | null }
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

/**
 * 账本损坏或不存在一律当"没有记录"处理：宁可多问一次，也不要读出一个瞎猜的状态。
 * `lastContext` 是后加的字段：缺了 / 形状不对只是「未知」，绝不影响隐私那两个布尔值的判读。
 */
export function parseSessionRecord(content: string | null | undefined): SessionFlagsRecord | null {
  if (typeof content !== 'string' || !content) return null;
  try {
    const value = JSON.parse(content) as Record<string, unknown> | null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.privateModelAllowed !== 'boolean' || typeof value.personalContextAllowed !== 'boolean') return null;
    return {
      privacy: flags(value as { privateModelAllowed: boolean; personalContextAllowed: boolean }),
      lastContext: parseLastContext(value.lastContext),
    };
  } catch { return null; }
}

/** 采用路径只关心隐私两个开关：读到的仍是 `PrivacyFlags`，语义与加 `lastContext` 之前一样。 */
export function parseSessionFlags(content: string | null | undefined): PrivacyFlags | null {
  return parseSessionRecord(content)?.privacy ?? null;
}

/** 认不出的模式（老记录、手改坏）当「没有记录」，不猜一个默认值。 */
export function parseLastContext(value: unknown): LastContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { mode?: unknown; tenderId?: unknown };
  if (!isContextMode(record.mode)) return null;
  const tenderId = typeof record.tenderId === 'string' && record.tenderId ? record.tenderId : undefined;
  return tenderId ? { mode: record.mode, tenderId } : { mode: record.mode };
}

/** `lastContext` 缺省时整条键都不写：老版本的账本形状原样保留。 */
export function serializeSessionFlags(current: PrivacyFlags, recordedAt: string, lastContext?: LastContext | null): string {
  return JSON.stringify({ ...flags(current), recordedAt, ...(lastContext ? { lastContext } : {}) });
}

/**
 * 历史列表里那一行「最后使用的上下文」。三种退化都要说清，不许默认成「当前列表」：
 *  - 商机还在本次加载的列表里 → 标题；
 *  - id 已删 / 不在这份列表里 → 「某商机（已不可用）」；
 *  - 记录里没有这个字段（老会话）→ 「未知」。
 */
export function historyContextLabel(lastContext: LastContext | null, tenderTitle: (tenderId: string) => string | undefined): string {
  if (!lastContext) return '未知';
  if (lastContext.mode === 'list') return '当前列表';
  if (lastContext.mode === 'none') return '不带上下文';
  const title = lastContext.tenderId ? tenderTitle(lastContext.tenderId)?.trim() : undefined;
  return title ? `商机：${title}` : '某商机（已不可用）';
}

/** 历史列表按最近使用倒序。宿主目录已经排过一次，这里再排一遍是为了「顺序」不依赖调用方。 */
export function sortSessionsRecentFirst<T extends { updatedAt?: number }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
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
