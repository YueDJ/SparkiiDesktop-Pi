/**
 * Esc 在中文输入法里是"取消候选"，不是"关闭对话框"。键盘事件里两条通路都表示组字中：
 * 标准 `isComposing`，以及部分输入法/合成事件只给的 `keyCode === 229`。
 */
import { describe, it, expect } from 'vitest';
import { isComposing } from '../src/patterns/keys.js';

const event = (init: { isComposing?: boolean; keyCode?: number }) => init as unknown as Pick<KeyboardEvent, 'isComposing' | 'keyCode'>;

describe('isComposing', () => {
  it('reports a real composition through the standard flag', () => {
    expect(isComposing(event({ isComposing: true }))).toBe(true);
  });

  it('reports a real composition when only keyCode 229 is set', () => {
    expect(isComposing(event({ isComposing: false, keyCode: 229 }))).toBe(true);
    expect(isComposing(event({ keyCode: 229 }))).toBe(true);
  });

  it('lets a plain key through', () => {
    expect(isComposing(event({ isComposing: false, keyCode: 27 }))).toBe(false);
    expect(isComposing(event({}))).toBe(false);
  });
});
