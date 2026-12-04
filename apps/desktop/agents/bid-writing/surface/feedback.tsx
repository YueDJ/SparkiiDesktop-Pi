/**
 * 界面反馈渠道 —— DESIGN.md「界面反馈渠道」的代码落地（一份实现，全标书工作台共用）。
 *
 * 判据只有一条：**这条提示要用户做什么？** 四个渠道各有去处，不许自创第五个：
 *
 *   1. 要用户决策 / 确认 → 模态或行内决策卡（自带明确按钮，不自动消失）。
 *   2. 只是进行中（生成中、导出中）→ `StatusSlot`：固定槽位，同一容器内换文本，
 *      容器高度恒定；**不许**「新插一行 → 页面整体上移」。
 *   3. 瞬时结果（成功 / 失败一句话）→ `NoticeToast`：`position: fixed` 浮层，
 *      3–6s 自动消失，可展开详情。
 *   4. 要用户读的明细（JSON、日志、图元源码、工具参数）→ `PayloadDialog`：
 *      主界面只留一行摘要 + 「详情」入口，明细进弹窗，带复制按钮。
 *
 * 两条硬规则（都踩过）：
 *  - 主内容区（正文 / 章节 / 对话流）内，任何临时提示都不许在无预留的情况下插入
 *    或移除造成垂直位移：`StatusSlot` 常驻占位，`NoticeStack` 走 fixed，不参与文档流。
 *  - 裸 JSON / 裸 payload 绝不进 UI：`oneLine()` 负责把一行摘要压到可读长度，
 *    `looksLikePayload()` 认出来的内容一律只给摘要 + 「详情」，原文进 `PayloadDialog`。
 *
 * 触发这件事的真实病灶：点正文里任一张图的「编辑图源」，`output/figures/<name>.json`
 * 的原文被当成一段普通 DOM 追加到工作台末尾（`.bw-modal-*` 当时一个 CSS 都没有），
 * 页面因此整体上移。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

export type FeedbackTone = 'info' | 'ok' | 'error';

/** 一行摘要的上限（超过就截断，全文进「详情」）。 */
const MAX_SUMMARY = 72;

/** 看起来是 JSON / payload / stack，而不是一句话。 */
export function looksLikePayload(text: string): boolean {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return false;
  // 多行且多行里有结构：日志、stack、格式化过的 JSON。
  if (trimmed.split(/\r?\n/).filter((line) => line.trim()).length > 3) return true;
  // `{"a":1}` / `[{…}]` / 夹在句子里的一段 JSON。
  const structural = (trimmed.match(/[{}[\]]/g) ?? []).length;
  return structural >= 2 && /["'][^"']*["']\s*:/.test(trimmed);
}

/**
 * 一行摘要：压平空白、按需截断；认出来是 payload 时**不搬运原文**，只说去哪看。
 * 状态条、toast 标题、弹窗摘要都走这里，保证同一条提示在各渠道口径一致。
 */
export function oneLine(text: string, max = MAX_SUMMARY): string {
  const raw = String(text ?? '');
  if (looksLikePayload(raw)) return `内容较长（${raw.trim().length} 字），点「详情」查看`;
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function copyText(text: string): Promise<void> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (clipboard?.writeText) return clipboard.writeText(text).catch(() => undefined);
  return Promise.resolve();
}

/**
 * 渠道 2：固定槽位状态条。
 *
 * **永远渲染**（空串也占位），所以提示出现 / 消失时容器高度不变、主内容零位移。
 * 一行 + 省略号；属于 payload 的内容只留摘要，原文交给 `onDetail` 打开弹窗。
 */
export function StatusSlot({
  text,
  tone = 'info',
  testId = 'status-slot',
  onDetail,
}: {
  text: string;
  tone?: FeedbackTone;
  testId?: string;
  onDetail?(full: string): void;
}) {
  const line = oneLine(text);
  const payload = looksLikePayload(text);
  // 保留 `bw-status` / `bw-status-<tone>` 这两个老类名：仓库里既有的用例按它们取
  // 状态栏文本与语义色。
  return (
    <span
      className={`bw-status bw-status-${tone} bw-status-slot bw-status-slot-${tone}`}
      data-testid={testId}
      data-empty={line ? 'false' : 'true'}
      role="status"
      aria-live="polite"
      title={text ? oneLine(text, 400) : undefined}
    >
      <span className="bw-status-slot-text">{line}</span>
      {payload && onDetail ? (
        <button type="button" className="bw-status-slot-more" data-testid={`${testId}-detail`} onClick={() => onDetail(text)}>
          详情
        </button>
      ) : null}
    </span>
  );
}

