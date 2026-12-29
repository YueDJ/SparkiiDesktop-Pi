/**
 * 界面反馈渠道 —— DESIGN.md「界面反馈渠道」的代码落地（一份实现，两个 surface 共用）。
 *
 * 位置：`apps/desktop/shared/feedback/`。标书工作台（`agents/bid-writing`）与招标雷达
 * （`agents/tender-radar`）导入状态槽位**共用这一份**——不许各自复制一份「同形不同步」
 * 的实现。样式跟着组件走：`feedback.css` 与组件一起被引用，哪个 surface 用到就带哪份
 * 令牌（见该文件顶部的 `--fb-*` 层）。样式由两个 surface 的入口显式 import：
 * `agents/bid-writing/surface/index.tsx` 与 `agents/tender-radar/surface/index.tsx`。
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
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { isComposing } from '@sparkii/ui';
import { runWithLoading } from '../run-with-loading.js';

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
 * 一行摘要：压平空白、按需截断；认出来是 payload 时**不搬运原文**，只留一句摘要。
 * 状态条、toast 标题、弹窗摘要都走这里，保证同一条提示在各渠道口径一致。
 *
 * 这里**不写任何动作词**（旧版写过「点「详情」查看」，而渠道自己又渲染一个「详情」
 * 按钮，页面上就读成「…点「详情」查看 详情」）。动作只由按钮承担。
 */
export function oneLine(text: string, max = MAX_SUMMARY): string {
  const raw = String(text ?? '');
  if (looksLikePayload(raw)) return `内容较长（${raw.trim().length} 字）`;
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** 中间省略的路径：`output/…/fig-arch.json`（尾巴是文件名，比截断尾部有用）。 */
export function middleEllipsis(path: string, max = 52): string {
  const raw = String(path ?? '').trim();
  if (raw.length <= max) return raw;
  const tail = raw.slice(-Math.floor(max * 0.55));
  const head = raw.slice(0, max - tail.length - 1);
  return `${head}…${tail}`;
}

function copyText(text: string): Promise<void> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  // 拿不到剪贴板就是**没复制**：以前这里返回 `Promise.resolve()`，于是按钮照样
  // 显示「已复制」——用户粘出来是空的。拒绝异常，由调用点写成可见的失败。
  if (!clipboard?.writeText) return Promise.reject(new Error('剪贴板不可用'));
  return clipboard.writeText(text);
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
  action,
}: {
  text: string;
  tone?: FeedbackTone;
  testId?: string;
  onDetail?(full: string): void;
  /**
   * 次级动作（DESIGN.md 渠道 2 的修订）：例如导入超过 8s 时的「去标书写作」。
   * 只允许**一个**动作，且不许和渠道 3 的 `[打开]` 同时出现。
   */
  action?: ReactNode;
}) {
  const line = oneLine(text);
  const payload = looksLikePayload(text);
  // 保留 `bw-status` / `bw-status-<tone>` 这两个老类名：仓库里既有的用例按它们取
  // 状态栏文本与语义色。
  return (
    <span
      className={`ui-fb bw-status bw-status-${tone} bw-status-slot bw-status-slot-${tone}`}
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
      {action ? <span className="bw-status-slot-action">{action}</span> : null}
    </span>
  );
}

/**
 * 渠道 1：行内决策卡（不是模态，不自动消失）。
 *
 * 用在哪：F1（平台连接过期）/ F3（项目建好但工作台没打开）/ F5（平台或权限拒绝）。
 * 只做壳——主行、次行、按钮都由调用点从**码表**里取好的句子与动作传入，
 * 这里不拼任何业务文案（码表的唯一主人是 `bid-import.ts`）。
 */
export function DecisionCard({
  title,
  detail,
  tone = 'error',
  testId = 'decision-card',
  actions,
}: {
  title: string;
  detail?: string;
  tone?: FeedbackTone;
  testId?: string;
  actions?: ReactNode;
}) {
  return (
    <div className={`ui-fb bw-decision-card bw-decision-card-${tone}`} role="group" aria-label={title} data-testid={testId}>
      <div className="bw-decision-card-body">
        <b className="bw-decision-card-title" data-testid={`${testId}-title`}>{title}</b>
        {detail ? <span className="bw-decision-card-detail" data-testid={`${testId}-detail`}>{detail}</span> : null}
      </div>
      {actions ? <div className="bw-decision-card-actions">{actions}</div> : null}
    </div>
  );
}

