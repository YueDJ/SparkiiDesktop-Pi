import { useEffect, useRef } from 'react';
import type { PlatformLlmView, PlatformLocalFallback } from '../../electron/preload/api-types.js';
import { NoticeToast } from '../../shared/feedback/index.js';
import '../../shared/feedback/feedback.css';

export const PLATFORM_DISCONNECT_TITLE = '平台连接已断开';
export const PLATFORM_DISCONNECT_BODY = '无法连接平台，暂时无法使用平台模型。已登录状态与商机数据不会丢失。';
export const PLATFORM_LOCAL_FALLBACK_OFF_COPY = '管理员已关闭本地模型后备，请稍后重试或联系管理员';
export const PLATFORM_LOCAL_MODE_BAR_TEXT = '本地模型 · 用量不计入平台';
export const PLATFORM_RECOVERED_TOAST = '已恢复平台连接，切回平台模型';
export const PLATFORM_CONFIG_UNAVAILABLE_BAR_TEXT = '配置暂不可用，请稍后重试或联系管理员';

export interface PlatformDisconnectDialogProps {
  open: boolean;
  localFallback: PlatformLocalFallback;
  busy?: boolean;
  onRetry(): void;
  onUseLocal(): void;
  onClose(): void;
}

/** D 态断连弹窗：APP 内模态（无原生 dialog），可关闭（×/Esc/点遮罩）。 */
export function PlatformDisconnectDialog({
  open,
  localFallback,
  busy = false,
  onRetry,
  onUseLocal,
  onClose,
}: PlatformDisconnectDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const target = dialogRef.current?.querySelector<HTMLElement>('[data-autofocus], button:not([disabled])');
    target?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      closeRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);
  if (!open) return null;
  return (
    <div
      className="ui-fb bw-modal-backdrop"
      data-testid="platform-disconnect-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="bw-modal platform-disconnect-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={PLATFORM_DISCONNECT_TITLE}
        data-testid="platform-disconnect-dialog"
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="bw-modal-head">
          <b className="bw-modal-title">{PLATFORM_DISCONNECT_TITLE}</b>
          <button
            type="button"
            className="bw-modal-close"
            aria-label="关闭"
            data-testid="platform-disconnect-close"
            disabled={busy}
            onClick={onClose}
          >×</button>
        </div>
        <div className="bw-modal-body" data-testid="platform-disconnect-body">
          <p>{PLATFORM_DISCONNECT_BODY}</p>
          {localFallback === 'off' && (
            <p data-testid="platform-disconnect-fallback-off">{PLATFORM_LOCAL_FALLBACK_OFF_COPY}</p>
          )}
        </div>
        <div className="bw-modal-actions">
          <span className="bw-modal-actions-gap" />
          {localFallback !== 'off' && (
            <button
              type="button"
              className="bw-btn"
              data-testid="platform-disconnect-use-local"
              disabled={busy}
              onClick={onUseLocal}
            >配置本地模型</button>
          )}
          <button
            type="button"
            className="bw-btn bw-btn-primary"
            data-autofocus
            data-testid="platform-disconnect-retry"
            disabled={busy}
            onClick={onRetry}
          >重试</button>
        </div>
      </div>
    </div>
  );
}

/** 本地模式常驻状态条 / D 态关闭弹窗后的手动入口条。 */
export function PlatformLlmStatusStrip({
  view,
  localFallback,
  onOpenSettings,
  onRetry,
  onUseLocal,
}: {
  view: PlatformLlmView | undefined;
  localFallback: PlatformLocalFallback;
  onOpenSettings(): void;
  onRetry(): void;
  onUseLocal(): void;
}) {
  if (!view) return null;
  if (view.localMode) {
    return (
      <div className="platform-llm-status-strip" data-testid="platform-llm-status-strip">
        <button
          type="button"
          className="platform-llm-status-button"
          data-testid="platform-local-mode-bar"
          onClick={onOpenSettings}
        >{PLATFORM_LOCAL_MODE_BAR_TEXT}</button>
      </div>
    );
  }
  if (view.state === 'D') {
    return (
      <div className="platform-llm-status-strip platform-llm-status-strip--risk" data-testid="platform-llm-status-strip">
        <span data-testid="platform-llm-disconnected-bar-text">平台连接已断开</span>
        {localFallback === 'off' && (
          <span data-testid="platform-llm-disconnected-bar-off">{PLATFORM_LOCAL_FALLBACK_OFF_COPY}</span>
        )}
        <button type="button" className="bw-link-btn" data-testid="platform-llm-disconnected-retry" onClick={onRetry}>重试</button>
        {localFallback !== 'off' && (
          <button type="button" className="bw-link-btn" data-testid="platform-llm-disconnected-local" onClick={onUseLocal}>配置本地模型</button>
        )}
      </div>
    );
  }
  if (view.state === 'unavailable') {
    const copy = view.error?.code === 'config_unavailable' || !view.error?.message
      ? PLATFORM_CONFIG_UNAVAILABLE_BAR_TEXT
      : view.error.message;
    return (
      <div className="platform-llm-status-strip platform-llm-status-strip--risk" data-testid="platform-llm-unavailable-bar">
        <span data-testid="platform-llm-unavailable-bar-text">{copy}</span>
        {localFallback === 'off' && (
          <span data-testid="platform-llm-unavailable-bar-off">{PLATFORM_LOCAL_FALLBACK_OFF_COPY}</span>
        )}
        <button type="button" className="bw-link-btn" data-testid="platform-llm-unavailable-retry" onClick={onRetry}>重试</button>
        {localFallback !== 'off' && (
          <button type="button" className="bw-link-btn" data-testid="platform-llm-unavailable-local" onClick={onUseLocal}>配置本地模型</button>
        )}
      </div>
    );
  }
  return null;
}

export function PlatformLlmRecoveryToast({ show, onDismiss }: { show: boolean; onDismiss(): void }) {
  if (!show) return null;
  return (
    <NoticeToast
      text={PLATFORM_RECOVERED_TOAST}
      tone="ok"
      onDismiss={onDismiss}
      testId="platform-recovered-toast"
    />
  );
}
