/**
 * 输入法组字时 Esc / Enter / Space 都属于输入法，不是界面快捷键。
 *
 * 中文用户按 Esc 是"取消拼音候选"，同一组按键也会照样冒泡到对话框、toast、列表行的
 * onKeyDown 里 —— 只看 `event.key` 就会把整份草稿关掉。两条通路都算组字中：
 * 标准 `isComposing`，以及部分输入法/合成事件只给的 `keyCode === 229`。
 */
export function isComposing(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return event.isComposing || event.keyCode === 229;
}
