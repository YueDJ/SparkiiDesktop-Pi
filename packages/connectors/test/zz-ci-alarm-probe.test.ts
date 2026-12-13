import { describe, expect, it } from 'vitest';

// 故意失败：用于验证「main CI 红了」自动化真的会响（2026-12-13，item 217）
describe('ci alarm probe', () => {
  it('always fails', () => {
    expect(1).toBe(2);
  });
});
