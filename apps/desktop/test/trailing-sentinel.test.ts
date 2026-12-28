import { describe, expect, it } from 'vitest';
import { stripTrailingDoneSentinels } from '../shared/trailing-sentinel.js';

describe('stripTrailingDoneSentinels', () => {
  it('removes one or more trailing [DONE] sentinels and trailing whitespace', () => {
    expect(stripTrailingDoneSentinels('标题[DONE]')).toBe('标题');
    expect(stripTrailingDoneSentinels('你好[DONE][DONE]')).toBe('你好');
    expect(stripTrailingDoneSentinels('line\n[DONE]\n[DONE]\n')).toBe('line');
    expect(stripTrailingDoneSentinels('[DONE]')).toBe('');
    expect(stripTrailingDoneSentinels('{"a":1}[DONE]')).toBe('{"a":1}');
  });

  it('keeps normal mentions of [DONE] in the body or code blocks', () => {
    expect(stripTrailingDoneSentinels('请解释 [DONE] 标记')).toBe('请解释 [DONE] 标记');
    expect(stripTrailingDoneSentinels('```ts\nconst end = "[DONE]";\n```')).toBe('```ts\nconst end = "[DONE]";\n```');
    expect(stripTrailingDoneSentinels('正常文本')).toBe('正常文本');
    expect(stripTrailingDoneSentinels('')).toBe('');
  });
});
