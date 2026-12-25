import type { ReactNode } from 'react';
import { WindowControls, useWindowControls } from '@sparkii/ui';
import './login-gate.css';

/**
 * 登录门与首屏加载态共用的无边框窗口框：主窗口是 `frame: false`，原生标题栏不存在，
 * 所以登录门也必须自带可拖拽标题栏与最小化/最大化/关闭按钮，不能只靠 Shell 顶栏。
 */
export function LoginWindowFrame({ children }: { children: ReactNode }) {
  const { maximized, minimize, toggleMaximize, close } = useWindowControls();

  return (
    <div className="platform-gate-frame" data-testid="platform-window-frame">
      <header
        className="ui-topbar platform-gate-titlebar"
        data-testid="platform-titlebar"
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement).closest('button')) return;
          toggleMaximize();
        }}
      >
        <div className="platform-gate-titlebar-left">
          <span className="platform-gate-titlebar-brand">Sparkii</span>
          <span className="platform-gate-titlebar-sub">平台登录</span>
        </div>
        <WindowControls
          maximized={maximized}
          onMinimize={minimize}
          onToggleMaximize={toggleMaximize}
          onClose={close}
        />
      </header>
      {children}
    </div>
  );
}
