import { describe, expect, it } from 'vitest';
import { stripTrailingDoneSentinels } from '../shared/trailing-sentinel.js';

describe('stripTrailingDoneSentinels', () => {
  it('platform source removes platform-appended trailing [DONE] sentinels', () => {
    expect(stripTrailingDoneSentinels('标题[DONE]', 'platform')).toBe('标题');
    expect(stripTrailingDoneSentinels('你好[DONE][DONE]', 'platform')).toBe('你好');
    expect(stripTrailingDoneSentinels('line\n[DONE]\n[DONE]\n', 'platform')).toBe('line');
    expect(stripTrailingDoneSentinels('[DONE]', 'platform')).toBe('');
    expect(stripTrailingDoneSentinels('{"a":1}[DONE]', 'platform')).toBe('{"a":1}');
  });

  it('unknown source only drops output that is entirely sentinel tokens', () => {
    expect(stripTrailingDoneSentinels('[DONE]')).toBe('');
    expect(stripTrailingDoneSentinels('[DONE][DONE]')).toBe('');
    expect(stripTrailingDoneSentinels('你好[DONE][DONE]')).toBe('你好[DONE][DONE]');
  });

  it('local provider text is never stripped', () => {
    expect(stripTrailingDoneSentinels('你好[DONE]', 'local')).toBe('你好[DONE]');
    expect(stripTrailingDoneSentinels('[DONE]', 'local')).toBe('[DONE]');
    expect(stripTrailingDoneSentinels('{"a":1}[DONE]', 'local')).toBe('{"a":1}[DONE]');
  });

  it('keeps legitimate body/code endings even when the source is platform', () => {
    expect(stripTrailingDoneSentinels('请解释 [DONE] 标记', 'platform')).toBe('请解释 [DONE] 标记');
    expect(stripTrailingDoneSentinels('结束标记是 [DONE]', 'platform')).toBe('结束标记是 [DONE]');
    expect(stripTrailingDoneSentinels('data: [DONE]', 'platform')).toBe('data: [DONE]');
    expect(stripTrailingDoneSentinels('```ts\nconst end = "[DONE]";\n```', 'platform'))
      .toBe('```ts\nconst end = "[DONE]";\n```');
    expect(stripTrailingDoneSentinels('```ts\nconsole.log(1)\n[DONE]', 'platform'))
      .toBe('```ts\nconsole.log(1)\n[DONE]');
    expect(stripTrailingDoneSentinels('~~~\ncode\n[DONE]', 'platform'))
      .toBe('~~~\ncode\n[DONE]');
    expect(stripTrailingDoneSentinels('正常文本', 'platform')).toBe('正常文本');
    expect(stripTrailingDoneSentinels('', 'platform')).toBe('');
  });
});
