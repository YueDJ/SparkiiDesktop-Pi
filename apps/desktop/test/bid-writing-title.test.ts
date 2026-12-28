import { describe, expect, it } from 'vitest';
import { firstAssistantText, shortTitlePrompt } from '../agents/bid-writing/surface/title.js';

describe('bid-writing title fork [DONE] handling', () => {
  it('strips only platform provider trailing sentinels and keeps body/code/local text', () => {
    expect(firstAssistantText([
      { kind: 'message', role: 'assistant', text: '你好[DONE][DONE]', provider: 'sparkii-gateway' },
    ])).toBe('你好');
    expect(firstAssistantText([
      { kind: 'message', role: 'assistant', text: '你好[DONE]', provider: 'deepseek' },
    ])).toBe('你好[DONE]');
    expect(firstAssistantText([
      { kind: 'message', role: 'assistant', text: '结束标记是 [DONE]', provider: 'sparkii-gateway' },
    ])).toBe('结束标记是 [DONE]');
  });

  it('strips platform assistant trailing sentinels in shortTitlePrompt', () => {
    const prompt = shortTitlePrompt('用户句', '助手回答[DONE]', 'sparkii-gateway');
    expect(prompt).toContain('助手回答');
    expect(prompt).not.toContain('[DONE]');
    expect(shortTitlePrompt('用户句', '助手回答[DONE]', 'ollama')).toContain('助手回答[DONE]');
  });
});
