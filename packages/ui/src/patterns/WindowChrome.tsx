import { useEffect, useMemo, useState } from 'react';
import { CloseIcon, MaximizeIcon, MinimizeIcon, WindowRestoreIcon } from '../icons/index.js';

/**
 * 无边框主窗口的窗口控制桥（Electron preload 暴露在 `window.sparkii`）。
 * 主窗口 Shell 与登录门共用同一套 hooks/按钮，避免登录页只剩一块没有窗口框的整屏内容。
 */
export interface SparkiiWindowApi {
  windowMinimize?: () => Promise<boolean> | boolean;
  windowToggleMaximize?: () => Promise<boolean> | boolean;
  windowClose?: () => Promise<boolean> | boolean;
  windowIsMaximized?: () => Promise<boolean>;
  on?: (channel: string, cb: (payload: unknown) => void) => () => void;
}

export function useWindowControls() {
  // preload bridge 每次访问 `window.sparkii` 都返回新代理：只读一次，
  // 否则 window-maximized 订阅与 windowIsMaximized 会被无谓重跑。
  const windowApi = useMemo(
    () => (globalThis as { window?: { sparkii?: SparkiiWindowApi } }).window?.sparkii,
    [],
  );
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!windowApi?.windowIsMaximized) return;
    const off = windowApi.on?.('window-maximized', (value) => setMaximized(!!value));
    windowApi.windowIsMaximized().then((value) => setMaximized(!!value)).catch(() => {});
    return () => off?.();
  }, [windowApi]);

  return {
    maximized,
    minimize: () => { void windowApi?.windowMinimize?.(); },
    toggleMaximize: () => { void windowApi?.windowToggleMaximize?.(); },
    close: () => { void windowApi?.windowClose?.(); },
  };
}

export interface WindowControlsProps {
  maximized: boolean;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export function WindowControls({ maximized, onMinimize, onToggleMaximize, onClose }: WindowControlsProps) {
  return (
    <div className="ui-window-controls">
      <button type="button" className="ui-window-btn" aria-label="最小化" onClick={onMinimize}>
        <MinimizeIcon />
      </button>
      <button
        type="button"
        className="ui-window-btn"
        aria-label={maximized ? '还原' : '最大化'}
        onClick={onToggleMaximize}
      >
        {maximized ? <WindowRestoreIcon /> : <MaximizeIcon />}
      </button>
      <button type="button" className="ui-window-btn ui-window-btn--close" aria-label="关闭" onClick={onClose}>
        <CloseIcon />
      </button>
    </div>
  );
}
