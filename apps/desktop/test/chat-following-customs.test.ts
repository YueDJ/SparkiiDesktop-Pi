/**
 * 一次遍历的 `assistantId → 本轮 custom 行` 索引，必须与逐条前后扫描的旧实现逐字等价。
 *
 * 旧算法（审计 P1-4 之前 standard-chat.tsx 里的 `followingCustomsUntilMessage`）原样搬到这里当
 * 对照：它慢在「每条 assistant 都重扫一遍」，但它定义的语义就是契约（custom 折叠靠它）。
 */
import { describe, expect, it } from 'vitest';
import { createFollowingCustomsIndex } from '../src/surface/chat-following-customs.js';
import type { CustomSessionEntry, SessionEntry } from '../src/surface/contract.js';

function legacyFollowingCustoms(entries: SessionEntry[], start: number): CustomSessionEntry[] {
  const entry = entries[start];
  if (entry?.kind !== 'message' || entry.role !== 'assistant') return [];
  for (let j = start + 1; j < entries.length; j++) {
    const next = entries[j];
    if (next.kind === 'message' && next.role === 'assistant') return [];
    if (next.kind === 'message' && next.role === 'user') break;
  }
  let lo = 0;
  for (let j = start - 1; j >= 0; j--) {
    const candidate = entries[j];
    if (candidate?.kind === 'message' && candidate.role === 'user') {
      lo = j + 1;
      break;
    }
  }
  let hi = entries.length;
  for (let j = start + 1; j < entries.length; j++) {
    const candidate = entries[j];
    if (candidate?.kind === 'message' && candidate.role === 'user') {
      hi = j;
      break;
    }
  }
  const following: CustomSessionEntry[] = [];
  for (let j = lo; j < hi; j++) {
    if (entries[j].kind === 'custom') following.push(entries[j] as CustomSessionEntry);
  }
  return following;
}

const user = (id: string): SessionEntry => ({ kind: 'message', id, role: 'user', text: id, streaming: false });
const assistant = (id: string, streaming = false): SessionEntry => ({ kind: 'message', id, role: 'assistant', text: id, streaming });
const custom = (id: string): SessionEntry => ({ kind: 'custom', id, customType: 'demo', data: {} });
const tool = (id: string): SessionEntry => ({ kind: 'tool', id, toolName: 'read_file', input: {}, result: { ok: true } });

function expectParity(entries: SessionEntry[]) {
  const index = createFollowingCustomsIndex();
  index.update(entries);
  entries.forEach((entry, i) => {
    if (entry.kind !== 'message' || entry.role !== 'assistant') return;
    expect(index.get(entry.id), `entry ${i} (${entry.id})`).toEqual(legacyFollowingCustoms(entries, i));
  });
}

const FIXTURES: Record<string, SessionEntry[]> = {
  empty: [],
  'custom 在 assistant 之后': [user('u'), assistant('a'), custom('c1'), custom('c2')],
  'custom 在 assistant 之前': [user('u'), custom('c1'), assistant('a'), custom('c2')],
  '同轮两条 assistant：只有后一条带走 custom': [user('u'), assistant('a1'), custom('c1'), assistant('a2'), custom('c2')],
  '首条 user 之前的 custom 归第一轮': [custom('c0'), assistant('a1'), user('u'), assistant('a2')],
  '纯工具与事件混排': [user('u'), tool('t1'), assistant('a1'), custom('c1'), tool('t2'), custom('c2')],
  '多轮各自独立': [user('u1'), assistant('a1'), custom('c1'), user('u2'), assistant('a2'), custom('c2'), assistant('a3'), custom('c3')],
  '没有 custom 的轮': [user('u1'), assistant('a1'), user('u2'), assistant('a2'), custom('c2')],
  '只有 custom 没有 assistant': [user('u'), custom('c1'), user('u2')],
};

describe('followingCustoms 索引', () => {
  for (const [name, entries] of Object.entries(FIXTURES)) {
    it(`与旧算法一致：${name}`, () => expectParity(entries));
  }

  it('流式追加只处理尾条，历史 custom 归属不变', () => {
    const history: SessionEntry[] = [];
    for (let i = 0; i < 50; i++) history.push(user(`u${i}`), assistant(`a${i}`), custom(`c${i}`));
    const index = createFollowingCustomsIndex();
    index.update(history);
    expect(index.get('a0')).toEqual([custom('c0')]);

    // 同一轮里新出现一条 assistant：本轮的 custom 归它（旧算法同样如此）。
    let next = [...history, assistant('tail', true)];
    index.update(next);
    expect(index.get('a0')).toEqual([custom('c0')]);
    expect(index.get('tail')).toEqual([custom('c49')]);

    next = [...next, custom('tail-c')];
    index.update(next);
    expect(index.get('a0')).toEqual([custom('c0')]);
    expect(index.get('tail')).toEqual([custom('c49'), custom('tail-c')]);

    // 新的一条 user 关闭这一轮：custom 归属固化，后续追加不再改动它。
    next = [...next, user('u-next')];
    index.update(next);
    const frozen = index.get('tail');
    expect(frozen).toEqual([custom('c49'), custom('tail-c')]);
    next = [...next, assistant('a-next'), custom('c-next')];
    index.update(next);
    expect(index.get('tail')).toBe(frozen);
    expect(index.get('a-next')).toEqual([custom('c-next')]);
  });

  it('换会话（不是追加）时整表重建，不残留上一条会话的映射', () => {
    const first: SessionEntry[] = [user('u'), assistant('a'), custom('c')];
    const second: SessionEntry[] = [user('u2'), assistant('a2')];
    const index = createFollowingCustomsIndex();
    index.update(first);
    expect(index.get('a')).toEqual([custom('c')]);
    index.update(second);
    expect(index.get('a')).toEqual([]);
    expect(index.get('a2')).toEqual([]);
  });

  it('尾条追加时不再重扫历史：读取次数与新增条目数成正比', () => {
    const history: SessionEntry[] = [user('u0')];
    for (let i = 0; i < 500; i++) history.push(assistant(`a${i}`), custom(`c${i}`), tool(`t${i}`));

    const index = createFollowingCustomsIndex();
    let reads = 0;
    const measure = (update: () => void) => {
      const before = reads;
      update();
      return reads - before;
    };
    const probing = (entries: SessionEntry[]) => new Proxy(entries, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });

    expect(measure(() => index.update(probing(history)))).toBeGreaterThanOrEqual(history.length);
    // 同一份数组重来一遍：只是常数级前缀抽查，不重扫。
    expect(measure(() => index.update(history))).toBeLessThanOrEqual(6);
    // 同一引用、同一长度：直接返回，零读取。
    expect(measure(() => index.update(history))).toBe(0);
    // 尾部追加：只读新增的那一条（加常数级的前缀抽查）。
    expect(measure(() => index.update(probing(history)))).toBeLessThanOrEqual(6);

    let current = history;
    reads = 0;
    for (let tick = 0; tick < 10; tick++) {
      current = [...current, tool(`t-extra-${tick}`)];
      expect(measure(() => index.update(probing(current)))).toBeLessThanOrEqual(16);
    }
    // 线性：10 拍只读了常数级条数，而不是 10 × 1501。
    expect(reads).toBeLessThan(250);
  });
});