/** 渠道 3 / 4 的容器：`position: fixed`，不参与文档流，出现消失都不推挤正文。 */
export function NoticeStack({ children, testId = 'notice-stack' }: { children: ReactNode; testId?: string }) {
  return (
    <div className="bw-notice-stack" data-testid={testId}>
      {children}
    </div>
  );
}

/**
 * 渠道 3：瞬时结果 toast。
 *
 * 3–6s 自动消失（`ttlMs` 会被夹在这个区间）；用户展开「详情」时停下计时器——
 * 还在一行行读的时候被抽走是另一种突兀。详情就留在浮层里展开，不新增一行正文。
 */
export function NoticeToast({
  text,
  tone = 'info',
  detail,
  ttlMs = 5000,
  onDismiss,
  testId = 'notice-toast',
  children,
}: {
  text: string;
  tone?: FeedbackTone;
  detail?: string[];
  ttlMs?: number;
  onDismiss?(): void;
  testId?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const detailLines = detail ?? [];
  const hasDetail = detailLines.length > 0;
  useEffect(() => {
    if (open || !onDismiss) return;
    const ttl = Math.min(6000, Math.max(3000, ttlMs));
    const timer = setTimeout(onDismiss, ttl);
    return () => clearTimeout(timer);
  }, [open, onDismiss, ttlMs]);
  const copy = () => {
    void copyText(detailLines.join('\n') || text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className={`bw-notice-toast bw-notice-toast-${tone}`} role="status" data-testid={testId}>
      <div className="bw-notice-toast-head">
        <span className="bw-notice-toast-text" title={text}>{oneLine(text, 160)}</span>
        {hasDetail ? (
          <button
            type="button"
            className="bw-link-btn"
            data-testid={`${testId}-toggle`}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? '收起' : '详情'}
          </button>
        ) : null}
        {onDismiss ? (
          <button
            type="button"
            className="bw-notice-toast-close"
            data-testid={`${testId}-close`}
            aria-label="关闭提示"
            onClick={onDismiss}
          >×</button>
        ) : null}
      </div>
      {children}
      {open && hasDetail ? (
        <div className="bw-notice-toast-detail" data-testid={`${testId}-detail`}>
          <ul>
            {detailLines.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
          <button type="button" className="bw-link-btn" data-testid={`${testId}-copy`} onClick={copy}>
            {copied ? '已复制' : '复制全部'}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 渠道 4（+ 渠道 1 的载体）：明细弹窗。
 *
 * 摘要留主界面，原文进这里：`position: fixed` 的遮罩 + 定高滚动区，自带复制按钮。
 * `editable` 时开的是 textarea（图元源码要能改），否则是只读 `<pre>`。
 */
export function PayloadDialog({
  open,
  title,
  summary,
  payload,
  editable = false,
  onChange,
  onClose,
  actions,
  testId = 'payload-dialog',
  hint,
}: {
  open: boolean;
  title: string;
  summary?: string;
  payload: string;
  editable?: boolean;
  onChange?(next: string): void;
  onClose(): void;
  actions?: ReactNode;
  testId?: string;
  hint?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = useCallback(() => {
    void copyText(payload).then(() => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    });
  }, [payload]);
  if (!open) return null;
  return (
    <div className="bw-modal-backdrop" onClick={onClose}>
      <div
        className="bw-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="bw-modal-head">
          <b className="bw-modal-title">{title}</b>
          <button type="button" className="bw-modal-close" aria-label="关闭" data-testid={`${testId}-close`} onClick={onClose}>×</button>
        </div>
        {summary ? <div className="bw-modal-summary" data-testid={`${testId}-summary`}>{oneLine(summary, 200)}</div> : null}
        {hint ? <div className="bw-modal-hint">{hint}</div> : null}
        {editable ? (
          <textarea
            className="bw-modal-payload bw-figure-source"
            data-testid={`${testId}-payload`}
            value={payload}
            spellCheck={false}
            onChange={(event) => onChange?.(event.target.value)}
          />
        ) : (
          <pre className="bw-modal-payload" data-testid={`${testId}-payload`}>{payload}</pre>
        )}
        <div className="bw-modal-actions">
          <button type="button" className="bw-link-btn" data-testid={`${testId}-copy`} onClick={copy}>
            {copied ? '已复制' : '复制'}
          </button>
          <span className="bw-modal-actions-gap" />
          {actions}
          <button type="button" className="bw-btn" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
