import { describe, expect, it } from 'vitest';
import {
  containsWithSnapshot,
  findMatches,
  redactWithSnapshot,
  redactionVariants,
  registerTexts,
  snapshotFromParts,
  solveMarker,
} from '../src/redaction-core.js';

describe('redaction-core golden semantics', () => {
  it('keeps variant/newline/fragment/JSON escaping rules', () => {
    expect(redactionVariants('abc')).toEqual(['abc', 'abc']);
    const secret = 'a"\n雪😀b';
    const variants = redactionVariants(secret);
    expect(variants).toContain(secret);
    expect(variants).toContain(JSON.stringify(secret).slice(1, -1));
    expect(variants).toContain('a"');
    expect(variants).toContain('雪😀b');
    expect(variants).toContain(JSON.stringify('a"').slice(1, -1));
  });

  it('registers without mutating input snapshot and redacts longest matches first', () => {
    const base = snapshotFromParts([], [], false);
    const beforePatterns = base.patterns.length;
    const beforeChars = base.characters.size;
    const result = registerTexts(base, ['secret', 'secret-longer']);
    expect(beforePatterns).toBe(0);
    expect(beforeChars).toBe(0);
    expect(base.patterns).toHaveLength(0);
    expect(result.patternsChanged).toBe(true);
    expect(result.charactersChanged).toBe(true);
    expect(redactWithSnapshot(result.snapshot, 'x secret-longer y secret')).toBe('x [已删除] y [已删除]');
    expect(findMatches('secret-longer', result.snapshot.patterns)[0]!.length).toBe(13);
    expect(containsWithSnapshot(result.snapshot, 'x secret')).toBe(true);
  });

  it('rotates marker when candidate collides with registered characters/patterns', () => {
    const first = registerTexts(snapshotFromParts([], [], false), ['已删除']).snapshot;
    expect(solveMarker(first.patterns, first.characters)).not.toBe('[已删除]');
    const second = registerTexts(first, [first.marker]).snapshot;
    expect(second.marker).not.toBe(first.marker);
    expect(containsWithSnapshot(second, second.marker)).toBe(false);
  });

  it('verifies output and rejects explicit colliding marker', () => {
    const snapshot = registerTexts(snapshotFromParts([], [], false), ['[已删除]', 'secret']).snapshot;
    expect(() => redactWithSnapshot(snapshot, 'secret', '[已删除]')).toThrow('隐私脱敏输出仍包含登记模式');
  });

  it('validates snapshot parts strictly', () => {
    expect(() => snapshotFromParts([{ hash: 'bad', length: 1 }], [], false)).toThrow();
    expect(() => snapshotFromParts([{ hash: 'a'.repeat(64), length: 0 }], [], false)).toThrow();
    expect(() => snapshotFromParts([], ['Z'.repeat(64)], false)).toThrow();
  });
});
