import { useState } from 'react';
import { WarningIcon } from '../icons/index.js';

export interface ErrorNoticeProps {
  message: string;
  problemCode?: string | null;
  errorCode?: string | null;
  onClose?(): void;
  onRetry?(): void;
  onViewNotifications?(): void;
  onExport?(): void;
  retryLabel?: string;
  testId?: string;
}

/**
 * 常驻错误提示：不自动消失、可关闭；显示消息、问题编号（可复制）与可选错误码。
 * 用于诊断导出失败、设置保存失败、聊天/文档解析/更新失败等需要用户处理或反馈的错误。
 */
export function ErrorNotice({
  message, problemCode, errorCode, onClose, onRetry, onViewNotifications, onExport,
  retryLabel = '重试', testId = 'error-notice',
}: ErrorNoticeProps) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const copyCode = () => {
    if (!problemCode) return;
    try {
      const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (!clip || typeof clip.writeText !== 'function') {
        setCopyState('failed');
        return;
      }
      const result = clip.writeText(problemCode);
      if (result && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).then(
          () => setCopyState('copied'),
          () => setCopyState('failed'),
        );
      } else {
        setCopyState('copied');
      }
    } catch {
      setCopyState('failed');
    }
  };

  return (
    <div className="ui-error-notice" role="alert" aria-live="assertive" data-testid={testId}>
      <span className="ui-error-notice-icon" aria-hidden="true"><WarningIcon /></span>
      <div className="ui-error-notice-body">
        <div className="ui-error-notice-message">{message}</div>
        <div className="ui-error-notice-meta">
          {problemCode && (
            <>
              <span className="ui-error-notice-code-label">问题编号：</span>
              <code className="ui-error-notice-problem-code">{problemCode}</code>
              <button type="button" className="ui-btn ui-btn--sm" onClick={copyCode}>
                {copyState === 'copied' ? '已复制' : '复制编号'}
              </button>
              {copyState === 'failed' && <span className="ui-error-notice-copy-failed" role="status">复制失败，请手动选择编号复制</span>}
            </>
          )}
          {errorCode && <span className="ui-error-notice-error-code">错误码：{errorCode}</span>}
        </div>
      </div>
      <div className="ui-error-notice-actions">
        {onRetry && <button type="button" className="ui-btn ui-btn--sm" onClick={onRetry}>{retryLabel}</button>}
        {onExport && <button type="button" className="ui-btn ui-btn--sm" onClick={onExport}>导出诊断包</button>}
        {onViewNotifications && <button type="button" className="ui-btn ui-btn--sm" onClick={onViewNotifications}>查看通知</button>}
        {onClose && (
          <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" aria-label="关闭" onClick={onClose}>关闭</button>
        )}
      </div>
    </div>
  );
}
