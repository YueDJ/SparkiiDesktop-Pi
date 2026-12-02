/**
 * 白屏诊断埋点。
 *
 * 现场症状是「切智能体后整屏只剩主题底色」。在 React 里，渲染 / 副作用抛出的
 * 未捕获异常会卸载整棵树，body 就只剩 `--color-bg`；没有日志时无法区分
 * 「React 抛错」「chunk 加载失败」「渲染进程没了」。这里只打固定前缀、低频的
 * 结构化行，方便从 renderer console 直接 grep，不写轮询、不刷屏。
 *
 * 埋点本身绝不能影响界面：所有 console 调用都吞异常。
 */
const PREFIX = '[sparkii:diag]';

function stamp(): string {
  try {
    return new Date().toISOString();
  } catch {
    return '';
  }
}

/** 一条带时间戳的埋点。`event` 用短横线命名，ctx 只放定位所需字段。 */
export function diag(event: string, ctx: Record<string, unknown> = {}): void {
  try {
    console.info(`${PREFIX} ${event}`, JSON.stringify({ at: stamp(), ...ctx }));
  } catch {
    /* 埋点不能影响界面 */
  }
}

/** 带错误栈的埋点；栈截断，避免一行日志吞掉整个 console。 */
export function diagError(event: string, error: unknown, ctx: Record<string, unknown> = {}): void {
  const value = error instanceof Error ? error : new Error(String(error ?? ''));
  diag(event, { message: value.message, stack: (value.stack ?? '').slice(0, 2000), ...ctx });
}

/** 动态 import / chunk 加载失败的统一入口（preview 的 catch 里调用）。 */
export function diagChunkFailure(chunk: string, error: unknown): void {
  diagError('chunk-load-failed', error, { chunk });
}

let installed = false;

/**
 * 安装 renderer 级别的兜底埋点：window `error` 与 `unhandledrejection`。
 * 这两类不会让 React 卸载（所以不是白屏本身），但 chunk 404 / IPC 拒绝会在这里，
 * 下一次白屏时可以据此排除或确认。
 */
export function installRendererDiagnostics(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const seen = new Map<string, number>();
  const report = (kind: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error ?? '');
    const key = `${kind}:${message}`;
    const repeat = (seen.get(key) ?? 0) + 1;
    seen.set(key, repeat);
    // 同类签名只留前 5 条：一次坏循环可能产生成百上千条，不能让它刷屏。
    if (repeat > 5) return;
    diagError(kind, error, { repeat });
  };
  window.addEventListener('error', (event) => {
    const e = event as ErrorEvent;
    report('window-error', e.error ?? e.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    report('unhandled-rejection', (event as PromiseRejectionEvent).reason);
  });
}

/** 当前实际外观，只有两档；切主题时用来和白屏时刻对齐。 */
export function currentThemeName(): 'light' | 'dark' {
  try {
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}
