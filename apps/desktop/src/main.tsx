import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import '@sparkii/ui/styles.css';
import './styles.css';
import { initTheme } from './shell/theme.js';
import { RootErrorBoundary } from './shell/error-boundary.js';
import { installRendererDiagnostics } from './platform/surface-diagnostics.js';

initTheme();
// 先装 renderer 埋点再挂载：白屏发生在第一帧时也要留下 uncaught error / rejection。
installRendererDiagnostics();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);
