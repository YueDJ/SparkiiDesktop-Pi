import type { CustomSessionEntry, SessionEntry } from './contract.js';

/** 没有跟随 custom 行时复用同一个空数组：props 引用稳定，memo 的行不会白重渲染。 */
const NONE: CustomSessionEntry[] = [];

export interface FollowingCustomsIndex {
  /**
   * 把索引推进到 `entries`。
   *
   * 同一数组直接返回；流式 tick（尾部同一条被换掉、或尾部追加）只处理新增的那几条，
   * 历史部分不再重扫；只有结构真的变了（换会话、压缩重开、中间插入）才重放当前轮或整表重建。
   */
  update(entries: readonly SessionEntry[]): void;
  /** 这条 assistant 在本轮里跟随的 custom 行（没有则空数组）。 */
  get(assistantId: string): CustomSessionEntry[];
}

/**
 * 结构相同 = 同一种条目、同一个 id。流式 tick 只换掉尾条的文本对象：id 与 kind 不变，
 * 所以整张表都不用重扫（旧实现是每条 assistant 前后各扫一遍）。
 */
function sameStructure(a: SessionEntry, b: SessionEntry): boolean {
  return a.kind === b.kind && a.id === b.id;
}

/**
 * 一次遍历预计算 `assistantId → 本轮跟随的 custom 行`。
 *
 * 语义与逐条前后扫描的旧实现逐字等价（`test/chat-following-customs.test.ts` 用旧算法当对照）：
 * 一轮 = 上一条 user 消息之后的全部条目；只有这一轮里**最后一条** assistant 消息拿到 custom 行，
 * 同轮更早的 assistant 返回空（已经被后一条接管）。
 */
export function createFollowingCustomsIndex(): FollowingCustomsIndex {
  /** 已经关闭的轮（该轮之后出现了新的 user 消息，数组不再增长）。 */
  const closed = new Map<string, CustomSessionEntry[]>();
  /** 尚未关闭的当前轮：轮到哪条 assistant、攒了哪些 custom、从第几条开始。 */
  let openAssistantId: string | null = null;
  let openCustoms: CustomSessionEntry[] = [];
  let segmentStart = 0;
  let source: readonly SessionEntry[] | null = null;
  let processed = 0;

  const consume = (entries: readonly SessionEntry[], from: number) => {
    for (let i = from; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.kind === 'message' && entry.role === 'user') {
        if (openAssistantId) closed.set(openAssistantId, openCustoms);
        openAssistantId = null;
        openCustoms = [];
        segmentStart = i + 1;
        continue;
      }
      if (entry.kind === 'message' && entry.role === 'assistant') {
        // 同轮又出现一条 assistant：custom 行归后一条，前一条退回空（不 publish）。
        openAssistantId = entry.id;
        continue;
      }
      if (entry.kind === 'custom') {
        // 数组不可变替换：已经交给 memo 行的引用不会被就地改写。
        openCustoms = [...openCustoms, entry];
      }
    }
    processed = entries.length;
  };

  const rebuild = (entries: readonly SessionEntry[]) => {
    closed.clear();
    openAssistantId = null;
    openCustoms = [];
    segmentStart = 0;
    consume(entries, 0);
  };

  return {
    update(entries) {
      if (entries === source && entries.length === processed) return;
      if (!source) {
        rebuild(entries);
        source = entries;
        return;
      }
      const overlap = Math.min(processed, entries.length);
      // 从尾部往前找第一处结构变化（同 kind 同 id 就是同一条）。流式 tick 只换尾条文本：
      // 第一次比较就命中相同结构，changeAt 直接等于 processed，一条历史都不重读。
      let changeAt = overlap;
      for (let i = overlap - 1; i >= 0; i--) {
        if (sameStructure(entries[i], source[i])) break;
        changeAt = i;
      }
      if (changeAt === processed) {
        // 结构没变：只处理新增尾条（流式 tick 常常一条都不加）。
        consume(entries, processed);
      } else if (changeAt >= segmentStart && entries[0] === source[0]) {
        // 变化落在当前这一轮里：只重放这一轮，已关闭的轮不动。
        openAssistantId = null;
        openCustoms = [];
        consume(entries, segmentStart);
      } else {
        rebuild(entries);
      }
      source = entries;
    },
    get(assistantId) {
      const hit = closed.get(assistantId);
      if (hit) return hit;
      return assistantId === openAssistantId ? openCustoms : NONE;
    },
  };
}
