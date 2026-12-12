import { useEffect, useRef } from 'react';
import { isComposing } from '@sparkii/ui';
import { Icon } from './icons.js';

/** Long enough to read a sentence, short enough not to sit on the corner of the screen. */
export const TOAST_TIMEOUT_MS = 4500;

/**
 * Business toasts expire on their own and answer Escape. The manual × stays for anyone who
 * wants it gone sooner; `onClose` is kept in a ref so a parent re-render cannot restart the timer.
 */
export function RadarToast({ message, onClose, timeoutMs = TOAST_TIMEOUT_MS }: { message: string; onClose(): void; timeoutMs?: number }) {
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const timer = setTimeout(() => onCloseRef.current(), timeoutMs);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Esc 在输入法里是"取消候选"，不该把正在读的提示关掉。
      if (isComposing(event)) return;
      // A dialog on top owns Escape; its own handler closes the dialog first.
      if (document.querySelector('[aria-modal="true"]')) return;
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => { clearTimeout(timer); window.removeEventListener('keydown', onKeyDown); };
  }, [message, timeoutMs]);
  return <div className="toast" role="status">{message}<button aria-label="关闭提示" onClick={() => onClose()}><Icon name="close" size={12} /></button></div>;
}
