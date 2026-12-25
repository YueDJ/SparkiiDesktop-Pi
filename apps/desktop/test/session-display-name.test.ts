import { describe, expect, it } from 'vitest';
import { sessionDisplayName } from '../src/session-display-name.js';

describe('sessionDisplayName internal envelope filtering', () => {
  it('never uses a <skill ...> envelope as the sidebar title', () => {
    const name = sessionDisplayName({
      firstMessage: '<skill name="contract_review_group" location="C:/skills">\n# 合同审查\n...</skill>',
    });
    expect(name).not.toContain('<skill');
    expect(name).not.toContain('contract_review_group');
    expect(name).toBe('合同审核');
  });

  it('never uses a /skill: command envelope as the sidebar title', () => {
    const name = sessionDisplayName({
      firstMessage: '/skill:contract_review_group {"reviewId":"rv_1","groups":[]}',
    });
    expect(name).not.toContain('/skill:');
    expect(name).toBe('合同审核');
  });

  it('filters internal envelopes for other agents too (falls back to a neutral title)', () => {
    const name = sessionDisplayName({
      firstMessage: '<skill name="bid_writing_outline" location="C:/skills">body</skill>',
      updatedAt: Date.now(),
    });
    expect(name).not.toContain('<skill');
    expect(name).not.toContain('bid_writing_outline');
    expect(name.startsWith('新会话')).toBe(true);
  });

  it('recognizes command-name/local-command envelopes and bare contract_review commands', () => {
    expect(sessionDisplayName({
      firstMessage: '<command-name>/skill:contract_review_group</command-name>\n<command-message>contract_review_group</command-message>',
    })).toBe('合同审核');
    expect(sessionDisplayName({ firstMessage: '/contract_review_group {"groups":[]}' })).toBe('合同审核');
    const local = sessionDisplayName({ firstMessage: '<local-command-stdout>hidden</local-command-stdout>' });
    expect(local).not.toContain('local-command');
    expect(local).not.toContain('hidden');
  });

  it('still prefers real titles and trims normal first messages', () => {
    expect(sessionDisplayName({ title: '采购合同', firstMessage: '<skill name="x">' })).toBe('采购合同');
    expect(sessionDisplayName({ firstMessage: '帮我看看付款条款怎么改' })).toBe('帮我看看付款条款怎么改');
    expect(sessionDisplayName({
      title: '<skill name="contract_review_group">',
      firstMessage: '/skill:contract_review_group {}',
    })).toBe('合同审核');
  });
});