/** 渠道 3 / 4 的容器：`position: fixed`，不参与文档流，出现消失都不推挤正文。 */
export function NoticeStack({ children, testId = 'notice-stack' }: { children: ReactNode; testId?: string }) {
  return (
    <div className="ui-fb bw-notice-stack" data-testid={testId}>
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
  paused = false,
  onDismiss,
  testId = 'notice-toast',
  children,
}: {
  text: string;
  tone?: FeedbackTone;
  detail?: string[];
  ttlMs?: number;
  /** External detail dialog is open: hold the auto-dismiss timer too. */
  paused?: boolean;
  onDismiss?(): void;
  testId?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const detailLines = detail ?? [];
  const hasDetail = detailLines.length > 0;
  useEffect(() => {
    if (open || paused || !onDismiss) return;
    const ttl = Math.min(6000, Math.max(3000, ttlMs));
    const timer = setTimeout(onDismiss, ttl);
    return () => clearTimeout(timer);
  }, [open, paused, onDismiss, ttlMs]);
  const copy = () => {
    // 复制没有 loading：要的是**结果**——成功「已复制」、失败就写着怎么自己复制。
    void runWithLoading(() => copyText(detailLines.join('\n') || text), {
      onValue: () => {
        setCopyFailed(false);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      onError: () => setCopyFailed(true),
    });
  };
  return (
    <div className={`ui-fb bw-notice-toast bw-notice-toast-${tone}`} role="status" data-testid={testId}>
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
            {copied ? '已复制' : copyFailed ? '复制失败，请手动选择文本复制' : '复制全部'}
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
 *
 * 三件“能被看出来”的事：遮罩（背景变暗、盖住顶栏）、卡片（surface 底 + 边框 + 圆角 +
 * 浮层阴影）、代码区（定高滚动 + mono）。行为：Esc / 点遮罩 / × 都能关；打开时背景不滚动；
 * 焦点进弹窗（`aria-modal`），关掉后回到触发它的那个按钮。
 */
export function PayloadDialog({
  open,
  title,
  meta,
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
  /** 标题下面那一行：文件路径（mono 小字，中间省略）。 */
  meta?: string;
  summary?: string;
  payload: string;
  editable?: boolean;
  onChange?(next: string): void;
  onClose(): void;
  actions?: ReactNode;
  testId?: string;
  /** ≤ 20 字的一句话提醒（给使用者看，不写实现细节）。 */
  hint?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  // 开：记住谁触发的、把焦点搬进弹窗、锁背景滚动；关：原封不动还回去。
  useEffect(() => {
    if (!open) return;
    returnFocusRef.current = (document.activeElement as HTMLElement | null) ?? null;
    const body = document.body;
    const previousOverflow = body.style.overflow;
    body.style.overflow = 'hidden';
    // 焦点进弹窗：可编辑的直接落在代码区（打开就是为了改），只读的落在×上。
    // 不用 `querySelector('button')`——第一个按钮是标题行的 ×，会让人以为焦点没进去。
    const target = dialogRef.current?.querySelector<HTMLElement>('textarea, pre[tabindex], .bw-modal-payload')
      ?? dialogRef.current?.querySelector<HTMLElement>('.bw-modal-close');
    target?.focus();
    return () => {
      body.style.overflow = previousOverflow;
      const back = returnFocusRef.current;
      returnFocusRef.current = null;
      if (!back || !back.isConnected) return;
      // 还焦点要等这一轮 commit 把弹窗（以及里面的焦点）真的摘掉：
      // 在清理函数里同步 focus() 会被紧接着的卸载再吹回 body。
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(() => { if (back.isConnected) back.focus(); });
      } else {
        back.focus();
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const copy = useCallback(() => {
    void runWithLoading(() => copyText(payload), {
      onValue: () => {
        setCopyFailed(false);
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1500);
      },
      onError: () => setCopyFailed(true),
    });
  }, [payload]);
  if (!open) return null;
  return (
    <div className="ui-fb bw-modal-backdrop" onClick={onClose} data-testid={`${testId}-backdrop`}>
      <div
        className="bw-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="bw-modal-head">
          <b className="bw-modal-title">{title}</b>
          <button type="button" className="bw-modal-close" aria-label="关闭" data-testid={`${testId}-close`} onClick={onClose}>×</button>
        </div>
        {meta ? <div className="bw-modal-meta" data-testid={`${testId}-meta`} title={meta}>{middleEllipsis(meta)}</div> : null}
        {summary ? <div className="bw-modal-summary" data-testid={`${testId}-summary`}>{oneLine(summary, 200)}</div> : null}
        {hint ? <div className="bw-modal-hint">{hint}</div> : null}
        {editable ? (
          <textarea
            className="bw-modal-payload bw-figure-source"
            data-testid={`${testId}-payload`}
            value={payload}
            spellCheck={false}
            aria-label={`${title} 内容`}
            onChange={(event) => onChange?.(event.target.value)}
          />
        ) : (
          <pre className="bw-modal-payload" data-testid={`${testId}-payload`} tabIndex={-1}>{payload}</pre>
        )}
        <div className="bw-modal-actions">
          <button type="button" className="bw-link-btn" data-testid={`${testId}-copy`} onClick={copy}>
            {copied ? '已复制' : copyFailed ? '复制失败，请手动选择文本复制' : '复制'}
          </button>
          <span className="bw-modal-actions-gap" />
          <button type="button" className="bw-btn" data-testid={`${testId}-cancel`} onClick={onClose}>取消</button>
          {actions}
        </div>
      </div>
    </div>
  );
}

/**
 * 通用 APP 内确认模态（设计 §8.4 / §9.2）：可见遮罩 + 标题× + Esc + 点遮罩 + 焦点返回。
 * 禁止系统原生弹窗；取消 / Esc / 点遮罩只调 `onClose`（由调用点保证零写入）。
 */
export function ConfirmModal({
  title,
  children,
  confirmLabel = '确认',
  cancelLabel = '取消',
  busy = false,
  confirmDisabled = false,
  danger = false,
  onConfirm,
  onClose,
  onCancel,
  testId = 'confirm-modal',
}: {
  title: string;
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  busy?: boolean;
  confirmDisabled?: boolean;
  /** Destructive confirmation gets the danger button treatment. */
  danger?: boolean;
  onConfirm(): void;
  onClose(): void;
  /** Optional distinct action for the visible cancel button (X/Esc/backdrop still call onClose). */
  onCancel?(): void;
  testId?: string;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  const cancelRef = useRef(onCancel);
  const busyRef = useRef(busy);
  // 每次都取最新回调：模态可能由异步动作（先 await 再 setState）打开，
  // 首帧就必须拿到正确的 close/busy，不能等 passive effect。
  closeRef.current = onClose;
  cancelRef.current = onCancel;
  busyRef.current = busy;
  // 用 layout effect：模态 DOM 一提交就同步挂上 focus/keydown。
  // 若用 passive useEffect，异步打开的模态在 DOM 已可见但 effect 尚未 flush 的窗口里，
  // Esc（当帧按下的普通 Escape）会落空/只打到上一个已卸载模态的旧监听上，模态关不掉。
  useLayoutEffect(() => {
    returnFocusRef.current = (document.activeElement as HTMLElement | null) ?? null;
    const body = document.body;
    const previousOverflow = body.style.overflow;
    body.style.overflow = 'hidden';
    const target = dialogRef.current?.querySelector<HTMLElement>('[data-autofocus]')
      ?? dialogRef.current?.querySelector<HTMLElement>('button:not([disabled])');
    target?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') {
        const focusables = Array.from(
          dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [],
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key !== 'Escape') return;
      // IME composition Escape cancels the candidate, it must not close/drop the draft.
      if (isComposing(event) || event.keyCode === 229) return;
      event.stopPropagation();
      if (busyRef.current) return;
      closeRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      body.style.overflow = previousOverflow;
      const back = returnFocusRef.current;
      returnFocusRef.current = null;
      if (!back || !back.isConnected) return;
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(() => { if (back.isConnected) back.focus(); });
      } else {
        back.focus();
      }
    };
  }, []);
  return (
    <div
      className="ui-fb bw-modal-backdrop"
      data-testid={`${testId}-backdrop`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="bw-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="bw-modal-head">
          <b className="bw-modal-title">{title}</b>
          <button
            type="button"
            className="bw-modal-close"
            aria-label="关闭"
            data-testid={`${testId}-close`}
            disabled={busy}
            onClick={() => { if (!busy) onClose(); }}
          >×</button>
        </div>
        <div className="bw-modal-body" data-testid={`${testId}-body`}>{children}</div>
        <div className="bw-modal-actions">
          <span className="bw-modal-actions-gap" />
          <button
            type="button"
            className="bw-btn"
            data-autofocus
            data-testid={`${testId}-cancel`}
            disabled={busy}
            onClick={() => { if (!busy) (cancelRef.current ?? onClose)(); }}
          >{cancelLabel}</button>
          <button
            type="button"
            className={`bw-btn ${danger ? 'bw-btn-danger' : 'bw-btn-primary'}`}
            data-testid={`${testId}-confirm`}
            disabled={busy || confirmDisabled}
            onClick={onConfirm}
          >{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}

export interface ConfirmModalOptions {
  title: string;
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  testId?: string;
}

/** Promise-shaped in-app confirmation so async flows can keep a single modal implementation. */
export function useConfirmModal() {
  const [request, setRequest] = useState<(ConfirmModalOptions & { resolve(ok: boolean): void }) | null>(null);
  const ask = useCallback((options: ConfirmModalOptions) => new Promise<boolean>((resolve) => {
    setRequest({ ...options, resolve });
  }), []);
  const settle = (ok: boolean) => {
    if (!request) return;
    const current = request;
    setRequest(null);
    current.resolve(ok);
  };
  const modal = request ? (
    <ConfirmModal
      title={request.title}
      confirmLabel={request.confirmLabel}
      cancelLabel={request.cancelLabel}
      danger={request.danger}
      testId={request.testId}
      onConfirm={() => settle(true)}
      onClose={() => settle(false)}
    >
      {request.children}
    </ConfirmModal>
  ) : null;
  return { ask, modal };
}
