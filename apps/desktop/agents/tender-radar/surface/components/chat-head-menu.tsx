import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { isComposing } from '@sparkii/ui';

export type ChatHeadSection = 'all' | 'privacy' | 'history';

const FOCUSABLE = 'button, select, input, textarea, a[href], [tabindex]:not([tabindex="-1"])';

/**
 * 头部那颗锁 / ⋯ 展开的设置浮层。
 *
 * 它承载一行布局放不下的东西：历史对话、详情级别与隐私明细（两个开关 + 说明文字）。
 * 两行布局里它只服务行 1 的「历史」按钮（section="history"）：第二行本身就是设置区。
 * 两条硬要求：
 *  - 从锁进来时焦点落在第一个隐私开关上（不是浮层第一项，更不是浮层容器）；
 *    从历史按钮进来时焦点落在第一行会话上；
 *  - Esc 在输入法组字中不关闭（@sparkii/ui 的 isComposing），关闭后焦点还给触发键。
 */
export function ChatHeadMenu({
  open,
  section,
  label,
  onClose,
  returnFocusRef,
  children,
}: {
  open: boolean;
  section: ChatHeadSection;
  label: string;
  onClose(): void;
  returnFocusRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const panel = panelRef.current;
    const focusables = () => [...(panel?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((element) => !element.hasAttribute('disabled'));
    // 从锁进来：焦点进两个开关（先开关后说明的顺序不改这件事）。
    const preferred = section === 'privacy'
      ? panel?.querySelector<HTMLElement>('[data-privacy-switch]')
      : section === 'history' ? panel?.querySelector<HTMLElement>('[data-history-item]') : null;
    (preferred ?? focusables()[0] ?? panel)?.focus();

    const close = (returnFocus: boolean) => {
      onClose();
      if (returnFocus) returnFocusRef.current?.focus();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (isComposing(event)) return;
        // 面板自己的 Esc 监听在 window 上：不拦住的话关浮层会顺手把整张面板关掉。
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusables();
      if (list.length === 0) return;
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === panel)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || panel?.contains(target)) return;
      // 触发键自己处理开/关：这里只关浮层，别在它点下去的那一刻抢焦点。
      if (returnFocusRef.current?.contains(target)) return;
      const hadFocus = Boolean(document.activeElement && panel?.contains(document.activeElement));
      close(hadFocus);
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, section, onClose, returnFocusRef]);

  if (!open) return null;
  return (
    <div
      ref={panelRef}
      className="chat-head-menu"
      role="dialog"
      aria-label={label}
      data-testid="chat-head-menu"
      data-section={section}
      tabIndex={-1}
    >
      {children}
    </div>
  );
}
