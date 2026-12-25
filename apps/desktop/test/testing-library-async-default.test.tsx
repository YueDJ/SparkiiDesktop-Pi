import { waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

describe('Testing Library 异步默认等待上限', () => {
  it('默认 waitFor 能跨过旧的 1s 上限，在 >1s 后才成功', async () => {
    const startedAt = Date.now();
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
    }, 1300);
    try {
      await waitFor(() => expect(settled).toBe(true));
      // 旧默认（1000ms）会在 settled 变 true 之前超时；新默认（5000ms）必须等到它。
      expect(Date.now() - startedAt).toBeGreaterThan(1000);
    } finally {
      clearTimeout(timer);
    }
  }, 10_000);
});
