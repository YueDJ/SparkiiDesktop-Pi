/**
 * 对话区常驻错误条：可见、不自动消失、可关闭、可重试，并显示问题编号（可复制）。
 * 模型超时 / 400 / 空响应 / 会话进程中断都走这里，绝不把正文已产出误报成成功回复。
 */
export interface ChatErrorBannerProps {
  id?: string;
  reason: string;
  problemCode?: string;
  traceId?: string;
  onDismiss(): void;
  onRetry?(): void;
  retryLabel?: string;
}

export function ChatErrorBanner({ id, reason, problemCode, traceId, onDismiss, onRetry, retryLabel = '重试' }: ChatErrorBannerProps) {
  return (
    <div className="chat-error-banner" role="alert" data-testid="chat-error-banner" data-error-id={id ?? ''}>
      <div className="chat-error-banner-body">
        <div className="chat-error-banner-reason">{reason}</div>
        <div className="chat-error-banner-meta">
          {problemCode ? (
            <button
              type="button"
              className="chat-error-banner-code"
              data-testid="chat-error-problem-code"
              title="复制问题编号"
              onClick={() => { try { void navigator.clipboard?.writeText(problemCode); } catch { /* ignore */ } }}
            >
              {problemCode}
            </button>
          ) : (
            <span className="chat-error-banner-code-fallback" data-testid="chat-error-problem-code-fallback">历史记录 · 该失败未保存问题编号</span>
          )}
          {traceId && <span className="chat-error-banner-trace">Trace {traceId.slice(0, 8)}</span>}
        </div>
      </div>
      <div className="chat-error-banner-actions">
        {onRetry && (
          <button type="button" className="ui-btn ui-btn--sm" data-testid="chat-error-retry" onClick={onRetry}>
            {retryLabel}
          </button>
        )}
        <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" aria-label="关闭错误提示" data-testid="chat-error-dismiss" onClick={onDismiss}>
          关闭
        </button>
      </div>
    </div>
  );
}
