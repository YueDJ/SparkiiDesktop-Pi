import { useEffect, useRef, useState } from 'react';
import { isComposing } from '@sparkii/ui';
import type { ContextMode, ContextOption } from '../model.js';

/**
 * 头部那颗上下文 chip：点开是三项（当前商机 / 当前列表 / 不带上下文）。
 *
 * 为什么不用平台的 SelectMenu：这里要做三件平台下拉没做的事，且三件都是本面板的安全相关
 * 行为 —— 打开时焦点进第一项、Esc 在输入法组字中不关闭（@sparkii/ui 的 isComposing）、
 * 关闭时把焦点还给 chip。菜单贴着自己的触发键排布（不做 portal），因为卡片本身就是浮层，
 * 再套一层浮层只会让「点外部」多出第二种含义。
 */
export function ContextChip({
  value,
  label,
  options,
  onSelect,
}: {
  value: ContextMode;
  label: string;
  options: ContextOption[];
  onSelect(mode: ContextMode): void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const menu = menuRef.current;
    const items = () => [...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])') ?? [])];
    // 焦点进第一项（不是当前项）：打开下拉的人要的是“换一个”，不是“确认当前”。
    items()[0]?.focus();

    const closeAndReturnFocus = () => {
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 组字中的 Esc 是「取消候选」，不是关下拉：与面板、对话框读同一份 helper。
        if (isComposing(event)) return;
        // 面板自己的 Esc 监听在 window 上：不拦住的话关下拉会顺手把整张面板关掉。
        event.preventDefault();
        event.stopPropagation();
        closeAndReturnFocus();
        return;
      }
      if (event.key === 'Tab') { setOpen(false); return; }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const list = items();
      if (list.length === 0) return;
      event.preventDefault();
      const index = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = index < 0
        ? (event.key === 'ArrowDown' ? list[0] : list[list.length - 1])
        : list[(index + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length];
      next?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || wrapRef.current?.contains(target)) return;
      // 点外部关闭；只有焦点本来就在下拉里才把焦点抢回 chip（别抢用户正在点的那一处）。
      const hadFocus = Boolean(document.activeElement && wrapRef.current?.contains(document.activeElement));
      setOpen(false);
      if (hadFocus) triggerRef.current?.focus();
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open]);

  return (
    <div className="context-chip-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="context-chip"
        data-testid="context-chip"
        data-mode={value}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="context-chip-text">{label}</span>
        <svg className="context-chip-caret" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m8 10 4 4 4-4" /></svg>
      </button>
      {open ? (
        <div className="context-chip-menu" role="menu" aria-label="对话上下文" data-testid="context-chip-menu" ref={menuRef}>
          {options.map((option) => (
            <button
              key={option.mode}
              type="button"
              role="menuitemradio"
              aria-checked={option.mode === value}
              className="context-chip-item"
              data-mode={option.mode}
              disabled={option.disabled}
              title={option.label}
              onClick={() => {
                if (option.disabled) return;
                setOpen(false);
                triggerRef.current?.focus();
                onSelect(option.mode);
              }}
            >
              <span className="context-chip-item-text">{option.label}</span>
              {option.mode === value ? <span className="context-chip-check" aria-hidden="true">✓</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
