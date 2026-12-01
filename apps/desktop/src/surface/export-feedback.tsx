import { useCallback, useRef, useState, type CSSProperties } from 'react';
import { useErrors } from '@sparkii/ui';

/**
 * 导出的三态反馈（idle / busy / ok / error）。
 *
 * 合同与采购两个 surface 导出的是同一种东西（renderer 里生成 docx，再交给
 * 主进程审批落盘），所以失败反馈也必须只有一套：
 * - 按钮在 busy 时禁用并改文案，结束后无论如何都回到可点；
 * - 失败写一份进错误中心（`useErrors`），同时在按钮旁留一行可读原因 + 「重试」；
 * - 成功给一句「已导出 …」，不用再弹 notice。
 *
 * 早先每个 surface 各写一份（合同吞掉 reject、采购的 async IIFE 没有 try），
 * 于是导出失败对用户完全静默。这里把状态机、错误文案、重试都收在一处。
 */
export type ExportPhase = 'idle' | 'busy' | 'ok' | 'error';

export interface ExportFeedbackValue {
  phase: ExportPhase;
  busy: boolean;
  /** 失败原因（已脱敏）；非 error 态为空串。 */
  error: string;
  /** 成功文案；非 ok 态为空串。 */
  okText: string;
  /** 跑一次导出；返回是否成功。失败不会抛出，调用方不必再包 try。 */
  run(task: () => void | Promise<void>, okText?: string): Promise<boolean>;
  /** 用上一次的任务重试。 */
  retry(): void;
  /** 收起反馈（切换会话、重新合并报告时用）。 */
  dismiss(): void;
}

/**
 * 主进程的错误信息会带上 URL / 头部片段，极端情况下可能混进 Key。
 * 导出失败只需要说清「为什么」，不该把凭据原文写进错误中心和界面。
 */
export function redactSecret(text: string): string {
  return text
    .replace(/(Bearer\s+)[^\s,;"']+/gi, '$1***')
    .replace(/\b(sk|pk|key)-[A-Za-z0-9_-]{6,}/gi, '$1-***')
    .replace(/((?:api[-_]?key|x-api-key)["'\s:=]+)[^\s,;"']+/gi, '$1***');
}

export function exportFailureMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const text = redactSecret(raw).trim();
  if (!text) return '导出失败：未能写入文件，请重试';
  if (text.startsWith('导出')) return text;
  return `导出失败：${text}`;
}

export function useExportFeedback(source: string): ExportFeedbackValue {
  const { reportError } = useErrors();
  const [phase, setPhase] = useState<ExportPhase>('idle');
  const [error, setError] = useState('');
  const [okText, setOkText] = useState('');
  // 代际：切会话/重复点击时，晚到的旧结果不得覆盖新状态。
  const generation = useRef(0);
  const lastTask = useRef<{ task: () => void | Promise<void>; okText?: string } | null>(null);

  const exec = useCallback(async (
    task: () => void | Promise<void>,
    okTextForRun: string | undefined,
    gen: number,
  ): Promise<boolean> => {
    try {
      await task();
      if (gen !== generation.current) return true;
      setPhase('ok');
      setError('');
      setOkText(okTextForRun ?? '已导出');
      return true;
    } catch (e) {
      if (gen !== generation.current) return false;
      const message = exportFailureMessage(e);
      setPhase('error');
      setError(message);
      setOkText('');
      reportError(message, { source });
      return false;
    }
  }, [reportError, source]);

  const run = useCallback((task: () => void | Promise<void>, okTextForRun?: string) => {
    const gen = ++generation.current;
    lastTask.current = { task, okText: okTextForRun };
    setPhase('busy');
    setError('');
    setOkText('');
    return exec(task, okTextForRun, gen);
  }, [exec]);

  const retry = useCallback(() => {
    const last = lastTask.current;
    if (!last) return;
    void run(last.task, last.okText);
  }, [run]);

  const dismiss = useCallback(() => {
    generation.current += 1;
    // 换了会话就把上一次的任务一起丢掉：重试不能再往旧会话里写文件。
    lastTask.current = null;
    setPhase('idle');
    setError('');
    setOkText('');
  }, []);

  return { phase, busy: phase === 'busy', error, okText, run, retry, dismiss };
}

export interface ExportFeedbackLineProps {
  feedback: ExportFeedbackValue;
  testId?: string;
  className?: string;
}

/** 两个 surface 共用的一行反馈：错误带 `role="alert"` 与「重试」。 */
export function ExportFeedbackLine({ feedback, testId, className }: ExportFeedbackLineProps) {
  if (feedback.phase !== 'ok' && feedback.phase !== 'error') return null;
  const failed = feedback.phase === 'error';
  // 两个 surface 的按钮体系不同（ui-btn / 自有 .btn），共用行只用语义 token，
  // 不把样式再复制一份。
  const style: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    margin: 0,
    flexBasis: '100%',
    fontSize: 'var(--font-size-sm)',
    lineHeight: 1.5,
    color: failed ? 'var(--color-risk, #b42318)' : 'var(--color-textMuted, #667085)',
  };
  return (
    <p
      className={`export-feedback ${failed ? 'export-feedback--error' : 'export-feedback--ok'}${className ? ` ${className}` : ''}`}
      data-testid={testId}
      role={failed ? 'alert' : 'status'}
      style={style}
    >
      <span>{failed ? feedback.error : feedback.okText}</span>
      {failed ? (
        <button
          type="button"
          className="export-feedback-retry"
          onClick={feedback.retry}
          style={{ border: 0, background: 'none', padding: 0, font: 'inherit', color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}
        >重试</button>
      ) : null}
    </p>
  );
}
