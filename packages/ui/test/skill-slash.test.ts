/**
 * Skill names in this repo are snake_case (`explain_score`) while the destName grammar only
 * allowed dashes, so `/explain_score 解释` was truncated to `技能 · explain`. The grammar is
 * shared with every other agent, so instead of loosening it (and changing what `/a_b` means
 * everywhere) the parser takes the caller's skill list and matches the longest known name first.
 */
import { describe, it, expect } from 'vitest';
import { parseLeadingSkillSlash } from '../src/patterns/skill-slash.js';

const radarSkills = ['compare_tenders', 'explain_score', 'followup_draft'];

describe('parseLeadingSkillSlash with a known skill list', () => {
  it('parses a snake_case skill name that the destName grammar rejects', () => {
    expect(parseLeadingSkillSlash('/explain_score 解释当前匹配度', radarSkills))
      .toEqual({ name: 'explain_score', rest: '解释当前匹配度' });
    expect(parseLeadingSkillSlash('/explain_score', radarSkills)).toEqual({ name: 'explain_score', rest: '' });
  });

  it('keeps the single-whitespace rest contract', () => {
    expect(parseLeadingSkillSlash('/compare_tenders  两个商机', radarSkills))
      .toEqual({ name: 'compare_tenders', rest: ' 两个商机' });
    expect(parseLeadingSkillSlash('/followup_draft\n第二段', radarSkills))
      .toEqual({ name: 'followup_draft', rest: '第二段' });
  });

  it('requires a real boundary after the known name', () => {
    expect(parseLeadingSkillSlash('/explain_scorecard 说明', radarSkills)).toBeNull();
    expect(parseLeadingSkillSlash('/explain_score-extra 说明', radarSkills)).toBeNull();
  });

  it('prefers the longest known name when one is a prefix of another', () => {
    const known = ['explain', 'explain_score'];
    expect(parseLeadingSkillSlash('/explain_score 解释', known)).toEqual({ name: 'explain_score', rest: '解释' });
    expect(parseLeadingSkillSlash('/explain 解释', known)).toEqual({ name: 'explain', rest: '解释' });
  });

  it('still accepts dash names and falls back to the grammar for unknown tokens', () => {
    expect(parseLeadingSkillSlash('/brainstorming 帮我拆', radarSkills))
      .toEqual({ name: 'brainstorming', rest: '帮我拆' });
    expect(parseLeadingSkillSlash('/unknown_skill x', radarSkills)).toBeNull();
    expect(parseLeadingSkillSlash('/usr/local/bin', radarSkills)).toBeNull();
  });

  it('leaves the no-list behaviour of other agents untouched', () => {
    expect(parseLeadingSkillSlash('/explain_score 解释')).toBeNull();
    expect(parseLeadingSkillSlash('/contract_risk_review')).toBeNull();
    expect(parseLeadingSkillSlash('/brainstorming')).toEqual({ name: 'brainstorming', rest: '' });
  });

  it('ignores an empty or malformed skill list', () => {
    expect(parseLeadingSkillSlash('/explain_score x', [])).toBeNull();
    expect(parseLeadingSkillSlash('/explain_score x', ['', ' ', '/explain_score'])).toBeNull();
  });
});
