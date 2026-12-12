import type { Ref } from 'react';
import type { PrivacyFlags } from '../model.js';

/**
 * 头部那颗三态锁：两个开关的组合只有三种，没有“部分开启”这种含糊说法。
 *
 * 窄卡片放不下两个带文字的开关，锁就是它们的压缩表示；宽卡片（第二行）直接把两个
 * 开关摆出来，锁就不渲染——同一个状态不给第二种说法，也就不会有两个同名开关。
 */
export type PrivacyLockShape = 'closed' | 'half' | 'open';

export function privacyLockShape(flags: PrivacyFlags): PrivacyLockShape {
  if (flags.privateModelAllowed && flags.personalContextAllowed) return 'open';
  if (flags.privateModelAllowed) return 'half';
  return 'closed';
}

/**
 * 三种形状必须真的不同：色盲看不出「半开」与「关」的区别，只有颜色变化不够。
 *
 *   closed —— 锁梁两条腿都插进锁体（闭合）；
 *   half   —— 锁梁右侧那条腿缺一段，锁体与锁梁之间留一道缺口（半开）；
 *   open   —— 锁梁整体抬起，两条腿都离锁体有距离（打开）。
 *
 * 锁体也跟着动（open 的锁体矮一截），所以三态在缩略图里也能分辨。
 */
export const LOCK_SHACKLES: Record<PrivacyLockShape, string> = {
  closed: 'M8 10V7a4 4 0 0 1 8 0v3',
  half: 'M8 10V7a4 4 0 0 1 8 0',
  open: 'M8 6V5a4 4 0 0 1 8 0v1',
};
export const LOCK_BODIES: Record<PrivacyLockShape, string> = {
  closed: 'M5 10h14v10H5V10Z',
  half: 'M5 10h14v10H5V10Z',
  open: 'M5 12h14v8H5V12Z',
};

const LOCK_LABELS: Record<PrivacyLockShape, string> = {
  closed: '私有数据未进模型 · 个人上下文关闭',
  half: '私有数据可进模型 · 个人上下文关闭',
  open: '私有数据可进模型 · 个人上下文开启',
};

/** aria-label：两个开关的实际状态串成一句话，读屏不必去猜哪一半开着。 */
export function privacyLockLabel(flags: PrivacyFlags): string {
  return LOCK_LABELS[privacyLockShape(flags)];
}

/** title：写两个开关的具体值，不写“部分开启”。 */
export function privacyLockTitle(flags: PrivacyFlags): string {
  return `我的商机进入模型：${flags.privateModelAllowed ? '开' : '关'} · 个人上下文：${flags.personalContextAllowed ? '开' : '关'}`;
}

/** 开关变化时播报一次（aria-live）：视障用户看不到按钮上的「开/关」小字在变。 */
export function privacyAnnouncement(key: keyof PrivacyFlags, value: boolean): string {
  if (key === 'privateModelAllowed') return `我的商机进入模型已${value ? '开启' : '关闭'}`;
  return `个人上下文已${value ? '开启' : '关闭'}`;
}

export function PrivacyLock({
  flags,
  expanded = false,
  onOpen,
  buttonRef,
}: {
  flags: PrivacyFlags;
  expanded?: boolean;
  onOpen(): void;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  const shape = privacyLockShape(flags);
  return (
    <button
      ref={buttonRef}
      type="button"
      className="icon-btn privacy-lock"
      data-testid="privacy-lock"
      data-shape={shape}
      aria-label={privacyLockLabel(flags)}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      title={privacyLockTitle(flags)}
      onClick={onOpen}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path data-part="body" d={LOCK_BODIES[shape]} />
        <path data-part="shackle" d={LOCK_SHACKLES[shape]} />
      </svg>
    </button>
  );
}
